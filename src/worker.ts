// Worker entry for gchat-bot-connector.
// Wires Phase 1–4 real backend modules while preserving 100% deterministic offline scenario/probe isolation.
import type { OrcaWorkerApi } from 'orca/worker'
import { runPassiveDoctor } from './core/doctor'
import { ConnectorEngine } from './core/engine'
import { OutboxPoller } from './core/outbox'
import {
  ConnectorStore,
  type PersistedConnectorState,
  type StoredConnection,
  type StoredRoute
} from './core/store'
import {
  AuthError,
  KeylessImpersonationTokenProvider,
  PUBSUB_SCOPE,
  SaKeyTokenProvider,
  saSecretKey,
  validateServiceAccountKeyJson,
  type FetchLike,
  type TokenProvider
} from './gchat/auth'
import type { MarkupSyntax } from './gchat/markdown'
import { PubSubClient, type PubSubLoopTelemetry } from './gchat/pubsub'
import { GoogleChatRestTransport } from './gchat/transport'
import { resolveLocalBotAvatars } from './orca/avatars'
import {
  createDefaultExecRunner,
  OrcaBridge,
  resolveGcloudBinary,
  resolveOrcaBinary,
  type ExecFileOptions,
  type ExecFileOutcome,
  type ExecRunner
} from './orca/bridge'
import type {
  AuthMode,
  BotOption,
  ConnectorUiSnapshot,
  ConsoleFallbackItem,
  GcpProjectOption,
  HealthCheckSummary,
  ListenerStatus,
  LoginJobState,
  PairingState,
  PreflightStatus,
  ProbeStatusSnapshot,
  RouteRecord,
  RuntimeProbeResult,
  SecretsProtectionStatus,
  UiScenarioName
} from './protocol'
import {
  createDefaultSetupSnapshot,
  getScenarioSnapshot,
  isUiScenarioName
} from './scenarios'
import {
  exportSetupProfile,
  loadLocalConfigFile,
  parseHimmesChatToml,
  parseSetupProfile
} from './setup/bundle'
import {
  DEFAULT_SA_NAME,
  GcloudClient,
  GcloudError,
  PROJECT_ID_RE,
  ProvisioningManager
} from './setup/gcloud'
import { PairingManager } from './setup/pairing'

const LAST_PROBE_KEY = 'phase0.lastProbe'
const LISTENER_STATE_KEY = 'listener.desiredState'
const UI_STATE_KEY = 'ui.state'
const UI_SCENARIO_KEY = 'ui.scenario'

const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

type RuntimeDeps = {
  loadCrypto?: () => Promise<boolean>
  loadChildProcess?: () => Promise<{
    exists: (filePath: string) => boolean
    execFile: (
      bin: string,
      args: readonly string[],
      timeoutMs: number,
      options?: ExecFileOptions
    ) => Promise<ExecFileOutcome>
  } | null>
  env?: () => Record<string, string | undefined>
  platform?: () => string
  nodeVersion?: () => string
  hasFetch?: () => boolean
  fetchImpl?: FetchLike
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  iamRetryDelaysMs?: readonly number[]
  now?: () => number
}

let cachedNotice: string | null = null
let activeDeps: RuntimeDeps = {}
let activePreviewScenario: UiScenarioName | null = null
let previewState: ConnectorUiSnapshot | null = null
let pairingCodeCounter = 0

// Live runtime singletons (scoped to the active worker lifetime).
type LiveRuntime = {
  orca: OrcaWorkerApi
  exec: ExecRunner
  store: ConnectorStore
  bridge: OrcaBridge
  getOrcaBin: () => Promise<string | null>
  envFn: () => Record<string, string | undefined>
  platform: string
  gcloud: GcloudClient
  provisioner: ProvisioningManager
  pairing: PairingManager
  engine: ConnectorEngine
  outbox: OutboxPoller
  bots: BotOption[]
  botAgents: Map<string, string>
  account: string | null
  accounts: string[]
  projects: GcpProjectOption[]
  projectsTruncated: boolean
  projectsError: string | null
  selectedBotId: string | null
  selectedProjectId: string | null
  selectedProjectNumber: string | null
  selectedProjectName: string | null
  selectedMarkupSyntax: MarkupSyntax
  preflightSeq: number
  preflight: PreflightStatus
  loginJob: LoginJobState | null
  loginPromise: Promise<ConnectorUiSnapshot> | null
  loginAbortController: AbortController | null
  activeProvisionJobId: string | null
  existingProvisionAbortController: AbortController | null
  lastProvisionTestUsers?: string[]
  failedPairing: PairingState | null
  saKeyPresent: boolean
  outageNotified: boolean
  startupSettled: boolean
  lastHealth: HealthCheckSummary | null
  inlineFeedback: ConnectorUiSnapshot['inlineFeedback']
  secretsProtection: SecretsProtectionStatus
  tokenProviders: Map<string, TokenProvider>
}

let live: LiveRuntime | null = null
let livePromise: Promise<LiveRuntime> | null = null
let testDepsConfigured = false

const defaultTestChildProcessLoader: NonNullable<RuntimeDeps['loadChildProcess']> = async () => ({
  exists: () => false,
  execFile: async (bin: string, args: readonly string[]): Promise<ExecFileOutcome> => {
    throw new Error(`Unexpected real process spawn in test: ${bin} ${args.join(' ')}`)
  }
})

export function setRuntimeDepsForTest(deps: RuntimeDeps): void {
  testDepsConfigured = true
  const hasExplicit = Object.prototype.hasOwnProperty.call(deps, 'loadChildProcess')
  activeDeps = hasExplicit
    ? { ...deps }
    : { ...deps, loadChildProcess: defaultTestChildProcessLoader }
}

export function resetRuntimeDepsForTest(): void {
  testDepsConfigured = false
  activeDeps = {}
}

function nowMs(): number {
  return (activeDeps.now ?? (() => Date.now()))()
}

function nextPreviewPairingCode(): string {
  let suffix = ''
  let seed = (nowMs() + pairingCodeCounter++ * 7919) >>> 0
  for (let i = 0; i < 4; i++) {
    suffix += PAIRING_ALPHABET[seed % PAIRING_ALPHABET.length]
    seed = Math.floor(seed / PAIRING_ALPHABET.length) + 17
  }
  return `ORCA-${suffix}`
}

async function defaultLoadCrypto(): Promise<boolean> {
  try {
    const mod = await import('node:crypto')
    return typeof mod.createSign === 'function' && typeof mod.randomBytes === 'function'
  } catch {
    return false
  }
}

async function readSettingString(orca: OrcaWorkerApi, key: string): Promise<string> {
  try {
    const value = await orca.settings.get(key)
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

async function readSettingNumber(
  orca: OrcaWorkerApi,
  key: string,
  fallback: number
): Promise<number> {
  try {
    const value = await orca.settings.get(key)
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback
  } catch {
    return fallback
  }
}

async function detectSecretsProtection(orca: OrcaWorkerApi): Promise<{
  status: SecretsProtectionStatus
  detail?: string
}> {
  if (!orca.host.has('secrets.protection')) {
    return { status: 'unsupported' }
  }
  try {
    const res = await orca.host.call('secrets.protection')
    return { status: res.status }
  } catch (err) {
    return {
      status: 'error',
      detail: err instanceof Error ? err.message : String(err)
    }
  }
}

async function readLastProbe(orca: OrcaWorkerApi): Promise<RuntimeProbeResult | null> {
  const raw = await orca.storage.get(LAST_PROBE_KEY)
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as unknown as RuntimeProbeResult)
    : null
}

async function readSnapshot(orca: OrcaWorkerApi): Promise<ProbeStatusSnapshot> {
  const storedState = await orca.storage.get(LISTENER_STATE_KEY)
  const listenerState: ProbeStatusSnapshot['listenerState'] =
    storedState === 'running' || storedState === 'paused' ? storedState : 'setup'
  return {
    listenerState,
    lastProbe: await readLastProbe(orca),
    lastNotice: cachedNotice
  }
}

function statusBarMetaForListener(status: ListenerStatus): {
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
} {
  switch (status) {
    case 'connected':
      return { text: 'GChat: Live', tone: 'success' }
    case 'paused':
      return { text: 'GChat: Paused', tone: 'warning' }
    case 'pairing':
      return { text: 'GChat: Pairing', tone: 'accent' }
    case 'reconnecting':
      return { text: 'GChat: Reconnecting', tone: 'warning' }
    case 'error':
      return { text: 'GChat: Attention', tone: 'danger' }
    default:
      return { text: 'GChat: Setup', tone: 'neutral' }
  }
}

async function updateStatusBarForUi(orca: OrcaWorkerApi, status: ListenerStatus): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  const meta = statusBarMetaForListener(status)
  try {
    await orca.host.call('statusBar.update', {
      id: 'gchat-status',
      text: meta.text,
      tone: meta.tone
    })
  } catch {
    // Non-desktop runtimes do not expose a status bar.
  }
}

async function isScenarioMode(orca: OrcaWorkerApi): Promise<UiScenarioName | null> {
  if (activePreviewScenario) return activePreviewScenario
  const storedScenario = await orca.storage.get(UI_SCENARIO_KEY)
  return isUiScenarioName(storedScenario) ? storedScenario : null
}

async function buildTokenProvider(
  rt: LiveRuntime,
  conn: StoredConnection
): Promise<TokenProvider> {
  const existing = rt.tokenProviders.get(conn.id)
  if (existing && existing.getMode() === conn.authMode) return existing

  let provider: TokenProvider
  if (conn.authMode === 'sa-key') {
    const rawKey = await rt.orca.secrets.get(saSecretKey(conn.id))
    if (!rawKey) {
      throw new Error('Service account key is missing from the secure credential store.')
    }
    const key = validateServiceAccountKeyJson(rawKey)
    provider = new SaKeyTokenProvider({ key, fetchImpl: rt.gcloud.fetchImpl, now: nowMs })
  } else {
    const account = conn.operatorAccount ?? rt.account
    if (!account) {
      throw new Error('Sign in to Google Cloud to refresh keyless credentials.')
    }
    provider = new KeylessImpersonationTokenProvider({
      serviceAccountEmail: conn.runtimeSaEmail,
      projectId: conn.projectId,
      getOperatorAccessToken: (sig) => rt.gcloud.getOperatorAccessToken(account, sig),
      fetchImpl: rt.gcloud.fetchImpl,
      now: nowMs
    })
  }
  rt.tokenProviders.set(conn.id, provider)
  return provider
}

async function getExecRunnerForRuntime(): Promise<ExecRunner | null> {
  if (activeDeps.loadChildProcess) {
    const custom = await activeDeps.loadChildProcess()
    if (!custom) return null
    return {
      exists: custom.exists,
      execFile: (bin, args, opts) => custom.execFile(bin, args, opts.timeoutMs, opts)
    }
  }
  if (testDepsConfigured) {
    throw new Error('Unexpected real process spawn in test: loadChildProcess was not provided.')
  }
  return createDefaultExecRunner()
}

export function resolvePairingIsOwner(
  existingRoutes: readonly RouteRecord[],
  operatorAccount: string | null | undefined,
  senderId: string,
  senderEmail?: string
): boolean {
  const op = operatorAccount?.trim().toLowerCase() ?? ''
  const mail = senderEmail?.trim().toLowerCase() ?? ''
  if (existingRoutes.length === 0) {
    if (op && mail) return op === mail
    return true
  }
  if (existingRoutes.some((r) => r.allowedUsers.some((u) => u.isOwner && u.id === senderId))) {
    return true
  }
  if (op && mail && op === mail) return true
  return false
}

export function promoteOwnerUsersInRoutes(
  routes: StoredRoute[],
  operatorAccount: string | null | undefined
): boolean {
  const opEmail = operatorAccount?.trim().toLowerCase() ?? ''
  const ownerIds = new Set<string>()
  for (const r of routes) {
    for (const u of r.allowedUsers) {
      if (u.isOwner || (opEmail.length > 0 && u.email?.trim().toLowerCase() === opEmail)) {
        ownerIds.add(u.id)
      }
    }
  }
  let changed = false
  for (const r of routes) {
    for (const u of r.allowedUsers) {
      if (!u.isOwner && ownerIds.has(u.id)) {
        u.isOwner = true
        changed = true
      }
    }
  }
  return changed
}

export function invalidateRoutesInState(
  state: PersistedConnectorState,
  routeIds: ReadonlySet<string>,
  spaceNames: ReadonlySet<string>,
  now: number
): void {
  for (const card of Object.values(state.pendingCards)) {
    if (
      (card.status === 'open' || card.status === 'submitting') &&
      (routeIds.has(card.routeId) || spaceNames.has(card.spaceName))
    ) {
      card.status = 'closed'
      delete card.claimedByActorId
      delete card.claimedAt
      card.updatedAt = now
    }
  }
  for (const [key, binding] of Object.entries(state.threads)) {
    if (routeIds.has(binding.routeId) || spaceNames.has(binding.spaceName)) {
      delete state.threads[key]
    }
  }
}

function isHimmesUnresolved(importState: PersistedConnectorState['importState']): boolean {
  return importState?.source === 'himmes'
}

function isReauthError(err: unknown): boolean {
  if (err instanceof GcloudError && err.code === 'reauth_required') return true
  if (err instanceof AuthError && err.code === 'reauth_required') return true
  return false
}

function markPreflightSignedOut(rt: LiveRuntime, detail?: string): void {
  rt.preflight = {
    ...rt.preflight,
    state: 'signed-out',
    summary: 'Google Cloud session expired. Sign in again to continue.',
    ...(detail ? { detail } : {})
  }
}

function extractSubscriptionId(subscriptionPath: string): string {
  const trimmed = subscriptionPath.trim()
  return trimmed.includes('/subscriptions/')
    ? trimmed.split('/subscriptions/').pop()!.trim()
    : trimmed
}

function extractSaName(saEmail: string): string {
  const local = saEmail.split('@')[0]?.trim()
  return local || DEFAULT_SA_NAME
}

async function refreshSaKeyPresent(
  rt: LiveRuntime,
  conn: StoredConnection | null
): Promise<boolean> {
  if (!conn || conn.authMode !== 'sa-key') {
    rt.saKeyPresent = false
    return false
  }
  try {
    const raw = await rt.orca.secrets.get(saSecretKey(conn.id))
    if (!raw) {
      rt.saKeyPresent = false
      return false
    }
    validateServiceAccountKeyJson(raw)
    rt.saKeyPresent = true
    return true
  } catch {
    rt.saKeyPresent = false
    return false
  }
}

async function maybeNotifyOutage(
  rt: LiveRuntime,
  conn: StoredConnection | null,
  status: ListenerStatus,
  loopTelemetry: PubSubLoopTelemetry | null
): Promise<void> {
  if (!conn || conn.desiredState !== 'running' || status === 'connected') {
    rt.outageNotified = false
    return
  }
  const hasLiveFailure =
    status === 'error' &&
    (rt.startupSettled || (loopTelemetry !== null && loopTelemetry.consecutiveErrors >= 3))
  if (!hasLiveFailure || rt.outageNotified) return
  rt.outageNotified = true
  if (!rt.orca.host.has('notifications.show')) return
  const body = loopTelemetry?.lastError
    ? `Google Chat listener stopped receiving messages: ${loopTelemetry.lastError}`
    : 'Google Chat listener loop is not running. Open the Google Chat panel to check credentials and health.'
  try {
    await rt.orca.host.call('notifications.show', {
      title: 'Google Chat connector needs attention',
      body
    })
  } catch {
    // Non-desktop runtimes may not deliver notifications.
  }
}

async function runPreflightForSelectedProject(rt: LiveRuntime): Promise<void> {
  const projectId = rt.selectedProjectId?.trim() ?? ''
  const defaultAuthMode: AuthMode = rt.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless'
  if (!projectId) {
    rt.preflight = {
      state: 'idle',
      projectId: '',
      account: rt.account,
      authMode: defaultAuthMode,
      summary: 'Select a bot and Google Cloud project to check readiness.'
    }
    rt.selectedProjectNumber = null
    rt.selectedProjectName = null
    return
  }
  const seq = ++rt.preflightSeq
  rt.secretsProtection = (await detectSecretsProtection(rt.orca)).status
  const res = await rt.gcloud.runProjectPreflight({
    projectId,
    account: rt.account,
    secretsProtection: rt.secretsProtection
  })
  if (seq === rt.preflightSeq && rt.selectedProjectId === projectId) {
    rt.preflight = { ...res.preflight, projectId, account: rt.account }
    rt.selectedProjectNumber = res.projectNumber
    rt.selectedProjectName = res.projectName
    rt.selectedMarkupSyntax = res.markupSyntax
  }
}

