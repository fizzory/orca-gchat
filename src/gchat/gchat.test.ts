// Offline unit tests for Phase 1 Google Chat core modules.
import { generateKeyPairSync } from 'node:crypto'
import { assert, test } from 'orca/testing'
import {
  AuthError,
  GCHAT_SCOPE,
  KeylessImpersonationTokenProvider,
  PUBSUB_SCOPE,
  SaKeyTokenProvider,
  validateServiceAccountKeyJson
} from './auth'
import {
  buildInteractiveQuestionCard,
  buildLockedCard,
  buildReadOnlyNeedsYouCard,
  MAX_CARD_BYTES
} from './cards'
import { chunkTextForGoogleChat, MAX_GCHAT_TEXT_BYTES } from './chunker'
import { normalizeChatEvent } from './events'
import { formatForGoogleChat } from './markdown'
import { PubSubClient, PubSubPullLoop } from './pubsub'
import { GoogleChatRestTransport } from './transport'

function makeTestSaKey(tokenUri = 'https://oauth2.googleapis.com/token') {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  })
  return JSON.stringify({
    type: 'service_account',
    project_id: 'example-gchat-project',
    private_key_id: 'key-id-123',
    private_key: privateKey,
    client_email: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
    token_uri: tokenUri
  })
}

test('auth: validates SA key JSON, pins token_uri, caches RS256 token, and maps keyless reauth', async () => {
  assert.throws(
    () => validateServiceAccountKeyJson(makeTestSaKey('https://evil.example/token')),
    /token_uri/
  )
  const key = validateServiceAccountKeyJson(makeTestSaKey())
  let tokenCalls = 0
  let now = 1_000_000
  const saProvider = new SaKeyTokenProvider({
    key,
    now: () => now,
    fetchImpl: async (url, init) => {
      tokenCalls += 1
      assert.equal(url, 'https://oauth2.googleapis.com/token')
      assert.ok(String(init?.body).includes('jwt-bearer'))
      return new Response(JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: 3600 }), {
        status: 200
      })
    }
  })
  const t1 = await saProvider.getAccessToken(GCHAT_SCOPE)
  const t2 = await saProvider.getAccessToken(GCHAT_SCOPE)
  assert.equal(t1, 'tok-1')
  assert.equal(t2, 'tok-1')
  assert.equal(tokenCalls, 1)
  now += 3500 * 1000 // within 120s refresh margin
  const t3 = await saProvider.getAccessToken(GCHAT_SCOPE)
  assert.equal(t3, 'tok-2')
  assert.equal(tokenCalls, 2)

  // Keyless impersonation surfaces reauth_required cleanly.
  const reauthProvider = new KeylessImpersonationTokenProvider({
    serviceAccountEmail: key.client_email,
    projectId: key.project_id,
    getOperatorAccessToken: async () => {
      throw new Error('ERROR: Reauthentication required. Please enter your password:')
    }
  })
  let caught: AuthError | null = null
  try {
    await reauthProvider.getAccessToken(PUBSUB_SCOPE)
  } catch (err) {
    caught = err as AuthError
  }
  assert.equal(caught?.code, 'reauth_required')

  // Keyless impersonation mints scoped token with X-Goog-User-Project.
  const okKeyless = new KeylessImpersonationTokenProvider({
    serviceAccountEmail: key.client_email,
    projectId: key.project_id,
    getOperatorAccessToken: async () => 'op-tok',
    fetchImpl: async (url, init) => {
      assert.ok(url.includes(':generateAccessToken'))
      const headers = init?.headers as Record<string, string>
      assert.equal(headers['x-goog-user-project'], key.project_id)
      return new Response(
        JSON.stringify({
          accessToken: 'imp-tok',
          expireTime: new Date(Date.now() + 3600_000).toISOString()
        }),
        { status: 200 }
      )
    }
  })
  assert.equal(await okKeyless.getAccessToken(GCHAT_SCOPE), 'imp-tok')
})

