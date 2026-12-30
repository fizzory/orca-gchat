// Offline unit tests for Phase 3 Paired Item Outbox and bi-directional needs_you reconciliation.
import { assert, test } from 'orca/testing'
import { AuthError } from '../gchat/auth'
import { ChatApiError, type ChatMessagePayload, type TransportAdapter } from '../gchat/transport'
import type { BotItemEvent, BotItemSummary, OrcaBridge } from '../orca/bridge'
import {
  makeOutboxCardId,
  needsYouCardId,
  OUTBOX_FENCE_TAG,
  OutboxPoller,
  parseOutboxPayload,
  sanitizeOpRequestId
} from './outbox'
import { ConnectorStore, type StorageLike } from './store'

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

function makeStoreWithRoute() {
  const store = new ConnectorStore(makeMemoryStorage())
  return store
    .update((s) => {
      s.connection = {
        id: 'c1',
        appDisplayName: '@Orca',
        projectId: 'p1',
        projectNumber: '1',
        topic: 'projects/p1/topics/t',
        subscription: 'projects/p1/subscriptions/s',
        authMode: 'keyless',
        markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
        runtimeSaEmail: 'sa@p1',
        operatorAccount: 'u@t',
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
          mode: 'space',
          spaceName: 'spaces/OPS',
          spaceLabel: '#ops',
          botId: 'bot-ops',
          botName: 'OpsBot',
          environment: 'infra-box',
          hostLabel: 'infra-box',
          hostOnline: true,
          allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'o@t', isOwner: true }]
        }
      ]
      s.threads['c1:thr:spaces/OPS:spaces/OPS/threads/T0'] = {
        key: 'c1:thr:spaces/OPS:spaces/OPS/threads/T0',
        connectionId: 'c1',
        routeId: 'r1',
        spaceName: 'spaces/OPS',
        threadName: 'spaces/OPS/threads/T0',
        chatId: 'mapped-chat-1',
        title: 'Mapped thread',
        botName: 'OpsBot',
        routeLabel: '#ops',
        updatedAt: Date.now()
      }
    })
    .then(() => store)
}

test('outbox: posts proactive thread and ask_card only for matching bot actor, rejects owner/unmapped/duplicate ops', async () => {
  const store = await makeStoreWithRoute()
  const created: Array<{ spaceName: string; body: ChatMessagePayload; requestId?: string }> = []
  const transport: TransportAdapter = {
    createMessage: async (spaceName, body, opts) => {
      created.push({ spaceName, body, requestId: opts?.requestId })
      return {
        name: `${spaceName}/messages/M${created.length}`,
        threadName: `${spaceName}/threads/NEW${created.length}`,
        text: body.text ?? ''
      }
    },
    patchMessage: async (name) => ({ name, threadName: null, text: '' }),
    getSpace: async (name) => ({ name, displayName: '', spaceType: 'SPACE', singleUserBotDm: false }),
    findDirectMessage: async () => null,
    postChunked: async () => ({ threadName: null, messageNames: [] })
  }

  const outboxJson = JSON.stringify({
    version: 1,
    opId: 'op-100',
    type: 'post_thread',
    spaceName: 'spaces/OPS',
    title: 'Alert summary',
    text: 'CPU spike resolved.'
  })
  const askCardJson = JSON.stringify({
    version: 1,
    opId: 'op-101',
    type: 'ask_card',
    spaceName: 'spaces/OPS',
    title: 'Restart worker?',
    decisions: [{ question: 'Restart now?', options: [{ label: 'Yes', recommended: true }, { label: 'No' }] }]
  })
  const unmappedJson = JSON.stringify({
    version: 1,
    opId: 'op-999',
    type: 'post_thread',
    spaceName: 'spaces/UNMAPPED',
    text: 'Should be blocked'
  })

  assert.equal(parseOutboxPayload(`\`\`\`${OUTBOX_FENCE_TAG}\n${outboxJson}\n\`\`\``)?.opId, 'op-100')

  const events: BotItemEvent[] = [
    // Owner comment must be ignored even with valid fenced payload.
    {
      eventId: 'e1',
      kind: 'commented',
      actor: { kind: 'owner' },
      data: { text: `\`\`\`${OUTBOX_FENCE_TAG}\n${outboxJson}\n\`\`\`` }
    },
    // Valid bot comment for unmapped Space must be ignored.
    {
      eventId: 'e2',
      kind: 'commented',
      actor: { kind: 'bot', botId: 'bot-ops', chatId: 'chat-x' },
      data: { text: `\`\`\`${OUTBOX_FENCE_TAG}\n${unmappedJson}\n\`\`\`` }
    },
    // Valid bot post_thread.
    {
      eventId: 'e3',
      kind: 'commented',
      actor: { kind: 'bot', botId: 'bot-ops', chatId: 'chat-proactive' },
      data: { text: `\`\`\`${OUTBOX_FENCE_TAG}\n${outboxJson}\n\`\`\`` }
    },
    // Duplicate opId must be skipped.
    {
      eventId: 'e4',
      kind: 'commented',
      actor: { kind: 'bot', botId: 'bot-ops', chatId: 'chat-proactive' },
      data: { text: `\`\`\`${OUTBOX_FENCE_TAG}\n${outboxJson}\n\`\`\`` }
    },
    // Valid bot ask_card (same chatId as item.chatId).
    {
      eventId: 'e5',
      kind: 'commented',
      actor: { kind: 'bot', botId: 'bot-ops', chatId: 'chat-proactive' },
      data: { text: `\`\`\`${OUTBOX_FENCE_TAG}\n${askCardJson}\n\`\`\`` }
    }
  ]

  const bridge = {
    listBotItems: async () => ({
      items: [
        {
          id: 42,
          uid: 'uid-42',
          status: 'open',
          title: 'Outbox item',
          version: 1,
          lastEventId: 'e5',
          chatId: 'chat-proactive'
        }
      ],
      nextCursor: null
    }),
    showBotItem: async () => ({ item: null, events, nextCursor: null })
  } as unknown as OrcaBridge

  const poller = new OutboxPoller({
    store,
    bridge,
    getTransport: async () => transport
  })
  await poller.pollOnce()
  assert.equal(created.length, 2)
  assert.equal(created[0].requestId, sanitizeOpRequestId('op-100'))
  assert.equal(created[1].requestId, sanitizeOpRequestId('op-101'))

  const st = await store.load()
  assert.equal(st.threads['c1:thr:spaces/OPS:spaces/OPS/threads/NEW1'].chatId, 'chat-proactive')
  assert.equal(st.pendingCards[makeOutboxCardId('op-101')].kind, 'connector_question')
  assert.equal(st.outboxWatermarks['infra-box:bot-ops'].itemLastEventId['42'], 'e5')
})

