// Shared panel <-> worker contract for gchat-bot-connector.
export {}

export type SecretsProtectionStatus = 'os-keyring' | 'unavailable' | 'unsupported' | 'error'

export type RuntimeProbeResult = {
  checkedAt: number
  nodeVersion: string
  fetchAvailable: boolean
  cryptoAvailable: boolean
  childProcessAvailable: boolean
  platform: string
  pathEnvPresent: boolean
  secretsProtection: SecretsProtectionStatus
  secretsProtectionDetail?: string
  orcaBin: {
    resolved: string | null
    source: string | null
  }
  gcloudBin: {
    resolved: string | null
    source: string | null
  }
  botList: {
    attempted: boolean
    ok: boolean
    exitCode: number | null
    botCount: number | null
    unreachableCount: number | null
    error?: string
  }
}

export type ProbeStatusSnapshot = {
  listenerState: 'setup' | 'paused' | 'running'
  lastProbe: RuntimeProbeResult | null
  lastNotice: string | null
}

// --- Connector Config UI Contract ---

export type AuthMode = 'sa-key' | 'keyless'

export type ListenerStatus =
  | 'unconfigured'
  | 'pairing'
  | 'connected'
  | 'paused'
  | 'reconnecting'
  | 'error'

export type UiScenarioName =
  | 'setup-step1'
  | 'setup-collision'
  | 'setup-provisioning'
  | 'setup-pairing'
  | 'setup-confirm'
  | 'connected'
  | 'connected-power-user'
  | 'connected-paused'
  | 'connected-remote-offline'
  | 'connected-check-error'
  | 'import-himmes-paused'

export type BotAvatar =
  | {
      kind: 'image'
      dataUri: string
      backgroundColor?: string
      source: 'upload' | 'mascot' | 'synthetic'
    }
  | { kind: 'emoji'; emoji: string; backgroundColor?: string }
  | { kind: 'initials'; initials: string; backgroundColor: string }

export type BotOption = {
  id: string
  name: string
  environment: string | null // null = local host
  hostLabel: string
  online: boolean
  paused?: boolean
  avatar?: BotAvatar
  specialty?: string | null
}

export type GcpProjectOption = {
  id: string
  number: string
  displayName: string
}

export type ExistingChatApp = {
  displayName: string
  state: 'ACTIVE' | 'DISABLED' | 'UNKNOWN'
  topic: string | null
}

export type PreflightStatus = {
  state:
    | 'idle'
    | 'checking'
    | 'cli-missing'
    | 'ready'
    | 'collision'
    | 'missing-iam'
    | 'signed-out'
    | 'error'
  projectId?: string
  account?: string | null
  authMode: AuthMode
  keyPolicyBlocked?: boolean
  saCreationBlocked?: boolean
  billingEnabled?: boolean
  existingApp?: ExistingChatApp | null
  missingPermissions?: string[]
  cliErrorReason?: string
  workspaceNote?: string
  summary: string
  detail?: string
}

export type LoginJobState = {
  status: 'running' | 'failed' | 'cancelled'
  startedAt: number
  error?: string
}

export type ProvisionStage = {
  id: 'apis' | 'pubsub' | 'chat-app' | 'auth'
  label: string
  status: 'pending' | 'running' | 'done' | 'failed'
  detail?: string
}

export type ConsoleFallbackItem = {
  label: string
  value: string
  hint?: string
}

export type ProvisionJobState = {
  jobId: string
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'needs-console'
  percent: number
  stages: ProvisionStage[]
  propagationHint?: string
  error?: string
  consoleUrl?: string
  consoleItems?: ConsoleFallbackItem[]
}

export type PairingCandidate = {
  senderId: string // canonical users/<id>
  senderName: string
  senderEmail: string
  spaceName: string
  spaceLabel: string
  spaceType: 'DIRECT_MESSAGE' | 'SPACE'
  singleUserBotDm?: boolean
}

export type PairingState = {
  jobId: string
  mode: 'dm' | 'space'
  targetBotId: string
  intent?: 'pair' | 'add-person'
  targetRouteId?: string
  targetSpaceName?: string
  targetSpaceLabel?: string
  code: string
  status: 'listening' | 'confirming' | 'sending-reply' | 'failed' | 'expired'
  expiresAt: number
  showTroubleshoot: boolean
  candidate?: PairingCandidate | null
  error?: string
}

