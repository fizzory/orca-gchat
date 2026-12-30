// Offline unit tests for Phase 1 Google Chat core modules.
import { generateKeyPairSync } from 'node:crypto'
import { assert, test } from 'orca/testing'
import {
  AuthError,
  fetchWithTimeout,
  GCHAT_SCOPE,
  isContextAwareAccessText,
  isReauthErrorText,
  isScopeErrorText,
  KeylessImpersonationTokenProvider,
  parseGoogleApiErrorReason,
  PUBSUB_SCOPE,
  SaKeyTokenProvider,
  validateServiceAccountKeyJson
} from './auth'
import { GcloudClient } from '../setup/gcloud'
import {
  buildInteractiveQuestionCard,
  buildLockedCard,
  buildReadOnlyNeedsYouCard,
  MAX_CARD_BYTES
} from './cards'
import { chunkTextForGoogleChat, MAX_GCHAT_TEXT_BYTES } from './chunker'
import { normalizeChatEvent } from './events'
import { formatForGoogleChat } from './markdown'
import { PubSubClient, PubSubHttpError, PubSubPullLoop } from './pubsub'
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

test('GCP-03: keyless provider wired to real GcloudClient classifies expired session as reauth_required via structured code', async () => {
  const gcloud = new GcloudClient({
    getGcloudBin: async () => '/usr/local/bin/gcloud',
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        if (args[0] === 'auth' && args[1] === 'print-access-token') {
          return {
            ok: false,
            exitCode: 1,
            stdout: '',
            stderr: 'ERROR: (gcloud.auth.print-access-token) There was a problem reauthenticating: reauth is required.'
          }
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' }
      }
    }
  })

  const provider = new KeylessImpersonationTokenProvider({
    serviceAccountEmail: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
    projectId: 'example-gchat-project',
    getOperatorAccessToken: (signal) => gcloud.getOperatorAccessToken('operator@example.com', signal)
  })

  let caught: AuthError | null = null
  try {
    await provider.getAccessToken(PUBSUB_SCOPE)
  } catch (err) {
    caught = err as AuthError
  }
  assert.ok(caught instanceof AuthError)
  assert.equal(caught?.code, 'reauth_required')

  // Structured code='reauth_required' must win even when message text contains no reauth keywords.
  const structuredOnly = new KeylessImpersonationTokenProvider({
    serviceAccountEmail: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
    projectId: 'example-gchat-project',
    getOperatorAccessToken: async () => {
      const err = new Error('neutral message without keywords') as Error & { code: string }
      err.code = 'reauth_required'
      throw err
    }
  })
  let structuredCaught: AuthError | null = null
  try {
    await structuredOnly.getAccessToken(GCHAT_SCOPE)
  } catch (err) {
    structuredCaught = err as AuthError
  }
  assert.ok(structuredCaught instanceof AuthError)
  assert.equal(structuredCaught?.code, 'reauth_required')
})