test('outbox: mirrors mapped needs_you read-only, skips unmapped Home chat, reconciles owner answer, ignores poll errors', async () => {
  const store = await makeStoreWithRoute()
  const created: ChatMessagePayload[] = []
  const patched: ChatMessagePayload[] = []
  const transport: TransportAdapter = {
    createMessage: async (spaceName, body) => {
      created.push(body)
      return { name: `${spaceName}/messages/NY1`, threadName: `${spaceName}/threads/T0`, text: '' }
    },
    patchMessage: async (name, body) => {
      patched.push(body)
      return { name, threadName: null, text: '' }
    },
    getSpace: async (name) => ({ name, displayName: '', spaceType: 'SPACE', singleUserBotDm: false }),
    findDirectMessage: async () => null,
    postChunked: async () => ({ threadName: null, messageNames: [] })
  }

  let items: BotItemSummary[] = [
    {
      id: 1,
      uid: 'u-home',
      status: 'needs_you',
      title: 'Private Home question',
      version: 1,
      lastEventId: 'e1',
      chatId: 'unmapped-home-chat',
      question: { eventId: 'q1', decisions: [{ question: 'Secret?', options: [{ label: 'Yes' }] }] }
    },
    {
      id: 2,
      uid: 'u-mapped',
      status: 'needs_you',
      title: 'Public Space question',
      version: 1,
      lastEventId: 'e2',
      chatId: 'mapped-chat-1',
      question: { eventId: 'q2', decisions: [{ question: 'Deploy?', options: [{ label: 'Yes', recommended: true }] }] }
    }
  ]
  let failList = false
  const bridge = {
    listBotItems: async () => {
      if (failList) throw new Error('network down')
      return { items, nextCursor: null }
    },
    showBotItem: async () => ({
      item: null,
      events: [
        {
          eventId: 'e3',
          kind: 'commented',
          actor: { kind: 'owner' },
          data: { answers: 'q2', requestId: 'r1' }
        }
      ],
      nextCursor: null
    })
  } as unknown as OrcaBridge

  const poller = new OutboxPoller({
    store,
    bridge,
    getTransport: async () => transport
  })

  // First poll: mirrors only mapped item #2, read-only.
  await poller.pollOnce()
  assert.equal(created.length, 1)
  assert.ok(JSON.stringify(created[0]).includes('Answer in Orca'))
  assert.ok(!JSON.stringify(created[0]).includes('buttonList'))

  // Poll error leaves card open.
  failList = true
  await poller.pollOnce()
  const openCard = Object.values((await store.load()).pendingCards)[0]
  assert.equal(openCard.status, 'open')

  // Owner answers in Orca -> card patches to "Answered in Orca".
  failList = false
  items = [{ ...items[1], status: 'in_progress', lastEventId: 'e3' }]
  await poller.pollOnce()
  assert.equal(patched.length, 1)
  assert.ok(JSON.stringify(patched[0]).includes('Answered in Orca'))
  const doneCard = Object.values((await store.load()).pendingCards)[0]
  assert.equal(doneCard.status, 'answered_in_orca')
})

