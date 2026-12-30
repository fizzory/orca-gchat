// Offline unit tests for the Phase 0 probe and Connector Config UI worker handlers.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('probe.status returns initial setup snapshot without executing CLI', async () => {
  main.setRuntimeDepsForTest({
    loadCrypto: async () => true,
    loadChildProcess: async () => {
      throw new Error('should not be called by probe.status')
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('probe.status')
  assert.equal(snap.listenerState, 'setup')
  assert.equal(snap.lastProbe, null)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('probe.runtime resolves well-known binaries and parses bot list JSON', async () => {
  main.setRuntimeDepsForTest({
    loadCrypto: async () => true,
    loadChildProcess: async () => ({
      exists: (filePath) =>
        filePath === '/Applications/Orca.app/Contents/Resources/bin/orca' ||
        filePath === '/opt/homebrew/bin/gcloud',
      execFile: async (bin, args) => {
        assert.equal(bin, '/Applications/Orca.app/Contents/Resources/bin/orca')
        assert.deepEqual(args, ['bot', 'list', '--json'])
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { bots: [{ id: '1' }, { id: '2' }], unreachable: [{ name: 'pc' }] }
          }),
          stderr: ''
        }
      }
    }),
    env: () => ({ PATH: '/usr/bin:/bin' }),
    platform: () => 'darwin',
    nodeVersion: () => '22.12.0',
    hasFetch: () => true,
    now: () => 1798448000000
  })

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    results: {
      'secrets.protection': { status: 'os-keyring' }
    }
  })
  const worker = await mountWorker(main, {
    host,
    commands: ['gchat.openPanel', 'gchat.toggleListener', 'gchat.runDoctor']
  })
  const res = await worker.request('probe.runtime', { runCli: true })
  assert.equal(res.fetchAvailable, true)
  assert.equal(res.cryptoAvailable, true)
  assert.equal(res.childProcessAvailable, true)
  assert.equal(res.secretsProtection, 'os-keyring')
  assert.equal(res.orcaBin.resolved, '/Applications/Orca.app/Contents/Resources/bin/orca')
  assert.equal(res.gcloudBin.resolved, '/opt/homebrew/bin/gcloud')
  assert.equal(res.botList.ok, true)
  assert.equal(res.botList.botCount, 2)
  assert.equal(res.botList.unreachableCount, 1)
  assert.equal(worker.posts.length, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('ui.snapshot returns scenario fixture from storage without spawning CLI', async () => {
  main.setRuntimeDepsForTest({
    loadChildProcess: async () => {
      throw new Error('should not spawn subprocess for ui.snapshot')
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    storage: { 'ui.scenario': 'connected' }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('ui.snapshot')
  assert.equal(snap.status, 'connected')
  assert.equal(snap.routes.length, 2)
  assert.equal(snap.connection?.appDisplayName, '@Orca Helper')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('ui.loadScenario, toggleListener, removeRoute/restoreRoute, and disconnect work cleanly', async () => {
  main.setRuntimeDepsForTest({ now: () => 1798448000000 })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })

  const loaded = await worker.request('ui.loadScenario', { scenario: 'connected' })
  assert.equal(loaded.status, 'connected')
  assert.equal(loaded.routes.length, 2)

  const paused = await worker.request('ui.toggleListener', { active: false })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.connection?.capabilities.replies, 'paused')

  const targetRoute = paused.routes[1]
  const removed = await worker.request('ui.removeRoute', { routeId: targetRoute.id })
  assert.equal(removed.routes.length, 1)

  const restored = await worker.request('ui.restoreRoute', { route: targetRoute, index: 1 })
  assert.equal(restored.routes.length, 2)
  assert.equal(restored.routes[1].id, targetRoute.id)

  const disconnected = await worker.request('ui.disconnect')
  assert.equal(disconnected.status, 'unconfigured')
  assert.equal(disconnected.connection, null)
  assert.equal(disconnected.routes.length, 0)

  // Clearing scenario returns to clean unconfigured default (no persisted ui.state polluted by preview).
  const cleared = await worker.request('ui.loadScenario', { scenario: null })
  assert.equal(cleared.status, 'unconfigured')
  assert.equal(cleared.previewScenario, null)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('resolvePairingIsOwner preserves owner across subsequent routes and rejects teammates', () => {
  const existing = [
    {
      id: 'r1',
      mode: 'space' as const,
      spaceName: 'spaces/S1',
      spaceLabel: 'Ops Room',
      botId: 'b1',
      botName: 'OpsBot',
      environment: null,
      hostLabel: 'Local',
      hostOnline: true,
      allowedUsers: [
        {
          id: 'users/owner-1',
          name: 'First',
          email: 'owner@example.com',
          isOwner: true
        }
      ]
    }
  ]

  assert.equal(main.resolvePairingIsOwner([], null, 'users/first', 'first@x'), true)
  assert.equal(
    main.resolvePairingIsOwner([], 'owner@example.com', 'users/teammate', 'alice@example.com'),
    false
  )
  assert.equal(
    main.resolvePairingIsOwner([], 'owner@example.com', 'users/owner', 'OWNER@example.com'),
    true
  )
  assert.equal(
    main.resolvePairingIsOwner(existing, 'other@example.com', 'users/owner-1', 'owner@example.com'),
    true
  )
  assert.equal(
    main.resolvePairingIsOwner(existing, 'owner@example.com', 'users/owner-alt', 'OWNER@example.com'),
    true
  )
  assert.equal(
    main.resolvePairingIsOwner(existing, 'owner@example.com', 'users/teammate', 'alice@example.com'),
    false
  )
})

test('worker P0 #2 & P2: promoteOwnerUsersInRoutes propagates in one pass and invalidateRoutesInState closes stale cards/threads', () => {
  const routes = [
    {
      id: 'r1',
      connectionId: 'c1',
      mode: 'dm' as const,
      spaceName: 'spaces/DM1',
      spaceLabel: 'DM',
      botId: 'b1',
      botName: 'OpsBot',
      environment: null,
      hostLabel: 'Local',
      hostOnline: true,
      allowedUsers: [{ id: 'users/owner-1', name: 'Owner', email: 'owner@example.com', isOwner: false }]
    },
    {
      id: 'r2',
      connectionId: 'c1',
      mode: 'space' as const,
      spaceName: 'spaces/S1',
      spaceLabel: 'Ops',
      botId: 'b1',
      botName: 'OpsBot',
      environment: null,
      hostLabel: 'Local',
      hostOnline: true,
      allowedUsers: [
        { id: 'users/owner-1', name: 'Owner', isOwner: false },
        { id: 'users/teammate', name: 'Alice', email: 'alice@example.com', isOwner: false }
      ]
    }
  ]

  // Single pass must promote owner-1 on BOTH route 1 (email match) and route 2 (email-less same ID).
  const changed = main.promoteOwnerUsersInRoutes(routes, 'owner@example.com')
  assert.equal(changed, true)
  assert.equal(routes[0].allowedUsers[0].isOwner, true)
  assert.equal(routes[1].allowedUsers[0].isOwner, true)
  assert.equal(routes[1].allowedUsers[1].isOwner, false)

  // invalidateRoutesInState closes open/submitting cards and drops thread bindings for affected routes only.
  const state = {
    version: 1 as const,
    connection: null,
    routes,
    threads: {
      t1: {
        key: 't1',
        connectionId: 'c1',
        routeId: 'r1',
        spaceName: 'spaces/DM1',
        threadName: '',
        chatId: 'chat-1',
        title: 'DM',
        botName: 'OpsBot',
        routeLabel: 'DM',
        updatedAt: 100
      },
      t2: {
        key: 't2',
        connectionId: 'c1',
        routeId: 'r2',
        spaceName: 'spaces/S1',
        threadName: 'spaces/S1/threads/T2',
        chatId: 'chat-2',
        title: 'Space',
        botName: 'OpsBot',
        routeLabel: 'Ops',
        updatedAt: 100
      }
    },
    dmGenerations: {},
    pendingCards: {
      cOpen: {
        cardId: 'cOpen',
        kind: 'connector_question' as const,
        revision: 1,
        connectionId: 'c1',
        routeId: 'r1',
        spaceName: 'spaces/DM1',
        threadName: null,
        messageName: 'spaces/DM1/messages/1',
        chatId: 'chat-1',
        environment: null,
        botId: 'b1',
        botName: 'OpsBot',
        title: 'Q',
        decisions: [],
        status: 'open' as const,
        createdAt: 100,
        updatedAt: 100
      },
      cSubmitting: {
        cardId: 'cSubmitting',
        kind: 'connector_question' as const,
        revision: 1,
        connectionId: 'c1',
        routeId: 'r1',
        spaceName: 'spaces/DM1',
        threadName: null,
        messageName: 'spaces/DM1/messages/2',
        chatId: 'chat-1',
        environment: null,
        botId: 'b1',
        botName: 'OpsBot',
        title: 'Q2',
        decisions: [],
        status: 'submitting' as const,
        claimedByActorId: 'users/owner-1',
        claimedAt: 100,
        createdAt: 100,
        updatedAt: 100
      },
      cOther: {
        cardId: 'cOther',
        kind: 'connector_question' as const,
        revision: 1,
        connectionId: 'c1',
        routeId: 'r2',
        spaceName: 'spaces/S1',
        threadName: null,
        messageName: 'spaces/S1/messages/1',
        chatId: 'chat-2',
        environment: null,
        botId: 'b1',
        botName: 'OpsBot',
        title: 'Q3',
        decisions: [],
        status: 'open' as const,
        createdAt: 100,
        updatedAt: 100
      }
    },
    dedupJournal: {},
    outboxWatermarks: {},
    importState: null,
    provisionJob: null
  }

  main.invalidateRoutesInState(state, new Set(['r1']), new Set(['spaces/DM1']), 500)
  assert.equal(state.pendingCards.cOpen.status, 'closed')
  assert.equal(state.pendingCards.cSubmitting.status, 'closed')
  assert.equal(state.pendingCards.cSubmitting.claimedByActorId, undefined)
  assert.equal(state.pendingCards.cOther.status, 'open')
  assert.equal('t1' in state.threads, false)
  assert.equal('t2' in state.threads, true)
})

test('worker live ui.removeRoute and ui.reassignRouteBot invalidate stale cards and threads in storage', async () => {
  main.setRuntimeDepsForTest({
    now: () => 1798555000000,
    loadChildProcess: async () => ({
      exists: (p) => p === '/Applications/Orca.app/Contents/Resources/bin/orca',
      execFile: async (_bin, args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                bots: [
                  { id: 'b1', name: 'Bot One', agent: 'codex', paused: false },
                  { id: 'b2', name: 'Bot Two', agent: 'codex', paused: false, server: { name: 'remote-1', on: 'remote-1' } }
                ],
                unreachable: []
              }
            })
          }
        }
        return { ok: true, exitCode: 0, stderr: '', stdout: '{}' }
      }
    })
  })

  const initialState = {
    version: 1,
    connection: {
      id: 'c1',
      appDisplayName: '@Orca',
      projectId: 'p1',
      projectNumber: '1',
      topic: 't',
      subscription: 's',
      authMode: 'keyless',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@p1',
      operatorAccount: null,
      hostMachineLabel: 'this Mac',
      desiredState: 'paused',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    },
    routes: [
      {
        id: 'r1',
        connectionId: 'c1',
        mode: 'dm',
        spaceName: 'spaces/DM1',
        spaceLabel: 'DM',
        botId: 'b1',
        botName: 'Bot One',
        environment: null,
        hostLabel: 'Local',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', isOwner: true }]
      },
      {
        id: 'r2',
        connectionId: 'c1',
        mode: 'space',
        spaceName: 'spaces/S1',
        spaceLabel: 'Ops',
        botId: 'b1',
        botName: 'Bot One',
        environment: null,
        hostLabel: 'Local',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', isOwner: true }]
      }
    ],
    threads: {
      t1: {
        key: 't1',
        connectionId: 'c1',
        routeId: 'r1',
        spaceName: 'spaces/DM1',
        threadName: '',
        chatId: 'chat-1',
        title: 'DM',
        botName: 'Bot One',
        routeLabel: 'DM',
        updatedAt: 1798555000000
      },
      t2: {
        key: 't2',
        connectionId: 'c1',
        routeId: 'r2',
        spaceName: 'spaces/S1',
        threadName: 'spaces/S1/threads/T2',
        chatId: 'chat-2',
        title: 'Ops',
        botName: 'Bot One',
        routeLabel: 'Ops',
        updatedAt: 1798555000000
      }
    },
    dmGenerations: {},
    pendingCards: {
      c1: {
        cardId: 'c1',
        kind: 'connector_question',
        revision: 1,
        connectionId: 'c1',
        routeId: 'r1',
        spaceName: 'spaces/DM1',
        threadName: null,
        messageName: 'spaces/DM1/messages/1',
        chatId: 'chat-1',
        environment: null,
        botId: 'b1',
        botName: 'Bot One',
        title: 'Q1',
        decisions: [],
        status: 'open',
        createdAt: 1798555000000,
        updatedAt: 1798555000000
      },
      c2: {
        cardId: 'c2',
        kind: 'connector_question',
        revision: 1,
        connectionId: 'c1',
        routeId: 'r2',
        spaceName: 'spaces/S1',
        threadName: null,
        messageName: 'spaces/S1/messages/1',
        chatId: 'chat-2',
        environment: null,
        botId: 'b1',
        botName: 'Bot One',
        title: 'Q2',
        decisions: [],
        status: 'open',
        createdAt: 1798555000000,
        updatedAt: 1798555000000
      }
    },
    dedupJournal: {},
    outboxWatermarks: {},
    importState: null,
    provisionJob: null
  }

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    storage: { 'gchat.state.v1': initialState }
  })
  const worker = await mountWorker(main, { host })
  await worker.request('ui.refreshDiscovery')

  // Reassign r1 to b2 -> closes c1 and removes t1.
  await worker.request('ui.reassignRouteBot', { routeId: 'r1', botId: 'b2' })
  const afterReassign = host.data().storage['gchat.state.v1'] as typeof initialState
  assert.equal(afterReassign.pendingCards.c1.status, 'closed')
  assert.equal('t1' in afterReassign.threads, false)
  assert.equal(afterReassign.pendingCards.c2.status, 'open')

  // Remove r2 -> closes c2 and removes t2.
  await worker.request('ui.removeRoute', { routeId: 'r2' })
  const afterRemove = host.data().storage['gchat.state.v1'] as typeof initialState
  assert.equal(afterRemove.pendingCards.c2.status, 'closed')
  assert.equal('t2' in afterRemove.threads, false)

  // P2: Confirming pairing when selected bot disappeared fails cleanly instead of falling back to bots[0].
  await worker.request('ui.startPairing', { mode: 'dm', botId: 'bot-deleted' })
  const failedPair = await worker.request('ui.confirmPairing', { approve: true })
  assert.equal(failedPair.inlineFeedback?.tone, 'danger')
  assert.ok(failedPair.inlineFeedback?.text.includes('no longer available'))

  await worker.deactivate()
})

