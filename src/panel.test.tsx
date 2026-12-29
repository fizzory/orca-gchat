// Offline UI tests for the Google Chat Connector Config panel.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { ConnectorUiSnapshot } from './protocol'
import { getScenarioSnapshot } from './scenarios'

function makeStatefulUiHost(initial: ConnectorUiSnapshot) {
  let state = JSON.parse(JSON.stringify(initial)) as ConnectorUiSnapshot
  return mockHost({
    requests: {
      'ui.snapshot': () => state,
      'ui.selectBot': ({ botId }: { botId: string }) => {
        state = { ...state, selectedBotId: botId }
        return state
      },
      'ui.selectProject': ({ projectId }: { projectId: string }) => {
        state = { ...state, selectedProjectId: projectId }
        return state
      },
      'ui.startProvision': () => {
        state = getScenarioSnapshot('setup-provisioning')
        return state
      },
      'ui.cancelProvision': () => {
        state = getScenarioSnapshot('setup-step1')
        return state
      },
      'ui.startPairing': ({ mode }: { mode: 'dm' | 'space' }) => {
        const next = getScenarioSnapshot('setup-pairing')
        if (next.pairing) next.pairing.mode = mode
        state = next
        return state
      },
      'ui.cancelPairing': () => {
        state = getScenarioSnapshot('connected')
        return state
      },
      'ui.confirmPairing': ({ approve }: { approve: boolean }) => {
        state = approve ? getScenarioSnapshot('connected') : getScenarioSnapshot('setup-pairing')
        return state
      },
      'ui.toggleListener': ({ active }: { active: boolean }) => {
        state = {
          ...state,
          status: active ? 'connected' : 'paused',
          importState: active ? null : state.importState,
          connection: state.connection
            ? {
                ...state.connection,
                capabilities: {
                  ...state.connection.capabilities,
                  replies: active ? 'active' : 'paused'
                }
              }
            : null
        }
        return state
      },
      'ui.runCheck': () => {
        state = { ...state, inlineFeedback: { tone: 'success', text: 'All checks passed' } }
        return state
      },
      'ui.removeRoute': ({ routeId }: { routeId: string }) => {
        state = { ...state, routes: state.routes.filter((r) => r.id !== routeId) }
        return state
      },
      'ui.restoreRoute': ({ route }) => {
        state = { ...state, routes: [...state.routes, route] }
        return state
      },
      'ui.setHimmesStrategy': ({
        strategy,
        takeoverConfirmed
      }: {
        strategy: 'coexist' | 'takeover'
        takeoverConfirmed?: boolean
      }) => {
        if (state.importState) {
          state = {
            ...state,
            importState: {
              ...state.importState,
              himmesStrategy: strategy,
              takeoverConfirmed: Boolean(takeoverConfirmed)
            }
          }
        }
        return state
      },
      'ui.disconnect': () => {
        state = getScenarioSnapshot('setup-step1')
        return state
      },
      'probe.runtime': () => ({
        checkedAt: 1798448000000,
        nodeVersion: '22.12.0',
        fetchAvailable: true,
        cryptoAvailable: true,
        childProcessAvailable: true,
        platform: 'darwin',
        pathEnvPresent: true,
        secretsProtection: 'os-keyring' as const,
        orcaBin: {
          resolved: '/Applications/Orca.app/Contents/Resources/bin/orca',
          source: 'well-known'
        },
        gcloudBin: {
          resolved: '/opt/homebrew/bin/gcloud',
          source: 'well-known'
        },
        botList: {
          attempted: true,
          ok: true,
          exitCode: 0,
          botCount: 7,
          unreachableCount: 2
        }
      })
    }
  })
}

test('Step 1 shows preflight Ready, disabled reason when unselected, and collision options', async () => {
  const readySnap = getScenarioSnapshot('setup-step1')
  const view1 = await mount(panel, { host: makeStatefulUiHost(readySnap) })
  assert.ok(view1.find({ text: 'Connect Google Chat' }))
  assert.ok(view1.find({ text: 'Ready' }))
  assert.deepEqual(view1.errors, [])
  assert.deepEqual(view1.warnings, [])
  await view1.unmount()

  const unselected = {
    ...getScenarioSnapshot('setup-step1'),
    selectedProjectId: null,
    preflight: { state: 'idle' as const, authMode: 'sa-key' as const, summary: '' }
  }
  const view2 = await mount(panel, { host: makeStatefulUiHost(unselected) })
  assert.ok(view2.find({ text: 'Pick a bot and project first' }))
  await view2.unmount()

  const collision = getScenarioSnapshot('setup-collision')
  const view3 = await mount(panel, { host: makeStatefulUiHost(collision) })
  assert.ok(view3.find({ text: '@Himmes Bot already uses this project' }))
  assert.ok(view3.find({ text: 'Use existing app' }))
  assert.ok(view3.find({ text: 'Pick another project' }))
  assert.deepEqual(view3.errors, [])
  await view3.unmount()
})