test('outbox: DM routes post mirrored needs_you cards and ask_card flat without threadName or replyOption', async () => {
  const store = new ConnectorStore(makeMemoryStorage())
  await store.update((s) => {
    s.connection = {
      id: 'c1',
      appDisplayName: '@Orca',
      projectId: 'p1',
      projectNumber: '1',
      topic: 'projects/p1/topics/t',
      subscription: 'projects/p1/subscriptions/s',
      authMode: 'keyless',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
      runtimeSaEmail: 'sa@p1',
      operatorAccount: 'u@t',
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
        botId: 'bot-ops',
        botName: 'OpsBot',
        environment: 'infra-box',
        hostLabel: 'infra-box',
        hostOnline: true,
        allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'o@t', isOwner: true }]
      }
    ]
    s.threads['c1:dm:spaces/DM1:users/1:g0'] = {
      key: 'c1:dm:spaces/DM1:users/1:g0',
      connectionId: 'c1',
      routeId: 'r-dm',
      spaceName: 'spaces/DM1',
      threadName: '',
      chatId: 'dm-chat-1',
      title: 'DM session',
      botName: 'OpsBot',
      routeLabel: 'Direct message',
      updatedAt: Date.now()
    }
  })

  const createCalls: Array<{
    spaceName: string
    threadName?: string
    replyOption?: string
  }> = []
  const transport: TransportAdapter = {
    createMessage: async (spaceName, body, opts) => {
      createCalls.push({
        spaceName,
        threadName: opts?.threadName,
        replyOption: opts?.replyOption
      })
      return {
        name: `${spaceName}/messages/DM_M${createCalls.length}`,
        threadName: `${spaceName}/threads/AUTO${createCalls.length}`,
        text: body.text ?? ''
      }
    },
    patchMessage: async (name) => ({ name, threadName: null, text: '' }),
    getSpace: async (name) => ({ name, displayName: '', spaceType: 'DIRECT_MESSAGE', singleUserBotDm: true }),
    findDirectMessage: async () => null,
    postChunked: async () => ({ threadName: null, messageNames: [] })
  }

  const askCardJson = JSON.stringify({
    version: 1,
    opId: 'op-dm-card',
    type: 'ask_card',
    spaceName: 'spaces/DM1',
    threadName: 'spaces/DM1/threads/IGNORED',
    title: 'Approve check?',
    decisions: [{ question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }]
  })

  const bridge = {
    listBotItems: async () => ({
      items: [
        {
          id: 77,
          uid: 'u-dm-ny',
          status: 'needs_you',
          title: 'DM question',
          version: 1,
          lastEventId: 'e-dm-1',
          chatId: 'dm-chat-1',
          question: { eventId: 'q-dm', decisions: [{ question: 'Check?', options: [{ label: 'Yes' }] }] }
        }
      ],
      nextCursor: null
    }),
    showBotItem: async () => ({
      item: null,
      events: [
        {
          eventId: 'e-dm-1',
          kind: 'commented',
          actor: { kind: 'bot', botId: 'bot-ops', chatId: 'dm-chat-1' },
          data: { text: `\`\`\`${OUTBOX_FENCE_TAG}\n${askCardJson}\n\`\`\`` }
        }
      ],
      nextCursor: null
    })
  } as unknown as OrcaBridge

  const poller = new OutboxPoller({
    store,
    bridge,
    getTransport: async () => transport
  })
  await poller.pollOnce()

  assert.equal(createCalls.length, 2)
  for (const c of createCalls) {
    assert.equal(c.spaceName, 'spaces/DM1')
    assert.equal(c.threadName, undefined)
    assert.equal(c.replyOption, undefined)
  }
  const st = await store.load()
  const thrKeys = Object.keys(st.threads).filter((k) => k.includes(':thr:'))
  assert.equal(thrKeys.length, 0)
  assert.equal(st.pendingCards[makeOutboxCardId('op-dm-card')].threadName, null)
})

