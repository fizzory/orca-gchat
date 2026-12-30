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
