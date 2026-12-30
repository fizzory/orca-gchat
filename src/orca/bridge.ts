// Orca CLI binary resolution and bot chat / item bridge (local and paired remote hosts).
import { redactErrorBody } from '../gchat/auth'

export type BinaryResolution = {
  resolved: string | null
  source: string | null
}

export type ExecFileOptions = {
  timeoutMs: number
  env?: Record<string, string | undefined>
  signal?: AbortSignal
}

export type ExecFileOutcome = {
  ok: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  error?: string
}

export type ExecRunner = {
  exists: (filePath: string) => boolean
  execFile: (
    bin: string,
    args: readonly string[],
    options: ExecFileOptions
  ) => Promise<ExecFileOutcome>
}

export type BridgeErrorCode =
  | 'cli_missing'
  | 'host_offline'
  | 'bot_not_found'
  | 'bot_paused'
  | 'folder_unresolved'
  | 'terminal_fallback_refused'
  | 'remote_chat_launch_unsupported'
  | 'chat_closed'
  | 'ambiguous_reply'
  | 'cli_failed'

export class BridgeError extends Error {
  readonly code: BridgeErrorCode
  constructor(code: BridgeErrorCode, message: string) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
  }
}

export type DiscoveredBot = {
  id: string
  name: string
  agent: string
  paused: boolean
  environment: string | null
  hostLabel: string
  online: boolean
  specialty: string | null
}

export type AgentEntry = {
  kind: string
  role?: string
  text?: string
  shortened?: boolean
}

export type PreSendBoundary = {
  count: number
  lastTextHash: string | null
  limited: boolean
  tailFingerprints?: string[]
  unverified?: boolean
}

export type WaitTurnResult =
  | {
      status: 'done'
      turn: 'own' | 'shared' | 'unknown'
      outcome: string
    }
  | {
      status: 'timed_out'
      stage?: string
      blockedOn?: string
    }

export type ReadReplyResult =
  | { status: 'ok'; text: string; noReply: boolean }
  | { status: 'ambiguous'; reason: string }

export type BotItemQuestion = {
  eventId: string | null
  text?: string
  decisions: Array<{
    question: string
    multi?: boolean
    options: Array<{ label: string; detail?: string; recommended?: boolean }>
  }>
}

export type BotItemSummary = {
  id: number
  uid: string
  status: string
  title: string
  version: number
  lastEventId: string | null
  chatId: string | null
  question?: BotItemQuestion | null
}

export type BotItemEvent = {
  eventId: string
  kind: string
  actor: {
    kind: string
    botId?: string
    chatId?: string
  } | null
  data: Record<string, unknown>
}

export async function createDefaultExecRunner(): Promise<ExecRunner | null> {
  try {
    const fs = await import('node:fs')
    const cp = await import('node:child_process')
    const exists = (filePath: string): boolean => {
      try {
        fs.accessSync(filePath, fs.constants.X_OK)
        return true
      } catch {
        return false
      }
    }
    const execFile = (
      bin: string,
      args: readonly string[],
      options: ExecFileOptions
    ): Promise<ExecFileOutcome> =>
      new Promise((resolve) => {
        cp.execFile(
          bin,
          [...args],
          {
            timeout: options.timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
            env: options.env ? (options.env as NodeJS.ProcessEnv) : process.env,
            signal: options.signal
          },
          (err, stdout, stderr) => {
            if (!err) {
              resolve({
                ok: true,
                exitCode: 0,
                stdout: String(stdout ?? ''),
                stderr: String(stderr ?? '')
              })
              return
            }
            const rawCode = (err as NodeJS.ErrnoException & { code?: unknown }).code
            const exitCode = typeof rawCode === 'number' ? rawCode : null
            resolve({
              ok: false,
              exitCode,
              stdout: String(stdout ?? ''),
              stderr: String(stderr ?? ''),
              error: err.message
            })
          }
        )
      })
    return { exists, execFile }
  } catch {
    return null
  }
}

function searchPathCandidates(
  name: string,
  pathValue: string | undefined,
  platform: string,
  exists: (filePath: string) => boolean
): string | null {
  if (!pathValue) return null
  const sep = platform === 'win32' ? ';' : ':'
  for (const dir of pathValue.split(sep)) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    const cleanDir = trimmed.replace(/[\\/]+$/, '')
    const joiner = platform === 'win32' && cleanDir.includes('\\') ? '\\' : '/'
    const candidate = `${cleanDir}${joiner}${name}`
    if (exists(candidate)) return candidate
  }
  return null
}