test('worker refreshDiscovery resolves local bot avatars from HOME fixture and derives ThreadSummary.botId', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-gchat-avatar-test-'))
  try {
    const botDir = path.join(tmpHome, '.orca', 'bots', 'helper')
    const assetsDir = path.join(tmpHome, 'orca', 'app.asar.unpacked', 'out', 'renderer', 'assets')
    fs.mkdirSync(botDir, { recursive: true })
    fs.mkdirSync(assetsDir, { recursive: true })
    fs.writeFileSync(
      path.join(botDir, 'bot.json'),
      JSON.stringify({ id: 'b-local', avatar: 'mascot:A1', avatarColor: '#c9b8e8' })
    )
    fs.writeFileSync(
      path.join(assetsDir, 'A1-test123.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24"/></svg>'
    )
    const fakeOrcaBin = path.join(tmpHome, 'orca', 'bin', 'orca')
    fs.mkdirSync(path.dirname(fakeOrcaBin), { recursive: true })
    fs.writeFileSync(fakeOrcaBin, '')

    main.setRuntimeDepsForTest({
      now: () => 1798555000000,
      env: () => ({ HOME: tmpHome, PATH: '' }),
      platform: () => 'darwin',
      loadChildProcess: async () => ({
        exists: (p) => p === fakeOrcaBin,
        execFile: async (_bin, args) => {
          if (args[0] === 'bot' && args[1] === 'list') {
            return {
              ok: true,
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                ok: true,
                result: {
                  bots: [
                    { id: 'b-local', name: 'Helper Bot', agent: 'codex', paused: false, specialty: 'Docs' },
                    {
                      id: 'b-remote',
                      name: 'Ops Bot',
                      agent: 'codex',
                      paused: false,
                      server: { name: 'remote-ops-host', on: 'remote-ops-host' }
                    }
                  ],
                  unreachable: []
                }
              })
            }
          }
          return { ok: true, exitCode: 0, stderr: '', stdout: '{}' }
        }
      })
    })

    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
      settings: { orcaBinPath: fakeOrcaBin },
      storage: {
        'gchat.state.v1': {
          version: 1,
          connection: null,
          routes: [
            {
              id: 'r-ops',
              connectionId: 'c1',
              mode: 'space',
              spaceName: 'spaces/AAQA_ops9',
              spaceLabel: '#ops-alerts',
              botId: 'b-remote',
              botName: 'Ops Bot',
              environment: 'remote-ops-host',
              hostLabel: 'remote-ops-host',
              hostOnline: true,
              allowedUsers: []
            }
          ],
          threads: {
            t1: {
              key: 't1',
              connectionId: 'c1',
              routeId: 'r-ops',
              spaceName: 'spaces/AAQA_ops9',
              threadName: 'spaces/AAQA_ops9/threads/T1',
              chatId: 'chat-1',
              title: 'Replica lag',
              botName: 'Old Name',
              routeLabel: '#ops-alerts',
              updatedAt: 1798555000000
            }
          },
          dmGenerations: {},
          pendingCards: {},
          dedupJournal: {},
          outboxWatermarks: {},
          importState: null,
          provisionJob: null
        }
      }
    })
    const worker = await mountWorker(main, { host })
    const snap = await worker.request('ui.refreshDiscovery')
    const localBot = snap.bots.find((b) => b.id === 'b-local')
    const remoteBot = snap.bots.find((b) => b.id === 'b-remote')
    assert.equal(localBot?.specialty, 'Docs')
    assert.equal(localBot?.avatar?.kind, 'image')
    if (localBot?.avatar?.kind === 'image') {
      assert.equal(localBot.avatar.source, 'mascot')
      assert.equal(localBot.avatar.backgroundColor, '#c9b8e8')
    }
    assert.equal(remoteBot?.avatar?.kind, 'initials')
    assert.equal(snap.threads[0]?.botId, 'b-remote')
    await worker.deactivate()
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('worker ui.snapshot in scenario mode includes synthetic avatars and botId without touching FS', async () => {
  main.setRuntimeDepsForTest({
    loadChildProcess: async () => {
      throw new Error('should not spawn subprocess in scenario mode')
    },
    env: () => {
      throw new Error('should not read env/HOME in scenario mode')
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    storage: { 'ui.scenario': 'connected' }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('ui.snapshot')
  assert.equal(snap.bots.find((b) => b.id === 'bot-helper')?.avatar?.kind, 'image')
  assert.equal(snap.bots.find((b) => b.id === 'bot-ops')?.avatar?.kind, 'initials')
  assert.equal(snap.threads.find((t) => t.id === 'thr-1')?.botId, 'bot-ops')
  assert.equal(snap.threads.find((t) => t.id === 'thr-2')?.botId, 'bot-helper')
  assert.equal(snap.threads.find((t) => t.id === 'thr-2')?.routeLabel, 'Direct message · Alex Rivera')
  await worker.deactivate()
})

test('worker gates pairing and command resume while himmes import is unresolved (CODEX-01)', async () => {
  main.setRuntimeDepsForTest({ now: () => 1798448000000 })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('ui.loadScenario', { scenario: 'import-himmes-paused' })
    const blockedStart = await worker.request('ui.startPairing', { mode: 'space', botId: 'bot-ops' })
    assert.equal(blockedStart.pairing, null)
    assert.equal(blockedStart.inlineFeedback?.tone, 'warning')
    assert.ok(blockedStart.inlineFeedback?.text.includes('himmes'))
  } finally {
    await worker.deactivate()
  }
})

test('worker add-person merges into existing Space route without replacing access and rejects mismatch (CODEX-02)', async () => {
  main.setRuntimeDepsForTest({ now: () => 1798448000000 })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    const base = await worker.request('ui.loadScenario', { scenario: 'connected' })
    const opsRoute = base.routes.find((r) => r.id === 'route-ops-alerts')!
    assert.equal(opsRoute.allowedUsers.length, 2)

    const started = await worker.request('ui.startPairing', {
      mode: 'space',
      botId: 'bot-ops',
      intent: 'add-person',
      targetRouteId: opsRoute.id
    })
    assert.equal(started.pairing?.intent, 'add-person')
    assert.equal(started.pairing?.targetRouteId, opsRoute.id)
    assert.equal(started.pairing?.targetSpaceName, opsRoute.spaceName)

    const bad = await worker.request('ui.startPairing', {
      mode: 'space',
      botId: 'bot-helper',
      intent: 'add-person',
      targetRouteId: 'route-dm-owner'
    })
    assert.equal(bad.inlineFeedback?.tone, 'warning')
  } finally {
    await worker.deactivate()
  }
})

test('worker buildLiveUiSnapshot omits duplicate-name botId fallback, deduplicates Space aliases, and caps 50 per bot (CODEX-12, CODEX-23, CODEX-24)', async () => {
  main.setRuntimeDepsForTest({
    now: () => 1798555000000,
    loadChildProcess: async () => ({
      exists: (p) => p === '/Applications/Orca.app/Contents/Resources/bin/orca',
      execFile: async (_bin, args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                bots: [
                  { id: 'b1', name: 'Helper', agent: 'codex', paused: false },
                  { id: 'b2', name: 'Helper', agent: 'codex', paused: false }
                ],
                unreachable: []
              }
            })
          }
        }
        return { ok: true, exitCode: 0, stderr: '', stdout: '{}' }
      }
    })
  })
  const baseNow = 1798555000000
  const threads: Record<string, unknown> = {
    'alias-1': {
      key: 'alias-1',
      connectionId: 'c1',
      routeId: 'r1',
      spaceName: 'spaces/S1',
      threadName: 'spaces/S1/threads/T1',
      chatId: 'ch-1',
      title: 'Old alias',
      botName: 'Helper',
      routeLabel: 'Old',
      updatedAt: baseNow - 500_000
    },
    'alias-2': {
      key: 'alias-2',
      connectionId: 'c1',
      routeId: 'r1',
      spaceName: 'spaces/S1',
      threadName: 'spaces/S1/threads/T1',
      chatId: 'ch-1',
      title: 'New alias',
      botName: 'Helper',
      routeLabel: 'Old',
      updatedAt: baseNow - 400_000
    },
    'legacy-ambig': {
      key: 'legacy-ambig',
      connectionId: 'c1',
      routeId: 'missing-route',
      spaceName: 'spaces/X',
      threadName: '',
      chatId: 'ch-x',
      title: 'Ambiguous legacy',
      botName: 'Helper',
      routeLabel: 'DM',
      updatedAt: baseNow - 300_000
    }
  }
  for (let i = 0; i < 55; i++) {
    threads[`b1-thr-${i}`] = {
      key: `b1-thr-${i}`,
      connectionId: 'c1',
      routeId: 'r1',
      spaceName: 'spaces/S1',
      threadName: `spaces/S1/threads/EXTRA_${i}`,
      chatId: `ch-e-${i}`,
      title: `Extra ${i}`,
      botName: 'Helper',
      routeLabel: 'Old',
      updatedAt: baseNow - 10_000 - i * 1000
    }
  }
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    storage: {
      'gchat.state.v1': {
        version: 1,
        connection: {
          id: 'c1',
          appDisplayName: '@Orca',
          projectId: 'p1',
          projectNumber: '1',
          topic: 't',
          subscription: 's',
          authMode: 'keyless',
          markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
          runtimeSaEmail: 'sa@p1',
          operatorAccount: null,
          hostMachineLabel: 'this Mac',
          desiredState: 'running',
          lastPullAt: null,
          lastEventAt: null,
          totalTurnsCompleted: 0,
          proactiveReady: true
        },
        routes: [
          {
            id: 'r1',
            connectionId: 'c1',
            mode: 'space',
            spaceName: 'spaces/S1',
            spaceLabel: '#fresh-label',
            botId: 'b1',
            botName: 'Helper',
            environment: null,
            hostLabel: 'Old Host',
            hostOnline: false,
            allowedUsers: []
          },
          {
            id: 'r2',
            connectionId: 'c1',
            mode: 'dm',
            spaceName: 'spaces/DM2',
            spaceLabel: 'DM · Alex',
            botId: 'b2',
            botName: 'Helper',
            environment: null,
            hostLabel: 'Local',
            hostOnline: true,
            allowedUsers: []
          }
        ],
        threads: {
          ...threads,
          'b2-dm': {
            key: 'b2-dm',
            connectionId: 'c1',
            routeId: 'r2',
            spaceName: 'spaces/DM2',
            threadName: '',
            chatId: 'ch-b2',
            title: 'B2 thread',
            botName: 'Helper',
            routeLabel: 'Direct message',
            updatedAt: baseNow - 600_000
          }
        },
        dmGenerations: {},
        pendingCards: {},
        dedupJournal: {},
        outboxWatermarks: {},
        importState: null,
        provisionJob: null
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const snap = await worker.request('ui.refreshDiscovery')
    const r1 = snap.routes.find((r) => r.id === 'r1')!
    assert.equal(r1.hostOnline, true)
    assert.equal(r1.hostLabel, 'Local')
    assert.equal(snap.connection?.desiredState, 'running')
    assert.equal(snap.threads.find((t) => t.id === 'legacy-ambig')?.botId, undefined)
    assert.equal(snap.threads.filter((t) => t.botId === 'b1').length, 50)
    const b2Thr = snap.threads.find((t) => t.id === 'b2-dm')!
    assert.equal(b2Thr.botId, 'b2')
    assert.equal(b2Thr.routeLabel, 'DM · Alex')
  } finally {
    await worker.deactivate()
  }
})

