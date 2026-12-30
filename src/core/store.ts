// Serialized, atomic, secret-free persistence over orca.storage (`storage:own`).
import type {
  AllowedUser,
  AuthMode,
  ConsoleFallbackItem,
  ImportMigrationState,
  ProvisionJobState,
  RouteRecord
} from '../protocol'
import type { CardDecision } from '../gchat/cards'
import type { MarkupSyntax } from '../gchat/markdown'
import type { PreSendBoundary } from '../orca/bridge'

export const STATE_STORAGE_KEY = 'gchat.state.v1'
export const THREAD_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const MAX_DEDUP_ENTRIES = 1_000
export const MAX_OUTBOX_OPS = 500

export type StoredConnection = {
  id: string
  appDisplayName: string
  projectId: string
  projectNumber: string
  topic: string
  subscription: string
  authMode: AuthMode
  markupSyntax: MarkupSyntax
  runtimeSaEmail: string
  operatorAccount: string | null
  keyId?: string
  keyOwnedByPlugin?: boolean
  consolePending?: boolean
  consoleUrl?: string
  consoleItems?: ConsoleFallbackItem[]
  classicPublisherNeeded?: boolean
  hostMachineLabel: string
  desiredState: 'running' | 'paused'
  lastPullAt: number | null
  lastEventAt: number | null
  totalTurnsCompleted: number
  proactiveReady: boolean
}

export type StoredRoute = RouteRecord & {
  connectionId: string
  botAgent?: string
  folderId?: string | null
}

export type ThreadBinding = {
  key: string
  connectionId: string
  routeId: string
  spaceName: string
  threadName: string
  chatId: string
  title: string
  botName: string
  routeLabel: string
  updatedAt: number
}

export type PendingCardKind = 'needs_you_readonly' | 'connector_question'
export type PendingCardStatus =
  | 'open'
  | 'submitting'
  | 'resolved'
  | 'answered_in_orca'
  | 'replaced'
  | 'expired'
  | 'closed'

export type PendingCardRecord = {
  cardId: string
  kind: PendingCardKind
  revision: number
  connectionId: string
  routeId: string
  spaceName: string
  threadName: string | null
  messageName: string | null
  chatId: string | null
  environment: string | null
  botId: string
  botName: string
  title: string
  decisions: CardDecision[]
  itemNumber?: number
  itemUid?: string
  questionEventId?: string | null
  status: PendingCardStatus
  claimedByActorId?: string
  claimedAt?: number
  createdAt: number
  updatedAt: number
  expiresAt?: number
}

export type DedupStage =
  | 'staged'
  | 'placeholder_posted'
  | 'bot_sent'
  | 'chunks_posted'
  | 'done'
  | 'failed'

export type DedupJournalEntry = {
  dedupKey: string
  connectionId: string
  routeId: string
  conversationKey: string
  spaceName: string
  threadName: string | null
  senderId: string
  senderName: string
  userText: string
  hasQuotedMessage?: boolean
  turnToken: string
  stage: DedupStage
  placeholderMessageName?: string
  placeholderRequestId?: string
  chatId?: string
  orcaRequestId?: string
  sentPrompt?: string
  preSendBoundary?: PreSendBoundary | null
  chunks?: string[]
  chunkRequestIds?: string[]
  completedChunks?: number[]
  lastError?: string
  updatedAt: number
}

export type OutboxWatermark = {
  itemLastEventId: Record<string, string>
  operationIds: string[]
}

export type PersistedConnectorState = {
  version: 1
  connection: StoredConnection | null
  routes: StoredRoute[]
  threads: Record<string, ThreadBinding>
  dmGenerations: Record<string, number>
  pendingCards: Record<string, PendingCardRecord>
  dedupJournal: Record<string, DedupJournalEntry>
  outboxWatermarks: Record<string, OutboxWatermark>
  importState: ImportMigrationState | null
  provisionJob: ProvisionJobState | null
  preferredOperatorAccount?: string | null
}

export interface StorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<unknown>
  delete(key: string): Promise<unknown>
}

export function createEmptyState(): PersistedConnectorState {
  return {
    version: 1,
    connection: null,
    routes: [],
    threads: {},
    dmGenerations: {},
    pendingCards: {},
    dedupJournal: {},
    outboxWatermarks: {},
    importState: null,
    provisionJob: null,
    preferredOperatorAccount: null
  }
}

export function cloneState<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function pruneExpiredThreadsInState(state: PersistedConnectorState, now: number): number {
  let removed = 0
  const cutoff = now - THREAD_TTL_MS
  for (const [key, binding] of Object.entries(state.threads)) {
    if (!binding || typeof binding.updatedAt !== 'number' || binding.updatedAt < cutoff) {
      delete state.threads[key]
      removed += 1
    }
  }
  return removed
}