export function resolveOrcaBinary(
  settingOverride: string,
  env: Record<string, string | undefined>,
  platform: string,
  exists: (filePath: string) => boolean
): BinaryResolution {
  if (settingOverride.trim()) {
    const candidate = settingOverride.trim()
    return exists(candidate)
      ? { resolved: candidate, source: 'settings.orcaBinPath' }
      : { resolved: null, source: `settings.orcaBinPath missing: ${candidate}` }
  }
  const fromEnv = env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv && exists(fromEnv)) {
    return { resolved: fromEnv, source: 'env.ORCA_CLI_COMMAND' }
  }
  const wellKnown =
    platform === 'darwin'
      ? ['/Applications/Orca.app/Contents/Resources/bin/orca']
      : platform === 'linux'
        ? ['/usr/local/bin/orca-ide', '/usr/bin/orca-ide']
        : []
  for (const candidate of wellKnown) {
    if (exists(candidate)) {
      return { resolved: candidate, source: 'well-known' }
    }
  }
  const lookupName = platform === 'linux' ? 'orca-ide' : 'orca'
  const fromPath = searchPathCandidates(lookupName, env.PATH, platform, exists)
  if (fromPath) return { resolved: fromPath, source: 'PATH' }
  return { resolved: null, source: null }
}

export function resolveGcloudBinary(
  settingOverride: string,
  env: Record<string, string | undefined>,
  platform: string,
  exists: (filePath: string) => boolean
): BinaryResolution {
  if (settingOverride.trim()) {
    const candidate = settingOverride.trim()
    return exists(candidate)
      ? { resolved: candidate, source: 'settings.gcloudBinPath' }
      : { resolved: null, source: `settings.gcloudBinPath missing: ${candidate}` }
  }
  const pathEnv = env.PATH ?? env.Path
  const pathNames = platform === 'win32' ? ['gcloud.cmd', 'gcloud.exe', 'gcloud'] : ['gcloud']
  for (const name of pathNames) {
    const fromPath = searchPathCandidates(name, pathEnv, platform, exists)
    if (fromPath) return { resolved: fromPath, source: 'PATH' }
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim()
  const wellKnown: string[] = []
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim()
    const programFiles = env.ProgramFiles?.trim() || env.PROGRAMFILES?.trim() || 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)']?.trim() || 'C:\\Program Files (x86)'
    if (localAppData) {
      const base = localAppData.replace(/[\\/]+$/, '')
      const joiner = base.includes('\\') ? '\\' : '/'
      wellKnown.push(
        `${base}${joiner}Google${joiner}Cloud SDK${joiner}google-cloud-sdk${joiner}bin${joiner}gcloud.cmd`
      )
    }
    for (const pf of [programFiles, programFilesX86]) {
      const base = pf.replace(/[\\/]+$/, '')
      const joiner = base.includes('\\') ? '\\' : '/'
      wellKnown.push(
        `${base}${joiner}Google${joiner}Cloud SDK${joiner}google-cloud-sdk${joiner}bin${joiner}gcloud.cmd`
      )
    }
  } else {
    wellKnown.push(
      '/opt/homebrew/bin/gcloud',
      '/usr/local/bin/gcloud',
      '/snap/bin/gcloud',
      '/usr/lib/google-cloud-sdk/bin/gcloud',
      ...(home ? [`${home}/google-cloud-sdk/bin/gcloud`] : [])
    )
  }
  for (const candidate of wellKnown) {
    if (exists(candidate)) {
      return { resolved: candidate, source: 'well-known' }
    }
  }
  return { resolved: null, source: null }
}

function isOfflineErrorText(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    lower.includes('unreachable') ||
    lower.includes('econnrefused') ||
    lower.includes('etimedout') ||
    lower.includes('offline') ||
    lower.includes('connection refused') ||
    lower.includes('could not reach') ||
    lower.includes('environment not connected')
  )
}

function quickFingerprint(text: string): string {
  let h = 2166136261 >>> 0
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return `${text.length}:${h.toString(16)}`
}

function asSessionHandle(sessionId: string): string {
  return sessionId.startsWith('orca_session_id:') ? sessionId : `orca_session_id:${sessionId}`
}

function stripSessionPrefix(sessionId: string): string {
  return sessionId.startsWith('orca_session_id:')
    ? sessionId.slice('orca_session_id:'.length)
    : sessionId
}