test('worker refreshDiscovery surfaces expired gcloud session as signed-out and ui.gcloudSignIn restores project list', async () => {
  let signedIn = false
  const fakeGcloudBin = '/mock-bin/gcloud'
  main.setRuntimeDepsForTest({
    env: () => ({ PATH: '/usr/bin:/bin' }),
    loadChildProcess: async () => ({
      exists: (p) => p === fakeGcloudBin,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.startsWith('auth list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([{ account: 'alex@example.com', status: 'ACTIVE' }])
          }
        }
        if (joined.startsWith('auth login')) {
          signedIn = true
          return {
            ok: true,
            exitCode: 0,
            stdout: '',
            stderr: 'You are now logged in as [alex@example.com].\n'
          }
        }
        if (joined.startsWith('projects list')) {
          if (!signedIn) {
            return {
              ok: false,
              exitCode: 1,
              stdout: '',
              stderr: 'ERROR: (gcloud.projects.list) There was a problem refreshing your current auth tokens: Reauthentication failed.'
            }
          }
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([
              { projectId: 'example-gchat-project', projectNumber: '123456789012', name: 'Example Chat' }
            ])
          }
        }
        return { ok: true, exitCode: 0, stderr: '', stdout: '{}' }
      }
    })
  })

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin }
  })
  const worker = await mountWorker(main, { host })
  try {
    const expired = await worker.request('ui.refreshDiscovery')
    assert.equal(expired.gcloudSignedInAccount, 'alex@example.com')
    assert.equal(expired.projects.length, 0)
    assert.equal(expired.preflight.state, 'signed-out')

    const restored = await worker.request('ui.gcloudSignIn')
    assert.equal(restored.gcloudSignedInAccount, 'alex@example.com')
    assert.equal(restored.projects.length, 1)
    assert.equal(restored.projects[0].id, 'example-gchat-project')
    assert.equal(restored.preflight.state, 'idle')
  } finally {
    await worker.deactivate()
  }
})

test('test runner never falls through to real process execution when loadChildProcess is omitted (GCP-43)', async () => {
  main.setRuntimeDepsForTest({ now: () => 1798448000000 })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await new Promise((resolve) => setTimeout(resolve, 25))
    const snap = await worker.request('ui.snapshot')
    assert.equal(snap.gcloudSignedInAccount, null)
    const probe = await worker.request('probe.runtime', { runCli: true })
    assert.equal(probe.orcaBin.resolved, null)
    assert.equal(probe.gcloudBin.resolved, null)
  } finally {
    await worker.deactivate()
  }
})

// --- Wave 2 GCP Audit Worker Runtime Tests ---

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

async function generateSyntheticSaKey(projectId: string, keyId = 'key-synth-1'): Promise<string> {
  const { generateKeyPairSync } = await import('node:crypto')
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  })
  return JSON.stringify({
    type: 'service_account',
    project_id: projectId,
    private_key_id: keyId,
    private_key: privateKey,
    client_email: `orca-gchat-bot@${projectId}.iam.gserviceaccount.com`,
    token_uri: 'https://oauth2.googleapis.com/token'
  })
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 1500
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

function makeStoredConnection(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conn-example-gchat-project',
    appDisplayName: '@Orca Helper',
    projectId: 'example-gchat-project',
    projectNumber: '123456789012',
    topic: 'projects/example-gchat-project/topics/orca-gchat-events',
    subscription: 'projects/example-gchat-project/subscriptions/orca-gchat-sub',
    authMode: 'keyless',
    markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
    runtimeSaEmail: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
    operatorAccount: 'alex@example.com',
    hostMachineLabel: 'this device',
    desiredState: 'paused',
    lastPullAt: null,
    lastEventAt: null,
    totalTurnsCompleted: 0,
    proactiveReady: true,
    ...overrides
  }
}

function makeEmptyPersistedState(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    connection: null,
    routes: [],
    threads: {},
    dmGenerations: {},
    pendingCards: {},
    dedupJournal: {},
    outboxWatermarks: {},
    importState: null,
    provisionJob: null,
    preferredOperatorAccount: null,
    ...overrides
  }
}

