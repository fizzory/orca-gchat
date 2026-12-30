// Deterministic, secret-free UI scenarios for `orca plugin check`, tests, and visual review.
import type {
  AllowedUser,
  BotOption,
  ConnectionRecord,
  ConnectorUiSnapshot,
  GcpProjectOption,
  HealthCheckItem,
  RouteRecord,
  RuntimeProbeResult,
  ThreadSummary,
  UiScenarioName
} from './protocol'

// Fixed anchor timestamp matching the Phase 0 fixture window.
const BASE_NOW = 1798448000000

// Pre-encoded synthetic geometric SVG avatars (browser-safe; no Buffer dependency or copyrighted assets).
const SYNTHETIC_HELPER_AVATAR =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3QgeD0iMTQiIHk9IjIwIiB3aWR0aD0iMzYiIGhlaWdodD0iMjgiIHJ4PSIxMCIgZmlsbD0iIzFmMTczMCIvPjxjaXJjbGUgY3g9IjI2IiBjeT0iMzQiIHI9IjQiIGZpbGw9IiNjOWI4ZTgiLz48Y2lyY2xlIGN4PSIzOCIgY3k9IjM0IiByPSI0IiBmaWxsPSIjYzliOGU4Ii8+PHJlY3QgeD0iMjkiIHk9IjEyIiB3aWR0aD0iNiIgaGVpZ2h0PSI4IiByeD0iMyIgZmlsbD0iIzFmMTczMCIvPjxjaXJjbGUgY3g9IjMyIiBjeT0iMTEiIHI9IjQiIGZpbGw9IiM1YjNmYTAiLz48L3N2Zz4='
const SYNTHETIC_DOCS_AVATAR =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3QgeD0iMTYiIHk9IjEyIiB3aWR0aD0iMzIiIGhlaWdodD0iNDAiIHJ4PSI2IiBmaWxsPSIjMTIyODNhIi8+PHJlY3QgeD0iMjMiIHk9IjIyIiB3aWR0aD0iMTgiIGhlaWdodD0iNCIgcng9IjIiIGZpbGw9IiNiM2RiZjQiLz48cmVjdCB4PSIyMyIgeT0iMzEiIHdpZHRoPSIxOCIgaGVpZ2h0PSI0IiByeD0iMiIgZmlsbD0iI2IzZGJmNCIvPjxyZWN0IHg9IjIzIiB5PSI0MCIgd2lkdGg9IjExIiBoZWlnaHQ9IjQiIHJ4PSIyIiBmaWxsPSIjNjdiN2U4Ii8+PC9zdmc+'

const BASE_BOTS: BotOption[] = [
  {
    id: 'bot-helper',
    name: 'Helper Bot',
    environment: null,
    hostLabel: 'Local',
    online: true,
    avatar: {
      kind: 'image',
      dataUri: SYNTHETIC_HELPER_AVATAR,
      backgroundColor: '#c9b8e8',
      source: 'synthetic'
    }
  },
  {
    id: 'bot-ops',
    name: 'Ops Bot',
    environment: 'remote-ops-host',
    hostLabel: 'remote-ops-host',
    online: true,
    avatar: {
      kind: 'initials',
      initials: 'OB',
      backgroundColor: '#475569'
    }
  },
  {
    id: 'bot-docs',
    name: 'Docs Bot',
    environment: null,
    hostLabel: 'Local',
    online: true,
    avatar: {
      kind: 'image',
      dataUri: SYNTHETIC_DOCS_AVATAR,
      backgroundColor: '#b3dbf4',
      source: 'synthetic'
    }
  }
]

const BASE_PROJECTS: GcpProjectOption[] = [
  { id: 'example-gchat-project', number: '123456789012', displayName: 'Orca Bot - Example' },
  { id: 'example-sandbox-dev', number: '900000000002', displayName: 'Example Sandbox' },
  { id: 'himmes-example-001', number: '900000000003', displayName: 'Himmes Example' }
]

