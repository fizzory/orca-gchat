// Native Orca `ui: "components"` panel for the Google Chat Bot Connector.
// Aligned to Orca's messaging connectors (Telegram, Slack, Discord, Feishu/Lark):
// borderless surfaces, inline-end actions, minimal copy, inline undo, progressive disclosure.
import {
  atom,
  Badge,
  Box,
  Button,
  Checkbox,
  Code,
  Collapsible,
  EmptyState,
  Field,
  files,
  Heading,
  IconButton,
  Input,
  plugin,
  Progress,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  shell,
  Skeleton,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext,
  type Tone
} from 'orca'
import type {
  AllowedUser,
  ConnectorUiSnapshot,
  HealthCheckItem,
  ListenerStatus,
  RouteRecord,
  RuntimeProbeResult
} from './protocol'

const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/
const UNDO_GRACE_MS = 4000

type PendingRouteUndo = { route: RouteRecord; index: number }
type PendingUserUndo = { routeId: string; user: AllowedUser; index: number }

const snapshotAtom = atom<ConnectorUiSnapshot | null>(null)
const loadErrorAtom = atom<string | null>(null)
const busyAtom = atom<string | null>(null) // 'check' | 'toggle' | 'provision' | 'pair' | 'probe' | null
const settingsOpenAtom = atom(false)
const addPersonOpenAtom = atom(false)
const editingRouteIdAtom = atom<string | null>(null)
const confirmDisconnectAtom = atom(false)
const manualProjectModeAtom = atom(false)
const manualProjectDraftAtom = atom('')
const manualProjectTouchedAtom = atom(false)
const projectSearchAtom = atom('')
const threadSearchAtom = atom('')
const importPathAtom = atom('')
const showProjectPickerAtom = atom(false)
const pendingRouteUndosAtom = atom<Record<string, PendingRouteUndo>>({})
const pendingUserUndosAtom = atom<Record<string, PendingUserUndo>>({})

const routeUndoTimers = new Map<string, ReturnType<typeof setTimeout>>()
const userUndoTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearAllTimers(): void {
  for (const timer of routeUndoTimers.values()) clearTimeout(timer)
  routeUndoTimers.clear()
  for (const timer of userUndoTimers.values()) clearTimeout(timer)
  userUndoTimers.clear()
}

function resetTransientUi(): void {
  set(busyAtom, null)
  set(editingRouteIdAtom, null)
  set(confirmDisconnectAtom, false)
  set(addPersonOpenAtom, false)
  set(pendingRouteUndosAtom, {})
  set(pendingUserUndosAtom, {})
}

function statusBadgeMeta(status: ListenerStatus): { label: string; tone: Tone } {
  switch (status) {
    case 'connected':
      return { label: 'Connected', tone: 'success' }
    case 'paused':
      return { label: 'Paused', tone: 'neutral' }
    case 'pairing':
      return { label: 'Pairing', tone: 'accent' }
    case 'reconnecting':
      return { label: 'Reconnecting', tone: 'warning' }
    case 'error':
      return { label: 'Needs attention', tone: 'danger' }
    default:
      return { label: 'Not connected', tone: 'neutral' }
  }
}

function formatCountdown(expiresAt: number): string {
  const remainingSec = Math.max(0, Math.round((expiresAt - Date.now()) / 1000))
  const clamped = remainingSec > 600 ? 84 : remainingSec
  const min = Math.floor(clamped / 60)
  const sec = String(clamped % 60).padStart(2, '0')
  return `${min}:${sec}`
}