async function ensureKeylessReady(
  rt: LiveRuntime,
  conn: StoredConnection,
  opts: { subscription?: string } = {}
): Promise<{ operatorAccount: string; runtimeSaEmail: string }> {
  const account = rt.account ?? conn.operatorAccount
  if (!account) {
    throw new GcloudError(
      'reauth_required',
      'Sign in to Google Cloud before using keyless authentication.'
    )
  }

  const saName = conn.runtimeSaEmail ? extractSaName(conn.runtimeSaEmail) : DEFAULT_SA_NAME
  const runtimeSaEmail = await rt.gcloud.ensureRuntimeServiceAccount(
    conn.projectId,
    account,
    saName
  )

  await rt.gcloud.bindTokenCreator(conn.projectId, runtimeSaEmail, account)

  const subPath = opts.subscription ?? conn.subscription
  if (subPath) {
    const subId = extractSubscriptionId(subPath)
    if (subId) {
      await rt.gcloud.bindSubscriptionConsumer(conn.projectId, subId, runtimeSaEmail, account)
    }
  }

  rt.tokenProviders.delete(conn.id)
  rt.engine.invalidateTransport(conn.id)
  const testProvider = new KeylessImpersonationTokenProvider({
    serviceAccountEmail: runtimeSaEmail,
    projectId: conn.projectId,
    getOperatorAccessToken: (sig) => rt.gcloud.getOperatorAccessToken(account, sig),
    fetchImpl: rt.gcloud.fetchImpl,
    now: nowMs
  })
  await testProvider.getAccessToken(PUBSUB_SCOPE)

  return { operatorAccount: account, runtimeSaEmail }
}

async function applyOperatorAccount(rt: LiveRuntime, account: string): Promise<void> {
  const trimmed = account.trim()
  if (!trimmed) return
  rt.account = trimmed
  if (!rt.accounts.includes(trimmed)) {
    rt.accounts = [...rt.accounts, trimmed]
  }
  const { state: updated } = await rt.store.update((s) => {
    s.preferredOperatorAccount = trimmed
    if (s.connection) {
      s.connection.operatorAccount = trimmed
    }
  })
  const conn = updated.connection
  if (conn && conn.authMode === 'keyless' && conn.runtimeSaEmail) {
    await rt.gcloud.bindTokenCreator(conn.projectId, conn.runtimeSaEmail, trimmed)
  }
  rt.tokenProviders.clear()
  rt.engine.invalidateTransport()
  rt.lastHealth = null

  const shouldRunLoop =
    Boolean(conn) &&
    !conn!.consolePending &&
    !isHimmesUnresolved(updated.importState) &&
    (conn!.desiredState === 'running' || rt.engine.isRunning(conn!.subscription))
  if (conn && shouldRunLoop) {
    await rt.engine.stopAll()
    await rt.engine.startForConnection(conn)
    if (conn.desiredState === 'running') {
      rt.outbox.start()
    }
  }
}

async function runInteractiveSignIn(
  rt: LiveRuntime,
  opts: { refreshProjectsAndPreflight?: boolean } = {}
): Promise<{ ok: boolean; snapshot: ConnectorUiSnapshot }> {
  if (rt.loginPromise) {
    const snap = await rt.loginPromise
    return { ok: rt.loginJob === null && Boolean(rt.account), snapshot: snap }
  }

  const ac = new AbortController()
  const startedAt = nowMs()
  rt.loginAbortController = ac
  rt.loginJob = { status: 'running', startedAt }
  rt.inlineFeedback = null

  let succeeded = false
  const runPromise = (async (): Promise<ConnectorUiSnapshot> => {
    await commitLive(rt)
    try {
      const signInRes = await rt.gcloud.startInteractiveSignInDetailed(ac.signal)
      if (ac.signal.aborted) {
        rt.loginJob = {
          status: 'cancelled',
          startedAt,
          error: 'Google sign-in was cancelled.'
        }
        rt.inlineFeedback = { tone: 'neutral', text: 'Google sign-in cancelled.' }
        return commitLive(rt)
      }

      rt.accounts = signInRes.accounts
      await applyOperatorAccount(rt, signInRes.account)

      if (opts.refreshProjectsAndPreflight !== false) {
        const listRes = await rt.gcloud.listProjectsDetailed(signInRes.account, ac.signal)
        rt.projects = listRes.projects
        rt.projectsTruncated = listRes.truncated
        rt.projectsError = null
        if (rt.selectedProjectId) {
          await runPreflightForSelectedProject(rt)
        } else {
          rt.preflight = {
            state: 'idle',
            projectId: '',
            account: signInRes.account,
            authMode: rt.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless',
            summary: 'Select a bot and Google Cloud project to check readiness.'
          }
        }
      }

      rt.loginJob = null
      rt.inlineFeedback = { tone: 'success', text: `Signed in as ${signInRes.account}` }
      succeeded = true
      return commitLive(rt)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (ac.signal.aborted) {
        rt.loginJob = {
          status: 'cancelled',
          startedAt,
          error: 'Google sign-in was cancelled.'
        }
        rt.inlineFeedback = { tone: 'neutral', text: 'Google sign-in cancelled.' }
      } else {
        rt.loginJob = { status: 'failed', startedAt, error: msg }
        rt.inlineFeedback = { tone: 'danger', text: msg }
        const defaultAuthMode: AuthMode =
          rt.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless'
        if (err instanceof GcloudError && err.code === 'cli_missing') {
          rt.preflight = {
            state: 'cli-missing',
            projectId: rt.selectedProjectId ?? '',
            account: rt.account,
            authMode: defaultAuthMode,
            ...(err.reason ? { cliErrorReason: err.reason } : {}),
            summary: msg
          }
        } else if (isReauthError(err)) {
          markPreflightSignedOut(rt, msg)
        }
      }
      return commitLive(rt)
    } finally {
      if (rt.loginAbortController === ac) {
        rt.loginAbortController = null
      }
      if (rt.loginPromise === runPromise) {
        rt.loginPromise = null
      }
    }
  })()

  rt.loginPromise = runPromise
  const snapshot = await runPromise
  return { ok: succeeded, snapshot }
}

async function createLiveRuntime(orca: OrcaWorkerApi): Promise<LiveRuntime> {
  const exec = (await getExecRunnerForRuntime()) ?? {
    exists: () => false,
    execFile: async () => ({
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: 'child_process unavailable'
    })
  }
  const envFn = activeDeps.env ?? (() => process.env)
  const platformFn = activeDeps.platform ?? (() => process.platform)
  const platform = platformFn()

  const getOrcaBin = async () => {
    const override = await readSettingString(orca, 'orcaBinPath')
    return resolveOrcaBinary(override, envFn(), platform, exec.exists).resolved
  }
  const getGcloudResolution = async () => {
    const override = await readSettingString(orca, 'gcloudBinPath')
    return resolveGcloudBinary(override, envFn(), platform, exec.exists)
  }
  const getGcloudBin = async () => (await getGcloudResolution()).resolved

  const store = new ConnectorStore(orca.storage, nowMs)
  let loaded = await store.load()
  const needsOwnerPromotion =
    loaded.routes.length > 0 &&
    promoteOwnerUsersInRoutes(
      JSON.parse(JSON.stringify(loaded.routes)) as StoredRoute[],
      loaded.connection?.operatorAccount
    )
  const hasStuckProvisionJob = loaded.provisionJob?.status === 'running'
  if (needsOwnerPromotion || hasStuckProvisionJob) {
    const { state } = await store.update((s) => {
      if (needsOwnerPromotion) {
        promoteOwnerUsersInRoutes(s.routes, s.connection?.operatorAccount)
      }
      if (s.provisionJob && s.provisionJob.status === 'running') {
        s.provisionJob = {
          ...s.provisionJob,
          status: 'failed',
          propagationHint: undefined,
          error: 'Setup was interrupted before completing. Retry setup or cancel to start again.',
          stages: s.provisionJob.stages.map((stage) =>
            stage.status === 'running'
              ? { ...stage, status: 'failed', detail: 'Interrupted before completion' }
              : stage
          )
        }
      }
    })
    loaded = state
  }

  const bridge = new OrcaBridge({ getOrcaBin, exec })
  const gcloud = new GcloudClient({
    getGcloudBin,
    getGcloudResolution,
    exec,
    env: envFn,
    now: nowMs,
    ...(activeDeps.fetchImpl ? { fetchImpl: activeDeps.fetchImpl } : {}),
    ...(activeDeps.sleep ? { sleep: activeDeps.sleep } : {}),
    ...(activeDeps.iamRetryDelaysMs ? { iamRetryDelaysMs: activeDeps.iamRetryDelaysMs } : {})
  })
  const provisioner = new ProvisioningManager(gcloud)
  const secretsInfo = await detectSecretsProtection(orca)

  const rt: LiveRuntime = {
    orca,
    exec,
    store,
    bridge,
    getOrcaBin,
    envFn,
    platform,
    gcloud,
    provisioner,
    pairing: null as unknown as PairingManager,
    engine: null as unknown as ConnectorEngine,
    outbox: null as unknown as OutboxPoller,
    bots: [],
    botAgents: new Map(),
    account: loaded.preferredOperatorAccount ?? null,
    accounts: [],
    projects: [],
    projectsTruncated: false,
    projectsError: null,
    selectedBotId: null,
    selectedProjectId: null,
    selectedProjectNumber: null,
    selectedProjectName: null,
    selectedMarkupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
    preflightSeq: 0,
    preflight: {
      state: 'idle',
      account: loaded.preferredOperatorAccount ?? null,
      authMode: secretsInfo.status === 'os-keyring' ? 'sa-key' : 'keyless',
      summary: 'Select a bot and Google Cloud project to check readiness.'
    },
    loginJob: null,
    loginPromise: null,
    loginAbortController: null,
    activeProvisionJobId: null,
    existingProvisionAbortController: null,
    failedPairing: null,
    saKeyPresent: false,
    outageNotified: false,
    startupSettled: false,
    lastHealth: null,
    inlineFeedback: null,
    secretsProtection: secretsInfo.status,
    tokenProviders: new Map()
  }

  await refreshSaKeyPresent(rt, loaded.connection)

  const emitLiveSnapshot = () => {
    void (async () => {
      const st = await store.load()
      const conn = st.connection
      const tel = conn ? rt.engine.getLoopTelemetry(conn.subscription) : null
      const snap = await buildLiveUiSnapshot(rt)
      await updateStatusBarForUi(orca, snap.status)
      await maybeNotifyOutage(rt, conn, snap.status, tel)
      orca.panels.post('ui.updated', snap)
    })().catch(() => {})
  }

  rt.pairing = new PairingManager({
    getTransport: async () => {
      const st = await store.load()
      if (!st.connection) throw new Error('Connection not configured.')
      return rt.engine.getTransport(st.connection)
    },
    onUpdate: (state) => {
      if (state?.status === 'expired') {
        void store
          .load()
          .then(async (st) => {
            if (st.connection?.desiredState === 'paused' && rt.engine.isRunning()) {
              await rt.engine.stopAll()
            }
          })
          .catch(() => {})
      }
      emitLiveSnapshot()
    },
    now: nowMs
  })

  rt.engine = new ConnectorEngine({
    store,
    bridge,
    createPubSubClient: async (conn) => {
      const tp = await buildTokenProvider(rt, conn)
      return new PubSubClient({ tokenProvider: tp, fetchImpl: rt.gcloud.fetchImpl })
    },
    createTransport: async (conn) => {
      const tp = await buildTokenProvider(rt, conn)
      return new GoogleChatRestTransport({ tokenProvider: tp, fetchImpl: rt.gcloud.fetchImpl })
    },
    pairing: rt.pairing,
    getSettings: async () => ({
      maxConcurrentSessions: await readSettingNumber(orca, 'maxConcurrentSessions', 2),
      turnTimeoutSec: await readSettingNumber(orca, 'turnTimeoutSec', 600)
    }),
    onStateChanged: () => emitLiveSnapshot(),
    onLog: (msg) => orca.log(msg),
    now: nowMs
  })

  rt.outbox = new OutboxPoller({
    store,
    bridge,
    getTransport: (conn) => rt.engine.getTransport(conn),
    getPollIntervalSec: () => readSettingNumber(orca, 'needsYouPollIntervalSec', 10),
    onLog: (msg) => orca.log(msg),
    now: nowMs
  })

  return rt
}

async function ensureLiveRuntime(orca: OrcaWorkerApi): Promise<LiveRuntime> {
  if (live) return live
  if (livePromise) return livePromise
  const promise = createLiveRuntime(orca)
    .then(async (rt) => {
      if (livePromise !== promise) {
        rt.provisioner.cancel()
        rt.pairing.cancel()
        rt.outbox.stop()
        await rt.engine.dispose().catch(() => {})
        return rt
      }
      live = rt
      return rt
    })
    .catch((err) => {
      if (livePromise === promise) livePromise = null
      throw err
    })
  livePromise = promise
  return promise
}

