// Offline unit tests for Phase 2 store, turn engine, card clicks, crash recovery, and passive doctor.
import { assert, test } from 'orca/testing'
import { AuthError, KeylessImpersonationTokenProvider } from '../gchat/auth'
import type { PubSubClient, PubSubReceivedMessage } from '../gchat/pubsub'
import { ChatApiError, type ChatMessagePayload, type TransportAdapter } from '../gchat/transport'
import type { OrcaBridge } from '../orca/bridge'
import { GcloudClient } from '../setup/gcloud'
import { runPassiveDoctor } from './doctor'
import { ConnectorEngine } from './engine'
import { ConnectorStore, THREAD_TTL_MS, type StorageLike } from './store'

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, unknown>()
  return {
    get: async (k) => (map.has(k) ? JSON.parse(JSON.stringify(map.get(k))) : null),
    set: async (k, v) => {
      map.set(k, JSON.parse(JSON.stringify(v)))
    },
    delete: async (k) => {
      map.delete(k)
    }
  }
}

function makeFakeTransport(eventsLog: string[]) {
  const created: Array<{
    spaceName: string
    body: ChatMessagePayload
    threadName?: string
    replyOption?: string
  }> = []
  const patched: Array<{ messageName: string; body: ChatMessagePayload; updateMask: string }> = []
  const postChunkedCalls: Array<{
    spaceName: string
    threadName?: string
    replyOption?: string
    flat?: boolean
  }> = []
  const transport: TransportAdapter = {
    createMessage: async (spaceName, body, opts) => {
      eventsLog.push('transport.create')
      created.push({
        spaceName,
        body,
        threadName: opts?.threadName,
        replyOption: opts?.replyOption
      })
      return {
        name: `${spaceName}/messages/M${created.length}`,
        threadName: opts?.threadName ?? `${spaceName}/threads/T1`,
        text: body.text ?? ''
      }
    },
    patchMessage: async (messageName, body, updateMask) => {
      eventsLog.push(`transport.patch:${updateMask}`)
      patched.push({ messageName, body, updateMask })
      return { name: messageName, threadName: 'spaces/S1/threads/T1', text: body.text ?? '' }
    },
    getSpace: async (spaceName) => ({
      name: spaceName,
      displayName: 'Test Space',
      spaceType: spaceName.includes('DM') ? 'DIRECT_MESSAGE' : 'SPACE',
      singleUserBotDm: spaceName.includes('DM')
    }),
    findDirectMessage: async () => null,
    postChunked: async (params) => {
      eventsLog.push('transport.postChunked')
      postChunkedCalls.push({
        spaceName: params.spaceName,
        threadName: params.threadName,
        replyOption: params.replyOption,
        flat: params.flat
      })
      if (params.placeholderMessageName && params.chunks.length === 1) {
        patched.push({
          messageName: params.placeholderMessageName,
          body: { text: params.chunks[0] },
          updateMask: 'text'
        })
        await params.onChunkDone?.(0, params.placeholderMessageName)
        return { threadName: params.flat ? null : (params.threadName ?? null), messageNames: [params.placeholderMessageName] }
      }
      return { threadName: params.flat ? null : (params.threadName ?? null), messageNames: [] }
    }
  }
  return { transport, created, patched, postChunkedCalls }
}

function msgPayload(obj: unknown, messageId = 'pm-1', ackId = 'ack-1'): PubSubReceivedMessage {
  return {
    ackId,
    messageId,
    publishTime: new Date().toISOString(),
    dataText: JSON.stringify(obj),
    attributes: {}
  }
}

test('store: serializes concurrent updates, prunes 30-day threads, and enforces single-winner card claim', async () => {
  let now = 1_000_000_000
  const store = new ConnectorStore(makeMemoryStorage(), () => now)

  await store.update((s) => {
    s.threads.old = {
      key: 'old',
      connectionId: 'c1',
      routeId: 'r1',
      spaceName: 'spaces/S1',
      threadName: 'spaces/S1/threads/old',
      chatId: 'chat-old',
      title: 'Old',
      botName: 'HelperBot',
      routeLabel: '#ops',
      updatedAt: now - THREAD_TTL_MS - 1
    }
    s.pendingCards.card1 = {
      cardId: 'card1',
      kind: 'connector_question',
      revision: 1,
      connectionId: 'c1',
      routeId: 'r1',
      spaceName: 'spaces/S1',
      threadName: 'spaces/S1/threads/T1',
      messageName: 'spaces/S1/messages/M1',
      chatId: 'chat-1',
      environment: null,
      botId: 'b1',
      botName: 'HelperBot',
      title: 'Proceed?',
      decisions: [{ question: 'Go?', options: [{ label: 'Yes' }] }],
      status: 'open',
      createdAt: now,
      updatedAt: now
    }
  })

  const loaded = await store.load()
  assert.equal('old' in loaded.threads, false)

  const [c1, c2] = await Promise.all([
    store.claimPendingCard('card1', 1, 'users/1', now),
    store.claimPendingCard('card1', 1, 'users/2', now)
  ])
  const winners = [c1, c2].filter((r) => r.ok)
  assert.equal(winners.length, 1)
})

