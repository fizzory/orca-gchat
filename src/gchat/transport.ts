// TransportAdapter interface and Google Chat REST v1 client with per-Space write pacing.
import {
  GCHAT_SCOPE,
  redactErrorBody,
  type FetchLike,
  type TokenProvider
} from './auth'
import type { GoogleChatCardV2 } from './cards'

const CHAT_API_BASE = 'https://chat.googleapis.com/v1'
const DEFAULT_MIN_SPACE_WRITE_INTERVAL_MS = 1_050
const MAX_RETRY_ATTEMPTS = 4

export type ChatMessagePayload = {
  text?: string
  cardsV2?: GoogleChatCardV2[]
}

export type CreateMessageOptions = {
  threadName?: string
  replyOption?: 'REPLY_MESSAGE_OR_FAIL' | 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD'
  requestId?: string
  priority?: 'high' | 'normal' | 'low'
}

export type CreatedChatMessage = {
  name: string
  threadName: string | null
  text: string
}

export type ChatSpaceInfo = {
  name: string
  displayName: string
  spaceType: 'DIRECT_MESSAGE' | 'SPACE' | 'GROUP_CHAT' | 'UNKNOWN'
  singleUserBotDm: boolean
  spaceUri?: string
}

export type PostChunkedParams = {
  spaceName: string
  threadName?: string
  replyOption?: 'REPLY_MESSAGE_OR_FAIL' | 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD'
  flat?: boolean
  chunks: string[]
  placeholderMessageName?: string
  chunkRequestIds: string[]
  completedChunks?: number[]
  onChunkDone?: (chunkIndex: number, messageName: string) => Promise<void>
}

export interface TransportAdapter {
  createMessage(
    spaceName: string,
    body: ChatMessagePayload,
    options?: CreateMessageOptions
  ): Promise<CreatedChatMessage>
  patchMessage(
    messageName: string,
    body: ChatMessagePayload,
    updateMask: 'text' | 'cardsV2' | 'text,cardsV2',
    options?: { spaceName?: string; priority?: 'high' | 'normal' | 'low' }
  ): Promise<CreatedChatMessage>
  getSpace(spaceName: string): Promise<ChatSpaceInfo>
  findDirectMessage(userId: string): Promise<ChatSpaceInfo | null>
  listSpaces(): Promise<ChatSpaceInfo[]>
  postChunked(params: PostChunkedParams): Promise<{
    threadName: string | null
    messageNames: string[]
  }>
}

export class ChatApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ChatApiError'
    this.status = status
  }
}

type PacedTask = {
  priority: number // lower = earlier
  seq: number
  run: () => Promise<void>
}

class SpaceWritePacer {
  private readonly minIntervalMs: number
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly queues = new Map<string, PacedTask[]>()
  private readonly draining = new Set<string>()
  private readonly lastWriteAt = new Map<string, number>()
  private seq = 0

  constructor(
    minIntervalMs: number,
    now: () => number,
    sleep: (ms: number) => Promise<void>
  ) {
    this.minIntervalMs = minIntervalMs
    this.now = now
    this.sleep = sleep
  }

  enqueue<T>(
    spaceKey: string,
    priority: 'high' | 'normal' | 'low',
    fn: () => Promise<T>
  ): Promise<T> {
    const prioNum = priority === 'high' ? 0 : priority === 'normal' ? 1 : 2
    return new Promise<T>((resolve, reject) => {
      const task: PacedTask = {
        priority: prioNum,
        seq: this.seq++,
        run: async () => {
          try {
            resolve(await fn())
          } catch (err) {
            reject(err)
          }
        }
      }
      const queue = this.queues.get(spaceKey) ?? []
      queue.push(task)
      queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq)
      this.queues.set(spaceKey, queue)
      if (!this.draining.has(spaceKey)) {
        void this.drain(spaceKey)
      }
    })
  }

  private async drain(spaceKey: string): Promise<void> {
    this.draining.add(spaceKey)
    try {
      while (true) {
        const queue = this.queues.get(spaceKey)
        if (!queue || queue.length === 0) {
          this.queues.delete(spaceKey)
          break
        }
        const task = queue.shift()!
        const prev = this.lastWriteAt.get(spaceKey) ?? 0
        const waitMs = prev > 0 ? prev + this.minIntervalMs - this.now() : 0
        if (waitMs > 0) {
          await this.sleep(waitMs)
        }
        await task.run()
        this.lastWriteAt.set(spaceKey, this.now())
      }
    } finally {
      this.draining.delete(spaceKey)
    }
  }
}

function parseSpaceInfo(raw: Record<string, unknown>): ChatSpaceInfo {
  const st = raw.spaceType ?? raw.type
  const spaceType: ChatSpaceInfo['spaceType'] =
    st === 'DIRECT_MESSAGE' || st === 'DM'
      ? 'DIRECT_MESSAGE'
      : st === 'SPACE' || st === 'ROOM'
        ? 'SPACE'
        : st === 'GROUP_CHAT'
          ? 'GROUP_CHAT'
          : 'UNKNOWN'
  return {
    name: typeof raw.name === 'string' ? raw.name : '',
    displayName: typeof raw.displayName === 'string' ? raw.displayName : '',
    spaceType,
    singleUserBotDm: raw.singleUserBotDm === true,
    ...(typeof raw.spaceUri === 'string' ? { spaceUri: raw.spaceUri } : {})
  }
}