const OWNER_USER: AllowedUser = {
  id: 'users/100000000001',
  name: 'Alex Rivera',
  email: 'alex@example.com',
  isOwner: true
}

const TEAMMATE_USER: AllowedUser = {
  id: 'users/100000000002',
  name: 'Sam Patel',
  email: 'sam@example.com',
  isOwner: false
}

const SAMPLE_PROBE: RuntimeProbeResult = {
  checkedAt: BASE_NOW - 60_000,
  nodeVersion: '24.24.0',
  fetchAvailable: true,
  cryptoAvailable: true,
  childProcessAvailable: true,
  platform: 'darwin',
  pathEnvPresent: true,
  secretsProtection: 'os-keyring',
  orcaBin: {
    resolved: '/Applications/Orca.app/Contents/Resources/bin/orca',
    source: 'well-known'
  },
  gcloudBin: {
    resolved: '/opt/homebrew/bin/gcloud',
    source: 'PATH'
  },
  botList: {
    attempted: true,
    ok: true,
    exitCode: 0,
    botCount: 7,
    unreachableCount: 2
  }
}

function makeConnection(
  overrides: Partial<ConnectionRecord> = {}
): ConnectionRecord {
  return {
    id: 'conn-orca-helper',
    appDisplayName: '@Orca Helper',
    projectId: 'example-gchat-project',
    projectNumber: '123456789012',
    topic: 'projects/example-gchat-project/topics/orca-gchat-spike',
    subscription: 'projects/example-gchat-project/subscriptions/orca-gchat-spike-sub',
    authMode: 'sa-key',
    hostMachineLabel: 'this device',
    desiredState: 'running',
    lastPullAt: BASE_NOW - 12_000,
    lastEventAt: BASE_NOW - 95_000,
    capabilities: {
      replies: 'active',
      decisions: 'read-only',
      proactive: 'ready'
    },
    ...overrides
  }
}

function makeRoutes(opsOnline = true): RouteRecord[] {
  return [
    {
      id: 'route-dm-owner',
      mode: 'dm',
      spaceName: 'spaces/DM_8a2f',
      spaceLabel: 'Direct message · Alex Rivera',
      botId: 'bot-helper',
      botName: 'Helper Bot',
      environment: null,
      hostLabel: 'Local',
      hostOnline: true,
      allowedUsers: [OWNER_USER]
    },
    {
      id: 'route-ops-alerts',
      mode: 'space',
      spaceName: 'spaces/AAQA_ops9',
      spaceLabel: '#ops-alerts',
      botId: 'bot-ops',
      botName: 'Ops Bot',
      environment: 'remote-ops-host',
      hostLabel: 'remote-ops-host',
      hostOnline: opsOnline,
      allowedUsers: [OWNER_USER, TEAMMATE_USER]
    }
  ]
}

const SAMPLE_THREADS: ThreadSummary[] = [
  {
    id: 'thr-1',
    title: 'RDS replica lag check',
    routeLabel: '#ops-alerts',
    botId: 'bot-ops',
    botName: 'Ops Bot',
    updatedAt: BASE_NOW - 4 * 60_000
  },
  {
    id: 'thr-2',
    title: 'Draft release note summary',
    routeLabel: 'Direct message · Alex Rivera',
    botId: 'bot-helper',
    botName: 'Helper Bot',
    updatedAt: BASE_NOW - 28 * 60_000
  },
  {
    id: 'thr-3',
    title: 'ALB 5xx spike triage',
    routeLabel: '#ops-alerts',
    botId: 'bot-ops',
    botName: 'Ops Bot',
    updatedAt: BASE_NOW - 3 * 60 * 60_000
  }
]