export type AllowedUser = {
  id: string // canonical users/<id>
  name: string
  email: string
  isOwner?: boolean
}

export type RouteRecord = {
  id: string
  mode: 'dm' | 'space'
  spaceName: string
  spaceLabel: string
  botId: string
  botName: string
  environment: string | null
  hostLabel: string
  hostOnline: boolean
  allowedUsers: AllowedUser[]
}

export type ThreadSummary = {
  id: string
  title: string
  routeLabel: string
  botId?: string
  botName: string
  updatedAt: number
}

export type HealthCheckItem = {
  id: 'orca' | 'auth' | 'pubsub' | 'loop' | 'membership'
  label: string
  status: 'pass' | 'warn' | 'fail'
  detail: string
  fixAction?:
    | 'signin'
    | 'retry-host'
    | 'switch-keyless'
    | 'replace-key'
    | 'restart-listener'
    | 'check-membership'
    | 'run-probe'
  fixLabel?: string
}

export type HealthCheckSummary = {
  checkedAt: number
  allPassed: boolean
  items: HealthCheckItem[]
}

export type ImportMigrationState = {
  source: 'himmes' | 'profile'
  filePath: string
  himmesDetected?: {
    project: string
    subscription: string
    space: string
    listenerRunning: boolean
  }
  himmesStrategy: 'coexist' | 'takeover'
  takeoverConfirmed: boolean
}

export type ConnectionRecord = {
  id: string
  appDisplayName: string
  projectId: string
  projectNumber: string
  topic: string
  subscription: string
  authMode: AuthMode
  operatorAccount?: string | null
  runtimeSaEmail?: string
  keyId?: string
  keyOwnedByPlugin?: boolean
  consolePending?: boolean
  consoleUrl?: string
  consoleItems?: ConsoleFallbackItem[]
  credentialMissing?: boolean
  hostMachineLabel: string
  desiredState?: 'running' | 'paused'
  lastPullAt: number | null
  lastEventAt: number | null
  capabilities: {
    replies: 'active' | 'paused' | 'error'
    decisions: 'read-only' | 'interactive'
    proactive: 'ready' | 'unavailable'
  }
}

export type ConnectorUiSnapshot = {
  status: ListenerStatus
  setupStep: 1 | 2 | 3
  previewScenario: UiScenarioName | null
  bots: BotOption[]
  selectedBotId: string | null
  gcloudSignedInAccount: string | null
  gcloudAccounts?: string[]
  projects: GcpProjectOption[]
  projectsTruncated?: boolean
  projectsError?: string | null
  selectedProjectId: string | null
  preflight: PreflightStatus
  loginJob?: LoginJobState | null
  platform?: string
  provisionJob: ProvisionJobState | null
  pairing: PairingState | null
  connection: ConnectionRecord | null
  routes: RouteRecord[]
  threads: ThreadSummary[]
  totalTurnsCompleted: number
  health: HealthCheckSummary | null
  importState: ImportMigrationState | null
  lastProbe: RuntimeProbeResult | null
  inlineFeedback: { tone: 'success' | 'warning' | 'danger' | 'neutral'; text: string } | null
}

