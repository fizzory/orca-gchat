// Non-interactive gcloud client, preflight checker (with GA chatAppConfig collision guard), and resumable 4-stage provisioning job.
import { createHash } from 'node:crypto'
import {
  AuthError,
  GCHAT_SCOPE,
  isReauthErrorText,
  KeylessImpersonationTokenProvider,
  PUBSUB_SCOPE,
  redactErrorBody,
  SaKeyTokenProvider,
  saSecretKey,
  validateServiceAccountKeyJson,
  type FetchLike
} from '../gchat/auth'
import type { MarkupSyntax } from '../gchat/markdown'
import type { BinaryResolution, ExecRunner } from '../orca/bridge'
import type {
  AuthMode,
  ConsoleFallbackItem,
  ExistingChatApp,
  GcpProjectOption,
  PreflightStatus,
  ProvisionJobState,
  ProvisionStage,
  SecretsProtectionStatus
} from '../protocol'

export const DEFAULT_TOPIC_ID = 'orca-gchat-events'
export const DEFAULT_SUBSCRIPTION_ID = 'orca-gchat-sub'
export const DEFAULT_SA_NAME = 'orca-gchat-bot'
export const CLASSIC_CHAT_PUBLISHER_EMAIL = 'chat-api-push@system.gserviceaccount.com'
export const WORKSPACE_REQUIREMENT_NOTE =
  'Google Chat apps require a Google Workspace Business or Enterprise account (consumer @gmail.com accounts cannot host Chat apps).'

const DEFAULT_HTTP_TIMEOUT_MS = 20_000
const INTERACTIVE_LOGIN_TIMEOUT_MS = 300_000
const DEFAULT_IAM_RETRY_DELAYS_MS: readonly number[] = [
  2_000, 4_000, 8_000, 12_000, 16_000, 20_000, 28_000
]

const REQUIRED_APIS = [
  'chat.googleapis.com',
  'pubsub.googleapis.com',
  'gsuiteaddons.googleapis.com',
  'iam.googleapis.com',
  'iamcredentials.googleapis.com'
]

export const REQUIRED_COMMON_PERMISSIONS = [
  'resourcemanager.projects.get',
  'serviceusage.services.enable',
  'serviceusage.services.use',
  'gsuiteaddons.authorizations.get',
  'gsuiteaddons.chatAppConfigs.get',
  'gsuiteaddons.chatAppConfigs.update',
  'chat.bots.get',
  'chat.bots.update',
  'pubsub.topics.create',
  'pubsub.topics.get',
  'pubsub.topics.getIamPolicy',
  'pubsub.topics.setIamPolicy',
  'pubsub.topics.attachSubscription',
  'pubsub.subscriptions.create',
  'pubsub.subscriptions.get',
  'pubsub.subscriptions.getIamPolicy',
  'pubsub.subscriptions.setIamPolicy',
  'iam.serviceAccounts.get',
  'iam.serviceAccounts.create'
] as const

export const REQUIRED_SA_KEY_PERMISSIONS = [
  'iam.serviceAccountKeys.create',
  'iam.serviceAccountKeys.delete'
] as const

export const REQUIRED_KEYLESS_PERMISSIONS = [
  'iam.serviceAccounts.getIamPolicy',
  'iam.serviceAccounts.setIamPolicy'
] as const

const ALL_PREFLIGHT_PERMISSIONS: readonly string[] = [
  ...REQUIRED_COMMON_PERMISSIONS,
  ...REQUIRED_SA_KEY_PERMISSIONS,
  ...REQUIRED_KEYLESS_PERMISSIONS
]

export const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/

export type SignedInAccountsResult = {
  accounts: string[]
  active: string | null
}

export type InteractiveSignInResult = {
  account: string
  accounts: string[]
  added: boolean
}

export type ProjectListResult = {
  projects: GcpProjectOption[]
  truncated: boolean
}

export type ChatAppConfigReadResult = {
  state: 'empty' | 'existing' | 'service-disabled' | 'auth-error' | 'denied' | 'error'
  existingApp?: ExistingChatApp
  markupSyntax?: MarkupSyntax
  rawTopic?: string | null
  error?: string
  reason?: string
}

export type SubscriptionInspection = {
  exists: boolean
  compatible: boolean
  topic?: string
  reason?: string
}

export type GcloudClientOptions = {
  getGcloudBin: () => Promise<string | null>
  getGcloudResolution?: () => Promise<BinaryResolution>
  exec: ExecRunner
  env?: () => Record<string, string | undefined>
  fetchImpl?: FetchLike
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  now?: () => number
  iamRetryDelaysMs?: readonly number[]
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class GcloudError extends Error {
  readonly code: 'cli_missing' | 'reauth_required' | 'permission_denied' | 'policy_blocked' | 'failed'
  readonly status?: number
  readonly reason?: string

  constructor(
    code: GcloudError['code'],
    message: string,
    status?: number,
    reason?: string
  ) {
    super(message)
    this.name = 'GcloudError'
    this.code = code
    this.status = status
    this.reason = reason
  }
}

function isContextAwareAccessText(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    lower.includes('context aware access') ||
    lower.includes('context-aware access') ||
    lower.includes('access_level')
  )
}

function isGcloudReauthText(text: string): boolean {
  const lower = text.toLowerCase()
  if (isContextAwareAccessText(lower)) return false
  if (lower.includes('--cred-file') || lower.includes('activate-service-account')) {
    return false
  }
  if (
    lower.includes('reauth is required') ||
    lower.includes('invalid_rapt') ||
    lower.includes('token has been expired or revoked') ||
    lower.includes('invalid authentication credentials') ||
    lower.includes('does not have any valid credentials') ||
    lower.includes('insufficient authentication scopes') ||
    lower.includes('google cloud session expired') ||
    /\bunauthenticated\b/.test(lower)
  ) {
    return true
  }
  return isReauthErrorText(text)
}

function isDomainRestrictedSharingError(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    lower.includes('allowedpolicymemberdomains') ||
    lower.includes('domain restricted sharing') ||
    (lower.includes('violates constraint') && lower.includes('domain'))
  )
}

function isKeyCreationPolicyError(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    lower.includes('disableserviceaccountkeycreation') ||
    (lower.includes('constraint') &&
      lower.includes('key') &&
      !lower.includes('maximum number of keys') &&
      !lower.includes('limit of 10'))
  )
}

function isKeyLimitExceededError(text: string): boolean {
  if (isKeyCreationPolicyError(text)) return false
  const lower = text.toLowerCase()
  return (
    lower.includes('maximum number of keys') ||
    lower.includes('limit of 10') ||
    lower.includes('at most 10') ||
    lower.includes('key limit') ||
    lower.includes('failed_precondition')
  )
}

function isRetryableIamOrPropagationError(text: string): boolean {
  const lower = text.toLowerCase()
  if (
    isDomainRestrictedSharingError(lower) ||
    isKeyCreationPolicyError(lower) ||
    isKeyLimitExceededError(lower) ||
    isContextAwareAccessText(lower) ||
    isGcloudReauthText(lower)
  ) {
    return false
  }
  return (
    lower.includes('not_found') ||
    lower.includes('does not exist') ||
    lower.includes('conflict') ||
    lower.includes('aborted') ||
    lower.includes('etag') ||
    lower.includes('concurrent policy') ||
    lower.includes('propagation') ||
    lower.includes('unavailable') ||
    lower.includes('deadline_exceeded') ||
    lower.includes('429') ||
    lower.includes('503')
  )
}

function parseGoogleApiError(
  json: Record<string, unknown>,
  text: string
): {
  reason?: string
  service?: string
  isServiceDisabled: boolean
  isUserProjectDenied: boolean
  isVpcSc: boolean
  friendlyMessage: string
} {
  const errObj =
    json.error && typeof json.error === 'object' && !Array.isArray(json.error)
      ? (json.error as Record<string, unknown>)
      : null
  const rawMessage = typeof errObj?.message === 'string' ? errObj.message : ''
  const details = Array.isArray(errObj?.details) ? errObj.details : []

  let reason: string | undefined
  let service: string | undefined
  for (const d of details) {
    if (!d || typeof d !== 'object') continue
    const rec = d as Record<string, unknown>
    if (typeof rec.reason === 'string' && rec.reason.trim()) {
      reason = rec.reason.trim()
    }
    if (rec.metadata && typeof rec.metadata === 'object' && !Array.isArray(rec.metadata)) {
      const meta = rec.metadata as Record<string, unknown>
      if (typeof meta.service === 'string' && meta.service.trim()) {
        service = meta.service.trim()
      }
    }
    if (reason) break
  }

  const combinedLower = `${reason ?? ''} ${rawMessage} ${text}`.toLowerCase()
  const isServiceDisabled =
    reason === 'SERVICE_DISABLED' ||
    combinedLower.includes('service_disabled') ||
    combinedLower.includes('has not been used in project') ||
    combinedLower.includes('api has not been used') ||
    combinedLower.includes('it is disabled')
  const isUserProjectDenied =
    reason === 'USER_PROJECT_DENIED' ||
    combinedLower.includes('user_project_denied') ||
    combinedLower.includes('serviceusage.services.use')
  const isVpcSc =
    reason === 'VPC_SERVICE_CONTROLS' ||
    reason === 'SECURITY_POLICY_VIOLATION' ||
    reason === 'ACCESS_DENIED_BY_VPC_SERVICE_CONTROLS' ||
    combinedLower.includes('vpc service controls') ||
    combinedLower.includes('vpc-sc') ||
    combinedLower.includes('request is prohibited by organization')

  if (isServiceDisabled) {
    return {
      reason: reason ?? 'SERVICE_DISABLED',
      service,
      isServiceDisabled: true,
      isUserProjectDenied: false,
      isVpcSc: false,
      friendlyMessage: service
        ? `Google API (${service}) is not enabled yet in this project.`
        : 'Required Google API is not enabled yet in this project.'
    }
  }
  if (isUserProjectDenied) {
    return {
      reason: reason ?? 'USER_PROJECT_DENIED',
      service,
      isServiceDisabled: false,
      isUserProjectDenied: true,
      isVpcSc: false,
      friendlyMessage:
        'Missing Service Usage Consumer permission (serviceusage.services.use) on this project.'
    }
  }
  if (isVpcSc) {
    return {
      reason: reason ?? 'VPC_SERVICE_CONTROLS',
      service,
      isServiceDisabled: false,
      isUserProjectDenied: false,
      isVpcSc: true,
      friendlyMessage:
        'Access is blocked by VPC Service Controls on this project. Ask your Google Cloud admin to allow access.'
    }
  }
  return {
    reason,
    service,
    isServiceDisabled: false,
    isUserProjectDenied: false,
    isVpcSc: false,
    friendlyMessage: redactErrorBody(rawMessage || text)
  }
}