const HEALTH_ALL_PASS: HealthCheckItem[] = [
  { id: 'orca', label: 'Orca CLI & bots', status: 'pass', detail: 'Local and paired hosts reachable.' },
  { id: 'auth', label: 'Google credentials', status: 'pass', detail: 'Stored credential valid.' },
  { id: 'pubsub', label: 'Event stream permission', status: 'pass', detail: 'Subscription consume granted.' },
  { id: 'loop', label: 'Listener loop', status: 'pass', detail: 'Healthy pull 12s ago.' },
  { id: 'membership', label: 'Chat membership', status: 'pass', detail: '2 paired conversations verified.' }
]

const HEALTH_KEYLESS_EXPIRED: HealthCheckItem[] = [
  { id: 'orca', label: 'Orca CLI & bots', status: 'pass', detail: 'Local and paired hosts reachable.' },
  {
    id: 'auth',
    label: 'Keyless sign-in expired',
    status: 'fail',
    detail: 'Your Google Cloud session expired. Sign in again to keep receiving messages.',
    fixAction: 'signin',
    fixLabel: 'Sign in again'
  },
  { id: 'pubsub', label: 'Event stream permission', status: 'pass', detail: 'Subscription consume granted.' },
  { id: 'loop', label: 'Listener loop', status: 'pass', detail: 'Paused until sign-in refreshes.' },
  { id: 'membership', label: 'Chat membership', status: 'pass', detail: '2 paired conversations verified.' }
]

