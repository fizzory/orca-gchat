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
  KeylessImpersonationTokenProvider,
  SaKeyTokenProvider,
  saSecretKey,
  validateServiceAccountKeyJson,
  type TokenProvider
} from './gchat/auth'
import type { MarkupSyntax } from './gchat/markdown'
import { PubSubClient } from './gchat/pubsub'
import { GoogleChatRestTransport } from './gchat/transport'
import { resolveLocalBotAvatars } from './orca/avatars'
import {
  createDefaultExecRunner,
  OrcaBridge,
  resolveGcloudBinary,
  resolveOrcaBinary,
  type ExecFileOutcome,
  type ExecRunner
} from './orca/bridge'
import type {
  AuthMode,
  BotOption,
  ConnectorUiSnapshot,
  GcpProjectOption,
  HealthCheckSummary,
  ListenerStatus,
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
      timeoutMs: number
    ) => Promise<ExecFileOutcome>
  } | null>
  env?: () => Record<string, string | undefined>
  platform?: () => string
  nodeVersion?: () => string
  hasFetch?: () => boolean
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
  gcloud: GcloudClient
  provisioner: ProvisioningManager
  pairing: PairingManager
  engine: ConnectorEngine
  outbox: OutboxPoller
  bots: BotOption[]
  botAgents: Map<string, string>
  account: string | null
  projects: GcpProjectOption[]
  selectedBotId: string | null
  selectedProjectId: string | null
  selectedProjectNumber: string | null
  selectedProjectName: string | null
  selectedMarkupSyntax: MarkupSyntax
  preflightSeq: number
  preflight: PreflightStatus
  lastHealth: HealthCheckSummary | null
  inlineFeedback: ConnectorUiSnapshot['inlineFeedback']
  secretsProtection: SecretsProtectionStatus
  tokenProviders: Map<string, TokenProvider>
}