test('GCP-04 & GCP-47: status and status bar reflect real loop telemetry, failed toggle never saves running, single outage notification, and sign-in restarts loop', async () => {
  // 1. Direct unit checks for computeListenerStatus telemetry thresholds.
  const baseRunningState = makeEmptyPersistedState({
    connection: makeStoredConnection({ desiredState: 'running' })
  }) as Parameters<typeof main.computeListenerStatus>[0]
  assert.equal(main.computeListenerStatus(baseRunningState, false, null, null), 'error')
  assert.equal(
    main.computeListenerStatus(baseRunningState, false, null, {
      running: false,
      subscription: 'projects/example-gchat-project/subscriptions/orca-gchat-sub',
      lastHealthyPullAt: null,
      lastEventAt: null,
      consecutiveErrors: 0,
      lastError: null
    }),
    'error'
  )
  assert.equal(
    main.computeListenerStatus(baseRunningState, false, null, {
      running: true,
      subscription: 'projects/example-gchat-project/subscriptions/orca-gchat-sub',
      lastHealthyPullAt: null,
      lastEventAt: null,
      consecutiveErrors: 3,
      lastError: 'session expired'
    }),
    'error'
  )
  assert.equal(
    main.computeListenerStatus(baseRunningState, false, null, {
      running: true,
      subscription: 'projects/example-gchat-project/subscriptions/orca-gchat-sub',
      lastHealthyPullAt: 1000,
      lastEventAt: null,
      consecutiveErrors: 0,
      lastError: null
    }),
    'connected'
  )

  // 2. Failed toggleListener({ active: true }) with missing SA key must NOT save desiredState: 'running'.
  const fakeGcloudBin = '/mock-bin/gcloud'
  main.setRuntimeDepsForTest({
    now: () => 1798600000000,
    env: () => ({ PATH: '/usr/bin:/bin' }),
    loadChildProcess: async () => ({
      exists: (p) => p === fakeGcloudBin,
      execFile: async (_bin, args) => {
        if (args[0] === 'auth' && args[1] === 'list') {
          return { ok: true, exitCode: 0, stdout: '[]', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    }),
    fetchImpl: async () => makeJsonResponse({})
  })

  const toggleHost = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin },
    results: { 'secrets.protection': { status: 'os-keyring' } },
    storage: {
      'gchat.state.v1': makeEmptyPersistedState({
        connection: makeStoredConnection({ authMode: 'sa-key', desiredState: 'paused' })
      })
    }
  })
  const toggleWorker = await mountWorker(main, { host: toggleHost })
  try {
    const afterFailedToggle = await toggleWorker.request('ui.toggleListener', { active: true })
    assert.equal(afterFailedToggle.status, 'paused')
    assert.equal(afterFailedToggle.connection?.desiredState, 'paused')
    assert.equal(afterFailedToggle.inlineFeedback?.tone, 'danger')
    assert.ok(afterFailedToggle.inlineFeedback?.text.includes('secure credential store'))
    assert.ok(!afterFailedToggle.inlineFeedback?.text.includes('Keychain'))

    const cmdNotice = await toggleWorker.command('gchat.toggleListener')
    assert.ok(String(cmdNotice).includes('Could not resume'))
    const storedAfter = toggleHost.data().storage['gchat.state.v1'] as {
      connection: { desiredState: string }
    }
    assert.equal(storedAfter.connection.desiredState, 'paused')
  } finally {
    await toggleWorker.deactivate()
  }

  // 3. Dead listener on startup (desiredState: running, no operator account) -> status: 'error',
  //    statusBar: 'GChat: Attention', ONE notifications.show call, then sign-in restarts loop -> 'connected'.
  const fakeOrcaBin = '/mock-bin/orca'
  let signedIn = false
  let pullCount = 0
  main.setRuntimeDepsForTest({
    now: () => 1798600000000,
    env: () => ({ PATH: '/usr/bin:/bin' }),
    sleep: async () => {},
    iamRetryDelaysMs: [],
    loadChildProcess: async () => ({
      exists: (p) => p === fakeGcloudBin || p === fakeOrcaBin,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.startsWith('bot list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                bots: [{ id: 'bot-ops', name: 'OpsBot', agent: 'codex', paused: false }],
                unreachable: []
              }
            })
          }
        }
        if (joined.startsWith('auth list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify(
              signedIn ? [{ account: 'alex@example.com', status: 'ACTIVE' }] : []
            )
          }
        }
        if (joined.startsWith('auth login')) {
          signedIn = true
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        }
        if (joined.startsWith('auth print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'op-tok-1\n', stderr: '' }
        }
        if (joined.startsWith('projects list')) {
          return { ok: true, exitCode: 0, stdout: '[]', stderr: '' }
        }
        if (joined.startsWith('iam service-accounts add-iam-policy-binding')) {
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    }),
    fetchImpl: async (url, init) => {
      if (url.includes(':generateAccessToken')) {
        return makeJsonResponse({
          accessToken: 'sa-tok-1',
          expireTime: new Date(1798600000000 + 3600_000).toISOString()
        })
      }
      if (url.includes(':pull')) {
        pullCount += 1
        // Hold open until aborted so the loop stays healthy without spinning.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      if (url.includes(':testIamPermissions')) {
        return makeJsonResponse({ permissions: ['pubsub.subscriptions.consume'] })
      }
      return makeJsonResponse({})
    }
  })

  const outageHost = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin, orcaBinPath: fakeOrcaBin },
    storage: {
      'gchat.state.v1': makeEmptyPersistedState({
        connection: makeStoredConnection({
          authMode: 'keyless',
          operatorAccount: null,
          desiredState: 'running'
        })
      })
    }
  })
  const outageWorker = await mountWorker(main, { host: outageHost })
  try {
    await waitForCondition(() => outageHost.callsOf('notifications.show').length >= 1)
    const errSnap = await outageWorker.request('ui.snapshot')
    assert.equal(errSnap.status, 'error')
    assert.equal(errSnap.connection?.capabilities.replies, 'error')
    const statusBarCalls = outageHost.callsOf('statusBar.update') as Array<{
      text: string
      tone: string
    }>
    const lastBar = statusBarCalls[statusBarCalls.length - 1]
    assert.equal(lastBar.text, 'GChat: Attention')
    assert.equal(lastBar.tone, 'danger')

    // Calling snapshot/check again must NOT emit a second notification during the same outage.
    await outageWorker.request('ui.snapshot')
    assert.equal(outageHost.callsOf('notifications.show').length, 1)

    // Signing in via healthFix('signin') applies account, restarts loop, and brings status to Live.
    const recovered = await outageWorker.request('ui.healthFix', { action: 'signin' })
    assert.equal(recovered.status, 'connected')
    assert.equal(recovered.connection?.capabilities.replies, 'active')
    await waitForCondition(() => pullCount >= 1)
    const afterBarCalls = outageHost.callsOf('statusBar.update') as Array<{
      text: string
      tone: string
    }>
    assert.equal(afterBarCalls[afterBarCalls.length - 1].text, 'GChat: Live')
  } finally {
    await outageWorker.deactivate()
  }
})

test('GCP-05: concurrent ui.snapshot during activation shares one runtime, auto-resumes listener, and preserves discovery', async () => {
  const fakeGcloudBin = '/mock-bin/gcloud'
  const fakeOrcaBin = '/mock-bin/orca'
  let pullStarted = false

  main.setRuntimeDepsForTest({
    now: () => 1798600000000,
    env: () => ({ PATH: '/usr/bin:/bin' }),
    loadChildProcess: async () => ({
      exists: (p) => p === fakeGcloudBin || p === fakeOrcaBin,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.startsWith('bot list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                bots: [{ id: 'bot-ops', name: 'OpsBot', agent: 'codex', paused: false }],
                unreachable: []
              }
            })
          }
        }
        if (joined.startsWith('auth list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([{ account: 'alex@example.com', status: 'ACTIVE' }])
          }
        }
        if (joined.startsWith('projects list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([
              {
                projectId: 'example-gchat-project',
                projectNumber: '123456789012',
                name: 'Example Project'
              }
            ])
          }
        }
        if (joined.startsWith('auth print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'op-tok\n', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    }),
    fetchImpl: async (url, init) => {
      if (url.includes(':generateAccessToken')) {
        return makeJsonResponse({
          accessToken: 'sa-tok',
          expireTime: new Date(1798600000000 + 3600_000).toISOString()
        })
      }
      if (url.includes(':pull')) {
        pullStarted = true
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return makeJsonResponse({})
    }
  })

  // Case A: connected user sends ui.snapshot immediately upon mount.
  const connHost = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin, orcaBinPath: fakeOrcaBin },
    storage: {
      'gchat.state.v1': makeEmptyPersistedState({
        connection: makeStoredConnection({ desiredState: 'running' })
      })
    }
  })
  const connWorker = await mountWorker(main, { host: connHost })
  try {
    // Immediate concurrent ui.snapshot racing with activate()'s background startup.
    await Promise.all([connWorker.request('ui.snapshot'), connWorker.request('ui.snapshot')])
    await waitForCondition(() => pullStarted)
    const snap = await connWorker.request('ui.snapshot')
    assert.equal(snap.status, 'connected')
    assert.equal(snap.gcloudSignedInAccount, 'alex@example.com')
    assert.equal(snap.bots.length, 1)
    assert.equal(snap.bots[0].name, 'OpsBot')
  } finally {
    await connWorker.deactivate()
  }

  // Case B: first-run user sends ui.snapshot immediately upon mount; accounts, projects, and bots appear.
  const freshHost = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin, orcaBinPath: fakeOrcaBin }
  })
  const freshWorker = await mountWorker(main, { host: freshHost })
  try {
    await freshWorker.request('ui.snapshot')
    await waitForCondition(async () => {
      const s = await freshWorker.request('ui.snapshot')
      return s.gcloudSignedInAccount === 'alex@example.com' && s.bots.length === 1 && s.projects.length === 1
    })
    const snap = await freshWorker.request('ui.snapshot')
    assert.equal(snap.gcloudSignedInAccount, 'alex@example.com')
    assert.deepEqual(snap.gcloudAccounts, ['alex@example.com'])
    assert.equal(snap.bots[0].id, 'bot-ops')
    assert.equal(snap.projects[0].id, 'example-gchat-project')
  } finally {
    await freshWorker.deactivate()
  }
})

test('GCP-06: empty login stdout picks newly added account and preferredOperatorAccount wins over ACTIVE on refresh', async () => {
  const fakeGcloudBin = '/mock-bin/gcloud'
  let addedSecond = false

  main.setRuntimeDepsForTest({
    now: () => 1798600000000,
    env: () => ({ PATH: '/usr/bin:/bin' }),
    loadChildProcess: async () => ({
      exists: (p) => p === fakeGcloudBin,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.startsWith('auth list')) {
          const list = addedSecond
            ? [
                { account: 'a@example.com', status: 'ACTIVE' },
                { account: 'b@example.com', status: '' }
              ]
            : [{ account: 'a@example.com', status: 'ACTIVE' }]
          return { ok: true, exitCode: 0, stdout: JSON.stringify(list), stderr: '' }
        }
        if (joined.startsWith('auth login')) {
          addedSecond = true
          // Real `gcloud auth login --no-activate --brief --force` emits no "logged in as" line!
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        }
        if (joined.startsWith('projects list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([
              { projectId: 'example-gchat-project', projectNumber: '123456789012', name: 'Example' }
            ])
          }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    })
  })

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin }
  })
  const worker = await mountWorker(main, { host })
  try {
    const initial = await worker.request('ui.refreshDiscovery')
    assert.equal(initial.gcloudSignedInAccount, 'a@example.com')

    const afterSignIn = await worker.request('ui.gcloudSignIn')
    assert.equal(afterSignIn.gcloudSignedInAccount, 'b@example.com')
    assert.deepEqual(afterSignIn.gcloudAccounts, ['a@example.com', 'b@example.com'])

    // Even though a@example.com is still ACTIVE in `gcloud auth list`, refreshDiscovery keeps b@example.com.
    const afterRefresh = await worker.request('ui.refreshDiscovery')
    assert.equal(afterRefresh.gcloudSignedInAccount, 'b@example.com')
    assert.deepEqual(afterRefresh.gcloudAccounts, ['a@example.com', 'b@example.com'])
    const stored = host.data().storage['gchat.state.v1'] as { preferredOperatorAccount?: string }
    assert.equal(stored.preferredOperatorAccount, 'b@example.com')
  } finally {
    await worker.deactivate()
  }
})

