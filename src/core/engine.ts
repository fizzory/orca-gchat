// Single-consumer turn engine: pairing interception, durable dedup, FIFO + semaphore, crash recovery, and safe card clicks.
import { randomBytes } from 'node:crypto'
import { buildInteractiveQuestionCard, buildLockedCard } from '../gchat/cards'
import { chunkTextForGoogleChat } from '../gchat/chunker'
import {
  normalizeChatEvent,
  type NormalizedCardClickEvent,
  type NormalizedMessageEvent
} from '../gchat/events'
import { formatForGoogleChat } from '../gchat/markdown'
import {
  PubSubPullLoop,
  type BatchControls,
  type PubSubClient,
  type PubSubLoopTelemetry,
  type PubSubReceivedMessage
} from '../gchat/pubsub'
import { ChatApiError, type TransportAdapter } from '../gchat/transport'
import { BridgeError, buildBridgedPrompt, type OrcaBridge } from '../orca/bridge'
import type {
  ConnectorStore,
  DedupJournalEntry,
  PendingCardRecord,
  PersistedConnectorState,
  StoredConnection,
  StoredRoute
} from './store'

const PAIRING_CODE_RE = /^ORCA-[A-Z0-9]{4}$/i
const DENIED_NOTICE_COOLDOWN_MS = 10 * 60_000

export type PairingInterceptor = {
  tryMatch: (event: NormalizedMessageEvent, publishTimeMs: number | null) => Promise<boolean>
  isActive: () => boolean
}

class Semaphore {
  private active = 0
  private readonly waiters: Array<() => void> = []
  constructor(private max: number) {}

  setMax(max: number): void {
    this.max = Math.max(1, max)
    this.flush()
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.max) {
      this.active += 1
      return () => this.release()
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.active += 1
        resolve(() => this.release())
      })
    })
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1)
    this.flush()
  }

  private flush(): void {
    while (this.active < this.max && this.waiters.length > 0) {
      const next = this.waiters.shift()!
      next()
    }
  }
}

export type ConnectorEngineDeps = {
  store: ConnectorStore
  bridge: OrcaBridge
  createPubSubClient: (conn: StoredConnection) => Promise<PubSubClient>
  createTransport: (conn: StoredConnection) => Promise<TransportAdapter>
  pairing?: PairingInterceptor
  getSettings?: () => Promise<{ maxConcurrentSessions: number; turnTimeoutSec: number }>
  onStateChanged?: () => void
  onLog?: (msg: string) => void
  now?: () => number
}