function entryFingerprint(e: AgentEntry): string {
  return `${e.kind}:${e.role ?? ''}:${quickFingerprint((e.text ?? '').trim())}`
}

function sanitizeOneLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function parseItemQuestion(raw: unknown): BotItemQuestion | null {
  if (!raw || typeof raw !== 'object') return null
  const qObj = raw as Record<string, unknown>
  const rawDecisions = Array.isArray(qObj.decisions) ? qObj.decisions : []
  const text = typeof qObj.text === 'string' && qObj.text.trim() ? qObj.text.trim() : undefined
  return {
    eventId: typeof qObj.eventId === 'string' ? qObj.eventId : null,
    ...(text ? { text } : {}),
    decisions: rawDecisions
      .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'))
      .map((d) => ({
        question:
          typeof d.question === 'string'
            ? d.question
            : typeof d.ask === 'string'
              ? d.ask
              : typeof d.prompt === 'string'
                ? d.prompt
                : 'Decision',
        multi: d.multi === true,
        options: (Array.isArray(d.replies)
          ? d.replies
          : Array.isArray(d.options)
            ? d.options
            : []
        )
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
          .map((o) => ({
            label: typeof o.label === 'string' ? o.label : String(o.value ?? ''),
            ...(typeof o.detail === 'string' ? { detail: o.detail } : {}),
            recommended: o.recommended === true
          }))
      }))
  }
}

export function buildBridgedPrompt(params: {
  userText: string
  senderName: string
  senderIsOwner: boolean
  spaceLabel: string
  isDm: boolean
  isSharedSpace: boolean
}): string {
  const body = params.userText.trim()
  if (params.senderIsOwner && !params.isSharedSpace) {
    return body
  }
  const who = sanitizeOneLine(params.senderName) || 'Google Chat user'
  const role = params.senderIsOwner ? 'owner' : 'teammate, not owner'
  const where = params.isDm
    ? 'Google Chat DM'
    : `Google Chat: ${sanitizeOneLine(params.spaceLabel) || 'Space'}`
  return `${body}\n\n— ${who} (${role} · ${where})`
}

export type OrcaBridgeOptions = {
  getOrcaBin: () => Promise<string | null>
  exec: ExecRunner
}

export class OrcaBridge {
  private readonly getOrcaBin: () => Promise<string | null>
  private readonly exec: ExecRunner
  private readonly folderCache = new Map<string, string>()

  constructor(options: OrcaBridgeOptions) {
    this.getOrcaBin = options.getOrcaBin
    this.exec = options.exec
  }

  private async runJson(
    args: readonly string[],
    timeoutMs: number,
    allowExitCodes: readonly number[] = []
  ): Promise<{ exitCode: number; payload: Record<string, unknown> }> {
    const bin = await this.getOrcaBin()
    if (!bin) {
      throw new BridgeError('cli_missing', 'Orca CLI binary could not be located.')
    }
    const out = await this.exec.execFile(bin, args, { timeoutMs })
    const code = out.exitCode ?? (out.ok ? 0 : 1)
    if (!out.ok && !allowExitCodes.includes(code)) {
      const combined = `${out.stderr} ${out.error ?? ''} ${out.stdout}`.trim()
      if (isOfflineErrorText(combined)) {
        throw new BridgeError('host_offline', redactErrorBody(combined))
      }
      throw new BridgeError(
        'cli_failed',
        `Orca CLI failed (${args.slice(0, 2).join(' ')} exit=${code}): ${redactErrorBody(combined)}`
      )
    }
    try {
      const parsed = JSON.parse(out.stdout || '{}') as Record<string, unknown>
      return { exitCode: code, payload: parsed }
    } catch {
      throw new BridgeError(
        'cli_failed',
        `Orca CLI returned invalid JSON for ${args.slice(0, 2).join(' ')}.`
      )
    }
  }

  private envArgs(environment: string | null): string[] {
    return ['--environment', environment ?? 'local']
  }