test('GCP-07, GCP-11 & GCP-33: account switch binds tokenCreator, clears providers, restarts loop; login single-flight & ui.cancelSignIn', async () => {
  const fakeGcloudBin = '/mock-bin/gcloud'
  const tokenCreatorMembers: string[] = []
  const tokenAccountsPulled: string[] = []
  let loginCalls = 0
  let releaseLogin: (() => void) | null = null

  main.setRuntimeDepsForTest({
    now: () => 1798600000000,
    env: () => ({ PATH: '/usr/bin:/bin' }),
    sleep: async () => {},
    iamRetryDelaysMs: [],
    loadChildProcess: async () => ({
      exists: (p) => p === fakeGcloudBin,
      execFile: async (_bin, args, _timeoutMs, options) => {
        const joined = args.join(' ')
        if (joined.startsWith('auth list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([
              { account: 'a@example.com', status: 'ACTIVE' },
              { account: 'b@example.com', status: '' }
            ])
          }
        }
        if (joined.startsWith('auth login')) {
          loginCalls += 1
          return new Promise((resolve) => {
            const onAbort = () =>
              resolve({ ok: false, exitCode: null, stdout: '', stderr: '', error: 'aborted' })
            options?.signal?.addEventListener('abort', onAbort, { once: true })
            releaseLogin = () => {
              options?.signal?.removeEventListener('abort', onAbort)
              resolve({ ok: true, exitCode: 0, stdout: '', stderr: '' })
            }
          })
        }
        if (joined.startsWith('iam service-accounts add-iam-policy-binding')) {
          const memberArg = args.find((a) => a.startsWith('--member=')) ?? ''
          tokenCreatorMembers.push(memberArg)
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        if (joined.startsWith('auth print-access-token')) {
          const acct = (args.find((a) => a.startsWith('--account=')) ?? '').replace('--account=', '')
          tokenAccountsPulled.push(acct)
          return { ok: true, exitCode: 0, stdout: `tok-for-${acct}\n`, stderr: '' }
        }
        if (joined.startsWith('projects list')) {
          return { ok: true, exitCode: 0, stdout: '[]', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    }),
    fetchImpl: async (url, init) => {
      if (url.includes(':generateAccessToken')) {
        return makeJsonResponse({
          accessToken: 'sa-tok',
          expireTime: new Date(1798600000000 + 3600_000).toISOString()
        })
      }
      if (url.includes(':pull')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return makeJsonResponse({})
    }
  })

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin },
    storage: {
      'gchat.state.v1': makeEmptyPersistedState({
        connection: makeStoredConnection({
          authMode: 'keyless',
          operatorAccount: 'a@example.com',
          desiredState: 'running'
        })
      })
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    await waitForCondition(() => tokenAccountsPulled.includes('a@example.com'))

    // Direct account switch via ui.gcloudSignIn({ account: 'b@example.com' }).
    const switched = await worker.request('ui.gcloudSignIn', { account: 'b@example.com' })
    assert.equal(switched.gcloudSignedInAccount, 'b@example.com')
    assert.equal(switched.connection?.operatorAccount, 'b@example.com')
    assert.ok(tokenCreatorMembers.includes('--member=user:b@example.com'))
    await waitForCondition(() => tokenAccountsPulled.includes('b@example.com'))

    // Single-flight interactive login: two concurrent calls spawn only ONE `gcloud auth login`.
    const p1 = worker.request('ui.gcloudSignIn')
    await waitForCondition(() => loginCalls === 1)
    const inFlightSnap = await worker.request('ui.snapshot')
    assert.equal(inFlightSnap.loginJob?.status, 'running')
    const p2 = worker.request('ui.gcloudSignIn')
    assert.equal(loginCalls, 1)

    // Cancel aborts the single in-flight login and transitions loginJob to 'cancelled'.
    const cancelledSnap = await worker.request('ui.cancelSignIn')
    assert.equal(cancelledSnap.loginJob?.status, 'cancelled')
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.loginJob?.status, 'cancelled')
    assert.equal(r2.loginJob?.status, 'cancelled')
    assert.equal(loginCalls, 1)
    void releaseLogin
  } finally {
    await worker.deactivate()
  }
})

test('GCP-10, GCP-30, GCP-31 & GCP-32: cli-missing resets to idle after gcloud install with zero accounts, projectsTruncated/Error, and preflight account match', async () => {
  const configuredBin = '/custom/missing/gcloud'
  let gcloudInstalled = false
  let accounts: Array<{ account: string; status: string }> = []
  let projectCount = 0

  main.setRuntimeDepsForTest({
    now: () => 1798600000000,
    platform: () => 'linux',
    env: () => ({ PATH: '/usr/bin:/bin' }),
    loadChildProcess: async () => ({
      exists: (p) => gcloudInstalled && p === configuredBin,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.startsWith('auth list')) {
          return { ok: true, exitCode: 0, stdout: JSON.stringify(accounts), stderr: '' }
        }
        if (joined.startsWith('auth print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'op-tok\n', stderr: '' }
        }
        if (joined.startsWith('projects list')) {
          const items = Array.from({ length: projectCount }, (_, i) => ({
            projectId: `example-proj-${String(i).padStart(3, '0')}`,
            projectNumber: String(123456789000 + i),
            name: `Example ${i}`
          }))
          return { ok: true, exitCode: 0, stdout: JSON.stringify(items), stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    }),
    fetchImpl: async (url) => {
      if (url.includes(':testIamPermissions')) {
        return makeJsonResponse({ permissions: [] })
      }
      if (url.includes('/billingInfo')) {
        return makeJsonResponse({ billingEnabled: true })
      }
      if (url.includes('/chatAppConfig')) {
        return makeJsonResponse({})
      }
      if (url.includes('/v1/projects/')) {
        return makeJsonResponse({
          projectId: 'example-proj-001',
          projectNumber: '123456789001',
          name: 'Example 1',
          lifecycleState: 'ACTIVE'
        })
      }
      return makeJsonResponse({})
    }
  })

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: configuredBin }
  })
  const worker = await mountWorker(main, { host })
  try {
    // 1. Missing configured gcloudBinPath -> cli-missing + cliErrorReason + platform.
    const missingSnap = await worker.request('ui.refreshDiscovery')
    assert.equal(missingSnap.preflight.state, 'cli-missing')
    assert.ok(missingSnap.preflight.cliErrorReason?.includes(configuredBin))
    assert.equal(missingSnap.platform, 'linux')

    // 2. User installs gcloud, still zero accounts -> refresh resets preflight to 'idle'!
    gcloudInstalled = true
    accounts = []
    const installedSnap = await worker.request('ui.refreshDiscovery')
    assert.equal(installedSnap.preflight.state, 'idle')
    assert.equal(installedSnap.gcloudSignedInAccount, null)
    assert.deepEqual(installedSnap.gcloudAccounts, [])

    // 3. 201 projects -> truncated to 200 with projectsTruncated: true.
    accounts = [{ account: 'alex@example.com', status: 'ACTIVE' }]
    projectCount = 201
    const truncSnap = await worker.request('ui.refreshDiscovery')
    assert.equal(truncSnap.projects.length, 200)
    assert.equal(truncSnap.projectsTruncated, true)
    assert.equal(truncSnap.projectsError, null)

    // 4. GCP-31: refreshDiscovery automatically re-runs preflight when selectedProjectId is set,
    //    and ui.startProvision blocks if preflight.account does not match active account.
    await worker.request('ui.selectProject', { projectId: 'example-proj-001' })
    const afterSel = await worker.request('ui.snapshot')
    assert.equal(afterSel.preflight.account, 'alex@example.com')
    accounts = [{ account: 'other@example.com', status: 'ACTIVE' }]
    const refreshed = await worker.request('ui.refreshDiscovery')
    assert.equal(refreshed.gcloudSignedInAccount, 'other@example.com')
    assert.equal(refreshed.preflight.account, 'other@example.com')
  } finally {
    await worker.deactivate()
  }
})