export function formatIamMember(principal: string): string {
  const trimmed = principal.trim()
  if (!trimmed) {
    throw new GcloudError(
      'failed',
      'Google Cloud principal is empty. Sign in with a Google Workspace account.'
    )
  }
  if (
    trimmed.startsWith('principal://') ||
    trimmed.startsWith('principalSet://') ||
    trimmed.includes('iam.googleapis.com/locations/')
  ) {
    throw new GcloudError(
      'failed',
      'Workforce and workload identity pool principals are not supported for direct tokenCreator bindings. Sign in with a standard Google Workspace user account.'
    )
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    throw new GcloudError(
      'failed',
      `Unsupported Google Cloud principal "${trimmed}". Sign in with a standard Google Workspace user account or service account email.`
    )
  }
  if (trimmed.toLowerCase().endsWith('.gserviceaccount.com')) {
    return `serviceAccount:${trimmed}`
  }
  return `user:${trimmed}`
}

function formatInteractiveLoginError(
  out: { stdout: string; stderr: string; error?: string },
  aborted: boolean
): string {
  if (aborted) {
    return 'Google sign-in was cancelled.'
  }
  const errLower = (out.error ?? '').toLowerCase()
  if (errLower.includes('timed out') || errLower.includes('etimedout') || errLower.includes('timeout')) {
    return 'Google sign-in timed out after 5 minutes. Try signing in again.'
  }
  const raw = `${out.stderr}\n${out.stdout}`
  const cleanedLines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/https?:\/\/\S+/gi, '').trim())
    .filter((line) => {
      if (!line) return false
      const lower = line.toLowerCase()
      if (lower.startsWith('your browser has been opened')) return false
      if (lower.startsWith('go to the following link')) return false
      if (lower.startsWith('enter authorization code')) return false
      return true
    })
  const errorLine =
    cleanedLines.find((l) => /^error:/i.test(l)) ?? cleanedLines[cleanedLines.length - 1]
  if (errorLine) {
    return `Google sign-in failed: ${redactErrorBody(errorLine, 160)}`
  }
  if (out.error) {
    return `Google sign-in failed: ${redactErrorBody(out.error.replace(/https?:\/\/\S+/gi, ''), 160)}`
  }
  return 'Google sign-in did not complete. Check your browser and try again.'
}

function dedupeTestUsers(account: string, testUsers?: string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of [account, ...(testUsers ?? [])]) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(trimmed)
  }
  return result
}

function makeDedicatedSubscriptionId(topic: string): string {
  const hash = createHash('sha256').update(topic).digest('hex').slice(0, 8)
  return `${DEFAULT_SUBSCRIPTION_ID}-${hash}`
}

function extractTopicId(topicPath: string): string {
  const trimmed = topicPath.trim()
  return trimmed.includes('/topics/') ? trimmed.split('/topics/').pop()!.trim() : trimmed
}

export function buildConsoleFallbackItems(
  projectId: string,
  topic: string,
  saEmail: string,
  displayName?: string
): ConsoleFallbackItem[] {
  const cleanName = (displayName ?? '').replace(/^@/, '').trim() || 'Orca Helper'
  return [
    { label: 'App name', value: cleanName.slice(0, 25), hint: '3–25 characters' },
    { label: 'Pub/Sub topic', value: topic, hint: 'Exact topic path, no trailing space' },
    { label: 'Runtime service account', value: saEmail, hint: 'Subscriber role already bound' },
    {
      label: 'Classic Chat publisher (classic Chat API only)',
      value: CLASSIC_CHAT_PUBLISHER_EMAIL,
      hint: `Grant roles/pubsub.publisher on ${topic} (project ${projectId}) if configuring a classic Google Chat app instead of a Workspace Add-on`
    }
  ]
}

function buildConsoleFallback(
  projectId: string,
  topic: string,
  saEmail: string,
  displayName?: string
) {
  return {
    consoleUrl: `https://console.developers.google.com/apis/api/chat.googleapis.com/hangouts-chat?project=${encodeURIComponent(projectId)}`,
    consoleItems: buildConsoleFallbackItems(projectId, topic, saEmail, displayName)
  }
}

export class GcloudClient {
  private readonly getGcloudBin: () => Promise<string | null>
  private readonly getGcloudResolution?: () => Promise<BinaryResolution>
  private readonly exec: ExecRunner
  private readonly env: () => Record<string, string | undefined>
  private readonly iamRetryDelaysMs: readonly number[]
  readonly fetchImpl: FetchLike
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  readonly now: () => number

  constructor(options: GcloudClientOptions) {
    this.getGcloudBin = options.getGcloudBin
    this.getGcloudResolution = options.getGcloudResolution
    this.exec = options.exec
    this.env = options.env ?? (() => process.env)
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.sleep = options.sleep ?? defaultSleep
    this.now = options.now ?? (() => Date.now())
    this.iamRetryDelaysMs = options.iamRetryDelaysMs ?? DEFAULT_IAM_RETRY_DELAYS_MS
  }

  private async resolveBinary(): Promise<string> {
    if (this.getGcloudResolution) {
      const res = await this.getGcloudResolution()
      if (res.resolved) return res.resolved
      const source = res.source?.trim() ?? ''
      if (source.startsWith('settings.gcloudBinPath missing:')) {
        const missingPath = source.slice('settings.gcloudBinPath missing:'.length).trim()
        const detail = `Configured gcloudBinPath does not exist: ${missingPath}`
        throw new GcloudError('cli_missing', detail, undefined, detail)
      }
      if (source) {
        const detail = `Google Cloud CLI (gcloud) is not available (${source}).`
        throw new GcloudError('cli_missing', detail, undefined, source)
      }
      throw new GcloudError('cli_missing', 'Google Cloud CLI (gcloud) is not installed.')
    }
    const bin = await this.getGcloudBin()
    if (!bin) {
      throw new GcloudError('cli_missing', 'Google Cloud CLI (gcloud) is not installed.')
    }
    return bin
  }