export const SCENARIOS: Record<UiScenarioName, ConnectorUiSnapshot> = {
  'setup-step1': {
    status: 'unconfigured',
    setupStep: 1,
    previewScenario: 'setup-step1',
    bots: BASE_BOTS,
    selectedBotId: 'bot-helper',
    gcloudSignedInAccount: 'alex@example.com',
    projects: BASE_PROJECTS,
    selectedProjectId: 'example-gchat-project',
    preflight: {
      state: 'ready',
      projectId: 'example-gchat-project',
      authMode: 'sa-key',
      keyPolicyBlocked: false,
      billingEnabled: true,
      existingApp: null,
      summary: 'Ready · Secure credential store · No existing Chat app'
    },
    provisionJob: null,
    pairing: null,
    connection: null,
    routes: [],
    threads: [],
    totalTurnsCompleted: 0,
    health: null,
    importState: null,
    lastProbe: SAMPLE_PROBE,
    inlineFeedback: null
  },

  'setup-collision': {
    status: 'unconfigured',
    setupStep: 1,
    previewScenario: 'setup-collision',
    bots: BASE_BOTS,
    selectedBotId: 'bot-helper',
    gcloudSignedInAccount: 'alex@example.com',
    projects: BASE_PROJECTS,
    selectedProjectId: 'himmes-example-001',
    preflight: {
      state: 'collision',
      projectId: 'himmes-example-001',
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
    },
    provisionJob: null,
    pairing: null,
    connection: null,
    routes: [],
    threads: [],
    totalTurnsCompleted: 0,
    health: null,
    importState: null,
    lastProbe: SAMPLE_PROBE,
    inlineFeedback: null
  },

  'setup-provisioning': {
    status: 'unconfigured',
    setupStep: 2,
    previewScenario: 'setup-provisioning',
    bots: BASE_BOTS,
    selectedBotId: 'bot-helper',
    gcloudSignedInAccount: 'alex@example.com',
    projects: BASE_PROJECTS,
    selectedProjectId: 'example-gchat-project',
    preflight: {
      state: 'ready',
      authMode: 'sa-key',
      summary: 'Ready · Secure credential store · No existing Chat app'
    },
    provisionJob: {
      jobId: 'job-prov-01',
      status: 'running',
      percent: 50,
      stages: [
        { id: 'apis', label: 'Enable Google APIs', status: 'done' },
        { id: 'pubsub', label: 'Create Pub/Sub stream', status: 'running' },
        { id: 'chat-app', label: 'Configure Chat app', status: 'pending' },
        { id: 'auth', label: 'Save service account credential', status: 'pending' }
      ],
      propagationHint: 'Waiting for Google permissions (~1 min) · Setup continues in the background'
    },
    pairing: null,
    connection: null,
    routes: [],
    threads: [],
    totalTurnsCompleted: 0,
    health: null,
    importState: null,
    lastProbe: SAMPLE_PROBE,
    inlineFeedback: null
  },

  'setup-pairing': {
    status: 'pairing',
    setupStep: 3,
    previewScenario: 'setup-pairing',
    bots: BASE_BOTS,
    selectedBotId: 'bot-helper',
    gcloudSignedInAccount: 'alex@example.com',
    projects: BASE_PROJECTS,
    selectedProjectId: 'example-gchat-project',
    preflight: {
      state: 'ready',
      authMode: 'sa-key',
      summary: 'Ready · Secure credential store · No existing Chat app'
    },
    provisionJob: {
      jobId: 'job-prov-01',
      status: 'done',
      percent: 100,
      stages: [
        { id: 'apis', label: 'Enable Google APIs', status: 'done' },
        { id: 'pubsub', label: 'Create Pub/Sub stream', status: 'done' },
        { id: 'chat-app', label: 'Configure Chat app', status: 'done' },
        { id: 'auth', label: 'Save service account credential', status: 'done' }
      ]
    },
    pairing: {
      jobId: 'job-pair-01',
      mode: 'dm',
      targetBotId: 'bot-helper',
      code: 'ORCA-7K2M',
      status: 'listening',
      expiresAt: BASE_NOW + 84_000,
      showTroubleshoot: true,
      candidate: null
    },
    connection: makeConnection({ appDisplayName: '@Orca Helper', lastPullAt: BASE_NOW - 2_000 }),
    routes: [],
    threads: [],
    totalTurnsCompleted: 0,
    health: null,
    importState: null,
    lastProbe: SAMPLE_PROBE,
    inlineFeedback: null
  },

  'setup-confirm': {
    status: 'pairing',
    setupStep: 3,
    previewScenario: 'setup-confirm',
    bots: BASE_BOTS,
    selectedBotId: 'bot-helper',
    gcloudSignedInAccount: 'alex@example.com',
    projects: BASE_PROJECTS,
    selectedProjectId: 'example-gchat-project',
    preflight: {
      state: 'ready',
      authMode: 'sa-key',
      summary: 'Ready · Secure credential store · No existing Chat app'
    },
    provisionJob: {
      jobId: 'job-prov-01',
      status: 'done',
      percent: 100,
      stages: [
        { id: 'apis', label: 'Enable Google APIs', status: 'done' },
        { id: 'pubsub', label: 'Create Pub/Sub stream', status: 'done' },
        { id: 'chat-app', label: 'Configure Chat app', status: 'done' },
        { id: 'auth', label: 'Save service account credential', status: 'done' }
      ]
    },
    pairing: {
      jobId: 'job-pair-01',
      mode: 'dm',
      targetBotId: 'bot-helper',
      code: 'ORCA-7K2M',
      status: 'confirming',
      expiresAt: BASE_NOW + 61_000,
      showTroubleshoot: false,
      candidate: {
        senderId: OWNER_USER.id,
        senderName: OWNER_USER.name,
        senderEmail: OWNER_USER.email,
        spaceName: 'spaces/DM_8a2f',
        spaceLabel: 'Direct message',
        spaceType: 'DIRECT_MESSAGE',
        singleUserBotDm: true
      }
    },
    connection: makeConnection({ appDisplayName: '@Orca Helper', lastPullAt: BASE_NOW - 1_000 }),
    routes: [],
    threads: [],
    totalTurnsCompleted: 0,
    health: null,
    importState: null,
    lastProbe: SAMPLE_PROBE,
    inlineFeedback: null
  },

  connected: {
    status: 'connected',
    setupStep: 3,
    previewScenario: 'connected',
    bots: BASE_BOTS,
    selectedBotId: 'bot-helper',
    gcloudSignedInAccount: 'alex@example.com',
    projects: BASE_PROJECTS,
    selectedProjectId: 'example-gchat-project',
    preflight: {
      state: 'ready',
      authMode: 'sa-key',
      summary: 'Ready · Secure credential store · No existing Chat app'
    },
    provisionJob: null,
    pairing: null,
    connection: makeConnection(),
    routes: makeRoutes(true),
    threads: SAMPLE_THREADS,
    totalTurnsCompleted: 2,
    health: {
      checkedAt: BASE_NOW - 12_000,
      allPassed: true,
      items: HEALTH_ALL_PASS
    },
    importState: null,
    lastProbe: SAMPLE_PROBE,
    inlineFeedback: null
  },

  'connected-power-user': {
    status: 'connected',
    setupStep: 3,
    previewScenario: 'connected-power-user',
    bots: BASE_BOTS,
    selectedBotId: 'bot-helper',
    gcloudSignedInAccount: 'alex@example.com',
    projects: BASE_PROJECTS,
    selectedProjectId: 'example-gchat-project',
    preflight: {
      state: 'ready',
      authMode: 'sa-key',
      summary: 'Ready · Secure credential store · No existing Chat app'
    },
    provisionJob: null,
    pairing: null,
    connection: makeConnection(),
    routes: makeRoutes(true),
    threads: SAMPLE_THREADS,
    totalTurnsCompleted: 14,
    health: {
      checkedAt: BASE_NOW - 12_000,
      allPassed: true,
      items: HEALTH_ALL_PASS
    },
    importState: null,
    lastProbe: SAMPLE_PROBE,
    inlineFeedback: null
  },

  'connected-paused': {
    status: 'paused',
    setupStep: 3,
    previewScenario: 'connected-paused',
    bots: BASE_BOTS,
    selectedBotId: 'bot-helper',
    gcloudSignedInAccount: 'alex@example.com',
    projects: BASE_PROJECTS,
    selectedProjectId: 'example-gchat-project',
    preflight: {
      state: 'ready',
      authMode: 'sa-key',
      summary: 'Ready · Secure credential store · No existing Chat app'
    },
    provisionJob: null,
    pairing: null,
    connection: makeConnection({
      desiredState: 'paused',
      capabilities: {
        replies: 'paused',
        decisions: 'read-only',
        proactive: 'ready'
      }
    }),
    routes: makeRoutes(true),
    threads: SAMPLE_THREADS,
    totalTurnsCompleted: 2,
    health: {
      checkedAt: BASE_NOW - 12_000,
      allPassed: true,
      items: HEALTH_ALL_PASS
    },
    importState: null,
    lastProbe: SAMPLE_PROBE,
    inlineFeedback: null
  },

  'connected-remote-offline': {
    status: 'reconnecting',
    setupStep: 3,
    previewScenario: 'connected-remote-offline',
    bots: BASE_BOTS.map((b) =>
      b.id === 'bot-ops' ? { ...b, online: false } : b
    ),
    selectedBotId: 'bot-helper',
    gcloudSignedInAccount: 'alex@example.com',
    projects: BASE_PROJECTS,
    selectedProjectId: 'example-gchat-project',
    preflight: {
      state: 'ready',
      authMode: 'sa-key',
      summary: 'Ready · Secure credential store · No existing Chat app'
    },
    provisionJob: null,
    pairing: null,
    connection: makeConnection({ lastPullAt: BASE_NOW - 8_000 }),
    routes: makeRoutes(false),
    threads: SAMPLE_THREADS,
    totalTurnsCompleted: 4,
    health: {
      checkedAt: BASE_NOW - 8_000,
      allPassed: false,
      items: [
        {
          id: 'orca',
          label: 'Remote host offline',
          status: 'warn',
          detail: 'Google Chat is live, but remote-ops-host is unreachable. Messages for Ops Bot stay queued.',
          fixAction: 'retry-host',
          fixLabel: 'Retry host'
        },
        ...HEALTH_ALL_PASS.slice(1)
      ]
    },
    importState: null,
    lastProbe: SAMPLE_PROBE,
    inlineFeedback: null
  },

  'connected-check-error': {
    status: 'error',
    setupStep: 3,
    previewScenario: 'connected-check-error',
    bots: BASE_BOTS,
    selectedBotId: 'bot-helper',
    gcloudSignedInAccount: 'alex@example.com',
    projects: BASE_PROJECTS,
    selectedProjectId: 'example-gchat-project',
    preflight: {
      state: 'ready',
      authMode: 'keyless',
      summary: 'Ready · Keyless sign-in'
    },
    provisionJob: null,
    pairing: null,
    connection: makeConnection({
      authMode: 'keyless',
      desiredState: 'running',
      capabilities: {
        replies: 'error',
        decisions: 'read-only',
        proactive: 'unavailable'
      }
    }),
    routes: makeRoutes(true),
    threads: SAMPLE_THREADS,
    totalTurnsCompleted: 2,
    health: {
      checkedAt: BASE_NOW - 10_000,
      allPassed: false,
      items: HEALTH_KEYLESS_EXPIRED
    },
    importState: null,
    lastProbe: SAMPLE_PROBE,
    inlineFeedback: null
  },

  'import-himmes-paused': {
    status: 'paused',
    setupStep: 3,
    previewScenario: 'import-himmes-paused',
    bots: BASE_BOTS,
    selectedBotId: 'bot-ops',
    gcloudSignedInAccount: 'alex@example.com',
    projects: BASE_PROJECTS,
    selectedProjectId: 'himmes-example-001',
    preflight: {
      state: 'ready',
      authMode: 'sa-key',
      summary: 'Imported paused · Choose coexistence or takeover'
    },
    provisionJob: null,
    pairing: null,
    connection: makeConnection({
      appDisplayName: '@Himmes Bot',
      projectId: 'himmes-example-001',
      projectNumber: '900000000003',
      topic: 'projects/himmes-example-001/topics/chat-events',
      subscription: 'projects/himmes-example-001/subscriptions/himmes-chat-sub',
      desiredState: 'paused',
      capabilities: {
        replies: 'paused',
        decisions: 'read-only',
        proactive: 'unavailable'
      }
    }),
    routes: [
      {
        id: 'route-himmes-ops',
        mode: 'space',
        spaceName: 'spaces/AAQA_ops',
        spaceLabel: '#himmes-ops',
        botId: 'bot-ops',
        botName: 'Ops Bot',
        environment: 'remote-ops-host',
        hostLabel: 'remote-ops-host',
        hostOnline: true,
        allowedUsers: [OWNER_USER]
      }
    ],
    threads: [],
    totalTurnsCompleted: 0,
    health: null,
    importState: {
      source: 'himmes',
      filePath: '~/.himmes/config.toml',
      himmesDetected: {
        project: 'himmes-example-001',
        subscription: 'himmes-chat-sub',
        space: 'spaces/AAQA_ops',
        listenerRunning: true
      },
      himmesStrategy: 'coexist',
      takeoverConfirmed: false
    },
    lastProbe: SAMPLE_PROBE,
    inlineFeedback: null
  }
}

export function isUiScenarioName(value: unknown): value is UiScenarioName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SCENARIOS, value)
}

export function getScenarioSnapshot(name: UiScenarioName): ConnectorUiSnapshot {
  return JSON.parse(JSON.stringify(SCENARIOS[name])) as ConnectorUiSnapshot
}

export function createDefaultSetupSnapshot(
  lastProbe: RuntimeProbeResult | null
): ConnectorUiSnapshot {
  const base = getScenarioSnapshot('setup-step1')
  return {
    ...base,
    previewScenario: null,
    selectedBotId: 'bot-helper',
    selectedProjectId: null,
    gcloudSignedInAccount: null,
    projects: [],
    preflight: {
      state: 'idle',
      authMode: 'sa-key',
      summary: 'Select a bot and Google Cloud project to check readiness.'
    },
    lastProbe
  }
}
