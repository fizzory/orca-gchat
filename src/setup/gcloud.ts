// Non-interactive gcloud client, preflight checker (with GA chatAppConfig collision guard), and resumable 4-stage provisioning job.
import {
  AuthError,
  GCHAT_SCOPE,
  isReauthErrorText,
  KeylessImpersonationTokenProvider,
  PUBSUB_SCOPE,
  redactErrorBody,
  saSecretKey,
  validateServiceAccountKeyJson,
  type FetchLike
} from '../gchat/auth'
import type { MarkupSyntax } from '../gchat/markdown'
import type { ExecRunner } from '../orca/bridge'
import type {
  AuthMode,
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

const REQUIRED_APIS = [
  'chat.googleapis.com',
  'pubsub.googleapis.com',
  'gsuiteaddons.googleapis.com',
  'iam.googleapis.com',
  'iamcredentials.googleapis.com'
]

const REQUIRED_PREFLIGHT_PERMISSIONS = [
  'resourcemanager.projects.get',
  'serviceusage.services.get',
  'serviceusage.services.enable',
  'pubsub.topics.create',
  'pubsub.subscriptions.create',
  'gsuiteaddons.chatAppConfigs.get',
  'gsuiteaddons.chatAppConfigs.update',
  'iam.serviceAccounts.create'
]

export const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/

export type GcloudClientOptions = {
  getGcloudBin: () => Promise<string | null>
  exec: ExecRunner
  env?: () => Record<string, string | undefined>
  fetchImpl?: FetchLike
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  now?: () => number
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
  constructor(
    code: GcloudError['code'],
    message: string,
    status?: number
  ) {
    super(message)
    this.name = 'GcloudError'
    this.code = code
    this.status = status
  }
}

export class GcloudClient {
  private readonly getGcloudBin: () => Promise<string | null>
  private readonly exec: ExecRunner
  private readonly env: () => Record<string, string | undefined>
  readonly fetchImpl: FetchLike
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  readonly now: () => number

  constructor(options: GcloudClientOptions) {
    this.getGcloudBin = options.getGcloudBin
    this.exec = options.exec
    this.env = options.env ?? (() => process.env)
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.sleep = options.sleep ?? defaultSleep
    this.now = options.now ?? (() => Date.now())
  }

  private async runGcloud(
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
    allowInteractive = false
  ): Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }> {
    const bin = await this.getGcloudBin()
    if (!bin) {
      throw new GcloudError('cli_missing', 'Google Cloud CLI (gcloud) is not installed.')
    }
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
    return {
      ok: out.ok,
      stdout: out.stdout,
      stderr: out.stderr,
      error: out.error
    }
  }

  async getSignedInAccount(signal?: AbortSignal): Promise<string | null> {
    const out = await this.runGcloud(
      ['auth', 'list', '--format=json'],
      15_000,
      signal
    )
    if (!out.ok) return null
    try {
      const accounts = JSON.parse(out.stdout || '[]') as Array<{
        account?: unknown
        status?: unknown
      }>
      const active = accounts.find((a) => a.status === 'ACTIVE' && typeof a.account === 'string')
      if (active && typeof active.account === 'string') return active.account
      const first = accounts.find((a) => typeof a.account === 'string')
      return first && typeof first.account === 'string' ? first.account : null
    } catch {
      return null
    }
  }

  /** Launches browser sign-in without changing the user's active default account or project. */
  async startInteractiveSignIn(signal?: AbortSignal): Promise<string> {
    const out = await this.runGcloud(
      ['auth', 'login', '--no-activate', '--brief', '--force'],
      120_000,
      signal,
      true
    )
    if (!out.ok) {
      throw new GcloudError(
        'failed',
        `Google sign-in failed: ${redactErrorBody(out.stderr || out.error || out.stdout)}`
      )
    }
    const loggedInMatch = `${out.stderr}\n${out.stdout}`.match(
      /logged in as \[([^\s[\]]+@[^\s[\]]+)\]/i
    )
    const account = loggedInMatch?.[1] ?? (await this.getSignedInAccount(signal))
    if (!account) {
      throw new GcloudError('reauth_required', 'No active Google Cloud account found after sign-in.')
    }
    return account
  }

  async getOperatorAccessToken(account: string, signal?: AbortSignal): Promise<string> {
    const out = await this.runGcloud(
      ['auth', 'print-access-token', `--account=${account}`],
      15_000,
      signal
    )
    if (!out.ok) {
      const msg = `${out.stderr} ${out.error ?? ''} ${out.stdout}`
      if (isReauthErrorText(msg)) {
        throw new GcloudError(
          'reauth_required',
          'Google Cloud session expired. Sign in again to continue.'
        )
      }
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

  async listProjects(account: string, signal?: AbortSignal): Promise<GcpProjectOption[]> {
    const out = await this.runGcloud(
      [
        'projects',
        'list',
        '--account=' + account,
        '--limit=200',
        '--format=json'
      ],
      20_000,
      signal
    )
    if (!out.ok) {
      const msg = `${out.stderr} ${out.error ?? ''} ${out.stdout}`
      if (isReauthErrorText(msg)) {
        throw new GcloudError(
          'reauth_required',
          'Google Cloud session expired. Sign in again to list projects.'
        )
      }
      throw new GcloudError('failed', `Unable to list projects: ${redactErrorBody(msg)}`)
    }
    try {
      const parsed = JSON.parse(out.stdout || '[]') as Array<{
        projectId?: unknown
        projectNumber?: unknown
        name?: unknown
      }>
      return parsed
        .filter((p) => typeof p.projectId === 'string' && typeof p.projectNumber === 'string')
        .map((p) => ({
          id: p.projectId as string,
          number: p.projectNumber as string,
          displayName: typeof p.name === 'string' && p.name.trim() ? p.name : (p.projectId as string)
        }))
    } catch {
      return []
    }
  }

  async fetchJson(
    url: string,
    token: string,
    init: { method?: string; body?: Record<string, unknown>; quotaProject?: string; signal?: AbortSignal } = {}
  ): Promise<{ ok: boolean; status: number; json: Record<string, unknown>; text: string }> {
    const res = await this.fetchImpl(url, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.quotaProject ? { 'x-goog-user-project': init.quotaProject } : {}),
        ...(init.body ? { 'content-type': 'application/json' } : {})
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      signal: init.signal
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
  }

  async readChatAppConfig(
    projectNumber: string,
    projectId: string,
    token: string,
    signal?: AbortSignal
  ): Promise<{
    state: 'empty' | 'existing' | 'denied' | 'error'
    existingApp?: ExistingChatApp
    markupSyntax?: MarkupSyntax
    rawTopic?: string | null
    error?: string
  }> {
    const res = await this.fetchJson(
      `https://gsuiteaddons.googleapis.com/v1/projects/${projectNumber}/chatAppConfig?view=FULL`,
      token,
      { quotaProject: projectId, signal }
    )
    if (res.status === 403 || res.status === 400) {
      return {
        state: 'denied',
        error: redactErrorBody(res.text)
      }
    }
    if (!res.ok) {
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
    const topic = typeof pubsub.topic === 'string' && pubsub.topic.trim() ? pubsub.topic.trim() : null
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

  async isKeyCreationBlocked(projectId: string, account: string, signal?: AbortSignal): Promise<boolean | undefined> {
    const constraints = [
      'iam.disableServiceAccountKeyCreation',
      'iam.managed.disableServiceAccountKeyCreation'
    ]
    let sawReadable = false
    for (const constraint of constraints) {
      const out = await this.runGcloud(
        [
          'resource-manager',
          'org-policies',
          'describe',
          constraint,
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
    if (!projectId) {
      return {
        preflight: {
          state: 'idle',
          authMode: params.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless',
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
          authMode: params.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless',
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
          authMode: params.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless',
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
      return {
        preflight: {
          state: isReauth ? 'signed-out' : 'error',
          authMode: params.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless',
          summary: err instanceof Error ? err.message : String(err)
        },
        projectNumber: null,
        projectName: null,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }

    // 1. Project lookup.
    const projRes = await this.fetchJson(
      `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`,
      token,
      { signal: params.signal }
    )
    if (!projRes.ok) {
      return {
        preflight: {
          state: projRes.status === 401 ? 'signed-out' : projRes.status === 403 ? 'missing-iam' : 'error',
          authMode: params.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless',
          summary:
            projRes.status === 403
              ? 'No access to this Google Cloud project'
              : `Unable to read project (HTTP ${projRes.status})`,
          detail: redactErrorBody(projRes.text)
        },
        projectNumber: null,
        projectName: null,
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      }
    }
    const projectNumber =
      typeof projRes.json.projectNumber === 'string' ? projRes.json.projectNumber : ''
    const projectName =
      typeof projRes.json.name === 'string' ? projRes.json.name : projectId

    // 2. Operational permissions check.
    const permRes = await this.fetchJson(
      `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}:testIamPermissions`,
      token,
      {
        method: 'POST',
        body: { permissions: REQUIRED_PREFLIGHT_PERMISSIONS },
        signal: params.signal
      }
    )
    const granted = Array.isArray(permRes.json.permissions)
      ? (permRes.json.permissions as string[])
      : REQUIRED_PREFLIGHT_PERMISSIONS
    const missingPermissions = REQUIRED_PREFLIGHT_PERMISSIONS.filter((p) => !granted.includes(p))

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

    // 4. Org policy + keyring check.
    const keyPolicyBlocked = await this.isKeyCreationBlocked(projectId, params.account, params.signal)
    const mustUseKeyless =
      keyPolicyBlocked === true || params.secretsProtection !== 'os-keyring'
    const authMode: AuthMode = mustUseKeyless ? 'keyless' : 'sa-key'

    // 5. Singleton Chat App collision guard.
    const cfg = await this.readChatAppConfig(projectNumber, projectId, token, params.signal)
    if (cfg.state === 'existing' && cfg.existingApp) {
      return {
        preflight: {
          state: 'collision',
          authMode,
          keyPolicyBlocked: keyPolicyBlocked === true,
          ...(billingEnabled !== undefined ? { billingEnabled } : {}),
          existingApp: cfg.existingApp,
          summary: `@${cfg.existingApp.displayName} already uses this project`,
          detail:
            'Each Google Cloud project supports one Chat app. Reuse it safely or pick another project.'
        },
        projectNumber,
        projectName,
        markupSyntax: cfg.markupSyntax ?? 'MARKUP_SYNTAX_MARKDOWN'
      }
    }

    if (missingPermissions.length > 0 && cfg.state === 'denied') {
      return {
        preflight: {
          state: 'missing-iam',
          authMode,
          keyPolicyBlocked: keyPolicyBlocked === true,
          ...(billingEnabled !== undefined ? { billingEnabled } : {}),
          missingPermissions,
          summary: `Missing ${missingPermissions.length} required permission(s)`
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
        : 'Keychain auth'
    const billingSuffix = billingEnabled === false ? ' · Billing disabled (may still work)' : ''
    return {
      preflight: {
        state: 'ready',
        authMode,
        keyPolicyBlocked: keyPolicyBlocked === true,
        ...(billingEnabled !== undefined ? { billingEnabled } : {}),
        existingApp: null,
        summary: `Ready · ${authLabel} · No existing Chat app${billingSuffix}`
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
            if (email === expected) return email
            return email
          }
        } catch {
          // retry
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
      ['pubsub', 'topics', 'describe', topicId, `--project=${params.projectId}`, `--account=${params.account}`],
      15_000,
      params.signal
    )
    if (!descTopic.ok) {
      const mkTopic = await this.runGcloud(
        ['pubsub', 'topics', 'create', topicId, `--project=${params.projectId}`, `--account=${params.account}`],
        20_000,
        params.signal
      )
      if (!mkTopic.ok && !mkTopic.stderr.includes('ALREADY_EXISTS')) {
        throw new GcloudError('failed', `Failed to create Pub/Sub topic: ${redactErrorBody(mkTopic.stderr)}`)
      }
    }

    const bindPub = await this.runGcloud(
      [
        'pubsub',
        'topics',
        'add-iam-policy-binding',
        topicId,
        `--member=serviceAccount:${params.publisherEmail}`,
        '--role=roles/pubsub.publisher',
        `--project=${params.projectId}`,
        `--account=${params.account}`
      ],
      20_000,
      params.signal
    )
    if (!bindPub.ok) {
      throw new GcloudError(
        'failed',
        `Failed to grant publisher IAM on topic: ${redactErrorBody(bindPub.stderr)}`
      )
    }

    const descSub = await this.runGcloud(
      ['pubsub', 'subscriptions', 'describe', subscriptionId, `--project=${params.projectId}`, `--account=${params.account}`],
      15_000,
      params.signal
    )
    if (!descSub.ok) {
      const mkSub = await this.runGcloud(
        [
          'pubsub',
          'subscriptions',
          'create',
          subscriptionId,
          `--topic=${topicId}`,
          '--ack-deadline=60',
          `--project=${params.projectId}`,
          `--account=${params.account}`
        ],
        20_000,
        params.signal
      )
      if (!mkSub.ok && !mkSub.stderr.includes('ALREADY_EXISTS')) {
        throw new GcloudError(
          'failed',
          `Failed to create Pub/Sub subscription: ${redactErrorBody(mkSub.stderr)}`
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
    const trimmed = topicPath.trim()
    const topicId = trimmed.includes('/topics/')
      ? trimmed.split('/topics/').pop()!.trim()
      : trimmed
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
      if (isReauthErrorText(msg)) {
        throw new GcloudError(
          'reauth_required',
          'Google Cloud session expired. Sign in again to continue.'
        )
      }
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
    const mk = await this.runGcloud(
      [
        'pubsub',
        'subscriptions',
        'create',
        params.subscriptionId,
        `--topic=${params.topic}`,
        '--ack-deadline=60',
        `--project=${params.projectId}`,
        `--account=${params.account}`
      ],
      20_000,
      params.signal
    )
    if (!mk.ok && !mk.stderr.includes('ALREADY_EXISTS')) {
      throw new GcloudError(
        'failed',
        `Failed to create coexistence subscription: ${redactErrorBody(mk.stderr)}`
      )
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
    signal?: AbortSignal
  }): Promise<{ ok: true; markupSyntax: MarkupSyntax } | { ok: false; needsConsole: true; reason: string }> {
    // Re-read first to catch concurrent drift.
    const current = await this.readChatAppConfig(
      params.projectNumber,
      params.projectId,
      params.token,
      params.signal
    )
    if (current.state === 'existing') {
      return {
        ok: false,
        needsConsole: true,
        reason: 'Chat app configuration changed externally; review in Cloud Console.'
      }
    }
    if (current.state === 'denied') {
      return {
        ok: false,
        needsConsole: true,
        reason: current.error ?? 'Chat App Configuration API denied access.'
      }
    }

    const mask = 'displayName,description,state,interactiveFeatureConfig'
    const patchRes = await this.fetchJson(
      `https://gsuiteaddons.googleapis.com/v1/projects/${params.projectNumber}/chatAppConfig?updateMask=${encodeURIComponent(mask)}`,
      params.token,
      {
        method: 'PATCH',
        quotaProject: params.projectId,
        signal: params.signal,
        body: {
          name: `projects/${params.projectNumber}/chatAppConfig`,
          displayName: params.displayName.slice(0, 25),
          description: 'Answers Orca bot requests in Google Chat',
          state: 'ACTIVE',
          interactiveFeatureConfig: {
            supportsMultiuserSpaces: true,
            allowlistedTestingPrincipals: [params.account],
            connectionConfig: {
              cloudPubSubEndpointConfig: {
                topic: params.topic
              }
            }
          }
        }
      }
    )

    if (!patchRes.ok) {
      return {
        ok: false,
        needsConsole: true,
        reason: `PATCH chatAppConfig returned HTTP ${patchRes.status}: ${redactErrorBody(patchRes.text)}`
      }
    }

    const verify = await this.readChatAppConfig(
      params.projectNumber,
      params.projectId,
      params.token,
      params.signal
    )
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
      ['iam', 'service-accounts', 'describe', email, `--project=${projectId}`, `--account=${account}`],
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
          `Failed to create runtime service account: ${redactErrorBody(mk.stderr)}`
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
    for (let i = 0; i < 4; i++) {
      const out = await this.runGcloud(
        [
          'pubsub',
          'subscriptions',
          'add-iam-policy-binding',
          subscriptionId,
          `--member=serviceAccount:${saEmail}`,
          '--role=roles/pubsub.subscriber',
          `--project=${projectId}`,
          `--account=${account}`
        ],
        20_000,
        signal
      )
      if (out.ok) return
      if (i < 3) await this.sleep(2_000, signal)
      else {
        throw new GcloudError(
          'failed',
          `Failed to bind subscriber IAM: ${redactErrorBody(out.stderr)}`
        )
      }
    }
  }

  /** Pipes SA private key directly into worker memory (`-`), never writing it to disk or logs. */
  async createServiceAccountKeyInMemory(
    projectId: string,
    saEmail: string,
    account: string,
    signal?: AbortSignal
  ): Promise<{ rawJson: string; keyId: string }> {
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
    if (!out.ok) {
      const msg = `${out.stderr} ${out.error ?? ''}`.toLowerCase()
      if (msg.includes('disableserviceaccountkeycreation') || msg.includes('constraint')) {
        throw new GcloudError('policy_blocked', 'Organization policy blocks service account key creation.')
      }
      throw new GcloudError(
        'failed',
        `Failed to create service account key: ${redactErrorBody(out.stderr || out.error || '')}`
      )
    }
    const validated = validateServiceAccountKeyJson(out.stdout)
    return { rawJson: out.stdout, keyId: validated.private_key_id }
  }

  async deleteServiceAccountKey(
    projectId: string,
    saEmail: string,
    keyId: string,
    account: string
  ): Promise<boolean> {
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
  }

  async bindTokenCreator(
    projectId: string,
    saEmail: string,
    account: string,
    signal?: AbortSignal
  ): Promise<void> {
    const out = await this.runGcloud(
      [
        'iam',
        'service-accounts',
        'add-iam-policy-binding',
        saEmail,
        `--member=user:${account}`,
        '--role=roles/iam.serviceAccountTokenCreator',
        `--project=${projectId}`,
        `--account=${account}`
      ],
      20_000,
      signal
    )
    if (!out.ok) {
      throw new GcloudError(
        'failed',
        `Failed to grant tokenCreator role: ${redactErrorBody(out.stderr)}`
      )
    }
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
  onProgress: (job: ProvisionJobState) => void
  retryTiming?: { authzAttempts?: number; authzBaseMs?: number; impersonateAttempts?: number; impersonateBaseMs?: number }
}

function buildConsoleFallback(projectId: string, topic: string, saEmail: string) {
  return {
    consoleUrl: `https://console.developers.google.com/apis/api/chat.googleapis.com/hangouts-chat?project=${encodeURIComponent(projectId)}`,
    consoleItems: [
      { label: 'App name', value: 'Orca Helper', hint: '3–25 characters' },
      { label: 'Pub/Sub topic', value: topic, hint: 'Exact topic path, no trailing space' },
      { label: 'Runtime service account', value: saEmail, hint: 'Subscriber role already bound' }
    ]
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
        // Reuse an already-stored valid SA key for this exact service account without minting a duplicate.
        try {
          const existingRaw = await params.secrets.get(secretKey)
          if (existingRaw) {
            const existingKey = validateServiceAccountKeyJson(existingRaw)
            if (existingKey.client_email === params.runtimeSaEmail) {
              return {
                authMode: 'sa-key',
                keyId: existingKey.private_key_id,
                keyOwnedByPlugin: true
              }
            }
          }
        } catch {
          // Stored value absent or invalid; proceed to keyring probe and fresh key issuance.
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

  /** Reuses an existing Chat app without recreating or overwriting its configuration. */
  async prepareExistingConnection(params: ExistingConnectionParams): Promise<ProvisioningResult> {
    const ac = new AbortController()
    const signal = params.signal ?? ac.signal
    const connectionId = `conn-${params.projectId}`
    const topic =
      params.topic?.trim() || `projects/${params.projectId}/topics/${DEFAULT_TOPIC_ID}`

    // 1. Discover existing subscription on this topic (preferring an orca-gchat subscription).
    const existingSubs = await this.gcloud.listTopicSubscriptions(
      params.projectId,
      topic,
      params.account,
      signal
    )
    const runtimeSaEmail = await this.gcloud.ensureRuntimeServiceAccount(
      params.projectId,
      params.account,
      DEFAULT_SA_NAME,
      signal
    )

    let subscription =
      existingSubs.find((s) => s.toLowerCase().includes('orca-gchat')) ??
      existingSubs[0] ??
      ''

    if (subscription) {
      const subId = subscription.includes('/subscriptions/')
        ? subscription.split('/subscriptions/').pop()!.trim()
        : subscription
      await this.gcloud.bindSubscriptionConsumer(
        params.projectId,
        subId,
        runtimeSaEmail,
        params.account,
        signal
      )
    } else {
      subscription = await this.gcloud.createCoexistSubscription({
        projectId: params.projectId,
        topic,
        subscriptionId: DEFAULT_SUBSCRIPTION_ID,
        subscriberSaEmail: runtimeSaEmail,
        account: params.account,
        signal
      })
    }

    // 2. Ensure working runtime credentials (reusing valid keyring SA key if present).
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
        label: params.authMode === 'keyless' ? 'Bind keyless identity' : 'Save Keychain credential',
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
      setStage('apis', 'running')
      emit({ percent: 10 })
      await this.gcloud.enableMissingApis(params.projectId, params.account, ac.signal)
      setStage('apis', 'done')
      emit({ percent: 25 })

      // Stage 2: Verify add-on publisher, create topic + pull sub, bind publisher.
      setStage('pubsub', 'running')
      emit({ percent: 35, propagationHint: 'Waiting for Google permissions (~15s) · Setup continues in the background' })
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
        signal: ac.signal
      })
      if (patchRes.ok) {
        markupSyntax = patchRes.markupSyntax
        setStage('chat-app', 'done')
        emit({ percent: 75 })
      } else {
        needsConsole = true
        setStage('chat-app', 'done', 'Manual Console step required')
        const fb = buildConsoleFallback(params.projectId, topic, runtimeSaEmail)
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
      finalAuthMode = authRes.authMode
      keyId = authRes.keyId
      keyOwnedByPlugin = Boolean(authRes.keyOwnedByPlugin)

      setStage('auth', 'done')
      emit({
        status: needsConsole ? 'needs-console' : 'done',
        percent: 100,
        propagationHint: undefined,
        ...(needsConsole ? buildConsoleFallback(params.projectId, topic, runtimeSaEmail) : {})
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
        ...(needsConsole ? { needsConsole: true } : {})
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const running = stages.find((s) => s.status === 'running')
      if (running) {
        running.status = 'failed'
        running.detail = msg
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