function extractSpaceFromMessageName(messageName: string): string {
  const match = /^(spaces\/[^/]+)\/messages\//.exec(messageName)
  return match ? match[1] : messageName
}

function parseRetryAfterMs(headerVal: string | null, attempt: number, random: () => number): number {
  if (headerVal) {
    const secs = Number(headerVal)
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(30_000, Math.round(secs * 1000))
    }
  }
  const base = Math.min(16_000, 1_000 * Math.pow(2, attempt))
  return base + Math.floor(base * 0.25 * random())
}

export type GoogleChatRestTransportOptions = {
  tokenProvider: TokenProvider
  fetchImpl?: FetchLike
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  random?: () => number
  minSpaceWriteIntervalMs?: number
}

export class GoogleChatRestTransport implements TransportAdapter {
  private readonly tokenProvider: TokenProvider
  private readonly fetchImpl: FetchLike
  private readonly sleep: (ms: number) => Promise<void>
  private readonly random: () => number
  private readonly pacer: SpaceWritePacer

  constructor(options: GoogleChatRestTransportOptions) {
    this.tokenProvider = options.tokenProvider
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    const now = options.now ?? (() => Date.now())
    this.random = options.random ?? (() => Math.random())
    this.pacer = new SpaceWritePacer(
      options.minSpaceWriteIntervalMs ?? DEFAULT_MIN_SPACE_WRITE_INTERVAL_MS,
      now,
      this.sleep
    )
  }