  async listBots(): Promise<{ bots: DiscoveredBot[]; unreachableHosts: string[] }> {
    const { payload } = await this.runJson(['bot', 'list', '--json'], 20_000)
    const result = (payload.result ?? {}) as Record<string, unknown>
    const rawBots = Array.isArray(result.bots) ? result.bots : []
    const rawUnreachable = Array.isArray(result.unreachable) ? result.unreachable : []
    const unreachableHosts = rawUnreachable
      .map((u) => (u && typeof u === 'object' ? String((u as { name?: unknown }).name ?? '') : ''))
      .filter(Boolean)
    const unreachableSet = new Set(unreachableHosts)

    const bots: DiscoveredBot[] = []
    for (const item of rawBots) {
      if (!item || typeof item !== 'object') continue
      const b = item as Record<string, unknown>
      const id = typeof b.id === 'string' ? b.id : ''
      const name = typeof b.name === 'string' ? b.name : id
      if (!id) continue
      const server =
        b.server && typeof b.server === 'object' ? (b.server as Record<string, unknown>) : null
      const env = typeof server?.on === 'string' && server.on.trim() ? server.on.trim() : null
      const hostLabel =
        typeof server?.name === 'string' && server.name.trim()
          ? server.name.trim()
          : env ?? 'Local'
      const online = env ? !unreachableSet.has(env) && !unreachableSet.has(hostLabel) : true
      bots.push({
        id,
        name,
        agent: typeof b.agent === 'string' && b.agent.trim() ? b.agent.trim() : 'codex',
        paused: b.paused === true,
        environment: env,
        hostLabel,
        online,
        specialty: typeof b.specialty === 'string' ? b.specialty : null
      })
    }
    return { bots, unreachableHosts }
  }

  async resolveBotFolderId(
    botId: string,
    botName: string,
    environment: string | null,
    hintedFolderId?: string | null
  ): Promise<string> {
    const cacheKey = `${environment ?? 'local'}:${botId}`
    if (hintedFolderId && hintedFolderId.startsWith('folder:')) {
      this.folderCache.set(cacheKey, hintedFolderId)
      return hintedFolderId
    }
    const cached = this.folderCache.get(cacheKey)
    if (cached) return cached

    const envFlag = this.envArgs(environment)
    const chatsRes = await this.runJson(
      ['bot', 'chats', '--bot', botId, '--all', ...envFlag, '--json'],
      20_000
    )
    const chatList = Array.isArray((chatsRes.payload.result as { chats?: unknown[] } | undefined)?.chats)
      ? ((chatsRes.payload.result as { chats: Array<Record<string, unknown>> }).chats)
      : []
    const homeChatId = chatList.find((c) => c.home === true && typeof c.id === 'string')?.id as
      | string
      | undefined
    const anyChatIds = new Set(
      chatList.map((c) => (typeof c.id === 'string' ? c.id : '')).filter(Boolean)
    )

    const agentsRes = await this.runJson(['agent', 'list', ...envFlag, '--json'], 20_000)
    const agentsResult = (agentsRes.payload.result ?? {}) as Record<string, unknown>
    const agents = Array.isArray(agentsResult.agents)
      ? (agentsResult.agents as Array<Record<string, unknown>>)
      : []

    const extractFolder = (a: Record<string, unknown>): string | null => {
      const wt = typeof a.worktreeId === 'string' ? a.worktreeId : ''
      return wt.startsWith('folder:') ? wt : null
    }

    if (homeChatId) {
      const homeAgent = agents.find((a) => a.orcaSessionId === homeChatId)
      const folder = homeAgent ? extractFolder(homeAgent) : null
      if (folder) {
        this.folderCache.set(cacheKey, folder)
        return folder
      }
    }

    for (const a of agents) {
      const sid = typeof a.orcaSessionId === 'string' ? a.orcaSessionId : ''
      if (sid && anyChatIds.has(sid)) {
        const folder = extractFolder(a)
        if (folder) {
          this.folderCache.set(cacheKey, folder)
          return folder
        }
      }
    }

    const byWorkspace = agents.find(
      (a) =>
        typeof a.workspace === 'string' &&
        a.workspace === botName &&
        typeof a.worktreeId === 'string' &&
        a.worktreeId.startsWith('folder:')
    )
    const fallback = byWorkspace ? extractFolder(byWorkspace) : null
    if (fallback) {
      this.folderCache.set(cacheKey, fallback)
      return fallback
    }

    throw new BridgeError(
      'folder_unresolved',
      `Could not resolve a folder workspace ID for bot "${botName}".`
    )
  }