test('GCP-25, GCP-39 & GCP-44: Audit §6 reauth table, JWT iat backdate + clock hint, keyless 403 reasons, and detached concurrent abort', async () => {
  // Full Audit §6 isReauthErrorText table.
  const shouldBeReauth = [
    'Reauthentication required.',
    'Reauthentication failed. cannot prompt during non-interactive execution.',
    'invalid_grant: Bad Request',
    'invalid_grant: reauth related error (invalid_rapt)',
    'reauth related error (invalid_rapt)',
    'Token has been expired or revoked.',
    'There was a problem reauthenticating… reauth is required. Please retry your command or run: $ gcloud auth login',
    'Request had invalid authentication credentials. Expected OAuth 2 access token.',
    'UNAUTHENTICATED: missing credentials',
    'Request had insufficient authentication scopes.',
    'ERROR: account [a@example.com] does not have any valid credentials',
    'Google Cloud session expired. Sign in again to continue.'
  ]
  for (const text of shouldBeReauth) {
    assert.equal(isReauthErrorText(text), true, `Expected reauth=true for: ${text}`)
  }

  const shouldNotBeReauth = [
    'Access was blocked by Context Aware Access',
    'Denied by context-aware access policy',
    'Please run: $ gcloud auth login --cred-file=/tmp/creds.json',
    'Please run: gcloud auth activate-service-account --key-file=key.json',
    'HTTP 503 Service Unavailable'
  ]
  for (const text of shouldNotBeReauth) {
    assert.equal(isReauthErrorText(text), false, `Expected reauth=false for: ${text}`)
  }

  assert.equal(isContextAwareAccessText('Access was blocked by Context Aware Access'), true)
  assert.equal(isContextAwareAccessText('context-aware access policy'), true)
  assert.equal(isScopeErrorText('Request had insufficient authentication scopes.'), true)
  assert.equal(
    parseGoogleApiErrorReason(
      JSON.stringify({
        error: {
          code: 403,
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'USER_PROJECT_DENIED' }]
        }
      })
    ),
    'USER_PROJECT_DENIED'
  )

  // GCP-39: SaKeyTokenProvider backdates iat by 30s (keeping exp - iat === 3600) and appends clock hint on invalid_grant.
  const key = validateServiceAccountKeyJson(makeTestSaKey())
  const fixedNowMs = 1_700_000_000_000
  let capturedAssertion = ''
  const clockHintProvider = new SaKeyTokenProvider({
    key,
    now: () => fixedNowMs,
    fetchImpl: async (_url, init) => {
      const params = new URLSearchParams(String(init?.body ?? ''))
      capturedAssertion = params.get('assertion') ?? ''
      return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid JWT' }), {
        status: 400
      })
    }
  })
  let grantErr: AuthError | null = null
  try {
    await clockHintProvider.getAccessToken(GCHAT_SCOPE)
  } catch (err) {
    grantErr = err as AuthError
  }
  assert.equal(grantErr?.code, 'token_exchange_failed')
  assert.equal(grantErr?.status, 400)
  assert.ok(grantErr?.message.toLowerCase().includes('system clock'))
  const [, payloadB64] = capturedAssertion.split('.')
  const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
    iat: number
    exp: number
  }
  const expectedNowSec = Math.floor(fixedNowMs / 1000)
  assert.equal(claims.iat, expectedNowSec - 30)
  assert.equal(claims.exp - claims.iat, 3600)

  // GCP-44: Keyless 403 variants parsed from error.details[].reason.
  const make403Body = (reason: string, message = 'Forbidden') =>
    JSON.stringify({
      error: {
        code: 403,
        message,
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason }]
      }
    })

  const variants: Array<{ body: string; expectedCode: string; expectedSubstring: string }> = [
    {
      body: make403Body('SERVICE_DISABLED'),
      expectedCode: 'impersonation_denied',
      expectedSubstring: 'iamcredentials.googleapis.com'
    },
    {
      body: make403Body('USER_PROJECT_DENIED'),
      expectedCode: 'impersonation_denied',
      expectedSubstring: 'serviceusage.services.use'
    },
    {
      body: make403Body('VPC_SERVICE_CONTROLS'),
      expectedCode: 'impersonation_denied',
      expectedSubstring: 'VPC Service Controls'
    },
    {
      body: make403Body('ACCESS_TOKEN_SCOPE_INSUFFICIENT'),
      expectedCode: 'reauth_required',
      expectedSubstring: 'insufficient authentication scopes'
    },
    {
      body: JSON.stringify({ error: { code: 403, message: 'Access was blocked by Context Aware Access' } }),
      expectedCode: 'impersonation_denied',
      expectedSubstring: 'Context-Aware Access'
    }
  ]

  for (const v of variants) {
    const prov = new KeylessImpersonationTokenProvider({
      serviceAccountEmail: key.client_email,
      projectId: key.project_id,
      getOperatorAccessToken: async () => 'op-tok',
      fetchImpl: async () => new Response(v.body, { status: 403 })
    })
    let errCaught: AuthError | null = null
    try {
      await prov.getAccessToken(GCHAT_SCOPE)
    } catch (err) {
      errCaught = err as AuthError
    }
    assert.equal(errCaught?.code, v.expectedCode)
    assert.ok(
      errCaught?.message.includes(v.expectedSubstring),
      `Expected "${v.expectedSubstring}" in "${errCaught?.message}"`
    )
  }

  // GCP-39: Detached concurrent in-flight minting — aborting caller 1 does NOT poison caller 2.
  let resolveFetch!: (res: Response) => void
  let fetchCount = 0
  const sharedSa = new SaKeyTokenProvider({
    key,
    fetchImpl: async () => {
      fetchCount += 1
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve
      })
    }
  })
  const ac1 = new AbortController()
  const ac2 = new AbortController()
  const p1 = sharedSa.getAccessToken(PUBSUB_SCOPE, ac1.signal)
  const p2 = sharedSa.getAccessToken(PUBSUB_SCOPE, ac2.signal)
  ac1.abort()
  let abortErr: Error | null = null
  try {
    await p1
  } catch (err) {
    abortErr = err as Error
  }
  assert.equal(abortErr?.name, 'AbortError')
  resolveFetch(new Response(JSON.stringify({ access_token: 'shared-tok', expires_in: 3600 }), { status: 200 }))
  assert.equal(await p2, 'shared-tok')
  assert.equal(fetchCount, 1)

  // GCP-39: fetchWithTimeout aborts hanging requests after timeoutMs.
  let timeoutErr: Error | null = null
  try {
    await fetchWithTimeout(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
      'https://example.com/hang',
      { method: 'GET' },
      20
    )
  } catch (err) {
    timeoutErr = err as Error
  }
  assert.ok(timeoutErr?.message.includes('timed out'))

  // GCP-47: listSpaces is removed from GoogleChatRestTransport.
  assert.equal('listSpaces' in GoogleChatRestTransport.prototype, false)
})