test('engine: pairing intercepts before bot, dedup handles A-B-A, DM /new increments generation, card delivers BEFORE lock patch', async () => {
  const eventsLog: string[] = []
  const store = new ConnectorStore(makeMemoryStorage())
  await store.update((s) => {
    s.connection = {
      id: 'c1',
      appDisplayName: '@Orca Test',
      projectId: 'example-gchat-project',
      projectNumber: '123456789012',
      topic: 'projects/example-gchat-project/topics/t',
      subscription: 'projects/example-gchat-project/subscriptions/sub',
      authMode: 'keyless',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@test',
      operatorAccount: 'owner@test',
      hostMachineLabel: 'this Mac',
      desiredState: 'running',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    }
    s.routes = [
      {
        id: 'r-dm',
        connectionId: 'c1',
        mode: 'dm',
        spaceName: 'spaces/DM1',
        spaceLabel: 'DM',
        botId: 'b1',
        botName: 'HelperBot',
        botAgent: 'codex',
        environment: null,
        hostLabel: 'Local',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'o@t', isOwner: true }]
      }
    ]
    s.pendingCards.q1 = {
      cardId: 'q1',
      kind: 'connector_question',
      revision: 1,
      connectionId: 'c1',
      routeId: 'r-dm',
      spaceName: 'spaces/DM1',
      threadName: 'spaces/DM1/threads/T1',
      messageName: 'spaces/DM1/messages/CARD1',
      chatId: 'chat-1',
      environment: null,
      botId: 'b1',
      botName: 'HelperBot',
      title: 'Deploy?',
      decisions: [{ question: 'Go?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      status: 'open',
      createdAt: Date.now(),
      updatedAt: Date.now()
    }
  })

  let launchCount = 0
  let botSendCount = 0
  let pairingMatched = 0
  const sentPrompts: string[] = []
  const loggedErrors: string[] = []
  const fakeBridge = {
    listBots: async () => ({ bots: [], unreachableHosts: [] }),
    checkChatState: async () => 'open',
    launchBotChat: async () => {
      eventsLog.push('bridge.launch')
      launchCount += 1
      return { sessionId: 'chat-1', requestId: null, folderId: 'folder:1' }
    },
    sendToBotChat: async (params: { prompt: string }) => {
      eventsLog.push('bridge.send')
      sentPrompts.push(params.prompt)
      botSendCount += 1
      return {
        requestId: `req-${botSendCount}`,
        preSendBoundary: { count: 0, lastTextHash: null, limited: false, tailFingerprints: [] }
      }
    },
    waitForTurn: async () => ({ status: 'done', turn: 'own', outcome: 'success' }),
    readBotReply: async () => ({ status: 'ok', text: 'Bot reply', noReply: false })
  } as unknown as OrcaBridge

  const fake = makeFakeTransport(eventsLog)
  const engine = new ConnectorEngine({
    store,
    bridge: fakeBridge,
    createPubSubClient: async () => ({}) as PubSubClient,
    createTransport: async () => fake.transport,
    onLog: (msg) => loggedErrors.push(msg),
    pairing: {
      isActive: () => true,
      tryMatch: async (evt) => {
        if (evt.text === 'ORCA-7K2M') {
          pairingMatched += 1
          return true
        }
        return false
      }
    }
  })

  const acked: string[] = []
  const controls = {
    ack: async (ids: readonly string[]) => {
      acked.push(...ids)
    },
    extendLease: async () => {}
  }

  // Pairing code intercepted without waking bot.
  await engine.handleBatch(
    'c1',
    [
      msgPayload({
        chat: {
          user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
          space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
          messagePayload: {
            message: {
              name: 'spaces/DM1/messages/PAIR',
              sender: { name: 'users/1', type: 'HUMAN' },
              text: 'ORCA-7K2M'
            }
          }
        }
      }, 'pm-pair', 'ack-pair')
    ],
    controls
  )
  assert.equal(pairingMatched, 1)
  assert.equal(botSendCount, 0)

  // A, A2, B, A redelivery: A & A2 share one continuous Orca chat while posting flat in DM.
  const msgA = msgPayload({
    chat: {
      user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
      space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
      messagePayload: {
        message: {
          name: 'spaces/DM1/messages/A',
          thread: { name: 'spaces/DM1/threads/IN1' },
          sender: { name: 'users/1', type: 'HUMAN' },
          text: 'hi A'
        }
      }
    }
  }, 'pm-A', 'ack-A')
  const msgA2 = msgPayload({
    chat: {
      user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
      space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
      messagePayload: {
        message: {
          name: 'spaces/DM1/messages/A2',
          thread: { name: 'spaces/DM1/threads/IN2' },
          sender: { name: 'users/1', type: 'HUMAN' },
          text: 'follow up A2'
        }
      }
    }
  }, 'pm-A2', 'ack-A2msg')
  const msgB = msgPayload({
    chat: {
      user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
      space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
      messagePayload: {
        message: {
          name: 'spaces/DM1/messages/B',
          thread: { name: 'spaces/DM1/threads/IN3' },
          sender: { name: 'users/1', type: 'HUMAN' },
          text: '/new'
        }
      }
    }
  }, 'pm-B', 'ack-B')

  await engine.handleBatch('c1', [msgA, msgA2, msgB, { ...msgA, ackId: 'ack-A2' }], controls)
  await new Promise((r) => setTimeout(r, 80))

  const afterTurns = await store.load()
  assert.equal(afterTurns.dmGenerations['c1:spaces/DM1:users/1'], 1)
  assert.equal(afterTurns.connection?.totalTurnsCompleted, 2)
  assert.equal(launchCount, 1) // A2 resumed chat-1 across flat DM turns!
  assert.equal(botSendCount, 2)
  assert.equal(sentPrompts[0], 'hi A')
  assert.equal(sentPrompts[1], 'follow up A2')
  assert.equal(afterTurns.dedupJournal['c1:msg:spaces/DM1/messages/A']?.sentPrompt, 'hi A')
  assert.ok(!sentPrompts[0].includes('[gchat-turn:') && !sentPrompts[0].includes('Contract:'))
  assert.ok(eventsLog.indexOf('bridge.launch') !== -1)
  assert.ok(eventsLog.indexOf('bridge.send') > eventsLog.indexOf('bridge.launch'))
  assert.ok(acked.includes('ack-A2'))
  // All DM creates (placeholders + /new) and postChunked calls must stay flat in the main stream.
  assert.equal(fake.created.length, 3)
  for (const c of fake.created) {
    assert.equal(c.threadName, undefined)
    assert.equal(c.replyOption, undefined)
  }
  assert.equal(fake.postChunkedCalls.length, 2)
  for (const pc of fake.postChunkedCalls) {
    assert.equal(pc.threadName, undefined)
    assert.equal(pc.replyOption, undefined)
    assert.equal(pc.flat, true)
  }

  // Card click delivers to Orca BEFORE final locked card patch!
  eventsLog.length = 0
  await engine.handleBatch(
    'c1',
    [
      msgPayload({
        chat: {
          user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
          space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE' },
          buttonClickedPayload: {
            message: {
              name: 'spaces/DM1/messages/CARD1',
              sender: { name: 'users/bot', type: 'BOT' },
              space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE' },
              thread: { name: 'spaces/DM1/threads/T1' }
            },
            action: { actionMethodName: 'gchat_card_choice' }
          }
        },
        commonEventObject: {
          invokedFunction: 'gchat_card_choice',
          parameters: { cardId: 'q1', revision: '1', decisionIndex: '0', choiceIndex: '0' }
        }
      }, 'pm-click', 'ack-click')
    ],
    controls
  )
  await new Promise((r) => setTimeout(r, 40))
  const sendIdx = eventsLog.indexOf('bridge.send')
  const finalPatchIdx = eventsLog.lastIndexOf('transport.patch:cardsV2')
  assert.ok(sendIdx !== -1 && finalPatchIdx > sendIdx)
  assert.equal(sentPrompts[2], 'Card answer for "Deploy?":\n1. Go?: Yes')
  assert.equal((await store.load()).pendingCards.q1.status, 'resolved')
  assert.equal(loggedErrors.length, 0)
})

test('engine: shared space appends compact trailing attribution and persists sentPrompt', async () => {
  const store = new ConnectorStore(makeMemoryStorage())
  await store.update((s) => {
    s.connection = {
      id: 'c1',
      appDisplayName: '@Orca Test',
      projectId: 'example-gchat-project',
      projectNumber: '123456789012',
      topic: 'projects/example-gchat-project/topics/t',
      subscription: 'projects/example-gchat-project/subscriptions/sub',
      authMode: 'sa-key',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@test',
      operatorAccount: 'owner@test',
      hostMachineLabel: 'this Mac',
      desiredState: 'running',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    }
    s.routes = [
      {
        id: 'r-space',
        connectionId: 'c1',
        mode: 'space',
        spaceName: 'spaces/S1',
        spaceLabel: 'Ops Room',
        botId: 'b1',
        botName: 'OpsBot',
        botAgent: 'codex',
        environment: null,
        hostLabel: 'Local',
        hostOnline: true,
        allowedUsers: [
          { id: 'users/1', name: 'Owner', email: 'o@t', isOwner: true },
          { id: 'users/2', name: 'Teammate', email: 't@t', isOwner: false }
        ]
      }
    ]
  })

  const sentPrompts: string[] = []
  let readSentPrompt: string | null | undefined
  const spaceFake = makeFakeTransport([])
  const engine = new ConnectorEngine({
    store,
    bridge: {
      launchBotChat: async () => ({ sessionId: 'chat-s1', requestId: null, folderId: 'folder:1' }),
      sendToBotChat: async (params: { prompt: string }) => {
        sentPrompts.push(params.prompt)
        return {
          requestId: `req-${sentPrompts.length}`,
          preSendBoundary: { count: 0, lastTextHash: null, limited: false, tailFingerprints: [] }
        }
      },
      waitForTurn: async () => ({ status: 'done', turn: 'own', outcome: 'success' }),
      readBotReply: async (params: { sentPrompt?: string | null }) => {
        readSentPrompt = params.sentPrompt
        return { status: 'ok', text: 'Shared reply', noReply: false }
      }
    } as unknown as OrcaBridge,
    createPubSubClient: async () => ({}) as PubSubClient,
    createTransport: async () => spaceFake.transport
  })

  const controls = { ack: async () => {}, extendLease: async () => {} }
  await engine.handleBatch(
    'c1',
    [
      msgPayload(
        {
          chat: {
            user: { name: 'users/2', displayName: 'Alice', type: 'HUMAN' },
            space: { name: 'spaces/S1', type: 'SPACE' },
            messagePayload: {
              message: {
                name: 'spaces/S1/messages/M1',
                thread: { name: 'spaces/S1/threads/T1' },
                sender: { name: 'users/2', displayName: 'Alice', type: 'HUMAN' },
                text: '@Orca Test check logs',
                argumentText: ' check logs',
                annotations: [{ type: 'USER_MENTION', userMention: { user: { type: 'BOT' } } }]
              }
            }
          }
        },
        'pm-s1',
        'ack-s1'
      )
    ],
    controls
  )
  await new Promise((r) => setTimeout(r, 40))

  const expected = 'check logs\n\n— Alice (teammate, not owner · Google Chat: Ops Room)'
  assert.equal(sentPrompts[0], expected)
  assert.equal(readSentPrompt, expected)
  const stored = await store.load()
  assert.equal(stored.dedupJournal['c1:msg:spaces/S1/messages/M1']?.sentPrompt, expected)
  // Group Space turns stay strictly threaded.
  assert.equal(spaceFake.created[0].threadName, 'spaces/S1/threads/T1')
  assert.equal(spaceFake.created[0].replyOption, 'REPLY_MESSAGE_OR_FAIL')
  assert.deepEqual(spaceFake.postChunkedCalls[0], {
    spaceName: 'spaces/S1',
    threadName: 'spaces/S1/threads/T1',
    replyOption: 'REPLY_MESSAGE_OR_FAIL',
    flat: false
  })
})