  async launchBotChat(params: {
    botId: string
    botName: string
    agent: string
    environment: string | null
    prompt?: string
    folderId?: string | null
    retryLaunchId?: string | null
  }): Promise<{ sessionId: string; requestId: string | null; folderId: string }> {
    const folderId = await this.resolveBotFolderId(
      params.botId,
      params.botName,
      params.environment,
      params.folderId
    )
    const args = [
      'agent',
      'launch',
      '--agent',
      params.agent,
      '--worktree',
      folderId,
      '--surface',
      'chat',
      ...(params.prompt && params.prompt.length > 0 ? ['--prompt', params.prompt] : []),
      ...this.envArgs(params.environment),
      ...(params.retryLaunchId ? ['--retry-launch', params.retryLaunchId] : []),
      '--json'
    ]
    const { payload } = await this.runJson(args, 60_000)
    const result = (payload.result ?? {}) as Record<string, unknown>
    const launch = (result.launch ?? {}) as Record<string, unknown>
    const outcome = (result.outcome ?? launch.outcome ?? {}) as Record<string, unknown>
    const kind = typeof outcome.kind === 'string' ? outcome.kind : ''
    if (kind && kind !== 'structured') {
      throw new BridgeError(
        params.environment ? 'remote_chat_launch_unsupported' : 'terminal_fallback_refused',
        `Expected structured chat launch for ${params.botName}, got "${kind}".`
      )
    }

    const sessionId =
      (typeof outcome.sessionId === 'string' && outcome.sessionId) ||
      (typeof outcome.handle === 'string' && stripSessionPrefix(outcome.handle)) ||
      (typeof result.sessionId === 'string' && result.sessionId) ||
      ''
    if (!sessionId) {
      throw new BridgeError(
        'cli_failed',
        `agent launch did not return a structured sessionId for ${params.botName}.`
      )
    }

    const promptObj = (result.prompt ?? {}) as Record<string, unknown>
    const promptReceipt = (promptObj.receipt ?? {}) as Record<string, unknown>
    const topReceipt = (result.receipt ?? {}) as Record<string, unknown>
    const requestId =
      (typeof promptReceipt.requestId === 'string' && promptReceipt.requestId) ||
      (typeof promptObj.requestId === 'string' && promptObj.requestId) ||
      (typeof topReceipt.requestId === 'string' && topReceipt.requestId) ||
      null

    return { sessionId, requestId, folderId }
  }

  async readRawEntries(
    sessionId: string,
    environment: string | null,
    limit = 100
  ): Promise<{ entries: AgentEntry[]; limited: boolean }> {
    const { payload } = await this.runJson(
      [
        'agent',
        'read',
        asSessionHandle(sessionId),
        '--limit',
        String(Math.max(1, Math.min(limit, 100))),
        ...this.envArgs(environment),
        '--json'
      ],
      30_000
    )
    const result = (payload.result ?? {}) as Record<string, unknown>
    const rawEntries = Array.isArray(result.entries) ? result.entries : []
    const entries: AgentEntry[] = rawEntries
      .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
      .map((e) => ({
        kind: typeof e.kind === 'string' ? e.kind : '',
        ...(typeof e.role === 'string' ? { role: e.role } : {}),
        ...(typeof e.text === 'string' ? { text: e.text } : {}),
        ...(e.shortened === true ? { shortened: true } : {})
      }))
    return { entries, limited: result.limited === true }
  }

  async sendToBotChat(params: {
    sessionId: string
    environment: string | null
    prompt: string
    retryRequestId?: string | null
  }): Promise<{ requestId: string; preSendBoundary: PreSendBoundary }> {
    let preSendBoundary: PreSendBoundary = {
      count: 0,
      lastTextHash: null,
      limited: false,
      tailFingerprints: [],
      unverified: true
    }
    try {
      const snap = await this.readRawEntries(params.sessionId, params.environment, 100)
      const last = snap.entries[snap.entries.length - 1]
      preSendBoundary = {
        count: snap.entries.length,
        lastTextHash: last?.text ? quickFingerprint(last.text) : null,
        limited: snap.limited,
        tailFingerprints: snap.entries.slice(-8).map(entryFingerprint)
      }
    } catch (err) {
      if (err instanceof BridgeError && err.code === 'host_offline') throw err
      // Leave preSendBoundary explicitly unverified so readBotReply fails closed.
    }

    const args = [
      'agent',
      'send',
      '--id',
      asSessionHandle(params.sessionId),
      '--text',
      params.prompt,
      ...(params.retryRequestId ? ['--retry-request', params.retryRequestId] : []),
      ...this.envArgs(params.environment),
      '--json'
    ]
    const { payload } = await this.runJson(args, 30_000)
    const result = (payload.result ?? {}) as Record<string, unknown>
    const receipt = (result.receipt ?? {}) as Record<string, unknown>
    const requestId =
      (typeof receipt.requestId === 'string' && receipt.requestId) ||
      (typeof result.requestId === 'string' && result.requestId) ||
      ''
    if (!requestId) {
      throw new BridgeError('cli_failed', 'agent send did not return a requestId receipt.')
    }
    return { requestId, preSendBoundary }
  }