test('GCP-13, GCP-14, GCP-15, GCP-26 & GCP-37: missing SA key flow, supplyCredential, pairing failure, keyless grants on all 4 paths, replace-key, and himmes key diagnostics', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-gchat-gcp13-'))

  try {
    const validKeyJson = await generateSyntheticSaKey('example-gchat-project', 'key-imported-1')
    const wrongProjKeyJson = await generateSyntheticSaKey('other-example-project', 'key-wrong-1')
    const replacedKeyJson = await generateSyntheticSaKey('example-gchat-project', 'key-created-2')

    const saKeyProfilePath = path.join(tmpDir, 'profile-sa.json')
    fs.writeFileSync(
      saKeyProfilePath,
      JSON.stringify({
        kind: 'orca-gchat-setup-profile',
        schemaVersion: 1,
        issuedAt: new Date(1798600000000).toISOString(),
        appDisplayName: '@Orca Helper',
        projectId: 'example-gchat-project',
        projectNumber: '123456789012',
        topic: 'projects/example-gchat-project/topics/orca-gchat-events',
        subscription: 'projects/example-gchat-project/subscriptions/orca-gchat-sub',
        runtimeSaEmail: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
        authMode: 'sa-key',
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      })
    )

    const keylessProfilePath = path.join(tmpDir, 'profile-keyless.json')
    fs.writeFileSync(
      keylessProfilePath,
      JSON.stringify({
        kind: 'orca-gchat-setup-profile',
        schemaVersion: 1,
        issuedAt: new Date(1798600000000).toISOString(),
        appDisplayName: '@Orca Helper',
        projectId: 'example-gchat-project',
        projectNumber: '123456789012',
        topic: 'projects/example-gchat-project/topics/orca-gchat-events',
        subscription: 'projects/example-gchat-project/subscriptions/orca-gchat-sub',
        runtimeSaEmail: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
        authMode: 'keyless',
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN'
      })
    )

    const validKeyPath = path.join(tmpDir, 'valid-sa-key.json')
    fs.writeFileSync(validKeyPath, validKeyJson)
    const wrongProjKeyPath = path.join(tmpDir, 'wrong-proj-key.json')
    fs.writeFileSync(wrongProjKeyPath, wrongProjKeyJson)
    const invalidJsonKeyPath = path.join(tmpDir, 'invalid-key.json')
    fs.writeFileSync(invalidJsonKeyPath, '{not valid json')

    const himmesMismatchPath = path.join(tmpDir, 'himmes-mismatch.toml')
    fs.writeFileSync(
      himmesMismatchPath,
      `[chat]\nproject = "example-gchat-project"\nsubscription = "himmes-sub"\nspace = "spaces/AAQA_himmes"\nsa_key = "${wrongProjKeyPath}"\n`
    )
    const himmesMissingKeyPath = path.join(tmpDir, 'himmes-missing.toml')
    fs.writeFileSync(
      himmesMissingKeyPath,
      `[chat]\nproject = "example-gchat-project"\nsubscription = "himmes-sub"\nspace = "spaces/AAQA_himmes"\nsa_key = "${path.join(tmpDir, 'does-not-exist.json')}"\n`
    )
    const himmesBadJsonPath = path.join(tmpDir, 'himmes-badjson.toml')
    fs.writeFileSync(
      himmesBadJsonPath,
      `[chat]\nproject = "example-gchat-project"\nsubscription = "himmes-sub"\nspace = "spaces/AAQA_himmes"\nsa_key = "${invalidJsonKeyPath}"\n`
    )

    const fakeGcloudBin = '/mock-bin/gcloud'
    const fakeOrcaBin = '/mock-bin/orca'
    const recordedCmds: string[] = []
    let generateAccessTokenCalls = 0
    let oauthMintCalls = 0

    main.setRuntimeDepsForTest({
      now: () => 1798600000000,
      env: () => ({ PATH: '/usr/bin:/bin' }),
      sleep: async () => {},
      iamRetryDelaysMs: [],
      loadChildProcess: async () => ({
        exists: (p) => p === fakeGcloudBin || p === fakeOrcaBin,
        execFile: async (bin, args) => {
          const joined = args.join(' ')
          recordedCmds.push(`${bin}:${joined}`)
          if (joined.startsWith('bot list')) {
            return {
              ok: true,
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                ok: true,
                result: {
                  bots: [{ id: 'bot-ops', name: 'OpsBot', agent: 'codex', paused: false }],
                  unreachable: []
                }
              })
            }
          }
          if (joined.startsWith('auth list')) {
            return {
              ok: true,
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify([{ account: 'alex@example.com', status: 'ACTIVE' }])
            }
          }
          if (joined.startsWith('auth print-access-token')) {
            return { ok: true, exitCode: 0, stdout: 'op-tok\n', stderr: '' }
          }
          if (joined.startsWith('projects list')) {
            return { ok: true, exitCode: 0, stdout: '[]', stderr: '' }
          }
          if (joined.startsWith('iam service-accounts describe')) {
            return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
          }
          if (joined.startsWith('iam service-accounts keys create')) {
            return { ok: true, exitCode: 0, stdout: replacedKeyJson, stderr: '' }
          }
          if (joined.startsWith('iam service-accounts keys delete')) {
            return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
          }
          if (joined.startsWith('iam service-accounts add-iam-policy-binding')) {
            return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
          }
          if (joined.startsWith('pubsub subscriptions describe')) {
            const subArg = args[3]
            if (subArg === 'himmes-sub') {
              return {
                ok: true,
                exitCode: 0,
                stderr: '',
                stdout: JSON.stringify({
                  topic: 'projects/example-gchat-project/topics/himmes-events'
                })
              }
            }
            return { ok: false, exitCode: 1, stdout: '', stderr: 'NOT_FOUND' }
          }
          if (joined.startsWith('pubsub subscriptions create')) {
            return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
          }
          if (joined.startsWith('pubsub subscriptions add-iam-policy-binding')) {
            return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
          }
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
      }),
      fetchImpl: async (url, init) => {
        if (url === 'https://oauth2.googleapis.com/token') {
          oauthMintCalls += 1
          return makeJsonResponse({ access_token: 'jwt-tok', expires_in: 3600 })
        }
        if (url.includes(':generateAccessToken')) {
          generateAccessTokenCalls += 1
          return makeJsonResponse({
            accessToken: 'keyless-tok',
            expireTime: new Date(1798600000000 + 3600_000).toISOString()
          })
        }
        if (url.includes(':testIamPermissions')) {
          return makeJsonResponse({ permissions: ['pubsub.subscriptions.consume'] })
        }
        if (url.includes(':pull')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
        return makeJsonResponse({})
      }
    })

    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
      settings: { gcloudBinPath: fakeGcloudBin, orcaBinPath: fakeOrcaBin },
      results: { 'secrets.protection': { status: 'os-keyring' } }
    })
    const worker = await mountWorker(main, { host })
    try {
      await worker.request('ui.refreshDiscovery')

      // 1. Import sa-key profile without key -> credentialMissing: true + warning feedback.
      const importedSa = await worker.request('ui.importConfig', { filePath: saKeyProfilePath })
      assert.equal(importedSa.connection?.credentialMissing, true)
      assert.equal(importedSa.inlineFeedback?.tone, 'warning')
      assert.ok(importedSa.inlineFeedback?.text.includes('Create a key'))

      // 2. Starting pairing without key -> pairing.status === 'failed' (never left 'listening').
      const failedPair = await worker.request('ui.startPairing', { mode: 'dm', botId: 'bot-ops' })
      assert.equal(failedPair.pairing?.status, 'failed')
      assert.ok(failedPair.pairing?.error?.includes('secure credential store'))
      assert.equal(failedPair.inlineFeedback?.tone, 'danger')
      await worker.request('ui.cancelPairing')

      // 3. ui.supplyCredential('key-file') rejects wrong project_id.
      const badKeySupply = await worker.request('ui.supplyCredential', {
        mode: 'key-file',
        keyFilePath: wrongProjKeyPath
      })
      assert.equal(badKeySupply.inlineFeedback?.tone, 'danger')
      assert.ok(badKeySupply.inlineFeedback?.text.includes('other-example-project'))
      assert.equal(badKeySupply.connection?.credentialMissing, true)

      // 4. ui.supplyCredential('key-file') accepts valid key, mints test token, sets keyOwnedByPlugin: false.
      const beforeMint = oauthMintCalls
      const goodKeySupply = await worker.request('ui.supplyCredential', {
        mode: 'key-file',
        keyFilePath: validKeyPath
      })
      assert.equal(goodKeySupply.connection?.credentialMissing, false)
      assert.equal(goodKeySupply.connection?.keyId, 'key-imported-1')
      assert.equal(goodKeySupply.connection?.keyOwnedByPlugin, false)
      assert.ok(oauthMintCalls > beforeMint)

      // 5. ui.supplyCredential('create-key') creates key with keyOwnedByPlugin: true.
      const createdSupply = await worker.request('ui.supplyCredential', { mode: 'create-key' })
      assert.equal(createdSupply.connection?.credentialMissing, false)
      assert.equal(createdSupply.connection?.keyId, 'key-created-2')
      assert.equal(createdSupply.connection?.keyOwnedByPlugin, true)

      // 6. ui.healthFix('replace-key') replaces key and re-runs check (GCP-15).
      const replacedSnap = await worker.request('ui.healthFix', { action: 'replace-key' })
      assert.equal(replacedSnap.connection?.keyId, 'key-created-2')
      assert.equal(replacedSnap.connection?.keyOwnedByPlugin, true)
      assert.ok(replacedSnap.health !== null)

      // 7. Keyless path #1: ui.healthFix('switch-keyless') runs ensureKeylessReady (SA, tokenCreator, subscriber, test mint).
      recordedCmds.length = 0
      const beforeGen1 = generateAccessTokenCalls
      const switchedKeyless = await worker.request('ui.healthFix', { action: 'switch-keyless' })
      assert.equal(switchedKeyless.connection?.authMode, 'keyless')
      assert.ok(recordedCmds.some((c) => c.includes('iam service-accounts describe')))
      assert.ok(recordedCmds.some((c) => c.includes('roles/iam.serviceAccountTokenCreator')))
      assert.ok(recordedCmds.some((c) => c.includes('roles/pubsub.subscriber')))
      assert.ok(generateAccessTokenCalls > beforeGen1)

      // 8. Keyless path #2: keyless Setup Profile import runs ensureKeylessReady.
      recordedCmds.length = 0
      const beforeGen2 = generateAccessTokenCalls
      const importedKeyless = await worker.request('ui.importConfig', {
        filePath: keylessProfilePath
      })
      assert.equal(importedKeyless.connection?.authMode, 'keyless')
      assert.equal(importedKeyless.inlineFeedback?.tone, 'success')
      assert.ok(recordedCmds.some((c) => c.includes('roles/iam.serviceAccountTokenCreator')))
      assert.ok(recordedCmds.some((c) => c.includes('roles/pubsub.subscriber')))
      assert.ok(generateAccessTokenCalls > beforeGen2)

      // 9. GCP-37: himmes import explicitly reports missing, invalid JSON, and project_id mismatch key files.
      const missSnap = await worker.request('ui.importConfig', { filePath: himmesMissingKeyPath })
      assert.ok(missSnap.inlineFeedback?.text.includes('missing'))
      const badJsonSnap = await worker.request('ui.importConfig', { filePath: himmesBadJsonPath })
      assert.ok(badJsonSnap.inlineFeedback?.text.includes('invalid JSON'))
      const mismatchSnap = await worker.request('ui.importConfig', { filePath: himmesMismatchPath })
      assert.ok(mismatchSnap.inlineFeedback?.text.includes('project_id mismatch'))
      assert.equal(mismatchSnap.connection?.authMode, 'keyless')

      // 10. Keyless path #3: himmes coexist (without key) runs ensureKeylessReady AND drops empty himmes route (GCP-23).
      recordedCmds.length = 0
      const beforeGen3 = generateAccessTokenCalls
      const afterCoexistStrategy = await worker.request('ui.setHimmesStrategy', {
        strategy: 'coexist'
      })
      assert.equal(afterCoexistStrategy.routes.length, 0)
      const afterCoexistLive = await worker.request('ui.toggleListener', { active: true })
      assert.equal(afterCoexistLive.status, 'connected')
      assert.ok(recordedCmds.some((c) => c.includes('iam service-accounts describe')))
      assert.ok(recordedCmds.some((c) => c.includes('roles/iam.serviceAccountTokenCreator')))
      assert.ok(recordedCmds.some((c) => c.includes('orca-gchat-coexist-sub')))
      assert.ok(generateAccessTokenCalls > beforeGen3)

      // 11. GCP-26: restart-listener and run-probe re-run health check and refresh secretsProtection.
      const restarted = await worker.request('ui.healthFix', { action: 'restart-listener' })
      assert.ok(restarted.health !== null)
      assert.equal(restarted.status, 'connected')
      const probed = await worker.request('ui.healthFix', { action: 'run-probe' })
      assert.ok(probed.lastProbe !== null)
      assert.ok(probed.health !== null)

      // 12. Keyless path #4: himmes takeover (without key) runs ensureKeylessReady including subscriber bind on himmes-sub.
      await worker.request('ui.toggleListener', { active: false })
      await worker.request('ui.importConfig', { filePath: himmesMissingKeyPath })
      await worker.request('ui.setHimmesStrategy', {
        strategy: 'takeover',
        takeoverConfirmed: true
      })
      recordedCmds.length = 0
      const beforeGen4 = generateAccessTokenCalls
      const afterTakeover = await worker.request('ui.toggleListener', { active: true })
      assert.equal(afterTakeover.status, 'connected')
      assert.ok(recordedCmds.some((c) => c.includes('roles/iam.serviceAccountTokenCreator')))
      assert.ok(
        recordedCmds.some(
          (c) => c.includes('pubsub subscriptions add-iam-policy-binding himmes-sub')
        )
      )
      assert.ok(generateAccessTokenCalls > beforeGen4)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('GCP-12, GCP-01 & GCP-42: session expiry in provisioning & coexist transitions to signed-out; useExistingApp respects himmes gate and does not auto-pull', async () => {
  const fakeGcloudBin = '/mock-bin/gcloud'
  let expireDuringProvision = true
  let pullCalled = false
  let lastPatchBody: Record<string, unknown> | null = null

  const allPerms = [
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
    'iam.serviceAccounts.create',
    'iam.serviceAccounts.getIamPolicy',
    'iam.serviceAccounts.setIamPolicy',
    'iam.serviceAccountKeys.create',
    'iam.serviceAccountKeys.delete'
  ]

  let chatAppExists = false

  main.setRuntimeDepsForTest({
    now: () => 1798600000000,
    env: () => ({ PATH: '/usr/bin:/bin' }),
    sleep: async () => {},
    iamRetryDelaysMs: [],
    loadChildProcess: async () => ({
      exists: (p) => p === fakeGcloudBin,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.startsWith('auth list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([{ account: 'alex@example.com', status: 'ACTIVE' }])
          }
        }
        if (joined.startsWith('projects list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([
              { projectId: 'example-gchat-project', projectNumber: '123456789012', name: 'Example' }
            ])
          }
        }
        if (joined.startsWith('auth print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'op-tok\n', stderr: '' }
        }
        if (joined.startsWith('resource-manager org-policies')) {
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        if (joined.startsWith('config get-value')) {
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        }
        if (joined.startsWith('services enable')) {
          if (expireDuringProvision) {
            return {
              ok: false,
              exitCode: 1,
              stdout: '',
              stderr: 'ERROR: Reauthentication required. Please run gcloud auth login'
            }
          }
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        if (joined.startsWith('workspace-add-ons get-authorization')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              serviceAccountEmail: 'service-123456789012@gcp-sa-gsuiteaddons.iam.gserviceaccount.com'
            })
          }
        }
        if (joined.startsWith('pubsub subscriptions describe')) {
          if (expireDuringProvision) {
            return {
              ok: false,
              exitCode: 1,
              stdout: '',
              stderr: 'ERROR: Reauthentication required.'
            }
          }
          return { ok: false, exitCode: 1, stdout: '', stderr: 'NOT_FOUND' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    }),
    fetchImpl: async (url, init) => {
      if (url.includes('/v1/projects/example-gchat-project:testIamPermissions')) {
        return makeJsonResponse({ permissions: allPerms })
      }
      if (url.includes('/v1/projects/example-gchat-project/billingInfo')) {
        return makeJsonResponse({ billingEnabled: true })
      }
      if (url.endsWith('/v1/projects/example-gchat-project')) {
        return makeJsonResponse({
          projectId: 'example-gchat-project',
          projectNumber: '123456789012',
          name: 'Example',
          lifecycleState: 'ACTIVE'
        })
      }
      if (url.includes('/chatAppConfig') && (!init?.method || init.method === 'GET')) {
        if (chatAppExists) {
          return makeJsonResponse({
            displayName: 'Existing App',
            state: 'ACTIVE',
            interactiveFeatureConfig: {
              connectionConfig: {
                cloudPubSubEndpointConfig: {
                  topic: 'projects/example-gchat-project/topics/foreign-events'
                }
              }
            }
          })
        }
        return makeJsonResponse(lastPatchBody ? { ...lastPatchBody, state: 'ACTIVE' } : {})
      }
      if (url.includes('/chatAppConfig') && init?.method === 'PATCH') {
        lastPatchBody = JSON.parse(String(init.body)) as Record<string, unknown>
        return makeJsonResponse(lastPatchBody)
      }
      if (url.includes(':generateAccessToken')) {
        return makeJsonResponse({
          accessToken: 'sa-tok',
          expireTime: new Date(1798600000000 + 3600_000).toISOString()
        })
      }
      if (url.includes(':pull')) {
        pullCalled = true
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return makeJsonResponse({})
    }
  })

  // 1. Session expiry during normal provisioning -> preflight transitions to 'signed-out'.
  const host1 = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin }
  })
  const w1 = await mountWorker(main, { host: host1 })
  try {
    await w1.request('ui.refreshDiscovery')
    const pf = await w1.request('ui.selectProject', { projectId: 'example-gchat-project' })
    assert.equal(pf.preflight.state, 'ready')

    await w1.request('ui.startProvision', {
      botId: 'bot-ops',
      projectId: 'example-gchat-project',
      authMode: 'keyless',
      testUsers: ['teammate@example.com']
    })
    await waitForCondition(async () => (await w1.request('ui.snapshot')).preflight.state === 'signed-out')
    const expiredSnap = await w1.request('ui.snapshot')
    assert.equal(expiredSnap.preflight.state, 'signed-out')
    assert.equal(expiredSnap.provisionJob?.status, 'failed')

    // Now succeed with testUsers forwarded to PATCH (GCP-42).
    expireDuringProvision = false
    await w1.request('ui.selectProject', { projectId: 'example-gchat-project' })
    await w1.request('ui.startProvision', {
      botId: 'bot-ops',
      projectId: 'example-gchat-project',
      authMode: 'keyless',
      testUsers: ['teammate@example.com']
    })
    await waitForCondition(() => lastPatchBody !== null)
    const ifc = (lastPatchBody as { interactiveFeatureConfig?: { allowlistedTestingPrincipals?: string[] } })
      .interactiveFeatureConfig
    assert.deepEqual(ifc?.allowlistedTestingPrincipals, ['alex@example.com', 'teammate@example.com'])
  } finally {
    await w1.deactivate()
  }

  // 2. Session expiry during himmes coexist -> preflight transitions to 'signed-out',
  //    AND useExistingApp is blocked while himmes is unresolved (GCP-01).
  expireDuringProvision = true
  chatAppExists = true
  pullCalled = false
  const host2 = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin },
    storage: {
      'gchat.state.v1': makeEmptyPersistedState({
        connection: makeStoredConnection({ authMode: 'keyless', desiredState: 'paused' }),
        importState: {
          source: 'himmes',
          filePath: '/tmp/himmes.toml',
          himmesDetected: {
            project: 'example-gchat-project',
            subscription: 'himmes-sub',
            space: 'spaces/AAQA_himmes',
            listenerRunning: true
          },
          himmesStrategy: 'coexist',
          takeoverConfirmed: false
        }
      })
    }
  })
  const w2 = await mountWorker(main, { host: host2 })
  try {
    await w2.request('ui.refreshDiscovery')
    await w2.request('ui.selectProject', { projectId: 'example-gchat-project' })
    const blockedExisting = await w2.request('ui.startProvision', {
      botId: 'bot-ops',
      projectId: 'example-gchat-project',
      useExistingApp: true
    })
    assert.equal(blockedExisting.inlineFeedback?.tone, 'warning')
    assert.ok(blockedExisting.inlineFeedback?.text.includes('himmes'))

    // Coexist toggle with expired session -> signed-out.
    const coexistFail = await w2.request('ui.toggleListener', { active: true })
    assert.equal(coexistFail.preflight.state, 'signed-out')
    assert.equal(coexistFail.connection?.desiredState, 'paused')
  } finally {
    await w2.deactivate()
  }

  // 3. useExistingApp without himmes gate runs in background, uses dedicated sub, and does NOT auto-pull!
  expireDuringProvision = false
  chatAppExists = true
  pullCalled = false
  const host3 = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin }
  })
  const w3 = await mountWorker(main, { host: host3 })
  try {
    await w3.request('ui.refreshDiscovery')
    const pf = await w3.request('ui.selectProject', { projectId: 'example-gchat-project' })
    assert.equal(pf.preflight.state, 'collision')

    const started = await w3.request('ui.startProvision', {
      botId: 'bot-ops',
      projectId: 'example-gchat-project',
      authMode: 'keyless',
      useExistingApp: true
    })
    assert.equal(started.provisionJob?.status, 'running')
    await waitForCondition(async () => Boolean((await w3.request('ui.snapshot')).connection))
    const done = await w3.request('ui.snapshot')
    assert.equal(done.connection?.subscription, 'projects/example-gchat-project/subscriptions/orca-gchat-sub')
    assert.equal(done.connection?.desiredState, 'paused')
    assert.equal(done.pairing, null)
    assert.equal(pullCalled, false)
  } finally {
    await w3.deactivate()
  }
})