test('engine: logs turn failure details via onLog', async () => {
  const store = new ConnectorStore(makeMemoryStorage())
  const logs: string[] = []
  await store.update((s) => {
    s.connection = {
      id: 'c1',
      appDisplayName: '@Orca',
      projectId: 'p1',
      projectNumber: '123',
      topic: 'projects/p1/topics/t',
      subscription: 'projects/p1/subscriptions/s',
      authMode: 'sa-key',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@p1',
      operatorAccount: null,
      hostMachineLabel: 'this Mac',
      desiredState: 'running',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    }
    s.routes = [
      {
        id: 'r1',
        connectionId: 'c1',
        mode: 'dm',
        spaceName: 'spaces/DM1',
        spaceLabel: 'DM',
        botId: 'b1',
        botName: 'HelperBot',
        environment: null,
        hostLabel: 'Local',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'o@t', isOwner: true }]
      }
    ]
    s.dedupJournal.d_fail = {
      dedupKey: 'd_fail',
      connectionId: 'c1',
      routeId: 'r1',
      conversationKey: 'conv-fail',
      spaceName: 'spaces/DM1',
      threadName: 'spaces/DM1/threads/T1',
      senderId: 'users/1',
      senderName: 'Owner',
      userText: 'boom',
      turnToken: 't-fail',
      stage: 'staged',
      updatedAt: Date.now()
    }
  })

  const fake = makeFakeTransport([])
  const engine = new ConnectorEngine({
    store,
    bridge: {
      launchBotChat: async () => {
        throw new Error('boom-detail')
      }
    } as unknown as OrcaBridge,
    createPubSubClient: async () => ({}) as PubSubClient,
    createTransport: async () => fake.transport,
    onLog: (msg) => logs.push(msg)
  })

  await engine.recoverIncompleteTurns('c1')
  await new Promise((r) => setTimeout(r, 40))
  assert.ok(logs.some((l) => l.includes('turn failed (d_fail): boom-detail')))
  assert.equal((await store.load()).dedupJournal.d_fail.stage, 'failed')
})

test('engine: crash recovery resumes saved orcaRequestId without re-sending', async () => {
  const store = new ConnectorStore(makeMemoryStorage())
  let sentCount = 0
  let waitedId = ''
  await store.update((s) => {
    s.connection = {
      id: 'c1',
      appDisplayName: '@Orca',
      projectId: 'p1',
      projectNumber: '123',
      topic: 'projects/p1/topics/t',
      subscription: 'projects/p1/subscriptions/s',
      authMode: 'sa-key',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@p1',
      operatorAccount: null,
      hostMachineLabel: 'this Mac',
      desiredState: 'running',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    }
    s.routes = [
      {
        id: 'r1',
        connectionId: 'c1',
        mode: 'dm',
        spaceName: 'spaces/DM1',
        spaceLabel: 'DM',
        botId: 'b1',
        botName: 'HelperBot',
        environment: null,
        hostLabel: 'Local',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'o@t', isOwner: true }]
      }
    ]
    s.dedupJournal.d1 = {
      dedupKey: 'd1',
      connectionId: 'c1',
      routeId: 'r1',
      conversationKey: 'conv1',
      spaceName: 'spaces/DM1',
      threadName: 'spaces/DM1/threads/T1',
      senderId: 'users/1',
      senderName: 'Owner',
      userText: 'resume me',
      turnToken: 't-rec',
      stage: 'bot_sent',
      placeholderMessageName: 'spaces/DM1/messages/PH',
      chatId: 'chat-1',
      orcaRequestId: 'req-saved-99',
      updatedAt: Date.now()
    }
  })

  const fake = makeFakeTransport([])
  const engine = new ConnectorEngine({
    store,
    bridge: {
      sendToBotChat: async () => {
        sentCount += 1
        throw new Error('should NOT re-send')
      },
      waitForTurn: async ({ requestId }) => {
        waitedId = requestId
        return { status: 'done', turn: 'own', outcome: 'success' }
      },
      readBotReply: async () => ({ status: 'ok', text: 'recovered reply', noReply: false })
    } as unknown as OrcaBridge,
    createPubSubClient: async () => ({}) as PubSubClient,
    createTransport: async () => fake.transport
  })

  await engine.recoverIncompleteTurns('c1')
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(sentCount, 0)
  assert.equal(waitedId, 'req-saved-99')
  assert.equal((await store.load()).dedupJournal.d1.stage, 'done')
})

test('doctor: stays strictly passive (never calls pull) and reports offline/expired fixes', async () => {
  let pullCalled = false
  const doctor = await runPassiveDoctor({
    connection: {
      id: 'c1',
      appDisplayName: '@Orca',
      projectId: 'p1',
      projectNumber: '123',
      topic: 'projects/p1/topics/t',
      subscription: 'projects/p1/subscriptions/s',
      authMode: 'keyless',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@p1',
      operatorAccount: 'u@t',
      hostMachineLabel: 'this Mac',
      desiredState: 'running',
      lastPullAt: Date.now(),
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
        spaceLabel: '#ops',
        botId: 'b-remote',
        botName: 'OpsBot',
        environment: 'infra-box',
        hostLabel: 'infra-box',
        hostOnline: false,
        allowedUsers: []
      }
    ],
    bridge: {
      listBots: async () => ({
        bots: [{ id: 'b-remote', name: 'OpsBot', agent: 'hermes', paused: false, environment: 'infra-box', hostLabel: 'infra-box', online: false, specialty: null }],
        unreachableHosts: ['infra-box']
      })
    } as unknown as OrcaBridge,
    secretsProtection: 'os-keyring',
    tokenProvider: {
      getAccessToken: async () => 'tok',
      invalidate: () => {},
      getMode: () => 'keyless',
      getPrincipalEmail: () => 'sa@p1'
    },
    pubsubClient: {
      pull: async () => {
        pullCalled = true
        throw new Error('doctor must NEVER pull')
      },
      testConsumePermission: async () => ({ status: 'granted', detail: 'granted' })
    } as unknown as PubSubClient,
    transport: makeFakeTransport([]).transport,
    loopTelemetry: {
      running: true,
      subscription: 'projects/p1/subscriptions/s',
      lastHealthyPullAt: Date.now() - 2_000,
      lastEventAt: null,
      consecutiveErrors: 0,
      lastError: null
    }
  })

  assert.equal(pullCalled, false)
  assert.equal(doctor.allPassed, false)
  assert.equal(doctor.items.find((i) => i.id === 'orca')?.fixAction, 'retry-host')
  assert.equal(doctor.items.find((i) => i.id === 'pubsub')?.status, 'pass')
})

