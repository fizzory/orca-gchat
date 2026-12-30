// Offline unit tests for Phase 2 OrcaBridge.
import { assert, test } from 'orca/testing'
import {
  BridgeError,
  buildBridgedPrompt,
  OrcaBridge,
  resolveGcloudBinary,
  resolveOrcaBinary,
  type ExecFileOutcome
} from './bridge'

test('binary resolution prioritizes settings override, env, well-known paths, and PATH', () => {
  const exists = (p: string) =>
    p === '/custom/orca' ||
    p === '/Applications/Orca.app/Contents/Resources/bin/orca' ||
    p === '/opt/homebrew/bin/gcloud'

  assert.equal(resolveOrcaBinary('/custom/orca', {}, 'darwin', exists).source, 'settings.orcaBinPath')
  assert.equal(
    resolveOrcaBinary('', {}, 'darwin', exists).resolved,
    '/Applications/Orca.app/Contents/Resources/bin/orca'
  )
  assert.equal(resolveGcloudBinary('', { PATH: '/usr/bin' }, 'darwin', exists).resolved, '/opt/homebrew/bin/gcloud')
})

test('GCP-32: resolveGcloudBinary supports Linux snap/usr-lib, Windows gcloud.cmd paths, and missing override reason', () => {
  // Missing settings.gcloudBinPath preserves structured error reason.
  const missingOverride = resolveGcloudBinary('/no/such/gcloud', {}, 'linux', () => false)
  assert.deepEqual(missingOverride, {
    resolved: null,
    source: 'settings.gcloudBinPath missing: /no/such/gcloud'
  })

  // Linux snap fallback.
  const snapRes = resolveGcloudBinary('', { PATH: '/usr/bin' }, 'linux', (p) => p === '/snap/bin/gcloud')
  assert.deepEqual(snapRes, { resolved: '/snap/bin/gcloud', source: 'well-known' })

  // Linux Debian/Ubuntu apt fallback.
  const aptRes = resolveGcloudBinary(
    '',
    { PATH: '/usr/bin' },
    'linux',
    (p) => p === '/usr/lib/google-cloud-sdk/bin/gcloud'
  )
  assert.deepEqual(aptRes, { resolved: '/usr/lib/google-cloud-sdk/bin/gcloud', source: 'well-known' })

  // Windows gcloud.cmd via Path (mixed-case Windows env) with ';' delimiter.
  const winPathRes = resolveGcloudBinary(
    '',
    { Path: 'C:\\Windows\\System32;C:\\Tools\\gcloud\\bin\\' },
    'win32',
    (p) => p === 'C:\\Tools\\gcloud\\bin\\gcloud.cmd'
  )
  assert.deepEqual(winPathRes, { resolved: 'C:\\Tools\\gcloud\\bin\\gcloud.cmd', source: 'PATH' })

  // Windows LOCALAPPDATA fallback.
  const winLocalAppDataRes = resolveGcloudBinary(
    '',
    { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
    'win32',
    (p) => p === 'C:\\Users\\dev\\AppData\\Local\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd'
  )
  assert.deepEqual(winLocalAppDataRes, {
    resolved: 'C:\\Users\\dev\\AppData\\Local\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd',
    source: 'well-known'
  })

  // Windows Program Files fallback.
  const winProgramFilesRes = resolveGcloudBinary(
    '',
    { ProgramFiles: 'C:\\Program Files' },
    'win32',
    (p) => p === 'C:\\Program Files\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd'
  )
  assert.deepEqual(winProgramFilesRes, {
    resolved: 'C:\\Program Files\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd',
    source: 'well-known'
  })
})

test('buildBridgedPrompt keeps owner solo chats verbatim and adds compact trailing attribution otherwise', () => {
  assert.equal(
    buildBridgedPrompt({
      userText: '  introduce your self.  ',
      senderName: 'Alex Rivera',
      senderIsOwner: true,
      spaceLabel: 'Ops Room',
      isDm: true,
      isSharedSpace: false
    }),
    'introduce your self.'
  )
  assert.equal(
    buildBridgedPrompt({
      userText: 'check status',
      senderName: 'Alex Rivera',
      senderIsOwner: true,
      spaceLabel: 'Ops Room',
      isDm: false,
      isSharedSpace: false
    }),
    'check status'
  )
  assert.equal(
    buildBridgedPrompt({
      userText: 'deploy plan?',
      senderName: 'Alex Rivera',
      senderIsOwner: true,
      spaceLabel: 'Ops Room',
      isDm: false,
      isSharedSpace: true
    }),
    'deploy plan?\n\n— Alex Rivera (owner · Google Chat: Ops Room)'
  )
  assert.equal(
    buildBridgedPrompt({
      userText: 'run health check',
      senderName: 'Alice\nAdmin\tUser',
      senderIsOwner: false,
      spaceLabel: 'Ops\nRoom',
      isDm: false,
      isSharedSpace: true
    }),
    'run health check\n\n— Alice Admin User (teammate, not owner · Google Chat: Ops Room)'
  )
  assert.equal(
    buildBridgedPrompt({
      userText: 'hi',
      senderName: 'Bob',
      senderIsOwner: false,
      spaceLabel: 'DM',
      isDm: true,
      isSharedSpace: false
    }),
    'hi\n\n— Bob (teammate, not owner · Google Chat DM)'
  )
})

test('OrcaBridge discovers local/remote bots, resolves folder ID, refuses terminal fallback, and isolates replies', async () => {
  const calls: Array<readonly string[]> = []
  let launchKind = 'structured'
  let entriesLimited = false
  let entriesPayload: Array<Record<string, unknown>> = [
    { kind: 'message', role: 'user', text: 'Owner unrelated message' },
    { kind: 'message', role: 'assistant', text: 'Owner private answer' }
  ]

  const bridge = new OrcaBridge({
    getOrcaBin: async () => '/orca',
    exec: {
      exists: () => true,
      execFile: async (_bin, args): Promise<ExecFileOutcome> => {
        calls.push(args)
        const cmd = args.slice(0, 2).join(' ')
        if (cmd === 'bot list') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                bots: [
                  { id: 'b1', name: 'HelperBot', agent: 'codex', paused: false },
                  {
                    id: 'b2',
                    name: 'OpsBot',
                    agent: 'hermes',
                    paused: false,
                    server: { name: 'infra-box', on: 'infra-box' }
                  }
                ],
                unreachable: [{ name: 'infra-box' }]
              }
            })
          }
        }
        if (cmd === 'bot chats') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: { chats: [{ id: 'home-uuid', home: true, closed: false }] }
            })
          }
        }
        if (cmd === 'agent list') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                agents: [
                  {
                    orcaSessionId: 'home-uuid',
                    worktreeId: 'folder:f-123',
                    workspace: 'HelperBot'
                  }
                ]
              }
            })
          }
        }
        if (cmd === 'agent launch') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                outcome: {
                  kind: launchKind,
                  sessionId: 'sess-new',
                  handle: 'orca_session_id:sess-new'
                },
                worktreeId: 'folder:f-123'
              }
            })
          }
        }
        if (cmd === 'agent send') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                status: 'accepted',
                receipt: { requestId: 'req-send-1', orcaSessionId: 'sess-new' }
              }
            })
          }
        }
        if (cmd === 'agent read') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: { entries: entriesPayload, limited: entriesLimited }
            })
          }
        }
        if (cmd === 'agent wait') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({ ok: true, result: { status: 'done', turn: 'own', outcome: 'success' } })
          }
        }
        return { ok: true, exitCode: 0, stderr: '', stdout: '{}' }
      }
    }
  })

  const { bots } = await bridge.listBots()
  assert.equal(bots.length, 2)
  assert.equal(bots[0].online, true)
  assert.equal(bots[1].online, false)
  assert.equal(bots[1].environment, 'infra-box')

  const folder = await bridge.resolveBotFolderId('b1', 'HelperBot', null)
  assert.equal(folder, 'folder:f-123')

  const launched = await bridge.launchBotChat({
    botId: 'b1',
    botName: 'HelperBot',
    agent: 'codex',
    environment: null
  })
  assert.equal(launched.sessionId, 'sess-new')
  assert.equal(launched.requestId, null)
  const launchCall = calls.find((a) => a[0] === 'agent' && a[1] === 'launch')
  assert.ok(launchCall && !launchCall.includes('--prompt'))
  assert.ok(launchCall.includes('--environment') && launchCall.includes('local'))

  const sent = await bridge.sendToBotChat({
    sessionId: 'sess-new',
    environment: null,
    prompt: '--leading-dash message'
  })
  assert.equal(sent.requestId, 'req-send-1')
  assert.equal(sent.preSendBoundary.count, 2)
  assert.equal(sent.preSendBoundary.tailFingerprints?.length, 2)
  const sendCall = calls.find((a) => a[0] === 'agent' && a[1] === 'send')
  assert.ok(sendCall && sendCall.includes('--id') && sendCall.includes('--text'))
  assert.ok(sendCall.includes('--leading-dash message'))

  // Exact-text + preSendBoundary isolation skips earlier turns and stops before later user turns.
  entriesPayload = [
    { kind: 'message', role: 'user', text: 'Owner unrelated message' },
    { kind: 'message', role: 'assistant', text: 'Owner private answer' },
    { kind: 'message', role: 'user', text: '--leading-dash message' },
    { kind: 'tool', text: 'running shell tool' },
    { kind: 'message', role: 'assistant', text: 'Isolated reply for Google Chat' },
    { kind: 'message', role: 'user', text: 'Later unrelated message' },
    { kind: 'message', role: 'assistant', text: 'Later answer must not leak' }
  ]
  const isolated = await bridge.readBotReply({
    sessionId: 'sess-new',
    environment: null,
    sentPrompt: '--leading-dash message',
    preSendBoundary: sent.preSendBoundary
  })
  assert.deepEqual(isolated, {
    status: 'ok',
    text: 'Isolated reply for Google Chat',
    noReply: false
  })

  // Repeated identical prompt across turns ("status" then "status") isolated via boundary count + tailFingerprints.
  entriesPayload = [
    { kind: 'message', role: 'user', text: 'status' },
    { kind: 'message', role: 'assistant', text: 'first status reply' }
  ]
  const secondSend = await bridge.sendToBotChat({
    sessionId: 'sess-new',
    environment: null,
    prompt: 'status'
  })
  entriesPayload = [
    { kind: 'message', role: 'user', text: 'status' },
    { kind: 'message', role: 'assistant', text: 'first status reply' },
    { kind: 'message', role: 'user', text: 'status' },
    { kind: 'message', role: 'assistant', text: 'second status reply' }
  ]
  const repeatedReply = await bridge.readBotReply({
    sessionId: 'sess-new',
    environment: null,
    sentPrompt: 'status',
    preSendBoundary: secondSend.preSendBoundary
  })
  assert.deepEqual(repeatedReply, {
    status: 'ok',
    text: 'second status reply',
    noReply: false
  })

  // Concurrent duplicate identical prompt after preSendBoundary must fail closed as ambiguous.
  entriesPayload = [
    { kind: 'message', role: 'user', text: 'status' },
    { kind: 'message', role: 'assistant', text: 'first status reply' },
    { kind: 'message', role: 'user', text: 'status' },
    { kind: 'message', role: 'assistant', text: 'reply A' },
    { kind: 'message', role: 'user', text: 'status' },
    { kind: 'message', role: 'assistant', text: 'reply B' }
  ]
  const concurrentDup = await bridge.readBotReply({
    sessionId: 'sess-new',
    environment: null,
    sentPrompt: 'status',
    preSendBoundary: secondSend.preSendBoundary
  })
  assert.equal(concurrentDup.status, 'ambiguous')

  // Long chat sliding window (limited: true) matches via tailFingerprints, and fails closed when boundary fell off.
  entriesLimited = true
  entriesPayload = [
    { kind: 'message', role: 'assistant', text: 'earlier tail' },
    { kind: 'message', role: 'user', text: 'status' },
    { kind: 'message', role: 'assistant', text: 'first status reply' },
    { kind: 'message', role: 'user', text: 'status' },
    { kind: 'message', role: 'assistant', text: 'windowed reply' }
  ]
  const windowedOk = await bridge.readBotReply({
    sessionId: 'sess-new',
    environment: null,
    sentPrompt: 'status',
    preSendBoundary: secondSend.preSendBoundary
  })
  assert.deepEqual(windowedOk, {
    status: 'ok',
    text: 'windowed reply',
    noReply: false
  })
  entriesPayload = [
    { kind: 'message', role: 'user', text: 'status' },
    { kind: 'message', role: 'assistant', text: 'boundary already scrolled off' }
  ]
  const windowedMiss = await bridge.readBotReply({
    sessionId: 'sess-new',
    environment: null,
    sentPrompt: 'status',
    preSendBoundary: secondSend.preSendBoundary
  })
  assert.equal(windowedMiss.status, 'ambiguous')
  entriesLimited = false

  // Shortened reply must fail closed as ambiguous.
  entriesPayload = [
    { kind: 'message', role: 'user', text: 'Hello' },
    { kind: 'message', role: 'assistant', text: 'partial...', shortened: true }
  ]
  const shortened = await bridge.readBotReply({
    sessionId: 'sess-new',
    environment: null,
    sentPrompt: 'Hello'
  })
  assert.equal(shortened.status, 'ambiguous')

  // NO_REPLY suppressed cleanly.
  entriesPayload = [
    { kind: 'message', role: 'user', text: 'Hello' },
    { kind: 'message', role: 'assistant', text: 'NO_REPLY' }
  ]
  const noReply = await bridge.readBotReply({
    sessionId: 'sess-new',
    environment: null,
    sentPrompt: 'Hello'
  })
  assert.deepEqual(noReply, { status: 'ok', text: '', noReply: true })

  // Legacy turnToken fallback works only when sentPrompt is absent.
  entriesPayload = [
    { kind: 'message', role: 'user', text: '[gchat-turn:tok1]\nHello' },
    { kind: 'message', role: 'assistant', text: 'Legacy reply' }
  ]
  const legacyReply = await bridge.readBotReply({
    sessionId: 'sess-new',
    environment: null,
    turnToken: 'tok1'
  })
  assert.deepEqual(legacyReply, { status: 'ok', text: 'Legacy reply', noReply: false })

  // Terminal fallback refused.
  launchKind = 'terminal'
  let refused: BridgeError | null = null
  try {
    await bridge.launchBotChat({
      botId: 'b1',
      botName: 'HelperBot',
      agent: 'codex',
      environment: null,
      prompt: 'hi'
    })
  } catch (err) {
    refused = err as BridgeError
  }
  assert.equal(refused?.code, 'terminal_fallback_refused')
})