  private async requestWithRetry(
    url: string,
    init: { method: string; body?: string },
    pacing?: { spaceKey: string; priority: 'high' | 'normal' | 'low' }
  ): Promise<{ ok: boolean; status: number; text: string }> {
    let refreshedAuth = false
    for (let attempt = 0; attempt < MAX_RETRY_ATTEMPTS; attempt++) {
      const executeAttempt = async () => {
        const token = await this.tokenProvider.getAccessToken(GCHAT_SCOPE)
        const res = await this.fetchImpl(url, {
          method: init.method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(init.body ? { 'content-type': 'application/json' } : {})
          },
          ...(init.body ? { body: init.body } : {})
        })
        const text = await res.text()
        return { res, text }
      }
      const { res, text } = pacing
        ? await this.pacer.enqueue(pacing.spaceKey, pacing.priority, executeAttempt)
        : await executeAttempt()
      if (res.status === 401 && !refreshedAuth) {
        refreshedAuth = true
        this.tokenProvider.invalidate(GCHAT_SCOPE)
        continue
      }
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRY_ATTEMPTS - 1) {
        const delayMs = parseRetryAfterMs(res.headers.get('retry-after'), attempt, this.random)
        if (delayMs > 0) {
          await this.sleep(delayMs)
        }
        continue
      }
      return { ok: res.ok, status: res.status, text }
    }
    throw new ChatApiError(503, 'Google Chat API request exceeded retry attempts.')
  }

  async createMessage(
    spaceName: string,
    body: ChatMessagePayload,
    options: CreateMessageOptions = {}
  ): Promise<CreatedChatMessage> {
    const query = new URLSearchParams()
    if (options.requestId) {
      query.set('requestId', options.requestId)
    }
    // Never pass messageReplyOption on a bare root create (Google Chat returns HTTP 400).
    const payload: Record<string, unknown> = {}
    if (body.text !== undefined) payload.text = body.text
    if (body.cardsV2 !== undefined) payload.cardsV2 = body.cardsV2
    if (options.threadName) {
      payload.thread = { name: options.threadName }
      query.set(
        'messageReplyOption',
        options.replyOption ?? 'REPLY_MESSAGE_OR_FAIL'
      )
    }
    const qs = query.toString()
    const url = `${CHAT_API_BASE}/${spaceName}/messages${qs ? `?${qs}` : ''}`

    const res = await this.requestWithRetry(
      url,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      },
      { spaceKey: spaceName, priority: options.priority ?? 'normal' }
    )
    if (!res.ok) {
      throw new ChatApiError(
        res.status,
        `Chat messages.create failed (HTTP ${res.status}): ${redactErrorBody(res.text)}`
      )
    }
    const parsed = JSON.parse(res.text) as {
      name?: unknown
      thread?: { name?: unknown }
      text?: unknown
    }
    return {
      name: typeof parsed.name === 'string' ? parsed.name : '',
      threadName: typeof parsed.thread?.name === 'string' ? parsed.thread.name : null,
      text: typeof parsed.text === 'string' ? parsed.text : ''
    }
  }

  async patchMessage(
    messageName: string,
    body: ChatMessagePayload,
    updateMask: 'text' | 'cardsV2' | 'text,cardsV2',
    options: { spaceName?: string; priority?: 'high' | 'normal' | 'low' } = {}
  ): Promise<CreatedChatMessage> {
    const spaceKey = options.spaceName ?? extractSpaceFromMessageName(messageName)
    const payload: Record<string, unknown> = {}
    if (updateMask.includes('text') && body.text !== undefined) payload.text = body.text
    if (updateMask.includes('cardsV2') && body.cardsV2 !== undefined) payload.cardsV2 = body.cardsV2
    const url = `${CHAT_API_BASE}/${messageName}?updateMask=${encodeURIComponent(updateMask)}`

    const res = await this.requestWithRetry(
      url,
      {
        method: 'PATCH',
        body: JSON.stringify(payload)
      },
      { spaceKey, priority: options.priority ?? 'normal' }
    )
    if (!res.ok) {
      throw new ChatApiError(
        res.status,
        `Chat messages.patch failed (HTTP ${res.status}): ${redactErrorBody(res.text)}`
      )
    }
    const parsed = JSON.parse(res.text) as {
      name?: unknown
      thread?: { name?: unknown }
      text?: unknown
    }
    return {
      name: typeof parsed.name === 'string' ? parsed.name : messageName,
      threadName: typeof parsed.thread?.name === 'string' ? parsed.thread.name : null,
      text: typeof parsed.text === 'string' ? parsed.text : ''
    }
  }

  async getSpace(spaceName: string): Promise<ChatSpaceInfo> {
    const res = await this.requestWithRetry(`${CHAT_API_BASE}/${spaceName}`, { method: 'GET' })
    if (!res.ok) {
      throw new ChatApiError(
        res.status,
        `Chat spaces.get failed (HTTP ${res.status}): ${redactErrorBody(res.text)}`
      )
    }
    return parseSpaceInfo(JSON.parse(res.text) as Record<string, unknown>)
  }

  async findDirectMessage(userId: string): Promise<ChatSpaceInfo | null> {
    const url = `${CHAT_API_BASE}/spaces:findDirectMessage?name=${encodeURIComponent(userId)}`
    const res = await this.requestWithRetry(url, { method: 'GET' })
    if (res.status === 404) return null
    if (!res.ok) {
      throw new ChatApiError(
        res.status,
        `Chat spaces.findDirectMessage failed (HTTP ${res.status}): ${redactErrorBody(res.text)}`
      )
    }
    return parseSpaceInfo(JSON.parse(res.text) as Record<string, unknown>)
  }

  async listSpaces(): Promise<ChatSpaceInfo[]> {
    const out: ChatSpaceInfo[] = []
    let pageToken = ''
    for (let page = 0; page < 5; page++) {
      const qs = pageToken ? `?pageSize=100&pageToken=${encodeURIComponent(pageToken)}` : '?pageSize=100'
      const res = await this.requestWithRetry(`${CHAT_API_BASE}/spaces${qs}`, { method: 'GET' })
      if (!res.ok) {
        throw new ChatApiError(
          res.status,
          `Chat spaces.list failed (HTTP ${res.status}): ${redactErrorBody(res.text)}`
        )
      }
      const parsed = JSON.parse(res.text || '{}') as {
        spaces?: Array<Record<string, unknown>>
        nextPageToken?: unknown
      }
      if (Array.isArray(parsed.spaces)) {
        for (const s of parsed.spaces) out.push(parseSpaceInfo(s))
      }
      pageToken = typeof parsed.nextPageToken === 'string' ? parsed.nextPageToken : ''
      if (!pageToken) break
    }
    return out
  }

  async postChunked(params: PostChunkedParams): Promise<{
    threadName: string | null
    messageNames: string[]
  }> {
    const chunks = params.chunks.length > 0 ? params.chunks : ['']
    const completed = new Set(params.completedChunks ?? [])
    const messageNames: string[] = []
    const flat = params.flat === true
    let threadName = flat ? null : (params.threadName ?? null)

    // Single-chunk reply: patch directly into placeholder when present.
    if (chunks.length === 1 && params.placeholderMessageName) {
      const patched = await this.patchMessage(
        params.placeholderMessageName,
        { text: chunks[0] },
        'text',
        { spaceName: params.spaceName, priority: 'normal' }
      )
      await params.onChunkDone?.(0, patched.name)
      return {
        threadName: flat ? null : (patched.threadName ?? threadName),
        messageNames: [patched.name]
      }
    }

    for (let i = 0; i < chunks.length; i++) {
      if (completed.has(i)) continue
      const created = await this.createMessage(
        params.spaceName,
        { text: chunks[i] },
        {
          threadName: flat ? undefined : (threadName ?? undefined),
          replyOption: flat
            ? undefined
            : threadName
              ? (params.replyOption ?? 'REPLY_MESSAGE_OR_FAIL')
              : undefined,
          requestId: params.chunkRequestIds[i],
          priority: 'normal'
        }
      )
      if (!flat) {
        threadName = threadName ?? created.threadName
      }
      messageNames.push(created.name)
      await params.onChunkDone?.(i, created.name)
    }

    if (params.placeholderMessageName) {
      await this.patchMessage(
        params.placeholderMessageName,
        { text: 'Done · replied below' },
        'text',
        { spaceName: params.spaceName, priority: 'low' }
      )
    }

    return { threadName, messageNames }
  }
}