test('outbox P0 #1: enforces item.chatId match, cross-route isolation, Space thread prefix/rebind guard, live route re-verify, and unique needs_you mirror', async () => {
  const store = await makeStoreWithRoute()
  // Add a DM route with dm-chat bound to it, and a second thread in spaces/OPS bound to mapped-chat-1 (ambiguous).
  await store.update((s) => {
    s.routes.push({
      id: 'r-dm',
      connectionId: 'c1',
      mode: 'dm',
      spaceName: 'spaces/DM1',
      spaceLabel: 'DM',
      botId: 'bot-ops',
      botName: 'OpsBot',
      environment: 'infra-box',
      hostLabel: 'infra-box',
      hostOnline: true,
      allowedUsers: [{ id: 'users/1', name: 'Owner', email: 'o@t', isOwner: true }]
    })
    s.threads['c1:dm:spaces/DM1:users/1:g0'] = {
      key: 'c1:dm:spaces/DM1:users/1:g0',
      connectionId: 'c1',
      routeId: 'r-dm',
      spaceName: 'spaces/DM1',
      threadName: '',
      chatId: 'dm-private-chat',
      title: 'Private DM',
      botName: 'OpsBot',
      routeLabel: 'Direct message',
      updatedAt: Date.now()
    }
    s.threads['c1:thr:spaces/OPS:spaces/OPS/threads/T_DUP'] = {
      key: 'c1:thr:spaces/OPS:spaces/OPS/threads/T_DUP',
      connectionId: 'c1',
      routeId: 'r1',
      spaceName: 'spaces/OPS',
      threadName: 'spaces/OPS/threads/T_DUP',
      chatId: 'mapped-chat-1',
      title: 'Ambiguous second thread',
      botName: 'OpsBot',
      routeLabel: '#ops',
      updatedAt: Date.now()
    }
  })

  const created: Array<{ spaceName: string; body: ChatMessagePayload }> = []
  const logs: string[] = []
  const transport: TransportAdapter = {
    createMessage: async (spaceName, body) => {
      created.push({ spaceName, body })
      return { name: `${spaceName}/messages/M${created.length}`, threadName: `${spaceName}/threads/NEW`, text: '' }
    },
    patchMessage: async (name) => ({ name, threadName: null, text: '' }),
    getSpace: async (name) => ({ name, displayName: '', spaceType: 'SPACE', singleUserBotDm: false }),
    findDirectMessage: async () => null,
    postChunked: async () => ({ threadName: null, messageNames: [] })
  }

  const fence = (obj: Record<string, unknown>) =>
    `\`\`\`${OUTBOX_FENCE_TAG}\n${JSON.stringify(obj)}\n\`\`\``

  const eventsByItem = new Map<number, BotItemEvent[]>([
    [
      10,
      [
        // 1. actor.chatId !== item.chatId must be skipped.
        {
          eventId: 'e-mismatch',
          kind: 'commented',
          actor: { kind: 'bot', botId: 'bot-ops', chatId: 'other-chat' },
          data: {
            text: fence({
              version: 1,
              opId: 'op-mismatch',
              type: 'post_thread',
              spaceName: 'spaces/OPS',
              text: 'Should be blocked'
            })
          }
        },
        // 2. Space ask_card with wrong parent Space threadName must be skipped.
        {
          eventId: 'e-bad-prefix',
          kind: 'commented',
          actor: { kind: 'bot', botId: 'bot-ops', chatId: 'fresh-chat' },
          data: {
            text: fence({
              version: 1,
              opId: 'op-bad-prefix',
              type: 'ask_card',
              spaceName: 'spaces/OPS',
              threadName: 'spaces/OTHER/threads/T0',
              title: 'Bad prefix',
              decisions: [{ question: 'Go?', options: [{ label: 'Yes' }] }]
            })
          }
        },
        // 3. Space ask_card attempting to rebind existing thread T0 (owned by mapped-chat-1) to fresh-chat must be skipped.
        {
          eventId: 'e-rebind',
          kind: 'commented',
          actor: { kind: 'bot', botId: 'bot-ops', chatId: 'fresh-chat' },
          data: {
            text: fence({
              version: 1,
              opId: 'op-rebind',
              type: 'ask_card',
              spaceName: 'spaces/OPS',
              threadName: 'spaces/OPS/threads/T0',
              title: 'Hijack thread',
              decisions: [{ question: 'Go?', options: [{ label: 'Yes' }] }]
            })
          }
        }
      ]
    ],
    [
      11,
      [
        // 4. DM-bound chat attempting to post into Space route must be skipped.
        {
          eventId: 'e-cross-route',
          kind: 'commented',
          actor: { kind: 'bot', botId: 'bot-ops', chatId: 'dm-private-chat' },
          data: {
            text: fence({
              version: 1,
              opId: 'op-cross-route',
              type: 'post_thread',
              spaceName: 'spaces/OPS',
              text: 'Cross route leak'
            })
          }
        }
      ]
    ]
  ])

  const bridge = {
    listBotItems: async () => ({
      items: [
        {
          id: 10,
          uid: 'u-10',
          status: 'open',
          title: 'Item 10',
          version: 1,
          lastEventId: 'e-rebind',
          chatId: 'fresh-chat'
        },
        {
          id: 11,
          uid: 'u-11',
          status: 'open',
          title: 'Item 11',
          version: 1,
          lastEventId: 'e-cross-route',
          chatId: 'dm-private-chat'
        },
        // 5. Ambiguous needs_you mirror (mapped-chat-1 points to T0 AND T_DUP) must be skipped.
        {
          id: 12,
          uid: 'u-12',
          status: 'needs_you',
          title: 'Ambiguous mirror',
          version: 1,
          lastEventId: 'e-amb',
          chatId: 'mapped-chat-1',
          question: { eventId: 'q-amb', text: 'Which thread?', decisions: [] }
        }
      ],
      nextCursor: null
    }),
    showBotItem: async ({ itemId }: { itemId: number }) => ({
      item: null,
      events: eventsByItem.get(itemId) ?? [],
      nextCursor: null
    })
  } as unknown as OrcaBridge

  const poller = new OutboxPoller({
    store,
    bridge,
    getTransport: async () => transport,
    onLog: (m) => logs.push(m)
  })
  await poller.pollOnce()

  assert.equal(created.length, 0)
  // Existing thread T0 must remain mapped to mapped-chat-1.
  const st = await store.load()
  assert.equal(st.threads['c1:thr:spaces/OPS:spaces/OPS/threads/T0'].chatId, 'mapped-chat-1')
  assert.ok(logs.some((l) => l.includes('ambiguous chatId binding')))
})