test('pubsub: omits returnImmediately on pull, distinguishes consume IAM states, and stops cleanly', async () => {
  const seenBodies: Array<Record<string, unknown>> = []
  const tokenProvider = {
    getAccessToken: async () => 'tok',
    invalidate: () => {},
    getMode: () => 'keyless' as const,
    getPrincipalEmail: () => 'sa@test'
  }
  const sub = 'projects/example-gchat-project/subscriptions/orca-gchat-spike-sub'
  const client = new PubSubClient({
    tokenProvider,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      seenBodies.push(body)
      if (url.endsWith(':pull')) {
        return new Response(
          JSON.stringify({
            receivedMessages: [
              {
                ackId: 'ack-1',
                message: {
                  messageId: 'm-1',
                  publishTime: '2026-12-28T10:00:00Z',
                  data: Buffer.from(JSON.stringify({ ok: true }), 'utf8').toString('base64')
                }
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.endsWith(':testIamPermissions')) {
        return new Response(JSON.stringify({ permissions: [] }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }
  })

  const msgs = await client.pull(sub, 5)
  assert.equal('returnImmediately' in seenBodies[0], false)
  assert.equal(msgs.length, 1)
  assert.equal(msgs[0].dataText, '{"ok":true}')

  const permDenied = await client.testConsumePermission(sub)
  assert.equal(permDenied.status, 'denied')

  const missingClient = new PubSubClient({
    tokenProvider,
    fetchImpl: async () => new Response('not found', { status: 404 })
  })
  assert.equal((await missingClient.testConsumePermission(sub)).status, 'missing')

  let receivedCount = 0
  let loopRef: PubSubPullLoop | null = null
  loopRef = new PubSubPullLoop({
    client,
    subscription: sub,
    onBatch: async (batch, controls) => {
      receivedCount += batch.length
      await controls.ack(batch.map((m) => m.ackId))
      void loopRef?.stop()
    }
  })
  loopRef.start()
  await new Promise((r) => setTimeout(r, 25))
  await loopRef.stop()
  assert.ok(receivedCount >= 1)
  assert.equal(loopRef.getTelemetry().running, false)
})

test('events: allow-lists fields, strips configCompleteRedirectUri, accepts BOT-authored card clicks', () => {
  // Add-on card click where message.sender.type is BOT must still pass using chat.user.
  const addonClick = normalizeChatEvent({
    chat: {
      user: { name: 'users/12345', displayName: 'Owner', email: 'owner@example.com', type: 'HUMAN' },
      space: { name: 'spaces/S1', type: 'SPACE' },
      eventTime: '2026-12-28T10:00:00Z',
      buttonClickedPayload: {
        message: {
          name: 'spaces/S1/messages/M99',
          sender: { name: 'users/bot', type: 'BOT' },
          space: { name: 'spaces/S1', type: 'SPACE' },
          thread: { name: 'spaces/S1/threads/T1' }
        },
        action: { actionMethodName: 'gchat_card_submit' }
      }
    },
    commonEventObject: {
      invokedFunction: 'gchat_card_submit',
      parameters: { cardId: 'c1', revision: '2' },
      formInputs: { decision_0: { stringInputs: { value: ['1'] } } }
    },
    configCompleteRedirectUri: 'https://should-be-dropped.example'
  })
  assert.equal(addonClick.kind, 'card_click')
  if (addonClick.kind === 'card_click') {
    assert.equal(addonClick.actorId, 'users/12345')
    assert.equal(addonClick.parameters.cardId, 'c1')
    assert.deepEqual(addonClick.formInputs.decision_0, ['1'])
    assert.equal('configCompleteRedirectUri' in addonClick, false)
  }

  // Bot message must be ignored.
  assert.equal(
    normalizeChatEvent({
      type: 'MESSAGE',
      space: { name: 'spaces/S1', type: 'SPACE' },
      message: { name: 'spaces/S1/messages/1', sender: { name: 'users/bot', type: 'BOT' }, text: 'hi' }
    }).kind,
    'ignored'
  )

  // Contradictory space.name must be ignored.
  const contradictory = normalizeChatEvent({
    chat: {
      user: { name: 'users/123', type: 'HUMAN' },
      space: { name: 'spaces/A', type: 'SPACE' },
      messagePayload: {
        message: {
          name: 'spaces/B/messages/1',
          sender: { name: 'users/123', type: 'HUMAN' },
          space: { name: 'spaces/B', type: 'SPACE' },
          text: 'hi'
        }
      }
    }
  })
  assert.deepEqual(contradictory, { kind: 'ignored', reason: 'contradictory_space' })

  // Registered /new command payload resets DM cleanly.
  const cmd = normalizeChatEvent({
    chat: {
      user: { name: 'users/123', displayName: 'W', email: 'w@example.com', type: 'HUMAN' },
      space: { name: 'spaces/DM1', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
      appCommandPayload: {
        appCommandMetadata: { appCommandId: '1' },
        message: {
          name: 'spaces/DM1/messages/2',
          sender: { name: 'users/123', type: 'HUMAN' },
          text: '/new'
        }
      }
    }
  })
  assert.equal(cmd.kind, 'message')
  if (cmd.kind === 'message') {
    assert.equal(cmd.isResetCommand, true)
    assert.equal(cmd.singleUserBotDm, true)
  }
})

test('markdown: protects code, URLs, snake_case, and Thai across both dialects', () => {
  const input = [
    '# Status Check',
    'Service `my_service_name` and pubsub_topic with a*b_c.',
    'See [docs](https://example.com/my_path). สวัสดีครับ https://example.com/test.',
    '```sh',
    'echo **not_bold** @all',
    '```',
    '| Col | Val |',
    '| --- | --- |',
    '| cpu | 20% |'
  ].join('\n')

  const chatSyntax = formatForGoogleChat(input, 'MARKUP_SYNTAX_CHAT')
  assert.ok(chatSyntax.includes('*Status Check*'))
  assert.ok(chatSyntax.includes('`my_service_name`'))
  assert.ok(chatSyntax.includes('pubsub_topic'))
  assert.ok(chatSyntax.includes('a*b_c'))
  assert.ok(chatSyntax.includes('<https://example.com/my_path|docs>'))
  assert.ok(chatSyntax.includes('https://example.com/test.'))
  assert.ok(chatSyntax.includes('echo **not_bold** @all'))
  assert.ok(chatSyntax.includes('cpu  20%'))

  const mdSyntax = formatForGoogleChat(input, 'MARKUP_SYNTAX_MARKDOWN')
  assert.ok(mdSyntax.includes('**Status Check**'))
  assert.ok(mdSyntax.includes('[docs](https://example.com/my_path)'))
})

test('chunker: handles 31,995-byte fenced line, exact boundaries, Thai marks, and ZWJ emoji without looping', () => {
  // Exact regression test from review-w2 H17 (himmes infinite loop bug).
  const fencedLine = `\`\`\`\n${'a'.repeat(31_995)}\n\`\`\``
  const chunks = chunkTextForGoogleChat(fencedLine, MAX_GCHAT_TEXT_BYTES)
  assert.ok(chunks.length >= 2)
  for (const ch of chunks) {
    assert.ok(Buffer.byteLength(ch, 'utf8') <= MAX_GCHAT_TEXT_BYTES)
    const fences = ch.match(/^```/gm) ?? []
    assert.equal(fences.length % 2, 0)
  }

  for (const len of [31_999, 32_000, 32_001]) {
    const out = chunkTextForGoogleChat('x'.repeat(len), MAX_GCHAT_TEXT_BYTES)
    assert.equal(out.join(''), 'x'.repeat(len))
    assert.equal(out.length, len <= 32_000 ? 1 : 2)
  }

  // Thai combining marks and ZWJ family emoji stay intact across boundaries.
  const cluster = 'ผู้หญิง 👨‍👩‍👧‍👦 '
  const repeated = cluster.repeat(100)
  const smallChunks = chunkTextForGoogleChat(repeated, 120)
  assert.ok(smallChunks.length > 5)
  assert.equal(smallChunks.join(''), repeated)
  for (const ch of smallChunks) {
    assert.ok(Buffer.byteLength(ch, 'utf8') <= 120)
    assert.ok(!ch.includes('\uFFFD'))
  }
})

test('cards: builds read-only needs_you, 4-decision #99 form without preselection, and oversized fallback', () => {
  const decisions = [
    {
      question: 'Deploy strategy?',
      options: [
        { label: 'Canary', detail: '10% first', recommended: true },
        { label: 'Blue/Green' },
        { label: 'Rolling' }
      ]
    },
    {
      question: 'Alert channels?',
      multi: true,
      options: [
        { label: 'Slack', recommended: true },
        { label: 'Email' },
        { label: 'PagerDuty' }
      ]
    },
    {
      question: 'Run smoke tests?',
      options: [{ label: 'Yes', recommended: true }, { label: 'Skip' }]
    },
    {
      question: 'Notes?',
      options: []
    }
  ]

  const ro = buildReadOnlyNeedsYouCard({
    cardId: 'item-99',
    itemNumber: 99,
    title: 'Release approval',
    botName: 'DocsBot',
    hostLabel: 'Local',
    decisions
  })
  const roJson = JSON.stringify(ro)
  assert.ok(roJson.includes('Answer in Orca'))
  assert.ok(!roJson.includes('buttonList'))

  const interactive = buildInteractiveQuestionCard({
    cardId: 'q-99',
    revision: 3,
    title: 'Confirm plan',
    botName: 'HelperBot',
    decisions
  })
  const intJson = JSON.stringify(interactive)
  assert.ok(intJson.includes('Submit 4 answers'))
  assert.ok(intJson.includes('(Recommended)'))
  assert.ok(!intJson.includes('"selected":true'))
  assert.ok(Buffer.byteLength(intJson, 'utf8') <= MAX_CARD_BYTES)

  const huge = buildLockedCard({
    cardId: 'huge',
    title: 'Huge',
    botName: 'HelperBot',
    status: 'sent_to_bot',
    summaryLines: Array.from({ length: 50 }, () => 'x'.repeat(500))
  })
  assert.ok(Buffer.byteLength(JSON.stringify(huge), 'utf8') <= MAX_CARD_BYTES)
})

test('transport: omits messageReplyOption on bare create, retries 429, paces Space writes, patches placeholder', async () => {
  const calls: Array<{ url: string; method: string; body: Record<string, unknown>; time: number }> = []
  let now = 10_000
  let rateLimitedOnce = false
  const sleeps: number[] = []
  const transport = new GoogleChatRestTransport({
    tokenProvider: {
      getAccessToken: async () => 'tok',
      invalidate: () => {},
      getMode: () => 'sa-key',
      getPrincipalEmail: () => 'sa@test'
    },
    minSpaceWriteIntervalMs: 1_050,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms)
      now += ms
    },
    fetchImpl: async (url, init) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      calls.push({ url, method: init?.method ?? 'GET', body, time: now })
      if (!rateLimitedOnce && url.includes('/messages') && init?.method === 'POST') {
        rateLimitedOnce = true
        return new Response('rate limit', { status: 429, headers: { 'retry-after': '1' } })
      }
      return new Response(
        JSON.stringify({
          name: 'spaces/S1/messages/M1',
          thread: { name: 'spaces/S1/threads/T1' },
          text: String(body.text ?? '')
        }),
        { status: 200 }
      )
    }
  })

  await transport.createMessage('spaces/S1', { text: 'hello' }, { requestId: 'req-1' })
  assert.ok(!calls[0].url.includes('messageReplyOption'))
  assert.ok(!('markupSyntax' in calls[0].body))
  assert.ok(calls[0].url.includes('requestId=req-1'))
  assert.equal(calls.length, 2) // 429 retried

  const posted = await transport.postChunked({
    spaceName: 'spaces/S1',
    threadName: 'spaces/S1/threads/T1',
    chunks: ['short answer'],
    placeholderMessageName: 'spaces/S1/messages/P1',
    chunkRequestIds: ['c-0']
  })
  assert.equal(posted.messageNames[0], 'spaces/S1/messages/M1')
  assert.ok(calls[calls.length - 1].url.includes('updateMask=text'))
  assert.ok(sleeps.some((ms) => ms >= 1_000))

  // Flat multi-chunk DM posts omit thread and messageReplyOption on EVERY chunk.
  const callsBeforeFlat = calls.length
  const flatPosted = await transport.postChunked({
    spaceName: 'spaces/DM1',
    threadName: 'spaces/DM1/threads/IGNORED',
    replyOption: 'REPLY_MESSAGE_OR_FAIL',
    flat: true,
    chunks: ['chunk one', 'chunk two'],
    chunkRequestIds: ['flat-0', 'flat-1']
  })
  const flatCalls = calls.slice(callsBeforeFlat)
  assert.equal(flatCalls.length, 2)
  assert.equal(flatPosted.threadName, null)
  for (const call of flatCalls) {
    assert.ok(!call.url.includes('messageReplyOption'))
    assert.ok(!('thread' in call.body))
  }
})

test('cards P1 #6: buildReadOnlyNeedsYouCard renders HTML-escaped plain questionText when decisions are empty', () => {
  const card = buildReadOnlyNeedsYouCard({
    cardId: 'ny-plain',
    itemNumber: 12,
    title: 'Migration check',
    botName: 'OpsBot',
    hostLabel: 'infra-box',
    decisions: [],
    questionText: 'Deploy <prod> & verify?'
  })
  const json = JSON.stringify(card)
  assert.ok(json.includes('Deploy &lt;prod&gt; &amp; verify?'))
  assert.ok(json.includes('Answer in Orca'))
  assert.ok(!json.includes('buttonList'))
})

test('transport P2: paces 429 retry with Retry-After: 0 through SpaceWritePacer', async () => {
  const callTimes: number[] = []
  let now = 10_000
  let first = true
  const transport = new GoogleChatRestTransport({
    tokenProvider: {
      getAccessToken: async () => 'tok',
      invalidate: () => {},
      getMode: () => 'sa-key',
      getPrincipalEmail: () => 'sa@test'
    },
    minSpaceWriteIntervalMs: 1_050,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    },
    fetchImpl: async () => {
      callTimes.push(now)
      if (first) {
        first = false
        return new Response('rate limit', { status: 429, headers: { 'retry-after': '0' } })
      }
      return new Response(
        JSON.stringify({ name: 'spaces/S1/messages/M1', thread: null, text: 'ok' }),
        { status: 200 }
      )
    }
  })

  await transport.createMessage('spaces/S1', { text: 'paced retry' })
  assert.equal(callTimes.length, 2)
  assert.equal(callTimes[0], 10_000)
  assert.equal(callTimes[1], 11_050)
})