function makeShortId(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString('hex')}`
}

function sanitizeRequestId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64)
}

function parseStrictIndex(raw: string | undefined, maxExclusive: number): number | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed >= maxExclusive) return null
  return parsed
}

function upsertThreadBindings(
  s: PersistedConnectorState,
  conn: StoredConnection,
  route: StoredRoute,
  entry: DedupJournalEntry,
  chatId: string,
  threadName: string | null,
  now: number
): void {
  const isDm = route.mode === 'dm'
  if (!isDm && !threadName) return
  const baseBinding = {
    connectionId: conn.id,
    routeId: route.id,
    spaceName: entry.spaceName,
    threadName: isDm ? '' : (threadName ?? ''),
    chatId,
    title: entry.userText.slice(0, 64) || route.spaceLabel,
    botName: route.botName,
    routeLabel: isDm ? 'Direct message' : route.spaceLabel,
    updatedAt: now
  }
  s.threads[entry.conversationKey] = {
    key: entry.conversationKey,
    ...baseBinding
  }
  if (!isDm && threadName) {
    const actualThreadKey = `${conn.id}:thr:${route.spaceName}:${threadName}`
    if (actualThreadKey !== entry.conversationKey) {
      s.threads[actualThreadKey] = {
        key: actualThreadKey,
        ...baseBinding
      }
    }
  }
}

export class ConnectorEngine {
  private readonly deps: ConnectorEngineDeps
  private readonly now: () => number
  private readonly activeLoops = new Map<string, PubSubPullLoop>()
  private readonly startingSubscriptions = new Set<string>()
  private readonly transports = new Map<string, TransportAdapter>()
  private readonly transportPromises = new Map<string, Promise<TransportAdapter>>()
  private readonly fifoChains = new Map<string, Promise<void>>()
  private readonly sessionChains = new Map<string, Promise<void>>()
  private readonly dmVerifyCache = new Map<string, boolean>()
  private readonly deniedCooldown = new Map<string, number>()
  private readonly inFlightTurns = new Set<string>()
  private readonly retriableTurns = new Set<string>()
  private readonly semaphore = new Semaphore(2)
  private lastTelemetry: PubSubLoopTelemetry | null = null
  private disposed = false

  constructor(deps: ConnectorEngineDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
  }

  getLoopTelemetry(subscription?: string): PubSubLoopTelemetry | null {
    if (subscription) {
      return this.activeLoops.get(subscription)?.getTelemetry() ?? null
    }
    return this.lastTelemetry
  }

  isRunning(subscription?: string): boolean {
    if (subscription) return this.activeLoops.has(subscription)
    return this.activeLoops.size > 0
  }

  async getTransport(conn: StoredConnection): Promise<TransportAdapter> {
    const cached = this.transports.get(conn.id)
    if (cached) return cached
    const inflight = this.transportPromises.get(conn.id)
    if (inflight) return inflight
    const creation = this.deps
      .createTransport(conn)
      .then((created) => {
        this.transports.set(conn.id, created)
        return created
      })
      .finally(() => {
        if (this.transportPromises.get(conn.id) === creation) {
          this.transportPromises.delete(conn.id)
        }
      })
    this.transportPromises.set(conn.id, creation)
    return creation
  }

  invalidateTransport(connectionId?: string): void {
    if (connectionId) {
      this.transports.delete(connectionId)
      this.transportPromises.delete(connectionId)
      return
    }
    this.transports.clear()
    this.transportPromises.clear()
  }

  async startForConnection(conn: StoredConnection): Promise<void> {
    if (this.disposed) return
    if (this.activeLoops.has(conn.subscription) || this.startingSubscriptions.has(conn.subscription)) {
      return
    }
    this.startingSubscriptions.add(conn.subscription)
    try {
      const settings = (await this.deps.getSettings?.()) ?? {
        maxConcurrentSessions: 2,
        turnTimeoutSec: 600
      }
      this.semaphore.setMax(settings.maxConcurrentSessions)

      const pubsub = await this.deps.createPubSubClient(conn)
      if (this.disposed) return
      const loop = new PubSubPullLoop({
        client: pubsub,
        subscription: conn.subscription,
        onBatch: (messages, controls) => this.handleBatch(conn.id, messages, controls),
        onTelemetry: (telemetry) => {
          this.lastTelemetry = telemetry
          if (telemetry.lastHealthyPullAt) {
            void this.deps.store
              .update((s) => {
                if (!s.connection || s.connection.id !== conn.id) return
                s.connection.lastPullAt = telemetry.lastHealthyPullAt
                if (telemetry.lastEventAt) {
                  s.connection.lastEventAt = telemetry.lastEventAt
                }
              })
              .catch(() => {})
            if (telemetry.running && telemetry.consecutiveErrors === 0 && this.retriableTurns.size > 0) {
              void this.recoverIncompleteTurns(conn.id).catch(() => {})
            }
          }
          this.deps.onStateChanged?.()
        },
        onError: (err) => {
          this.deps.onLog?.(
            `pubsub loop error: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      })
      this.activeLoops.set(conn.subscription, loop)
      loop.start()
      await this.recoverIncompleteTurns(conn.id)
    } finally {
      this.startingSubscriptions.delete(conn.subscription)
    }
  }

  async stopAll(): Promise<void> {
    const loops = [...this.activeLoops.values()]
    this.activeLoops.clear()
    await Promise.all(loops.map((l) => l.stop()))
  }

  async stopSubscription(subscription: string): Promise<void> {
    const loop = this.activeLoops.get(subscription)
    if (!loop) return
    this.activeLoops.delete(subscription)
    await loop.stop()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.stopAll()
    this.transports.clear()
    this.transportPromises.clear()
  }

  private enqueueFifo(key: string, task: () => Promise<void>): void {
    const prev = this.fifoChains.get(key) ?? Promise.resolve()
    const next = prev
      .then(task, task)
      .catch((err) => {
        this.deps.onLog?.(
          `turn error (${key}): ${err instanceof Error ? err.message : String(err)}`
        )
      })
      .finally(() => {
        if (this.fifoChains.get(key) === next) {
          this.fifoChains.delete(key)
        }
      })
    this.fifoChains.set(key, next)
  }

  private runInSessionFifo<T>(sessionKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.sessionChains.get(sessionKey) ?? Promise.resolve()
    let resolveOut!: (value: T) => void
    let rejectOut!: (reason?: unknown) => void
    const out = new Promise<T>((resolve, reject) => {
      resolveOut = resolve
      rejectOut = reject
    })
    const next = prev
      .then(async () => {
        try {
          resolveOut(await task())
        } catch (err) {
          rejectOut(err)
        }
      })
      .finally(() => {
        if (this.sessionChains.get(sessionKey) === next) {
          this.sessionChains.delete(sessionKey)
        }
      })
    this.sessionChains.set(sessionKey, next)
    return out
  }

  /** Exposed directly for deterministic offline unit tests and live Pub/Sub loop batches. */
  async handleBatch(
    connectionId: string,
    messages: PubSubReceivedMessage[],
    controls: BatchControls
  ): Promise<void> {
    const state = await this.deps.store.load()
    const conn = state.connection
    if (!conn || conn.id !== connectionId) {
      await controls.ack(messages.map((m) => m.ackId))
      return
    }

    const ackIds: string[] = []
    for (const msg of messages) {
      try {
        const shouldAck = await this.handleSingleMessage(conn, msg)
        if (shouldAck) ackIds.push(msg.ackId)
      } catch (err) {
        this.deps.onLog?.(
          `event intake failed (${msg.messageId}): ${err instanceof Error ? err.message : String(err)}`
        )
        // Leave un-acked on unexpected storage error so Pub/Sub redelivers cleanly.
      }
    }
    if (ackIds.length > 0) {
      await controls.ack(ackIds)
    }
  }

  private async handleSingleMessage(
    conn: StoredConnection,
    msg: PubSubReceivedMessage
  ): Promise<boolean> {
    let parsed: unknown
    try {
      parsed = JSON.parse(msg.dataText)
    } catch {
      return true // discard malformed JSON on owned subscription
    }
    const event = normalizeChatEvent(parsed)
    if (event.kind === 'ignored') return true

    const publishTimeMs = msg.publishTime ? Date.parse(msg.publishTime) : null

    if (event.kind === 'card_click') {
      return this.handleCardClickIntake(conn, msg.messageId, event)
    }

    // 1. Pairing interceptor MUST run before any bot dispatch or allow-list rejection.
    if (this.deps.pairing?.isActive()) {
      const claimed = await this.deps.pairing.tryMatch(
        event,
        Number.isFinite(publishTimeMs) ? publishTimeMs : null
      )
      if (claimed) return true
    }

    // 2. While paused, NEVER ACK messages that did not match an active pairing challenge.
    const snapshot = await this.deps.store.load()
    if (snapshot.connection?.desiredState !== 'running') {
      return false
    }

    // Swallow stale/unmatched pairing codes so they never leak into an Orca bot prompt.
    const candidateCode = (event.argumentText || event.text).trim()
    if (PAIRING_CODE_RE.test(candidateCode)) {
      return true
    }

    const route = snapshot.routes.find(
      (r) => r.connectionId === conn.id && r.spaceName === event.spaceName
    )
    if (!route) return true

    // 3. Space mention gate / DM singleUserBotDm verification.
    if (event.spaceType === 'SPACE') {
      if (!event.hasBotMention && !event.isResetCommand) return true
    } else if (event.spaceType === 'DIRECT_MESSAGE') {
      const dmCheck = await this.verifySingleUserBotDm(conn, event)
      if (dmCheck.status === 'check_failed') {
        return false
      }
      if (dmCheck.status === 'not_bot_dm') {
        return true
      }
    } else {
      return true
    }

    // 4. Canonical users/<id> allow-list gate.
    if (!route.allowedUsers.some((u) => u.id === event.senderId)) {
      if (route.allowedUsers.length > 0) {
        await this.maybeNotifyDenied(conn, event)
      }
      return true
    }

    // 5. Durable dedup journal: write 'staged' BEFORE ACK so crash recovery survives A, B, A reordering.
    const dedupKey = `${conn.id}:msg:${event.messageName || msg.messageId}`
    const turnToken = makeShortId('t')
    const cleanText =
      event.spaceType === 'SPACE' && event.argumentText.trim()
        ? event.argumentText.trim()
        : event.text.trim()

    if (event.isResetCommand) {
      const { result: resetOutcome } = await this.deps.store.update((s) => {
        if (s.dedupJournal[dedupKey]) {
          return { alreadySeen: true as const, conversationKey: '' }
        }
        let convKey: string
        if (route.mode === 'dm') {
          const genKey = `${conn.id}:${route.spaceName}:${event.senderId}`
          const prevGen = s.dmGenerations[genKey] ?? 0
          convKey = `${conn.id}:dm:${route.spaceName}:${event.senderId}:g${prevGen}`
          // Increment atomically with dedup so subsequent messages during a busy turn land on g(prevGen+1).
          s.dmGenerations[genKey] = prevGen + 1
        } else {
          convKey = `${conn.id}:thr:${route.spaceName}:${event.threadName ?? event.messageName}`
        }
        s.dedupJournal[dedupKey] = {
          dedupKey,
          connectionId: conn.id,
          routeId: route.id,
          conversationKey: convKey,
          spaceName: event.spaceName,
          threadName: event.threadName,
          senderId: event.senderId,
          senderName: event.senderName,
          userText: cleanText,
          turnToken,
          stage: 'done',
          updatedAt: this.now()
        }
        return { alreadySeen: false as const, conversationKey: convKey }
      })
      if (resetOutcome.alreadySeen) return true
      this.enqueueFifo(resetOutcome.conversationKey, () =>
        this.handleResetCommand(conn, route, event)
      )
      return true
    }

    const { result: stagedEntry } = await this.deps.store.update((s) => {
      if (s.dedupJournal[dedupKey]) return null
      const conversationKey =
        route.mode === 'dm'
          ? `${conn.id}:dm:${route.spaceName}:${event.senderId}:g${s.dmGenerations[`${conn.id}:${route.spaceName}:${event.senderId}`] ?? 0}`
          : `${conn.id}:thr:${route.spaceName}:${event.threadName ?? event.messageName}`
      const entry: DedupJournalEntry = {
        dedupKey,
        connectionId: conn.id,
        routeId: route.id,
        conversationKey,
        spaceName: event.spaceName,
        threadName: event.threadName,
        senderId: event.senderId,
        senderName: event.senderName,
        userText: cleanText,
        hasQuotedMessage: event.hasQuotedMessage,
        turnToken,
        stage: 'staged',
        updatedAt: this.now()
      }
      s.dedupJournal[dedupKey] = entry
      return entry
    })
    if (!stagedEntry) return true

    this.enqueueFifo(stagedEntry.conversationKey, () => this.executeTurn(stagedEntry.dedupKey))
    return true
  }

  private async verifySingleUserBotDm(
    conn: StoredConnection,
    event: NormalizedMessageEvent
  ): Promise<
    | { status: 'verified' }
    | { status: 'not_bot_dm' }
    | { status: 'check_failed'; error: string }
  > {
    if (event.singleUserBotDm === true) {
      this.dmVerifyCache.set(event.spaceName, true)
      return { status: 'verified' }
    }
    if (event.singleUserBotDm === false) {
      return { status: 'not_bot_dm' }
    }
    const cached = this.dmVerifyCache.get(event.spaceName)
    if (cached !== undefined) {
      return cached ? { status: 'verified' } : { status: 'not_bot_dm' }
    }
    try {
      const transport = await this.getTransport(conn)
      const info = await transport.getSpace(event.spaceName)
      let ok = info.spaceType === 'DIRECT_MESSAGE' && info.singleUserBotDm
      if (!ok) {
        const dm = await transport.findDirectMessage(event.senderId)
        ok = Boolean(dm && dm.name === event.spaceName && dm.singleUserBotDm)
      }
      this.dmVerifyCache.set(event.spaceName, ok)
      return ok ? { status: 'verified' } : { status: 'not_bot_dm' }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      this.deps.onLog?.(`dm verification failed (${event.spaceName}): ${errMsg}`)
      return { status: 'check_failed', error: errMsg }
    }
  }

  private async maybeNotifyDenied(
    conn: StoredConnection,
    event: NormalizedMessageEvent
  ): Promise<void> {
    const cooldownKey = `${conn.id}:${event.spaceName}:${event.senderId}`
    const now = this.now()
    const prev = this.deniedCooldown.get(cooldownKey) ?? 0
    if (now - prev < DENIED_NOTICE_COOLDOWN_MS) return
    this.deniedCooldown.set(cooldownKey, now)
    try {
      const transport = await this.getTransport(conn)
      const replyThreadName =
        event.spaceType === 'DIRECT_MESSAGE' ? undefined : (event.threadName ?? undefined)
      await transport.createMessage(
        event.spaceName,
        { text: 'You are not authorized to run this bot in this conversation.' },
        {
          threadName: replyThreadName,
          replyOption: replyThreadName ? 'REPLY_MESSAGE_OR_FAIL' : undefined,
          requestId: sanitizeRequestId(`deny-${event.senderId}-${Math.floor(now / DENIED_NOTICE_COOLDOWN_MS)}`),
          priority: 'low'
        }
      )
    } catch {
      // Best-effort generic feedback only.
    }
  }

  private async handleResetCommand(
    conn: StoredConnection,
    route: StoredRoute,
    event: NormalizedMessageEvent
  ): Promise<void> {
    const transport = await this.getTransport(conn)
    if (route.mode === 'space') {
      await transport.createMessage(
        event.spaceName,
        { text: 'Start a new thread and mention me to start a fresh conversation.' },
        {
          threadName: event.threadName ?? undefined,
          replyOption: event.threadName ? 'REPLY_MESSAGE_OR_FAIL' : undefined,
          priority: 'normal'
        }
      )
      return
    }
    await transport.createMessage(
      event.spaceName,
      { text: `Started a fresh conversation with ${route.botName}.` },
      { priority: 'normal' }
    )
    this.deps.onStateChanged?.()
  }

  async recoverIncompleteTurns(connectionId: string): Promise<void> {
    const state = await this.deps.store.load()
    const pending = Object.values(state.dedupJournal)
      .filter(
        (e) =>
          e.connectionId === connectionId &&
          e.stage !== 'done' &&
          e.stage !== 'failed' &&
          !this.inFlightTurns.has(e.dedupKey)
      )
      .sort((a, b) => a.updatedAt - b.updatedAt)
    for (const entry of pending) {
      this.enqueueFifo(entry.conversationKey, () => this.executeTurn(entry.dedupKey))
    }
  }

  private isPermanentChatError(err: unknown): boolean {
    return err instanceof ChatApiError && (err.status === 403 || err.status === 404)
  }

  private async executeTurn(dedupKey: string): Promise<void> {
    if (this.inFlightTurns.has(dedupKey)) return
    this.inFlightTurns.add(dedupKey)
    try {
      await this.executeTurnInternal(dedupKey)
    } finally {
      this.inFlightTurns.delete(dedupKey)
    }
  }

  private async executeTurnInternal(dedupKey: string): Promise<void> {
    const snap = await this.deps.store.load()
    const conn = snap.connection
    const entry = snap.dedupJournal[dedupKey]
    if (!conn || !entry || entry.stage === 'done' || entry.stage === 'failed') {
      this.retriableTurns.delete(dedupKey)
      return
    }
    const route = snap.routes.find((r) => r.id === entry.routeId)
    if (!route) {
      this.retriableTurns.delete(dedupKey)
      await this.deps.store.update((s) => {
        if (s.dedupJournal[dedupKey]) s.dedupJournal[dedupKey].stage = 'failed'
      })
      return
    }

    let transport: TransportAdapter
    try {
      transport = await this.getTransport(conn)
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      this.retriableTurns.add(dedupKey)
      this.deps.onLog?.(`transport unavailable (${dedupKey}): ${errMsg}`)
      await this.deps.store.update((s) => {
        const cur = s.dedupJournal[dedupKey]
        if (cur) {
          cur.lastError = errMsg
          cur.updatedAt = this.now()
        }
      })
      return
    }

    const settings = (await this.deps.getSettings?.()) ?? {
      maxConcurrentSessions: 2,
      turnTimeoutSec: 600
    }

    // Resume directly to remaining chunk delivery if chunks_posted already saved.
    if (entry.stage === 'chunks_posted' && entry.chunks && entry.chunkRequestIds) {
      try {
        await this.deliverChunksAndFinish(conn, route, entry, transport)
        this.retriableTurns.delete(dedupKey)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        const permanent = this.isPermanentChatError(err)
        if (permanent) {
          this.retriableTurns.delete(dedupKey)
        } else {
          this.retriableTurns.add(dedupKey)
        }
        this.deps.onLog?.(`chunk delivery resume failed (${dedupKey}): ${errMsg}`)
        await this.deps.store.update((s) => {
          const cur = s.dedupJournal[dedupKey]
          if (cur) {
            cur.lastError = errMsg
            cur.updatedAt = this.now()
            if (permanent) cur.stage = 'failed'
          }
        })
      }
      return
    }

    // Step A: Post immediate placeholder (idempotent via placeholderRequestId).
    const isDm = route.mode === 'dm'
    let placeholderMessageName = entry.placeholderMessageName
    let threadName = isDm ? null : entry.threadName
    if (!placeholderMessageName) {
      const placeholderReqId =
        entry.placeholderRequestId ?? sanitizeRequestId(`ph-${entry.turnToken}`)
      const replyThreadName = isDm ? undefined : (threadName ?? undefined)
      try {
        const created = await transport.createMessage(
          entry.spaceName,
          { text: `${route.botName} — working on it…` },
          {
            threadName: replyThreadName,
            replyOption: replyThreadName ? 'REPLY_MESSAGE_OR_FAIL' : undefined,
            requestId: placeholderReqId,
            priority: 'normal'
          }
        )
        placeholderMessageName = created.name
        threadName = isDm ? null : (threadName ?? created.threadName)
        this.retriableTurns.delete(dedupKey)
        await this.deps.store.update((s) => {
          const cur = s.dedupJournal[dedupKey]
          if (!cur) return
          cur.stage = 'placeholder_posted'
          cur.placeholderMessageName = placeholderMessageName
          cur.placeholderRequestId = placeholderReqId
          cur.threadName = threadName
          cur.updatedAt = this.now()
        })
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        const permanent = this.isPermanentChatError(err)
        if (permanent) {
          this.retriableTurns.delete(dedupKey)
        } else {
          this.retriableTurns.add(dedupKey)
        }
        this.deps.onLog?.(`placeholder post failed (${dedupKey}): ${errMsg}`)
        await this.deps.store.update((s) => {
          const cur = s.dedupJournal[dedupKey]
          if (!cur) return
          cur.placeholderRequestId = placeholderReqId
          cur.lastError = errMsg
          cur.updatedAt = this.now()
          if (permanent) {
            cur.stage = 'failed'
          }
        })
        return
      }
    }

    // Step B: Resolve chatId (launch fresh structured chat if needed) before entering session FIFO.
    let chatId = entry.chatId ?? snap.threads[entry.conversationKey]?.chatId
    let orcaRequestId = entry.orcaRequestId
    let sentPrompt = entry.sentPrompt
    let preSendBoundary = entry.preSendBoundary ?? null
    let launchedFresh = false

    try {
      if (!chatId && !orcaRequestId) {
        const releaseLaunch = await this.semaphore.acquire()
        try {
          const launched = await this.deps.bridge.launchBotChat({
            botId: route.botId,
            botName: route.botName,
            agent: route.botAgent ?? 'codex',
            environment: route.environment,
            folderId: route.folderId
          })
          chatId = launched.sessionId
          launchedFresh = true
          await this.deps.store.update((s) => {
            const targetRoute = s.routes.find((r) => r.id === route.id)
            if (targetRoute) {
              targetRoute.folderId = launched.folderId
              targetRoute.hostOnline = true
            }
            const cur = s.dedupJournal[dedupKey]
            if (cur) {
              cur.chatId = chatId
              cur.updatedAt = this.now()
            }
          })
        } finally {
          releaseLaunch()
        }
      }

      if (!chatId) {
        throw new BridgeError('ambiguous_reply', 'Missing bot chatId after launch.')
      }

      // Serialize sendToBotChat -> waitForTurn -> readBotReply per Orca bot session across all channels.
      const sessionKey = `${route.environment ?? 'local'}:${route.botId}:${chatId}`
      const turnOutcome = await this.runInSessionFifo(sessionKey, async () => {
        let released = false
        const release = await this.semaphore.acquire()
        const freeSlot = () => {
          if (!released) {
            released = true
            release()
          }
        }
        try {
          if (!orcaRequestId) {
            const senderIsOwner = route.allowedUsers.some(
              (u) => u.id === entry.senderId && u.isOwner === true
            )
            const isSharedSpace = route.mode === 'space' && route.allowedUsers.length > 1
            sentPrompt =
              buildBridgedPrompt({
                userText: entry.userText || 'Hello',
                senderName: entry.senderName,
                senderIsOwner,
                spaceLabel: route.spaceLabel,
                isDm: route.mode === 'dm',
                isSharedSpace
              }) || 'Hello'

            // Verify existing chat state before sending (never silently reset on transient host_offline!).
            if (chatId && !launchedFresh) {
              const chatState = await this.deps.bridge.checkChatState({
                botId: route.botId,
                sessionId: chatId,
                environment: route.environment
              })
              if (chatState === 'host_offline') {
                throw new BridgeError('host_offline', `${route.hostLabel} is offline.`)
              }
              if (chatState === 'closed' || chatState === 'missing') {
                chatId = undefined
                await transport.patchMessage(
                  placeholderMessageName!,
                  { text: `Previous session ended — starting a fresh ${route.botName} chat…` },
                  'text',
                  { spaceName: entry.spaceName, priority: 'low' }
                )
              }
            }

            if (!chatId) {
              const launched = await this.deps.bridge.launchBotChat({
                botId: route.botId,
                botName: route.botName,
                agent: route.botAgent ?? 'codex',
                environment: route.environment,
                folderId: route.folderId
              })
              chatId = launched.sessionId
              await this.deps.store.update((s) => {
                const targetRoute = s.routes.find((r) => r.id === route.id)
                if (targetRoute) {
                  targetRoute.folderId = launched.folderId
                  targetRoute.hostOnline = true
                }
                const cur = s.dedupJournal[dedupKey]
                if (cur) {
                  cur.chatId = chatId
                  cur.updatedAt = this.now()
                }
              })
            }

            if (!chatId) {
              throw new BridgeError('ambiguous_reply', 'Missing bot chatId after launch.')
            }

            const sent = await this.deps.bridge.sendToBotChat({
              sessionId: chatId,
              environment: route.environment,
              prompt: sentPrompt
            })
            orcaRequestId = sent.requestId
            preSendBoundary = sent.preSendBoundary
            await this.deps.store.update((s) => {
              const cur = s.dedupJournal[dedupKey]
              if (cur) {
                cur.chatId = chatId
                cur.orcaRequestId = orcaRequestId
                cur.sentPrompt = sentPrompt
                cur.preSendBoundary = preSendBoundary
                cur.stage = 'bot_sent'
                cur.updatedAt = this.now()
              }
              // Bind s.threads early upon accepted send so first-turn needs_you & NO_REPLY turns are mapped.
              upsertThreadBindings(s, conn, route, cur ?? entry, chatId!, threadName, this.now())
            })
          }

          // Step C: Wait for turn completion (release semaphore if overdue beyond timeout).
          if (orcaRequestId) {
            let waitRes = await this.deps.bridge.waitForTurn({
              requestId: orcaRequestId,
              environment: route.environment,
              timeoutSec: settings.turnTimeoutSec
            })
            if (waitRes.status === 'timed_out') {
              freeSlot()
              await transport.patchMessage(
                placeholderMessageName!,
                { text: `${route.botName} is still working…` },
                'text',
                { spaceName: entry.spaceName, priority: 'low' }
              )
              // One bounded follow-up poll while preserving FIFO order.
              waitRes = await this.deps.bridge.waitForTurn({
                requestId: orcaRequestId,
                environment: route.environment,
                timeoutSec: 600
              })
            }
            if (waitRes.status !== 'done' || waitRes.outcome !== 'success' || waitRes.turn === 'shared') {
              await transport.patchMessage(
                placeholderMessageName!,
                {
                  text: `${route.botName} turn needs review in Orca (${waitRes.status === 'done' ? waitRes.outcome : 'overdue'}).`
                },
                'text',
                { spaceName: entry.spaceName, priority: 'normal' }
              )
              await this.deps.store.update((s) => {
                if (s.dedupJournal[dedupKey]) {
                  s.dedupJournal[dedupKey].stage = 'failed'
                  s.dedupJournal[dedupKey].updatedAt = this.now()
                }
              })
              return { kind: 'stopped' as const }
            }
          }

          // Step D: Isolate reply strictly by preSendBoundary + sentPrompt (with legacy turnToken fallback).
          const reply = await this.deps.bridge.readBotReply({
            sessionId: chatId!,
            environment: route.environment,
            sentPrompt: sentPrompt ?? null,
            turnToken: entry.turnToken,
            preSendBoundary
          })
          return { kind: 'reply' as const, reply }
        } finally {
          freeSlot()
        }
      })

      if (turnOutcome.kind === 'stopped') {
        return
      }
      const reply = turnOutcome.reply
      if (reply.status !== 'ok') {
        await transport.patchMessage(
          placeholderMessageName,
          { text: `${route.botName} finished — open Orca to view the reply.` },
          'text',
          { spaceName: entry.spaceName, priority: 'normal' }
        )
        await this.deps.store.update((s) => {
          if (s.dedupJournal[dedupKey]) {
            s.dedupJournal[dedupKey].stage = 'failed'
            s.dedupJournal[dedupKey].lastError = reply.reason
            s.dedupJournal[dedupKey].updatedAt = this.now()
          }
        })
        return
      }

      if (reply.noReply) {
        await transport.patchMessage(placeholderMessageName, { text: 'No reply needed.' }, 'text', {
          spaceName: entry.spaceName,
          priority: 'low'
        })
        await this.deps.store.update((s) => {
          if (s.dedupJournal[dedupKey]) {
            s.dedupJournal[dedupKey].stage = 'done'
            s.dedupJournal[dedupKey].updatedAt = this.now()
          }
        })
        return
      }

      const formatted = formatForGoogleChat(reply.text, conn.markupSyntax)
      const chunks = chunkTextForGoogleChat(formatted)
      const chunkRequestIds = chunks.map((_, i) =>
        sanitizeRequestId(`ch-${entry.turnToken}-${i}`)
      )

      // Merge chunks_posted fields safely onto latest journal record (preserving placeholderRequestId, etc.).
      const { result: mergedEntry } = await this.deps.store.update((s) => {
        const cur: DedupJournalEntry = s.dedupJournal[dedupKey] ?? { ...entry }
        cur.chatId = chatId
        cur.threadName = threadName
        cur.placeholderMessageName = placeholderMessageName
        if (orcaRequestId) cur.orcaRequestId = orcaRequestId
        if (sentPrompt) cur.sentPrompt = sentPrompt
        if (preSendBoundary) cur.preSendBoundary = preSendBoundary
        cur.chunks = chunks
        cur.chunkRequestIds = chunkRequestIds
        cur.completedChunks = cur.completedChunks ?? []
        cur.stage = 'chunks_posted'
        cur.updatedAt = this.now()
        s.dedupJournal[dedupKey] = cur
        upsertThreadBindings(s, conn, route, cur, chatId!, threadName, this.now())
        return { ...cur }
      })

      await this.deliverChunksAndFinish(conn, route, mergedEntry, transport)
    } catch (err) {
      if (err instanceof BridgeError && err.code === 'host_offline') {
        await this.deps.store.update((s) => {
          const r = s.routes.find((item) => item.id === route.id)
          if (r) r.hostOnline = false
          const cur = s.dedupJournal[dedupKey]
          if (cur) {
            cur.lastError = err.message
            cur.updatedAt = this.now()
          }
        })
        await transport
          .patchMessage(
            placeholderMessageName,
            { text: `Queued · ${route.hostLabel} is offline. Reconnecting…` },
            'text',
            { spaceName: entry.spaceName, priority: 'low' }
          )
          .catch(() => {})
        this.deps.onStateChanged?.()
        return
      }
      const errMsg = err instanceof Error ? err.message : String(err)
      this.deps.onLog?.(`turn failed (${dedupKey}): ${errMsg}`)
      const latestSnap = await this.deps.store.load()
      const latestStage = latestSnap.dedupJournal[dedupKey]?.stage
      if (latestStage === 'chunks_posted') {
        const permanent = this.isPermanentChatError(err)
        if (permanent) {
          this.retriableTurns.delete(dedupKey)
        } else {
          this.retriableTurns.add(dedupKey)
        }
        // Preserve resumable chunks_posted state on transient errors; fail permanent 403/404.
        await this.deps.store.update((s) => {
          const cur = s.dedupJournal[dedupKey]
          if (cur) {
            cur.lastError = errMsg
            cur.updatedAt = this.now()
            if (permanent) cur.stage = 'failed'
          }
        })
        return
      }
      await transport
        .patchMessage(
          placeholderMessageName,
          { text: `${route.botName} couldn't finish this request. Check Orca diagnostics.` },
          'text',
          { spaceName: entry.spaceName, priority: 'normal' }
        )
        .catch(() => {})
      await this.deps.store.update((s) => {
        const cur = s.dedupJournal[dedupKey]
        if (cur) {
          cur.stage = 'failed'
          cur.lastError = errMsg
          cur.updatedAt = this.now()
        }
      })
    }
  }

  private async deliverChunksAndFinish(
    conn: StoredConnection,
    route: StoredRoute,
    entry: DedupJournalEntry,
    transport: TransportAdapter
  ): Promise<void> {
    const chunks = entry.chunks ?? ['']
    const chunkRequestIds =
      entry.chunkRequestIds ?? chunks.map((_, i) => sanitizeRequestId(`ch-${entry.turnToken}-${i}`))
    const completed = new Set(entry.completedChunks ?? [])
    const isDm = route.mode === 'dm'
    const replyThreadName = isDm ? undefined : (entry.threadName ?? undefined)

    await transport.postChunked({
      spaceName: entry.spaceName,
      threadName: replyThreadName,
      replyOption: replyThreadName ? 'REPLY_MESSAGE_OR_FAIL' : undefined,
      flat: isDm,
      chunks,
      placeholderMessageName: entry.placeholderMessageName,
      chunkRequestIds,
      completedChunks: [...completed],
      onChunkDone: async (idx) => {
        completed.add(idx)
        await this.deps.store.update((s) => {
          const cur = s.dedupJournal[entry.dedupKey]
          if (cur) {
            cur.completedChunks = [...completed]
            cur.updatedAt = this.now()
          }
        })
      }
    })

    await this.deps.store.update((s) => {
      const cur = s.dedupJournal[entry.dedupKey]
      if (cur) {
        cur.stage = 'done'
        cur.updatedAt = this.now()
      }
      if (s.connection && s.connection.id === conn.id) {
        s.connection.totalTurnsCompleted += 1
      }
    })
    this.deps.onStateChanged?.()
  }

  private async handleCardClickIntake(
    conn: StoredConnection,
    messageId: string,
    event: NormalizedCardClickEvent
  ): Promise<boolean> {
    if (event.actionName !== 'gchat_card_choice' && event.actionName !== 'gchat_card_submit') {
      return true
    }
    const cardId = event.parameters.cardId
    const revision = Number(event.parameters.revision)
    if (!cardId || !Number.isInteger(revision)) return true

    const dedupKey = `${conn.id}:click:${cardId}:${revision}:${event.actorId}:${messageId}`
    const snap = await this.deps.store.load()
    if (snap.connection?.id !== conn.id) {
      return true
    }
    if (snap.connection.desiredState !== 'running') {
      return false
    }
    if (snap.dedupJournal[dedupKey]) return true
    const route = snap.routes.find(
      (r) => r.connectionId === conn.id && r.spaceName === event.spaceName
    )
    if (!route) return true
    if (!route.allowedUsers.some((u) => u.id === event.actorId)) {
      return true
    }
    const existingCard = snap.pendingCards[cardId]
    if (
      !existingCard ||
      existingCard.connectionId !== conn.id ||
      existingCard.spaceName !== event.spaceName ||
      existingCard.routeId !== route.id ||
      existingCard.botId !== route.botId ||
      existingCard.environment !== route.environment ||
      !existingCard.messageName ||
      !event.cardMessageName ||
      existingCard.messageName !== event.cardMessageName
    ) {
      return true
    }

    // Record dedup before async delivery outside ordinary turn FIFO queue.
    await this.deps.store.update((s) => {
      s.dedupJournal[dedupKey] = {
        dedupKey,
        connectionId: conn.id,
        routeId: route.id,
        conversationKey: `card:${cardId}`,
        spaceName: event.spaceName,
        threadName: event.threadName,
        senderId: event.actorId,
        senderName: event.actorName,
        userText: '',
        turnToken: makeShortId('c'),
        stage: 'done',
        updatedAt: this.now()
      }
    })

    // Deliver click immediately (outside blocked ordinary turn queue!).
    void this.processConnectorCardClick(conn, route, existingCard, revision, event).catch((err) => {
      this.deps.onLog?.(
        `card click failed (${cardId}): ${err instanceof Error ? err.message : String(err)}`
      )
    })
    return true
  }

  private async processConnectorCardClick(
    conn: StoredConnection,
    route: StoredRoute,
    card: PendingCardRecord,
    revision: number,
    event: NormalizedCardClickEvent
  ): Promise<void> {
    const summaryLines = this.formatCardAnswers(card, event)
    if (!summaryLines) return

    // Single-winner claim BEFORE any side effect!
    const claim = await this.deps.store.claimPendingCard(
      card.cardId,
      revision,
      event.actorId,
      this.now()
    )
    if (!claim.ok) return

    const transport = await this.getTransport(conn)

    // Re-check live route/card identity before patching or sending.
    const liveSnap = await this.deps.store.load()
    const liveRoute = liveSnap.routes.find(
      (r) =>
        r.id === claim.card.routeId &&
        r.connectionId === conn.id &&
        r.spaceName === claim.card.spaceName
    )
    const identityMatches =
      liveSnap.connection?.id === conn.id &&
      liveSnap.connection.desiredState === 'running' &&
      Boolean(liveRoute) &&
      liveRoute!.botId === claim.card.botId &&
      liveRoute!.environment === claim.card.environment &&
      liveRoute!.allowedUsers.some((u) => u.id === event.actorId) &&
      Boolean(claim.card.messageName) &&
      Boolean(event.cardMessageName) &&
      claim.card.messageName === event.cardMessageName

    if (!identityMatches) {
      const routeInvalid =
        !liveRoute ||
        liveRoute.botId !== claim.card.botId ||
        liveRoute.environment !== claim.card.environment
      await this.deps.store.update((s) => {
        const cur = s.pendingCards[card.cardId]
        if (cur && cur.status === 'submitting') {
          cur.status = routeInvalid ? 'closed' : 'open'
          delete cur.claimedByActorId
          delete cur.claimedAt
          cur.updatedAt = this.now()
        }
      })
      return
    }

    if (claim.card.messageName) {
      await transport
        .patchMessage(
          claim.card.messageName,
          {
            cardsV2: buildLockedCard({
              cardId: claim.card.cardId,
              title: claim.card.title,
              botName: claim.card.botName,
              status: 'submitting',
              actorLabel: event.actorName
            })
          },
          'cardsV2',
          { spaceName: claim.card.spaceName, priority: 'high' }
        )
        .catch(() => {})
    }

    // Deliver to Orca Bot chat FIRST — NEVER show "Sent to bot" before confirmed delivery!
    try {
      const targetChatId = claim.card.chatId
      if (!targetChatId) {
        throw new BridgeError('ambiguous_reply', 'Card has no bound Orca chatId.')
      }
      const senderIsOwner = liveRoute!.allowedUsers.some(
        (u) => u.id === event.actorId && u.isOwner === true
      )
      const isSharedSpace = liveRoute!.mode === 'space' && liveRoute!.allowedUsers.length > 1
      const prompt = buildBridgedPrompt({
        userText: `Card answer for "${claim.card.title}":\n${summaryLines.join('\n')}`,
        senderName: event.actorName,
        senderIsOwner,
        spaceLabel: liveRoute!.spaceLabel,
        isDm: liveRoute!.mode === 'dm',
        isSharedSpace
      })
      await this.deps.bridge.sendToBotChat({
        sessionId: targetChatId,
        environment: claim.card.environment,
        prompt
      })
    } catch (err) {
      // Release claim on definite delivery refusal and restore interactive card controls.
      await this.deps.store.update((s) => {
        const cur = s.pendingCards[claim.card.cardId]
        if (cur && cur.status === 'submitting') {
          cur.status = 'open'
          delete cur.claimedByActorId
          delete cur.claimedAt
          cur.updatedAt = this.now()
        }
      })
      if (claim.card.messageName) {
        await transport
          .patchMessage(
            claim.card.messageName,
            {
              cardsV2: buildInteractiveQuestionCard({
                cardId: claim.card.cardId,
                revision: claim.card.revision,
                title: claim.card.title,
                botName: claim.card.botName,
                subtitle: liveRoute?.hostLabel ?? route.hostLabel,
                decisions: claim.card.decisions,
                allowFreeTextHint: true
              })
            },
            'cardsV2',
            { spaceName: claim.card.spaceName, priority: 'high' }
          )
          .catch((patchErr) => {
            this.deps.onLog?.(
              `card restore patch failed (${claim.card.cardId}): ${patchErr instanceof Error ? patchErr.message : String(patchErr)}`
            )
          })
      }
      this.deps.onLog?.(
        `card delivery failed (${claim.card.cardId}): ${err instanceof Error ? err.message : String(err)}`
      )
      return
    }

    await this.deps.store.update((s) => {
      const cur = s.pendingCards[claim.card.cardId]
      if (cur) {
        cur.status = 'resolved'
        cur.updatedAt = this.now()
      }
    })

    if (claim.card.messageName) {
      await transport
        .patchMessage(
          claim.card.messageName,
          {
            cardsV2: buildLockedCard({
              cardId: claim.card.cardId,
              title: claim.card.title,
              botName: claim.card.botName,
              status: 'sent_to_bot',
              actorLabel: event.actorName,
              summaryLines
            })
          },
          'cardsV2',
          { spaceName: claim.card.spaceName, priority: 'high' }
        )
        .catch((err) => {
          this.deps.onLog?.(
            `card lock patch retry needed (${claim.card.cardId}): ${err instanceof Error ? err.message : String(err)}`
          )
        })
    }
  }

  private formatCardAnswers(
    card: PendingCardRecord,
    event: NormalizedCardClickEvent
  ): string[] | null {
    if (event.actionName === 'gchat_card_choice') {
      if (card.decisions.length !== 1 || card.decisions[0].multi || card.decisions[0].options.length === 0) {
        return null
      }
      const dIdx = parseStrictIndex(event.parameters.decisionIndex ?? '0', card.decisions.length)
      if (dIdx !== 0) return null
      const decision = card.decisions[0]
      const cIdx = parseStrictIndex(event.parameters.choiceIndex, decision.options.length)
      if (cIdx === null) return null
      return [`1. ${decision.question}: ${decision.options[cIdx].label}`]
    }
    if (event.actionName !== 'gchat_card_submit') {
      return null
    }
    if (event.parameters.decisionCount !== undefined) {
      const declaredCount = parseStrictIndex(
        event.parameters.decisionCount,
        card.decisions.length + 1
      )
      if (declaredCount !== card.decisions.length) return null
    }
    const lines: string[] = []
    for (let i = 0; i < card.decisions.length; i++) {
      const decision = card.decisions[i]
      const vals = event.formInputs[`decision_${i}`]
      if (!Array.isArray(vals) || vals.length === 0) return null // all required groups must be answered
      if (decision.options.length > 0) {
        if (!decision.multi && vals.length !== 1) return null
        const seen = new Set<number>()
        const labels: string[] = []
        for (const v of vals) {
          const idx = parseStrictIndex(v, decision.options.length)
          if (idx === null) return null
          if (!seen.has(idx)) {
            seen.add(idx)
            labels.push(decision.options[idx].label)
          }
        }
        if (labels.length === 0) return null
        lines.push(`${i + 1}. ${decision.question}: ${labels.join(', ')}`)
      } else {
        const text = vals.join(' ').trim()
        if (!text) return null
        lines.push(`${i + 1}. ${decision.question}: ${text}`)
      }
    }
    return lines
  }
}