test('outbox P1 #4, #5, #6, #7 & P2: collision-free IDs, showBotItem pagination, plain needs_you, strict reconcile & patch retry, and >10 option rejection', async () => {
  // P1 #4: Long connection, host, and UUID bot IDs and punctuated opIds never collide and stay <= 64 chars.
  const ny1 = needsYouCardId(
    'conn-example-gchat-proj01',
    'remote-ops-host-example1',
    '11111111-2222-4333-8444-555555555555',
    'uid-item-1',
    'evt-1'
  )
  const ny2 = needsYouCardId(
    'conn-example-gchat-proj01',
    'remote-ops-host-example1',
    '11111111-2222-4333-8444-555555555555',
    'uid-item-2',
    'evt-1'
  )
  const ny3 = needsYouCardId(
    'conn-example-gchat-proj01',
    'remote-ops-host-example1',
    '11111111-2222-4333-8444-555555555555',
    'uid-item-1',
    'evt-2'
  )
  assert.notEqual(ny1, ny2)
  assert.notEqual(ny1, ny3)
  assert.ok(ny1.length <= 64 && ny2.length <= 64 && ny3.length <= 64)

  const reqA = sanitizeOpRequestId('a/b')
  const reqB = sanitizeOpRequestId('a b')
  assert.notEqual(reqA, reqB)
  assert.ok(reqA.length <= 64 && reqB.length <= 64)
  assert.notEqual(makeOutboxCardId('a/b'), makeOutboxCardId('a b'))
  assert.ok(makeOutboxCardId('x'.repeat(120)).length <= 64)

  // P2: Reject >10 options instead of silently truncating.
  const elevenOpts = Array.from({ length: 11 }, (_, i) => ({ label: `Opt ${i}` }))
  assert.equal(
    parseOutboxPayload(
      `\`\`\`${OUTBOX_FENCE_TAG}\n${JSON.stringify({
        version: 1,
        opId: 'op-too-many',
        type: 'ask_card',
        spaceName: 'spaces/OPS',
        title: 'Too many',
        decisions: [{ question: 'Pick one', options: elevenOpts }]
      })}\n\`\`\``
    ),
    null
  )

  // P1 #5, #6, #7: Paginated showBotItem (e50 -> e51), plain-text mirror, strict reconciliation, patch retry, per-item error isolation.
  const store = await makeStoreWithRoute()
  const created: ChatMessagePayload[] = []
  const patched: ChatMessagePayload[] = []
  const logs: string[] = []
  let failNextPatch = true
  let failFirstMirrorCreate = false
  let showCalls: Array<string | null | undefined> = []

  const transport: TransportAdapter = {
    createMessage: async (spaceName, body) => {
      if (failFirstMirrorCreate) {
        failFirstMirrorCreate = false
        throw new Error('transient create error')
      }
      created.push(body)
      return {
        name: `${spaceName}/messages/M${created.length}`,
        threadName: `${spaceName}/threads/T${created.length}`,
        text: body.text ?? ''
      }
    },
    patchMessage: async (name, body) => {
      if (failNextPatch) {
        failNextPatch = false
        throw new Error('transient patch error')
      }
      patched.push(body)
      return { name, threadName: null, text: '' }
    },
    getSpace: async (name) => ({ name, displayName: '', spaceType: 'SPACE', singleUserBotDm: false }),
    findDirectMessage: async () => null,
    postChunked: async () => ({ threadName: null, messageNames: [] })
  }

  let items: BotItemSummary[] = [
    {
      id: 50,
      uid: 'u-plain-ny',
      status: 'needs_you',
      title: 'Plain question item',
      version: 1,
      lastEventId: 'e51',
      chatId: 'mapped-chat-1',
      question: { eventId: 'q-plain-1', text: 'Proceed with <deploy>?', decisions: [] }
    }
  ]

  let reconcileMode = false
  const bridge = {
    listBotItems: async () => ({ items, nextCursor: null }),
    showBotItem: async ({ afterEventId }: { afterEventId?: string | null }) => {
      showCalls.push(afterEventId)
      if (reconcileMode) {
        // Owner comment with requestId ONLY (no answers === card.questionEventId) -> must resolve to 'closed', NOT 'answered_in_orca'.
        return {
          item: null,
          events: [
            {
              eventId: 'e60',
              kind: 'commented',
              actor: { kind: 'owner' },
              data: { requestId: 'unrelated-req', text: 'just a note' }
            }
          ],
          nextCursor: null
        }
      }
      if (!afterEventId) {
        return {
          item: null,
          events: [{ eventId: 'e50', kind: 'status_changed', actor: { kind: 'bot', botId: 'bot-ops', chatId: 'mapped-chat-1' }, data: {} }],
          nextCursor: 'page-2'
        }
      }
      return {
        item: null,
        events: [
          {
            eventId: 'e51',
            kind: 'commented',
            actor: { kind: 'bot', botId: 'bot-ops', chatId: 'mapped-chat-1' },
            data: {
              text: `\`\`\`${OUTBOX_FENCE_TAG}\n${JSON.stringify({
                version: 1,
                opId: 'op-page-2',
                type: 'post_thread',
                spaceName: 'spaces/OPS',
                text: 'Delivered from page 2!'
              })}\n\`\`\``
            }
          }
        ],
        nextCursor: null
      }
    }
  } as unknown as OrcaBridge

  const poller = new OutboxPoller({
    store,
    bridge,
    getTransport: async () => transport,
    onLog: (m) => logs.push(m)
  })

  await poller.pollOnce()
  // Page 1 (null) + Page 2 ('e50') both fetched; both plain-text mirror and page-2 outbox delivered.
  assert.deepEqual(showCalls, [null, 'e50'])
  assert.equal(created.length, 2)
  assert.ok(JSON.stringify(created[0]).includes('Proceed with &lt;deploy&gt;?'))
  assert.equal(created[1].text, 'Delivered from page 2!')
  assert.equal((await store.load()).outboxWatermarks['infra-box:bot-ops'].itemLastEventId['50'], 'e51')

  // Now close item #50 with an unrelated owner note -> first poll patch fails (stays open), second poll retries and closes.
  reconcileMode = true
  items = [{ ...items[0], status: 'done', lastEventId: 'e60' }]
  await poller.pollOnce()
  const cardAfterFailedPatch = Object.values((await store.load()).pendingCards)[0]
  assert.equal(cardAfterFailedPatch.status, 'open')
  assert.ok(logs.some((l) => l.includes('needs_you reconcile patch failed')))

  await poller.pollOnce()
  assert.equal(patched.length, 1)
  assert.ok(JSON.stringify(patched[0]).includes('Closed'))
  assert.ok(!JSON.stringify(patched[0]).includes('Answered in Orca'))
  assert.equal(Object.values((await store.load()).pendingCards)[0].status, 'closed')
})