export function pruneDedupJournalInState(
  state: PersistedConnectorState,
  maxEntries = MAX_DEDUP_ENTRIES
): number {
  const entries = Object.entries(state.dedupJournal)
  if (entries.length <= maxEntries) return 0
  entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt)
  const excess = entries.length - maxEntries
  for (let i = 0; i < excess; i++) {
    // Keep incomplete entries alive for crash recovery unless journal is critically huge.
    const [key, entry] = entries[i]
    if (entry.stage === 'done' || entry.stage === 'failed' || excess > maxEntries * 0.5) {
      delete state.dedupJournal[key]
    }
  }
  return Math.max(0, entries.length - Object.keys(state.dedupJournal).length)
}

function hydrateState(raw: unknown): PersistedConnectorState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createEmptyState()
  }
  const obj = raw as Partial<PersistedConnectorState>
  return {
    version: 1,
    connection: obj.connection ?? null,
    routes: Array.isArray(obj.routes) ? obj.routes : [],
    threads: obj.threads && typeof obj.threads === 'object' ? obj.threads : {},
    dmGenerations:
      obj.dmGenerations && typeof obj.dmGenerations === 'object' ? obj.dmGenerations : {},
    pendingCards:
      obj.pendingCards && typeof obj.pendingCards === 'object' ? obj.pendingCards : {},
    dedupJournal:
      obj.dedupJournal && typeof obj.dedupJournal === 'object' ? obj.dedupJournal : {},
    outboxWatermarks:
      obj.outboxWatermarks && typeof obj.outboxWatermarks === 'object'
        ? obj.outboxWatermarks
        : {},
    importState: obj.importState ?? null,
    provisionJob: obj.provisionJob ?? null,
    preferredOperatorAccount:
      typeof obj.preferredOperatorAccount === 'string' ? obj.preferredOperatorAccount : null
  }
}

export class ConnectorStore {
  private readonly storage: StorageLike
  private readonly now: () => number
  private cached: PersistedConnectorState | null = null
  private queue: Promise<unknown> = Promise.resolve()

  constructor(storage: StorageLike, now: () => number = () => Date.now()) {
    this.storage = storage
    this.now = now
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn)
    this.queue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  async load(): Promise<PersistedConnectorState> {
    return this.runSerialized(async () => {
      if (!this.cached) {
        const raw = await this.storage.get(STATE_STORAGE_KEY)
        this.cached = hydrateState(raw)
        const pruned = pruneExpiredThreadsInState(this.cached, this.now())
        if (pruned > 0) {
          await this.storage.set(STATE_STORAGE_KEY, cloneState(this.cached))
        }
      }
      return cloneState(this.cached)
    })
  }

  async update<T>(
    mutator: (state: PersistedConnectorState) => T | Promise<T>
  ): Promise<{ state: PersistedConnectorState; result: T }> {
    return this.runSerialized(async () => {
      if (!this.cached) {
        const raw = await this.storage.get(STATE_STORAGE_KEY)
        this.cached = hydrateState(raw)
      }
      const working = cloneState(this.cached)
      const result = await mutator(working)
      pruneExpiredThreadsInState(working, this.now())
      pruneDedupJournalInState(working)
      this.cached = working
      await this.storage.set(STATE_STORAGE_KEY, cloneState(working))
      return { state: cloneState(working), result }
    })
  }

  async claimPendingCard(
    cardId: string,
    revision: number,
    actorId: string,
    nowMs = this.now()
  ): Promise<
    | { ok: true; card: PendingCardRecord }
    | { ok: false; reason: 'missing' | 'wrong_kind' | 'stale_revision' | 'already_claimed' | 'expired' }
  > {
    const { result } = await this.update((state) => {
      const card = state.pendingCards[cardId]
      if (!card) return { ok: false as const, reason: 'missing' as const }
      if (card.kind !== 'connector_question') {
        return { ok: false as const, reason: 'wrong_kind' as const }
      }
      if (card.revision !== revision) {
        return { ok: false as const, reason: 'stale_revision' as const }
      }
      if (card.expiresAt && nowMs > card.expiresAt) {
        card.status = 'expired'
        card.updatedAt = nowMs
        return { ok: false as const, reason: 'expired' as const }
      }
      if (card.status !== 'open') {
        return { ok: false as const, reason: 'already_claimed' as const }
      }
      card.status = 'submitting'
      card.claimedByActorId = actorId
      card.claimedAt = nowMs
      card.updatedAt = nowMs
      return { ok: true as const, card: cloneState(card) }
    })
    return result
  }

  async clearAllLocalState(): Promise<void> {
    return this.runSerialized(async () => {
      this.cached = createEmptyState()
      await this.storage.delete(STATE_STORAGE_KEY)
    })
  }
}

export function sanitizeAllowedUsers(users: AllowedUser[]): AllowedUser[] {
  const seen = new Set<string>()
  const out: AllowedUser[] = []
  for (const u of users) {
    if (!u.id || seen.has(u.id)) continue
    seen.add(u.id)
    out.push(u)
  }
  return out
}