test('engine P0 #1 & P1 #9: serializes shared Orca session across channels and binds s.threads early upon send', async () => {
  const store = new ConnectorStore(makeMemoryStorage())
  await store.update((s) => {
    s.connection = {
      id: 'c1',
      appDisplayName: '@Orca',
      projectId: 'p1',
      projectNumber: '123',
      topic: 'projects/p1/topics/t',
      subscription: 'projects/p1/subscriptions/s',
      authMode: 'sa-key',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@p1',
      operatorAccount: null,
      hostMachineLabel: 'this Mac',
      desiredState: 'running',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    }
    s.routes = [
      {
        id: 'r-dm',
        connectionId: 'c1',
        mode: 'dm',
        spaceName: 'spaces/DM1',
        spaceLabel: 'DM',
        botId: 'b1',
        botName: 'OpsBot',
        environment: 'infra-box',
        hostLabel: 'infra-box',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'o@t', isOwner: true }]
      },
      {
        id: 'r-sp',
        connectionId: 'c1',
        mode: 'space',
        spaceName: 'spaces/S1',
        spaceLabel: 'Ops',
        botId: 'b1',
        botName: 'OpsBot',
        environment: 'infra-box',
        hostLabel: 'infra-box',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'o@t', isOwner: true }]
      }
    ]
    // Simulate two separate channels pointing to the same Orca bot session.
    s.threads['c1:dm:spaces/DM1:users/1:g0'] = {
      key: 'c1:dm:spaces/DM1:users/1:g0',
      connectionId: 'c1',
      routeId: 'r-dm',
      spaceName: 'spaces/DM1',
      threadName: '',
      chatId: 'shared-chat-1',
      title: 'DM',
      botName: 'OpsBot',
      routeLabel: 'Direct message',
      updatedAt: Date.now()
    }
    s.threads['c1:thr:spaces/S1:spaces/S1/threads/T1'] = {
      key: 'c1:thr:spaces/S1:spaces/S1/threads/T1',
      connectionId: 'c1',
      routeId: 'r-sp',
      spaceName: 'spaces/S1',
      threadName: 'spaces/S1/threads/T1',
      chatId: 'shared-chat-1',
      title: 'Space',
      botName: 'OpsBot',
      routeLabel: 'Ops',
      updatedAt: Date.now()
    }
  })

  let activeOnSession = 0
  let maxConcurrentOnSession = 0
  let releaseFirstWait!: () => void
  const firstWaitBlocker = new Promise<void>((resolve) => {
    releaseFirstWait = resolve
  })
  let sendIdx = 0

  const fake = makeFakeTransport([])
  const engine = new ConnectorEngine({
    store,
    bridge: {
      checkChatState: async () => 'open',
      launchBotChat: async () => ({ sessionId: 'fresh-space-chat', requestId: null, folderId: 'folder:1' }),
      sendToBotChat: async () => {
        activeOnSession += 1
        maxConcurrentOnSession = Math.max(maxConcurrentOnSession, activeOnSession)
        sendIdx += 1
        return {
          requestId: `req-${sendIdx}`,
          preSendBoundary: { count: 0, lastTextHash: null, limited: false, tailFingerprints: [] }
        }
      },
      waitForTurn: async ({ requestId }) => {
        if (requestId === 'req-1') {
          await firstWaitBlocker
        }
        return { status: 'done', turn: 'own', outcome: 'success' }
      },
      readBotReply: async () => {
        activeOnSession -= 1
        return { status: 'ok', text: 'NO_REPLY', noReply: true }
      }
    } as unknown as OrcaBridge,
    createPubSubClient: async () => ({}) as PubSubClient,
    createTransport: async () => fake.transport
  })

  const controls = { ack: async () => {}, extendLease: async () => {} }
  await engine.handleBatch(
    'c1',
    [
      msgPayload(
        {
          chat: {
            user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
            space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
            messagePayload: {
              message: { name: 'spaces/DM1/messages/1', sender: { name: 'users/1', type: 'HUMAN' }, text: 'dm msg' }
            }
          }
        },
        'pm-1',
        'ack-1'
      ),
      msgPayload(
        {
          chat: {
            user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
            space: { name: 'spaces/S1', type: 'SPACE' },
            messagePayload: {
              message: {
                name: 'spaces/S1/messages/1',
                thread: { name: 'spaces/S1/threads/T1' },
                sender: { name: 'users/1', type: 'HUMAN' },
                text: '@Orca space msg',
                argumentText: ' space msg',
                annotations: [{ type: 'USER_MENTION', userMention: { user: { type: 'BOT' } } }]
              }
            }
          }
        },
        'pm-2',
        'ack-2'
      )
    ],
    controls
  )

  await new Promise((r) => setTimeout(r, 40))
  // While first turn is still waiting, second channel must NOT have called sendToBotChat yet.
  assert.equal(sendIdx, 1)
  assert.equal(maxConcurrentOnSession, 1)
  releaseFirstWait()
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(sendIdx, 2)
  assert.equal(maxConcurrentOnSession, 1)

  // P1 #9: Fresh Space turn without initial threadName binds both conversationKey and actual placeholder thread key even on NO_REPLY.
  await engine.handleBatch(
    'c1',
    [
      msgPayload(
        {
          chat: {
            user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
            space: { name: 'spaces/S1', type: 'SPACE' },
            messagePayload: {
              message: {
                name: 'spaces/S1/messages/NO_THR',
                sender: { name: 'users/1', type: 'HUMAN' },
                text: '@Orca fresh no-thread',
                argumentText: ' fresh no-thread',
                annotations: [{ type: 'USER_MENTION', userMention: { user: { type: 'BOT' } } }]
              }
            }
          }
        },
        'pm-3',
        'ack-3'
      )
    ],
    controls
  )
  await new Promise((r) => setTimeout(r, 60))
  const afterNoReply = await store.load()
  assert.equal(
    afterNoReply.threads['c1:thr:spaces/S1:spaces/S1/messages/NO_THR']?.chatId,
    'fresh-space-chat'
  )
  assert.equal(
    afterNoReply.threads['c1:thr:spaces/S1:spaces/S1/threads/T1']?.chatId,
    'fresh-space-chat'
  )
})

test('engine P1 #8: atomic busy DM /new reset routes immediate follow-up to new generation', async () => {
  const store = new ConnectorStore(makeMemoryStorage())
  await store.update((s) => {
    s.connection = {
      id: 'c1',
      appDisplayName: '@Orca',
      projectId: 'p1',
      projectNumber: '1',
      topic: 't',
      subscription: 's',
      authMode: 'sa-key',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@p1',
      operatorAccount: null,
      hostMachineLabel: 'this Mac',
      desiredState: 'running',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    }
    s.routes = [
      {
        id: 'r-dm',
        connectionId: 'c1',
        mode: 'dm',
        spaceName: 'spaces/DM1',
        spaceLabel: 'DM',
        botId: 'b1',
        botName: 'OpsBot',
        environment: null,
        hostLabel: 'Local',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'o@t', isOwner: true }]
      }
    ]
  })

  let launchNum = 0
  let releaseFirstTurn!: () => void
  const firstTurnBlocker = new Promise<void>((resolve) => {
    releaseFirstTurn = resolve
  })
  const sentToSessions: Array<{ sessionId: string; prompt: string }> = []
  const fake = makeFakeTransport([])
  const engine = new ConnectorEngine({
    store,
    bridge: {
      checkChatState: async () => 'open',
      launchBotChat: async () => {
        launchNum += 1
        return { sessionId: `chat-gen-${launchNum}`, requestId: null, folderId: 'folder:1' }
      },
      sendToBotChat: async ({ sessionId, prompt }) => {
        sentToSessions.push({ sessionId, prompt })
        return {
          requestId: `req-${sentToSessions.length}`,
          preSendBoundary: { count: 0, lastTextHash: null, limited: false, tailFingerprints: [] }
        }
      },
      waitForTurn: async ({ requestId }) => {
        if (requestId === 'req-1') await firstTurnBlocker
        return { status: 'done', turn: 'own', outcome: 'success' }
      },
      readBotReply: async () => ({ status: 'ok', text: 'ok', noReply: false })
    } as unknown as OrcaBridge,
    createPubSubClient: async () => ({}) as PubSubClient,
    createTransport: async () => fake.transport
  })

  const controls = { ack: async () => {}, extendLease: async () => {} }
  const dmMsg = (id: string, text: string) =>
    msgPayload(
      {
        chat: {
          user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
          space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
          messagePayload: {
            message: { name: `spaces/DM1/messages/${id}`, sender: { name: 'users/1', type: 'HUMAN' }, text }
          }
        }
      },
      `pm-${id}`,
      `ack-${id}`
    )

  await engine.handleBatch('c1', [dmMsg('1', 'before reset'), dmMsg('2', '/new'), dmMsg('3', 'after reset')], controls)
  await new Promise((r) => setTimeout(r, 50))
  // Generation incremented atomically before releaseFirstTurn!
  const mid = await store.load()
  assert.equal(mid.dmGenerations['c1:spaces/DM1:users/1'], 1)
  assert.equal(mid.dedupJournal['c1:msg:spaces/DM1/messages/3']?.conversationKey, 'c1:dm:spaces/DM1:users/1:g1')

  releaseFirstTurn()
  await new Promise((r) => setTimeout(r, 80))
  const beforeSend = sentToSessions.find((s) => s.prompt === 'before reset')
  const afterSend = sentToSessions.find((s) => s.prompt === 'after reset')
  assert.ok(beforeSend && afterSend)
  assert.notEqual(beforeSend.sessionId, afterSend.sessionId)
})