test('OrcaBridge P0 #3: marks failed pre-send read unverified, allows Turn-1 limited tool entries, and hardens shortened user fallback', async () => {
  let failRead = false
  let entriesLimited = false
  let entriesPayload: Array<Record<string, unknown>> = []

  const bridge = new OrcaBridge({
    getOrcaBin: async () => '/orca',
    exec: {
      exists: () => true,
      execFile: async (_bin, args): Promise<ExecFileOutcome> => {
        const cmd = args.slice(0, 2).join(' ')
        if (cmd === 'agent read') {
          if (failRead) {
            return { ok: false, exitCode: 1, stdout: '', stderr: 'transient read failure' }
          }
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: { entries: entriesPayload, limited: entriesLimited }
            })
          }
        }
        if (cmd === 'agent send') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: { receipt: { requestId: 'req-p03' } }
            })
          }
        }
        return { ok: true, exitCode: 0, stderr: '', stdout: '{}' }
      }
    }
  })

  // 1. Pre-send read failure produces unverified boundary, and readBotReply fails closed instead of leaking stale history.
  failRead = true
  const unverifiedSend = await bridge.sendToBotChat({
    sessionId: 'sess-1',
    environment: null,
    prompt: 'status'
  })
  assert.equal(unverifiedSend.preSendBoundary.unverified, true)

  failRead = false
  entriesLimited = false
  entriesPayload = [
    { kind: 'message', role: 'user', text: 'status' },
    { kind: 'message', role: 'assistant', text: 'OLD STALE REPLY' }
  ]
  const leakedCheck = await bridge.readBotReply({
    sessionId: 'sess-1',
    environment: null,
    sentPrompt: 'status',
    preSendBoundary: unverifiedSend.preSendBoundary
  })
  assert.equal(leakedCheck.status, 'ambiguous')

  // 2. Verified fresh chat (count=0, !limited, !unverified) succeeds on Turn 1 even when limited=true due to a shortened tool entry.
  entriesPayload = []
  entriesLimited = false
  const turn1Send = await bridge.sendToBotChat({
    sessionId: 'sess-fresh',
    environment: null,
    prompt: 'check server health'
  })
  assert.equal(turn1Send.preSendBoundary.count, 0)
  assert.equal(turn1Send.preSendBoundary.unverified, undefined)

  entriesLimited = true
  entriesPayload = [
    { kind: 'message', role: 'user', text: 'check server health' },
    { kind: 'tool', text: 'long tool output...', shortened: true },
    { kind: 'message', role: 'assistant', text: 'All systems nominal.' }
  ]
  const turn1Reply = await bridge.readBotReply({
    sessionId: 'sess-fresh',
    environment: null,
    sentPrompt: 'check server health',
    preSendBoundary: turn1Send.preSendBoundary
  })
  assert.deepEqual(turn1Reply, { status: 'ok', text: 'All systems nominal.', noReply: false })

  // 3. Shortened user-entry fallback requires expected.length > 1000, userIndices.length === 1, and >= 64-char matching prefix.
  entriesLimited = false
  const shortPrompt = 'A'.repeat(120)
  entriesPayload = [
    { kind: 'message', role: 'user', text: `${'A'.repeat(80)}...`, shortened: true },
    { kind: 'message', role: 'assistant', text: 'should reject short prompt fallback' }
  ]
  const rejectShort = await bridge.readBotReply({
    sessionId: 'sess-fresh',
    environment: null,
    sentPrompt: shortPrompt,
    preSendBoundary: turn1Send.preSendBoundary
  })
  assert.equal(rejectShort.status, 'ambiguous')

  const longPrompt = `${'B'.repeat(70)}-${'C'.repeat(1000)}`
  // Too-short prefix (<64 chars) rejected.
  entriesPayload = [
    { kind: 'message', role: 'user', text: `${'B'.repeat(50)}...`, shortened: true },
    { kind: 'message', role: 'assistant', text: 'too short prefix' }
  ]
  assert.equal(
    (
      await bridge.readBotReply({
        sessionId: 'sess-fresh',
        environment: null,
        sentPrompt: longPrompt,
        preSendBoundary: turn1Send.preSendBoundary
      })
    ).status,
    'ambiguous'
  )

  // Mismatching suffix before ellipsis rejected (prevents 64-char prefix spoof).
  entriesPayload = [
    { kind: 'message', role: 'user', text: `${'B'.repeat(64)}DIFFERENT_BODY...`, shortened: true },
    { kind: 'message', role: 'assistant', text: 'mismatched body' }
  ]
  assert.equal(
    (
      await bridge.readBotReply({
        sessionId: 'sess-fresh',
        environment: null,
        sentPrompt: longPrompt,
        preSendBoundary: turn1Send.preSendBoundary
      })
    ).status,
    'ambiguous'
  )

  // Valid >1000-char prompt with >=64-char matching prefix succeeds.
  entriesPayload = [
    { kind: 'message', role: 'user', text: `${longPrompt.slice(0, 80)}...`, shortened: true },
    { kind: 'message', role: 'assistant', text: 'Long prompt reply' }
  ]
  const longOk = await bridge.readBotReply({
    sessionId: 'sess-fresh',
    environment: null,
    sentPrompt: longPrompt,
    preSendBoundary: turn1Send.preSendBoundary
  })
  assert.deepEqual(longOk, { status: 'ok', text: 'Long prompt reply', noReply: false })
})