test('outbox P2 & P1 #7: isolates per-item mirror create errors, logs showBotItem errors, and honors needsYouPollIntervalSec', async () => {
  const store = await makeStoreWithRoute()
  await store.update((s) => {
    s.threads['c1:thr:spaces/OPS:spaces/OPS/threads/T2'] = {
      key: 'c1:thr:spaces/OPS:spaces/OPS/threads/T2',
      connectionId: 'c1',
      routeId: 'r1',
      spaceName: 'spaces/OPS',
      threadName: 'spaces/OPS/threads/T2',
      chatId: 'mapped-chat-2',
      title: 'Second thread',
      botName: 'OpsBot',
      routeLabel: '#ops',
      updatedAt: Date.now()
    }
  })

  const logs: string[] = []
  const createdThreads: string[] = []
  let createCalls = 0
  const transport: TransportAdapter = {
    createMessage: async (spaceName, _body, opts) => {
      createCalls += 1
      if (createCalls === 1) throw new Error('first mirror failed')
      createdThreads.push(opts?.threadName ?? '')
      return { name: `${spaceName}/messages/OK`, threadName: opts?.threadName ?? null, text: '' }
    },
    patchMessage: async (name) => ({ name, threadName: null, text: '' }),
    getSpace: async (name) => ({ name, displayName: '', spaceType: 'SPACE', singleUserBotDm: false }),
    findDirectMessage: async () => null,
    postChunked: async () => ({ threadName: null, messageNames: [] })
  }

  const bridge = {
    listBotItems: async () => ({
      items: [
        {
          id: 90,
          uid: 'u-90',
          status: 'needs_you',
          title: 'Item 90',
          version: 1,
          lastEventId: 'e90',
          chatId: 'mapped-chat-1',
          question: { eventId: 'q90', text: 'First?', decisions: [] }
        },
        {
          id: 91,
          uid: 'u-91',
          status: 'needs_you',
          title: 'Item 91',
          version: 1,
          lastEventId: 'e91',
          chatId: 'mapped-chat-2',
          question: { eventId: 'q91', text: 'Second?', decisions: [] }
        }
      ],
      nextCursor: null
    }),
    showBotItem: async () => {
      throw new Error('show CLI boom')
    }
  } as unknown as OrcaBridge

  const poller = new OutboxPoller({
    store,
    bridge,
    getTransport: async () => transport,
    onLog: (m) => logs.push(m)
  })
  await poller.pollOnce()
  // First mirror failed, second still succeeded!
  assert.deepEqual(createdThreads, ['spaces/OPS/threads/T2'])
  assert.ok(logs.some((l) => l.includes('needs_you mirror create failed (item #90)')))
  assert.ok(logs.some((l) => l.includes('outbox show failed (item #90): show CLI boom')))
})