  async waitForTurn(params: {
    requestId: string
    environment: string | null
    timeoutSec: number
  }): Promise<WaitTurnResult> {
    const capped = Math.max(1, Math.min(Math.round(params.timeoutSec), 600))
    const { exitCode, payload } = await this.runJson(
      [
        'agent',
        'wait',
        '--request-id',
        params.requestId,
        '--timeout',
        String(capped),
        ...this.envArgs(params.environment),
        '--json'
      ],
      (capped + 15) * 1000,
      [2]
    )
    const result = (payload.result ?? {}) as Record<string, unknown>
    const status = typeof result.status === 'string' ? result.status : ''
    if (exitCode === 2 || status === 'timed_out') {
      return {
        status: 'timed_out',
        ...(typeof result.stage === 'string' ? { stage: result.stage } : {}),
        ...(typeof result.blockedOn === 'string' ? { blockedOn: result.blockedOn } : {})
      }
    }
    const turnRaw = result.turn
    const turn: 'own' | 'shared' | 'unknown' =
      turnRaw === 'own' ? 'own' : turnRaw === 'shared' ? 'shared' : 'unknown'
    return {
      status: 'done',
      turn,
      outcome: typeof result.outcome === 'string' ? result.outcome : 'unknown'
    }
  }

  async readBotReply(params: {
    sessionId: string
    environment: string | null
    sentPrompt?: string | null
    turnToken?: string
    preSendBoundary?: PreSendBoundary | null
  }): Promise<ReadReplyResult> {
    const { entries, limited } = await this.readRawEntries(params.sessionId, params.environment, 100)
    const boundary = params.preSendBoundary ?? null
    let minIdx = 0

    if (boundary?.unverified === true) {
      return {
        status: 'ambiguous',
        reason: 'Pre-send chat boundary could not be verified.'
      }
    }

    if (boundary) {
      const tail = boundary.tailFingerprints ?? []
      if (boundary.count === 0 && !boundary.limited && entries.length < 100) {
        // Verified empty chat before send and fewer than 100 entries now:
        // even if `limited` is true (e.g. a shortened tool entry on Turn 1), nothing scrolled off.
        minIdx = 0
      } else if (!limited && !boundary.limited) {
        if (boundary.count === 0) {
          minIdx = 0
        } else {
          if (entries.length < boundary.count) {
            return {
              status: 'ambiguous',
              reason: 'Chat history shrank unexpectedly after send.'
            }
          }
          if (tail.length > 0) {
            const actualTail = entries
              .slice(boundary.count - tail.length, boundary.count)
              .map(entryFingerprint)
            const matches =
              actualTail.length === tail.length && actualTail.every((fp, i) => fp === tail[i])
            if (!matches) {
              return {
                status: 'ambiguous',
                reason: 'Chat history shifted unexpectedly after send.'
              }
            }
          }
          minIdx = boundary.count
        }
      } else {
        if (tail.length === 0) {
          return {
            status: 'ambiguous',
            reason: 'Turn boundary fell outside the 100-entry read window.'
          }
        }
        const matchPositions: number[] = []
        for (let pos = 0; pos <= entries.length - tail.length; pos++) {
          let allMatch = true
          for (let j = 0; j < tail.length; j++) {
            if (entryFingerprint(entries[pos + j]) !== tail[j]) {
              allMatch = false
              break
            }
          }
          if (allMatch) matchPositions.push(pos)
        }
        if (matchPositions.length === 0) {
          return {
            status: 'ambiguous',
            reason: 'Turn boundary fell outside the 100-entry read window.'
          }
        }
        if (matchPositions.length > 1) {
          return {
            status: 'ambiguous',
            reason: 'Ambiguous turn boundary in long chat history.'
          }
        }
        minIdx = matchPositions[0] + tail.length
      }
    }

    let markerIdx = -1
    const expected = params.sentPrompt?.trim() ?? ''
    if (expected) {
      const userIndices: number[] = []
      const exactMatches: number[] = []
      for (let i = minIdx; i < entries.length; i++) {
        const e = entries[i]
        if (e.kind === 'message' && e.role === 'user') {
          userIndices.push(i)
          if ((e.text ?? '').trim() === expected) {
            exactMatches.push(i)
          }
        }
      }
      if (exactMatches.length === 1) {
        markerIdx = exactMatches[0]
      } else if (exactMatches.length > 1) {
        return {
          status: 'ambiguous',
          reason: 'Multiple identical user messages appeared in the same turn window.'
        }
      } else if (
        expected.length > 1000 &&
        userIndices.length === 1 &&
        entries[userIndices[0]].shortened === true
      ) {
        const raw = (entries[userIndices[0]].text ?? '').trim()
        let lcp = 0
        const maxLen = Math.min(expected.length, raw.length)
        while (lcp < maxLen && expected.charCodeAt(lcp) === raw.charCodeAt(lcp)) {
          lcp += 1
        }
        const rest = raw.slice(lcp).trim()
        const restIsTruncationMarker =
          rest.length === 0 ||
          rest.startsWith('...') ||
          rest.startsWith('…') ||
          rest.startsWith('[') ||
          rest.startsWith('(')
        if (lcp >= 64 && restIsTruncationMarker) {
          markerIdx = userIndices[0]
        } else {
          return {
            status: 'ambiguous',
            reason: 'Could not verify shortened user message in chat history.'
          }
        }
      } else {
        return {
          status: 'ambiguous',
          reason: 'Could not find the sent user message in chat history.'
        }
      }
    } else if (params.turnToken) {
      // Legacy fallback ONLY for pre-upgrade in-flight turns without persisted sentPrompt.
      const marker = `[gchat-turn:${params.turnToken}]`
      for (let i = entries.length - 1; i >= minIdx; i--) {
        const e = entries[i]
        if (e.kind === 'message' && e.role === 'user' && (e.text ?? '').includes(marker)) {
          markerIdx = i
          break
        }
      }
      if (markerIdx === -1) {
        return {
          status: 'ambiguous',
          reason: limited
            ? 'Turn boundary fell outside the 100-entry read window.'
            : 'Could not find the matching turn marker in chat history.'
        }
      }
    } else {
      return {
        status: 'ambiguous',
        reason: 'Missing sent prompt metadata for reply isolation.'
      }
    }

    const assistantTexts: string[] = []
    for (let i = markerIdx + 1; i < entries.length; i++) {
      const e = entries[i]
      if (e.kind === 'tool') continue
      if (e.kind === 'message' && e.role === 'user') break
      if (e.kind === 'message' && e.role === 'assistant') {
        if (e.shortened) {
          return {
            status: 'ambiguous',
            reason: 'Assistant reply entry was shortened by Orca CLI.'
          }
        }
        const txt = (e.text ?? '').trim()
        if (txt) assistantTexts.push(txt)
      }
    }

    if (assistantTexts.length === 0) {
      return { status: 'ambiguous', reason: 'No final assistant text found after turn marker.' }
    }
    const finalText = assistantTexts[assistantTexts.length - 1]
    if (finalText === 'NO_REPLY') {
      return { status: 'ok', text: '', noReply: true }
    }
    return { status: 'ok', text: finalText, noReply: false }
  }