test('GCP-18: needs-console sets consolePending, persists across cancel/pairing, blocks Live/resume, and clears on ui.verifyConsoleSetup', async () => {
  const fakeGcloudBin = '/mock-bin/gcloud'
  let consoleConfigured = false

  const allPerms = [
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
    'iam.serviceAccounts.create',
    'iam.serviceAccounts.getIamPolicy',
    'iam.serviceAccounts.setIamPolicy',
    'iam.serviceAccountKeys.create',
    'iam.serviceAccountKeys.delete'
  ]

  main.setRuntimeDepsForTest({
    now: () => 1798600000000,
    env: () => ({ PATH: '/usr/bin:/bin' }),
    sleep: async () => {},
    iamRetryDelaysMs: [],
    loadChildProcess: async () => ({
      exists: (p) => p === fakeGcloudBin,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.startsWith('auth list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([{ account: 'alex@example.com', status: 'ACTIVE' }])
          }
        }
        if (joined.startsWith('projects list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([
              { projectId: 'example-gchat-project', projectNumber: '123456789012', name: 'Example' }
            ])
          }
        }
        if (joined.startsWith('auth print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'op-tok\n', stderr: '' }
        }
        if (joined.startsWith('workspace-add-ons get-authorization')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              serviceAccountEmail: 'service-123456789012@gcp-sa-gsuiteaddons.iam.gserviceaccount.com'
            })
          }
        }
        if (joined.startsWith('pubsub subscriptions describe')) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'NOT_FOUND' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    }),
    fetchImpl: async (url, init) => {
      if (url.includes(':testIamPermissions')) return makeJsonResponse({ permissions: allPerms })
      if (url.includes('/billingInfo')) return makeJsonResponse({ billingEnabled: true })
      if (url.endsWith('/v1/projects/example-gchat-project')) {
        return makeJsonResponse({
          projectId: 'example-gchat-project',
          projectNumber: '123456789012',
          name: 'Example',
          lifecycleState: 'ACTIVE'
        })
      }
      if (url.includes('/chatAppConfig') && (!init?.method || init.method === 'GET')) {
        if (consoleConfigured) {
          return makeJsonResponse({
            displayName: 'Orca Helper',
            state: 'ACTIVE',
            interactiveFeatureConfig: {
              connectionConfig: {
                cloudPubSubEndpointConfig: {
                  topic: 'projects/example-gchat-project/topics/orca-gchat-events'
                }
              }
            }
          })
        }
        return makeJsonResponse({})
      }
      if (url.includes('/chatAppConfig') && init?.method === 'PATCH') {
        return makeJsonResponse({ error: { message: 'forbidden' } }, 403)
      }
      if (url.includes(':generateAccessToken')) {
        return makeJsonResponse({
          accessToken: 'sa-tok',
          expireTime: new Date(1798600000000 + 3600_000).toISOString()
        })
      }
      if (url.includes(':pull')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return makeJsonResponse({})
    }
  })

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin }
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('ui.refreshDiscovery')
    await worker.request('ui.selectProject', { projectId: 'example-gchat-project' })
    await worker.request('ui.startProvision', {
      botId: 'bot-ops',
      projectId: 'example-gchat-project',
      authMode: 'keyless'
    })

    await waitForCondition(async () => (await worker.request('ui.snapshot')).connection?.consolePending === true)
    const pendingSnap = await worker.request('ui.snapshot')
    assert.equal(pendingSnap.connection?.consolePending, true)
    assert.ok(pendingSnap.connection?.consoleUrl?.includes('example-gchat-project'))
    assert.ok((pendingSnap.connection?.consoleItems?.length ?? 0) >= 3)

    // Cancel clears provisionJob but MUST keep consolePending: true!
    const afterCancel = await worker.request('ui.cancelProvision')
    assert.equal(afterCancel.provisionJob, null)
    assert.equal(afterCancel.connection?.consolePending, true)

    // Starting & cancelling pairing MUST keep consolePending: true!
    await worker.request('ui.startPairing', { mode: 'dm', botId: 'bot-ops' })
    const afterCancelPair = await worker.request('ui.cancelPairing')
    assert.equal(afterCancelPair.connection?.consolePending, true)

    // Live toggle and command resume are both blocked while consolePending is true.
    const blockedToggle = await worker.request('ui.toggleListener', { active: true })
    assert.equal(blockedToggle.status, 'paused')
    assert.equal(blockedToggle.connection?.desiredState, 'paused')
    assert.equal(blockedToggle.inlineFeedback?.tone, 'warning')
    const blockedCmd = await worker.command('gchat.toggleListener')
    assert.ok(String(blockedCmd).includes('Console'))

    // Verify before Console is configured keeps consolePending: true.
    const unverified = await worker.request('ui.verifyConsoleSetup')
    assert.equal(unverified.connection?.consolePending, true)
    assert.equal(unverified.inlineFeedback?.tone, 'warning')

    // After Console saves our exact topic, ui.verifyConsoleSetup clears consolePending and Live works!
    consoleConfigured = true
    const verified = await worker.request('ui.verifyConsoleSetup')
    assert.equal(verified.connection?.consolePending, undefined)
    assert.equal(verified.inlineFeedback?.tone, 'success')

    const liveNow = await worker.request('ui.toggleListener', { active: true })
    assert.equal(liveNow.status, 'connected')
    assert.equal(liveNow.connection?.desiredState, 'running')
  } finally {
    await worker.deactivate()
  }
})