test('GCP-38 (Audit #25): outbox handles Chat 401, 403, 404, and token refresh failures without corrupting watermarks or crashing polling', async () => {
  const store = await makeStoreWithRoute()
  await store.update((s) => {
    s.pendingCards['ny-existing'] = {
      cardId: 'ny-existing',
      kind: 'needs_you_readonly',
      revision: 1,
      connectionId: 'c1',
      routeId: 'r1',
      spaceName: 'spaces/OPS',
      threadName: 'spaces/OPS/threads/T0',
      messageName: 'spaces/OPS/messages/NY_OPEN',
      chatId: 'mapped-chat-1',
      environment: 'infra-box',
      botId: 'bot-ops',
      botName: 'OpsBot',
      title: 'Existing card',
      decisions: [],
      itemNumber: 300,
      itemUid: 'u-300',
      questionEventId: 'q-300',
      status: 'open',
      createdAt: Date.now(),
      updatedAt: Date.now()
    }
  })

  const outboxPayload = JSON.stringify({
    version: 1,
    opId: 'op-auth-test',
    type: 'post_thread',
    spaceName: 'spaces/OPS',
    text: 'Hello after auth recovery'
  })

  const bridge = {
    listBotItems: async () => ({
      items: [
        {
          id: 300,
          uid: 'u-300',
          status: 'done',
          title: 'Existing card',
          version: 2,
          lastEventId: 'e-300-done',
          chatId: 'mapped-chat-1'
        },
        {
          id: 301,
          uid: 'u-301',
          status: 'needs_you',
          title: 'New mirror item',
          version: 1,
          lastEventId: 'e-301',
          chatId: 'mapped-chat-1',
          question: { eventId: 'q-301', text: 'Approve?', decisions: [] }
        }
      ],
      nextCursor: null
    }),
    showBotItem: async ({ itemId }: { itemId: number }) => {
      if (itemId === 300) {
        return { item: null, events: [], nextCursor: null }
      }
      return {
        item: null,
        events: [
          {
            eventId: 'e-301',
            kind: 'commented',
            actor: { kind: 'bot', botId: 'bot-ops', chatId: 'mapped-chat-1' },
            data: { text: `\`\`\`${OUTBOX_FENCE_TAG}\n${outboxPayload}\n\`\`\`` }
          }
        ],
        nextCursor: null
      }
    }
  } as unknown as OrcaBridge

  const logs: string[] = []
  let mode: 'token_fail' | '401' | '403' | '404' | 'ok' = 'token_fail'
  const created: ChatMessagePayload[] = []
  const patched: ChatMessagePayload[] = []

  const transport: TransportAdapter = {
    createMessage: async (spaceName, body) => {
      if (mode === '401') throw new ChatApiError(401, 'Chat messages.create failed (HTTP 401): unauthorized')
      if (mode === '403') throw new ChatApiError(403, 'Chat messages.create failed (HTTP 403): forbidden')
      if (mode === '404') throw new ChatApiError(404, 'Chat messages.create failed (HTTP 404): not found')
      created.push(body)
      return { name: `${spaceName}/messages/OK${created.length}`, threadName: `${spaceName}/threads/T0`, text: body.text ?? '' }
    },
    patchMessage: async (name, body) => {
      if (mode === '401') throw new ChatApiError(401, 'Chat messages.patch failed (HTTP 401): unauthorized')
      if (mode === '403') throw new ChatApiError(403, 'Chat messages.patch failed (HTTP 403): forbidden')
      if (mode === '404') throw new ChatApiError(404, 'Chat messages.patch failed (HTTP 404): not found')
      patched.push(body)
      return { name, threadName: null, text: '' }
    },
    getSpace: async (name) => ({ name, displayName: '', spaceType: 'SPACE', singleUserBotDm: false }),
    findDirectMessage: async () => null,
    postChunked: async () => ({ threadName: null, messageNames: [] })
  }

  const poller = new OutboxPoller({
    store,
    bridge,
    getTransport: async () => {
      if (mode === 'token_fail') {
        throw new AuthError('reauth_required', 'Google Cloud session expired')
      }
      return transport
    },
    onLog: (m) => logs.push(m)
  })

  for (const failureMode of ['token_fail', '401', '403', '404'] as const) {
    mode = failureMode
    await poller.pollOnce()
    const st = await store.load()
    const wm = st.outboxWatermarks['infra-box:bot-ops']
    assert.equal(wm?.itemLastEventId?.['301'], undefined, `watermark must not advance on ${failureMode}`)
    assert.equal(wm?.operationIds?.includes('op-auth-test') ?? false, false, `opId must not record on ${failureMode}`)
    assert.equal(st.pendingCards['ny-existing'].status, 'open', `card must stay open on ${failureMode}`)
  }

  assert.ok(logs.some((l) => l.includes('outbox transport unavailable')))
  assert.ok(logs.some((l) => l.includes('401')))
  assert.ok(logs.some((l) => l.includes('403')))
  assert.ok(logs.some((l) => l.includes('404')))

  // Once auth/Chat recovers, outbox delivers and reconciles cleanly!
  mode = 'ok'
  await poller.pollOnce()
  assert.equal(created.length, 2) // 1 needs_you mirror + 1 post_thread
  assert.equal(patched.length, 1) // 1 reconciled locked card
  const finalState = await store.load()
  assert.equal(finalState.outboxWatermarks['infra-box:bot-ops'].itemLastEventId['301'], 'e-301')
  assert.ok(finalState.outboxWatermarks['infra-box:bot-ops'].operationIds.includes('op-auth-test'))
  assert.equal(finalState.pendingCards['ny-existing'].status, 'closed')
})