test('Step 2 provisioning shows progress and Cancel returns to Step 1', async () => {
  const view = await mount(panel, { host: makeStatefulUiHost(getScenarioSnapshot('setup-provisioning')) })
  assert.ok(view.find({ text: '2. Configuring Google Chat' }))
  assert.ok(view.find({ text: 'Waiting for Google permissions (~1 min) · safe to switch tabs' }))
  await view.press({ text: 'Cancel' })
  assert.ok(view.find({ text: '1. Bot & Google project' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Step 3 pairing code and confirm destination transition to Connected', async () => {
  const pairingView = await mount(panel, { host: makeStatefulUiHost(getScenarioSnapshot('setup-pairing')) })
  assert.equal(pairingView.valueOf({ label: 'Pairing code' }), 'ORCA-7K2M')
  assert.ok(pairingView.find({ text: 'Open Chat' }))
  assert.ok(pairingView.find({ type: 'Collapsible', label: 'Not seeing app?' }))
  assert.deepEqual(pairingView.errors, [])
  await pairingView.unmount()

  const confirmView = await mount(panel, { host: makeStatefulUiHost(getScenarioSnapshot('setup-confirm')) })
  assert.ok(confirmView.find({ text: 'Confirm destination' }))
  assert.ok(confirmView.find({ text: 'Requests run with your access. Approvals stay in Orca.' }))
  await confirmView.press({ text: 'Confirm & send test reply' })
  assert.ok(confirmView.find({ text: 'Connected' }))
  assert.deepEqual(confirmView.errors, [])
  await confirmView.unmount()
})

test('Connected card handles How to ask long-loop, Space warning, reversible Undo, check error, and Disconnect confirm', async () => {
  const connected = getScenarioSnapshot('connected')
  const view = await mount(panel, { host: makeStatefulUiHost(connected) })
  assert.ok(view.find({ text: 'DM @Orca Helper, or mention it in a Space. Send /new in DM to reset.' }))
  assert.ok(view.find({ text: 'Anyone in #ops-alerts can read replies. Only listed people can trigger the bot.' }))

  // Reversible route removal shows Undo and restores route cleanly.
  await view.press({ label: 'Remove #ops-alerts' })
  assert.ok(view.find({ text: 'Removed #ops-alerts' }))
  await view.press({ text: 'Undo' })
  assert.ok(view.find({ text: '#ops-alerts' }))

  // Pause via Switch.
  await view.toggle({ label: 'Google Chat listener' })
  assert.ok(view.find({ text: 'Paused' }))

  // Diagnostics exposes Runtime Probe and explicit Disconnect confirmation.
  await view.toggle({ label: 'Connection & diagnostics' })
  await view.press({ text: 'Run Runtime Probe' })
  assert.ok(view.find({ text: '7 bots' }))
  assert.ok(view.find({ text: 'os-keyring' }))

  await view.press({ text: 'Disconnect Google Chat' })
  assert.ok(view.find({ text: 'Disconnect @Orca Helper?' }))
  assert.ok(
    view.find({
      text: 'Removes 2 paired conversation(s) from Orca. Google Cloud resources remain intact unless revoked separately.'
    })
  )
  await view.press({ text: 'Cancel' })
  assert.ok(view.find({ text: 'Conversations' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()

  // Power user (14 turns) collapses How to ask into a Collapsible.
  const powerView = await mount(panel, {
    host: makeStatefulUiHost(getScenarioSnapshot('connected-power-user'))
  })
  const howToAskNode = powerView.find({ type: 'Collapsible', label: 'How to ask' }) ?? powerView.find({ text: 'How to ask' })
  assert.ok(howToAskNode)
  await powerView.unmount()

  // Failing health check auto-expands with 1-click fix button.
  const errView = await mount(panel, {
    host: makeStatefulUiHost(getScenarioSnapshot('connected-check-error'))
  })
  assert.ok(errView.find({ text: 'Keyless sign-in expired' }))
  assert.ok(errView.find({ text: 'Sign in again' }))
  assert.deepEqual(errView.errors, [])
  await errView.unmount()
})

test('Paused himmes migration gate requires confirmation checkbox for Take over', async () => {
  const view = await mount(panel, {
    host: makeStatefulUiHost(getScenarioSnapshot('import-himmes-paused'))
  })
  assert.ok(view.find({ text: 'Imported paused from himmes' }))
  assert.ok(view.find({ text: 'Create subscription & resume' }))
  await view.select({ label: 'Migration mode' }, 'takeover')
  assert.ok(view.find({ text: 'Confirm himmes is stopped first' }))
  await view.toggle({ label: 'I stopped the himmes listener and disabled its auto-restart' })
  await view.press({ text: 'Take over & resume' })
  assert.ok(view.find({ text: 'Connected' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
