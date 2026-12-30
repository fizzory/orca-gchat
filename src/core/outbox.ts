// Tunnel-free Paired Item Outbox and bi-directional read-only needs_you card reconciliation.
import { createHash } from 'node:crypto'
import {
  buildInteractiveQuestionCard,
  buildLockedCard,
  buildReadOnlyNeedsYouCard,
  type CardDecision
} from '../gchat/cards'
import { formatForGoogleChat } from '../gchat/markdown'
import type { TransportAdapter } from '../gchat/transport'
import type { BotItemEvent, BotItemSummary, OrcaBridge } from '../orca/bridge'
import {
  MAX_OUTBOX_OPS,
  type ConnectorStore,
  type PendingCardRecord,
  type StoredConnection,
  type StoredRoute,
  type ThreadBinding
} from './store'

export const OUTBOX_FENCE_TAG = 'orca-gchat-outbox-v1'
const MAX_LIST_PAGES = 5
const MAX_SHOW_PAGES = 10
const MAX_OUTBOX_TEXT_LEN = 16_000

export type OutboxPostThreadCommand = {
  version: 1
  opId: string
  type: 'post_thread'
  spaceName: string
  title?: string
  text: string
}

export type OutboxAskCardCommand = {
  version: 1
  opId: string
  type: 'ask_card'
  spaceName: string
  threadName?: string
  title: string
  decisions: CardDecision[]
}

export type OutboxCommand = OutboxPostThreadCommand | OutboxAskCardCommand

export function sanitizeOpRequestId(opId: string): string {
  const hash = createHash('sha256').update(opId).digest('hex').slice(0, 12)
  const slug = opId.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 44)
  return `outbox-${slug}-${hash}`
}

export function makeOutboxCardId(opId: string): string {
  const hash = createHash('sha256').update(opId).digest('hex').slice(0, 12)
  const slug = opId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
  return `oc-${slug}-${hash}`
}

function parseDecisionList(raw: unknown): CardDecision[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10) return null
  const out: CardDecision[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null
    const d = item as Record<string, unknown>
    const question = typeof d.question === 'string' ? d.question.trim() : ''
    if (!question) return null
    if (d.options !== undefined && !Array.isArray(d.options)) return null
    const rawOpts = Array.isArray(d.options) ? d.options : []
    if (rawOpts.length > 10) return null
    const options: CardDecision['options'] = []
    for (const o of rawOpts) {
      if (!o || typeof o !== 'object') return null
      const opt = o as Record<string, unknown>
      const label = typeof opt.label === 'string' ? opt.label.trim() : ''
      if (!label) return null
      options.push({
        label,
        ...(typeof opt.detail === 'string' ? { detail: opt.detail } : {}),
        recommended: opt.recommended === true
      })
    }
    out.push({ question, multi: d.multi === true, options })
  }
  return out
}

export function parseOutboxPayload(text: string): OutboxCommand | null {
  if (!text || !text.includes(OUTBOX_FENCE_TAG)) return null
  const re = new RegExp(`\`\`\`${OUTBOX_FENCE_TAG}\\s*\\n([\\s\\S]*?)\\n\`\`\``)
  const match = re.exec(text)
  if (!match) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(match[1])
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  if (obj.version !== 1) return null
  const opId = typeof obj.opId === 'string' ? obj.opId.trim() : ''
  const spaceName = typeof obj.spaceName === 'string' ? obj.spaceName.trim() : ''
  if (!opId || !/^spaces\/[A-Za-z0-9._-]+$/.test(spaceName)) return null

  if (obj.type === 'post_thread') {
    const bodyText = typeof obj.text === 'string' ? obj.text.trim() : ''
    if (!bodyText || bodyText.length > MAX_OUTBOX_TEXT_LEN) return null
    return {
      version: 1,
      opId,
      type: 'post_thread',
      spaceName,
      ...(typeof obj.title === 'string' && obj.title.trim() ? { title: obj.title.trim().slice(0, 120) } : {}),
      text: bodyText
    }
  }

  if (obj.type === 'ask_card') {
    const title = typeof obj.title === 'string' ? obj.title.trim() : ''
    const decisions = parseDecisionList(obj.decisions)
    if (!title || !decisions) return null
    return {
      version: 1,
      opId,
      type: 'ask_card',
      spaceName,
      ...(typeof obj.threadName === 'string' && obj.threadName.trim()
        ? { threadName: obj.threadName.trim() }
        : {}),
      title: title.slice(0, 120),
      decisions
    }
  }

  return null
}