let live: LiveRuntime | null = null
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
      throw new Error('Service account key is missing from Orca Keychain.')
    }
    const key = validateServiceAccountKeyJson(rawKey)
    provider = new SaKeyTokenProvider({ key })
  } else {
    const account = conn.operatorAccount ?? rt.account
    if (!account) {
      throw new Error('Sign in to Google Cloud to refresh keyless credentials.')
    }
    provider = new KeylessImpersonationTokenProvider({
      serviceAccountEmail: conn.runtimeSaEmail,
      projectId: conn.projectId,
      getOperatorAccessToken: (sig) => rt.gcloud.getOperatorAccessToken(account, sig)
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
      execFile: (bin, args, opts) => custom.execFile(bin, args, opts.timeoutMs)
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

async function ensureLiveRuntime(orca: OrcaWorkerApi): Promise<LiveRuntime> {
  if (live) return live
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

  const getOrcaBin = async () => {
    const override = await readSettingString(orca, 'orcaBinPath')
    return resolveOrcaBinary(override, envFn(), platformFn(), exec.exists).resolved
  }
  const getGcloudBin = async () => {
    const override = await readSettingString(orca, 'gcloudBinPath')
    return resolveGcloudBinary(override, envFn(), platformFn(), exec.exists).resolved
  }

  const store = new ConnectorStore(orca.storage, nowMs)
  const loaded = await store.load()
  if (loaded.routes.length > 0) {
    const previewRoutes = JSON.parse(JSON.stringify(loaded.routes)) as StoredRoute[]
    if (promoteOwnerUsersInRoutes(previewRoutes, loaded.connection?.operatorAccount)) {
      await store.update((s) => {
        promoteOwnerUsersInRoutes(s.routes, s.connection?.operatorAccount)
      })
    }
  }
  const bridge = new OrcaBridge({ getOrcaBin, exec })
  const gcloud = new GcloudClient({ getGcloudBin, exec, env: envFn, now: nowMs })
  const provisioner = new ProvisioningManager(gcloud)
  const secretsInfo = await detectSecretsProtection(orca)

  const rt: LiveRuntime = {
    orca,
    exec,
    store,
    bridge,
    getOrcaBin,
    envFn,
    gcloud,
    provisioner,
    pairing: null as unknown as PairingManager,
    engine: null as unknown as ConnectorEngine,
    outbox: null as unknown as OutboxPoller,
    bots: [],
    botAgents: new Map(),
    account: null,
    projects: [],
    selectedBotId: null,
    selectedProjectId: null,
    selectedProjectNumber: null,
    selectedProjectName: null,
    selectedMarkupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
    preflightSeq: 0,
    preflight: {
      state: 'idle',
      authMode: secretsInfo.status === 'os-keyring' ? 'sa-key' : 'keyless',
      summary: 'Select a bot and Google Cloud project to check readiness.'
    },
    lastHealth: null,
    inlineFeedback: null,
    secretsProtection: secretsInfo.status,
    tokenProviders: new Map()
  }

  const emitLiveSnapshot = () => {
    void buildLiveUiSnapshot(rt)
      .then(async (snap) => {
        await updateStatusBarForUi(orca, snap.status)
        orca.panels.post('ui.updated', snap)
      })
      .catch(() => {})
  }

  rt.pairing = new PairingManager({
    getTransport: async () => {
      const st = await store.load()
      if (!st.connection) throw new Error('Connection not configured.')
      return rt.engine.getTransport(st.connection)
    },
    onUpdate: () => emitLiveSnapshot(),
    now: nowMs
  })

  rt.engine = new ConnectorEngine({
    store,
    bridge,
    createPubSubClient: async (conn) => {
      const tp = await buildTokenProvider(rt, conn)
      return new PubSubClient({ tokenProvider: tp })
    },
    createTransport: async (conn) => {
      const tp = await buildTokenProvider(rt, conn)
      return new GoogleChatRestTransport({ tokenProvider: tp })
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

  live = rt
  return rt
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

  // gcloud account + projects (non-interactive, never hangs).
  const defaultAuthMode: AuthMode = rt.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless'
  try {
    rt.account = await rt.gcloud.getSignedInAccount()
    if (rt.account) {
      rt.projects = await rt.gcloud.listProjects(rt.account)
      if (
        rt.preflight.state === 'signed-out' ||
        (rt.preflight.state === 'error' && !rt.selectedProjectId)
      ) {
        rt.preflight = {
          state: 'idle',
          projectId: rt.selectedProjectId ?? '',
          authMode: defaultAuthMode,
          summary: 'Select a bot and Google Cloud project to check readiness.'
        }
      }
    } else {
      rt.projects = []
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    rt.projects = []
    if (err instanceof GcloudError && err.code === 'reauth_required') {
      rt.preflight = {
        state: 'signed-out',
        projectId: rt.selectedProjectId ?? '',
        authMode: defaultAuthMode,
        summary: msg
      }
    } else if (err instanceof GcloudError && err.code === 'cli_missing') {
      rt.preflight = {
        state: 'error',
        projectId: rt.selectedProjectId ?? '',
        authMode: defaultAuthMode,
        summary: msg
      }
    } else if (!rt.selectedProjectId) {
      rt.preflight = {
        state: 'error',
        projectId: '',
        authMode: defaultAuthMode,
        summary: 'Unable to list Google Cloud projects',
        detail: msg
      }
    }
    rt.orca.log(`gcloud discovery skipped: ${msg}`)
  }
}

function computeListenerStatus(
  state: PersistedConnectorState,
  pairingActive: boolean,
  lastHealth: HealthCheckSummary | null
): ListenerStatus {
  if (pairingActive) return 'pairing'
  if (!state.connection) return 'unconfigured'
  if (state.connection.desiredState === 'paused') return 'paused'
  if (lastHealth?.items.some((i) => i.status === 'fail')) return 'error'
  if (state.routes.some((r) => !r.hostOnline)) return 'reconnecting'
  return 'connected'
}

function toJsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

async function buildLiveUiSnapshot(rt: LiveRuntime): Promise<ConnectorUiSnapshot> {
  const st = await rt.store.load()
  const lastProbe = await readLastProbe(rt.orca)
  const pairingState = rt.pairing.getState()
  const status = computeListenerStatus(st, Boolean(pairingState), rt.lastHealth)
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

  const conn = st.connection
  const setupStep: 1 | 2 | 3 = pairingState
    ? 3
    : st.provisionJob &&
        (st.provisionJob.status === 'running' ||
          st.provisionJob.status === 'failed' ||
          st.provisionJob.status === 'needs-console')
      ? 2
      : 1

  const desiredRunning = conn?.desiredState === 'running'
  const repliesStatus = !conn
    ? 'paused'
    : rt.lastHealth?.items.find((i) => i.id === 'auth')?.status === 'fail'
      ? 'error'
      : desiredRunning
        ? 'active'
        : 'paused'

  return toJsonSafe({
    status,
    setupStep,
    previewScenario: null,
    bots: rt.bots,
    selectedBotId: rt.selectedBotId,
    gcloudSignedInAccount: rt.account,
    projects: rt.projects,
    selectedProjectId: rt.selectedProjectId ?? conn?.projectId ?? null,
    preflight: rt.preflight,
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
    summary: 'Ready · Keychain auth · No existing Chat app'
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
  const st = await rt.store.load()
  const conn = st.connection
  let tokenProvider: TokenProvider | null = null
  let pubsubClient: PubSubClient | null = null
  let transport: GoogleChatRestTransport | null = null
  if (conn) {
    try {
      tokenProvider = await buildTokenProvider(rt, conn)
      pubsubClient = new PubSubClient({ tokenProvider })
      transport = new GoogleChatRestTransport({ tokenProvider })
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
  rt.orca.panels.post('ui.updated', snap)
  return snap
}

async function commitLive(rt: LiveRuntime): Promise<ConnectorUiSnapshot> {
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
  rt.orca.panels.post('ui.updated', snap)
  return snap
}

async function launchLiveProvision(
  rt: LiveRuntime,
  input: { botId: string; projectId: string; authMode: AuthMode; projectNumber: string }
): Promise<ConnectorUiSnapshot> {
  const jobId = `job-prov-${nowMs()}`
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
          label: input.authMode === 'keyless' ? 'Bind keyless identity' : 'Save Keychain credential',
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
      onProgress: (job) => {
        void rt.store
          .update((s) => {
            s.provisionJob = job
          })
          .then(() => commitLive(rt))
          .catch(() => {})
      }
    })
    .then(async (result) => {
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
        hostMachineLabel: 'this Mac',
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
      rt.tokenProviders.delete(conn.id)
      rt.engine.invalidateTransport(conn.id)
      if (!result.needsConsole) {
        rt.pairing.start({ connectionId: conn.id, mode: 'dm', targetBotId: input.botId })
        void rt.engine.startForConnection(conn).catch((err) => {
          rt.orca.log(`pairing listener start warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
      await commitLive(rt)
    })
    .catch((err) => {
      rt.inlineFeedback = {
        tone: 'danger',
        text: err instanceof Error ? err.message : String(err)
      }
      void commitLive(rt)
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

  orca.panels.handle('ui.gcloudSignIn', async () => {
    if (await isScenarioMode(orca)) return readUiSnapshot(orca)
    const rt = await ensureLiveRuntime(orca)
    try {
      const account = await rt.gcloud.startInteractiveSignIn()
      rt.account = account
      rt.tokenProviders.clear()
      rt.engine.invalidateTransport()
      rt.projects = await rt.gcloud.listProjects(account)
      if (rt.selectedProjectId) {
        const checkedProjectId = rt.selectedProjectId
        const seq = ++rt.preflightSeq
        rt.secretsProtection = (await detectSecretsProtection(orca)).status
        const res = await rt.gcloud.runProjectPreflight({
          projectId: checkedProjectId,
          account,
          secretsProtection: rt.secretsProtection
        })
        if (seq === rt.preflightSeq && rt.selectedProjectId === checkedProjectId) {
          rt.preflight = { ...res.preflight, projectId: checkedProjectId }
          rt.selectedProjectNumber = res.projectNumber
          rt.selectedProjectName = res.projectName
          rt.selectedMarkupSyntax = res.markupSyntax
        }
      } else {
        rt.preflight = {
          state: 'idle',
          projectId: '',
          authMode: rt.secretsProtection === 'os-keyring' ? 'sa-key' : 'keyless',
          summary: 'Select a bot and Google Cloud project to check readiness.'
        }
      }
      rt.inlineFeedback = { tone: 'success', text: `Signed in as ${account}` }
    } catch (err) {
      rt.inlineFeedback = {
        tone: 'danger',
        text: err instanceof Error ? err.message : String(err)
      }
    }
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
    rt.preflight = { ...res.preflight, projectId }
    rt.selectedProjectNumber = res.projectNumber
    rt.selectedProjectName = res.projectName
    rt.selectedMarkupSyntax = res.markupSyntax
    return commitLive(rt)
  })

  orca.panels.handle('ui.startProvision', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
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
          status: 'pairing',
          setupStep: 3,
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
            hostMachineLabel: 'this Mac',
            lastPullAt: nowMs(),
            lastEventAt: null,
            capabilities: { replies: 'paused', decisions: 'read-only', proactive: 'ready' }
          },
          pairing: {
            jobId: `job-pair-${nowMs()}`,
            mode: 'dm',
            targetBotId: input.botId,
            code: nextPreviewPairingCode(),
            status: 'listening',
            expiresAt: nowMs() + 90_000,
            showTroubleshoot: false,
            candidate: null
          },
          inlineFeedback: null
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
              label: authMode === 'keyless' ? 'Bind keyless identity' : 'Save Keychain credential',
              status: 'pending'
            }
          ],
          propagationHint: 'Waiting for Google permissions (~1 min) · Setup continues in the background'
        },
        inlineFeedback: null
      })
    }

    const rt = await ensureLiveRuntime(orca)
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
      if (!rt.account) {
        rt.inlineFeedback = { tone: 'warning', text: 'Sign in to Google Cloud first.' }
        return commitLive(rt)
      }
      rt.secretsProtection = (await detectSecretsProtection(orca)).status
      try {
        const prepared = await rt.provisioner.prepareExistingConnection({
          projectId: input.projectId,
          projectNumber,
          displayName: rt.preflight.existingApp.displayName,
          topic: rt.preflight.existingApp.topic,
          account: rt.account,
          authMode,
          markupSyntax: rt.selectedMarkupSyntax,
          secretsProtection: rt.secretsProtection,
          secrets: orca.secrets
        })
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
          operatorAccount: rt.account,
          ...(prepared.keyId ? { keyId: prepared.keyId, keyOwnedByPlugin: prepared.keyOwnedByPlugin } : {}),
          hostMachineLabel: 'this Mac',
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
        rt.tokenProviders.delete(conn.id)
        rt.engine.invalidateTransport(conn.id)
        rt.pairing.start({ connectionId: conn.id, mode: 'dm', targetBotId: input.botId })
        await rt.engine.startForConnection(conn)
      } catch (err) {
        rt.inlineFeedback = {
          tone: 'danger',
          text: err instanceof Error ? err.message : String(err)
        }
      }
      return commitLive(rt)
    }

    if (!rt.account) {
      rt.inlineFeedback = { tone: 'warning', text: 'Sign in to Google Cloud first.' }
      return commitLive(rt)
    }
    if (!projectNumber) {
      rt.inlineFeedback = { tone: 'warning', text: 'Check project readiness before provisioning.' }
      return commitLive(rt)
    }

    return launchLiveProvision(rt, {
      botId: input.botId,
      projectId: requestedProjectId,
      authMode,
      projectNumber
    })
  })

  orca.panels.handle('ui.cancelProvision', async () => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
      return commitPreviewSnapshot(orca, {
        ...cur,
        status: 'unconfigured',
        setupStep: 1,
        provisionJob: null,
        inlineFeedback: { tone: 'neutral', text: 'Setup cancelled. Selections kept.' }
      })
    }
    const rt = await ensureLiveRuntime(orca)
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
      (rt.preflight.projectId && rt.preflight.projectId !== projectId)
    ) {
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
      projectNumber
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
    rt.pairing.start({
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
    void rt.engine.startForConnection(st.connection).catch((err) => {
      orca.log(`pairing listener warning: ${err instanceof Error ? err.message : String(err)}`)
    })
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
      const pending = rt.pairing.getState()
      const pendingTargetBotId = pending?.targetBotId
      if (pendingTargetBotId && !rt.bots.some((b) => b.id === pendingTargetBotId)) {
        rt.pairing.cancel()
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
      rt.inlineFeedback = res.error
        ? { tone: 'danger', text: res.error }
        : { tone: 'neutral', text: 'Pairing rejected. New code ready.' }
      return commitLive(rt)
    }

    const bot = rt.bots.find((b) => b.id === res.targetBotId)
    if (!bot) {
      rt.inlineFeedback = {
        tone: 'danger',
        text: 'Selected bot is no longer available. Refresh bots and pair again.'
      }
      return commitLive(rt)
    }
    if (res.intent === 'add-person') {
      let outcomeMsg = ''
      let matched = true
      await rt.store.update((s) => {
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
    const { state: updated } = await rt.store.update((s) => {
      const replacedRouteIds = new Set(
        s.routes.filter((r) => r.spaceName === route.spaceName).map((r) => r.id)
      )
      invalidateRoutesInState(s, replacedRouteIds, new Set([route.spaceName]), nowMs())
      s.routes = [...s.routes.filter((r) => r.spaceName !== route.spaceName), route]
      if (s.connection) {
        s.connection.desiredState = 'running'
        s.connection.lastPullAt = nowMs()
        s.connection.lastEventAt = nowMs()
      }
    })
    if (updated.connection) {
      void rt.engine.startForConnection(updated.connection).catch(() => {})
      rt.outbox.start()
    }
    rt.inlineFeedback = { tone: 'success', text: 'Test reply verified · Connected' }
    return commitLive(rt)
  })

  orca.panels.handle('ui.toggleListener', async (input) => {
    if (await isScenarioMode(orca)) {
      const cur = await readUiSnapshot(orca)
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

    if (
      input.active &&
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
    if (
      input.active &&
      st.importState?.source === 'himmes' &&
      st.importState.himmesStrategy === 'coexist' &&
      st.importState.himmesDetected
    ) {
      if (!rt.account) {
        rt.inlineFeedback = {
          tone: 'warning',
          text: 'Sign in to Google Cloud to create the coexistence subscription.'
        }
        return commitLive(rt)
      }
      const topic = await rt.gcloud.resolveSubscriptionTopic(
        st.connection.projectId,
        st.importState.himmesDetected.subscription,
        rt.account
      )
      nextSubscription = await rt.gcloud.createCoexistSubscription({
        projectId: st.connection.projectId,
        topic,
        subscriptionId: 'orca-gchat-coexist-sub',
        subscriberSaEmail: st.connection.runtimeSaEmail,
        account: rt.account
      })
    }

    const { state: updated } = await rt.store.update((s) => {
      if (!s.connection) return
      s.connection.subscription = nextSubscription
      s.connection.desiredState = input.active ? 'running' : 'paused'
      if (input.active) s.importState = null
    })

    if (input.active && updated.connection) {
      await rt.engine.startForConnection(updated.connection)
      rt.outbox.start()
      rt.inlineFeedback = { tone: 'success', text: 'Listener active' }
    } else {
      rt.outbox.stop()
      await rt.engine.stopAll()
      rt.inlineFeedback = { tone: 'neutral', text: 'Listener paused' }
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
      try {
        const account = await rt.gcloud.startInteractiveSignIn()
        rt.account = account
        rt.tokenProviders.clear()
        rt.engine.invalidateTransport()
        await rt.store.update((s) => {
          if (s.connection) s.connection.operatorAccount = account
        })
      } catch (err) {
        rt.inlineFeedback = {
          tone: 'danger',
          text: err instanceof Error ? err.message : String(err)
        }
        return commitLive(rt)
      }
      return runLiveCheck(rt)
    }
    if (input.action === 'switch-keyless') {
      await rt.store.update((s) => {
        if (s.connection) s.connection.authMode = 'keyless'
      })
      rt.tokenProviders.clear()
      rt.engine.invalidateTransport()
      return runLiveCheck(rt)
    }
    if (input.action === 'retry-host') {
      await refreshDiscovery(rt)
      return runLiveCheck(rt)
    }
    if (input.action === 'run-probe') {
      await runRuntimeProbe(orca, true)
      return commitLive(rt)
    }
    return runLiveCheck(rt)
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
      return commitPreviewSnapshot(orca, {
        ...cur,
        importState: {
          ...cur.importState,
          himmesStrategy: input.strategy,
          takeoverConfirmed: input.strategy === 'takeover' ? Boolean(input.takeoverConfirmed) : false
        },
        inlineFeedback: null
      })
    }
    const rt = await ensureLiveRuntime(orca)
    await rt.store.update((s) => {
      if (!s.importState) return
      s.importState.himmesStrategy = input.strategy
      s.importState.takeoverConfirmed =
        input.strategy === 'takeover' ? Boolean(input.takeoverConfirmed) : false
    })
    return commitLive(rt)
  })

  orca.panels.handle('ui.importConfig', async (input) => {
    if (await isScenarioMode(orca)) {
      return readUiSnapshot(orca)
    }
    const rt = await ensureLiveRuntime(orca)
    const file = await loadLocalConfigFile(input.filePath)
    if (file.kind === 'profile') {
      const profile = parseSetupProfile(file.content, nowMs())
      const conn: StoredConnection = {
        id: `conn-${profile.projectId}`,
        appDisplayName: profile.appDisplayName,
        projectId: profile.projectId,
        projectNumber: profile.projectNumber,
        topic: profile.topic,
        subscription: profile.subscription,
        authMode: profile.authMode,
        markupSyntax: profile.markupSyntax,
        runtimeSaEmail: profile.runtimeSaEmail,
        operatorAccount: rt.account,
        hostMachineLabel: 'this Mac',
        desiredState: 'paused',
        lastPullAt: null,
        lastEventAt: null,
        totalTurnsCompleted: 0,
        proactiveReady: true
      }
      await rt.store.update((s) => {
        s.connection = conn
        s.importState = {
          source: 'profile',
          filePath: file.resolvedPath,
          himmesStrategy: 'coexist',
          takeoverConfirmed: false
        }
      })
      rt.inlineFeedback = {
        tone: 'success',
        text: 'Imported setup profile paused. Pair a conversation to verify.'
      }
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

    const keyCandidate = (input.keyFilePath || himmes.saKeyPath).trim()
    if (keyCandidate && rt.secretsProtection === 'os-keyring') {
      try {
        const keyFile = await loadLocalConfigFile(keyCandidate)
        const validated = validateServiceAccountKeyJson(keyFile.content)
        await orca.secrets.set(saSecretKey(connId), keyFile.content)
        importedSaEmail = validated.client_email
        authMode = 'sa-key'
      } catch {
        // Leave keyless if referenced key is missing or on another host.
      }
    }

    const bot = rt.bots.find((b) => b.id === rt.selectedBotId) ?? rt.bots[0]
    await rt.store.update((s) => {
      s.connection = {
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
        hostMachineLabel: 'this Mac',
        desiredState: 'paused',
        lastPullAt: null,
        lastEventAt: null,
        totalTurnsCompleted: 0,
        proactiveReady: false
      }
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
    rt.inlineFeedback = {
      tone: 'warning',
      text: file.permissionWarning
        ? `Imported paused (${file.permissionWarning})`
        : 'Imported paused from himmes. Choose Coexist or Take over.'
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

  orca.panels.handle('ui.disconnect', async () => {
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
    rt.provisioner.cancel()
    rt.pairing.cancel()
    rt.outbox.stop()
    await rt.engine.stopAll()
    if (st.connection) {
      await orca.secrets.delete(saSecretKey(st.connection.id)).catch(() => {})
      rt.tokenProviders.delete(st.connection.id)
      rt.engine.invalidateTransport(st.connection.id)
    }
    await rt.store.clearAllLocalState()
    rt.lastHealth = null
    rt.inlineFeedback = {
      tone: 'neutral',
      text: 'Disconnected locally. Google Cloud resources remain intact.'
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
    await rt.store.update((s) => {
      if (s.connection) s.connection.desiredState = nextActive ? 'running' : 'paused'
    })
    if (nextActive) {
      await rt.engine.startForConnection(st.connection)
      rt.outbox.start()
      cachedNotice = 'Google Chat listener resumed.'
    } else {
      rt.outbox.stop()
      await rt.engine.stopAll()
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
      await updateStatusBarForUi(orca, computeListenerStatus(st, false, null))
      await refreshDiscovery(rt)
      if (live !== rt) return
      if (st.connection && st.connection.desiredState === 'running' && !isHimmesUnresolved(st.importState)) {
        await rt.engine.startForConnection(st.connection).catch((err) => {
          orca.log(`auto-resume failed: ${err instanceof Error ? err.message : String(err)}`)
        })
        if (live !== rt) return
        rt.outbox.start()
      }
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
  if (live) {
    const rt = live
    live = null
    rt.provisioner.cancel()
    rt.pairing.cancel()
    rt.outbox.stop()
    await rt.engine.dispose().catch(() => {})
  }
}
