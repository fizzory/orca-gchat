// Cloud Pub/Sub REST v1 client (unary long-poll) and single pull loop per canonical subscription.
import {
  AuthError,
  DEFAULT_HTTP_TIMEOUT_MS,
  fetchWithTimeout,
  PUBSUB_SCOPE,
  redactErrorBody,
  type FetchLike,
  type TokenProvider
} from './auth'

const PUBSUB_API_BASE = 'https://pubsub.googleapis.com/v1'
const MAX_ACK_IDS_PER_CALL = 100
const MIN_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000
const PERMANENT_ERROR_BASE_BACKOFF_MS = 30_000
const MAX_PERMANENT_ERROR_BACKOFF_MS = 300_000 // 5 minutes
const DEFAULT_PULL_TIMEOUT_MS = 45_000

export type PubSubReceivedMessage = {
  ackId: string
  messageId: string
  publishTime: string | null
  dataText: string
  attributes: Record<string, string>
  deliveryAttempt?: number
}

export type ConsumePermissionStatus = 'granted' | 'denied' | 'missing' | 'error'

export type PubSubLoopTelemetry = {
  running: boolean
  subscription: string
  lastHealthyPullAt: number | null
  lastEventAt: number | null
  consecutiveErrors: number
  lastError: string | null
}

export class PubSubHttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'PubSubHttpError'
    this.status = status
  }
}

export function isValidSubscriptionPath(subscription: string): boolean {
  return /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/subscriptions\/[A-Za-z][A-Za-z0-9._~+%:-]{2,254}$/.test(
    subscription
  )
}

export type PubSubClientOptions = {
  tokenProvider: TokenProvider
  fetchImpl?: FetchLike
  pullTimeoutMs?: number
  rpcTimeoutMs?: number
}

export class PubSubClient {
  private readonly tokenProvider: TokenProvider
  private readonly fetchImpl: FetchLike
  private readonly pullTimeoutMs: number
  private readonly rpcTimeoutMs: number

  constructor(options: PubSubClientOptions) {
    this.tokenProvider = options.tokenProvider
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.pullTimeoutMs = options.pullTimeoutMs ?? DEFAULT_PULL_TIMEOUT_MS
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
  }