async function applyRequest<T>(
  busyKey: string | null,
  action: () => Promise<T>,
  onDone?: (result: T) => void
): Promise<void> {
  if (busyKey) set(busyAtom, busyKey)
  set(loadErrorAtom, null)
  try {
    const result = await action()
    if (onDone) onDone(result)
  } catch (err) {
    set(loadErrorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    if (busyKey && read(busyAtom) === busyKey) set(busyAtom, null)
  }
}

async function refreshSnapshot(): Promise<void> {
  await applyRequest(
    null,
    () => plugin.request('ui.snapshot'),
    (snap) => {
      set(snapshotAtom, snap)
      set(manualProjectDraftAtom, snap.selectedProjectId ?? '')
    }
  )
}

async function handleSelectBot(botId: string): Promise<void> {
  await applyRequest(
    null,
    () => plugin.request('ui.selectBot', { botId }),
    (next) => set(snapshotAtom, next)
  )
}

async function handleSelectProject(projectId: string): Promise<void> {
  set(showProjectPickerAtom, false)
  set(manualProjectDraftAtom, projectId)
  await applyRequest(
    null,
    () => plugin.request('ui.selectProject', { projectId }),
    (next) => set(snapshotAtom, next)
  )
}

async function handleStartProvision(useExistingApp = false): Promise<void> {
  const snap = read(snapshotAtom)
  if (!snap || !snap.selectedBotId || !snap.selectedProjectId) return
  await applyRequest(
    'provision',
    () =>
      plugin.request('ui.startProvision', {
        botId: snap.selectedBotId!,
        projectId: snap.selectedProjectId!,
        authMode: snap.preflight.authMode,
        useExistingApp
      }),
    (next) => set(snapshotAtom, next)
  )
}

async function handleCancelProvision(): Promise<void> {
  await applyRequest(
    'provision',
    () => plugin.request('ui.cancelProvision'),
    (next) => set(snapshotAtom, next)
  )
}

async function handleRetryProvision(): Promise<void> {
  await applyRequest(
    'provision',
    () => plugin.request('ui.retryProvision'),
    (next) => set(snapshotAtom, next)
  )
}

async function handleStartPairing(mode: 'dm' | 'space', botId?: string): Promise<void> {
  set(addPersonOpenAtom, false)
  await applyRequest(
    'pair',
    () => plugin.request('ui.startPairing', { mode, ...(botId ? { botId } : {}) }),
    (next) => set(snapshotAtom, next)
  )
}

async function handleCancelPairing(): Promise<void> {
  await applyRequest(
    'pair',
    () => plugin.request('ui.cancelPairing'),
    (next) => set(snapshotAtom, next)
  )
}

async function handleConfirmPairing(approve: boolean): Promise<void> {
  await applyRequest(
    'pair',
    () => plugin.request('ui.confirmPairing', { approve }),
    (next) => set(snapshotAtom, next)
  )
}

async function handleToggleListener(active: boolean): Promise<void> {
  await applyRequest(
    'toggle',
    () => plugin.request('ui.toggleListener', { active }),
    (next) => set(snapshotAtom, next)
  )
}

async function handleRunCheck(): Promise<void> {
  await applyRequest(
    'check',
    () => plugin.request('ui.runCheck'),
    (next) => set(snapshotAtom, next)
  )
}

async function handleReassignBot(routeId: string, botId: string): Promise<void> {
  set(editingRouteIdAtom, null)
  await applyRequest(
    null,
    () => plugin.request('ui.reassignRouteBot', { routeId, botId }),
    (next) => set(snapshotAtom, next)
  )
}

function handleSoftRemoveRoute(route: RouteRecord, index: number): void {
  const existing = routeUndoTimers.get(route.id)
  if (existing) clearTimeout(existing)

  set(pendingRouteUndosAtom, {
    ...read(pendingRouteUndosAtom),
    [route.id]: { route, index }
  })

  const timer = setTimeout(() => {
    routeUndoTimers.delete(route.id)
    const cur = { ...read(pendingRouteUndosAtom) }
    delete cur[route.id]
    set(pendingRouteUndosAtom, cur)
    void applyRequest(
      null,
      () => plugin.request('ui.removeRoute', { routeId: route.id }),
      (next) => set(snapshotAtom, next)
    )
  }, UNDO_GRACE_MS)

  routeUndoTimers.set(route.id, timer)
}

function handleUndoRemoveRoute(routeId: string): void {
  const timer = routeUndoTimers.get(routeId)
  if (timer) {
    clearTimeout(timer)
    routeUndoTimers.delete(routeId)
  }
  const cur = read(pendingRouteUndosAtom)
  const entry = cur[routeId]
  const nextMap = { ...cur }
  delete nextMap[routeId]
  set(pendingRouteUndosAtom, nextMap)

  const snap = read(snapshotAtom)
  if (entry && snap && !snap.routes.some((r) => r.id === routeId)) {
    void applyRequest(
      null,
      () => plugin.request('ui.restoreRoute', { route: entry.route, index: entry.index }),
      (next) => set(snapshotAtom, next)
    )
  }
}

function handleSoftRemoveUser(routeId: string, user: AllowedUser, index: number): void {
  const key = `${routeId}:${user.id}`
  const existing = userUndoTimers.get(key)
  if (existing) clearTimeout(existing)

  set(pendingUserUndosAtom, {
    ...read(pendingUserUndosAtom),
    [key]: { routeId, user, index }
  })

  const timer = setTimeout(() => {
    userUndoTimers.delete(key)
    const cur = { ...read(pendingUserUndosAtom) }
    delete cur[key]
    set(pendingUserUndosAtom, cur)
    void applyRequest(
      null,
      () => plugin.request('ui.removeAllowedUser', { routeId, userId: user.id }),
      (next) => set(snapshotAtom, next)
    )
  }, UNDO_GRACE_MS)

  userUndoTimers.set(key, timer)
}

function handleUndoRemoveUser(key: string): void {
  const timer = userUndoTimers.get(key)
  if (timer) {
    clearTimeout(timer)
    userUndoTimers.delete(key)
  }
  const cur = read(pendingUserUndosAtom)
  const entry = cur[key]
  const nextMap = { ...cur }
  delete nextMap[key]
  set(pendingUserUndosAtom, nextMap)

  const snap = read(snapshotAtom)
  const route = snap?.routes.find((r) => r.id === entry?.routeId)
  if (entry && route && !route.allowedUsers.some((u) => u.id === entry.user.id)) {
    void applyRequest(
      null,
      () =>
        plugin.request('ui.restoreAllowedUser', {
          routeId: entry.routeId,
          user: entry.user,
          index: entry.index
        }),
      (next) => set(snapshotAtom, next)
    )
  }
}

async function handleSetHimmesStrategy(
  strategy: 'coexist' | 'takeover',
  takeoverConfirmed = false
): Promise<void> {
  await applyRequest(
    null,
    () => plugin.request('ui.setHimmesStrategy', { strategy, takeoverConfirmed }),
    (next) => set(snapshotAtom, next)
  )
}

async function handleDisconnect(): Promise<void> {
  set(confirmDisconnectAtom, false)
  set(settingsOpenAtom, false)
  await applyRequest(
    'toggle',
    () => plugin.request('ui.disconnect'),
    (next) => set(snapshotAtom, next)
  )
}

async function handleRunProbe(): Promise<void> {
  await applyRequest(
    'probe',
    () => plugin.request('probe.runtime', { runCli: true }),
    (probe) => {
      const snap = read(snapshotAtom)
      if (snap) set(snapshotAtom, { ...snap, lastProbe: probe })
    }
  )
}

async function handleGcloudSignIn(): Promise<void> {
  await applyRequest(
    'provision',
    () => plugin.request('ui.gcloudSignIn', undefined, { timeoutMs: 120_000 }),
    (next) => set(snapshotAtom, next)
  )
}

async function handleImportConfig(): Promise<void> {
  const filePath = read(importPathAtom).trim()
  if (!filePath) return
  await applyRequest(
    'provision',
    () => plugin.request('ui.importConfig', { filePath }),
    (next) => {
      set(snapshotAtom, next)
      set(importPathAtom, '')
    }
  )
}

async function handleExportProfile(): Promise<void> {
  await applyRequest(
    null,
    async () => {
      const exported = await plugin.request('ui.exportProfile')
      await files.saveAs({
        suggestedName: exported.suggestedName,
        mimeType: 'application/json',
        data: exported.json
      })
    }
  )
}

async function openExternalSafe(url: string): Promise<void> {
  try {
    await shell.openExternal(url)
  } catch (err) {
    set(loadErrorAtom, err instanceof Error ? err.message : String(err))
  }
}

function handleHealthFix(item: HealthCheckItem): void {
  if (!item.fixAction) return
  if (item.fixAction === 'run-probe') {
    void handleRunProbe()
    return
  }
  void applyRequest(
    'check',
    () => plugin.request('ui.healthFix', { action: item.fixAction! }),
    (next) => set(snapshotAtom, next)
  )
}

function renderProbeSummary(probe: RuntimeProbeResult) {
  const apisOk = probe.fetchAvailable && probe.cryptoAvailable && probe.childProcessAvailable
  return (
    <Box background="muted" radius="md" padding="xs">
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Text size="xs" muted>Node {probe.nodeVersion} · {probe.platform}</Text>
          <Badge tone={apisOk ? 'success' : 'danger'}>{apisOk ? 'Ready' : 'Missing'}</Badge>
        </Row>
        <Row justify="between" align="center">
          <Text size="xs" muted>Secrets protection</Text>
          <Badge tone={probe.secretsProtection === 'os-keyring' ? 'success' : 'warning'}>
            {probe.secretsProtection}
          </Badge>
        </Row>
        <Stack gap="xs">
          <Row justify="between" align="center">
            <Text size="xs" muted>Orca CLI</Text>
            <Badge tone={probe.orcaBin.resolved ? 'success' : 'danger'}>
              {probe.orcaBin.resolved ? probe.orcaBin.source ?? 'Found' : 'Missing'}
            </Badge>
          </Row>
          {probe.orcaBin.resolved ? <Code block>{probe.orcaBin.resolved}</Code> : null}
        </Stack>
        <Stack gap="xs">
          <Row justify="between" align="center">
            <Text size="xs" muted>gcloud CLI (optional)</Text>
            <Badge tone={probe.gcloudBin.resolved ? 'success' : 'neutral'}>
              {probe.gcloudBin.resolved ? probe.gcloudBin.source ?? 'Found' : 'Not found'}
            </Badge>
          </Row>
          {probe.gcloudBin.resolved ? <Code block>{probe.gcloudBin.resolved}</Code> : null}
        </Stack>
        <Row justify="between" align="center">
          <Text size="xs" muted>Bot discovery</Text>
          <Badge tone={probe.botList.ok ? 'success' : probe.botList.attempted ? 'danger' : 'neutral'}>
            {probe.botList.ok
              ? `${probe.botList.botCount ?? 0} bots`
              : probe.botList.attempted
                ? 'Failed'
                : 'Skipped'}
          </Badge>
        </Row>
        {probe.botList.error ? (
          <Text size="xs" tone="danger">{probe.botList.error}</Text>
        ) : null}
      </Stack>
    </Box>
  )
}

function renderCompletedStep(summary: string, actionLabel: string, onAction: () => void) {
  return (
    <Box background="muted" radius="md" paddingX="sm" paddingY="xs">
      <Row justify="between" align="center" gap="xs">
        <Text size="xs" truncate>{`✓ ${summary}`}</Text>
        <Button variant="ghost" size="xs" onPress={onAction}>
          {actionLabel}
        </Button>
      </Row>
    </Box>
  )
}

function renderSetupStep1(snap: ConnectorUiSnapshot) {
  const isBusy = read(busyAtom) === 'provision'
  const manualMode = read(manualProjectModeAtom)
  const manualDraft = read(manualProjectDraftAtom)
  const manualTouched = read(manualProjectTouchedAtom)
  const search = read(projectSearchAtom).trim().toLowerCase()
  const showPickerOverride = read(showProjectPickerAtom)

  const botOptions = snap.bots.map((b) => ({
    value: b.id,
    label: `${b.name} · ${b.hostLabel}${b.online ? '' : ' (offline)'}`
  }))

  const filteredProjects = search
    ? snap.projects.filter(
        (p) =>
          p.id.toLowerCase().includes(search) ||
          p.displayName.toLowerCase().includes(search)
      )
    : snap.projects
  const projectOptions = filteredProjects.slice(0, 50).map((p) => ({
    value: p.id,
    label: `${p.id} · ${p.displayName}`
  }))

  const manualInvalid =
    manualMode && manualTouched && manualDraft.trim().length > 0 && !PROJECT_ID_RE.test(manualDraft.trim())

  const isCollision = snap.preflight.state === 'collision' && !showPickerOverride
  const canConnect =
    Boolean(snap.selectedBotId) &&
    Boolean(snap.selectedProjectId) &&
    snap.preflight.state === 'ready' &&
    !isBusy

  const disabledReason = !snap.selectedBotId || !snap.selectedProjectId
    ? 'Pick a bot and project first'
    : snap.preflight.state === 'signed-out'
      ? 'Sign in to Google Cloud first'
      : snap.preflight.state === 'checking'
        ? 'Checking project...'
        : snap.preflight.state === 'missing-iam'
          ? 'Missing required permissions'
          : snap.preflight.state === 'error'
            ? 'Fix project ID to continue'
            : null

  return (
    <Stack gap="sm">
      <Box background="card" radius="md" padding="sm">
        <Stack gap="sm">
          <Heading level={3}>1. Bot & Google project</Heading>

          <Select
            label="Bot"
            value={snap.selectedBotId ?? undefined}
            placeholder="Select a bot"
            options={botOptions}
            onChange={(botId) => void handleSelectBot(botId)}
          />

          <Stack gap="xs">
            <Row justify="between" align="center" wrap>
              <Text size="xs" weight="medium">Google Cloud project</Text>
              {snap.gcloudSignedInAccount ? (
                <Text size="xs" muted truncate>{snap.gcloudSignedInAccount}</Text>
              ) : (
                <Button
                  variant="ghost"
                  size="xs"
                  icon="open-external"
                  disabled={isBusy}
                  onPress={() => void handleGcloudSignIn()}
                >
                  Sign in to Google
                </Button>
              )}
            </Row>

            {snap.projects.length > 8 && !manualMode ? (
              <Input
                label="Filter projects"
                labelHidden
                type="search"
                placeholder="Search projects..."
                value={read(projectSearchAtom)}
                onChange={(val) => set(projectSearchAtom, val)}
              />
            ) : null}

            {!manualMode && snap.projects.length > 0 ? (
              <Select
                label="Google Cloud project"
                labelHidden
                value={snap.selectedProjectId ?? undefined}
                placeholder="Select a project"
                options={projectOptions}
                onChange={(projectId) => void handleSelectProject(projectId)}
              />
            ) : (
              <Field
                label="Project ID"
                description="Lowercase letters, digits, and hyphens"
                error={
                  manualInvalid
                    ? 'Use 6–30 lowercase letters, digits, or hyphens.'
                    : undefined
                }
              >
                <Input
                  label="Project ID"
                  labelHidden
                  placeholder="my-gcp-project-123456"
                  value={manualDraft}
                  invalid={manualInvalid}
                  onChange={(val) => {
                    set(manualProjectDraftAtom, val)
                    set(manualProjectTouchedAtom, true)
                  }}
                  onSubmit={(val) => void handleSelectProject(val)}
                />
              </Field>
            )}

            <Row justify="between" align="center">
              <Button
                variant="ghost"
                size="xs"
                onPress={() => {
                  const nextManual = !manualMode
                  set(manualProjectModeAtom, nextManual)
                  if (!nextManual && snap.selectedProjectId) {
                    set(manualProjectDraftAtom, snap.selectedProjectId)
                  }
                }}
              >
                {manualMode ? 'Use project list' : 'Enter project ID manually'}
              </Button>
              {manualMode && manualDraft.trim() ? (
                <Button
                  variant="outline"
                  size="xs"
                  onPress={() => void handleSelectProject(manualDraft)}
                >
                  Check project
                </Button>
              ) : null}
            </Row>
          </Stack>

          {/* Inline Preflight Status */}
          {snap.preflight.state === 'checking' ? (
            <Row gap="xs" align="center">
              <Spinner label="Checking project" />
              <Text size="xs" muted>Checking project...</Text>
            </Row>
          ) : null}

          {snap.preflight.state === 'ready' ? (
            <Row gap="xs" align="center">
              <Badge tone="success">Ready</Badge>
              <Text size="xs" muted>
                {snap.preflight.keyPolicyBlocked
                  ? 'Org policy blocks keys · using keyless sign-in'
                  : snap.preflight.summary.replace(/^Ready\s*·\s*/i, '')}
              </Text>
            </Row>
          ) : null}

          {isCollision && snap.preflight.existingApp ? (
            <Box background="muted" radius="md" padding="xs">
              <Stack gap="xs">
                <Row justify="between" align="center" gap="xs">
                  <Text size="xs" weight="semibold" tone="warning">
                    {snap.preflight.summary}
                  </Text>
                  <Badge tone="warning">In use</Badge>
                </Row>
                {snap.preflight.detail ? (
                  <Text size="xs" muted>{snap.preflight.detail}</Text>
                ) : null}
                <Row justify="end" gap="xs" wrap>
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={isBusy}
                    onPress={() => void handleStartProvision(true)}
                  >
                    Use existing app
                  </Button>
                  <Button
                    variant="solid"
                    tone="accent"
                    size="xs"
                    onPress={() => {
                      const alternate = snap.projects.find((p) => p.id !== snap.selectedProjectId)
                      if (alternate) {
                        void handleSelectProject(alternate.id)
                      } else {
                        set(showProjectPickerAtom, true)
                      }
                    }}
                  >
                    Pick another project
                  </Button>
                </Row>
              </Stack>
            </Box>
          ) : null}

          {snap.preflight.state === 'signed-out' ? (
            <Box background="muted" radius="md" padding="xs">
              <Stack gap="xs">
                <Row justify="between" align="center" gap="xs">
                  <Text size="xs" weight="semibold" tone="warning">
                    {snap.preflight.summary}
                  </Text>
                  <Badge tone="warning">Sign in</Badge>
                </Row>
                <Row justify="end">
                  <Button
                    variant="solid"
                    tone="accent"
                    size="xs"
                    disabled={isBusy}
                    onPress={() => void handleGcloudSignIn()}
                  >
                    Sign in again
                  </Button>
                </Row>
              </Stack>
            </Box>
          ) : null}

          {snap.preflight.state === 'missing-iam' ? (
            <Box background="muted" radius="md" padding="xs">
              <Stack gap="xs">
                <Text size="xs" weight="semibold" tone="danger">
                  {snap.preflight.summary}
                </Text>
                {snap.preflight.missingPermissions?.length ? (
                  <Code block>{snap.preflight.missingPermissions.join('\n')}</Code>
                ) : null}
              </Stack>
            </Box>
          ) : null}

          {snap.preflight.state === 'error' ? (
            <Text size="xs" tone="danger">
              {snap.preflight.detail ?? snap.preflight.summary}
            </Text>
          ) : null}

          {!isCollision ? (
            <Row justify="end" align="center" gap="xs" wrap>
              {!canConnect && disabledReason ? (
                <Text size="xs" muted>{disabledReason}</Text>
              ) : null}
              <Button
                variant="solid"
                tone="accent"
                disabled={!canConnect}
                onPress={() => void handleStartProvision(false)}
              >
                Connect Google Chat
              </Button>
            </Row>
          ) : null}
        </Stack>
      </Box>

      <Collapsible title="Use existing setup or admin profile">
        <Stack gap="xs">
          <Field
            label="Profile or himmes config path"
            description="Credential-free JSON profile or paused ~/.himmes/config.toml"
          >
            <Input
              label="Profile or himmes config path"
              labelHidden
              placeholder="~/.himmes/config.toml"
              value={read(importPathAtom)}
              onChange={(val) => set(importPathAtom, val)}
              onSubmit={() => void handleImportConfig()}
            />
          </Field>
          <Row justify="end" gap="xs">
            <Button
              variant="outline"
              size="xs"
              icon="open-external"
              onPress={() => void openExternalSafe('https://console.cloud.google.com/apis/api/chat.googleapis.com')}
            >
              Manual Console guide
            </Button>
            <Button
              variant="solid"
              tone="accent"
              size="xs"
              disabled={!read(importPathAtom).trim() || isBusy}
              onPress={() => void handleImportConfig()}
            >
              Import
            </Button>
          </Row>
        </Stack>
      </Collapsible>
    </Stack>
  )
}

function renderSetupStep2(snap: ConnectorUiSnapshot) {
  const bot = snap.bots.find((b) => b.id === snap.selectedBotId)
  const job = snap.provisionJob
  const isBusy = read(busyAtom) === 'provision'

  return (
    <Stack gap="sm">
      {renderCompletedStep(
        `1. ${bot ? `${bot.name} · ${bot.hostLabel}` : 'Bot'} · ${snap.selectedProjectId ?? ''}`,
        'Change',
        () => void handleCancelProvision()
      )}

      <Box background="card" radius="md" padding="sm">
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Heading level={3}>2. Configuring Google Chat</Heading>
            {job ? (
              <Badge
                tone={
                  job.status === 'done'
                    ? 'success'
                    : job.status === 'failed'
                      ? 'danger'
                      : job.status === 'needs-console'
                        ? 'warning'
                        : 'accent'
                }
              >
                {job.status === 'done'
                  ? 'Ready'
                  : job.status === 'failed'
                    ? 'Failed'
                    : job.status === 'needs-console'
                      ? 'Action needed'
                      : `${job.percent}%`}
              </Badge>
            ) : null}
          </Row>

          {job ? (
            <Stack gap="xs">
              <Progress label="Connecting Google Chat" labelHidden value={job.percent} />
              <Stack gap="xs">
                {job.stages.map((stage, idx) => (
                  <Row key={stage.id} justify="between" align="center" gap="xs">
                    <Text size="xs" muted={stage.status === 'pending'}>
                      {`${idx + 1}/${job.stages.length} ${stage.label}`}
                    </Text>
                    <Badge
                      tone={
                        stage.status === 'done'
                          ? 'success'
                          : stage.status === 'running'
                            ? 'accent'
                            : stage.status === 'failed'
                              ? 'danger'
                              : 'neutral'
                      }
                    >
                      {stage.status === 'done'
                        ? 'Done'
                        : stage.status === 'running'
                          ? 'Running'
                          : stage.status === 'failed'
                            ? 'Failed'
                            : 'Pending'}
                    </Badge>
                  </Row>
                ))}
              </Stack>

              {job.propagationHint ? (
                <Text size="xs" muted>{job.propagationHint}</Text>
              ) : null}

              {job.error ? (
                <Text size="xs" tone="danger">{job.error}</Text>
              ) : null}

              {job.status === 'needs-console' && job.consoleItems?.length ? (
                <Box background="muted" radius="md" padding="xs">
                  <Stack gap="xs">
                    {job.consoleItems.map((ci) => (
                      <Field key={ci.label} label={ci.label} description={ci.hint}>
                        <Input label={ci.label} labelHidden value={ci.value} />
                      </Field>
                    ))}
                    {job.consoleUrl ? (
                      <Row justify="end">
                        <Button
                          variant="solid"
                          tone="accent"
                          size="xs"
                          icon="open-external"
                          onPress={() => void openExternalSafe(job.consoleUrl!)}
                        >
                          Open Google Cloud Console
                        </Button>
                      </Row>
                    ) : null}
                  </Stack>
                </Box>
              ) : null}

              <Row justify="end" gap="xs">
                <Button variant="ghost" size="xs" disabled={isBusy} onPress={() => void handleCancelProvision()}>
                  Cancel
                </Button>
                {job.status === 'failed' ? (
                  <Button
                    variant="solid"
                    tone="accent"
                    size="xs"
                    disabled={isBusy}
                    onPress={() => void handleRetryProvision()}
                  >
                    Retry step
                  </Button>
                ) : null}
              </Row>
            </Stack>
          ) : null}
        </Stack>
      </Box>
    </Stack>
  )
}

function renderSetupStep3(snap: ConnectorUiSnapshot) {
  const pairing = snap.pairing
  if (!pairing) return null

  const bot = snap.bots.find((b) => b.id === pairing.targetBotId)
  const isBusy = read(busyAtom) === 'pair'
  const isSecondPlus = snap.routes.length > 0
  const appName = snap.connection?.appDisplayName ?? '@Orca Helper'
  const countdown = formatCountdown(pairing.expiresAt)

  return (
    <Stack gap="sm">
      {!isSecondPlus ? (
        <Stack gap="xs">
          {renderCompletedStep(
            `1. ${bot ? `${bot.name} · ${bot.hostLabel}` : 'Bot'} · ${snap.selectedProjectId ?? ''}`,
            'Change',
            () => void handleCancelPairing()
          )}
          {renderCompletedStep(
            `2. ${appName} configured`,
            'Details',
            () => set(settingsOpenAtom, !read(settingsOpenAtom))
          )}
        </Stack>
      ) : null}

      <Box background="card" radius="md" padding="sm">
        {pairing.status === 'confirming' || pairing.status === 'sending-reply' ? (
          <Stack gap="sm">
            <Row justify="between" align="center">
              <Heading level={3}>Confirm destination</Heading>
              <Badge tone="accent">Matched</Badge>
            </Row>

            {pairing.candidate ? (
              <Box background="muted" radius="md" padding="xs">
                <Stack gap="xs">
                  <Text size="xs" weight="semibold">
                    {`${pairing.candidate.spaceLabel} · ${pairing.candidate.senderName}`}
                  </Text>
                  <Text size="xs" muted>{pairing.candidate.senderEmail}</Text>
                  <Text size="xs" muted>
                    {`Target bot: ${bot ? `${bot.name} · ${bot.hostLabel}` : pairing.targetBotId}`}
                  </Text>
                </Stack>
              </Box>
            ) : null}

            <Text size="xs" muted>
              Requests run with your access. Approvals stay in Orca.
            </Text>

            <Row justify="end" gap="xs" wrap>
              <Button
                variant="ghost"
                size="xs"
                disabled={isBusy}
                onPress={() => void handleConfirmPairing(false)}
              >
                Reject
              </Button>
              <Button
                variant="solid"
                tone="accent"
                size="xs"
                disabled={isBusy || pairing.status === 'sending-reply'}
                onPress={() => void handleConfirmPairing(true)}
              >
                {pairing.status === 'sending-reply'
                  ? 'Sending test reply...'
                  : 'Confirm & send test reply'}
              </Button>
            </Row>
          </Stack>
        ) : (
          <Stack gap="sm">
            <Row justify="between" align="center">
              <Heading level={3}>
                {isSecondPlus ? 'Add conversation' : '3. Pair & verify'}
              </Heading>
              <IconButton
                icon="close"
                label="Cancel pairing"
                variant="ghost"
                size="xs"
                disabled={isBusy}
                onPress={() => void handleCancelPairing()}
              />
            </Row>

            <RadioGroup
              label="Conversation type"
              labelHidden
              orientation="horizontal"
              value={pairing.mode}
              options={[
                { value: 'dm', label: 'Direct message' },
                { value: 'space', label: 'Space (@mention)' }
              ]}
              onChange={(mode) =>
                void handleStartPairing(
                  mode === 'space' ? 'space' : 'dm',
                  pairing.targetBotId
                )
              }
            />

            <Field label="Pairing code" description="Select and press ⌘C">
              <Row gap="xs" align="center">
                <Box grow>
                  <Input
                    label="Pairing code"
                    labelHidden
                    value={pairing.code}
                  />
                </Box>
                <Button
                  variant="outline"
                  size="sm"
                  icon="open-external"
                  onPress={() => void openExternalSafe('https://chat.google.com')}
                >
                  Open Chat
                </Button>
              </Row>
            </Field>

            <Text size="xs" muted>
              {pairing.mode === 'dm'
                ? isSecondPlus
                  ? `DM ${pairing.code} to ${appName}.`
                  : `Send ${pairing.code} to ${appName} in Google Chat.`
                : isSecondPlus
                  ? `Mention ${appName} with ${pairing.code}.`
                  : `Mention ${appName} with ${pairing.code} in the Space.`}
            </Text>

            <Row justify="between" align="center" gap="xs">
              <Row gap="xs" align="center">
                <Spinner label="Listening for pairing code" labelHidden />
                <Text size="xs" muted>{`Listening · ${countdown} left`}</Text>
              </Row>
              <Button
                variant="ghost"
                size="xs"
                disabled={isBusy}
                onPress={() => void handleStartPairing(pairing.mode, pairing.targetBotId)}
              >
                New code
              </Button>
            </Row>

            {pairing.showTroubleshoot ? (
              <Collapsible title="Not seeing app?">
                <Stack gap="xs">
                  <Text size="xs" muted>
                    {`In Google Chat, open New chat, search ${appName}, and confirm you are signed in with ${snap.gcloudSignedInAccount ?? 'your tester account'}.`}
                  </Text>
                  <Text size="xs" muted>
                    For a Space, pick the app from @ autocomplete and confirm Add to space.
                  </Text>
                </Stack>
              </Collapsible>
            ) : null}
          </Stack>
        )}
      </Box>
    </Stack>
  )
}

function renderHimmesMigrationGate(snap: ConnectorUiSnapshot) {
  const imp = snap.importState
  if (!imp || imp.source !== 'himmes' || !imp.himmesDetected) return null

  const canResume =
    imp.himmesStrategy === 'coexist' ||
    (imp.himmesStrategy === 'takeover' && imp.takeoverConfirmed)

  return (
    <Box background="card" radius="md" padding="sm">
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Heading level={3}>Imported paused from himmes</Heading>
          <Badge tone="warning">Paused</Badge>
        </Row>

        <Text size="xs" muted>
          {`Detected subscription "${imp.himmesDetected.subscription}" on ${imp.himmesDetected.project}. Resuming directly would split events with himmes.`}
        </Text>

        <RadioGroup
          label="Migration mode"
          value={imp.himmesStrategy}
          options={[
            {
              value: 'coexist',
              label: 'Coexist safely (Recommended)',
              description: 'Separate pull subscription on the same topic for disjoint Spaces.'
            },
            {
              value: 'takeover',
              label: 'Take over from himmes',
              description: 'Stop the himmes listener first so only Orca pulls this subscription.'
            }
          ]}
          onChange={(val) =>
            void handleSetHimmesStrategy(val === 'takeover' ? 'takeover' : 'coexist', false)
          }
        />

        {imp.himmesStrategy === 'takeover' ? (
          <Checkbox
            label="I stopped the himmes listener and disabled its auto-restart"
            checked={imp.takeoverConfirmed}
            onChange={(checked) => void handleSetHimmesStrategy('takeover', checked)}
          />
        ) : null}

        <Row justify="end" align="center" gap="xs" wrap>
          {!canResume ? (
            <Text size="xs" muted>Confirm himmes is stopped first</Text>
          ) : null}
          <Button
            variant="solid"
            tone="accent"
            size="sm"
            disabled={!canResume}
            onPress={() => void handleToggleListener(true)}
          >
            {imp.himmesStrategy === 'coexist' ? 'Create subscription & resume' : 'Take over & resume'}
          </Button>
        </Row>
      </Stack>
    </Box>
  )
}

function renderConnectedDashboard(snap: ConnectorUiSnapshot) {
  const conn = snap.connection
  if (!conn) return null

  const editingRouteId = read(editingRouteIdAtom)
  const addPersonOpen = read(addPersonOpenAtom)
  const settingsOpen = read(settingsOpenAtom)
  const confirmDisconnect = read(confirmDisconnectAtom)
  const pendingRouteUndos = read(pendingRouteUndosAtom)
  const pendingUserUndos = read(pendingUserUndosAtom)
  const threadQuery = read(threadSearchAtom).trim().toLowerCase()
  const isProbing = read(busyAtom) === 'probe'

  const botSelectOptions = snap.bots.map((b) => ({
    value: b.id,
    label: `${b.name} · ${b.hostLabel}${b.online ? '' : ' (offline)'}`
  }))

  const failingHealth = snap.health?.items.filter((i) => i.status !== 'pass') ?? []
  const spaceRoutes = snap.routes.filter((r) => r.mode === 'space')

  // Deduplicate allowed users across routes for the native "Who can ask" list.
  const userRows: { routeId: string; user: AllowedUser; index: number; key: string }[] = []
  const seenUsers = new Set<string>()
  for (const route of snap.routes) {
    route.allowedUsers.forEach((user, index) => {
      if (seenUsers.has(user.id)) return
      seenUsers.add(user.id)
      userRows.push({ routeId: route.id, user, index, key: `${route.id}:${user.id}` })
    })
  }

  const filteredThreads = threadQuery
    ? snap.threads.filter(
        (t) =>
          t.title.toLowerCase().includes(threadQuery) ||
          t.routeLabel.toLowerCase().includes(threadQuery) ||
          t.botName.toLowerCase().includes(threadQuery)
      )
    : snap.threads

  const howToAskText = `DM ${conn.appDisplayName}, or mention it in a Space. Send /new in DM to reset.`

  return (
    <Stack gap="md">
      <Text size="xs" muted>
        {`${conn.appDisplayName} · Listener runs on ${conn.hostMachineLabel}`}
      </Text>

      {/* Paused himmes migration gate */}
      {snap.importState?.source === 'himmes' && snap.status === 'paused'
        ? renderHimmesMigrationGate(snap)
        : null}

      {/* Inline non-pass health checks auto-expand with 1-click fixes */}
      {failingHealth.length > 0 ? (
        <Stack gap="xs">
          {failingHealth.map((item) => (
            <Box key={item.id} background="muted" radius="md" padding="sm">
              <Stack gap="xs">
                <Row justify="between" align="center" gap="xs">
                  <Text
                    size="xs"
                    weight="semibold"
                    tone={item.status === 'fail' ? 'danger' : 'warning'}
                  >
                    {item.label}
                  </Text>
                  <Badge tone={item.status === 'fail' ? 'danger' : 'warning'}>
                    {item.status === 'fail' ? 'Action needed' : 'Warning'}
                  </Badge>
                </Row>
                <Text size="xs" muted>{item.detail}</Text>
                {item.fixLabel ? (
                  <Row justify="end">
                    <Button
                      variant={item.status === 'fail' ? 'solid' : 'outline'}
                      tone={item.status === 'fail' ? 'accent' : 'neutral'}
                      size="xs"
                      onPress={() => handleHealthFix(item)}
                    >
                      {item.fixLabel}
                    </Button>
                  </Row>
                ) : null}
              </Stack>
            </Box>
          ))}
        </Stack>
      ) : null}

      {/* How to ask (Long loop: collapses after 5+ completed turns) */}
      {snap.totalTurnsCompleted < 5 ? (
        <Box background="muted" radius="md" padding="xs">
          <Stack gap="xs">
            <Text size="xs" weight="semibold">How to ask</Text>
            <Text size="xs" muted>{howToAskText}</Text>
          </Stack>
        </Box>
      ) : (
        <Collapsible title="How to ask">
          <Text size="xs" muted>{howToAskText}</Text>
        </Collapsible>
      )}

      {/* Conversations */}
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading level={3}>Conversations</Heading>
          <IconButton
            icon="add"
            label="Add conversation"
            variant="ghost"
            size="sm"
            onPress={() => void handleStartPairing('space', snap.selectedBotId ?? undefined)}
          />
        </Row>

        {snap.routes.length === 0 ? (
          <EmptyState title="No conversations paired" icon="bot">
            <Button
              variant="solid"
              tone="accent"
              size="sm"
              onPress={() => void handleStartPairing('dm', snap.selectedBotId ?? undefined)}
            >
              Pair conversation
            </Button>
          </EmptyState>
        ) : (
          <Stack gap="xs">
            {snap.routes.map((route, idx) => {
              const pendingUndo = pendingRouteUndos[route.id]
              if (pendingUndo) {
                return (
                  <Box key={route.id} background="muted" radius="md" paddingX="sm" paddingY="xs">
                    <Row justify="between" align="center" gap="xs">
                      <Text size="xs" muted truncate>{`Removed ${route.spaceLabel}`}</Text>
                      <Button
                        variant="outline"
                        size="xs"
                        onPress={() => handleUndoRemoveRoute(route.id)}
                      >
                        Undo
                      </Button>
                    </Row>
                  </Box>
                )
              }

              const audienceSummary =
                route.allowedUsers.length === 1 && route.allowedUsers[0]?.isOwner
                  ? 'Only you'
                  : `${route.allowedUsers.length} people`
              const isEditing = editingRouteId === route.id

              return (
                <Box key={route.id} background="muted" radius="md" padding="sm">
                  <Stack gap="xs">
                    <Row justify="between" align="center" gap="xs">
                      <Stack gap="xs">
                        <Text size="sm" weight="medium" truncate>{route.spaceLabel}</Text>
                        <Text size="xs" muted truncate>
                          {`${route.botName} · ${route.hostLabel} · ${audienceSummary}`}
                        </Text>
                      </Stack>
                      <Row gap="xs" align="center">
                        <IconButton
                          icon="edit"
                          label={`Change bot for ${route.spaceLabel}`}
                          variant="ghost"
                          size="xs"
                          onPress={() =>
                            set(editingRouteIdAtom, isEditing ? null : route.id)
                          }
                        />
                        <IconButton
                          icon="delete"
                          label={`Remove ${route.spaceLabel}`}
                          variant="ghost"
                          size="xs"
                          onPress={() => handleSoftRemoveRoute(route, idx)}
                        />
                      </Row>
                    </Row>

                    {!route.hostOnline ? (
                      <Row>
                        <Badge tone="warning">Queued · reconnecting</Badge>
                      </Row>
                    ) : null}

                    {isEditing ? (
                      <Select
                        label={`Bot for ${route.spaceLabel}`}
                        value={route.botId}
                        options={botSelectOptions}
                        onChange={(botId) => void handleReassignBot(route.id, botId)}
                      />
                    ) : null}
                  </Stack>
                </Box>
              )
            })}
          </Stack>
        )}
      </Stack>

      {/* Who can ask */}
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading level={3}>Who can ask</Heading>
          <IconButton
            icon="add"
            label="Add allowed person"
            variant="ghost"
            size="sm"
            onPress={() => set(addPersonOpenAtom, !addPersonOpen)}
          />
        </Row>

        <Box background="muted" radius="md" padding="sm">
          <Stack gap="sm">
            <Stack gap="xs">
              {userRows.map(({ routeId, user, index, key }) => {
                const pendingUndo = pendingUserUndos[key]
                if (pendingUndo) {
                  return (
                    <Row key={key} justify="between" align="center" gap="xs">
                      <Text size="xs" muted truncate>{`Removed ${user.name}`}</Text>
                      <Button
                        variant="outline"
                        size="xs"
                        onPress={() => handleUndoRemoveUser(key)}
                      >
                        Undo
                      </Button>
                    </Row>
                  )
                }

                return (
                  <Row key={key} justify="between" align="center" gap="xs">
                    <Stack gap="xs">
                      <Text size="xs" weight="medium" truncate>
                        {user.isOwner ? `${user.name} (you)` : user.name}
                      </Text>
                      <Text size="xs" muted truncate>{user.email}</Text>
                    </Stack>
                    {!user.isOwner ? (
                      <IconButton
                        icon="delete"
                        label={`Remove ${user.name}`}
                        variant="ghost"
                        size="xs"
                        onPress={() => handleSoftRemoveUser(routeId, user, index)}
                      />
                    ) : null}
                  </Row>
                )
              })}
            </Stack>

            {addPersonOpen ? (
              <Box background="card" radius="md" padding="xs">
                <Stack gap="xs">
                  <Text size="xs" muted>
                    Pair a conversation with them to verify their Google identity.
                  </Text>
                  <Row justify="end" gap="xs">
                    <Button
                      variant="ghost"
                      size="xs"
                      onPress={() => set(addPersonOpenAtom, false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="solid"
                      tone="accent"
                      size="xs"
                      onPress={() => void handleStartPairing('space', snap.selectedBotId ?? undefined)}
                    >
                      Start pairing
                    </Button>
                  </Row>
                </Stack>
              </Box>
            ) : null}

            <Stack gap="xs">
              <Text size="xs" muted>
                Requests run with your access. Approvals stay in Orca.
              </Text>

              {spaceRoutes.length > 0 ? (
                <Text size="xs" muted>
                  {`Anyone in ${spaceRoutes[0].spaceLabel} can read replies. Only listed people can trigger the bot.`}
                </Text>
              ) : null}
            </Stack>
          </Stack>
        </Box>
      </Stack>

      {/* Capabilities strip */}
      <Box background="muted" radius="md" padding="xs">
        <Row gap="xs" wrap align="center">
          <Badge
            tone={
              conn.capabilities.replies === 'active'
                ? 'success'
                : conn.capabilities.replies === 'error'
                  ? 'danger'
                  : 'neutral'
            }
          >
            {conn.capabilities.replies === 'active'
              ? 'Replies: Active'
              : conn.capabilities.replies === 'error'
                ? 'Replies: Error'
                : 'Replies: Paused'}
          </Badge>
          <Badge tone={conn.capabilities.decisions === 'interactive' ? 'success' : 'neutral'}>
            {conn.capabilities.decisions === 'interactive'
              ? 'Decisions: Interactive'
              : 'Decisions: Read-only'}
          </Badge>
          <Badge tone={conn.capabilities.proactive === 'ready' ? 'success' : 'neutral'}>
            {conn.capabilities.proactive === 'ready'
              ? 'Proactive: Ready'
              : 'Proactive: Unavailable'}
          </Badge>
        </Row>
      </Box>

      {/* Collapsed Disclosures */}
      <Stack gap="xs">
        <Collapsible title={`Active threads (${snap.threads.length})`}>
          <Stack gap="xs">
            {snap.threads.length > 5 ? (
              <Input
                label="Filter threads"
                labelHidden
                type="search"
                placeholder="Filter threads..."
                value={read(threadSearchAtom)}
                onChange={(val) => set(threadSearchAtom, val)}
              />
            ) : null}

            {filteredThreads.length === 0 ? (
              <Text size="xs" muted>No active threads yet.</Text>
            ) : (
              filteredThreads.map((t) => (
                <Row key={t.id} justify="between" align="center" gap="xs">
                  <Stack gap="xs">
                    <Text size="xs" weight="medium" truncate>{t.title}</Text>
                    <Text size="xs" muted truncate>{`${t.botName} · ${t.routeLabel}`}</Text>
                  </Stack>
                  <RelativeTime at={t.updatedAt} format="short" muted />
                </Row>
              ))
            )}
          </Stack>
        </Collapsible>

        <Collapsible
          title="Connection & diagnostics"
          open={settingsOpen}
          onChange={(open) => set(settingsOpenAtom, open)}
        >
          <Stack gap="sm">
            <Stack gap="xs">
              <Row justify="between" align="center">
                <Text size="xs" muted>Project</Text>
                <Text size="xs">{conn.projectId}</Text>
              </Row>
              <Row justify="between" align="center">
                <Text size="xs" muted>Project number</Text>
                <Text size="xs">{conn.projectNumber}</Text>
              </Row>
              <Row justify="between" align="center">
                <Text size="xs" muted>Auth</Text>
                <Badge tone="neutral">
                  {conn.authMode === 'keyless' ? 'Keyless sign-in' : 'Saved in Keychain'}
                </Badge>
              </Row>
            </Stack>

            {snap.health ? (
              <Stack gap="xs">
                <Text size="xs" weight="semibold">Health checks</Text>
                {snap.health.items.map((item) => (
                  <Row key={item.id} justify="between" align="center" gap="xs">
                    <Text size="xs" muted truncate>{item.label}</Text>
                    <Badge
                      tone={
                        item.status === 'pass'
                          ? 'success'
                          : item.status === 'warn'
                            ? 'warning'
                            : 'danger'
                      }
                    >
                      {item.status === 'pass' ? 'Pass' : item.status === 'warn' ? 'Warn' : 'Fail'}
                    </Badge>
                  </Row>
                ))}
              </Stack>
            ) : null}

            <Stack gap="xs">
              <Row justify="between" align="center">
                <Text size="xs" weight="semibold">Runtime probe</Text>
                <Button
                  variant="outline"
                  size="xs"
                  icon="refresh"
                  disabled={isProbing}
                  onPress={() => void handleRunProbe()}
                >
                  {isProbing ? 'Checking...' : 'Run Runtime Probe'}
                </Button>
              </Row>
              {snap.lastProbe ? renderProbeSummary(snap.lastProbe) : null}
            </Stack>

            {!confirmDisconnect ? (
              <Row justify="between" gap="xs" wrap>
                <Button
                  variant="outline"
                  size="xs"
                  onPress={() => void handleExportProfile()}
                >
                  Export setup profile
                </Button>
                <Button
                  variant="outline"
                  tone="danger"
                  size="xs"
                  onPress={() => set(confirmDisconnectAtom, true)}
                >
                  Disconnect Google Chat
                </Button>
              </Row>
            ) : (
              <Box background="muted" radius="md" padding="xs">
                <Stack gap="xs">
                  <Text size="xs" weight="semibold" tone="danger">
                    {`Disconnect ${conn.appDisplayName}?`}
                  </Text>
                  <Text size="xs" muted>
                    {`Removes ${snap.routes.length} paired conversation(s) from Orca. Google Cloud resources remain intact unless revoked separately.`}
                  </Text>
                  <Row justify="end" gap="xs">
                    <Button
                      variant="ghost"
                      size="xs"
                      onPress={() => set(confirmDisconnectAtom, false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="solid"
                      tone="danger"
                      size="xs"
                      onPress={() => void handleDisconnect()}
                    >
                      Disconnect Google Chat
                    </Button>
                  </Row>
                </Stack>
              </Box>
            )}
          </Stack>
        </Collapsible>
      </Stack>

      {/* Calm runtime footer */}
      <Text size="xs" muted>
        {snap.status === 'paused' ? (
          'Paused · Runs while Orca is open'
        ) : conn.lastPullAt ? (
          <>
            {'Live · Last pull '}
            <RelativeTime at={conn.lastPullAt} format="short" muted />
            {' · Runs while Orca is open'}
          </>
        ) : (
          'Runs while Orca is open'
        )}
      </Text>
    </Stack>
  )
}

export function setup(ctx: PanelContext): () => void {
  ctx.subscriptions.push(
    plugin.on('ui.updated', (next) => {
      set(snapshotAtom, next)
    }),
    plugin.on('probe.updated', (probeSnap) => {
      const cur = read(snapshotAtom)
      if (cur && probeSnap.lastProbe) {
        set(snapshotAtom, { ...cur, lastProbe: probeSnap.lastProbe })
      }
    })
  )
  void refreshSnapshot()
  return () => {
    clearAllTimers()
    resetTransientUi()
  }
}

export default function Panel() {
  const snap = read(snapshotAtom)
  const loadError = read(loadErrorAtom)
  const busy = read(busyAtom)

  if (!snap) {
    return (
      <Stack gap="md">
        <Heading level={2}>Google Chat</Heading>
        {loadError ? (
          <Text size="xs" tone="danger">{loadError}</Text>
        ) : (
          <Skeleton shape="block" lines={3} label="Loading Google Chat connector" />
        )}
      </Stack>
    )
  }

  const badge = statusBadgeMeta(snap.status)
  const isConnectedSurface =
    Boolean(snap.connection) &&
    snap.status !== 'unconfigured' &&
    snap.status !== 'pairing'
  const isListenerOn =
    snap.status === 'connected' || snap.status === 'reconnecting'
  const himmesBlocked =
    snap.importState?.source === 'himmes' &&
    snap.importState.himmesStrategy === 'takeover' &&
    !snap.importState.takeoverConfirmed

  return (
    <Stack gap="md">
      {/* Native Orca Connector Header */}
      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>Google Chat</Heading>
          <Badge tone={badge.tone}>{badge.label}</Badge>
        </Row>

        {isConnectedSurface ? (
          <Row gap="xs" align="center">
            <Button
              variant="ghost"
              size="xs"
              icon="refresh"
              disabled={busy === 'check'}
              onPress={() => void handleRunCheck()}
            >
              {busy === 'check' ? 'Checking...' : 'Check'}
            </Button>
            <IconButton
              icon="settings"
              label="Connection settings"
              variant="ghost"
              size="xs"
              onPress={() => set(settingsOpenAtom, !read(settingsOpenAtom))}
            />
            <Switch
              label="Google Chat listener"
              checked={isListenerOn}
              disabled={busy === 'toggle' || himmesBlocked}
              onChange={(checked) => void handleToggleListener(checked)}
            />
          </Row>
        ) : null}
      </Row>

      {loadError ? (
        <Box background="muted" radius="md" padding="xs">
          <Text size="xs" tone="danger">{loadError}</Text>
        </Box>
      ) : null}

      {snap.inlineFeedback ? (
        <Box background="muted" radius="md" paddingX="sm" paddingY="xs">
          <Text
            size="xs"
            tone={snap.inlineFeedback.tone}
          >
            {snap.inlineFeedback.text}
          </Text>
        </Box>
      ) : null}

      {isConnectedSurface
        ? renderConnectedDashboard(snap)
        : snap.status === 'pairing' || snap.setupStep === 3
          ? renderSetupStep3(snap)
          : snap.setupStep === 2
            ? renderSetupStep2(snap)
            : renderSetupStep1(snap)}
    </Stack>
  )
}