function watermarkKey(environment: string | null, botId: string): string {
  return `${environment ?? 'local'}:${botId}`
}

export function needsYouCardId(
  connectionId: string,
  environment: string | null,
  botId: string,
  itemUid: string,
  questionEventId: string | null
): string {
  const tuple = JSON.stringify([
    connectionId,
    environment ?? 'local',
    botId,
    itemUid,
    questionEventId ?? 'none'
  ])
  const hash = createHash('sha256').update(tuple).digest('hex').slice(0, 32)
  return `ny-${hash}`
}

export type OutboxPollerDeps = {
  store: ConnectorStore
  bridge: OrcaBridge
  getTransport: (conn: StoredConnection) => Promise<TransportAdapter>
  getPollIntervalSec?: () => Promise<number>
  onLog?: (msg: string) => void
  now?: () => number
  random?: () => number
}

export class OutboxPoller {
  private readonly deps: OutboxPollerDeps
  private readonly now: () => number
  private readonly random: () => number
  private timer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private polling = false

  constructor(deps: OutboxPollerDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
    this.random = deps.random ?? (() => Math.random())
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.scheduleNext(1_000)
  }

  stop(): void {
    this.running = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  async triggerNow(): Promise<void> {
    if (this.polling) return
    await this.pollOnce()
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      void this.tick()
    }, delayMs)
  }

  private async tick(): Promise<void> {
    if (!this.running) return
    let hadActivity = false
    try {
      hadActivity = await this.pollOnce()
    } catch (err) {
      this.deps.onLog?.(
        `outbox poll error: ${err instanceof Error ? err.message : String(err)}`
      )
    }
    const rawBaseSec = (await this.deps.getPollIntervalSec?.()) ?? 10
    const baseSec = Math.max(1, rawBaseSec)
    const effectiveSec = hadActivity ? baseSec : Math.max(baseSec, Math.min(30, baseSec * 3))
    const jitter = 0.85 + this.random() * 0.3
    this.scheduleNext(Math.round(effectiveSec * 1000 * jitter))
  }

  async pollOnce(): Promise<boolean> {
    if (this.polling) return false
    this.polling = true
    let hadActivity = false
    try {
      const state = await this.deps.store.load()
      const conn = state.connection
      if (!conn || conn.desiredState !== 'running' || state.routes.length === 0) {
        return false
      }

      // Deduplicate active (environment, botId) targets.
      const targets = new Map<string, { environment: string | null; botId: string; botName: string }>()
      for (const route of state.routes) {
        const key = watermarkKey(route.environment, route.botId)
        if (!targets.has(key)) {
          targets.set(key, {
            environment: route.environment,
            botId: route.botId,
            botName: route.botName
          })
        }
      }

      let transport: TransportAdapter
      try {
        transport = await this.deps.getTransport(conn)
      } catch (err) {
        this.deps.onLog?.(
          `outbox transport unavailable: ${err instanceof Error ? err.message : String(err)}`
        )
        return false
      }
      for (const [wmKey, target] of targets.entries()) {
        const active = await this.pollTarget(conn, wmKey, target, transport)
        if (active) hadActivity = true
      }
      return hadActivity
    } finally {
      this.polling = false
    }
  }

  private async listAllItems(
    botId: string,
    environment: string | null
  ): Promise<BotItemSummary[]> {
    const items: BotItemSummary[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await this.deps.bridge.listBotItems({
        botId,
        environment,
        all: true,
        limit: 50,
        cursor
      })
      items.push(...res.items)
      if (!res.nextCursor) break
      cursor = res.nextCursor
    }
    return items
  }

  private async showAllItemEvents(
    itemId: number,
    environment: string | null,
    afterEventId: string | null
  ): Promise<{ item: BotItemSummary | null; events: BotItemEvent[]; truncated: boolean }> {
    const events: BotItemEvent[] = []
    const seenIds = new Set<string>()
    let item: BotItemSummary | null = null
    let cursorAfter = afterEventId
    let truncated = false

    for (let page = 0; page < MAX_SHOW_PAGES; page++) {
      const res = await this.deps.bridge.showBotItem({
        itemId,
        environment,
        afterEventId: cursorAfter
      })
      if (res.item) item = res.item
      for (const evt of res.events) {
        if (!seenIds.has(evt.eventId)) {
          seenIds.add(evt.eventId)
          events.push(evt)
        }
      }
      if (!res.nextCursor || res.events.length === 0) {
        truncated = false
        break
      }
      const lastId = res.events[res.events.length - 1].eventId
      if (!lastId || lastId === cursorAfter) {
        truncated = true
        break
      }
      cursorAfter = lastId
      truncated = page === MAX_SHOW_PAGES - 1
    }

    return { item, events, truncated }
  }

  private async pollTarget(
    conn: StoredConnection,
    wmKey: string,
    target: { environment: string | null; botId: string; botName: string },
    transport: TransportAdapter
  ): Promise<boolean> {
    let items: BotItemSummary[]
    try {
      items = await this.listAllItems(target.botId, target.environment)
    } catch (err) {
      // Never falsely resolve cards when a host/poll fails.
      this.deps.onLog?.(
        `outbox list failed (${wmKey}): ${err instanceof Error ? err.message : String(err)}`
      )
      return false
    }

    const snap = await this.deps.store.load()
    const routesForTarget = snap.routes.filter(
      (r) =>
        r.connectionId === conn.id &&
        r.botId === target.botId &&
        r.environment === target.environment
    )
    const openNeedsYouCards = Object.values(snap.pendingCards).filter(
      (c) =>
        c.kind === 'needs_you_readonly' &&
        c.status === 'open' &&
        c.connectionId === conn.id &&
        c.botId === target.botId &&
        c.environment === target.environment
    )

    const itemsByUid = new Map(items.map((i) => [i.uid, i]))
    let hadActivity = openNeedsYouCards.length > 0

    // 1. Reconcile open read-only needs_you cards first.
    for (const card of openNeedsYouCards) {
      const item = card.itemUid ? itemsByUid.get(card.itemUid) : undefined
      if (!item) continue // absent from capped page is unknown, not closed
      if (item.status === 'needs_you' && item.question?.eventId === card.questionEventId) {
        continue
      }

      let nextStatus: PendingCardRecord['status'] = 'closed'
      if (item.status === 'needs_you' && item.question?.eventId !== card.questionEventId) {
        nextStatus = 'replaced'
      } else {
        try {
          const detail = await this.showAllItemEvents(
            item.id,
            target.environment,
            card.questionEventId ?? null
          )
          const ownerAnswered =
            Boolean(card.questionEventId) &&
            detail.events.some(
              (e) =>
                e.kind === 'commented' &&
                e.actor?.kind === 'owner' &&
                e.data.answers === card.questionEventId
            )
          nextStatus = ownerAnswered ? 'answered_in_orca' : 'closed'
        } catch (err) {
          this.deps.onLog?.(
            `needs_you show failed (item #${item.id}): ${err instanceof Error ? err.message : String(err)}`
          )
          // Leave untouched on transient CLI failure.
          continue
        }
      }

      if (card.messageName) {
        try {
          await transport.patchMessage(
            card.messageName,
            {
              cardsV2: buildLockedCard({
                cardId: card.cardId,
                title: card.title,
                botName: card.botName,
                status:
                  nextStatus === 'answered_in_orca'
                    ? 'answered_in_orca'
                    : nextStatus === 'replaced'
                      ? 'replaced'
                      : 'closed'
              })
            },
            'cardsV2',
            { spaceName: card.spaceName, priority: 'high' }
          )
        } catch (err) {
          this.deps.onLog?.(
            `needs_you reconcile patch failed (${card.cardId}): ${err instanceof Error ? err.message : String(err)}`
          )
          // Keep status open so the next poll retries the patch.
          continue
        }
      }
      await this.deps.store.update((s) => {
        const cur = s.pendingCards[card.cardId]
        if (cur) {
          cur.status = nextStatus
          cur.updatedAt = this.now()
        }
      })
    }

    // 2. Inspect items for new outbox comments and mapped needs_you mirroring.
    const wm = snap.outboxWatermarks[wmKey] ?? { itemLastEventId: {}, operationIds: [] }

    for (const item of items) {
      if (item.status === 'needs_you') hadActivity = true
      const itemKey = String(item.id)
      const prevEventId = wm.itemLastEventId[itemKey] ?? null

      // 2a. Mirror native needs_you ONLY when item.chatId maps uniquely to one live route/thread.
      if (item.status === 'needs_you' && item.chatId && item.question) {
        const latestState = await this.deps.store.load()
        if (
          latestState.connection?.id === conn.id &&
          latestState.connection.desiredState === 'running'
        ) {
          const liveTargetRoutes = latestState.routes.filter(
            (r) =>
              r.connectionId === conn.id &&
              r.botId === target.botId &&
              r.environment === target.environment
          )
          const liveThreads = Object.values(latestState.threads).filter(
            (t) => t.connectionId === conn.id && t.chatId === item.chatId
          )
          const uniqueDestMatches = new Map<
            string,
            { thread: ThreadBinding; route: StoredRoute }
          >()
          for (const t of liveThreads) {
            const matchedRoute = liveTargetRoutes.find((r) => r.id === t.routeId)
            if (!matchedRoute) continue
            const destKey = `${matchedRoute.id}:${t.spaceName}:${matchedRoute.mode === 'dm' ? '' : t.threadName}`
            if (!uniqueDestMatches.has(destKey)) {
              uniqueDestMatches.set(destKey, { thread: t, route: matchedRoute })
            }
          }

          if (uniqueDestMatches.size > 1) {
            this.deps.onLog?.(
              `needs_you mirror skipped (item #${item.id}): ambiguous chatId binding (${uniqueDestMatches.size} destinations)`
            )
          } else if (uniqueDestMatches.size === 1) {
            const { thread: matchingThread, route: matchingRoute } = [
              ...uniqueDestMatches.values()
            ][0]
            const cId = needsYouCardId(
              conn.id,
              target.environment,
              target.botId,
              item.uid,
              item.question.eventId
            )
            if (!latestState.pendingCards[cId]) {
              const cardPayload = buildReadOnlyNeedsYouCard({
                cardId: cId,
                itemNumber: item.id,
                title: item.title,
                botName: target.botName,
                hostLabel: matchingRoute.hostLabel,
                decisions: item.question.decisions,
                questionText: item.question.text
              })
              const isDm = matchingRoute.mode === 'dm'
              const replyThreadName = isDm ? undefined : (matchingThread.threadName || undefined)
              try {
                const created = await transport.createMessage(
                  matchingThread.spaceName,
                  { cardsV2: cardPayload },
                  {
                    threadName: replyThreadName,
                    replyOption: replyThreadName ? 'REPLY_MESSAGE_OR_FAIL' : undefined,
                    requestId: cId,
                    priority: 'normal'
                  }
                )
                await this.deps.store.update((s) => {
                  s.pendingCards[cId] = {
                    cardId: cId,
                    kind: 'needs_you_readonly',
                    revision: item.version,
                    connectionId: conn.id,
                    routeId: matchingRoute.id,
                    spaceName: matchingThread.spaceName,
                    threadName: isDm ? null : (replyThreadName ?? created.threadName ?? null),
                    messageName: created.name,
                    chatId: item.chatId,
                    environment: target.environment,
                    botId: target.botId,
                    botName: target.botName,
                    title: item.title,
                    decisions: item.question?.decisions ?? [],
                    itemNumber: item.id,
                    itemUid: item.uid,
                    questionEventId: item.question?.eventId ?? null,
                    status: 'open',
                    createdAt: this.now(),
                    updatedAt: this.now()
                  }
                })
              } catch (err) {
                this.deps.onLog?.(
                  `needs_you mirror create failed (item #${item.id}): ${err instanceof Error ? err.message : String(err)}`
                )
              }
            }
          }
        }
      }

      // 2b. Check outbox comments only when item.lastEventId changed.
      if (item.lastEventId && item.lastEventId === prevEventId) continue

      let detail: { item: BotItemSummary | null; events: BotItemEvent[]; truncated: boolean }
      try {
        detail = await this.showAllItemEvents(item.id, target.environment, prevEventId)
      } catch (err) {
        this.deps.onLog?.(
          `outbox show failed (item #${item.id}): ${err instanceof Error ? err.message : String(err)}`
        )
        continue
      }

      let deliveredAll = true
      let lastProcessedEventId: string | null = null
      for (const evt of detail.events) {
        if (evt.kind !== 'commented') {
          lastProcessedEventId = evt.eventId
          continue
        }
        // Strictly validate bot actor matching this exact target botId + chatId.
        if (
          evt.actor?.kind !== 'bot' ||
          evt.actor.botId !== target.botId ||
          !evt.actor.chatId
        ) {
          lastProcessedEventId = evt.eventId
          continue
        }
        // Validate item.chatId (when non-null) matches evt.actor.chatId.
        if (item.chatId !== null && evt.actor.chatId !== item.chatId) {
          this.deps.onLog?.(
            `outbox skipped (item #${item.id} ${evt.eventId}): actor chatId does not match item chatId`
          )
          lastProcessedEventId = evt.eventId
          continue
        }
        const rawText = typeof evt.data.text === 'string' ? evt.data.text : ''
        const cmd = parseOutboxPayload(rawText)
        if (!cmd) {
          lastProcessedEventId = evt.eventId
          continue
        }

        const freshState = await this.deps.store.load()
        if (
          freshState.connection?.id !== conn.id ||
          freshState.connection.desiredState !== 'running'
        ) {
          deliveredAll = false
          break
        }
        const curWm = freshState.outboxWatermarks[wmKey] ?? {
          itemLastEventId: {},
          operationIds: []
        }
        if (curWm.operationIds.includes(cmd.opId)) {
          lastProcessedEventId = evt.eventId
          continue
        }

        // Re-verify live route right before each outbox write.
        const route = freshState.routes.find(
          (r) =>
            r.connectionId === conn.id &&
            r.botId === target.botId &&
            r.environment === target.environment &&
            r.spaceName === cmd.spaceName
        )
        if (!route) {
          lastProcessedEventId = evt.eventId
          continue // deny arbitrary or removed Space targets
        }

        // Ensure source chatId is not already bound to a different Space/DM route.
        const sourceChatId = evt.actor.chatId
        const boundToOtherRoute = Object.values(freshState.threads).some(
          (t) =>
            t.connectionId === conn.id &&
            t.chatId === sourceChatId &&
            (t.routeId !== route.id || t.spaceName !== route.spaceName)
        )
        if (boundToOtherRoute) {
          this.deps.onLog?.(
            `outbox skipped (${cmd.opId}): source chatId is already bound to a different route`
          )
          lastProcessedEventId = evt.eventId
          continue
        }

        // For Space ask_card with threadName, enforce parent Space prefix and refuse cross-chat rebind.
        if (route.mode === 'space' && cmd.type === 'ask_card' && cmd.threadName) {
          const expectedPrefix = `${route.spaceName}/threads/`
          if (
            !cmd.threadName.startsWith(expectedPrefix) ||
            cmd.threadName.length <= expectedPrefix.length
          ) {
            this.deps.onLog?.(
              `outbox skipped (${cmd.opId}): threadName does not belong to ${route.spaceName}`
            )
            lastProcessedEventId = evt.eventId
            continue
          }
          const existingThreadKey = `${conn.id}:thr:${route.spaceName}:${cmd.threadName}`
          const existingThread = freshState.threads[existingThreadKey]
          if (existingThread && existingThread.chatId !== sourceChatId) {
            this.deps.onLog?.(
              `outbox skipped (${cmd.opId}): thread ${cmd.threadName} is already bound to a different chatId`
            )
            lastProcessedEventId = evt.eventId
            continue
          }
        }

        try {
          await this.deliverOutboxCommand(conn, route, sourceChatId, cmd, transport)
          await this.deps.store.update((s) => {
            const entry = s.outboxWatermarks[wmKey] ?? {
              itemLastEventId: {},
              operationIds: []
            }
            entry.operationIds.push(cmd.opId)
            if (entry.operationIds.length > MAX_OUTBOX_OPS) {
              entry.operationIds = entry.operationIds.slice(-MAX_OUTBOX_OPS)
            }
            s.outboxWatermarks[wmKey] = entry
          })
          lastProcessedEventId = evt.eventId
          hadActivity = true
        } catch (err) {
          deliveredAll = false
          this.deps.onLog?.(
            `outbox delivery failed (${cmd.opId}): ${err instanceof Error ? err.message : String(err)}`
          )
          break
        }
      }

      // Advance cursor strictly to the last processed event ID (only when delivery succeeded).
      if (deliveredAll && lastProcessedEventId) {
        await this.deps.store.update((s) => {
          const entry = s.outboxWatermarks[wmKey] ?? {
            itemLastEventId: {},
            operationIds: []
          }
          entry.itemLastEventId[itemKey] = lastProcessedEventId!
          s.outboxWatermarks[wmKey] = entry
        })
      }
    }

    return hadActivity
  }

  private async deliverOutboxCommand(
    conn: StoredConnection,
    route: StoredRoute,
    sourceChatId: string,
    cmd: OutboxCommand,
    transport: TransportAdapter
  ): Promise<void> {
    const reqId = sanitizeOpRequestId(cmd.opId)
    if (cmd.type === 'post_thread') {
      const formatted = formatForGoogleChat(cmd.text, conn.markupSyntax)
      const created = await transport.createMessage(
        route.spaceName,
        { text: formatted },
        { requestId: reqId, priority: 'normal' }
      )
      if (route.mode === 'space' && created.threadName) {
        const key = `${conn.id}:thr:${route.spaceName}:${created.threadName}`
        const binding: ThreadBinding = {
          key,
          connectionId: conn.id,
          routeId: route.id,
          spaceName: route.spaceName,
          threadName: created.threadName,
          chatId: sourceChatId,
          title: cmd.title ?? cmd.text.slice(0, 64),
          botName: route.botName,
          routeLabel: route.spaceLabel,
          updatedAt: this.now()
        }
        await this.deps.store.update((s) => {
          const existing = s.threads[key]
          if (existing && existing.chatId !== sourceChatId) return
          s.threads[key] = binding
        })
      }
      return
    }

    const cardId = makeOutboxCardId(cmd.opId)
    const cardsV2 = buildInteractiveQuestionCard({
      cardId,
      revision: 1,
      title: cmd.title,
      botName: route.botName,
      subtitle: route.hostLabel,
      decisions: cmd.decisions,
      allowFreeTextHint: true
    })
    const isDm = route.mode === 'dm'
    const replyThreadName = isDm ? undefined : cmd.threadName
    const created = await transport.createMessage(
      route.spaceName,
      { cardsV2 },
      {
        threadName: replyThreadName,
        replyOption: replyThreadName ? 'REPLY_MESSAGE_OR_FAIL' : undefined,
        requestId: reqId,
        priority: 'normal'
      }
    )
    await this.deps.store.update((s) => {
      s.pendingCards[cardId] = {
        cardId,
        kind: 'connector_question',
        revision: 1,
        connectionId: conn.id,
        routeId: route.id,
        spaceName: route.spaceName,
        threadName: isDm ? null : created.threadName,
        messageName: created.name,
        chatId: sourceChatId,
        environment: route.environment,
        botId: route.botId,
        botName: route.botName,
        title: cmd.title,
        decisions: cmd.decisions,
        status: 'open',
        createdAt: this.now(),
        updatedAt: this.now()
      }
      if (!isDm && created.threadName) {
        const key = `${conn.id}:thr:${route.spaceName}:${created.threadName}`
        const existing = s.threads[key]
        if (!existing || existing.chatId === sourceChatId) {
          s.threads[key] = {
            key,
            connectionId: conn.id,
            routeId: route.id,
            spaceName: route.spaceName,
            threadName: created.threadName,
            chatId: sourceChatId,
            title: cmd.title,
            botName: route.botName,
            routeLabel: route.spaceLabel,
            updatedAt: this.now()
          }
        }
      }
    })
  }
}