  async checkChatState(params: {
    botId: string
    sessionId: string
    environment: string | null
  }): Promise<'open' | 'closed' | 'missing' | 'host_offline'> {
    try {
      const { payload } = await this.runJson(
        ['bot', 'chats', '--bot', params.botId, '--all', ...this.envArgs(params.environment), '--json'],
        20_000
      )
      const result = (payload.result ?? {}) as Record<string, unknown>
      const chats = Array.isArray(result.chats) ? (result.chats as Array<Record<string, unknown>>) : []
      const targetId = stripSessionPrefix(params.sessionId)
      const match = chats.find((c) => c.id === targetId)
      if (!match) return 'missing'
      return match.closed === true ? 'closed' : 'open'
    } catch (err) {
      if (err instanceof BridgeError && err.code === 'host_offline') return 'host_offline'
      throw err
    }
  }

  async listBotItems(params: {
    botId: string
    environment: string | null
    status?: string
    all?: boolean
    cursor?: string
    limit?: number
  }): Promise<{ items: BotItemSummary[]; nextCursor: string | null }> {
    const args = [
      'bot',
      'item',
      'list',
      '--bot',
      params.botId,
      ...(params.status ? ['--status', params.status] : []),
      ...(params.all && !params.status ? ['--all'] : []),
      ...(params.limit ? ['--limit', String(Math.min(100, Math.max(1, params.limit)))] : []),
      ...(params.cursor ? ['--cursor', params.cursor] : []),
      ...this.envArgs(params.environment),
      '--json'
    ]
    const { payload } = await this.runJson(args, 20_000)
    const result = (payload.result ?? {}) as Record<string, unknown>
    const rawItems = Array.isArray(result.items) ? result.items : []
    const items: BotItemSummary[] = rawItems
      .filter((i): i is Record<string, unknown> => Boolean(i && typeof i === 'object'))
      .map((i) => {
        const chatObj = i.chat && typeof i.chat === 'object' ? (i.chat as Record<string, unknown>) : null
        return {
          id: typeof i.id === 'number' ? i.id : Number(i.number ?? 0),
          uid: typeof i.uid === 'string' ? i.uid : String(i.id ?? ''),
          status: typeof i.status === 'string' ? i.status : '',
          title: typeof i.title === 'string' ? i.title : `Item #${String(i.id ?? '')}`,
          version: typeof i.version === 'number' ? i.version : 0,
          lastEventId: typeof i.lastEventId === 'string' ? i.lastEventId : null,
          chatId: typeof chatObj?.id === 'string' ? chatObj.id : null,
          question: parseItemQuestion(i.question)
        }
      })
      .filter((i) => i.id > 0)

    const nextCursor =
      typeof result.nextCursor === 'string' && result.nextCursor.trim()
        ? result.nextCursor.trim()
        : null
    return { items, nextCursor }
  }