test('engine P0 #2 & P1 #10: enforces click identity, paused state, strict validation, and restores interactive card on send refusal', async () => {
  const store = new ConnectorStore(makeMemoryStorage())
  await store.update((s) => {
    s.connection = {
      id: 'c1',
      appDisplayName: '@Orca',
      projectId: 'p1',
      projectNumber: '1',
      topic: 't',
      subscription: 's',
      authMode: 'sa-key',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@p1',
      operatorAccount: null,
      hostMachineLabel: 'this Mac',
      desiredState: 'paused',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    }
    s.routes = [
      {
        id: 'r1',
        connectionId: 'c1',
        mode: 'dm',
        spaceName: 'spaces/DM1',
        spaceLabel: 'DM',
        botId: 'b1',
        botName: 'OpsBot',
        environment: 'env-a',
        hostLabel: 'Host A',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'o@t', isOwner: true }]
      }
    ]
    s.pendingCards.cardOk = {
      cardId: 'cardOk',
      kind: 'connector_question',
      revision: 1,
      connectionId: 'c1',
      routeId: 'r1',
      spaceName: 'spaces/DM1',
      threadName: null,
      messageName: 'spaces/DM1/messages/CARD_OK',
      chatId: 'chat-1',
      environment: 'env-a',
      botId: 'b1',
      botName: 'OpsBot',
      title: 'Approve?',
      decisions: [{ question: 'Pick one', multi: false, options: [{ label: 'Yes' }, { label: 'No' }] }],
      status: 'open',
      createdAt: Date.now(),
      updatedAt: Date.now()
    }
    s.pendingCards.cardStaleEnv = {
      ...s.pendingCards.cardOk,
      cardId: 'cardStaleEnv',
      messageName: 'spaces/DM1/messages/CARD_STALE',
      environment: 'env-old'
    }
  })

  let failSend = true
  const sendEnvs: Array<string | null> = []
  const fake = makeFakeTransport([])
  const engine = new ConnectorEngine({
    store,
    bridge: {
      sendToBotChat: async ({ environment }) => {
        sendEnvs.push(environment)
        if (failSend) throw new Error('send refused')
        return { requestId: 'req-ok', preSendBoundary: { count: 0, lastTextHash: null, limited: false } }
      }
    } as unknown as OrcaBridge,
    createPubSubClient: async () => ({}) as PubSubClient,
    createTransport: async () => fake.transport
  })

  const controls = { ack: async () => {}, extendLease: async () => {} }
  const clickEvent = (
    msgId: string,
    cardId: string,
    cardMsgName: string | undefined,
    action: string,
    params: Record<string, string>,
    formInputs?: Record<string, { stringInputs: { value: string[] } }>
  ) =>
    msgPayload(
      {
        chat: {
          user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
          space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE' },
          buttonClickedPayload: {
            message: {
              ...(cardMsgName ? { name: cardMsgName } : {}),
              sender: { name: 'users/bot', type: 'BOT' },
              space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE' }
            },
            action: { actionMethodName: action }
          }
        },
        commonEventObject: {
          invokedFunction: action,
          parameters: { cardId, revision: '1', ...params },
          ...(formInputs ? { formInputs } : {})
        }
      },
      msgId,
      `ack-${msgId}`
    )

  // 1. Paused connection ignores clicks.
  await engine.handleBatch(
    'c1',
    [clickEvent('c-paused', 'cardOk', 'spaces/DM1/messages/CARD_OK', 'gchat_card_choice', { decisionIndex: '0', choiceIndex: '0' })],
    controls
  )
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(sendEnvs.length, 0)

  // Resume connection.
  await store.update((s) => {
    if (s.connection) s.connection.desiredState = 'running'
  })

  // 2. Stale environment card and missing cardMessageName both rejected.
  await engine.handleBatch(
    'c1',
    [
      clickEvent('c-stale', 'cardStaleEnv', 'spaces/DM1/messages/CARD_STALE', 'gchat_card_choice', { decisionIndex: '0', choiceIndex: '0' }),
      clickEvent('c-nomsg', 'cardOk', undefined, 'gchat_card_choice', { decisionIndex: '0', choiceIndex: '0' }),
      // 3. Invalid cardinality (>1 value for !multi) and out-of-bounds option index rejected.
      clickEvent('c-card', 'cardOk', 'spaces/DM1/messages/CARD_OK', 'gchat_card_submit', {}, { decision_0: { stringInputs: { value: ['0', '1'] } } }),
      clickEvent('c-oob', 'cardOk', 'spaces/DM1/messages/CARD_OK', 'gchat_card_choice', { decisionIndex: '0', choiceIndex: '9' })
    ],
    controls
  )
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(sendEnvs.length, 0)

  // 4. Valid click whose sendToBotChat fails restores interactive card (buttonList) and reopens claim.
  await engine.handleBatch(
    'c1',
    [clickEvent('c-fail', 'cardOk', 'spaces/DM1/messages/CARD_OK', 'gchat_card_choice', { decisionIndex: '0', choiceIndex: '0' })],
    controls
  )
  await new Promise((r) => setTimeout(r, 40))
  assert.deepEqual(sendEnvs, ['env-a'])
  assert.equal((await store.load()).pendingCards.cardOk.status, 'open')
  const lastPatchJson = JSON.stringify(fake.patched[fake.patched.length - 1]?.body ?? {})
  assert.ok(lastPatchJson.includes('buttonList'))
  assert.ok(!lastPatchJson.includes('Submitting'))

  // 5. Retry succeeds and sends to card.environment.
  failSend = false
  await engine.handleBatch(
    'c1',
    [clickEvent('c-ok', 'cardOk', 'spaces/DM1/messages/CARD_OK', 'gchat_card_choice', { decisionIndex: '0', choiceIndex: '1' })],
    controls
  )
  await new Promise((r) => setTimeout(r, 40))
  assert.deepEqual(sendEnvs, ['env-a', 'env-a'])
  assert.equal((await store.load()).pendingCards.cardOk.status, 'resolved')
})