async function refreshDiscovery(rt: LiveRuntime): Promise<void> {
  // Bots discovery (local + paired remote).
  try {
    const { bots } = await rt.bridge.listBots()
    const orcaBinPath = await rt.getOrcaBin()
    const homeDir = rt.envFn().HOME ?? (activeDeps.env ? '' : undefined)
    const avatars = await resolveLocalBotAvatars({
      bots: bots.map((b) => ({ id: b.id, name: b.name, environment: b.environment })),
      homeDir,
      orcaBinPath
    })
    rt.bots = bots.map((b) => ({
      id: b.id,
      name: b.name,
      environment: b.environment,
      hostLabel: b.hostLabel,
      online: b.online,
      paused: b.paused,
      avatar: avatars.get(b.id),
      specialty: b.specialty
    }))
    rt.botAgents.clear()
    for (const b of bots) rt.botAgents.set(b.id, b.agent)
    if (!rt.selectedBotId && rt.bots.length > 0) {
      rt.selectedBotId = rt.bots[0].id
    }
    const discoveredById = new Map(rt.bots.map((b) => [b.id, b]))
    await rt.store.update((s) => {
      for (const route of s.routes) {
        const freshBot = discoveredById.get(route.botId)
        if (!freshBot) continue
        route.hostOnline = freshBot.online
        route.hostLabel = freshBot.hostLabel
      }
    })
  } catch (err) {
    rt.orca.log(`bot discovery skipped: ${err instanceof Error ? err.message : String(err)}`)
  }

  // gcloud accounts + projects (non-interactive, never hangs).
  rt.secretsProtection = (await detectSecretsProtection(rt.orca)).status
  const defaultAuthMode: AuthMode = rt.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless'
  const st = await rt.store.load()
  await refreshSaKeyPresent(rt, st.connection)

  try {
    const res = await rt.gcloud.listSignedInAccounts()
    rt.accounts = res.accounts
    const preferred = st.preferredOperatorAccount?.trim() || null
    if (preferred && res.accounts.includes(preferred)) {
      rt.account = preferred
    } else {
      rt.account = res.active ?? res.accounts[0] ?? null
    }

    // Reset stale cli-missing / signed-out / error preflight as soon as gcloud responds (even with 0 accounts).
    if (
      rt.preflight.state === 'cli-missing' ||
      rt.preflight.state === 'signed-out' ||
      rt.preflight.state === 'error'
    ) {
      rt.preflight = {
        state: 'idle',
        projectId: rt.selectedProjectId ?? '',
        account: rt.account,
        authMode: defaultAuthMode,
        summary: 'Select a bot and Google Cloud project to check readiness.'
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    rt.accounts = []
    rt.account = null
    rt.projects = []
    rt.projectsTruncated = false
    rt.projectsError = msg
    if (err instanceof GcloudError && err.code === 'cli_missing') {
      rt.preflight = {
        state: 'cli-missing',
        projectId: rt.selectedProjectId ?? '',
        account: null,
        authMode: defaultAuthMode,
        ...(err.reason ? { cliErrorReason: err.reason } : {}),
        summary: msg
      }
    } else if (isReauthError(err)) {
      rt.preflight = {
        state: 'signed-out',
        projectId: rt.selectedProjectId ?? '',
        account: null,
        authMode: defaultAuthMode,
        summary: msg
      }
    } else {
      rt.preflight = {
        state: 'error',
        projectId: rt.selectedProjectId ?? '',
        account: null,
        authMode: defaultAuthMode,
        summary: 'Unable to read Google Cloud accounts',
        detail: msg
      }
    }
    rt.orca.log(`gcloud discovery skipped: ${msg}`)
    return
  }

  if (rt.account) {
    let listSignedOut = false
    try {
      const listRes = await rt.gcloud.listProjectsDetailed(rt.account)
      rt.projects = listRes.projects
      rt.projectsTruncated = listRes.truncated
      rt.projectsError = null
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      rt.projects = []
      rt.projectsTruncated = false
      rt.projectsError = msg
      if (isReauthError(err)) {
        listSignedOut = true
        rt.preflight = {
          state: 'signed-out',
          projectId: rt.selectedProjectId ?? '',
          account: rt.account,
          authMode: defaultAuthMode,
          summary: msg
        }
      } else if (err instanceof GcloudError && err.code === 'cli_missing') {
        listSignedOut = true
        rt.preflight = {
          state: 'cli-missing',
          projectId: rt.selectedProjectId ?? '',
          account: rt.account,
          authMode: defaultAuthMode,
          ...(err.reason ? { cliErrorReason: err.reason } : {}),
          summary: msg
        }
      } else if (!rt.selectedProjectId) {
        rt.preflight = {
          state: 'error',
          projectId: '',
          account: rt.account,
          authMode: defaultAuthMode,
          summary: 'Unable to list Google Cloud projects',
          detail: msg
        }
      }
      rt.orca.log(`gcloud project discovery skipped: ${msg}`)
    }

    if (!listSignedOut && rt.selectedProjectId) {
      try {
        await runPreflightForSelectedProject(rt)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        rt.orca.log(`preflight refresh skipped: ${msg}`)
      }
    }
  } else {
    rt.projects = []
    rt.projectsTruncated = false
    rt.projectsError = null
    if (rt.selectedProjectId) {
      try {
        await runPreflightForSelectedProject(rt)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        rt.orca.log(`preflight refresh skipped: ${msg}`)
      }
    }
  }
}

export function computeListenerStatus(
  state: PersistedConnectorState,
  pairingActive: boolean,
  lastHealth: HealthCheckSummary | null,
  loopTelemetry: PubSubLoopTelemetry | null = null
): ListenerStatus {
  if (pairingActive) return 'pairing'
  if (!state.connection) return 'unconfigured'
  if (state.connection.desiredState === 'paused' || state.connection.consolePending) return 'paused'
  if (lastHealth?.items.some((i) => i.status === 'fail')) return 'error'
  if (!loopTelemetry?.running || loopTelemetry.consecutiveErrors >= 3) return 'error'
  if (state.routes.some((r) => !r.hostOnline)) return 'reconnecting'
  return 'connected'
}

function toJsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

async function buildLiveUiSnapshot(rt: LiveRuntime): Promise<ConnectorUiSnapshot> {
  const st = await rt.store.load()
  const lastProbe = await readLastProbe(rt.orca)
  const pairingState = rt.pairing.getState() ?? rt.failedPairing
  if (
    pairingState?.status === 'expired' &&
    st.connection?.desiredState === 'paused' &&
    rt.engine.isRunning()
  ) {
    await rt.engine.stopAll()
  }
  const conn = st.connection
  const loopTelemetry = conn ? rt.engine.getLoopTelemetry(conn.subscription) : null
  const status = computeListenerStatus(st, Boolean(pairingState), rt.lastHealth, loopTelemetry)
  const routeById = new Map(st.routes.map((r) => [r.id, r]))
  // Deduplicate Space thread aliases sharing (routeId, threadName/chatId) while keeping distinct DM generations.
  const dedupedThreads = new Map<string, (typeof st.threads)[string]>()
  for (const t of Object.values(st.threads)) {
    const route = routeById.get(t.routeId)
    const isSpace = route?.mode === 'space' || Boolean(t.threadName)
    const dedupKey = isSpace ? `space:${t.routeId}:${t.threadName || t.chatId || t.key}` : `dm:${t.key}`
    const prev = dedupedThreads.get(dedupKey)
    if (!prev || t.updatedAt >= prev.updatedAt) {
      dedupedThreads.set(dedupKey, t)
    }
  }
  const perBotCounts = new Map<string, number>()
  const threads = [...dedupedThreads.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .flatMap((t) => {
      const route = routeById.get(t.routeId)
      const botId = route?.botId
      const capKey = botId ?? `__name:${t.botName}`
      const seen = perBotCounts.get(capKey) ?? 0
      if (seen >= 50) return []
      perBotCounts.set(capKey, seen + 1)
      return [
        {
          id: t.key,
          title: t.title,
          routeLabel: route?.spaceLabel || t.routeLabel,
          ...(botId ? { botId } : {}),
          botName: t.botName,
          updatedAt: t.updatedAt
        }
      ]
    })

  const setupStep: 1 | 2 | 3 = pairingState
    ? 3
    : st.provisionJob &&
        (st.provisionJob.status === 'running' ||
          st.provisionJob.status === 'failed' ||
          st.provisionJob.status === 'needs-console')
      ? 2
      : 1

  const desiredRunning = conn?.desiredState === 'running'
  const loopUnhealthy =
    desiredRunning && (!loopTelemetry?.running || loopTelemetry.consecutiveErrors >= 3)
  const authFailed = rt.lastHealth?.items.find((i) => i.id === 'auth')?.status === 'fail'
  const repliesStatus: 'active' | 'paused' | 'error' = !conn
    ? 'paused'
    : conn.consolePending
      ? 'paused'
      : authFailed || loopUnhealthy
        ? 'error'
        : desiredRunning
          ? 'active'
          : 'paused'

  const credentialMissing = Boolean(conn && conn.authMode === 'sa-key' && !rt.saKeyPresent)

  return toJsonSafe({
    status,
    setupStep,
    previewScenario: null,
    bots: rt.bots,
    selectedBotId: rt.selectedBotId,
    gcloudSignedInAccount: rt.account,
    gcloudAccounts: rt.accounts,
    projects: rt.projects,
    projectsTruncated: rt.projectsTruncated,
    projectsError: rt.projectsError,
    selectedProjectId: rt.selectedProjectId ?? conn?.projectId ?? null,
    preflight: rt.preflight,
    loginJob: rt.loginJob,
    platform: rt.platform,
    provisionJob: st.provisionJob,
    pairing: pairingState,
    connection: conn
      ? {
          id: conn.id,
          appDisplayName: conn.appDisplayName,
          projectId: conn.projectId,
          projectNumber: conn.projectNumber,
          topic: conn.topic,
          subscription: conn.subscription,
          authMode: conn.authMode,
          operatorAccount: conn.operatorAccount,
          runtimeSaEmail: conn.runtimeSaEmail,
          ...(conn.keyId ? { keyId: conn.keyId } : {}),
          ...(conn.keyOwnedByPlugin !== undefined ? { keyOwnedByPlugin: conn.keyOwnedByPlugin } : {}),
          ...(conn.consolePending
            ? {
                consolePending: true,
                ...(conn.consoleUrl ? { consoleUrl: conn.consoleUrl } : {}),
                ...(conn.consoleItems ? { consoleItems: conn.consoleItems } : {})
              }
            : {}),
          credentialMissing,
          hostMachineLabel: conn.hostMachineLabel,
          desiredState: conn.desiredState,
          lastPullAt: conn.lastPullAt,
          lastEventAt: conn.lastEventAt,
          capabilities: {
            replies: repliesStatus,
            decisions: 'read-only',
            proactive: conn.proactiveReady ? 'ready' : 'unavailable'
          }
        }
      : null,
    routes: st.routes,
    threads,
    totalTurnsCompleted: conn?.totalTurnsCompleted ?? 0,
    health: rt.lastHealth,
    importState: st.importState,
    lastProbe,
    inlineFeedback: rt.inlineFeedback
  })
}

async function readUiSnapshot(orca: OrcaWorkerApi): Promise<ConnectorUiSnapshot> {
  const lastProbe = await readLastProbe(orca)
  const scenario = await isScenarioMode(orca)
  if (scenario) {
    if (activePreviewScenario && previewState) {
      return { ...previewState, lastProbe: previewState.lastProbe ?? lastProbe }
    }
    const snap = getScenarioSnapshot(scenario)
    return { ...snap, lastProbe: snap.lastProbe ?? lastProbe }
  }
  const rt = await ensureLiveRuntime(orca)
  return buildLiveUiSnapshot(rt)
}

async function commitPreviewSnapshot(
  orca: OrcaWorkerApi,
  next: ConnectorUiSnapshot
): Promise<ConnectorUiSnapshot> {
  if (activePreviewScenario) {
    previewState = next
  } else {
    await orca.storage.set(UI_STATE_KEY, JSON.parse(JSON.stringify(next)))
  }
  await updateStatusBarForUi(orca, next.status)
  orca.panels.post('ui.updated', next)
  return next
}

function buildPreviewPreflight(
  current: ConnectorUiSnapshot,
  projectId: string
): ConnectorUiSnapshot['preflight'] {
  const trimmed = projectId.trim()
  if (!trimmed) {
    return {
      state: 'idle',
      projectId: '',
      authMode: current.preflight.authMode,
      summary: 'Select a bot and Google Cloud project to check readiness.'
    }
  }
  if (trimmed === 'himmes-example-001') {
    return {
      state: 'collision',
      projectId: trimmed,
      authMode: 'sa-key',
      keyPolicyBlocked: false,
      billingEnabled: true,
      existingApp: {
        displayName: 'Himmes Bot',
        state: 'ACTIVE',
        topic: 'projects/himmes-example-001/topics/chat-events'
      },
      summary: '@Himmes Bot already uses this project',
      detail: 'Each Google Cloud project supports one Chat app. Reuse it safely or pick another project.'
    }
  }
  if (!PROJECT_ID_RE.test(trimmed)) {
    return {
      state: 'error',
      projectId: trimmed,
      authMode: current.preflight.authMode,
      summary: 'Invalid project ID format',
      detail: 'Use 6–30 lowercase letters, digits, or hyphens starting with a letter (no trailing hyphen).'
    }
  }
  return {
    state: 'ready',
    projectId: trimmed,
    authMode: 'sa-key',
    keyPolicyBlocked: false,
    billingEnabled: true,
    existingApp: null,
    summary: 'Ready · Secure credential store · No existing Chat app'
  }
}

async function runRuntimeProbe(
  orca: OrcaWorkerApi,
  runCli: boolean
): Promise<RuntimeProbeResult> {
  const env = (activeDeps.env ?? (() => process.env))()
  const platform = (activeDeps.platform ?? (() => process.platform))()
  const nodeVersion = (activeDeps.nodeVersion ?? (() => process.versions.node))()
  const fetchAvailable = (activeDeps.hasFetch ?? (() => typeof globalThis.fetch === 'function'))()
  const cryptoAvailable = await (activeDeps.loadCrypto ?? defaultLoadCrypto)()
  const exec = await getExecRunnerForRuntime()
  const checkedAt = nowMs()

  const secretsRes = await detectSecretsProtection(orca)
  const orcaOverride = await readSettingString(orca, 'orcaBinPath')
  const gcloudOverride = await readSettingString(orca, 'gcloudBinPath')
  const exists = exec ? exec.exists : () => false
  const orcaBin = resolveOrcaBinary(orcaOverride, env, platform, exists)
  const gcloudBin = resolveGcloudBinary(gcloudOverride, env, platform, exists)

  let botList: RuntimeProbeResult['botList'] = {
    attempted: false,
    ok: false,
    exitCode: null,
    botCount: null,
    unreachableCount: null
  }

  if (runCli && exec && orcaBin.resolved) {
    const out = await exec.execFile(orcaBin.resolved, ['bot', 'list', '--json'], { timeoutMs: 15_000 })
    if (out.ok) {
      try {
        const parsed = JSON.parse(out.stdout) as {
          ok?: boolean
          result?: { bots?: unknown[]; unreachable?: unknown[] }
        }
        botList = {
          attempted: true,
          ok: parsed.ok === true,
          exitCode: 0,
          botCount: Array.isArray(parsed.result?.bots) ? parsed.result.bots.length : null,
          unreachableCount: Array.isArray(parsed.result?.unreachable)
            ? parsed.result.unreachable.length
            : null
        }
      } catch (err) {
        botList = {
          attempted: true,
          ok: false,
          exitCode: 0,
          botCount: null,
          unreachableCount: null,
          error: `JSON parse failed: ${err instanceof Error ? err.message : String(err)}`
        }
      }
    } else {
      botList = {
        attempted: true,
        ok: false,
        exitCode: out.exitCode,
        botCount: null,
        unreachableCount: null,
        error: (out.error ?? out.stderr).slice(0, 240)
      }
    }
  } else if (runCli && !orcaBin.resolved) {
    botList = {
      attempted: false,
      ok: false,
      exitCode: null,
      botCount: null,
      unreachableCount: null,
      error: 'Orca CLI binary not resolved'
    }
  }

  const result: RuntimeProbeResult = {
    checkedAt,
    nodeVersion,
    fetchAvailable,
    cryptoAvailable,
    childProcessAvailable: exec !== null,
    platform,
    pathEnvPresent: Boolean(env.PATH && env.PATH.trim()),
    secretsProtection: secretsRes.status,
    ...(secretsRes.detail ? { secretsProtectionDetail: secretsRes.detail } : {}),
    orcaBin,
    gcloudBin,
    botList
  }

  await orca.storage.set(LAST_PROBE_KEY, result)
  const snapshot = await readSnapshot(orca)
  orca.panels.post('probe.updated', snapshot)
  orca.log(
    `probe.runtime: node=${result.nodeVersion} fetch=${result.fetchAvailable} crypto=${result.cryptoAvailable} cp=${result.childProcessAvailable} secrets=${result.secretsProtection} orca=${result.orcaBin.resolved ?? 'missing'} gcloud=${result.gcloudBin.resolved ?? 'missing'} bots=${result.botList.botCount ?? 'n/a'}`
  )
  return result
}

async function runLiveCheck(rt: LiveRuntime): Promise<ConnectorUiSnapshot> {
  rt.secretsProtection = (await detectSecretsProtection(rt.orca)).status
  const st = await rt.store.load()
  const conn = st.connection
  await refreshSaKeyPresent(rt, conn)
  let tokenProvider: TokenProvider | null = null
  let pubsubClient: PubSubClient | null = null
  let transport: GoogleChatRestTransport | null = null
  if (conn) {
    try {
      tokenProvider = await buildTokenProvider(rt, conn)
      pubsubClient = new PubSubClient({ tokenProvider, fetchImpl: rt.gcloud.fetchImpl })
      transport = new GoogleChatRestTransport({ tokenProvider, fetchImpl: rt.gcloud.fetchImpl })
    } catch {
      // Doctor reports missing/expired credential cleanly.
    }
  }
  const health = await runPassiveDoctor({
    connection: conn,
    routes: st.routes,
    bridge: rt.bridge,
    secretsProtection: rt.secretsProtection,
    tokenProvider,
    pubsubClient,
    transport,
    loopTelemetry: rt.engine.getLoopTelemetry(conn?.subscription),
    now: nowMs
  })
  rt.lastHealth = health
  rt.inlineFeedback = health.allPassed
    ? { tone: 'success', text: 'All checks passed' }
    : null
  const snap = await buildLiveUiSnapshot(rt)
  await updateStatusBarForUi(rt.orca, snap.status)
  await maybeNotifyOutage(
    rt,
    conn,
    snap.status,
    conn ? rt.engine.getLoopTelemetry(conn.subscription) : null
  )
  rt.orca.panels.post('ui.updated', snap)
  return snap
}

async function commitLive(rt: LiveRuntime): Promise<ConnectorUiSnapshot> {
  const st = await rt.store.load()
  const conn = st.connection
  const tel = conn ? rt.engine.getLoopTelemetry(conn.subscription) : null
  const snap = await buildLiveUiSnapshot(rt)
  await rt.orca.storage.set(
    LISTENER_STATE_KEY,
    snap.status === 'connected' || snap.status === 'reconnecting'
      ? 'running'
      : snap.status === 'paused'
        ? 'paused'
        : 'setup'
  )
  await updateStatusBarForUi(rt.orca, snap.status)
  await maybeNotifyOutage(rt, conn, snap.status, tel)
  rt.orca.panels.post('ui.updated', snap)
  return snap
}

async function launchLiveProvision(
  rt: LiveRuntime,
  input: {
    botId: string
    projectId: string
    authMode: AuthMode
    projectNumber: string
    testUsers?: string[]
  }
): Promise<ConnectorUiSnapshot> {
  const jobId = `job-prov-${nowMs()}-${++pairingCodeCounter}`
  rt.activeProvisionJobId = jobId
  rt.lastProvisionTestUsers = input.testUsers
  rt.existingProvisionAbortController?.abort()
  rt.existingProvisionAbortController = null

  let savedConsoleUrl: string | undefined
  let savedConsoleItems: ConsoleFallbackItem[] | undefined

  await rt.store.update((s) => {
    s.provisionJob = {
      jobId,
      status: 'running',
      percent: 5,
      stages: [
        { id: 'apis', label: 'Enable Google APIs', status: 'running' },
        { id: 'pubsub', label: 'Create Pub/Sub stream', status: 'pending' },
        { id: 'chat-app', label: 'Configure Chat app', status: 'pending' },
        {
          id: 'auth',
          label: input.authMode === 'keyless' ? 'Bind keyless identity' : 'Save secure credential',
          status: 'pending'
        }
      ]
    }
  })

  // Run provisioning in background so panel request returns immediately.
  void rt.provisioner
    .run({
      jobId,
      projectId: input.projectId,
      projectNumber: input.projectNumber,
      displayName: 'Orca Helper',
      account: rt.account!,
      authMode: input.authMode,
      secretsProtection: rt.secretsProtection,
      secrets: rt.orca.secrets,
      ...(input.testUsers ? { testUsers: input.testUsers } : {}),
      onProgress: (job) => {
        if (rt.activeProvisionJobId !== jobId || job.jobId !== jobId) return
        if (job.consoleUrl && job.consoleItems) {
          savedConsoleUrl = job.consoleUrl
          savedConsoleItems = job.consoleItems
        }
        const enrichedJob =
          !job.consoleUrl && savedConsoleUrl && savedConsoleItems
            ? { ...job, consoleUrl: savedConsoleUrl, consoleItems: savedConsoleItems }
            : job
        void rt.store
          .update((s) => {
            if (rt.activeProvisionJobId !== jobId) return
            s.provisionJob = enrichedJob
          })
          .then(() => {
            if (rt.activeProvisionJobId === jobId) {
              return commitLive(rt)
            }
            return undefined
          })
          .catch(() => {})
      }
    })
    .then(async (result) => {
      if (rt.activeProvisionJobId !== jobId) return
      rt.activeProvisionJobId = null
      const conn: StoredConnection = {
        id: result.connectionId,
        appDisplayName: result.appDisplayName,
        projectId: result.projectId,
        projectNumber: result.projectNumber,
        topic: result.topic,
        subscription: result.subscription,
        authMode: result.authMode,
        markupSyntax: result.markupSyntax,
        runtimeSaEmail: result.runtimeSaEmail,
        operatorAccount: rt.account,
        ...(result.keyId ? { keyId: result.keyId, keyOwnedByPlugin: result.keyOwnedByPlugin } : {}),
        ...(result.needsConsole
          ? {
              consolePending: true,
              consoleUrl: result.consoleUrl ?? savedConsoleUrl,
              consoleItems: result.consoleItems ?? savedConsoleItems
            }
          : {}),
        hostMachineLabel: 'this device',
        desiredState: 'paused',
        lastPullAt: null,
        lastEventAt: null,
        totalTurnsCompleted: 0,
        proactiveReady: true
      }
      await rt.store.update((s) => {
        s.connection = conn
        if (!result.needsConsole) s.provisionJob = null
      })
      await refreshSaKeyPresent(rt, conn)
      rt.tokenProviders.delete(conn.id)
      rt.engine.invalidateTransport(conn.id)
      if (!result.needsConsole) {
        rt.failedPairing = null
        const started = rt.pairing.start({
          connectionId: conn.id,
          mode: 'dm',
          targetBotId: input.botId
        })
        try {
          await rt.engine.startForConnection(conn)
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err)
          rt.orca.log(`pairing listener start failed: ${errMsg}`)
          rt.pairing.cancel()
          rt.failedPairing = {
            ...started,
            status: 'failed',
            showTroubleshoot: true,
            error: errMsg
          }
          if (isReauthError(err)) markPreflightSignedOut(rt, errMsg)
          rt.inlineFeedback = {
            tone: 'danger',
            text: `Could not start pairing listener: ${errMsg}`
          }
        }
      }
      await commitLive(rt)
    })
    .catch(async (err) => {
      if (rt.activeProvisionJobId !== jobId) return
      rt.activeProvisionJobId = null
      const msg = err instanceof Error ? err.message : String(err)
      if (isReauthError(err)) {
        markPreflightSignedOut(rt, msg)
      }
      const failedSnapshot = rt.provisioner.getCurrentJob()
      await rt.store
        .update((s) => {
          if (failedSnapshot && failedSnapshot.jobId === jobId) {
            s.provisionJob =
              !failedSnapshot.consoleUrl && savedConsoleUrl && savedConsoleItems
                ? {
                    ...failedSnapshot,
                    consoleUrl: savedConsoleUrl,
                    consoleItems: savedConsoleItems
                  }
                : failedSnapshot
          } else if (s.provisionJob && s.provisionJob.jobId === jobId) {
            s.provisionJob = {
              ...s.provisionJob,
              status: 'failed',
              error: msg,
              propagationHint: undefined,
              ...(savedConsoleUrl && savedConsoleItems
                ? { consoleUrl: savedConsoleUrl, consoleItems: savedConsoleItems }
                : {}),
              stages: s.provisionJob.stages.map((st) =>
                st.status === 'running' ? { ...st, status: 'failed', detail: msg } : st
              )
            }
          }
        })
        .catch(() => {})
      rt.inlineFeedback = {
        tone: 'danger',
        text: msg
      }
      await commitLive(rt)
    })

  return commitLive(rt)
}

async function launchExistingConnectionProvision(
  rt: LiveRuntime,
  input: {
    botId: string
    projectId: string
    projectNumber: string
    displayName: string
    topic: string | null
    authMode: AuthMode
    markupSyntax: MarkupSyntax
  }
): Promise<ConnectorUiSnapshot> {
  const jobId = `job-prov-${nowMs()}-${++pairingCodeCounter}`
  rt.activeProvisionJobId = jobId
  rt.provisioner.cancel()
  rt.existingProvisionAbortController?.abort()
  const ac = new AbortController()
  rt.existingProvisionAbortController = ac

  const stages = [
    { id: 'apis' as const, label: 'Enable Google APIs', status: 'running' as const },
    { id: 'pubsub' as const, label: 'Create dedicated Pub/Sub stream', status: 'pending' as const },
    {
      id: 'chat-app' as const,
      label: 'Reuse existing Chat app',
      status: 'done' as const,
      detail: input.displayName
    },
    {
      id: 'auth' as const,
      label: input.authMode === 'keyless' ? 'Bind keyless identity' : 'Save secure credential',
      status: 'pending' as const
    }
  ]

  await rt.store.update((s) => {
    s.provisionJob = {
      jobId,
      status: 'running',
      percent: 15,
      stages: stages.map((st) => ({ ...st }))
    }
  })

  const account = rt.account!
  rt.secretsProtection = (await detectSecretsProtection(rt.orca)).status

  void rt.provisioner
    .prepareExistingConnection({
      projectId: input.projectId,
      projectNumber: input.projectNumber,
      displayName: input.displayName,
      topic: input.topic,
      account,
      authMode: input.authMode,
      markupSyntax: input.markupSyntax,
      secretsProtection: rt.secretsProtection,
      secrets: rt.orca.secrets,
      signal: ac.signal
    })
    .then(async (prepared) => {
      if (rt.activeProvisionJobId !== jobId || ac.signal.aborted) return
      rt.activeProvisionJobId = null
      if (rt.existingProvisionAbortController === ac) {
        rt.existingProvisionAbortController = null
      }
      const conn: StoredConnection = {
        id: prepared.connectionId,
        appDisplayName: prepared.appDisplayName,
        projectId: prepared.projectId,
        projectNumber: prepared.projectNumber,
        topic: prepared.topic,
        subscription: prepared.subscription,
        authMode: prepared.authMode,
        markupSyntax: prepared.markupSyntax,
        runtimeSaEmail: prepared.runtimeSaEmail,
        operatorAccount: account,
        ...(prepared.keyId
          ? { keyId: prepared.keyId, keyOwnedByPlugin: prepared.keyOwnedByPlugin }
          : {}),
        hostMachineLabel: 'this device',
        desiredState: 'paused',
        lastPullAt: null,
        lastEventAt: null,
        totalTurnsCompleted: 0,
        proactiveReady: true
      }
      await rt.store.update((s) => {
        s.connection = conn
        s.provisionJob = null
      })
      await refreshSaKeyPresent(rt, conn)
      rt.tokenProviders.delete(conn.id)
      rt.engine.invalidateTransport(conn.id)
      rt.inlineFeedback = {
        tone: 'success',
        text: 'Connected to existing Chat app paused. Start pairing or toggle Live when ready.'
      }
      await commitLive(rt)
    })
    .catch(async (err) => {
      if (rt.existingProvisionAbortController === ac) {
        rt.existingProvisionAbortController = null
      }
      if (rt.activeProvisionJobId !== jobId || ac.signal.aborted) return
      rt.activeProvisionJobId = null
      const msg = err instanceof Error ? err.message : String(err)
      if (isReauthError(err)) {
        markPreflightSignedOut(rt, msg)
      }
      await rt.store
        .update((s) => {
          if (s.provisionJob && s.provisionJob.jobId === jobId) {
            s.provisionJob = {
              ...s.provisionJob,
              status: 'failed',
              error: msg,
              stages: s.provisionJob.stages.map((st) =>
                st.status === 'running' ? { ...st, status: 'failed', detail: msg } : st
              )
            }
          }
        })
        .catch(() => {})
      rt.inlineFeedback = { tone: 'danger', text: msg }
      await commitLive(rt)
    })

  return commitLive(rt)
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('probe.status', async () => readSnapshot(orca))
  orca.panels.handle('probe.runtime', async (input) =>
    runRuntimeProbe(orca, input?.runCli !== false)
  )

  orca.panels.handle('ui.snapshot', async () => readUiSnapshot(orca))

  orca.panels.handle('ui.refreshDiscovery', async () => {
    if (await isScenarioMode(orca)) return readUiSnapshot(orca)
    const rt = await ensureLiveRuntime(orca)
    await refreshDiscovery(rt)
    return commitLive(rt)
  })

  orca.panels.handle('ui.gcloudSignIn', async (input) => {
    if (await isScenarioMode(orca)) return readUiSnapshot(orca)
    const rt = await ensureLiveRuntime(orca)

    const requestedAccount = input?.account?.trim()
    if (requestedAccount) {
      try {
        if (!rt.accounts.includes(requestedAccount)) {
          const listed = await rt.gcloud.listSignedInAccounts()
          rt.accounts = listed.accounts
        }
        if (!rt.accounts.includes(requestedAccount)) {
          rt.inlineFeedback = {
            tone: 'warning',
            text: `Google Cloud account "${requestedAccount}" is not signed in with gcloud.`
          }
          return commitLive(rt)
        }
        await applyOperatorAccount(rt, requestedAccount)
        const listRes = await rt.gcloud.listProjectsDetailed(requestedAccount)
        rt.projects = listRes.projects
        rt.projectsTruncated = listRes.truncated
        rt.projectsError = null
        if (rt.selectedProjectId) {
          await runPreflightForSelectedProject(rt)
        } else {
          rt.preflight = {
            state: 'idle',
            projectId: '',
            account: requestedAccount,
            authMode: rt.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless',
            summary: 'Select a bot and Google Cloud project to check readiness.'
          }
        }
        rt.loginJob = null
        rt.inlineFeedback = { tone: 'success', text: `Switched Google account to ${requestedAccount}` }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (isReauthError(err)) markPreflightSignedOut(rt, msg)
        rt.inlineFeedback = { tone: 'danger', text: msg }
      }
      return commitLive(rt)
    }

    const res = await runInteractiveSignIn(rt, { refreshProjectsAndPreflight: true })
    return res.snapshot
  })

  orca.panels.handle('ui.cancelSignIn', async () => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      return commitPreviewSnapshot(orca, {
        ...cur,
        loginJob: cur.loginJob ? { ...cur.loginJob, status: 'cancelled' } : null,
        inlineFeedback: { tone: 'neutral', text: 'Google sign-in cancelled.' }
      })
    }
    const rt = await ensureLiveRuntime(orca)
    const startedAt = rt.loginJob?.startedAt ?? nowMs()
    if (rt.loginAbortController) {
      rt.loginAbortController.abort()
      rt.loginAbortController = null
    }
    rt.loginJob = {
      status: 'cancelled',
      startedAt,
      error: 'Google sign-in was cancelled.'
    }
    rt.inlineFeedback = { tone: 'neutral', text: 'Google sign-in cancelled.' }
    return commitLive(rt)
  })

  orca.panels.handle('ui.selectBot', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      return commitPreviewSnapshot(orca, { ...cur, selectedBotId: input.botId, inlineFeedback: null })
    }
    const rt = await ensureLiveRuntime(orca)
    rt.selectedBotId = input.botId
    rt.inlineFeedback = null
    return commitLive(rt)
  })

  orca.panels.handle('ui.selectProject', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      const projectId = input.projectId.trim()
      return commitPreviewSnapshot(orca, {
        ...cur,
        selectedProjectId: projectId || null,
        preflight: buildPreviewPreflight(cur, projectId),
        inlineFeedback: null
      })
    }
    const rt = await ensureLiveRuntime(orca)
    const projectId = input.projectId.trim()
    const seq = ++rt.preflightSeq
    rt.selectedProjectId = projectId || null
    rt.selectedProjectNumber = null
    rt.selectedProjectName = null
    rt.inlineFeedback = null
    if (!projectId) {
      rt.preflight = {
        state: 'idle',
        projectId: '',
        account: rt.account,
        authMode: rt.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless',
        summary: 'Select a bot and Google Cloud project to check readiness.'
      }
      return commitLive(rt)
    }
    rt.secretsProtection = (await detectSecretsProtection(orca)).status
    const res = await rt.gcloud.runProjectPreflight({
      projectId,
      account: rt.account,
      secretsProtection: rt.secretsProtection
    })
    if (seq !== rt.preflightSeq || rt.selectedProjectId !== projectId) {
      return buildLiveUiSnapshot(rt)
    }
    rt.preflight = { ...res.preflight, projectId, account: rt.account }
    rt.selectedProjectNumber = res.projectNumber
    rt.selectedProjectName = res.projectName
    rt.selectedMarkupSyntax = res.markupSyntax
    return commitLive(rt)
  })

  orca.panels.handle('ui.startProvision', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      if (input.useExistingApp && isHimmesUnresolved(cur.importState)) {
        return commitPreviewSnapshot(orca, {
          ...cur,
          inlineFeedback: {
            tone: 'warning',
            text: 'Resolve the paused himmes import in Connection settings first.'
          }
        })
      }
      const project = cur.projects.find((p) => p.id === input.projectId) ?? {
        id: input.projectId,
        number: '000000000000',
        displayName: input.projectId
      }
      const authMode = input.authMode ?? cur.preflight.authMode
      if (input.useExistingApp && cur.preflight.existingApp) {
        return commitPreviewSnapshot(orca, {
          ...cur,
          selectedBotId: input.botId,
          selectedProjectId: input.projectId,
          status: 'paused',
          setupStep: 1,
          provisionJob: null,
          connection: {
            id: `conn-${project.id}`,
            appDisplayName: `@${cur.preflight.existingApp.displayName}`,
            projectId: project.id,
            projectNumber: project.number,
            topic:
              cur.preflight.existingApp.topic ??
              `projects/${project.id}/topics/orca-gchat-events`,
            subscription: `projects/${project.id}/subscriptions/orca-gchat-sub`,
            authMode,
            hostMachineLabel: 'this device',
            desiredState: 'paused',
            lastPullAt: null,
            lastEventAt: null,
            capabilities: { replies: 'paused', decisions: 'read-only', proactive: 'ready' }
          },
          pairing: null,
          inlineFeedback: {
            tone: 'success',
            text: 'Connected to existing Chat app paused. Start pairing or toggle Live when ready.'
          }
        })
      }
      return commitPreviewSnapshot(orca, {
        ...cur,
        selectedBotId: input.botId,
        selectedProjectId: input.projectId,
        setupStep: 2,
        provisionJob: {
          jobId: `job-prov-${nowMs()}`,
          status: 'running',
          percent: 25,
          stages: [
            { id: 'apis', label: 'Enable Google APIs', status: 'done' },
            { id: 'pubsub', label: 'Create Pub/Sub stream', status: 'running' },
            { id: 'chat-app', label: 'Configure Chat app', status: 'pending' },
            {
              id: 'auth',
              label: authMode === 'keyless' ? 'Bind keyless identity' : 'Save secure credential',
              status: 'pending'
            }
          ],
          propagationHint: 'Waiting for Google permissions (~1 min) · Setup continues in the background'
        },
        inlineFeedback: null
      })
    }

    const rt = await ensureLiveRuntime(orca)
    const st = await rt.store.load()
    if (input.useExistingApp && isHimmesUnresolved(st.importState)) {
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'Resolve the paused himmes import in Connection settings first.'
      }
      return commitLive(rt)
    }
    const requestedProjectId = input.projectId.trim()
    if (
      !requestedProjectId ||
      requestedProjectId !== rt.selectedProjectId ||
      (rt.preflight.projectId && rt.preflight.projectId !== requestedProjectId)
    ) {
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'Project selection changed. Check the selected project before continuing.'
      }
      return commitLive(rt)
    }
    if (!rt.account) {
      rt.inlineFeedback = { tone: 'warning', text: 'Sign in to Google Cloud first.' }
      return commitLive(rt)
    }
    if (rt.preflight.account !== rt.account) {
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'Google Cloud account changed since the last check. Check project readiness again before continuing.'
      }
      return commitLive(rt)
    }
    if (!input.useExistingApp && rt.preflight.state !== 'ready') {
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'Check project readiness before provisioning.'
      }
      return commitLive(rt)
    }
    if (input.useExistingApp && rt.preflight.state !== 'collision') {
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'No existing Chat app was verified for this project.'
      }
      return commitLive(rt)
    }
    rt.selectedBotId = input.botId
    rt.selectedProjectId = requestedProjectId
    rt.inlineFeedback = null
    const authMode: AuthMode = input.authMode ?? rt.preflight.authMode
    const projectNumber =
      rt.selectedProjectNumber ??
      rt.projects.find((p) => p.id === requestedProjectId)?.number ??
      ''

    if (input.useExistingApp && rt.preflight.existingApp) {
      return launchExistingConnectionProvision(rt, {
        botId: input.botId,
        projectId: requestedProjectId,
        projectNumber,
        displayName: rt.preflight.existingApp.displayName,
        topic: rt.preflight.existingApp.topic,
        authMode,
        markupSyntax: rt.selectedMarkupSyntax
      })
    }

    if (!projectNumber) {
      rt.inlineFeedback = { tone: 'warning', text: 'Check project readiness before provisioning.' }
      return commitLive(rt)
    }

    return launchLiveProvision(rt, {
      botId: input.botId,
      projectId: requestedProjectId,
      authMode,
      projectNumber,
      ...(input.testUsers ? { testUsers: input.testUsers } : {})
    })
  })

  orca.panels.handle('ui.cancelProvision', async () => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      return commitPreviewSnapshot(orca, {
        ...cur,
        status: cur.connection ? 'paused' : 'unconfigured',
        setupStep: 1,
        provisionJob: null,
        inlineFeedback: { tone: 'neutral', text: 'Setup cancelled. Selections kept.' }
      })
    }
    const rt = await ensureLiveRuntime(orca)
    rt.activeProvisionJobId = null
    rt.existingProvisionAbortController?.abort()
    rt.existingProvisionAbortController = null
    rt.provisioner.cancel()
    await rt.store.update((s) => {
      s.provisionJob = null
    })
    rt.inlineFeedback = { tone: 'neutral', text: 'Setup cancelled. Selections kept.' }
    return commitLive(rt)
  })

  orca.panels.handle('ui.retryProvision', async () => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      if (!cur.provisionJob) return cur
      return commitPreviewSnapshot(orca, {
        ...cur,
        provisionJob: {
          ...cur.provisionJob,
          status: 'running',
          error: undefined,
          stages: cur.provisionJob.stages.map((stage) =>
            stage.status === 'failed' ? { ...stage, status: 'running', detail: undefined } : stage
          )
        },
        inlineFeedback: null
      })
    }
    const rt = await ensureLiveRuntime(orca)
    const projectId = rt.selectedProjectId?.trim() ?? ''
    const projectNumber =
      rt.selectedProjectNumber ??
      rt.projects.find((p) => p.id === projectId)?.number ??
      ''
    if (
      !rt.selectedBotId ||
      !projectId ||
      !rt.account ||
      !projectNumber ||
      rt.preflight.state !== 'ready' ||
      rt.preflight.account !== rt.account ||
      (rt.preflight.projectId && rt.preflight.projectId !== projectId)
    ) {
      rt.activeProvisionJobId = null
      await rt.store.update((s) => {
        s.provisionJob = null
      })
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'Returned to setup. Check the selected bot and project before retrying.'
      }
      return commitLive(rt)
    }
    rt.inlineFeedback = null
    return launchLiveProvision(rt, {
      botId: rt.selectedBotId,
      projectId,
      authMode: rt.preflight.authMode,
      projectNumber,
      ...(rt.lastProvisionTestUsers ? { testUsers: rt.lastProvisionTestUsers } : {})
    })
  })

  orca.panels.handle('ui.startPairing', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      if (isHimmesUnresolved(cur.importState)) {
        return commitPreviewSnapshot(orca, {
          ...cur,
          inlineFeedback: {
            tone: 'warning',
            text: 'Resolve the paused himmes import in Connection settings first.'
          }
        })
      }
      const targetBotId = input.botId ?? cur.selectedBotId ?? cur.bots[0]?.id ?? 'bot-helper'
      const targetRoute =
        input.intent === 'add-person'
          ? cur.routes.find((r) => r.id === input.targetRouteId && r.botId === targetBotId && r.mode === 'space')
          : undefined
      if (input.intent === 'add-person' && !targetRoute) {
        return commitPreviewSnapshot(orca, {
          ...cur,
          inlineFeedback: {
            tone: 'warning',
            text: 'Pair a Space with this bot first before adding an allowed person.'
          }
        })
      }
      return commitPreviewSnapshot(orca, {
        ...cur,
        status: 'pairing',
        setupStep: 3,
        provisionJob: null,
        selectedBotId: targetBotId,
        pairing: {
          jobId: `job-pair-${nowMs()}`,
          mode: input.intent === 'add-person' ? 'space' : input.mode,
          targetBotId,
          ...(input.intent ? { intent: input.intent } : {}),
          ...(targetRoute
            ? {
                targetRouteId: targetRoute.id,
                targetSpaceName: targetRoute.spaceName,
                targetSpaceLabel: targetRoute.spaceLabel
              }
            : {}),
          code: nextPreviewPairingCode(),
          status: 'listening',
          expiresAt: nowMs() + 90_000,
          showTroubleshoot: false,
          candidate: null
        },
        inlineFeedback: null
      })
    }
    const rt = await ensureLiveRuntime(orca)
    const st = await rt.store.load()
    if (isHimmesUnresolved(st.importState)) {
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'Resolve the paused himmes import in Connection settings first.'
      }
      return commitLive(rt)
    }
    if (!st.connection) {
      rt.inlineFeedback = { tone: 'warning', text: 'Configure a Google Chat connection first.' }
      return commitLive(rt)
    }
    const targetBotId = input.botId ?? rt.selectedBotId ?? rt.bots[0]?.id ?? ''
    const targetRoute =
      input.intent === 'add-person'
        ? st.routes.find((r) => r.id === input.targetRouteId && r.botId === targetBotId && r.mode === 'space')
        : undefined
    if (input.intent === 'add-person' && !targetRoute) {
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'Pair a Space with this bot first before adding an allowed person.'
      }
      return commitLive(rt)
    }
    if (st.provisionJob?.status === 'needs-console') {
      await rt.store.update((s) => {
        s.provisionJob = null
      })
    }
    rt.selectedBotId = targetBotId || null
    rt.inlineFeedback = null
    rt.failedPairing = null
    const started = rt.pairing.start({
      connectionId: st.connection.id,
      mode: input.intent === 'add-person' ? 'space' : input.mode,
      targetBotId,
      ...(input.intent ? { intent: input.intent } : {}),
      ...(targetRoute
        ? {
            targetRouteId: targetRoute.id,
            targetSpaceName: targetRoute.spaceName,
            targetSpaceLabel: targetRoute.spaceLabel
          }
        : {})
    })
    try {
      await rt.engine.startForConnection(st.connection)
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      orca.log(`pairing listener failed: ${errMsg}`)
      rt.pairing.cancel()
      rt.failedPairing = {
        ...started,
        status: 'failed',
        showTroubleshoot: true,
        error: errMsg
      }
      if (isReauthError(err)) markPreflightSignedOut(rt, errMsg)
      rt.inlineFeedback = {
        tone: 'danger',
        text: `Could not start pairing listener: ${errMsg}`
      }
    }
    return commitLive(rt)
  })

  orca.panels.handle('ui.cancelPairing', async () => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      if (cur.connection && cur.routes.length > 0) {
        return commitPreviewSnapshot(orca, {
          ...cur,
          status: cur.connection.capabilities.replies === 'paused' ? 'paused' : 'connected',
          pairing: null,
          inlineFeedback: null
        })
      }
      return commitPreviewSnapshot(orca, {
        ...cur,
        status: 'unconfigured',
        setupStep: 1,
        pairing: null,
        inlineFeedback: null
      })
    }
    const rt = await ensureLiveRuntime(orca)
    rt.pairing.cancel()
    rt.failedPairing = null
    const st = await rt.store.load()
    if (st.connection?.desiredState === 'paused') {
      await rt.engine.stopAll()
    }
    return commitLive(rt)
  })

  orca.panels.handle('ui.confirmPairing', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      if (!cur.pairing) return cur
      if (input.approve && isHimmesUnresolved(cur.importState)) {
        return commitPreviewSnapshot(orca, {
          ...cur,
          inlineFeedback: {
            tone: 'warning',
            text: 'Resolve the paused himmes import in Connection settings first.'
          }
        })
      }
      if (!input.approve || !cur.pairing.candidate) {
        return commitPreviewSnapshot(orca, {
          ...cur,
          pairing: {
            ...cur.pairing,
            code: nextPreviewPairingCode(),
            status: 'listening',
            expiresAt: nowMs() + 90_000,
            candidate: null,
            showTroubleshoot: false
          },
          inlineFeedback: { tone: 'neutral', text: 'Pairing rejected. New code ready.' }
        })
      }
      const cand = cur.pairing.candidate
      if (cur.pairing.intent === 'add-person') {
        const targetRoute = cur.routes.find(
          (r) =>
            (cur.pairing?.targetRouteId ? r.id === cur.pairing.targetRouteId : r.spaceName === cand.spaceName) &&
            r.botId === cur.pairing?.targetBotId &&
            r.mode === 'space'
        )
        if (!targetRoute || cand.spaceType !== 'SPACE' || cand.spaceName !== targetRoute.spaceName) {
          return commitPreviewSnapshot(orca, {
            ...cur,
            pairing: {
              ...cur.pairing,
              error: `Code was sent from ${cand.spaceLabel} instead of ${targetRoute?.spaceLabel ?? 'the selected Space'}. Existing access was kept unchanged.`
            },
            inlineFeedback: {
              tone: 'danger',
              text: 'Destination mismatch. Existing Space access was kept unchanged.'
            }
          })
        }
        const alreadyListed = targetRoute.allowedUsers.some((u) => u.id === cand.senderId)
        const updatedRoutes = cur.routes.map((r) =>
          r.id === targetRoute.id && !alreadyListed
            ? {
                ...r,
                allowedUsers: [
                  ...r.allowedUsers,
                  {
                    id: cand.senderId,
                    name: cand.senderName,
                    email: cand.senderEmail,
                    isOwner: resolvePairingIsOwner(
                      cur.routes,
                      cur.gcloudSignedInAccount,
                      cand.senderId,
                      cand.senderEmail
                    )
                  }
                ]
              }
            : r
        )
        return commitPreviewSnapshot(orca, {
          ...cur,
          status: cur.connection?.desiredState === 'paused' ? 'paused' : 'connected',
          setupStep: 3,
          pairing: null,
          routes: updatedRoutes,
          inlineFeedback: {
            tone: 'success',
            text: alreadyListed
              ? `${cand.senderName} already has access to ${targetRoute.spaceLabel}`
              : `Added ${cand.senderName} to ${targetRoute.spaceLabel}`
          }
        })
      }
      const bot = cur.bots.find((b) => b.id === cur.pairing?.targetBotId) ?? cur.bots[0]
      const newRoute: RouteRecord = {
        id: `route-${nowMs()}`,
        mode: cand.spaceType === 'DIRECT_MESSAGE' ? 'dm' : 'space',
        spaceName: cand.spaceName,
        spaceLabel:
          cand.spaceType === 'DIRECT_MESSAGE'
            ? `Direct message · ${cand.senderName}`
            : cand.spaceLabel,
        botId: bot?.id ?? 'bot-helper',
        botName: bot?.name ?? 'Helper Bot',
        environment: bot?.environment ?? null,
        hostLabel: bot?.hostLabel ?? 'Local',
        hostOnline: bot?.online ?? true,
        allowedUsers: [
          {
            id: cand.senderId,
            name: cand.senderName,
            email: cand.senderEmail,
            isOwner: resolvePairingIsOwner(
              cur.routes,
              cur.gcloudSignedInAccount,
              cand.senderId,
              cand.senderEmail
            )
          }
        ]
      }
      return commitPreviewSnapshot(orca, {
        ...cur,
        status: 'connected',
        setupStep: 3,
        pairing: null,
        connection: cur.connection
          ? {
              ...cur.connection,
              desiredState: 'running',
              lastPullAt: nowMs(),
              lastEventAt: nowMs(),
              capabilities: { ...cur.connection.capabilities, replies: 'active' }
            }
          : null,
        routes: [...cur.routes.filter((r) => r.spaceName !== newRoute.spaceName), newRoute],
        inlineFeedback: { tone: 'success', text: 'Test reply verified · Connected' }
      })
    }

    const rt = await ensureLiveRuntime(orca)
    const st = await rt.store.load()
    if (!st.connection) return commitLive(rt)
    if (input.approve && isHimmesUnresolved(st.importState)) {
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'Resolve the paused himmes import in Connection settings first.'
      }
      return commitLive(rt)
    }
    if (input.approve) {
      const pending = rt.pairing.getState() ?? rt.failedPairing
      const pendingTargetBotId = pending?.targetBotId
      if (pendingTargetBotId && !rt.bots.some((b) => b.id === pendingTargetBotId)) {
        rt.pairing.cancel()
        rt.failedPairing = null
        if (st.connection.desiredState === 'paused') {
          await rt.engine.stopAll()
        }
        rt.inlineFeedback = {
          tone: 'danger',
          text: 'Selected bot is no longer available. Refresh bots and pair again.'
        }
        return commitLive(rt)
      }
      if (pending?.intent === 'add-person' && pending.candidate) {
        const targetRoute = st.routes.find(
          (r) =>
            (pending.targetRouteId ? r.id === pending.targetRouteId : r.spaceName === pending.candidate!.spaceName) &&
            r.botId === pending.targetBotId &&
            r.mode === 'space'
        )
        if (
          !targetRoute ||
          pending.candidate.spaceType !== 'SPACE' ||
          pending.candidate.spaceName !== targetRoute.spaceName
        ) {
          rt.inlineFeedback = {
            tone: 'danger',
            text: `Code came from ${pending.candidate.spaceLabel} instead of ${targetRoute?.spaceLabel ?? 'the selected Space'}. Existing access was kept unchanged.`
          }
          return commitLive(rt)
        }
      }
    }
    const res = await rt.pairing.confirm(input.approve, st.connection.appDisplayName)
    if (!res.ok) {
      if (!rt.pairing.isActive() && st.connection.desiredState === 'paused') {
        await rt.engine.stopAll()
      }
      rt.inlineFeedback = res.error
        ? { tone: 'danger', text: res.error }
        : { tone: 'neutral', text: 'Pairing rejected. New code ready.' }
      return commitLive(rt)
    }
    rt.failedPairing = null

    const bot = rt.bots.find((b) => b.id === res.targetBotId)
    if (!bot) {
      if (st.connection.desiredState === 'paused') {
        await rt.engine.stopAll()
      }
      rt.inlineFeedback = {
        tone: 'danger',
        text: 'Selected bot is no longer available. Refresh bots and pair again.'
      }
      return commitLive(rt)
    }
    if (res.intent === 'add-person') {
      let outcomeMsg = ''
      let matched = true
      const { state: afterAdd } = await rt.store.update((s) => {
        if (s.connection?.consolePending) {
          delete s.connection.consolePending
          delete s.connection.consoleUrl
          delete s.connection.consoleItems
        }
        const targetRoute = s.routes.find(
          (r) =>
            (res.targetRouteId ? r.id === res.targetRouteId : r.spaceName === res.candidate.spaceName) &&
            r.botId === res.targetBotId &&
            r.mode === 'space'
        )
        if (
          !targetRoute ||
          res.candidate.spaceType !== 'SPACE' ||
          res.candidate.spaceName !== targetRoute.spaceName
        ) {
          matched = false
          return
        }
        const alreadyListed = targetRoute.allowedUsers.some((u) => u.id === res.candidate.senderId)
        if (!alreadyListed) {
          targetRoute.allowedUsers.push({
            id: res.candidate.senderId,
            name: res.candidate.senderName,
            email: res.candidate.senderEmail,
            isOwner: resolvePairingIsOwner(
              s.routes,
              s.connection?.operatorAccount ?? rt.account,
              res.candidate.senderId,
              res.candidate.senderEmail
            )
          })
          outcomeMsg = `Added ${res.candidate.senderName} to ${targetRoute.spaceLabel}`
        } else {
          outcomeMsg = `${res.candidate.senderName} already has access to ${targetRoute.spaceLabel}`
        }
      })
      if (afterAdd.connection?.desiredState === 'paused') {
        await rt.engine.stopAll()
      }
      rt.inlineFeedback = matched
        ? { tone: 'success', text: outcomeMsg }
        : {
            tone: 'danger',
            text: 'Destination mismatch. Existing Space access was kept unchanged.'
          }
      return commitLive(rt)
    }
    const route: StoredRoute = {
      id: `route-${nowMs()}`,
      connectionId: st.connection.id,
      mode: res.candidate.spaceType === 'DIRECT_MESSAGE' ? 'dm' : 'space',
      spaceName: res.candidate.spaceName,
      spaceLabel:
        res.candidate.spaceType === 'DIRECT_MESSAGE'
          ? `Direct message · ${res.candidate.senderName}`
          : res.candidate.spaceLabel,
      botId: bot.id,
      botName: bot.name,
      botAgent: rt.botAgents.get(bot.id) ?? 'codex',
      environment: bot.environment,
      hostLabel: bot.hostLabel,
      hostOnline: bot.online,
      allowedUsers: [
        {
          id: res.candidate.senderId,
          name: res.candidate.senderName,
          email: res.candidate.senderEmail,
          isOwner: resolvePairingIsOwner(
            st.routes,
            st.connection.operatorAccount ?? rt.account,
            res.candidate.senderId,
            res.candidate.senderEmail
          )
        }
      ]
    }
    const verifiedConn: StoredConnection = {
      ...st.connection,
      consolePending: undefined,
      consoleUrl: undefined,
      consoleItems: undefined,
      lastPullAt: nowMs(),
      lastEventAt: nowMs()
    }
    let startedLive = false
    try {
      await rt.engine.startForConnection(verifiedConn)
      startedLive = true
    } catch (err) {
      rt.orca.log(
        `post-pairing listener start failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
    await rt.store.update((s) => {
      const replacedRouteIds = new Set(
        s.routes.filter((r) => r.spaceName === route.spaceName).map((r) => r.id)
      )
      invalidateRoutesInState(s, replacedRouteIds, new Set([route.spaceName]), nowMs())
      s.routes = [...s.routes.filter((r) => r.spaceName !== route.spaceName), route]
      if (s.connection) {
        delete s.connection.consolePending
        delete s.connection.consoleUrl
        delete s.connection.consoleItems
        if (startedLive) s.connection.desiredState = 'running'
        s.connection.lastPullAt = nowMs()
        s.connection.lastEventAt = nowMs()
      }
      if (s.provisionJob?.status === 'needs-console') {
        s.provisionJob = null
      }
    })
    if (startedLive) {
      rt.outbox.start()
      rt.inlineFeedback = { tone: 'success', text: 'Test reply verified · Connected' }
    } else {
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'Pairing verified, but the listener could not start. Check credentials and toggle Live.'
      }
    }
    return commitLive(rt)
  })

  orca.panels.handle('ui.toggleListener', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      if (input.active && cur.connection?.consolePending) {
        return commitPreviewSnapshot(orca, {
          ...cur,
          inlineFeedback: {
            tone: 'warning',
            text: 'Complete and verify the Google Cloud Console Chat app setup before going Live.'
          }
        })
      }
      if (
        input.active &&
        cur.importState?.source === 'himmes' &&
        cur.importState.himmesStrategy === 'takeover' &&
        !cur.importState.takeoverConfirmed
      ) {
        return commitPreviewSnapshot(orca, {
          ...cur,
          inlineFeedback: {
            tone: 'warning',
            text: 'Confirm the himmes listener is stopped before resuming.'
          }
        })
      }
      const hasOfflineRoute = cur.routes.some((r) => !r.hostOnline)
      return commitPreviewSnapshot(orca, {
        ...cur,
        status: input.active ? (hasOfflineRoute ? 'reconnecting' : 'connected') : 'paused',
        importState: input.active ? null : cur.importState,
        connection: cur.connection
          ? {
              ...cur.connection,
              desiredState: input.active ? 'running' : 'paused',
              capabilities: {
                ...cur.connection.capabilities,
                replies: input.active ? 'active' : 'paused'
              }
            }
          : null,
        inlineFeedback: {
          tone: input.active ? 'success' : 'neutral',
          text: input.active ? 'Listener active' : 'Listener paused'
        }
      })
    }

    const rt = await ensureLiveRuntime(orca)
    const st = await rt.store.load()
    if (!st.connection) return commitLive(rt)

    if (!input.active) {
      await rt.store.update((s) => {
        if (s.connection) s.connection.desiredState = 'paused'
      })
      rt.outbox.stop()
      await rt.engine.stopAll()
      rt.outageNotified = false
      rt.inlineFeedback = { tone: 'neutral', text: 'Listener paused' }
      return commitLive(rt)
    }

    if (st.connection.consolePending) {
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'Complete and verify the Google Cloud Console Chat app setup (or finish pairing) before going Live.'
      }
      return commitLive(rt)
    }

    if (
      st.importState?.source === 'himmes' &&
      st.importState.himmesStrategy === 'takeover' &&
      !st.importState.takeoverConfirmed
    ) {
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'Confirm the himmes listener is stopped before resuming.'
      }
      return commitLive(rt)
    }

    let nextSubscription = st.connection.subscription
    let nextTopic = st.connection.topic
    let nextRuntimeSaEmail = st.connection.runtimeSaEmail
    let nextOperatorAccount = st.connection.operatorAccount
    let dropEmptyHimmesSpace: string | null = null

    try {
      if (st.importState?.source === 'himmes' && st.importState.himmesDetected) {
        if (st.importState.himmesStrategy === 'coexist') {
          if (!rt.account) {
            rt.inlineFeedback = {
              tone: 'warning',
              text: 'Sign in to Google Cloud to create the coexistence subscription.'
            }
            return commitLive(rt)
          }
          if (st.connection.authMode === 'keyless') {
            nextRuntimeSaEmail = await rt.gcloud.ensureRuntimeServiceAccount(
              st.connection.projectId,
              rt.account,
              extractSaName(st.connection.runtimeSaEmail)
            )
          }
          const topic = await rt.gcloud.resolveSubscriptionTopic(
            st.connection.projectId,
            st.importState.himmesDetected.subscription,
            rt.account
          )
          nextTopic = topic
          nextSubscription = await rt.gcloud.createCoexistSubscription({
            projectId: st.connection.projectId,
            topic,
            subscriptionId: 'orca-gchat-coexist-sub',
            subscriberSaEmail: nextRuntimeSaEmail,
            account: rt.account
          })
          if (st.connection.authMode === 'keyless') {
            const ready = await ensureKeylessReady(rt, {
              ...st.connection,
              topic: nextTopic,
              subscription: nextSubscription,
              runtimeSaEmail: nextRuntimeSaEmail
            })
            nextOperatorAccount = ready.operatorAccount
            nextRuntimeSaEmail = ready.runtimeSaEmail
          }
          dropEmptyHimmesSpace = st.importState.himmesDetected.space
        } else if (
          st.importState.himmesStrategy === 'takeover' &&
          st.connection.authMode === 'keyless'
        ) {
          const ready = await ensureKeylessReady(rt, st.connection)
          nextOperatorAccount = ready.operatorAccount
          nextRuntimeSaEmail = ready.runtimeSaEmail
        }
      }

      const candidateConn: StoredConnection = {
        ...st.connection,
        topic: nextTopic,
        subscription: nextSubscription,
        runtimeSaEmail: nextRuntimeSaEmail,
        operatorAccount: nextOperatorAccount
      }

      // Only persist desiredState = 'running' AFTER startForConnection succeeds.
      await rt.engine.startForConnection(candidateConn)
      await rt.store.update((s) => {
        if (!s.connection) return
        s.connection.topic = nextTopic
        s.connection.subscription = nextSubscription
        s.connection.runtimeSaEmail = nextRuntimeSaEmail
        s.connection.operatorAccount = nextOperatorAccount
        s.connection.desiredState = 'running'
        if (nextOperatorAccount) {
          s.preferredOperatorAccount = nextOperatorAccount
        }
        if (dropEmptyHimmesSpace) {
          const removedIds = new Set(
            s.routes
              .filter((r) => r.spaceName === dropEmptyHimmesSpace && r.allowedUsers.length === 0)
              .map((r) => r.id)
          )
          if (removedIds.size > 0) {
            s.routes = s.routes.filter((r) => !removedIds.has(r.id))
            invalidateRoutesInState(s, removedIds, new Set([dropEmptyHimmesSpace]), nowMs())
          }
        }
        s.importState = null
      })
      rt.lastHealth = null
      rt.outbox.start()
      rt.inlineFeedback = { tone: 'success', text: 'Listener active' }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (isReauthError(err)) {
        markPreflightSignedOut(rt, msg)
      }
      rt.inlineFeedback = { tone: 'danger', text: msg }
    }
    return commitLive(rt)
  })

  orca.panels.handle('ui.runCheck', async () => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      const checkedAt = nowMs()
      const failedItems = cur.health?.items.filter((i) => i.status !== 'pass') ?? []
      if (failedItems.length > 0 && cur.status === 'error') {
        return commitPreviewSnapshot(orca, {
          ...cur,
          health: { checkedAt, allPassed: false, items: cur.health?.items ?? [] },
          inlineFeedback: null
        })
      }
      if (cur.routes.some((r) => !r.hostOnline)) {
        return commitPreviewSnapshot(orca, {
          ...cur,
          health: { checkedAt, allPassed: false, items: cur.health?.items ?? [] },
          inlineFeedback: null
        })
      }
      return commitPreviewSnapshot(orca, {
        ...cur,
        connection: cur.connection ? { ...cur.connection, lastPullAt: checkedAt } : null,
        health: {
          checkedAt,
          allPassed: true,
          items: [
            { id: 'orca', label: 'Orca CLI & bots', status: 'pass', detail: 'Reachable.' },
            { id: 'auth', label: 'Google credentials', status: 'pass', detail: 'Token valid.' },
            { id: 'pubsub', label: 'Event stream permission', status: 'pass', detail: 'Consume granted.' },
            { id: 'loop', label: 'Listener loop', status: 'pass', detail: 'Healthy pull just now.' },
            { id: 'membership', label: 'Chat membership', status: 'pass', detail: `${cur.routes.length} conversation(s) verified.` }
          ]
        },
        inlineFeedback: { tone: 'success', text: 'All checks passed' }
      })
    }
    const rt = await ensureLiveRuntime(orca)
    return runLiveCheck(rt)
  })

  orca.panels.handle('ui.healthFix', async (input) => {
    if (await isScenarioMode(orca)) {
      return readUiSnapshot(orca)
    }
    const rt = await ensureLiveRuntime(orca)
    if (input.action === 'signin') {
      const res = await runInteractiveSignIn(rt, { refreshProjectsAndPreflight: false })
      if (!res.ok) return res.snapshot
      return runLiveCheck(rt)
    }
    if (input.action === 'switch-keyless') {
      const st = await rt.store.load()
      if (!st.connection) return commitLive(rt)
      try {
        const ready = await ensureKeylessReady(rt, st.connection)
        const { state: updated } = await rt.store.update((s) => {
          if (!s.connection) return
          s.connection.authMode = 'keyless'
          s.connection.operatorAccount = ready.operatorAccount
          s.connection.runtimeSaEmail = ready.runtimeSaEmail
          s.preferredOperatorAccount = ready.operatorAccount
        })
        rt.saKeyPresent = false
        rt.tokenProviders.clear()
        rt.engine.invalidateTransport()
        if (
          updated.connection &&
          updated.connection.desiredState === 'running' &&
          !updated.connection.consolePending &&
          !isHimmesUnresolved(updated.importState)
        ) {
          await rt.engine.stopAll()
          await rt.engine.startForConnection(updated.connection)
          rt.outbox.start()
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (isReauthError(err)) markPreflightSignedOut(rt, msg)
        rt.inlineFeedback = { tone: 'danger', text: msg }
        return commitLive(rt)
      }
      return runLiveCheck(rt)
    }
    if (input.action === 'replace-key') {
      const st = await rt.store.load()
      const conn = st.connection
      if (!conn) return commitLive(rt)
      const account = rt.account ?? conn.operatorAccount
      if (!account) {
        rt.inlineFeedback = {
          tone: 'warning',
          text: 'Sign in to Google Cloud before replacing the service account key.'
        }
        return commitLive(rt)
      }
      try {
        const replaced = await rt.provisioner.replaceServiceAccountKey({
          connectionId: conn.id,
          projectId: conn.projectId,
          runtimeSaEmail: conn.runtimeSaEmail,
          account,
          secrets: orca.secrets,
          oldKeyId: conn.keyId,
          oldKeyOwnedByPlugin: conn.keyOwnedByPlugin
        })
        const { state: updated } = await rt.store.update((s) => {
          if (!s.connection) return
          s.connection.authMode = 'sa-key'
          s.connection.keyId = replaced.keyId
          s.connection.keyOwnedByPlugin = true
          s.connection.operatorAccount = account
        })
        rt.saKeyPresent = true
        rt.tokenProviders.clear()
        rt.engine.invalidateTransport()
        if (
          updated.connection &&
          updated.connection.desiredState === 'running' &&
          !updated.connection.consolePending &&
          !isHimmesUnresolved(updated.importState)
        ) {
          await rt.engine.stopAll()
          await rt.engine.startForConnection(updated.connection)
          rt.outbox.start()
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (isReauthError(err)) markPreflightSignedOut(rt, msg)
        rt.inlineFeedback = { tone: 'danger', text: msg }
        return commitLive(rt)
      }
      return runLiveCheck(rt)
    }
    if (input.action === 'restart-listener') {
      const st = await rt.store.load()
      const conn = st.connection
      if (!conn) return commitLive(rt)
      if (conn.consolePending) {
        rt.inlineFeedback = {
          tone: 'warning',
          text: 'Complete and verify the Google Cloud Console Chat app setup before starting the listener.'
        }
        return commitLive(rt)
      }
      if (isHimmesUnresolved(st.importState)) {
        rt.inlineFeedback = {
          tone: 'warning',
          text: 'Resolve the paused himmes import in Connection settings first.'
        }
        return commitLive(rt)
      }
      try {
        rt.outbox.stop()
        await rt.engine.stopAll()
        rt.tokenProviders.delete(conn.id)
        rt.engine.invalidateTransport(conn.id)
        if (conn.desiredState === 'running') {
          await rt.engine.startForConnection(conn)
          rt.outbox.start()
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (isReauthError(err)) markPreflightSignedOut(rt, msg)
        rt.inlineFeedback = { tone: 'danger', text: msg }
        return commitLive(rt)
      }
      return runLiveCheck(rt)
    }
    if (input.action === 'retry-host') {
      await refreshDiscovery(rt)
      return runLiveCheck(rt)
    }
    if (input.action === 'run-probe') {
      await runRuntimeProbe(orca, true)
      return runLiveCheck(rt)
    }
    return runLiveCheck(rt)
  })

  orca.panels.handle('ui.supplyCredential', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      if (!cur.connection) return cur
      return commitPreviewSnapshot(orca, {
        ...cur,
        connection: {
          ...cur.connection,
          authMode: input.mode === 'keyless' ? 'keyless' : 'sa-key',
          credentialMissing: false
        },
        inlineFeedback: {
          tone: 'success',
          text:
            input.mode === 'keyless'
              ? 'Switched connection to keyless sign-in.'
              : 'Saved service account key in the secure credential store.'
        }
      })
    }
    const rt = await ensureLiveRuntime(orca)
    const st = await rt.store.load()
    const conn = st.connection
    if (!conn) {
      rt.inlineFeedback = { tone: 'warning', text: 'Configure a Google Chat connection first.' }
      return commitLive(rt)
    }
    rt.secretsProtection = (await detectSecretsProtection(orca)).status
    try {
      if (input.mode === 'create-key') {
        if (rt.secretsProtection !== 'os-keyring') {
          rt.inlineFeedback = {
            tone: 'danger',
            text: `Secure credential store is unavailable (${rt.secretsProtection}). Switch to keyless sign-in instead.`
          }
          return commitLive(rt)
        }
        const account = rt.account ?? conn.operatorAccount
        if (!account) {
          rt.inlineFeedback = {
            tone: 'warning',
            text: 'Sign in to Google Cloud before creating a service account key.'
          }
          return commitLive(rt)
        }
        const runtimeSaEmail = await rt.gcloud.ensureRuntimeServiceAccount(
          conn.projectId,
          account,
          extractSaName(conn.runtimeSaEmail)
        )
        const created = await rt.provisioner.replaceServiceAccountKey({
          connectionId: conn.id,
          projectId: conn.projectId,
          runtimeSaEmail,
          account,
          secrets: orca.secrets,
          oldKeyId: conn.keyId,
          oldKeyOwnedByPlugin: conn.keyOwnedByPlugin
        })
        const { state: updated } = await rt.store.update((s) => {
          if (!s.connection) return
          s.connection.authMode = 'sa-key'
          s.connection.runtimeSaEmail = runtimeSaEmail
          s.connection.operatorAccount = account
          s.connection.keyId = created.keyId
          s.connection.keyOwnedByPlugin = true
        })
        rt.tokenProviders.delete(conn.id)
        rt.engine.invalidateTransport(conn.id)
        rt.lastHealth = null
        rt.saKeyPresent = true
        if (
          updated.connection &&
          updated.connection.desiredState === 'running' &&
          !updated.connection.consolePending &&
          !isHimmesUnresolved(updated.importState)
        ) {
          await rt.engine.stopAll()
          await rt.engine.startForConnection(updated.connection)
          rt.outbox.start()
        }
        rt.inlineFeedback = {
          tone: 'success',
          text: 'Created and saved service account key in the secure credential store.'
        }
      } else if (input.mode === 'key-file') {
        if (rt.secretsProtection !== 'os-keyring') {
          rt.inlineFeedback = {
            tone: 'danger',
            text: `Secure credential store is unavailable (${rt.secretsProtection}). Switch to keyless sign-in instead.`
          }
          return commitLive(rt)
        }
        const rawPath = input.keyFilePath?.trim() ?? ''
        if (!rawPath) {
          rt.inlineFeedback = {
            tone: 'warning',
            text: 'Enter the local path to a service account key JSON file.'
          }
          return commitLive(rt)
        }
        const keyFile = await loadLocalConfigFile(rawPath)
        const validated = validateServiceAccountKeyJson(keyFile.content)
        if (validated.project_id !== conn.projectId) {
          throw new Error(
            `Service account key belongs to project "${validated.project_id}", expected "${conn.projectId}".`
          )
        }
        const validator = new SaKeyTokenProvider({
          key: validated,
          fetchImpl: rt.gcloud.fetchImpl,
          now: nowMs
        })
        await validator.getAccessToken(PUBSUB_SCOPE)
        await orca.secrets.set(saSecretKey(conn.id), keyFile.content)
        const { state: updated } = await rt.store.update((s) => {
          if (!s.connection) return
          s.connection.authMode = 'sa-key'
          s.connection.runtimeSaEmail = validated.client_email
          s.connection.keyId = validated.private_key_id
          s.connection.keyOwnedByPlugin = false
        })
        rt.tokenProviders.delete(conn.id)
        rt.engine.invalidateTransport(conn.id)
        rt.lastHealth = null
        rt.saKeyPresent = true
        if (
          updated.connection &&
          updated.connection.desiredState === 'running' &&
          !updated.connection.consolePending &&
          !isHimmesUnresolved(updated.importState)
        ) {
          await rt.engine.stopAll()
          await rt.engine.startForConnection(updated.connection)
          rt.outbox.start()
        }
        rt.inlineFeedback = {
          tone: 'success',
          text: 'Verified and saved service account key in the secure credential store.'
        }
      } else {
        const ready = await ensureKeylessReady(rt, conn)
        const { state: updated } = await rt.store.update((s) => {
          if (!s.connection) return
          s.connection.authMode = 'keyless'
          s.connection.operatorAccount = ready.operatorAccount
          s.connection.runtimeSaEmail = ready.runtimeSaEmail
          s.preferredOperatorAccount = ready.operatorAccount
        })
        rt.tokenProviders.delete(conn.id)
        rt.engine.invalidateTransport(conn.id)
        rt.lastHealth = null
        rt.saKeyPresent = false
        if (
          updated.connection &&
          updated.connection.desiredState === 'running' &&
          !updated.connection.consolePending &&
          !isHimmesUnresolved(updated.importState)
        ) {
          await rt.engine.stopAll()
          await rt.engine.startForConnection(updated.connection)
          rt.outbox.start()
        }
        rt.inlineFeedback = {
          tone: 'success',
          text: 'Switched connection to keyless sign-in.'
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (isReauthError(err)) markPreflightSignedOut(rt, msg)
      rt.inlineFeedback = { tone: 'danger', text: msg }
    }
    return commitLive(rt)
  })

  orca.panels.handle('ui.verifyConsoleSetup', async () => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      if (!cur.connection) return cur
      return commitPreviewSnapshot(orca, {
        ...cur,
        provisionJob: cur.provisionJob?.status === 'needs-console' ? null : cur.provisionJob,
        connection: {
          ...cur.connection,
          consolePending: false,
          consoleUrl: undefined,
          consoleItems: undefined
        },
        inlineFeedback: {
          tone: 'success',
          text: 'Google Cloud Console Chat app configuration verified.'
        }
      })
    }
    const rt = await ensureLiveRuntime(orca)
    const st = await rt.store.load()
    const conn = st.connection
    if (!conn) {
      rt.inlineFeedback = { tone: 'warning', text: 'Configure a Google Chat connection first.' }
      return commitLive(rt)
    }
    const account = rt.account ?? conn.operatorAccount
    if (!account) {
      rt.inlineFeedback = {
        tone: 'warning',
        text: 'Sign in to Google Cloud to verify your Console Chat app configuration.'
      }
      return commitLive(rt)
    }
    try {
      const token = await rt.gcloud.getOperatorAccessToken(account)
      const cfg = await rt.gcloud.readChatAppConfig(conn.projectNumber, conn.projectId, token)
      if (cfg.state === 'auth-error') {
        const msg = cfg.error ?? 'Google Cloud session expired. Sign in again to continue.'
        markPreflightSignedOut(rt, msg)
        rt.inlineFeedback = { tone: 'danger', text: msg }
        return commitLive(rt)
      }
      if (cfg.state === 'existing' && cfg.rawTopic === conn.topic) {
        await rt.store.update((s) => {
          if (!s.connection) return
          delete s.connection.consolePending
          delete s.connection.consoleUrl
          delete s.connection.consoleItems
          if (cfg.markupSyntax) s.connection.markupSyntax = cfg.markupSyntax
          if (s.provisionJob?.status === 'needs-console') {
            s.provisionJob = null
          }
        })
        rt.inlineFeedback = {
          tone: 'success',
          text: 'Google Cloud Console Chat app configuration verified.'
        }
        return commitLive(rt)
      }
      if (cfg.state === 'existing') {
        rt.inlineFeedback = {
          tone: 'warning',
          text: `Chat app in Cloud Console points to "${cfg.rawTopic ?? 'none'}", expected "${conn.topic}". Update the Pub/Sub topic and verify again.`
        }
      } else if (cfg.state === 'empty') {
        rt.inlineFeedback = {
          tone: 'warning',
          text: 'Chat app configuration was not found in Google Cloud Console yet. Save it in Cloud Console and verify again.'
        }
      } else {
        rt.inlineFeedback = {
          tone: 'warning',
          text: `Could not verify Chat app configuration in Cloud Console${cfg.error ? `: ${cfg.error}` : '.'}`
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (isReauthError(err)) markPreflightSignedOut(rt, msg)
      rt.inlineFeedback = { tone: 'danger', text: msg }
    }
    return commitLive(rt)
  })

  orca.panels.handle('ui.removeRoute', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      return commitPreviewSnapshot(orca, {
        ...cur,
        routes: cur.routes.filter((r) => r.id !== input.routeId),
        inlineFeedback: null
      })
    }
    const rt = await ensureLiveRuntime(orca)
    await rt.store.update((s) => {
      const removed = s.routes.find((r) => r.id === input.routeId)
      s.routes = s.routes.filter((r) => r.id !== input.routeId)
      invalidateRoutesInState(
        s,
        new Set([input.routeId]),
        removed ? new Set([removed.spaceName]) : new Set(),
        nowMs()
      )
    })
    return commitLive(rt)
  })

  orca.panels.handle('ui.restoreRoute', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      if (cur.routes.some((r) => r.id === input.route.id)) return cur
      const routes = [...cur.routes]
      const idx =
        typeof input.index === 'number' && input.index >= 0 && input.index <= routes.length
          ? input.index
          : routes.length
      routes.splice(idx, 0, input.route)
      return commitPreviewSnapshot(orca, {
        ...cur,
        routes,
        inlineFeedback: { tone: 'neutral', text: `Restored ${input.route.spaceLabel}` }
      })
    }
    const rt = await ensureLiveRuntime(orca)
    await rt.store.update((s) => {
      if (s.routes.some((r) => r.id === input.route.id) || !s.connection) return
      const restored: StoredRoute = { ...input.route, connectionId: s.connection.id }
      const idx =
        typeof input.index === 'number' && input.index >= 0 && input.index <= s.routes.length
          ? input.index
          : s.routes.length
      s.routes.splice(idx, 0, restored)
    })
    rt.inlineFeedback = { tone: 'neutral', text: `Restored ${input.route.spaceLabel}` }
    return commitLive(rt)
  })

  orca.panels.handle('ui.reassignRouteBot', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      const bot = cur.bots.find((b) => b.id === input.botId)
      if (!bot) {
        return commitPreviewSnapshot(orca, {
          ...cur,
          inlineFeedback: { tone: 'danger', text: 'Target bot is no longer available.' }
        })
      }
      return commitPreviewSnapshot(orca, {
        ...cur,
        routes: cur.routes.map((r) =>
          r.id === input.routeId
            ? {
                ...r,
                botId: bot.id,
                botName: bot.name,
                environment: bot.environment,
                hostLabel: bot.hostLabel,
                hostOnline: bot.online
              }
            : r
        ),
        inlineFeedback: { tone: 'success', text: `Routed to ${bot.name}` }
      })
    }
    const rt = await ensureLiveRuntime(orca)
    const bot = rt.bots.find((b) => b.id === input.botId)
    if (!bot) {
      rt.inlineFeedback = { tone: 'danger', text: 'Target bot is no longer available.' }
      return commitLive(rt)
    }
    await rt.store.update((s) => {
      const r = s.routes.find((item) => item.id === input.routeId)
      if (!r) return
      const changed = r.botId !== bot.id || r.environment !== bot.environment
      r.botId = bot.id
      r.botName = bot.name
      r.botAgent = rt.botAgents.get(bot.id) ?? r.botAgent
      r.environment = bot.environment
      r.hostLabel = bot.hostLabel
      r.hostOnline = bot.online
      r.folderId = null
      if (changed) {
        invalidateRoutesInState(s, new Set([r.id]), new Set([r.spaceName]), nowMs())
      }
    })
    rt.inlineFeedback = { tone: 'success', text: `Routed to ${bot.name}` }
    return commitLive(rt)
  })

  orca.panels.handle('ui.removeAllowedUser', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      return commitPreviewSnapshot(orca, {
        ...cur,
        routes: cur.routes.map((r) =>
          r.id === input.routeId
            ? {
                ...r,
                allowedUsers: r.allowedUsers.filter((u) => u.id !== input.userId || u.isOwner)
              }
            : r
        ),
        inlineFeedback: null
      })
    }
    const rt = await ensureLiveRuntime(orca)
    await rt.store.update((s) => {
      const r = s.routes.find((item) => item.id === input.routeId)
      if (!r) return
      r.allowedUsers = r.allowedUsers.filter((u) => u.id !== input.userId || u.isOwner)
    })
    return commitLive(rt)
  })

  orca.panels.handle('ui.restoreAllowedUser', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      return commitPreviewSnapshot(orca, {
        ...cur,
        routes: cur.routes.map((r) => {
          if (r.id !== input.routeId) return r
          if (r.allowedUsers.some((u) => u.id === input.user.id)) return r
          const users = [...r.allowedUsers]
          const idx =
            typeof input.index === 'number' && input.index >= 0 && input.index <= users.length
              ? input.index
              : users.length
          users.splice(idx, 0, input.user)
          return { ...r, allowedUsers: users }
        }),
        inlineFeedback: { tone: 'neutral', text: `Restored ${input.user.name}` }
      })
    }
    const rt = await ensureLiveRuntime(orca)
    await rt.store.update((s) => {
      const r = s.routes.find((item) => item.id === input.routeId)
      if (!r || r.allowedUsers.some((u) => u.id === input.user.id)) return
      const idx =
        typeof input.index === 'number' && input.index >= 0 && input.index <= r.allowedUsers.length
          ? input.index
          : r.allowedUsers.length
      r.allowedUsers.splice(idx, 0, input.user)
    })
    rt.inlineFeedback = { tone: 'neutral', text: `Restored ${input.user.name}` }
    return commitLive(rt)
  })

  orca.panels.handle('ui.setHimmesStrategy', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      if (!cur.importState) return cur
      const himmesSpace = cur.importState.himmesDetected?.space
      const routes =
        input.strategy === 'coexist' && himmesSpace
          ? cur.routes.filter((r) => !(r.spaceName === himmesSpace && r.allowedUsers.length === 0))
          : cur.routes
      return commitPreviewSnapshot(orca, {
        ...cur,
        routes,
        importState: {
          ...cur.importState,
          himmesStrategy: input.strategy,
          takeoverConfirmed: input.strategy === 'takeover' ? Boolean(input.takeoverConfirmed) : false
        },
        inlineFeedback: null
      })
    }
    const rt = await ensureLiveRuntime(orca)
    try {
      await rt.store.update((s) => {
        if (!s.importState) return
        s.importState.himmesStrategy = input.strategy
        s.importState.takeoverConfirmed =
          input.strategy === 'takeover' ? Boolean(input.takeoverConfirmed) : false
        if (input.strategy === 'coexist' && s.importState.himmesDetected) {
          const himmesSpace = s.importState.himmesDetected.space
          const removedIds = new Set(
            s.routes
              .filter((r) => r.spaceName === himmesSpace && r.allowedUsers.length === 0)
              .map((r) => r.id)
          )
          if (removedIds.size > 0) {
            s.routes = s.routes.filter((r) => !removedIds.has(r.id))
            invalidateRoutesInState(s, removedIds, new Set([himmesSpace]), nowMs())
          }
        }
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (isReauthError(err)) markPreflightSignedOut(rt, msg)
      rt.inlineFeedback = { tone: 'danger', text: msg }
    }
    return commitLive(rt)
  })

  orca.panels.handle('ui.importConfig', async (input) => {
    if (await isScenarioMode(orca)) {
      return readUiSnapshot(orca)
    }
    const rt = await ensureLiveRuntime(orca)
    rt.secretsProtection = (await detectSecretsProtection(orca)).status
    const file = await loadLocalConfigFile(input.filePath)
    if (file.kind === 'profile') {
      const profile = parseSetupProfile(file.content, nowMs())
      const connId = `conn-${profile.projectId}`
      let importedKeyId: string | undefined
      let keyOwnedByPlugin: boolean | undefined
      let runtimeSaEmail = profile.runtimeSaEmail
      let operatorAccount = rt.account
      let feedback: ConnectorUiSnapshot['inlineFeedback'] = {
        tone: 'success',
        text: 'Imported setup profile paused. Pair a conversation to verify.'
      }

      if (profile.authMode === 'sa-key') {
        const keyPath = input.keyFilePath?.trim() ?? ''
        if (keyPath && rt.secretsProtection === 'os-keyring') {
          const keyFile = await loadLocalConfigFile(keyPath)
          const validated = validateServiceAccountKeyJson(keyFile.content)
          if (validated.project_id !== profile.projectId) {
            throw new Error(
              `Service account key belongs to project "${validated.project_id}", expected "${profile.projectId}".`
            )
          }
          const validator = new SaKeyTokenProvider({
            key: validated,
            fetchImpl: rt.gcloud.fetchImpl,
            now: nowMs
          })
          await validator.getAccessToken(PUBSUB_SCOPE)
          await orca.secrets.set(saSecretKey(connId), keyFile.content)
          importedKeyId = validated.private_key_id
          keyOwnedByPlugin = false
          runtimeSaEmail = validated.client_email
        }
      }

      const conn: StoredConnection = {
        id: connId,
        appDisplayName: profile.appDisplayName,
        projectId: profile.projectId,
        projectNumber: profile.projectNumber,
        topic: profile.topic,
        subscription: profile.subscription,
        authMode: profile.authMode,
        markupSyntax: profile.markupSyntax,
        runtimeSaEmail,
        operatorAccount,
        ...(importedKeyId ? { keyId: importedKeyId, keyOwnedByPlugin } : {}),
        hostMachineLabel: 'this device',
        desiredState: 'paused',
        lastPullAt: null,
        lastEventAt: null,
        totalTurnsCompleted: 0,
        proactiveReady: true
      }

      if (profile.authMode === 'keyless') {
        try {
          const ready = await ensureKeylessReady(rt, conn)
          conn.operatorAccount = ready.operatorAccount
          conn.runtimeSaEmail = ready.runtimeSaEmail
          operatorAccount = ready.operatorAccount
          feedback = {
            tone: 'success',
            text: 'Imported keyless setup profile paused. Credentials verified — pair a conversation to continue.'
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (isReauthError(err)) markPreflightSignedOut(rt, msg)
          feedback = {
            tone: 'warning',
            text: `Imported setup profile paused, but keyless credential setup did not complete: ${msg}`
          }
        }
      }

      await rt.store.update((s) => {
        s.connection = conn
        if (operatorAccount) s.preferredOperatorAccount = operatorAccount
        s.importState = {
          source: 'profile',
          filePath: file.resolvedPath,
          himmesStrategy: 'coexist',
          takeoverConfirmed: false
        }
      })
      rt.tokenProviders.delete(conn.id)
      rt.engine.invalidateTransport(conn.id)
      await refreshSaKeyPresent(rt, conn)

      if (profile.authMode === 'sa-key' && !rt.saKeyPresent) {
        feedback = {
          tone: 'warning',
          text: 'Imported setup profile paused, but no service account key is stored in the secure credential store. Create a key, choose a key file, or switch to keyless sign-in before pairing.'
        }
      }

      rt.inlineFeedback = feedback
      return commitLive(rt)
    }

    // Paused himmes [chat] TOML import (never touches original config.toml or webhooks).
    const himmes = parseHimmesChatToml(file.content)
    const subPath = himmes.subscription.startsWith('projects/')
      ? himmes.subscription
      : `projects/${himmes.project}/subscriptions/${himmes.subscription}`
    const connId = `conn-${himmes.project}`
    let importedSaEmail = `${DEFAULT_SA_NAME}@${himmes.project}.iam.gserviceaccount.com`
    let authMode: AuthMode = 'keyless'
    let importedKeyId: string | undefined
    let keySkipReason: string | null = null

    const keyCandidate = (input.keyFilePath || himmes.saKeyPath).trim()
    if (keyCandidate) {
      if (rt.secretsProtection !== 'os-keyring') {
        keySkipReason = `Key file "${keyCandidate}" was not imported because the secure credential store is unavailable (${rt.secretsProtection}); falling back to keyless sign-in.`
      } else {
        let keyFileContent: string | null = null
        try {
          const keyFile = await loadLocalConfigFile(keyCandidate)
          keyFileContent = keyFile.content
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code
          const errMsg = err instanceof Error ? err.message : String(err)
          if (code === 'ENOENT') {
            keySkipReason = `Key file "${keyCandidate}" is missing; falling back to keyless sign-in.`
          } else if (code === 'EACCES' || code === 'EPERM') {
            keySkipReason = `Key file "${keyCandidate}" is unreadable (permission denied); falling back to keyless sign-in.`
          } else {
            keySkipReason = `Key file "${keyCandidate}" could not be read (${errMsg}); falling back to keyless sign-in.`
          }
        }
        if (keyFileContent !== null) {
          try {
            const validated = validateServiceAccountKeyJson(keyFileContent)
            if (validated.project_id !== himmes.project) {
              keySkipReason = `Key file "${keyCandidate}" belongs to project "${validated.project_id}" instead of himmes project "${himmes.project}" (project_id mismatch); falling back to keyless sign-in.`
            } else {
              await orca.secrets.set(saSecretKey(connId), keyFileContent)
              importedSaEmail = validated.client_email
              importedKeyId = validated.private_key_id
              authMode = 'sa-key'
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err)
            keySkipReason = `Key file "${keyCandidate}" is invalid JSON (${errMsg}); falling back to keyless sign-in.`
          }
        }
      }
    }

    const bot = rt.bots.find((b) => b.id === rt.selectedBotId) ?? rt.bots[0]
    const himmesConn: StoredConnection = {
      id: connId,
      appDisplayName: `@himmes (${himmes.project})`,
      projectId: himmes.project,
      projectNumber: '',
      topic: '',
      subscription: subPath,
      authMode,
      markupSyntax: 'MARKUP_SYNTAX_CHAT',
      runtimeSaEmail: importedSaEmail,
      operatorAccount: rt.account,
      ...(importedKeyId ? { keyId: importedKeyId, keyOwnedByPlugin: false } : {}),
      hostMachineLabel: 'this device',
      desiredState: 'paused',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: false
    }
    await rt.store.update((s) => {
      s.connection = himmesConn
      s.routes = bot
        ? [
            {
              id: `route-himmes-${nowMs()}`,
              connectionId: connId,
              mode: 'space',
              spaceName: himmes.space,
              spaceLabel: himmes.space,
              botId: bot.id,
              botName: bot.name,
              botAgent: rt.botAgents.get(bot.id) ?? 'codex',
              environment: bot.environment,
              hostLabel: bot.hostLabel,
              hostOnline: bot.online,
              allowedUsers: []
            }
          ]
        : []
      s.importState = {
        source: 'himmes',
        filePath: file.resolvedPath,
        himmesDetected: {
          project: himmes.project,
          subscription: himmes.subscription,
          space: himmes.space,
          listenerRunning: true
        },
        himmesStrategy: 'coexist',
        takeoverConfirmed: false
      }
    })
    rt.tokenProviders.delete(connId)
    rt.engine.invalidateTransport(connId)
    await refreshSaKeyPresent(rt, himmesConn)

    const feedbackNotes: string[] = []
    if (file.permissionWarning) feedbackNotes.push(file.permissionWarning)
    if (keySkipReason) feedbackNotes.push(keySkipReason)
    rt.inlineFeedback = {
      tone: 'warning',
      text:
        feedbackNotes.length > 0
          ? `Imported from himmes (paused). ${feedbackNotes.join(' ')} Choose Coexist or Take over.`
          : 'Imported from himmes (paused). Choose Coexist or Take over.'
    }
    return commitLive(rt)
  })

  orca.panels.handle('ui.exportProfile', async () => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      const conn = cur.connection
      if (!conn) throw new Error('No connection configured to export.')
      return {
        suggestedName: `orca-gchat-${conn.projectId}.json`,
        json: exportSetupProfile({
          id: conn.id,
          appDisplayName: conn.appDisplayName,
          projectId: conn.projectId,
          projectNumber: conn.projectNumber,
          topic: conn.topic,
          subscription: conn.subscription,
          authMode: conn.authMode,
          markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
          runtimeSaEmail: `${DEFAULT_SA_NAME}@${conn.projectId}.iam.gserviceaccount.com`,
          operatorAccount: cur.gcloudSignedInAccount,
          hostMachineLabel: conn.hostMachineLabel,
          desiredState: 'paused',
          lastPullAt: null,
          lastEventAt: null,
          totalTurnsCompleted: 0,
          proactiveReady: true
        })
      }
    }
    const rt = await ensureLiveRuntime(orca)
    const st = await rt.store.load()
    if (!st.connection) throw new Error('No connection configured to export.')
    return {
      suggestedName: `orca-gchat-${st.connection.projectId}.json`,
      json: exportSetupProfile(st.connection, nowMs())
    }
  })

  orca.panels.handle('ui.disconnect', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      const fresh = createDefaultSetupSnapshot(cur.lastProbe)
      return commitPreviewSnapshot(orca, {
        ...fresh,
        bots: cur.bots,
        projects: cur.projects,
        gcloudSignedInAccount: cur.gcloudSignedInAccount,
        selectedBotId: cur.bots[0]?.id ?? null,
        inlineFeedback: {
          tone: 'neutral',
          text: 'Disconnected locally. Google Cloud resources remain intact.'
        }
      })
    }
    const rt = await ensureLiveRuntime(orca)
    const st = await rt.store.load()
    const conn = st.connection
    rt.activeProvisionJobId = null
    rt.existingProvisionAbortController?.abort()
    rt.existingProvisionAbortController = null
    rt.provisioner.cancel()
    rt.pairing.cancel()
    rt.failedPairing = null
    rt.outbox.stop()
    await rt.engine.stopAll()

    let secretDeleteError: string | null = null
    let keyStatusNote = ''
    let keyRevokeFailed = false
    if (conn) {
      if (input?.revokeKey && conn.keyOwnedByPlugin && conn.keyId && conn.runtimeSaEmail) {
        const account = rt.account ?? conn.operatorAccount
        if (account) {
          const revoked = await rt.gcloud.deleteServiceAccountKey(
            conn.projectId,
            conn.runtimeSaEmail,
            conn.keyId,
            account
          )
          if (revoked) {
            keyStatusNote = `Service account key ${conn.keyId} revoked in GCP.`
          } else {
            keyRevokeFailed = true
            keyStatusNote = `Could not revoke service account key ${conn.keyId} in GCP (key remains active).`
          }
        } else {
          keyRevokeFailed = true
          keyStatusNote = `Could not revoke service account key ${conn.keyId} (not signed in to gcloud; key remains active).`
        }
      } else if (conn.keyId) {
        keyStatusNote = `Service account key ${conn.keyId} remains active in GCP.`
      }

      try {
        await orca.secrets.delete(saSecretKey(conn.id))
      } catch (err) {
        secretDeleteError = err instanceof Error ? err.message : String(err)
      }
      rt.tokenProviders.delete(conn.id)
      rt.engine.invalidateTransport(conn.id)
    }

    await rt.store.clearAllLocalState()
    rt.saKeyPresent = false
    rt.outageNotified = false
    rt.lastHealth = null

    if (conn) {
      const remainingParts: string[] = []
      if (conn.topic) remainingParts.push(`topic ${conn.topic}`)
      if (conn.subscription) remainingParts.push(`subscription ${conn.subscription}`)
      if (conn.runtimeSaEmail) remainingParts.push(`service account ${conn.runtimeSaEmail}`)
      const remainingText =
        remainingParts.length > 0
          ? `Remaining GCP resources: ${remainingParts.join(', ')}.`
          : 'Google Cloud resources remain intact.'
      const pieces = [
        secretDeleteError
          ? `Disconnected locally, but failed to delete credential from the secure credential store (${secretDeleteError}).`
          : 'Disconnected locally.',
        remainingText,
        ...(keyStatusNote ? [keyStatusNote] : [])
      ]
      rt.inlineFeedback = {
        tone: secretDeleteError || keyRevokeFailed ? 'warning' : 'neutral',
        text: pieces.join(' ')
      }
    } else {
      rt.inlineFeedback = {
        tone: 'neutral',
        text: 'Disconnected locally. Google Cloud resources remain intact.'
      }
    }
    return commitLive(rt)
  })

  orca.panels.handle('ui.loadScenario', async (input) => {
    if (!input.scenario) {
      activePreviewScenario = null
      previewState = null
      const restored = await readUiSnapshot(orca)
      await updateStatusBarForUi(orca, restored.status)
      orca.panels.post('ui.updated', restored)
      return restored
    }
    if (!isUiScenarioName(input.scenario)) {
      throw new Error(`Unknown UI scenario: ${String(input.scenario)}`)
    }
    activePreviewScenario = input.scenario
    const loaded = getScenarioSnapshot(input.scenario)
    const now = nowMs()
    if (loaded.pairing) loaded.pairing.expiresAt = now + 84_000
    if (loaded.connection && loaded.connection.lastPullAt !== null) {
      loaded.connection.lastPullAt = now - 12_000
    }
    previewState = loaded
    await updateStatusBarForUi(orca, previewState.status)
    orca.panels.post('ui.updated', previewState)
    return previewState
  })

  orca.commands.register('gchat.openPanel', () => {
    cachedNotice = 'Open the Google Chat panel from Orca right sidebar.'
    return cachedNotice
  })

  orca.commands.register('gchat.toggleListener', async () => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      if (!cur.connection) {
        cachedNotice = 'Listener setup is not complete yet.'
        return cachedNotice
      }
      const currentlyRunning = cur.connection.desiredState
        ? cur.connection.desiredState === 'running'
        : cur.status === 'connected' || cur.status === 'reconnecting'
      const nextActive = !currentlyRunning
      if (nextActive && isHimmesUnresolved(cur.importState)) {
        cachedNotice = 'Resolve the paused himmes import in Connection settings first.'
        return cachedNotice
      }
      const next = await commitPreviewSnapshot(orca, {
        ...cur,
        status: nextActive ? 'connected' : 'paused',
        connection: {
          ...cur.connection,
          desiredState: nextActive ? 'running' : 'paused',
          capabilities: {
            ...cur.connection.capabilities,
            replies: nextActive ? 'active' : 'paused'
          }
        }
      })
      cachedNotice = next.status === 'connected' ? 'Google Chat listener resumed.' : 'Google Chat listener paused.'
      return cachedNotice
    }
    const rt = await ensureLiveRuntime(orca)
    const st = await rt.store.load()
    if (!st.connection) {
      cachedNotice = 'Listener setup is not complete yet.'
      return cachedNotice
    }
    const nextActive = st.connection.desiredState !== 'running'
    if (nextActive && isHimmesUnresolved(st.importState)) {
      cachedNotice = 'Resolve the paused himmes import in Connection settings first.'
      return cachedNotice
    }
    if (nextActive && st.connection.consolePending) {
      cachedNotice = 'Complete and verify the Google Cloud Console Chat app setup before resuming.'
      return cachedNotice
    }
    if (nextActive) {
      try {
        await rt.engine.startForConnection(st.connection)
        await rt.store.update((s) => {
          if (s.connection) s.connection.desiredState = 'running'
        })
        rt.lastHealth = null
        rt.outbox.start()
        cachedNotice = 'Google Chat listener resumed.'
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (isReauthError(err)) markPreflightSignedOut(rt, msg)
        rt.inlineFeedback = { tone: 'danger', text: msg }
        cachedNotice = `Could not resume Google Chat listener: ${msg}`
      }
    } else {
      await rt.store.update((s) => {
        if (s.connection) s.connection.desiredState = 'paused'
      })
      rt.outbox.stop()
      await rt.engine.stopAll()
      rt.outageNotified = false
      cachedNotice = 'Google Chat listener paused.'
    }
    await commitLive(rt)
    return cachedNotice
  })

  orca.commands.register('gchat.runDoctor', async () => {
    if (await isScenarioMode(orca)) {
      const res = await runRuntimeProbe(orca, true)
      return `Node ${res.nodeVersion} · secrets=${res.secretsProtection} · orca=${res.orcaBin.resolved ?? 'missing'} · gcloud=${res.gcloudBin.resolved ?? 'missing'}`
    }
    const rt = await ensureLiveRuntime(orca)
    const snap = await runLiveCheck(rt)
    const fails = snap.health?.items.filter((i) => i.status !== 'pass').map((i) => i.label) ?? []
    return fails.length === 0 ? 'All 5 health checks passed.' : `Attention needed: ${fails.join(', ')}`
  })

  // Non-blocking background startup (strictly skipped in offline scenario check mode).
  void isScenarioMode(orca)
    .then(async (scenario) => {
      if (scenario) {
        const snap = getScenarioSnapshot(scenario)
        await updateStatusBarForUi(orca, snap.status)
        return
      }
      const rt = await ensureLiveRuntime(orca)
      const st = await rt.store.load()
      if (live !== rt) return
      await updateStatusBarForUi(
        orca,
        computeListenerStatus(
          st,
          false,
          null,
          st.connection ? rt.engine.getLoopTelemetry(st.connection.subscription) : null
        )
      )
      await refreshDiscovery(rt)
      if (live !== rt) return
      const freshState = await rt.store.load()
      if (
        freshState.connection &&
        freshState.connection.desiredState === 'running' &&
        !freshState.connection.consolePending &&
        !isHimmesUnresolved(freshState.importState)
      ) {
        let resumed = false
        try {
          await rt.engine.startForConnection(freshState.connection)
          resumed = true
        } catch (err) {
          orca.log(`auto-resume failed: ${err instanceof Error ? err.message : String(err)}`)
        }
        if (live !== rt) return
        if (resumed) {
          rt.outbox.start()
        }
      }
      rt.startupSettled = true
      await commitLive(rt)
    })
    .catch(() => {
      // Best-effort background startup.
    })
}

export async function deactivate(): Promise<void> {
  cachedNotice = null
  activePreviewScenario = null
  previewState = null
  livePromise = null
  if (live) {
    const rt = live
    live = null
    rt.activeProvisionJobId = null
    rt.loginAbortController?.abort()
    rt.loginAbortController = null
    rt.loginPromise = null
    rt.existingProvisionAbortController?.abort()
    rt.existingProvisionAbortController = null
    rt.provisioner.cancel()
    rt.pairing.cancel()
    rt.failedPairing = null
    rt.outbox.stop()
    await rt.engine.dispose().catch(() => {})
  }
}