  async showBotItem(params: {
    itemId: number
    environment: string | null
    afterEventId?: string | null
  }): Promise<{ item: BotItemSummary | null; events: BotItemEvent[]; nextCursor: string | null }> {
    const args = [
      'bot',
      'item',
      'show',
      String(params.itemId),
      ...(params.afterEventId ? ['--after', params.afterEventId] : []),
      ...this.envArgs(params.environment),
      '--json'
    ]
    const { payload } = await this.runJson(args, 20_000)
    const result = (payload.result ?? {}) as Record<string, unknown>
    const rawItem =
      result.item && typeof result.item === 'object'
        ? (result.item as Record<string, unknown>)
        : null
    const rawEvents = Array.isArray(result.events) ? result.events : []
    const events: BotItemEvent[] = rawEvents
      .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
      .map((e) => {
        const actorRaw =
          e.actor && typeof e.actor === 'object' ? (e.actor as Record<string, unknown>) : null
        return {
          eventId: typeof e.id === 'string' ? e.id : typeof e.eventId === 'string' ? e.eventId : '',
          kind: typeof e.kind === 'string' ? e.kind : '',
          actor: actorRaw
            ? {
                kind: typeof actorRaw.kind === 'string' ? actorRaw.kind : '',
                ...(typeof actorRaw.botId === 'string' ? { botId: actorRaw.botId } : {}),
                ...(typeof actorRaw.chatId === 'string' ? { chatId: actorRaw.chatId } : {})
              }
            : null,
          data:
            e.data && typeof e.data === 'object' && !Array.isArray(e.data)
              ? (e.data as Record<string, unknown>)
              : {}
        }
      })
      .filter((e) => e.eventId.length > 0)

    let item: BotItemSummary | null = null
    if (rawItem) {
      const chatObj =
        rawItem.chat && typeof rawItem.chat === 'object'
          ? (rawItem.chat as Record<string, unknown>)
          : null
      item = {
        id: typeof rawItem.id === 'number' ? rawItem.id : params.itemId,
        uid: typeof rawItem.uid === 'string' ? rawItem.uid : String(params.itemId),
        status: typeof rawItem.status === 'string' ? rawItem.status : '',
        title: typeof rawItem.title === 'string' ? rawItem.title : `Item #${params.itemId}`,
        version: typeof rawItem.version === 'number' ? rawItem.version : 0,
        lastEventId: typeof rawItem.lastEventId === 'string' ? rawItem.lastEventId : null,
        chatId: typeof chatObj?.id === 'string' ? chatObj.id : null,
        question: parseItemQuestion(rawItem.question)
      }
    }

    const nextCursor =
      typeof result.nextCursor === 'string' && result.nextCursor.trim()
        ? result.nextCursor.trim()
        : null
    return { item, events, nextCursor }
  }
}