test('engine P1 #11 & P2: preserves placeholderRequestId, resumes partial chunks without marking failed, and deduplicates transport/loop starts', async () => {
  const store = new ConnectorStore(makeMemoryStorage())
  await store.update((s) => {
    s.connection = {
      id: 'c1',
      appDisplayName: '@Orca',
      projectId: 'p1',
      projectNumber: '1',
      topic: 't',
      subscription: 'projects/p1/subscriptions/sub-dedup',
      authMode: 'sa-key',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@p1',
      operatorAccount: null,
      hostMachineLabel: 'this Mac',
      desiredState: 'running',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    }
    s.routes = [
      {
        id: 'r1',
        connectionId: 'c1',
        mode: 'dm',
        spaceName: 'spaces/DM1',
        spaceLabel: 'DM',
        botId: 'b1',
        botName: 'OpsBot',
        environment: null,
        hostLabel: 'Local',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'o@t', isOwner: true }]
      }
    ]
  })

  let failChunkOnce = true
  let transportCreateCount = 0
  let pubsubCreateCount = 0
  const patchedTexts: string[] = []
  const transport: TransportAdapter = {
    createMessage: async (spaceName, body) => ({
      name: `${spaceName}/messages/PH1`,
      threadName: null,
      text: body.text ?? ''
    }),
    patchMessage: async (name, body) => {
      if (body.text) patchedTexts.push(body.text)
      return { name, threadName: null, text: body.text ?? '' }
    },
    getSpace: async (name) => ({ name, displayName: 'DM', spaceType: 'DIRECT_MESSAGE', singleUserBotDm: true }),
    findDirectMessage: async () => null,
    postChunked: async (params) => {
      if (failChunkOnce) {
        failChunkOnce = false
        await params.onChunkDone?.(0, 'spaces/DM1/messages/C0')
        throw new Error('chunk 1 network drop')
      }
      await params.onChunkDone?.(1, 'spaces/DM1/messages/C1')
      return { threadName: null, messageNames: ['spaces/DM1/messages/C1'] }
    }
  }

  const engine = new ConnectorEngine({
    store,
    bridge: {
      launchBotChat: async () => ({ sessionId: 'chat-rec', requestId: null, folderId: 'folder:1' }),
      sendToBotChat: async () => ({
        requestId: 'req-rec',
        preSendBoundary: { count: 0, lastTextHash: null, limited: false, tailFingerprints: [] }
      }),
      waitForTurn: async () => ({ status: 'done', turn: 'own', outcome: 'success' }),
      readBotReply: async () => ({ status: 'ok', text: 'Final reply', noReply: false })
    } as unknown as OrcaBridge,
    createPubSubClient: async () => {
      pubsubCreateCount += 1
      await new Promise((r) => setTimeout(r, 15))
      return {
        pull: async () => {
          await new Promise((r) => setTimeout(r, 50))
          return []
        },
        acknowledge: async () => {},
        modifyAckDeadline: async () => {}
      } as unknown as PubSubClient
    },
    createTransport: async () => {
      transportCreateCount += 1
      await new Promise((r) => setTimeout(r, 15))
      return transport
    }
  })

  // P2: Concurrent getTransport and startForConnection deduplicate cleanly.
  const conn = (await store.load()).connection!
  const [t1, t2] = await Promise.all([engine.getTransport(conn), engine.getTransport(conn)])
  assert.equal(t1, t2)
  assert.equal(transportCreateCount, 1)

  await Promise.all([engine.startForConnection(conn), engine.startForConnection(conn)])
  assert.equal(pubsubCreateCount, 1)
  await engine.stopAll()

  // P1 #11: Partial chunk failure keeps stage='chunks_posted', preserves placeholderRequestId, and does not overwrite with error text.
  const controls = { ack: async () => {}, extendLease: async () => {} }
  await engine.handleBatch(
    'c1',
    [
      msgPayload(
        {
          chat: {
            user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
            space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
            messagePayload: {
              message: { name: 'spaces/DM1/messages/M_PART', sender: { name: 'users/1', type: 'HUMAN' }, text: 'hi' }
            }
          }
        },
        'pm-part',
        'ack-part'
      )
    ],
    controls
  )
  await new Promise((r) => setTimeout(r, 60))
  const afterPartial = (await store.load()).dedupJournal['c1:msg:spaces/DM1/messages/M_PART']
  assert.equal(afterPartial.stage, 'chunks_posted')
  assert.ok(afterPartial.placeholderRequestId?.startsWith('ph-'))
  assert.deepEqual(afterPartial.completedChunks, [0])
  assert.ok(afterPartial.lastError?.includes('chunk 1 network drop'))
  assert.equal(patchedTexts.some((t) => t.includes("couldn't finish")), false)

  // Recovery completes remaining chunk cleanly.
  await engine.recoverIncompleteTurns('c1')
  await new Promise((r) => setTimeout(r, 50))
  const afterResume = (await store.load()).dedupJournal['c1:msg:spaces/DM1/messages/M_PART']
  assert.equal(afterResume.stage, 'done')
  assert.deepEqual(afterResume.completedChunks, [0, 1])
  await engine.dispose()
})

test('GCP-03: doctor offers Sign in again when keyless provider is wired to real GcloudClient with expired session', async () => {
  const gcloud = new GcloudClient({
    getGcloudBin: async () => '/usr/local/bin/gcloud',
    exec: {
      exists: () => true,
      execFile: async () => ({
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: 'ERROR: Reauthentication required.'
      })
    }
  })
  const provider = new KeylessImpersonationTokenProvider({
    serviceAccountEmail: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
    projectId: 'example-gchat-project',
    getOperatorAccessToken: (signal) => gcloud.getOperatorAccessToken('operator@example.com', signal)
  })

  const report = await runPassiveDoctor({
    connection: {
      id: 'c1',
      appDisplayName: '@OpsBot',
      projectId: 'example-gchat-project',
      projectNumber: '123456789012',
      topic: 'projects/example-gchat-project/topics/orca-gchat-events',
      subscription: 'projects/example-gchat-project/subscriptions/orca-gchat-sub',
      authMode: 'keyless',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
      operatorAccount: 'operator@example.com',
      hostMachineLabel: 'this Mac',
      desiredState: 'running',
      lastPullAt: Date.now(),
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    },
    routes: [],
    bridge: {
      listBots: async () => ({ bots: [], unreachableHosts: [] })
    } as unknown as OrcaBridge,
    secretsProtection: 'os-keyring',
    tokenProvider: provider,
    pubsubClient: {
      testConsumePermission: async () => ({ status: 'error', detail: 'auth expired' })
    } as unknown as PubSubClient,
    transport: makeFakeTransport([]).transport,
    loopTelemetry: {
      running: true,
      subscription: 'projects/example-gchat-project/subscriptions/orca-gchat-sub',
      lastHealthyPullAt: Date.now(),
      lastEventAt: null,
      consecutiveErrors: 0,
      lastError: null
    }
  })

  const authItem = report.items.find((i) => i.id === 'auth')
  assert.equal(authItem?.status, 'fail')
  assert.equal(authItem?.fixAction, 'signin')
  assert.equal(authItem?.fixLabel, 'Sign in again')
})