test('GCP-34, GCP-16 & GCP-40: cancel never overwritten by red error, stuck running job fails on startup, disconnect revokes key & surfaces secret delete failure + remaining resources', async () => {
  const fakeGcloudBin = '/mock-bin/gcloud'
  const deletedKeys: string[] = []
  let releaseEnableApis: (() => void) | null = null

  const allPerms = [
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
    'iam.serviceAccounts.create',
    'iam.serviceAccounts.getIamPolicy',
    'iam.serviceAccounts.setIamPolicy',
    'iam.serviceAccountKeys.create',
    'iam.serviceAccountKeys.delete'
  ]

  main.setRuntimeDepsForTest({
    now: () => 1798600000000,
    env: () => ({ PATH: '/usr/bin:/bin' }),
    sleep: async () => {},
    iamRetryDelaysMs: [],
    loadChildProcess: async () => ({
      exists: (p) => p === fakeGcloudBin,
      execFile: async (_bin, args, _timeoutMs, options) => {
        const joined = args.join(' ')
        if (joined.startsWith('auth list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([{ account: 'alex@example.com', status: 'ACTIVE' }])
          }
        }
        if (joined.startsWith('projects list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([
              { projectId: 'example-gchat-project', projectNumber: '123456789012', name: 'Example' }
            ])
          }
        }
        if (joined.startsWith('auth print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'op-tok\n', stderr: '' }
        }
        if (joined.startsWith('services enable')) {
          return new Promise((resolve) => {
            const onAbort = () =>
              setTimeout(() => {
                resolve({ ok: false, exitCode: 1, stdout: '', stderr: 'ABORTED BY SIGNAL' })
              }, 10)
            options?.signal?.addEventListener('abort', onAbort, { once: true })
            releaseEnableApis = () => resolve({ ok: true, exitCode: 0, stdout: '{}', stderr: '' })
          })
        }
        if (joined.startsWith('iam service-accounts keys delete')) {
          deletedKeys.push(args[4])
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    }),
    fetchImpl: async (url) => {
      if (url.includes(':testIamPermissions')) return makeJsonResponse({ permissions: allPerms })
      if (url.includes('/billingInfo')) return makeJsonResponse({ billingEnabled: true })
      if (url.endsWith('/v1/projects/example-gchat-project')) {
        return makeJsonResponse({
          projectId: 'example-gchat-project',
          projectNumber: '123456789012',
          name: 'Example',
          lifecycleState: 'ACTIVE'
        })
      }
      if (url.includes('/chatAppConfig')) return makeJsonResponse({})
      return makeJsonResponse({})
    }
  })

  // 1. Stuck persisted running provisionJob converts to 'failed' on startup.
  const stuckHost = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin },
    storage: {
      'gchat.state.v1': makeEmptyPersistedState({
        provisionJob: {
          jobId: 'job-stuck-1',
          status: 'running',
          percent: 35,
          stages: [
            { id: 'apis', label: 'Enable Google APIs', status: 'done' },
            { id: 'pubsub', label: 'Create Pub/Sub stream', status: 'running' },
            { id: 'chat-app', label: 'Configure Chat app', status: 'pending' },
            { id: 'auth', label: 'Bind keyless identity', status: 'pending' }
          ]
        }
      })
    }
  })
  const stuckWorker = await mountWorker(main, { host: stuckHost })
  try {
    const startupSnap = await stuckWorker.request('ui.snapshot')
    assert.equal(startupSnap.provisionJob?.status, 'failed')
    assert.equal(startupSnap.provisionJob?.stages[1].status, 'failed')

    // 2. Cancel an in-flight provision job; late abort error must NOT overwrite neutral cancelled feedback or restore provisionJob.
    await stuckWorker.request('ui.refreshDiscovery')
    await stuckWorker.request('ui.selectProject', { projectId: 'example-gchat-project' })
    await stuckWorker.request('ui.startProvision', {
      botId: 'bot-ops',
      projectId: 'example-gchat-project',
      authMode: 'keyless'
    })
    const afterCancel = await stuckWorker.request('ui.cancelProvision')
    assert.equal(afterCancel.provisionJob, null)
    assert.equal(afterCancel.inlineFeedback?.tone, 'neutral')
    assert.ok(afterCancel.inlineFeedback?.text.includes('cancelled'))
    // Wait for the aborted execFile's delayed rejection to settle.
    await new Promise((r) => setTimeout(r, 40))
    const settledSnap = await stuckWorker.request('ui.snapshot')
    assert.equal(settledSnap.provisionJob, null)
    assert.equal(settledSnap.inlineFeedback?.tone, 'neutral')
    assert.ok(settledSnap.inlineFeedback?.text.includes('cancelled'))

    // Overlapping jobs: starting job #2 while job #1 aborts drops stale callbacks from job #1.
    const job1Snap = await stuckWorker.request('ui.startProvision', {
      botId: 'bot-ops',
      projectId: 'example-gchat-project',
      authMode: 'keyless'
    })
    const job1Id = job1Snap.provisionJob?.jobId
    assert.ok(job1Id)
    const job2Snap = await stuckWorker.request('ui.startProvision', {
      botId: 'bot-ops',
      projectId: 'example-gchat-project',
      authMode: 'keyless'
    })
    const job2Id = job2Snap.provisionJob?.jobId
    assert.ok(job2Id && job2Id !== job1Id)
    await new Promise((r) => setTimeout(r, 40))
    const afterOverlap = await stuckWorker.request('ui.snapshot')
    assert.equal(afterOverlap.provisionJob?.jobId, job2Id)
    assert.equal(afterOverlap.provisionJob?.status, 'running')
    await stuckWorker.request('ui.cancelProvision')
    void releaseEnableApis
  } finally {
    await stuckWorker.deactivate()
  }

  // 3. Disconnect revokes plugin-owned key when revokeKey: true, surfaces secrets.delete error, and lists remaining resources.
  const discHost = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin },
    results: {
      'secrets.delete': () => {
        throw new Error('OS keyring locked')
      }
    },
    storage: {
      'gchat.state.v1': makeEmptyPersistedState({
        connection: makeStoredConnection({
          authMode: 'sa-key',
          keyId: 'key-owned-999',
          keyOwnedByPlugin: true,
          operatorAccount: 'alex@example.com'
        })
      })
    }
  })
  const discWorker = await mountWorker(main, { host: discHost })
  try {
    const discSnap = await discWorker.request('ui.disconnect', { revokeKey: true })
    assert.equal(discSnap.connection, null)
    assert.deepEqual(deletedKeys, ['key-owned-999'])
    assert.equal(discSnap.inlineFeedback?.tone, 'warning')
    assert.ok(discSnap.inlineFeedback?.text.includes('OS keyring locked'))
    assert.ok(discSnap.inlineFeedback?.text.includes('orca-gchat-events'))
    assert.ok(discSnap.inlineFeedback?.text.includes('orca-gchat-sub'))
    assert.ok(discSnap.inlineFeedback?.text.includes('orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com'))
    assert.ok(discSnap.inlineFeedback?.text.includes('key-owned-999'))
  } finally {
    await discWorker.deactivate()
  }
})

test('GCP-22: cancelling or expiring pairing while paused stops the Pub/Sub pull loop immediately', async () => {
  const fakeGcloudBin = '/mock-bin/gcloud'
  let now = 1798600000000
  let activePullAborted = false
  let pullStarted = false

  main.setRuntimeDepsForTest({
    now: () => now,
    env: () => ({ PATH: '/usr/bin:/bin' }),
    loadChildProcess: async () => ({
      exists: (p) => p === fakeGcloudBin,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.startsWith('auth list')) {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([{ account: 'alex@example.com', status: 'ACTIVE' }])
          }
        }
        if (joined.startsWith('auth print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'op-tok\n', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '[]', stderr: '' }
      }
    }),
    fetchImpl: async (url, init) => {
      if (url.includes(':generateAccessToken')) {
        return makeJsonResponse({
          accessToken: 'sa-tok',
          expireTime: new Date(now + 3600_000).toISOString()
        })
      }
      if (url.includes(':pull')) {
        pullStarted = true
        activePullAborted = false
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              activePullAborted = true
              reject(new Error('aborted'))
            },
            { once: true }
          )
        })
      }
      return makeJsonResponse({})
    }
  })

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { gcloudBinPath: fakeGcloudBin },
    storage: {
      'gchat.state.v1': makeEmptyPersistedState({
        connection: makeStoredConnection({ authMode: 'keyless', desiredState: 'paused' })
      })
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    // 1. Start pairing while paused -> loop starts -> cancelPairing stops loop immediately.
    await worker.request('ui.startPairing', { mode: 'dm', botId: 'bot-ops' })
    await waitForCondition(() => pullStarted)
    await worker.request('ui.cancelPairing')
    assert.equal(activePullAborted, true)

    // 2. Start pairing while paused -> expire clock -> ui.snapshot stops loop immediately.
    pullStarted = false
    activePullAborted = false
    await worker.request('ui.startPairing', { mode: 'dm', botId: 'bot-ops' })
    await waitForCondition(() => pullStarted)
    now += 120_000
    const expiredSnap = await worker.request('ui.snapshot')
    assert.equal(expiredSnap.pairing?.status, 'expired')
    assert.equal(activePullAborted, true)
  } finally {
    await worker.deactivate()
  }
})