  private async runGcloud(
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
    allowInteractive = false
  ): Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }> {
    const bin = await this.resolveBinary()
    const baseEnv = this.env()
    const env = allowInteractive
      ? { ...baseEnv }
      : { ...baseEnv, CLOUDSDK_CORE_DISABLE_PROMPTS: '1' }
    const fullArgs = allowInteractive ? [...args] : [...args, '--quiet']
    const out = await this.exec.execFile(bin, fullArgs, {
      timeoutMs,
      env,
      signal
    })
    if (!allowInteractive && !out.ok) {
      const combined = `${out.stderr} ${out.error ?? ''} ${out.stdout}`
      if (isContextAwareAccessText(combined)) {
        throw new GcloudError(
          'permission_denied',
          'Access was blocked by Context-Aware Access policy. Contact your Google Workspace administrator.'
        )
      }
      if (isGcloudReauthText(combined)) {
        throw new GcloudError(
          'reauth_required',
          'Google Cloud session expired. Sign in again to continue.'
        )
      }
    }
    return {
      ok: out.ok,
      stdout: out.stdout,
      stderr: out.stderr,
      error: out.error
    }
  }

  private async retryIamOperation<T>(
    runAttempt: () => Promise<{ ok: true; value: T } | { ok: false; errText: string; fatal?: Error }>,
    buildFinalError: (lastErrText: string) => GcloudError,
    signal?: AbortSignal
  ): Promise<T> {
    const delays = this.iamRetryDelaysMs
    let lastErrText = ''
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      if (signal?.aborted) {
        throw new GcloudError('failed', 'Operation cancelled.')
      }
      const res = await runAttempt()
      if (res.ok) return res.value
      if (res.fatal) throw res.fatal
      lastErrText = res.errText
      if (!isRetryableIamOrPropagationError(res.errText) || attempt >= delays.length) {
        throw buildFinalError(lastErrText)
      }
      await this.sleep(delays[attempt], signal)
    }
    throw buildFinalError(lastErrText)
  }

  async listSignedInAccounts(signal?: AbortSignal): Promise<SignedInAccountsResult> {
    const out = await this.runGcloud(['auth', 'list', '--format=json'], 15_000, signal)
    if (!out.ok) {
      throw new GcloudError(
        'failed',
        `Unable to read Google Cloud accounts: ${redactErrorBody(out.stderr || out.error || out.stdout)}`
      )
    }
    let raw: unknown
    try {
      raw = JSON.parse(out.stdout || '[]')
    } catch {
      throw new GcloudError('failed', 'Unable to parse gcloud auth list output.')
    }
    if (!Array.isArray(raw)) {
      throw new GcloudError('failed', 'Unexpected gcloud auth list output.')
    }
    const accounts: string[] = []
    let active: string | null = null
    for (const item of raw as Array<{ account?: unknown; status?: unknown }>) {
      if (typeof item?.account === 'string' && item.account.trim()) {
        const acct = item.account.trim()
        if (!accounts.includes(acct)) accounts.push(acct)
        if (item.status === 'ACTIVE' && !active) {
          active = acct
        }
      }
    }
    return { accounts, active }
  }

  async getSignedInAccount(signal?: AbortSignal): Promise<string | null> {
    const { accounts, active } = await this.listSignedInAccounts(signal)
    return active ?? accounts[0] ?? null
  }

  /** Launches browser sign-in without changing the user's active default account or project. */
  async startInteractiveSignInDetailed(signal?: AbortSignal): Promise<InteractiveSignInResult> {
    const before = await this.listSignedInAccounts(signal)
    const beforeSet = new Set(before.accounts.map((a) => a.toLowerCase()))

    const out = await this.runGcloud(
      ['auth', 'login', '--no-activate', '--brief', '--force'],
      INTERACTIVE_LOGIN_TIMEOUT_MS,
      signal,
      true
    )
    if (signal?.aborted || !out.ok) {
      throw new GcloudError('failed', formatInteractiveLoginError(out, Boolean(signal?.aborted)))
    }

    const after = await this.listSignedInAccounts(signal)
    const loggedInMatch = `${out.stderr}\n${out.stdout}`.match(
      /logged in as \[([^\s[\]]+@[^\s[\]]+)\]/i
    )
    if (loggedInMatch?.[1]) {
      const matched = loggedInMatch[1].trim()
      const accounts = after.accounts.includes(matched)
        ? after.accounts
        : [...after.accounts, matched]
      return {
        account: matched,
        accounts,
        added: !beforeSet.has(matched.toLowerCase())
      }
    }

    const newlyAdded = after.accounts.filter((a) => !beforeSet.has(a.toLowerCase()))
    if (newlyAdded.length > 0) {
      return {
        account: newlyAdded[0],
        accounts: after.accounts,
        added: true
      }
    }

    if (after.accounts.length === 1) {
      return {
        account: after.accounts[0],
        accounts: after.accounts,
        added: false
      }
    }

    const fallback = after.active ?? after.accounts[0] ?? null
    if (!fallback) {
      throw new GcloudError('reauth_required', 'No active Google Cloud account found after sign-in.')
    }
    return {
      account: fallback,
      accounts: after.accounts,
      added: false
    }
  }

  /** Launches browser sign-in without changing the user's active default account or project. */
  async startInteractiveSignIn(signal?: AbortSignal): Promise<string> {
    const res = await this.startInteractiveSignInDetailed(signal)
    return res.account
  }

  async getOperatorAccessToken(account: string, signal?: AbortSignal): Promise<string> {
    const out = await this.runGcloud(
      ['auth', 'print-access-token', `--account=${account}`],
      15_000,
      signal
    )
    if (!out.ok) {
      const msg = `${out.stderr} ${out.error ?? ''} ${out.stdout}`
      throw new GcloudError(
        'failed',
        `Unable to obtain gcloud token: ${redactErrorBody(msg)}`
      )
    }
    const token = out.stdout.trim()
    if (!token) {
      throw new GcloudError('reauth_required', 'gcloud returned an empty access token.')
    }
    return token
  }

  async listProjectsDetailed(account: string, signal?: AbortSignal): Promise<ProjectListResult> {
    const out = await this.runGcloud(
      ['projects', 'list', '--account=' + account, '--limit=201', '--format=json'],
      20_000,
      signal
    )
    if (!out.ok) {
      const msg = `${out.stderr} ${out.error ?? ''} ${out.stdout}`
      throw new GcloudError('failed', `Unable to list projects: ${redactErrorBody(msg)}`)
    }
    let raw: unknown
    try {
      raw = JSON.parse(out.stdout || '[]')
    } catch {
      throw new GcloudError('failed', 'Unable to parse Google Cloud project list output.')
    }
    if (!Array.isArray(raw)) {
      throw new GcloudError('failed', 'Unexpected Google Cloud project list output.')
    }
    const all = (
      raw as Array<{
        projectId?: unknown
        projectNumber?: unknown
        name?: unknown
      }>
    )
      .filter((p) => typeof p?.projectId === 'string' && typeof p?.projectNumber === 'string')
      .map((p) => ({
        id: p.projectId as string,
        number: p.projectNumber as string,
        displayName:
          typeof p.name === 'string' && p.name.trim() ? p.name : (p.projectId as string)
      }))
    const truncated = all.length > 200
    return {
      projects: truncated ? all.slice(0, 200) : all,
      truncated
    }
  }

  async listProjects(account: string, signal?: AbortSignal): Promise<GcpProjectOption[]> {
    const res = await this.listProjectsDetailed(account, signal)
    return res.projects
  }

  async fetchJson(
    url: string,
    token: string,
    init: {
      method?: string
      body?: Record<string, unknown>
      quotaProject?: string
      signal?: AbortSignal
      timeoutMs?: number
    } = {}
  ): Promise<{ ok: boolean; status: number; json: Record<string, unknown>; text: string }> {
    const timeoutMs = init.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
    const ac = new AbortController()
    const onParentAbort = () => ac.abort(init.signal?.reason)
    if (init.signal) {
      if (init.signal.aborted) {
        ac.abort(init.signal.reason)
      } else {
        init.signal.addEventListener('abort', onParentAbort, { once: true })
      }
    }
    const timer = setTimeout(() => {
      ac.abort(new Error(`HTTP request timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    try {
      const res = await this.fetchImpl(url, {
        method: init.method ?? 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.quotaProject ? { 'x-goog-user-project': init.quotaProject } : {}),
          ...(init.body ? { 'content-type': 'application/json' } : {})
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
        signal: ac.signal
      })
      const text = await res.text()
      let json: Record<string, unknown> = {}
      try {
        const parsed = text ? JSON.parse(text) : {}
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>
        }
      } catch {
        // keep empty object
      }
      return { ok: res.ok, status: res.status, json, text }
    } finally {
      clearTimeout(timer)
      init.signal?.removeEventListener('abort', onParentAbort)
    }
  }

  async readChatAppConfig(
    projectNumber: string,
    projectId: string,
    token: string,
    signal?: AbortSignal
  ): Promise<ChatAppConfigReadResult> {
    const res = await this.fetchJson(
      `https://gsuiteaddons.googleapis.com/v1/projects/${projectNumber}/chatAppConfig?view=FULL`,
      token,
      { quotaProject: projectId, signal }
    )
    if (res.status === 401) {
      return {
        state: 'auth-error',
        error: 'Google Cloud session expired. Sign in again to continue.'
      }
    }
    if (res.status === 403 || res.status === 400) {
      const parsedErr = parseGoogleApiError(res.json, res.text)
      if (res.status === 403 && parsedErr.isServiceDisabled) {
        return {
          state: 'service-disabled',
          reason: parsedErr.reason ?? 'SERVICE_DISABLED',
          error: parsedErr.friendlyMessage
        }
      }
      return {
        state: 'denied',
        reason: parsedErr.reason,
        error: parsedErr.friendlyMessage
      }
    }
    if (res.status !== 200) {
      return {
        state: 'error',
        error: `HTTP ${res.status}: ${redactErrorBody(res.text)}`
      }
    }
    const keys = Object.keys(res.json).filter((k) => k !== 'name')
    if (keys.length === 0) {
      return { state: 'empty' }
    }
    const ifc = (res.json.interactiveFeatureConfig ?? {}) as Record<string, unknown>
    const cc = (ifc.connectionConfig ?? {}) as Record<string, unknown>
    const pubsub = (cc.cloudPubSubEndpointConfig ?? {}) as Record<string, unknown>
    const topic =
      typeof pubsub.topic === 'string' && pubsub.topic.trim() ? pubsub.topic.trim() : null
    const rawState = res.json.state
    const appState: ExistingChatApp['state'] =
      rawState === 'ACTIVE' || rawState === 'DISABLED' ? rawState : 'UNKNOWN'
    const displayName =
      typeof res.json.displayName === 'string' && res.json.displayName.trim()
        ? res.json.displayName.trim()
        : 'Existing Chat app'
    const markupSyntax: MarkupSyntax =
      res.json.markupSyntax === 'MARKUP_SYNTAX_CHAT'
        ? 'MARKUP_SYNTAX_CHAT'
        : 'MARKUP_SYNTAX_MARKDOWN'
    return {
      state: 'existing',
      existingApp: { displayName, state: appState, topic },
      markupSyntax,
      rawTopic: topic
    }
  }

  private async checkOrgPolicyEnforced(
    constraints: readonly string[],
    projectId: string,
    account: string,
    signal?: AbortSignal
  ): Promise<boolean | undefined> {
    let sawReadable = false
    for (const constraint of constraints) {
      const out = await this.runGcloud(
        [
          'resource-manager',
          'org-policies',
          'describe',
          constraint,
          '--effective',
          `--project=${projectId}`,
          `--account=${account}`,
          '--format=json'
        ],
        15_000,
        signal
      )
      if (!out.ok) continue
      sawReadable = true
      try {
        const parsed = JSON.parse(out.stdout || '{}') as {
          booleanPolicy?: { enforced?: boolean }
          listPolicy?: { allValues?: string }
        }
        if (parsed.booleanPolicy?.enforced === true) return true
      } catch {
        // ignore unparseable policy
      }
    }
    return sawReadable ? false : undefined
  }

  async isKeyCreationBlocked(
    projectId: string,
    account: string,
    signal?: AbortSignal
  ): Promise<boolean | undefined> {
    return this.checkOrgPolicyEnforced(
      [
        'iam.disableServiceAccountKeyCreation',
        'iam.managed.disableServiceAccountKeyCreation'
      ],
      projectId,
      account,
      signal
    )
  }

  async isServiceAccountCreationBlocked(
    projectId: string,
    account: string,
    signal?: AbortSignal
  ): Promise<boolean | undefined> {
    return this.checkOrgPolicyEnforced(
      [
        'iam.disableServiceAccountCreation',
        'iam.managed.disableServiceAccountCreation'
      ],
      projectId,
      account,
      signal
    )
  }

  async getConfiguredImpersonation(signal?: AbortSignal): Promise<string | null> {
    try {
      const out = await this.runGcloud(
        ['config', 'get-value', 'auth/impersonate_service_account'],
        10_000,
        signal
      )
      if (!out.ok) return null
      const val = out.stdout.trim()
      if (!val || val === '(unset)') return null
      if (/^[^\s@]+@[^\s@]+\.gserviceaccount\.com$/i.test(val)) {
        return val
      }
      return null
    } catch (err) {
      if (err instanceof GcloudError && err.code === 'reauth_required') throw err
      return null
    }
  }

  async runProjectPreflight(params: {
    projectId: string
    account: string | null
    secretsProtection: SecretsProtectionStatus
    signal?: AbortSignal
  }): Promise<{
    preflight: PreflightStatus
    projectNumber: string | null
    projectName: string | null
    markupSyntax: MarkupSyntax
  }> {
    const projectId = params.projectId.trim()
    const defaultAuthMode: AuthMode =
      params.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless'

    if (!projectId) {
      return {
        preflight: {
          state: 'idle',
          projectId: '',
          account: params.account,
          authMode: defaultAuthMode,
          workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
          summary: 'Select a bot and Google Cloud project to check readiness.'
        },
        projectNumber: null,
        projectName: null,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }
    if (!PROJECT_ID_RE.test(projectId)) {
      return {
        preflight: {
          state: 'error',
          projectId,
          account: params.account,
          authMode: defaultAuthMode,
          workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
          summary: 'Invalid project ID format',
          detail: 'Use 6–30 lowercase letters, digits, or hyphens starting with a letter.'
        },
        projectNumber: null,
        projectName: null,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }
    if (!params.account) {
      return {
        preflight: {
          state: 'signed-out',
          projectId,
          account: null,
          authMode: defaultAuthMode,
          workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
          summary: 'Sign in to Google Cloud to inspect this project.'
        },
        projectNumber: null,
        projectName: null,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }

    let token: string
    try {
      token = await this.getOperatorAccessToken(params.account, params.signal)
    } catch (err) {
      const isReauth = err instanceof GcloudError && err.code === 'reauth_required'
      const isCliMissing = err instanceof GcloudError && err.code === 'cli_missing'
      return {
        preflight: {
          state: isCliMissing ? 'cli-missing' : isReauth ? 'signed-out' : 'error',
          projectId,
          account: params.account,
          authMode: defaultAuthMode,
          ...(isCliMissing && err.reason ? { cliErrorReason: err.reason } : {}),
          workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
          summary: err instanceof Error ? err.message : String(err)
        },
        projectNumber: null,
        projectName: null,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }

    // 1. Project lookup & lifecycleState verification.
    const projRes = await this.fetchJson(
      `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`,
      token,
      { signal: params.signal }
    )
    if (!projRes.ok) {
      const parsedErr = parseGoogleApiError(projRes.json, projRes.text)
      return {
        preflight: {
          state:
            projRes.status === 401
              ? 'signed-out'
              : projRes.status === 403 && !parsedErr.isVpcSc && !parsedErr.isServiceDisabled
                ? 'missing-iam'
                : 'error',
          projectId,
          account: params.account,
          authMode: defaultAuthMode,
          workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
          summary:
            projRes.status === 401
              ? 'Google Cloud session expired. Sign in again to continue.'
              : projRes.status === 403
                ? parsedErr.isVpcSc || parsedErr.isServiceDisabled || parsedErr.isUserProjectDenied
                  ? parsedErr.friendlyMessage
                  : 'No access to this Google Cloud project'
                : `Unable to read project (HTTP ${projRes.status})`,
          detail: parsedErr.friendlyMessage
        },
        projectNumber: null,
        projectName: null,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }

    const lifecycleState =
      typeof projRes.json.lifecycleState === 'string' ? projRes.json.lifecycleState : undefined
    if (lifecycleState && lifecycleState !== 'ACTIVE') {
      return {
        preflight: {
          state: 'error',
          projectId,
          account: params.account,
          authMode: defaultAuthMode,
          workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
          summary: `Project "${projectId}" is not active (${lifecycleState})`,
          detail:
            'Select an active Google Cloud project. Projects pending deletion or inactive cannot host a Google Chat app.'
        },
        projectNumber: null,
        projectName: null,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }

    const projectNumber =
      typeof projRes.json.projectNumber === 'string' ? projRes.json.projectNumber : ''
    const projectName = typeof projRes.json.name === 'string' ? projRes.json.name : projectId

    // 2. Operational permissions check (never assume granted on error or empty response).
    const permRes = await this.fetchJson(
      `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}:testIamPermissions`,
      token,
      {
        method: 'POST',
        body: { permissions: [...ALL_PREFLIGHT_PERMISSIONS] },
        signal: params.signal
      }
    )
    if (!permRes.ok) {
      const parsedErr = parseGoogleApiError(permRes.json, permRes.text)
      return {
        preflight: {
          state: permRes.status === 401 ? 'signed-out' : 'error',
          projectId,
          account: params.account,
          authMode: defaultAuthMode,
          workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
          summary:
            permRes.status === 401
              ? 'Google Cloud session expired. Sign in again to continue.'
              : 'Could not verify project IAM permissions — click Check again',
          detail: parsedErr.friendlyMessage
        },
        projectNumber,
        projectName,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }
    const granted = Array.isArray(permRes.json.permissions)
      ? (permRes.json.permissions as string[])
      : []

    // 3. Soft billing check (never hard-blocks setup).
    let billingEnabled: boolean | undefined
    const billRes = await this.fetchJson(
      `https://cloudbilling.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/billingInfo`,
      token,
      { quotaProject: projectId, signal: params.signal }
    )
    if (billRes.ok && typeof billRes.json.billingEnabled === 'boolean') {
      billingEnabled = billRes.json.billingEnabled
    }

    // 4. Org policy + keyring check + impersonation config check.
    let keyPolicyBlocked: boolean | undefined
    let saCreationBlocked: boolean | undefined
    let impersonatedSa: string | null = null
    try {
      keyPolicyBlocked = await this.isKeyCreationBlocked(projectId, params.account, params.signal)
      saCreationBlocked = await this.isServiceAccountCreationBlocked(
        projectId,
        params.account,
        params.signal
      )
      impersonatedSa = await this.getConfiguredImpersonation(params.signal)
    } catch (err) {
      if (err instanceof GcloudError && err.code === 'reauth_required') {
        return {
          preflight: {
            state: 'signed-out',
            projectId,
            account: params.account,
            authMode: defaultAuthMode,
            workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
            summary: err.message
          },
          projectNumber,
          projectName,
          markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
        }
      }
      throw err
    }

    const mustUseKeyless =
      keyPolicyBlocked === true || params.secretsProtection !== 'os-keyring'
    const authMode: AuthMode = mustUseKeyless ? 'keyless' : 'sa-key'

    // Evaluate required permissions against the resolved authMode subset.
    const requiredForMode: readonly string[] = [
      ...REQUIRED_COMMON_PERMISSIONS,
      ...(authMode === 'keyless' ? REQUIRED_KEYLESS_PERMISSIONS : REQUIRED_SA_KEY_PERMISSIONS)
    ]
    const missingPermissions = requiredForMode.filter((p) => !granted.includes(p))

    const detailNotes: string[] = []
    if (saCreationBlocked === true) {
      detailNotes.push(
        'Organization policy blocks creating new service accounts (iam.disableServiceAccountCreation).'
      )
    }
    if (impersonatedSa) {
      detailNotes.push(
        `Warning: gcloud config auth/impersonate_service_account is set to ${impersonatedSa}; active token identity may differ from ${params.account}.`
      )
    }

    // 5. Singleton Chat App collision guard (strictly fail-closed).
    const cfg = await this.readChatAppConfig(projectNumber, projectId, token, params.signal)
    if (cfg.state === 'auth-error') {
      return {
        preflight: {
          state: 'signed-out',
          projectId,
          account: params.account,
          authMode,
          keyPolicyBlocked: keyPolicyBlocked === true,
          ...(saCreationBlocked !== undefined ? { saCreationBlocked } : {}),
          ...(billingEnabled !== undefined ? { billingEnabled } : {}),
          workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
          summary: cfg.error ?? 'Google Cloud session expired. Sign in again to continue.'
        },
        projectNumber,
        projectName,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }

    if (cfg.state === 'existing' && cfg.existingApp) {
      const collisionDetail = [
        'Each Google Cloud project supports one Chat app. Reuse it safely or pick another project.',
        ...detailNotes
      ].join(' ')
      return {
        preflight: {
          state: 'collision',
          projectId,
          account: params.account,
          authMode,
          keyPolicyBlocked: keyPolicyBlocked === true,
          ...(saCreationBlocked !== undefined ? { saCreationBlocked } : {}),
          ...(billingEnabled !== undefined ? { billingEnabled } : {}),
          existingApp: cfg.existingApp,
          workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
          summary: `@${cfg.existingApp.displayName} already uses this project`,
          detail: collisionDetail
        },
        projectNumber,
        projectName,
        markupSyntax: cfg.markupSyntax ?? 'MARKUP_SYNTAX_MARKDOWN'
      }
    }

    if (missingPermissions.length > 0) {
      return {
        preflight: {
          state: 'missing-iam',
          projectId,
          account: params.account,
          authMode,
          keyPolicyBlocked: keyPolicyBlocked === true,
          ...(saCreationBlocked !== undefined ? { saCreationBlocked } : {}),
          ...(billingEnabled !== undefined ? { billingEnabled } : {}),
          missingPermissions,
          workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
          summary: `Missing ${missingPermissions.length} required permission(s)`,
          ...(detailNotes.length > 0 ? { detail: detailNotes.join(' ') } : {})
        },
        projectNumber,
        projectName,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }

    if (cfg.state === 'error') {
      return {
        preflight: {
          state: 'error',
          projectId,
          account: params.account,
          authMode,
          keyPolicyBlocked: keyPolicyBlocked === true,
          ...(saCreationBlocked !== undefined ? { saCreationBlocked } : {}),
          ...(billingEnabled !== undefined ? { billingEnabled } : {}),
          workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
          summary: 'Could not check existing Chat app — click Check again',
          detail: [cfg.error, ...detailNotes].filter(Boolean).join(' ')
        },
        projectNumber,
        projectName,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }

    if (cfg.state === 'denied') {
      return {
        preflight: {
          state: 'error',
          projectId,
          account: params.account,
          authMode,
          keyPolicyBlocked: keyPolicyBlocked === true,
          ...(saCreationBlocked !== undefined ? { saCreationBlocked } : {}),
          ...(billingEnabled !== undefined ? { billingEnabled } : {}),
          workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
          summary: cfg.reason
            ? `Could not check existing Chat app (${cfg.reason})`
            : 'Could not check existing Chat app',
          detail: [cfg.error, ...detailNotes].filter(Boolean).join(' ')
        },
        projectNumber,
        projectName,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }

    const authLabel =
      authMode === 'keyless'
        ? keyPolicyBlocked
          ? 'Org policy blocks keys · Keyless sign-in'
          : 'Keyless sign-in'
        : 'Secure credential store'
    const billingSuffix = billingEnabled === false ? ' · Billing disabled (may still work)' : ''
    const appSuffix =
      cfg.state === 'service-disabled'
        ? 'Add-ons API will be enabled and re-checked before updating'
        : 'No existing Chat app'
    if (cfg.state === 'service-disabled') {
      detailNotes.unshift(
        'Google Workspace Add-ons API is not enabled yet; setup will enable it and re-check for an existing Chat app before making changes.'
      )
    }
    return {
      preflight: {
        state: 'ready',
        projectId,
        account: params.account,
        authMode,
        keyPolicyBlocked: keyPolicyBlocked === true,
        ...(saCreationBlocked !== undefined ? { saCreationBlocked } : {}),
        ...(billingEnabled !== undefined ? { billingEnabled } : {}),
        existingApp: null,
        workspaceNote: WORKSPACE_REQUIREMENT_NOTE,
        summary: `Ready · ${authLabel} · ${appSuffix}${billingSuffix}`,
        ...(detailNotes.length > 0 ? { detail: detailNotes.join(' ') } : {})
      },
      projectNumber,
      projectName,
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
    }
  }

  async enableMissingApis(projectId: string, account: string, signal?: AbortSignal): Promise<void> {
    const out = await this.runGcloud(
      [
        'services',
        'enable',
        ...REQUIRED_APIS,
        `--project=${projectId}`,
        `--account=${account}`
      ],
      90_000,
      signal
    )
    if (!out.ok) {
      throw new GcloudError(
        'failed',
        `Failed to enable Google APIs: ${redactErrorBody(out.stderr || out.error || out.stdout)}`
      )
    }
  }

  async getAddonPublisherEmail(
    projectId: string,
    projectNumber: string,
    account: string,
    retryAttempts = 6,
    retryBaseMs = 3_000,
    signal?: AbortSignal
  ): Promise<string> {
    const expected = `service-${projectNumber}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`
    let lastErr = ''
    for (let i = 0; i < retryAttempts; i++) {
      const out = await this.runGcloud(
        [
          'workspace-add-ons',
          'get-authorization',
          `--project=${projectId}`,
          `--account=${account}`,
          '--format=json'
        ],
        20_000,
        signal
      )
      if (out.ok) {
        try {
          const parsed = JSON.parse(out.stdout || '{}') as { serviceAccountEmail?: unknown }
          if (typeof parsed.serviceAccountEmail === 'string' && parsed.serviceAccountEmail.trim()) {
            const email = parsed.serviceAccountEmail.trim()
            if (email === expected) {
              return email
            }
            throw new GcloudError(
              'failed',
              `Unexpected Workspace Add-on publisher identity "${email}" (expected "${expected}").`
            )
          }
        } catch (err) {
          if (err instanceof GcloudError) throw err
          // retry on malformed JSON
        }
      } else {
        lastErr = redactErrorBody(out.stderr || out.error || out.stdout)
      }
      if (i < retryAttempts - 1) {
        await this.sleep(retryBaseMs * (i + 1), signal)
      }
    }
    throw new GcloudError(
      'failed',
      `Could not verify Workspace Add-on publisher identity (${expected}): ${lastErr}`
    )
  }

  async inspectSubscription(
    projectId: string,
    subscriptionId: string,
    expectedTopic: string,
    account: string,
    signal?: AbortSignal
  ): Promise<SubscriptionInspection> {
    const out = await this.runGcloud(
      [
        'pubsub',
        'subscriptions',
        'describe',
        subscriptionId,
        `--project=${projectId}`,
        `--account=${account}`,
        '--format=json'
      ],
      15_000,
      signal
    )
    if (!out.ok) {
      const errCombined = `${out.stderr} ${out.error ?? ''}`.toLowerCase()
      if (
        errCombined.includes('not_found') ||
        errCombined.includes('not found') ||
        errCombined.includes('404')
      ) {
        return { exists: false, compatible: false }
      }
      throw new GcloudError(
        'failed',
        `Could not inspect subscription "${subscriptionId}": ${redactErrorBody(out.stderr || out.error || out.stdout)}`
      )
    }

    let parsed: {
      topic?: unknown
      pushConfig?: { pushEndpoint?: unknown }
      bigqueryConfig?: Record<string, unknown>
      cloudStorageConfig?: Record<string, unknown>
    }
    try {
      parsed = JSON.parse(out.stdout || '{}') as typeof parsed
    } catch {
      return {
        exists: true,
        compatible: false,
        reason: 'subscription metadata could not be parsed'
      }
    }

    const actualTopic = typeof parsed.topic === 'string' ? parsed.topic.trim() : ''
    const problems: string[] = []
    if (!actualTopic || actualTopic === '_deleted-topic_') {
      problems.push('attached topic was deleted')
    } else if (actualTopic !== expectedTopic) {
      problems.push(`points to topic "${actualTopic}" instead of "${expectedTopic}"`)
    }

    const pushEndpoint =
      typeof parsed.pushConfig?.pushEndpoint === 'string'
        ? parsed.pushConfig.pushEndpoint.trim()
        : ''
    if (pushEndpoint) {
      problems.push(`has a push endpoint configured (${pushEndpoint})`)
    }
    if (
      parsed.bigqueryConfig &&
      typeof parsed.bigqueryConfig === 'object' &&
      Object.keys(parsed.bigqueryConfig).length > 0
    ) {
      problems.push('has BigQuery delivery configured')
    }
    if (
      parsed.cloudStorageConfig &&
      typeof parsed.cloudStorageConfig === 'object' &&
      Object.keys(parsed.cloudStorageConfig).length > 0
    ) {
      problems.push('has Cloud Storage delivery configured')
    }

    return {
      exists: true,
      compatible: problems.length === 0,
      topic: actualTopic,
      ...(problems.length > 0 ? { reason: problems.join('; ') } : {})
    }
  }

  private async bindTopicPublisher(
    projectId: string,
    topicId: string,
    publisherEmail: string,
    account: string,
    signal?: AbortSignal
  ): Promise<void> {
    const member = `serviceAccount:${publisherEmail}`
    await this.retryIamOperation(
      async () => {
        const out = await this.runGcloud(
          [
            'pubsub',
            'topics',
            'add-iam-policy-binding',
            topicId,
            `--member=${member}`,
            '--role=roles/pubsub.publisher',
            `--project=${projectId}`,
            `--account=${account}`
          ],
          20_000,
          signal
        )
        if (out.ok) return { ok: true, value: undefined }
        const errText = `${out.stderr} ${out.error ?? ''}`.trim()
        if (isDomainRestrictedSharingError(errText)) {
          return {
            ok: false,
            errText,
            fatal: new GcloudError(
              'policy_blocked',
              `Organization policy (constraints/iam.allowedPolicyMemberDomains — Domain Restricted Sharing) blocked granting roles/pubsub.publisher to ${member}. Ask your Google Cloud admin to add an org-policy exception allowing Google Chat's publisher identity on this project.`
            )
          }
        }
        return { ok: false, errText }
      },
      (lastErr) =>
        new GcloudError(
          'failed',
          `Failed to grant publisher IAM on topic: ${redactErrorBody(lastErr)}`
        ),
      signal
    )
  }

  async bindClassicChatPublisher(
    topic: string,
    projectId: string,
    account: string,
    signal?: AbortSignal
  ): Promise<void> {
    const topicId = extractTopicId(topic)
    if (!topicId) {
      throw new GcloudError('failed', 'Invalid Pub/Sub topic path for classic Chat publisher binding.')
    }
    await this.bindTopicPublisher(
      projectId,
      topicId,
      CLASSIC_CHAT_PUBLISHER_EMAIL,
      account,
      signal
    )
  }

  async ensureTopicAndSubscription(params: {
    projectId: string
    account: string
    topicId?: string
    subscriptionId?: string
    publisherEmail: string
    signal?: AbortSignal
  }): Promise<{ topic: string; subscription: string }> {
    const topicId = params.topicId ?? DEFAULT_TOPIC_ID
    const subscriptionId = params.subscriptionId ?? DEFAULT_SUBSCRIPTION_ID
    const topic = `projects/${params.projectId}/topics/${topicId}`
    const subscription = `projects/${params.projectId}/subscriptions/${subscriptionId}`

    const descTopic = await this.runGcloud(
      [
        'pubsub',
        'topics',
        'describe',
        topicId,
        `--project=${params.projectId}`,
        `--account=${params.account}`
      ],
      15_000,
      params.signal
    )
    if (!descTopic.ok) {
      const mkTopic = await this.runGcloud(
        [
          'pubsub',
          'topics',
          'create',
          topicId,
          `--project=${params.projectId}`,
          `--account=${params.account}`
        ],
        20_000,
        params.signal
      )
      if (!mkTopic.ok && !mkTopic.stderr.includes('ALREADY_EXISTS')) {
        throw new GcloudError(
          'failed',
          `Failed to create Pub/Sub topic: ${redactErrorBody(mkTopic.stderr || mkTopic.error || '')}`
        )
      }
    }

    await this.bindTopicPublisher(
      params.projectId,
      topicId,
      params.publisherEmail,
      params.account,
      params.signal
    )

    const inspected = await this.inspectSubscription(
      params.projectId,
      subscriptionId,
      topic,
      params.account,
      params.signal
    )
    if (inspected.exists) {
      if (!inspected.compatible) {
        throw new GcloudError(
          'failed',
          `Existing subscription "${subscriptionId}" cannot be reused: ${inspected.reason}. Delete or rename it in Cloud Console and retry.`
        )
      }
      return { topic, subscription }
    }

    const mkSub = await this.runGcloud(
      [
        'pubsub',
        'subscriptions',
        'create',
        subscriptionId,
        `--topic=${topicId}`,
        '--ack-deadline=60',
        '--expiration-period=never',
        `--project=${params.projectId}`,
        `--account=${params.account}`
      ],
      20_000,
      params.signal
    )
    if (!mkSub.ok) {
      if (mkSub.stderr.includes('ALREADY_EXISTS')) {
        const recheck = await this.inspectSubscription(
          params.projectId,
          subscriptionId,
          topic,
          params.account,
          params.signal
        )
        if (!recheck.compatible) {
          throw new GcloudError(
            'failed',
            `Existing subscription "${subscriptionId}" cannot be reused: ${recheck.reason}. Delete or rename it in Cloud Console and retry.`
          )
        }
      } else {
        throw new GcloudError(
          'failed',
          `Failed to create Pub/Sub subscription: ${redactErrorBody(mkSub.stderr || mkSub.error || '')}`
        )
      }
    }
    return { topic, subscription }
  }

  async resolveSubscriptionTopic(
    projectId: string,
    subscriptionId: string,
    account: string,
    signal?: AbortSignal
  ): Promise<string> {
    const out = await this.runGcloud(
      [
        'pubsub',
        'subscriptions',
        'describe',
        subscriptionId,
        `--project=${projectId}`,
        `--account=${account}`,
        '--format=json'
      ],
      20_000,
      signal
    )
    if (!out.ok) {
      throw new GcloudError(
        'failed',
        `Could not inspect subscription "${subscriptionId}": ${redactErrorBody(out.stderr)}`
      )
    }
    const parsed = JSON.parse(out.stdout || '{}') as { topic?: unknown }
    if (typeof parsed.topic !== 'string' || !parsed.topic.trim()) {
      throw new GcloudError('failed', `Subscription "${subscriptionId}" did not include a topic path.`)
    }
    return parsed.topic.trim()
  }

  async listTopicSubscriptions(
    projectId: string,
    topicPath: string,
    account: string,
    signal?: AbortSignal
  ): Promise<string[]> {
    const topicId = extractTopicId(topicPath)
    if (!topicId) return []
    const out = await this.runGcloud(
      [
        'pubsub',
        'topics',
        'list-subscriptions',
        topicId,
        `--project=${projectId}`,
        `--account=${account}`,
        '--format=json'
      ],
      20_000,
      signal
    )
    if (!out.ok) {
      const msg = `${out.stderr} ${out.error ?? ''} ${out.stdout}`
      throw new GcloudError(
        'failed',
        `Could not list subscriptions for topic "${topicId}": ${redactErrorBody(msg)}`
      )
    }
    try {
      const parsed = JSON.parse(out.stdout || '[]') as unknown
      if (!Array.isArray(parsed)) return []
      return parsed
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) =>
          s.startsWith('projects/') ? s.trim() : `projects/${projectId}/subscriptions/${s.trim()}`
        )
    } catch {
      return []
    }
  }

  async createCoexistSubscription(params: {
    projectId: string
    topic: string
    subscriptionId: string
    subscriberSaEmail: string
    account: string
    signal?: AbortSignal
  }): Promise<string> {
    const inspected = await this.inspectSubscription(
      params.projectId,
      params.subscriptionId,
      params.topic,
      params.account,
      params.signal
    )
    if (inspected.exists) {
      if (!inspected.compatible) {
        throw new GcloudError(
          'failed',
          `Existing subscription "${params.subscriptionId}" cannot be reused: ${inspected.reason}. Delete or rename it in Cloud Console and retry.`
        )
      }
    } else {
      const mk = await this.runGcloud(
        [
          'pubsub',
          'subscriptions',
          'create',
          params.subscriptionId,
          `--topic=${params.topic}`,
          '--ack-deadline=60',
          '--expiration-period=never',
          `--project=${params.projectId}`,
          `--account=${params.account}`
        ],
        20_000,
        params.signal
      )
      if (!mk.ok) {
        if (mk.stderr.includes('ALREADY_EXISTS')) {
          const recheck = await this.inspectSubscription(
            params.projectId,
            params.subscriptionId,
            params.topic,
            params.account,
            params.signal
          )
          if (!recheck.compatible) {
            throw new GcloudError(
              'failed',
              `Existing subscription "${params.subscriptionId}" cannot be reused: ${recheck.reason}. Delete or rename it in Cloud Console and retry.`
            )
          }
        } else {
          throw new GcloudError(
            'failed',
            `Failed to create coexistence subscription: ${redactErrorBody(mk.stderr || mk.error || '')}`
          )
        }
      }
    }
    await this.bindSubscriptionConsumer(
      params.projectId,
      params.subscriptionId,
      params.subscriberSaEmail,
      params.account,
      params.signal
    )
    return `projects/${params.projectId}/subscriptions/${params.subscriptionId}`
  }

  async patchChatAppConfig(params: {
    projectNumber: string
    projectId: string
    topic: string
    displayName: string
    account: string
    token: string
    testUsers?: string[]
    signal?: AbortSignal
  }): Promise<
    { ok: true; markupSyntax: MarkupSyntax } | { ok: false; needsConsole: true; reason: string }
  > {
    // Re-read first to catch concurrent drift — strictly fail closed on non-empty states!
    const current = await this.readChatAppConfig(
      params.projectNumber,
      params.projectId,
      params.token,
      params.signal
    )
    if (current.state === 'existing') {
      if (current.rawTopic === params.topic) {
        return {
          ok: true,
          markupSyntax: current.markupSyntax ?? 'MARKUP_SYNTAX_MARKDOWN'
        }
      }
      return {
        ok: false,
        needsConsole: true,
        reason: 'Chat app configuration changed externally; review in Cloud Console.'
      }
    }
    if (current.state === 'auth-error') {
      throw new GcloudError(
        'reauth_required',
        current.error ?? 'Google Cloud session expired. Sign in again to continue.',
        401
      )
    }
    if (current.state !== 'empty') {
      return {
        ok: false,
        needsConsole: true,
        reason:
          current.error ??
          'Could not verify existing Chat app configuration before updating; review in Cloud Console.'
      }
    }

    const mask = 'displayName,description,state,interactiveFeatureConfig'
    const allowlistedTestingPrincipals = dedupeTestUsers(params.account, params.testUsers)
    const patchUrl = `https://gsuiteaddons.googleapis.com/v1/projects/${params.projectNumber}/chatAppConfig?updateMask=${encodeURIComponent(mask)}`
    const patchBody = {
      name: `projects/${params.projectNumber}/chatAppConfig`,
      displayName: params.displayName.slice(0, 25),
      description: 'Answers Orca bot requests in Google Chat',
      state: 'ACTIVE',
      interactiveFeatureConfig: {
        supportsMultiuserSpaces: true,
        allowlistedTestingPrincipals,
        connectionConfig: {
          cloudPubSubEndpointConfig: {
            topic: params.topic
          }
        }
      }
    }

    let patchRes: { ok: boolean; status: number; json: Record<string, unknown>; text: string } | null =
      null
    const maxPatchAttempts = 3
    for (let attempt = 0; attempt < maxPatchAttempts; attempt++) {
      patchRes = await this.fetchJson(patchUrl, params.token, {
        method: 'PATCH',
        quotaProject: params.projectId,
        signal: params.signal,
        body: patchBody
      })
      if (patchRes.ok) break
      if (patchRes.status === 401) {
        throw new GcloudError(
          'reauth_required',
          'Google Cloud session expired. Sign in again to continue.',
          401
        )
      }
      const isTransient = patchRes.status === 429 || patchRes.status >= 500
      if (!isTransient || attempt >= maxPatchAttempts - 1) {
        break
      }
      await this.sleep(1_000 * (attempt + 1), params.signal)
    }

    if (!patchRes || !patchRes.ok) {
      return {
        ok: false,
        needsConsole: true,
        reason: `PATCH chatAppConfig returned HTTP ${patchRes?.status ?? 0}: ${redactErrorBody(patchRes?.text ?? '')}`
      }
    }

    const verify = await this.readChatAppConfig(
      params.projectNumber,
      params.projectId,
      params.token,
      params.signal
    )
    if (verify.state === 'auth-error') {
      throw new GcloudError(
        'reauth_required',
        verify.error ?? 'Google Cloud session expired. Sign in again to continue.',
        401
      )
    }
    if (
      verify.state !== 'existing' ||
      verify.rawTopic !== params.topic ||
      verify.existingApp?.state !== 'ACTIVE'
    ) {
      const detail =
        verify.state !== 'existing'
          ? `read-back returned ${verify.state}${verify.error ? ` (${verify.error})` : ''}`
          : verify.rawTopic !== params.topic
            ? `topic mismatch (got "${verify.rawTopic ?? 'none'}", expected "${params.topic}")`
            : `app state is "${verify.existingApp?.state ?? 'UNKNOWN'}" instead of "ACTIVE"`
      return {
        ok: false,
        needsConsole: true,
        reason: `Chat app configuration could not be verified after update: ${detail}.`
      }
    }

    return {
      ok: true,
      markupSyntax: verify.markupSyntax ?? 'MARKUP_SYNTAX_MARKDOWN'
    }
  }

  async ensureRuntimeServiceAccount(
    projectId: string,
    account: string,
    saName = DEFAULT_SA_NAME,
    signal?: AbortSignal
  ): Promise<string> {
    const email = `${saName}@${projectId}.iam.gserviceaccount.com`
    const desc = await this.runGcloud(
      [
        'iam',
        'service-accounts',
        'describe',
        email,
        `--project=${projectId}`,
        `--account=${account}`
      ],
      15_000,
      signal
    )
    if (!desc.ok) {
      const mk = await this.runGcloud(
        [
          'iam',
          'service-accounts',
          'create',
          saName,
          '--display-name=Orca Google Chat Bot',
          `--project=${projectId}`,
          `--account=${account}`
        ],
        20_000,
        signal
      )
      if (!mk.ok && !mk.stderr.includes('ALREADY_EXISTS')) {
        throw new GcloudError(
          'failed',
          `Failed to create runtime service account: ${redactErrorBody(mk.stderr || mk.error || '')}`
        )
      }
    }
    return email
  }

  async bindSubscriptionConsumer(
    projectId: string,
    subscriptionId: string,
    saEmail: string,
    account: string,
    signal?: AbortSignal
  ): Promise<void> {
    const member = `serviceAccount:${saEmail}`
    await this.retryIamOperation(
      async () => {
        const out = await this.runGcloud(
          [
            'pubsub',
            'subscriptions',
            'add-iam-policy-binding',
            subscriptionId,
            `--member=${member}`,
            '--role=roles/pubsub.subscriber',
            `--project=${projectId}`,
            `--account=${account}`
          ],
          20_000,
          signal
        )
        if (out.ok) return { ok: true, value: undefined }
        const errText = `${out.stderr} ${out.error ?? ''}`.trim()
        if (isDomainRestrictedSharingError(errText)) {
          return {
            ok: false,
            errText,
            fatal: new GcloudError(
              'policy_blocked',
              `Organization policy (constraints/iam.allowedPolicyMemberDomains — Domain Restricted Sharing) blocked granting roles/pubsub.subscriber to ${member}. Ask your Google Cloud admin to allow this project's service account.`
            )
          }
        }
        return { ok: false, errText }
      },
      (lastErr) =>
        new GcloudError(
          'failed',
          `Failed to bind subscriber IAM: ${redactErrorBody(lastErr)}`
        ),
      signal
    )
  }

  /** Pipes SA private key directly into worker memory (`-`), never writing it to disk or logs. */
  async createServiceAccountKeyInMemory(
    projectId: string,
    saEmail: string,
    account: string,
    signal?: AbortSignal
  ): Promise<{ rawJson: string; keyId: string }> {
    return this.retryIamOperation(
      async () => {
        const out = await this.runGcloud(
          [
            'iam',
            'service-accounts',
            'keys',
            'create',
            '-',
            `--iam-account=${saEmail}`,
            `--project=${projectId}`,
            `--account=${account}`
          ],
          25_000,
          signal
        )
        if (out.ok) {
          const validated = validateServiceAccountKeyJson(out.stdout)
          return { ok: true, value: { rawJson: out.stdout, keyId: validated.private_key_id } }
        }
        const errText = `${out.stderr} ${out.error ?? ''}`.trim()
        if (isKeyCreationPolicyError(errText)) {
          return {
            ok: false,
            errText,
            fatal: new GcloudError(
              'policy_blocked',
              'Organization policy blocks service account key creation.'
            )
          }
        }
        if (isKeyLimitExceededError(errText)) {
          return {
            ok: false,
            errText,
            fatal: new GcloudError(
              'failed',
              `Service account ${saEmail} has reached Google Cloud's 10-key limit. Delete unused keys in IAM & Admin -> Service Accounts -> Keys (or run "gcloud iam service-accounts keys list --iam-account=${saEmail}") and retry.`
            )
          }
        }
        return { ok: false, errText }
      },
      (lastErr) =>
        new GcloudError(
          'failed',
          `Failed to create service account key: ${redactErrorBody(lastErr)}`
        ),
      signal
    )
  }

  async deleteServiceAccountKey(
    projectId: string,
    saEmail: string,
    keyId: string,
    account: string
  ): Promise<boolean> {
    try {
      const out = await this.runGcloud(
        [
          'iam',
          'service-accounts',
          'keys',
          'delete',
          keyId,
          `--iam-account=${saEmail}`,
          `--project=${projectId}`,
          `--account=${account}`
        ],
        15_000
      )
      return out.ok
    } catch {
      return false
    }
  }

  /** Replaces a revoked or broken SA key in the secure credential store, cleaning up the old plugin-owned key if requested. */
  async replaceServiceAccountKey(params: {
    connectionId: string
    projectId: string
    runtimeSaEmail: string
    account: string
    secrets: SecretStoreLike
    oldKeyId?: string
    oldKeyOwnedByPlugin?: boolean
    signal?: AbortSignal
  }): Promise<{ keyId: string; keyOwnedByPlugin: true; oldKeyDeleted: boolean }> {
    const secretKey = saSecretKey(params.connectionId)
    const probeKey = `${secretKey}.probe`
    let keyringWritable = false
    try {
      await params.secrets.set(probeKey, 'ok')
      keyringWritable = (await params.secrets.get(probeKey)) === 'ok'
      await params.secrets.delete(probeKey)
    } catch {
      keyringWritable = false
    }
    if (!keyringWritable) {
      throw new GcloudError(
        'failed',
        'Secure credential store is not writable on this device. Switch to keyless sign-in or unlock your credential store.'
      )
    }

    const created = await this.createServiceAccountKeyInMemory(
      params.projectId,
      params.runtimeSaEmail,
      params.account,
      params.signal
    )
    try {
      await params.secrets.set(secretKey, created.rawJson)
      const roundTrip = await params.secrets.get(secretKey)
      if (!roundTrip || roundTrip.length < 20) {
        throw new Error('Secret readback failed.')
      }
    } catch (storeErr) {
      await this.deleteServiceAccountKey(
        params.projectId,
        params.runtimeSaEmail,
        created.keyId,
        params.account
      )
      throw storeErr
    }

    let oldKeyDeleted = false
    if (
      params.oldKeyId &&
      params.oldKeyOwnedByPlugin &&
      params.oldKeyId !== created.keyId
    ) {
      oldKeyDeleted = await this.deleteServiceAccountKey(
        params.projectId,
        params.runtimeSaEmail,
        params.oldKeyId,
        params.account
      )
    }

    return {
      keyId: created.keyId,
      keyOwnedByPlugin: true,
      oldKeyDeleted
    }
  }

  async bindTokenCreator(
    projectId: string,
    saEmail: string,
    account: string,
    signal?: AbortSignal
  ): Promise<void> {
    const member = formatIamMember(account)
    await this.retryIamOperation(
      async () => {
        const out = await this.runGcloud(
          [
            'iam',
            'service-accounts',
            'add-iam-policy-binding',
            saEmail,
            `--member=${member}`,
            '--role=roles/iam.serviceAccountTokenCreator',
            '--condition=None',
            `--project=${projectId}`,
            `--account=${account}`
          ],
          20_000,
          signal
        )
        if (out.ok) return { ok: true, value: undefined }
        const errText = `${out.stderr} ${out.error ?? ''}`.trim()
        if (isDomainRestrictedSharingError(errText)) {
          return {
            ok: false,
            errText,
            fatal: new GcloudError(
              'policy_blocked',
              `Organization policy (constraints/iam.allowedPolicyMemberDomains — Domain Restricted Sharing) blocked granting roles/iam.serviceAccountTokenCreator to ${member}. Ask your Google Cloud admin to allow this identity on the project.`
            )
          }
        }
        return { ok: false, errText }
      },
      (lastErr) =>
        new GcloudError(
          'failed',
          `Failed to grant tokenCreator permission: ${redactErrorBody(lastErr)}`
        ),
      signal
    )
  }
}

export type ProvisioningResult = {
  connectionId: string
  appDisplayName: string
  projectId: string
  projectNumber: string
  topic: string
  subscription: string
  runtimeSaEmail: string
  authMode: AuthMode
  markupSyntax: MarkupSyntax
  keyId?: string
  keyOwnedByPlugin?: boolean
  needsConsole?: boolean
  consoleUrl?: string
  consoleItems?: ConsoleFallbackItem[]
}

export type SecretStoreLike = {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<unknown>
  delete(key: string): Promise<unknown>
}

export type ExistingConnectionParams = {
  projectId: string
  projectNumber: string
  displayName: string
  topic: string | null
  account: string
  authMode: AuthMode
  markupSyntax: MarkupSyntax
  secretsProtection: SecretsProtectionStatus
  secrets: SecretStoreLike
  retryTiming?: { impersonateAttempts?: number; impersonateBaseMs?: number }
  signal?: AbortSignal
}

export type ProvisionJobParams = {
  jobId: string
  projectId: string
  projectNumber: string
  displayName: string
  account: string
  authMode: AuthMode
  secretsProtection: SecretsProtectionStatus
  secrets: SecretStoreLike
  testUsers?: string[]
  onProgress: (job: ProvisionJobState) => void
  retryTiming?: {
    authzAttempts?: number
    authzBaseMs?: number
    impersonateAttempts?: number
    impersonateBaseMs?: number
  }
}

export class ProvisioningManager {
  private readonly gcloud: GcloudClient
  private abortController: AbortController | null = null
  private currentJob: ProvisionJobState | null = null

  constructor(gcloud: GcloudClient) {
    this.gcloud = gcloud
  }

  getCurrentJob(): ProvisionJobState | null {
    return this.currentJob
  }

  cancel(): void {
    this.abortController?.abort()
    if (this.currentJob && this.currentJob.status === 'running') {
      this.currentJob = { ...this.currentJob, status: 'cancelled' }
    }
  }

  async replaceServiceAccountKey(params: {
    connectionId: string
    projectId: string
    runtimeSaEmail: string
    account: string
    secrets: SecretStoreLike
    oldKeyId?: string
    oldKeyOwnedByPlugin?: boolean
    signal?: AbortSignal
  }): Promise<{ keyId: string; keyOwnedByPlugin: true; oldKeyDeleted: boolean }> {
    return this.gcloud.replaceServiceAccountKey(params)
  }

  private async ensureRuntimeAuth(params: {
    connectionId: string
    projectId: string
    runtimeSaEmail: string
    account: string
    authMode: AuthMode
    secretsProtection: SecretsProtectionStatus
    secrets: SecretStoreLike
    signal: AbortSignal
    impersonateAttempts?: number
    impersonateBaseMs?: number
  }): Promise<{ authMode: AuthMode; keyId?: string; keyOwnedByPlugin?: boolean }> {
    let finalAuthMode: AuthMode = params.authMode
    let keyId: string | undefined
    let keyOwnedByPlugin = false

    if (finalAuthMode === 'sa-key') {
      if (params.secretsProtection !== 'os-keyring') {
        finalAuthMode = 'keyless'
      } else {
        const secretKey = saSecretKey(params.connectionId)
        // Reuse an already-stored valid SA key only after verifying it mints a live token.
        let existingRaw: string | null = null
        try {
          existingRaw = await params.secrets.get(secretKey)
        } catch {
          existingRaw = null
        }
        if (existingRaw) {
          let shouldDeleteAndReissue = false
          try {
            const existingKey = validateServiceAccountKeyJson(existingRaw)
            if (existingKey.client_email === params.runtimeSaEmail) {
              const validator = new SaKeyTokenProvider({
                key: existingKey,
                fetchImpl: this.gcloud.fetchImpl,
                now: this.gcloud.now
              })
              await validator.getAccessToken(PUBSUB_SCOPE, params.signal)
              return {
                authMode: 'sa-key',
                keyId: existingKey.private_key_id,
                keyOwnedByPlugin: false
              }
            }
          } catch (err) {
            const isInvalidOrRevoked =
              err instanceof AuthError &&
              (err.code === 'invalid_key' ||
                err.status === 400 ||
                err.status === 401 ||
                /invalid_grant|invalid_key|invalid_jwt/i.test(err.message))
            if (isInvalidOrRevoked) {
              shouldDeleteAndReissue = true
            } else {
              throw err
            }
          }
          if (shouldDeleteAndReissue) {
            try {
              await params.secrets.delete(secretKey)
            } catch {
              // proceed to fresh key issuance
            }
          }
        }

        const probeKey = `${secretKey}.probe`
        let keyringWritable = false
        try {
          await params.secrets.set(probeKey, 'ok')
          keyringWritable = (await params.secrets.get(probeKey)) === 'ok'
          await params.secrets.delete(probeKey)
        } catch {
          keyringWritable = false
        }
        if (!keyringWritable) {
          finalAuthMode = 'keyless'
        } else {
          try {
            const created = await this.gcloud.createServiceAccountKeyInMemory(
              params.projectId,
              params.runtimeSaEmail,
              params.account,
              params.signal
            )
            if (params.signal.aborted) {
              await this.gcloud.deleteServiceAccountKey(
                params.projectId,
                params.runtimeSaEmail,
                created.keyId,
                params.account
              )
              throw new GcloudError('failed', 'Setup cancelled.')
            }
            try {
              await params.secrets.set(secretKey, created.rawJson)
              const roundTrip = await params.secrets.get(secretKey)
              if (!roundTrip || roundTrip.length < 20) {
                throw new Error('Secret readback failed.')
              }
              keyId = created.keyId
              keyOwnedByPlugin = true
            } catch (storeErr) {
              await this.gcloud.deleteServiceAccountKey(
                params.projectId,
                params.runtimeSaEmail,
                created.keyId,
                params.account
              )
              throw storeErr
            }
          } catch (err) {
            if (err instanceof GcloudError && err.code === 'policy_blocked') {
              finalAuthMode = 'keyless'
            } else {
              throw err
            }
          }
        }
      }
    }

    if (finalAuthMode === 'keyless') {
      await this.gcloud.bindTokenCreator(
        params.projectId,
        params.runtimeSaEmail,
        params.account,
        params.signal
      )
      const keyless = new KeylessImpersonationTokenProvider({
        serviceAccountEmail: params.runtimeSaEmail,
        projectId: params.projectId,
        getOperatorAccessToken: (sig) => this.gcloud.getOperatorAccessToken(params.account, sig),
        fetchImpl: this.gcloud.fetchImpl,
        now: this.gcloud.now
      })
      const attempts = params.impersonateAttempts ?? 12
      const baseMs = params.impersonateBaseMs ?? 10_000
      let lastErr: unknown = null
      for (let i = 0; i < attempts; i++) {
        try {
          await keyless.getAccessToken(PUBSUB_SCOPE, params.signal)
          await keyless.getAccessToken(GCHAT_SCOPE, params.signal)
          lastErr = null
          break
        } catch (err) {
          lastErr = err
          if (err instanceof AuthError && err.code === 'reauth_required') throw err
          if (err instanceof GcloudError && err.code === 'reauth_required') throw err
          if (i < attempts - 1) {
            await this.gcloud.sleep(baseMs, params.signal)
          }
        }
      }
      if (lastErr) throw lastErr
    }

    return {
      authMode: finalAuthMode,
      ...(keyId ? { keyId, keyOwnedByPlugin } : {})
    }
  }

  /** Reuses an existing Chat app without overwriting its configuration or stealing another consumer's subscription. */
  async prepareExistingConnection(params: ExistingConnectionParams): Promise<ProvisioningResult> {
    const ac = new AbortController()
    const signal = params.signal ?? ac.signal
    const connectionId = `conn-${params.projectId}`
    const topic =
      params.topic?.trim() || `projects/${params.projectId}/topics/${DEFAULT_TOPIC_ID}`

    // 1. Ensure required APIs (including iam and iamcredentials) are enabled on this project.
    await this.gcloud.enableMissingApis(params.projectId, params.account, signal)

    // 2. Ensure Orca's runtime service account exists.
    const runtimeSaEmail = await this.gcloud.ensureRuntimeServiceAccount(
      params.projectId,
      params.account,
      DEFAULT_SA_NAME,
      signal
    )

    // 3. Only reuse the exact plugin-owned subscription ID (`orca-gchat-sub`) after confirming
    // its topic and pull-only delivery config. Never attach to foreign subscriptions.
    let subscription: string
    const defaultInspected = await this.gcloud.inspectSubscription(
      params.projectId,
      DEFAULT_SUBSCRIPTION_ID,
      topic,
      params.account,
      signal
    )
    if (defaultInspected.exists && defaultInspected.compatible) {
      await this.gcloud.bindSubscriptionConsumer(
        params.projectId,
        DEFAULT_SUBSCRIPTION_ID,
        runtimeSaEmail,
        params.account,
        signal
      )
      subscription = `projects/${params.projectId}/subscriptions/${DEFAULT_SUBSCRIPTION_ID}`
    } else if (!defaultInspected.exists) {
      subscription = await this.gcloud.createCoexistSubscription({
        projectId: params.projectId,
        topic,
        subscriptionId: DEFAULT_SUBSCRIPTION_ID,
        subscriberSaEmail: runtimeSaEmail,
        account: params.account,
        signal
      })
    } else {
      const dedicatedId = makeDedicatedSubscriptionId(topic)
      subscription = await this.gcloud.createCoexistSubscription({
        projectId: params.projectId,
        topic,
        subscriptionId: dedicatedId,
        subscriberSaEmail: runtimeSaEmail,
        account: params.account,
        signal
      })
    }

    // 4. Ensure working runtime credentials (validating any stored SA key before reusing).
    const authRes = await this.ensureRuntimeAuth({
      connectionId,
      projectId: params.projectId,
      runtimeSaEmail,
      account: params.account,
      authMode: params.authMode,
      secretsProtection: params.secretsProtection,
      secrets: params.secrets,
      signal,
      impersonateAttempts: params.retryTiming?.impersonateAttempts,
      impersonateBaseMs: params.retryTiming?.impersonateBaseMs
    })

    const appDisplayName = params.displayName.startsWith('@')
      ? params.displayName
      : `@${params.displayName}`

    return {
      connectionId,
      appDisplayName,
      projectId: params.projectId,
      projectNumber: params.projectNumber,
      topic,
      subscription,
      runtimeSaEmail,
      authMode: authRes.authMode,
      markupSyntax: params.markupSyntax,
      ...(authRes.keyId ? { keyId: authRes.keyId, keyOwnedByPlugin: authRes.keyOwnedByPlugin } : {})
    }
  }

  async run(params: ProvisionJobParams): Promise<ProvisioningResult> {
    this.abortController?.abort()
    const ac = new AbortController()
    this.abortController = ac

    const stages: ProvisionStage[] = [
      { id: 'apis', label: 'Enable Google APIs', status: 'pending' },
      { id: 'pubsub', label: 'Create Pub/Sub stream', status: 'pending' },
      { id: 'chat-app', label: 'Configure Chat app', status: 'pending' },
      {
        id: 'auth',
        label: params.authMode === 'keyless' ? 'Bind keyless identity' : 'Save secure credential',
        status: 'pending'
      }
    ]
    const emit = (patch: Partial<ProvisionJobState>) => {
      const doneCount = stages.filter((s) => s.status === 'done').length
      const percent = patch.percent ?? Math.round((doneCount / stages.length) * 100)
      this.currentJob = {
        jobId: params.jobId,
        status: 'running',
        percent,
        stages: stages.map((s) => ({ ...s })),
        ...patch
      }
      params.onProgress(this.currentJob)
    }

    const setStage = (
      id: ProvisionStage['id'],
      status: ProvisionStage['status'],
      detail?: string
    ) => {
      const s = stages.find((item) => item.id === id)
      if (s) {
        s.status = status
        s.detail = detail
      }
    }

    const assertNotCancelled = () => {
      if (ac.signal.aborted) {
        throw new GcloudError('failed', 'Setup cancelled.')
      }
    }

    const connectionId = `conn-${params.projectId}`
    let topic = `projects/${params.projectId}/topics/${DEFAULT_TOPIC_ID}`
    let subscription = `projects/${params.projectId}/subscriptions/${DEFAULT_SUBSCRIPTION_ID}`
    let runtimeSaEmail = `${DEFAULT_SA_NAME}@${params.projectId}.iam.gserviceaccount.com`
    let finalAuthMode: AuthMode = params.authMode
    let markupSyntax: MarkupSyntax = 'MARKUP_SYNTAX_MARKDOWN'
    let keyId: string | undefined
    let keyOwnedByPlugin = false
    let needsConsole = false

    try {
      // Stage 1: Enable APIs.
      assertNotCancelled()
      setStage('apis', 'running')
      emit({ percent: 10 })
      await this.gcloud.enableMissingApis(params.projectId, params.account, ac.signal)
      assertNotCancelled()
      setStage('apis', 'done')
      emit({ percent: 25 })

      // Stage 2: Verify add-on publisher, create topic + pull sub, bind publisher.
      setStage('pubsub', 'running')
      emit({
        percent: 35,
        propagationHint: 'Waiting for Google permissions (~15s) · Setup continues in the background'
      })
      const publisherEmail = await this.gcloud.getAddonPublisherEmail(
        params.projectId,
        params.projectNumber,
        params.account,
        params.retryTiming?.authzAttempts ?? 6,
        params.retryTiming?.authzBaseMs ?? 3_000,
        ac.signal
      )
      const pubsubRes = await this.gcloud.ensureTopicAndSubscription({
        projectId: params.projectId,
        account: params.account,
        publisherEmail,
        signal: ac.signal
      })
      assertNotCancelled()
      topic = pubsubRes.topic
      subscription = pubsubRes.subscription
      setStage('pubsub', 'done')
      emit({ percent: 50, propagationHint: undefined })

      // Stage 3: GA chatAppConfig PATCH + readback (Console fallback on 403/drift).
      setStage('chat-app', 'running')
      emit({ percent: 60 })
      const opToken = await this.gcloud.getOperatorAccessToken(params.account, ac.signal)
      const patchRes = await this.gcloud.patchChatAppConfig({
        projectNumber: params.projectNumber,
        projectId: params.projectId,
        topic,
        displayName: params.displayName,
        account: params.account,
        token: opToken,
        testUsers: params.testUsers,
        signal: ac.signal
      })
      assertNotCancelled()
      if (patchRes.ok) {
        markupSyntax = patchRes.markupSyntax
        setStage('chat-app', 'done')
        emit({ percent: 75 })
      } else {
        needsConsole = true
        setStage('chat-app', 'done', 'Manual Console step required')
        const fb = buildConsoleFallback(params.projectId, topic, runtimeSaEmail, params.displayName)
        emit({
          status: 'needs-console',
          percent: 75,
          propagationHint: patchRes.reason,
          ...fb
        })
      }

      // Stage 4: Runtime SA, subscriber IAM, and dual auth (SA key default, keyless fallback).
      setStage('auth', 'running')
      emit({
        percent: 82,
        propagationHint:
          finalAuthMode === 'keyless'
            ? 'Waiting for Google permissions (~1 min) · Setup continues in the background'
            : undefined
      })
      runtimeSaEmail = await this.gcloud.ensureRuntimeServiceAccount(
        params.projectId,
        params.account,
        DEFAULT_SA_NAME,
        ac.signal
      )
      await this.gcloud.bindSubscriptionConsumer(
        params.projectId,
        DEFAULT_SUBSCRIPTION_ID,
        runtimeSaEmail,
        params.account,
        ac.signal
      )

      const authRes = await this.ensureRuntimeAuth({
        connectionId,
        projectId: params.projectId,
        runtimeSaEmail,
        account: params.account,
        authMode: finalAuthMode,
        secretsProtection: params.secretsProtection,
        secrets: params.secrets,
        signal: ac.signal,
        impersonateAttempts: params.retryTiming?.impersonateAttempts,
        impersonateBaseMs: params.retryTiming?.impersonateBaseMs
      })
      // Never save or return a connection if cancellation arrived during the final command.
      assertNotCancelled()

      finalAuthMode = authRes.authMode
      keyId = authRes.keyId
      keyOwnedByPlugin = Boolean(authRes.keyOwnedByPlugin)

      const finalFallback = needsConsole
        ? buildConsoleFallback(params.projectId, topic, runtimeSaEmail, params.displayName)
        : undefined

      setStage('auth', 'done')
      emit({
        status: needsConsole ? 'needs-console' : 'done',
        percent: 100,
        propagationHint: undefined,
        ...(finalFallback ?? {})
      })

      return {
        connectionId,
        appDisplayName: `@${params.displayName}`,
        projectId: params.projectId,
        projectNumber: params.projectNumber,
        topic,
        subscription,
        runtimeSaEmail,
        authMode: finalAuthMode,
        markupSyntax,
        ...(keyId ? { keyId, keyOwnedByPlugin } : {}),
        ...(needsConsole ? { needsConsole: true, ...finalFallback } : {})
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const running = stages.find((s) => s.status === 'running')
      if (running) {
        running.status = ac.signal.aborted ? 'pending' : 'failed'
        if (!ac.signal.aborted) running.detail = msg
      }
      emit({
        status: ac.signal.aborted ? 'cancelled' : 'failed',
        error: ac.signal.aborted ? undefined : msg,
        propagationHint: undefined
      })
      throw err
    } finally {
      if (this.abortController === ac) {
        this.abortController = null
      }
    }
  }
}