test('GCP-15 & GCP-26: doctor invalidates cached tokens, reports empty subscription, loop restart-listener, sa-key replace-key, and membership 401/403/429', async () => {
  const invalidatedScopes: string[] = []
  let cachedValid = true
  const baseConn = {
    id: 'c1',
    appDisplayName: '@OpsBot',
    projectId: 'example-gchat-project',
    projectNumber: '123456789012',
    topic: 'projects/example-gchat-project/topics/orca-gchat-events',
    subscription: 'projects/example-gchat-project/subscriptions/orca-gchat-sub',
    authMode: 'sa-key' as const,
    markupSyntax: 'MARKUP_SYNTAX_MARKDOWN' as const,
    runtimeSaEmail: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
    operatorAccount: null,
    hostMachineLabel: 'this Mac',
    desiredState: 'running' as const,
    lastPullAt: Date.now(),
    lastEventAt: null,
    totalTurnsCompleted: 0,
    proactiveReady: true
  }
  const route = {
    id: 'r1',
    connectionId: 'c1',
    mode: 'space' as const,
    spaceName: 'spaces/S1',
    spaceLabel: '#ops',
    botId: 'b1',
    botName: 'OpsBot',
    environment: null,
    hostLabel: 'Local',
    hostOnline: true,
    allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'owner@example.com', isOwner: true }]
  }
  const okBridge = {
    listBots: async () => ({
      bots: [{ id: 'b1', name: 'OpsBot', agent: 'codex', paused: false, environment: null, hostLabel: 'Local', online: true, specialty: null }],
      unreachableHosts: []
    })
  } as unknown as OrcaBridge

  // 1. Revoked-but-cached SA key must be invalidated before check -> fails with replace-key; loop errors offer restart-listener; membership 429 is warn (not "Re-add").
  const report1 = await runPassiveDoctor({
    connection: baseConn,
    routes: [route],
    bridge: okBridge,
    secretsProtection: 'os-keyring',
    tokenProvider: {
      invalidate: (scope?: string) => {
        if (scope) invalidatedScopes.push(scope)
        cachedValid = false
      },
      getAccessToken: async () => {
        if (cachedValid) return 'stale-cached-token'
        throw new AuthError('token_exchange_failed', 'HTTP 400 invalid_grant', 400)
      },
      getMode: () => 'sa-key',
      getPrincipalEmail: () => baseConn.runtimeSaEmail
    },
    pubsubClient: {
      testConsumePermission: async () => ({
        status: 'denied',
        detail: 'Subscription may be missing/deleted or this credential lacks pubsub.subscriptions.consume permission.'
      })
    } as unknown as PubSubClient,
    transport: {
      ...makeFakeTransport([]).transport,
      getSpace: async () => {
        throw new ChatApiError(429, 'rate limited')
      }
    },
    loopTelemetry: {
      running: true,
      subscription: baseConn.subscription,
      lastHealthyPullAt: Date.now() - 60_000,
      lastEventAt: null,
      consecutiveErrors: 3,
      lastError: 'HTTP 403'
    }
  })

  assert.equal(invalidatedScopes.length, 2)
  const auth1 = report1.items.find((i) => i.id === 'auth')
  assert.equal(auth1?.status, 'fail')
  assert.equal(auth1?.fixAction, 'replace-key')
  assert.equal(auth1?.fixLabel, 'Replace key')

  const pubsub1 = report1.items.find((i) => i.id === 'pubsub')
  assert.equal(pubsub1?.status, 'fail')
  assert.ok(pubsub1?.detail.toLowerCase().includes('missing/deleted'))

  const loop1 = report1.items.find((i) => i.id === 'loop')
  assert.equal(loop1?.status, 'warn')
  assert.equal(loop1?.fixAction, 'restart-listener')
  assert.equal(loop1?.fixLabel, 'Restart listener')

  const mem429 = report1.items.find((i) => i.id === 'membership')
  assert.equal(mem429?.status, 'warn')
  assert.ok(!mem429?.detail.includes('Re-add the app'))

  // 2. Membership 403 says "Re-add the app", and stopped loop offers restart-listener.
  const report403 = await runPassiveDoctor({
    connection: baseConn,
    routes: [route],
    bridge: okBridge,
    secretsProtection: 'os-keyring',
    tokenProvider: {
      invalidate: () => {},
      getAccessToken: async () => 'ok-tok',
      getMode: () => 'sa-key',
      getPrincipalEmail: () => baseConn.runtimeSaEmail
    },
    pubsubClient: {
      testConsumePermission: async () => ({ status: 'granted', detail: 'ok' })
    } as unknown as PubSubClient,
    transport: {
      ...makeFakeTransport([]).transport,
      getSpace: async () => {
        throw new ChatApiError(403, 'forbidden')
      }
    },
    loopTelemetry: null
  })
  const mem403 = report403.items.find((i) => i.id === 'membership')
  assert.equal(mem403?.status, 'fail')
  assert.ok(mem403?.detail.includes('Re-add the app in Google Chat'))
  assert.equal(report403.items.find((i) => i.id === 'loop')?.fixAction, 'restart-listener')

  // 3. Membership 401 offers signin.
  const report401 = await runPassiveDoctor({
    connection: { ...baseConn, authMode: 'keyless', operatorAccount: 'operator@example.com' },
    routes: [route],
    bridge: okBridge,
    secretsProtection: 'os-keyring',
    tokenProvider: {
      invalidate: () => {},
      getAccessToken: async () => 'ok-tok',
      getMode: () => 'keyless',
      getPrincipalEmail: () => baseConn.runtimeSaEmail
    },
    pubsubClient: {
      testConsumePermission: async () => ({ status: 'granted', detail: 'ok' })
    } as unknown as PubSubClient,
    transport: {
      ...makeFakeTransport([]).transport,
      getSpace: async () => {
        throw new ChatApiError(401, 'unauthorized')
      }
    },
    loopTelemetry: {
      running: true,
      subscription: baseConn.subscription,
      lastHealthyPullAt: Date.now(),
      lastEventAt: null,
      consecutiveErrors: 0,
      lastError: null
    }
  })
  const mem401 = report401.items.find((i) => i.id === 'membership')
  assert.equal(mem401?.status, 'fail')
  assert.equal(mem401?.fixAction, 'signin')
  assert.equal(mem401?.fixLabel, 'Sign in again')
})

test('GCP-22: paused connection never ACKs messages after pairing is cancelled or expired', async () => {
  const store = new ConnectorStore(makeMemoryStorage())
  await store.update((s) => {
    s.connection = {
      id: 'c1',
      appDisplayName: '@OpsBot',
      projectId: 'example-gchat-project',
      projectNumber: '123456789012',
      topic: 'projects/example-gchat-project/topics/t',
      subscription: 'projects/example-gchat-project/subscriptions/s',
      authMode: 'keyless',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@example-gchat-project.iam.gserviceaccount.com',
      operatorAccount: 'owner@example.com',
      hostMachineLabel: 'this Mac',
      desiredState: 'paused',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    }
    s.routes = [
      {
        id: 'r1',
        connectionId: 'c1',
        mode: 'dm',
        spaceName: 'spaces/DM1',
        spaceLabel: 'DM',
        botId: 'b1',
        botName: 'OpsBot',
        environment: null,
        hostLabel: 'Local',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'owner@example.com', isOwner: true }]
      }
    ]
  })

  let pairingActive = false
  const engine = new ConnectorEngine({
    store,
    bridge: {} as unknown as OrcaBridge,
    createPubSubClient: async () => ({}) as PubSubClient,
    createTransport: async () => makeFakeTransport([]).transport,
    pairing: {
      isActive: () => pairingActive,
      tryMatch: async (evt) => evt.text === 'ORCA-9X2K'
    }
  })

  const acked: string[] = []
  const controls = {
    ack: async (ids: readonly string[]) => {
      acked.push(...ids)
    },
    extendLease: async () => {}
  }

  const normalMsg = msgPayload(
    {
      chat: {
        user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
        space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
        messagePayload: {
          message: { name: 'spaces/DM1/messages/M1', sender: { name: 'users/1', type: 'HUMAN' }, text: 'hello while paused' }
        }
      }
    },
    'pm-paused-1',
    'ack-paused-1'
  )

  // Pairing cancelled/expired (inactive) while paused -> message MUST NOT be ACKed.
  await engine.handleBatch('c1', [normalMsg], controls)
  assert.deepEqual(acked, [])

  // Pairing active while paused: non-matching message stays un-ACKed, matching code IS ACKed.
  pairingActive = true
  const pairMsg = msgPayload(
    {
      chat: {
        user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
        space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
        messagePayload: {
          message: { name: 'spaces/DM1/messages/M2', sender: { name: 'users/1', type: 'HUMAN' }, text: 'ORCA-9X2K' }
        }
      }
    },
    'pm-paused-pair',
    'ack-paused-pair'
  )
  await engine.handleBatch('c1', [normalMsg, pairMsg], controls)
  assert.deepEqual(acked, ['ack-paused-pair'])
})

test('GCP-23: coexist route with empty allowedUsers sends no unauthorized reply', async () => {
  const store = new ConnectorStore(makeMemoryStorage())
  await store.update((s) => {
    s.connection = {
      id: 'c1',
      appDisplayName: '@OpsBot',
      projectId: 'example-gchat-project',
      projectNumber: '123456789012',
      topic: 'projects/example-gchat-project/topics/t',
      subscription: 'projects/example-gchat-project/subscriptions/s',
      authMode: 'sa-key',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@example-gchat-project.iam.gserviceaccount.com',
      operatorAccount: null,
      hostMachineLabel: 'this Mac',
      desiredState: 'running',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    }
    s.routes = [
      {
        id: 'r-coexist',
        connectionId: 'c1',
        mode: 'space',
        spaceName: 'spaces/COEXIST',
        spaceLabel: 'Coexist Space',
        botId: 'b1',
        botName: 'OpsBot',
        environment: null,
        hostLabel: 'Local',
        hostOnline: true,
        allowedUsers: []
      },
      {
        id: 'r-paired',
        connectionId: 'c1',
        mode: 'space',
        spaceName: 'spaces/PAIRED',
        spaceLabel: 'Paired Space',
        botId: 'b1',
        botName: 'OpsBot',
        environment: null,
        hostLabel: 'Local',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'owner@example.com', isOwner: true }]
      }
    ]
  })

  const fake = makeFakeTransport([])
  const engine = new ConnectorEngine({
    store,
    bridge: {} as unknown as OrcaBridge,
    createPubSubClient: async () => ({}) as PubSubClient,
    createTransport: async () => fake.transport
  })

  const controls = { ack: async () => {}, extendLease: async () => {} }
  const mentionIn = (spaceName: string, id: string) =>
    msgPayload(
      {
        chat: {
          user: { name: 'users/99', displayName: 'Teammate', type: 'HUMAN' },
          space: { name: spaceName, type: 'SPACE' },
          messagePayload: {
            message: {
              name: `${spaceName}/messages/${id}`,
              thread: { name: `${spaceName}/threads/T1` },
              sender: { name: 'users/99', type: 'HUMAN' },
              text: '@OpsBot help',
              argumentText: ' help',
              annotations: [{ type: 'USER_MENTION', userMention: { user: { type: 'BOT' } } }]
            }
          }
        }
      },
      `pm-${id}`,
      `ack-${id}`
    )

  await engine.handleBatch('c1', [mentionIn('spaces/COEXIST', '1')], controls)
  assert.equal(fake.created.length, 0)

  // Paired Space with non-empty allowedUsers still notifies unauthorized sender.
  await engine.handleBatch('c1', [mentionIn('spaces/PAIRED', '2')], controls)
  assert.equal(fake.created.length, 1)
  assert.ok(fake.created[0].body.text?.includes('not authorized'))
})

