// Strictly passive 5-point health check (never calls Pub/Sub :pull or NACKs messages).
import {
  AuthError,
  GCHAT_SCOPE,
  isReauthErrorText,
  PUBSUB_SCOPE,
  type TokenProvider
} from '../gchat/auth'
import type { PubSubClient, PubSubLoopTelemetry } from '../gchat/pubsub'
import { ChatApiError, type TransportAdapter } from '../gchat/transport'
import type { OrcaBridge } from '../orca/bridge'
import type {
  HealthCheckItem,
  HealthCheckSummary,
  SecretsProtectionStatus
} from '../protocol'
import type { StoredConnection, StoredRoute } from './store'

export type PassiveDoctorDeps = {
  connection: StoredConnection | null
  routes: StoredRoute[]
  bridge: OrcaBridge
  secretsProtection: SecretsProtectionStatus
  tokenProvider: TokenProvider | null
  pubsubClient: PubSubClient | null
  transport: TransportAdapter | null
  loopTelemetry: PubSubLoopTelemetry | null
  now?: () => number
}

export async function runPassiveDoctor(
  deps: PassiveDoctorDeps
): Promise<HealthCheckSummary> {
  const checkedAt = (deps.now ?? (() => Date.now()))()
  const items: HealthCheckItem[] = []

  // 1. Orca CLI & route host/bot reachability.
  try {
    const { bots } = await deps.bridge.listBots()
    const offlineRoutes = deps.routes.filter((r) => {
      const bot = bots.find((b) => b.id === r.botId)
      return !bot || !bot.online
    })
    if (offlineRoutes.length > 0) {
      const first = offlineRoutes[0]
      items.push({
        id: 'orca',
        label: 'Remote host offline',
        status: 'warn',
        detail: `Google Chat is live, but ${first.hostLabel} is unreachable. Messages for ${first.botName} stay queued.`,
        fixAction: 'retry-host',
        fixLabel: 'Retry host'
      })
    } else {
      items.push({
        id: 'orca',
        label: 'Orca CLI & bots',
        status: 'pass',
        detail: 'Local and paired hosts reachable.'
      })
    }
  } catch (err) {
    items.push({
      id: 'orca',
      label: 'Orca CLI & bots',
      status: 'fail',
      detail: err instanceof Error ? err.message : String(err),
      fixAction: 'run-probe',
      fixLabel: 'Run probe'
    })
  }

  // 2. Credentials & OS keyring status.
  if (!deps.connection) {
    items.push({
      id: 'auth',
      label: 'Google credentials',
      status: 'warn',
      detail: 'Connection not configured yet.'
    })
  } else if (deps.connection.authMode === 'sa-key' && deps.secretsProtection !== 'os-keyring') {
    items.push({
      id: 'auth',
      label: 'Keychain unavailable',
      status: 'fail',
      detail: `OS keyring reported "${deps.secretsProtection}". Switch to keyless sign-in or restore keyring access.`,
      fixAction: 'switch-keyless',
      fixLabel: 'Switch to keyless'
    })
  } else if (!deps.tokenProvider) {
    items.push({
      id: 'auth',
      label: 'Google credentials',
      status: 'fail',
      detail: 'No runtime credential loaded for this connection.',
      fixAction: deps.connection.authMode === 'keyless' ? 'signin' : 'replace-key',
      fixLabel: deps.connection.authMode === 'keyless' ? 'Sign in again' : 'Replace key'
    })
  } else {
    try {
      // Force fresh token minting so revoked sessions or keys never pass on a cached token.
      deps.tokenProvider.invalidate(PUBSUB_SCOPE)
      deps.tokenProvider.invalidate(GCHAT_SCOPE)
      await deps.tokenProvider.getAccessToken(PUBSUB_SCOPE)
      await deps.tokenProvider.getAccessToken(GCHAT_SCOPE)
      items.push({
        id: 'auth',
        label: 'Google credentials',
        status: 'pass',
        detail:
          deps.connection.authMode === 'keyless'
            ? 'Keyless session token valid.'
            : 'Keychain credential valid.'
      })
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      const isReauth = err instanceof AuthError && err.code === 'reauth_required'
      const isSaKeyReplaceable =
        deps.connection.authMode === 'sa-key' &&
        err instanceof AuthError &&
        (err.code === 'invalid_key' ||
          (err.code === 'token_exchange_failed' &&
            (err.status === 400 ||
              err.status === 401 ||
              errMsg.toLowerCase().includes('invalid_grant'))))

      if (isReauth) {
        items.push({
          id: 'auth',
          label: 'Keyless sign-in expired',
          status: 'fail',
          detail:
            errMsg ||
            'Your Google Cloud session expired. Sign in again to keep receiving messages.',
          fixAction: 'signin',
          fixLabel: 'Sign in again'
        })
      } else if (isSaKeyReplaceable) {
        items.push({
          id: 'auth',
          label: 'Service account key invalid',
          status: 'fail',
          detail: errMsg,
          fixAction: 'replace-key',
          fixLabel: 'Replace key'
        })
      } else {
        items.push({
          id: 'auth',
          label: 'Google credentials',
          status: 'fail',
          detail: errMsg,
          fixAction: 'run-probe',
          fixLabel: 'Run probe'
        })
      }
    }
  }

  // 3. Strictly passive Pub/Sub consume IAM permission check.
  if (!deps.connection || !deps.pubsubClient) {
    items.push({
      id: 'pubsub',
      label: 'Event stream permission',
      status: 'warn',
      detail: 'Skipped until connection is configured.'
    })
  } else {
    const perm = await deps.pubsubClient.testConsumePermission(deps.connection.subscription)
    items.push({
      id: 'pubsub',
      label: 'Event stream permission',
      status: perm.status === 'granted' ? 'pass' : 'fail',
      detail: perm.detail
    })
  }

  // 4. Live listener loop telemetry (never opens a competing pull!).
  const tel = deps.loopTelemetry
  if (!deps.connection || deps.connection.desiredState === 'paused') {
    items.push({
      id: 'loop',
      label: 'Listener loop',
      status: 'pass',
      detail: 'Paused.'
    })
  } else if (tel?.running && tel.consecutiveErrors === 0) {
    const age = tel.lastHealthyPullAt
      ? `${Math.max(0, Math.round((checkedAt - tel.lastHealthyPullAt) / 1000))}s ago`
      : 'starting'
    items.push({
      id: 'loop',
      label: 'Listener loop',
      status: 'pass',
      detail: `Healthy pull ${age}.`
    })
  } else if (tel?.running && tel.consecutiveErrors > 0) {
    items.push({
      id: 'loop',
      label: 'Listener loop',
      status: 'warn',
      detail: `${tel.consecutiveErrors} consecutive pull error(s): ${tel.lastError ?? 'retrying'}`,
      fixAction: 'restart-listener',
      fixLabel: 'Restart listener'
    })
  } else {
    items.push({
      id: 'loop',
      label: 'Listener loop',
      status: 'warn',
      detail: 'Listener loop is not currently running.',
      fixAction: 'restart-listener',
      fixLabel: 'Restart listener'
    })
  }

  // 5. Chat Space/DM membership check (skipped cleanly until paired).
  if (deps.routes.length === 0) {
    items.push({
      id: 'membership',
      label: 'Chat membership',
      status: 'pass',
      detail: 'Skipped until paired.'
    })
  } else if (!deps.transport) {
    items.push({
      id: 'membership',
      label: 'Chat membership',
      status: 'warn',
      detail: 'Skipped until Chat credentials are active.'
    })
  } else {
    const missing: string[] = []
    let authFailureDetail: string | null = null
    const transientErrors: string[] = []
    for (const r of deps.routes) {
      try {
        await deps.transport.getSpace(r.spaceName)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        if (
          (err instanceof AuthError && err.code === 'reauth_required') ||
          (err instanceof ChatApiError && err.status === 401) ||
          isReauthErrorText(errMsg)
        ) {
          authFailureDetail = errMsg
        } else if (err instanceof ChatApiError && (err.status === 403 || err.status === 404)) {
          missing.push(r.spaceLabel)
        } else {
          transientErrors.push(`${r.spaceLabel} (${errMsg})`)
        }
      }
    }
    if (authFailureDetail) {
      items.push({
        id: 'membership',
        label: 'Chat membership',
        status: 'fail',
        detail: `Google Chat authentication failed while checking membership: ${authFailureDetail}`,
        fixAction: 'signin',
        fixLabel: 'Sign in again'
      })
    } else if (missing.length > 0) {
      items.push({
        id: 'membership',
        label: 'Chat membership',
        status: 'fail',
        detail: `App cannot access: ${missing.join(', ')}. Re-add the app in Google Chat.`,
        fixAction: 'check-membership',
        fixLabel: 'Check membership'
      })
    } else if (transientErrors.length > 0) {
      items.push({
        id: 'membership',
        label: 'Chat membership',
        status: 'warn',
        detail: `Temporary error checking membership: ${transientErrors.join(', ')}. Retry shortly.`,
        fixAction: 'check-membership',
        fixLabel: 'Check membership'
      })
    } else {
      items.push({
        id: 'membership',
        label: 'Chat membership',
        status: 'pass',
        detail: `${deps.routes.length} paired conversation(s) verified.`
      })
    }
  }

  return {
    checkedAt,
    allPassed: items.every((i) => i.status === 'pass'),
    items
  }
}