test('GCP-26 & GCP-39: PubSub empty testIamPermissions message and slower 5-minute backoff on permanent auth/403 errors', async () => {
  const tokenProvider = {
    getAccessToken: async () => 'tok',
    invalidate: () => {},
    getMode: () => 'keyless' as const,
    getPrincipalEmail: () => 'sa@example.com'
  }
  const sub = 'projects/example-gchat-project/subscriptions/orca-gchat-sub'
  const emptyClient = new PubSubClient({
    tokenProvider,
    fetchImpl: async () => new Response('{}', { status: 200 })
  })
  const perm = await emptyClient.testConsumePermission(sub)
  assert.equal(perm.status, 'denied')
  assert.ok(perm.detail.toLowerCase().includes('missing/deleted'))
  assert.ok(perm.detail.includes('pubsub.subscriptions.consume'))

  // Permanent 403 / AuthError backoff ramps from 30s up to 5 minutes (300_000ms).
  const sleeps: number[] = []
  let attempts = 0
  let loopRef: PubSubPullLoop | null = null
  loopRef = new PubSubPullLoop({
    client: {
      pull: async () => {
        attempts += 1
        if (attempts <= 5) {
          throw new PubSubHttpError(403, 'forbidden')
        }
        throw new AuthError('impersonation_denied', 'denied', 403)
      },
      acknowledge: async () => {},
      modifyAckDeadline: async () => {}
    } as unknown as PubSubClient,
    subscription: sub,
    random: () => 0,
    onBatch: async () => {},
    sleep: async (ms) => {
      sleeps.push(ms)
      if (sleeps.length >= 6) {
        void loopRef?.stop()
      }
    }
  })
  loopRef.start()
  await new Promise((r) => setTimeout(r, 30))
  await loopRef.stop()
  assert.deepEqual(sleeps.slice(0, 6), [30_000, 60_000, 120_000, 240_000, 300_000, 300_000])
})