declare module 'orca' {
  interface PluginRequests {
    /** Reads the cached Phase 0 status without executing subprocesses. */
    'probe.status': { output: ProbeStatusSnapshot }
    /** Runs the Phase 0 packaged-worker runtime probe. */
    'probe.runtime': {
      input?: { runCli?: boolean }
      output: RuntimeProbeResult
    }
    /** Reads the current Google Chat connector UI snapshot. */
    'ui.snapshot': { output: ConnectorUiSnapshot }
    /** Selects the target Orca bot during setup. */
    'ui.selectBot': { input: { botId: string }; output: ConnectorUiSnapshot }
    /** Selects (or enters) a GCP project and updates preflight. */
    'ui.selectProject': { input: { projectId: string }; output: ConnectorUiSnapshot }
    /** Starts the idempotent GCP provisioning job. */
    'ui.startProvision': {
      input: {
        botId: string
        projectId: string
        authMode?: AuthMode
        useExistingApp?: boolean
        testUsers?: string[]
      }
      output: ConnectorUiSnapshot
    }
    /** Cancels an active provisioning job. */
    'ui.cancelProvision': { output: ConnectorUiSnapshot }
    /** Retries a failed provisioning job from its failed stage. */
    'ui.retryProvision': { output: ConnectorUiSnapshot }
    /** Starts a fresh pairing challenge session. */
    'ui.startPairing': {
      input: {
        mode: 'dm' | 'space'
        botId?: string
        intent?: 'pair' | 'add-person'
        targetRouteId?: string
      }
      output: ConnectorUiSnapshot
    }
    /** Cancels the active pairing session. */
    'ui.cancelPairing': { output: ConnectorUiSnapshot }
    /** Approves or rejects the matched pairing destination. */
    'ui.confirmPairing': { input: { approve: boolean }; output: ConnectorUiSnapshot }
    /** Pauses or resumes the listener. */
    'ui.toggleListener': { input: { active: boolean }; output: ConnectorUiSnapshot }
    /** Runs a passive 5-point health check. */
    'ui.runCheck': { output: ConnectorUiSnapshot }
    /** Removes a route permanently (called after undo grace expires). */
    'ui.removeRoute': { input: { routeId: string }; output: ConnectorUiSnapshot }
    /** Restores a removed route on undo. */
    'ui.restoreRoute': {
      input: { route: RouteRecord; index?: number }
      output: ConnectorUiSnapshot
    }
    /** Reassigns a route to another Orca bot. */
    'ui.reassignRouteBot': {
      input: { routeId: string; botId: string }
      output: ConnectorUiSnapshot
    }
    /** Removes an allowed user from a route. */
    'ui.removeAllowedUser': {
      input: { routeId: string; userId: string }
      output: ConnectorUiSnapshot
    }
    /** Restores an allowed user on undo. */
    'ui.restoreAllowedUser': {
      input: { routeId: string; user: AllowedUser; index?: number }
      output: ConnectorUiSnapshot
    }
    /** Chooses how a paused himmes import proceeds. */
    'ui.setHimmesStrategy': {
      input: { strategy: 'coexist' | 'takeover'; takeoverConfirmed?: boolean }
      output: ConnectorUiSnapshot
    }
    /** Disconnects the local Google Chat connection without deleting GCP resources. */
    'ui.disconnect': { input?: { revokeKey?: boolean }; output: ConnectorUiSnapshot }
    /** Loads or clears a preview UI scenario (used by check/shot visual review). */
    'ui.loadScenario': {
      input: { scenario: UiScenarioName | null }
      output: ConnectorUiSnapshot
    }
    /** Launches interactive Google Cloud sign-in (--no-activate) and refreshes project list. */
    'ui.gcloudSignIn': { input?: { account?: string }; output: ConnectorUiSnapshot }
    /** Cancels an active Google Cloud sign-in flow. */
    'ui.cancelSignIn': { output: ConnectorUiSnapshot }
    /** Supplies or replaces a credential for an imported/missing-credential connection. */
    'ui.supplyCredential': {
      input: { mode: 'create-key' | 'key-file' | 'keyless'; keyFilePath?: string }
      output: ConnectorUiSnapshot
    }
    /** Re-reads chatAppConfig to verify manual Console setup is complete. */
    'ui.verifyConsoleSetup': { output: ConnectorUiSnapshot }
    /** Refreshes Orca bots and Google Cloud project discovery in the worker. */
    'ui.refreshDiscovery': { output: ConnectorUiSnapshot }
    /** Imports a credential-free Setup Profile JSON or paused himmes config.toml from a local path. */
    'ui.importConfig': {
      input: { filePath: string; keyFilePath?: string }
      output: ConnectorUiSnapshot
    }
    /** Exports the active connection as a credential-free Setup Profile JSON payload. */
    'ui.exportProfile': { output: { suggestedName: string; json: string } }
    /** Runs a 1-click remediation action from a health check item. */
    'ui.healthFix': {
      input: { action: NonNullable<HealthCheckItem['fixAction']> }
      output: ConnectorUiSnapshot
    }
  }
  interface PluginPanelEvents {
    /** Emitted after a probe finishes or a status notice updates. */
    'probe.updated': ProbeStatusSnapshot
    /** Emitted whenever the connector UI snapshot changes. */
    'ui.updated': ConnectorUiSnapshot
  }
}