test('GCP-38: engine separates DM check failure from non-bot DM, retries staged placeholders, and fails permanent 403/404 turns', async () => {
  const store = new ConnectorStore(makeMemoryStorage())
  await store.update((s) => {
    s.connection = {
      id: 'c1',
      appDisplayName: '@OpsBot',
      projectId: 'example-gchat-project',
      projectNumber: '123456789012',
      topic: 'projects/example-gchat-project/topics/t',
      subscription: 'projects/example-gchat-project/subscriptions/s',
      authMode: 'keyless',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@example-gchat-project.iam.gserviceaccount.com',
      operatorAccount: 'owner@example.com',
      hostMachineLabel: 'this Mac',
      desiredState: 'running',
      lastPullAt: null,
      lastEventAt: null,
      totalTurnsCompleted: 0,
      proactiveReady: true
    }
    s.routes = [
      {
        id: 'r-dm',
        connectionId: 'c1',
        mode: 'dm',
        spaceName: 'spaces/DM_CHECK',
        spaceLabel: 'DM',
        botId: 'b1',
        botName: 'OpsBot',
        environment: null,
        hostLabel: 'Local',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'owner@example.com', isOwner: true }]
      }
    ]
  })

  const logs: string[] = []
  let dmMode: 'auth_fail' | 'not_dm' | 'ok' = 'auth_fail'
  let placeholderMode: 'transient_fail' | 'perm_403' | 'ok' = 'transient_fail'
  const seenPlaceholderReqIds: string[] = []

  const transport: TransportAdapter = {
    createMessage: async (spaceName, body, opts) => {
      if (opts?.requestId) seenPlaceholderReqIds.push(opts.requestId)
      if (placeholderMode === 'transient_fail') {
        throw new AuthError('reauth_required', 'session expired', 401)
      }
      if (placeholderMode === 'perm_403') {
        throw new ChatApiError(403, 'app removed from space')
      }
      return { name: `${spaceName}/messages/PH_OK`, threadName: null, text: body.text ?? '' }
    },
    patchMessage: async (name, body) => ({ name, threadName: null, text: body.text ?? '' }),
    getSpace: async (spaceName) => {
      if (dmMode === 'auth_fail') {
        throw new AuthError('reauth_required', 'Google Cloud session expired', 401)
      }
      return {
        name: spaceName,
        displayName: 'DM',
        spaceType: 'DIRECT_MESSAGE',
        singleUserBotDm: dmMode === 'ok'
      }
    },
    findDirectMessage: async () => null,
    postChunked: async (params) => {
      await params.onChunkDone?.(0, params.placeholderMessageName ?? 'spaces/DM_CHECK/messages/R1')
      return { threadName: null, messageNames: ['spaces/DM_CHECK/messages/R1'] }
    }
  }

  const engine = new ConnectorEngine({
    store,
    bridge: {
      launchBotChat: async () => ({ sessionId: 'chat-dm', requestId: null, folderId: 'folder:1' }),
      sendToBotChat: async () => ({
        requestId: 'req-dm',
        preSendBoundary: { count: 0, lastTextHash: null, limited: false, tailFingerprints: [] }
      }),
      waitForTurn: async () => ({ status: 'done', turn: 'own', outcome: 'success' }),
      readBotReply: async () => ({ status: 'ok', text: 'Recovered reply', noReply: false })
    } as unknown as OrcaBridge,
    createPubSubClient: async () => ({}) as PubSubClient,
    createTransport: async () => transport,
    onLog: (m) => logs.push(m)
  })

  const acked: string[] = []
  const controls = {
    ack: async (ids: readonly string[]) => {
      acked.push(...ids)
    },
    extendLease: async () => {}
  }

  const dmWithoutFlag = (id: string, text: string) =>
    msgPayload(
      {
        chat: {
          user: { name: 'users/1', displayName: 'Owner', type: 'HUMAN' },
          space: { name: 'spaces/DM_CHECK', type: 'DIRECT_MESSAGE' },
          messagePayload: {
            message: { name: `spaces/DM_CHECK/messages/${id}`, sender: { name: 'users/1', type: 'HUMAN' }, text }
          }
        }
      },
      `pm-${id}`,
      `ack-${id}`
    )

  // 1. DM check auth failure -> NOT ACKed and logged.
  await engine.handleBatch('c1', [dmWithoutFlag('M_AUTH', 'hello')], controls)
  assert.deepEqual(acked, [])
  assert.ok(logs.some((l) => l.includes('dm verification failed')))

  // 2. Confirmed non-bot DM -> ACKed and ignored without staging.
  dmMode = 'not_dm'
  await engine.handleBatch('c1', [dmWithoutFlag('M_NOT_DM', 'group dm')], controls)
  assert.deepEqual(acked, ['ack-M_NOT_DM'])
  assert.equal(Object.keys((await store.load()).dedupJournal).length, 0)

  // 3. Verified DM with transient placeholder error -> stays staged with saved placeholderRequestId, then recovers on retry!
  await store.update((s) => {
    s.dedupJournal.d_retry = {
      dedupKey: 'd_retry',
      connectionId: 'c1',
      routeId: 'r-dm',
      conversationKey: 'conv-retry',
      spaceName: 'spaces/DM_CHECK',
      threadName: null,
      senderId: 'users/1',
      senderName: 'Owner',
      userText: 'retry me',
      turnToken: 't-r1',
      stage: 'staged',
      updatedAt: Date.now()
    }
  })
  await engine.recoverIncompleteTurns('c1')
  await new Promise((r) => setTimeout(r, 40))
  const afterTransient = (await store.load()).dedupJournal.d_retry
  assert.equal(afterTransient.stage, 'staged')
  assert.equal(afterTransient.placeholderRequestId, 'ph-t-r1')

  placeholderMode = 'ok'
  await engine.recoverIncompleteTurns('c1')
  await new Promise((r) => setTimeout(r, 50))
  const afterRetry = (await store.load()).dedupJournal.d_retry
  assert.equal(afterRetry.stage, 'done')
  assert.deepEqual(seenPlaceholderReqIds, ['ph-t-r1', 'ph-t-r1'])

  // 4. Permanent 403 on placeholder -> transitions to stage='failed' instead of looping forever.
  placeholderMode = 'perm_403'
  await store.update((s) => {
    s.dedupJournal.d_perm = {
      dedupKey: 'd_perm',
      connectionId: 'c1',
      routeId: 'r-dm',
      conversationKey: 'conv-perm',
      spaceName: 'spaces/DM_CHECK',
      threadName: null,
      senderId: 'users/1',
      senderName: 'Owner',
      userText: 'perm fail',
      turnToken: 't-p1',
      stage: 'staged',
      updatedAt: Date.now()
    }
  })
  await engine.recoverIncompleteTurns('c1')
  await new Promise((r) => setTimeout(r, 40))
  assert.equal((await store.load()).dedupJournal.d_perm.stage, 'failed')
})