  private async postJson(
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = this.rpcTimeoutMs
  ): Promise<{ ok: boolean; status: number; text: string }> {
    const token = await this.tokenProvider.getAccessToken(PUBSUB_SCOPE, signal)
    let res = await fetchWithTimeout(
      this.fetchImpl,
      `${PUBSUB_API_BASE}/${path}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify(body),
        signal
      },
      timeoutMs
    )
    if (res.status === 401) {
      this.tokenProvider.invalidate(PUBSUB_SCOPE)
      const fresh = await this.tokenProvider.getAccessToken(PUBSUB_SCOPE, signal)
      res = await fetchWithTimeout(
        this.fetchImpl,
        `${PUBSUB_API_BASE}/${path}`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${fresh}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify(body),
          signal
        },
        timeoutMs
      )
    }
    return { ok: res.ok, status: res.status, text: await res.text() }
  }

  /** Unary long-poll: intentionally omits `returnImmediately` so Google holds the request open. */
  async pull(
    subscription: string,
    maxMessages = 10,
    signal?: AbortSignal
  ): Promise<PubSubReceivedMessage[]> {
    const res = await this.postJson(
      `${subscription}:pull`,
      { maxMessages: Math.max(1, Math.min(maxMessages, 100)) },
      signal,
      this.pullTimeoutMs
    )
    if (!res.ok) {
      throw new PubSubHttpError(
        res.status,
        `Pub/Sub pull failed (HTTP ${res.status}): ${redactErrorBody(res.text)}`
      )
    }
    if (!res.text.trim()) return []
    const parsed = JSON.parse(res.text) as {
      receivedMessages?: Array<{
        ackId?: unknown
        deliveryAttempt?: unknown
        message?: {
          messageId?: unknown
          publishTime?: unknown
          data?: unknown
          attributes?: Record<string, unknown>
        }
      }>
    }
    const rawList = Array.isArray(parsed.receivedMessages) ? parsed.receivedMessages : []
    const out: PubSubReceivedMessage[] = []
    for (const item of rawList) {
      const ackId = typeof item.ackId === 'string' ? item.ackId : ''
      const msg = item.message
      const messageId = typeof msg?.messageId === 'string' ? msg.messageId : ''
      if (!ackId || !messageId) continue
      const dataB64 = typeof msg?.data === 'string' ? msg.data : ''
      const dataText = dataB64 ? Buffer.from(dataB64, 'base64').toString('utf8') : ''
      const attributes: Record<string, string> = {}
      if (msg?.attributes && typeof msg.attributes === 'object') {
        for (const [k, v] of Object.entries(msg.attributes)) {
          if (typeof v === 'string') attributes[k] = v
        }
      }
      out.push({
        ackId,
        messageId,
        publishTime: typeof msg?.publishTime === 'string' ? msg.publishTime : null,
        dataText,
        attributes,
        ...(typeof item.deliveryAttempt === 'number'
          ? { deliveryAttempt: item.deliveryAttempt }
          : {})
      })
    }
    return out
  }

  async acknowledge(
    subscription: string,
    ackIds: readonly string[],
    signal?: AbortSignal
  ): Promise<void> {
    const unique = [...new Set(ackIds.filter(Boolean))]
    for (let i = 0; i < unique.length; i += MAX_ACK_IDS_PER_CALL) {
      const chunk = unique.slice(i, i + MAX_ACK_IDS_PER_CALL)
      const res = await this.postJson(`${subscription}:acknowledge`, { ackIds: chunk }, signal)
      if (!res.ok) {
        throw new PubSubHttpError(
          res.status,
          `Pub/Sub acknowledge failed (HTTP ${res.status}): ${redactErrorBody(res.text)}`
        )
      }
    }
  }

  async modifyAckDeadline(
    subscription: string,
    ackIds: readonly string[],
    ackDeadlineSeconds: number,
    signal?: AbortSignal
  ): Promise<void> {
    const unique = [...new Set(ackIds.filter(Boolean))]
    const deadline = Math.max(0, Math.min(Math.round(ackDeadlineSeconds), 600))
    for (let i = 0; i < unique.length; i += MAX_ACK_IDS_PER_CALL) {
      const chunk = unique.slice(i, i + MAX_ACK_IDS_PER_CALL)
      const res = await this.postJson(
        `${subscription}:modifyAckDeadline`,
        { ackIds: chunk, ackDeadlineSeconds: deadline },
        signal
      )
      if (!res.ok) {
        throw new PubSubHttpError(
          res.status,
          `Pub/Sub modifyAckDeadline failed (HTTP ${res.status}): ${redactErrorBody(res.text)}`
        )
      }
    }
  }

  /** Strictly passive permission check; never leases or NACKs messages. */
  async testConsumePermission(
    subscription: string,
    signal?: AbortSignal
  ): Promise<{ status: ConsumePermissionStatus; detail: string }> {
    try {
      const res = await this.postJson(
        `${subscription}:testIamPermissions`,
        { permissions: ['pubsub.subscriptions.consume'] },
        signal
      )
      if (res.status === 404) {
        return { status: 'missing', detail: 'Subscription does not exist.' }
      }
      if (!res.ok) {
        if (res.status === 403) {
          return {
            status: 'denied',
            detail: `Permission check denied (HTTP 403): ${redactErrorBody(res.text)}`
          }
        }
        return {
          status: 'error',
          detail: `Permission check failed (HTTP ${res.status}): ${redactErrorBody(res.text)}`
        }
      }
      const parsed = JSON.parse(res.text || '{}') as { permissions?: unknown }
      const perms = Array.isArray(parsed.permissions) ? parsed.permissions : []
      if (perms.includes('pubsub.subscriptions.consume')) {
        return { status: 'granted', detail: 'Subscription consume permission granted.' }
      }
      if (perms.length === 0) {
        return {
          status: 'denied',
          detail:
            'Subscription may be missing/deleted or this credential lacks pubsub.subscriptions.consume permission.'
        }
      }
      return {
        status: 'denied',
        detail: 'Missing pubsub.subscriptions.consume on this subscription.'
      }
    } catch (err) {
      if (err instanceof AuthError) {
        return { status: 'error', detail: err.message }
      }
      return {
        status: 'error',
        detail: redactErrorBody(err instanceof Error ? err.message : String(err))
      }
    }
  }
}

export type BatchControls = {
  ack: (ackIds: readonly string[]) => Promise<void>
  extendLease: (ackIds: readonly string[], seconds: number) => Promise<void>
}

export type PubSubPullLoopOptions = {
  client: PubSubClient
  subscription: string
  maxMessages?: number
  onBatch: (messages: PubSubReceivedMessage[], controls: BatchControls) => Promise<void>
  onError?: (err: unknown) => void
  onTelemetry?: (telemetry: PubSubLoopTelemetry) => void
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  random?: () => number
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export class PubSubPullLoop {
  private readonly opts: PubSubPullLoopOptions
  private readonly now: () => number
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly random: () => number
  private abortController: AbortController | null = null
  private loopPromise: Promise<void> | null = null
  private running = false
  private lastHealthyPullAt: number | null = null
  private lastEventAt: number | null = null
  private consecutiveErrors = 0
  private lastError: string | null = null

  constructor(options: PubSubPullLoopOptions) {
    this.opts = options
    this.now = options.now ?? (() => Date.now())
    this.sleep = options.sleep ?? defaultSleep
    this.random = options.random ?? (() => Math.random())
  }

  getTelemetry(): PubSubLoopTelemetry {
    return {
      running: this.running,
      subscription: this.opts.subscription,
      lastHealthyPullAt: this.lastHealthyPullAt,
      lastEventAt: this.lastEventAt,
      consecutiveErrors: this.consecutiveErrors,
      lastError: this.lastError
    }
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.abortController = new AbortController()
    this.loopPromise = this.run(this.abortController.signal)
    this.emitTelemetry()
  }

  async stop(): Promise<void> {
    if (!this.running) return
    this.running = false
    this.abortController?.abort()
    const promise = this.loopPromise
    this.abortController = null
    this.loopPromise = null
    if (promise) {
      await promise.catch(() => {})
    }
    this.emitTelemetry()
  }

  private emitTelemetry(): void {
    this.opts.onTelemetry?.(this.getTelemetry())
  }

  private async run(signal: AbortSignal): Promise<void> {
    const controls: BatchControls = {
      ack: (ackIds) => this.opts.client.acknowledge(this.opts.subscription, ackIds, signal),
      extendLease: (ackIds, seconds) =>
        this.opts.client.modifyAckDeadline(this.opts.subscription, ackIds, seconds, signal)
    }

    while (!signal.aborted && this.running) {
      try {
        const messages = await this.opts.client.pull(
          this.opts.subscription,
          this.opts.maxMessages ?? 10,
          signal
        )
        if (signal.aborted) break
        this.lastHealthyPullAt = this.now()
        this.consecutiveErrors = 0
        this.lastError = null
        if (messages.length > 0) {
          this.lastEventAt = this.now()
          this.emitTelemetry()
          await this.opts.onBatch(messages, controls)
        } else {
          this.emitTelemetry()
        }
      } catch (err) {
        if (signal.aborted || !this.running) break
        this.consecutiveErrors += 1
        this.lastError = redactErrorBody(err instanceof Error ? err.message : String(err))
        this.emitTelemetry()
        this.opts.onError?.(err)

        // Back off up to 5 minutes on permanent auth/permission failures instead of hammering every 30s.
        const isPermanentAuthError =
          (err instanceof AuthError &&
            (err.code === 'reauth_required' ||
              err.code === 'invalid_key' ||
              err.code === 'impersonation_denied' ||
              err.status === 403)) ||
          (err instanceof PubSubHttpError && err.status === 403)
        const base = isPermanentAuthError
          ? Math.min(
              MAX_PERMANENT_ERROR_BACKOFF_MS,
              PERMANENT_ERROR_BASE_BACKOFF_MS * Math.pow(2, Math.min(this.consecutiveErrors - 1, 4))
            )
          : Math.min(
              MAX_BACKOFF_MS,
              MIN_BACKOFF_MS * Math.pow(2, Math.min(this.consecutiveErrors - 1, 5))
            )
        const jitter = Math.floor(base * 0.2 * this.random())
        await this.sleep(base + jitter, signal)
      }
    }
  }
}