test('OrcaBridge P1 #5 & #6: returns showBotItem nextCursor and shares plain-text question parsing', async () => {
  const bridge = new OrcaBridge({
    getOrcaBin: async () => '/orca',
    exec: {
      exists: () => true,
      execFile: async (_bin, args): Promise<ExecFileOutcome> => {
        if (args[2] === 'list') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                items: [
                  {
                    number: 10,
                    uid: 'u-plain',
                    status: 'needs_you',
                    title: 'Plain question',
                    version: 2,
                    lastEventId: 'e10',
                    chat: { id: 'c-1' },
                    question: { eventId: 'q-plain', text: 'Should I run the migration?' }
                  }
                ],
                nextCursor: null
              }
            })
          }
        }
        if (args[2] === 'show') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                item: {
                  id: 10,
                  uid: 'u-plain',
                  status: 'needs_you',
                  title: 'Plain question',
                  version: 2,
                  lastEventId: 'e51',
                  chat: { id: 'c-1' },
                  question: {
                    eventId: 'q-plain',
                    text: 'Should I run the migration?',
                    decisions: [{ prompt: 'Fallback prompt field', options: [{ label: 'Yes' }] }]
                  }
                },
                events: [{ id: 'e50', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'note' } }],
                nextCursor: 'cursor-page-2'
              }
            })
          }
        }
        return { ok: true, exitCode: 0, stderr: '', stdout: '{}' }
      }
    }
  })

  const listed = await bridge.listBotItems({ botId: 'b1', environment: null, all: true })
  assert.equal(listed.items[0].question?.text, 'Should I run the migration?')
  assert.deepEqual(listed.items[0].question?.decisions, [])

  const shown = await bridge.showBotItem({ itemId: 10, environment: null })
  assert.equal(shown.nextCursor, 'cursor-page-2')
  assert.equal(shown.item?.question?.text, 'Should I run the migration?')
  assert.equal(shown.item?.question?.decisions[0].question, 'Fallback prompt field')
})
