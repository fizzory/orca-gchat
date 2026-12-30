// Offline unit tests for Phase 4 setup engine, pairing manager, Setup Profile, and himmes TOML importer.
import { generateKeyPairSync } from 'node:crypto'
import { assert, test } from 'orca/testing'
import { AuthError } from '../gchat/auth'
import type { TransportAdapter } from '../gchat/transport'
import { exportSetupProfile, parseHimmesChatToml, parseSetupProfile } from './bundle'
import {
  buildConsoleFallbackItems,
  CLASSIC_CHAT_PUBLISHER_EMAIL,
  DEFAULT_SUBSCRIPTION_ID,
  formatIamMember,
  GcloudClient,
  GcloudError,
  ProvisioningManager,
  REQUIRED_COMMON_PERMISSIONS,
  REQUIRED_KEYLESS_PERMISSIONS,
  REQUIRED_SA_KEY_PERMISSIONS
} from './gcloud'
import { generatePairingCode, PairingManager } from './pairing'

function makeTestSaKeyJson(keyId = 'k-orphan-1'): string {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  })
  return JSON.stringify({
    type: 'service_account',
    project_id: 'example-gchat-project',
    private_key_id: keyId,
    private_key: privateKey,
    client_email: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
    token_uri: 'https://oauth2.googleapis.com/token'
  })
}

const ALL_GRANTED_PERMS = [
  ...REQUIRED_COMMON_PERMISSIONS,
  ...REQUIRED_SA_KEY_PERMISSIONS,
  ...REQUIRED_KEYLESS_PERMISSIONS
]

test('gcloud: enforces non-interactive env/--quiet, --effective org policies, collision, and keyless fallback (GCP-27)', async () => {
  const seenEnvs: Array<Record<string, string | undefined> | undefined> = []
  const seenArgs: Array<readonly string[]> = []

  const gcloud = new GcloudClient({
    getGcloudBin: async () => '/opt/homebrew/bin/gcloud',
    exec: {
      exists: () => true,
      execFile: async (_bin, args, opts) => {
        seenEnvs.push(opts.env)
        seenArgs.push(args)
        const joined = args.join(' ')
        if (joined.includes('print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'op-tok\n', stderr: '' }
        }
        if (joined.includes('org-policies describe')) {
          if (joined.includes('disableServiceAccountKeyCreation')) {
            return {
              ok: true,
              exitCode: 0,
              stdout: JSON.stringify({ booleanPolicy: { enforced: true } }),
              stderr: ''
            }
          }
          if (joined.includes('disableServiceAccountCreation')) {
            return {
              ok: true,
              exitCode: 0,
              stdout: JSON.stringify({ booleanPolicy: { enforced: true } }),
              stderr: ''
            }
          }
        }
        if (joined.includes('config get-value')) {
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '[]', stderr: '' }
      }
    },
    fetchImpl: async (url) => {
      if (url.includes('cloudresourcemanager') && !url.includes('testIamPermissions')) {
        return new Response(
          JSON.stringify({
            projectNumber: '123456789012',
            name: 'Orca Bot - Example',
            lifecycleState: 'ACTIVE'
          }),
          { status: 200 }
        )
      }
      if (url.includes('testIamPermissions')) {
        return new Response(JSON.stringify({ permissions: ALL_GRANTED_PERMS }), { status: 200 })
      }
      if (url.includes('billingInfo')) {
        return new Response(JSON.stringify({ billingEnabled: false }), { status: 200 })
      }
      if (url.includes('chatAppConfig')) {
        return new Response(
          JSON.stringify({
            name: 'projects/123456789012/chatAppConfig',
            displayName: 'Orca Bot Test',
            state: 'ACTIVE',
            interactiveFeatureConfig: {
              connectionConfig: {
                cloudPubSubEndpointConfig: {
                  topic: 'projects/example-gchat-project/topics/orca-gchat-spike'
                }
              }
            }
          }),
          { status: 200 }
        )
      }
      return new Response('{}', { status: 200 })
    }
  })

  const res = await gcloud.runProjectPreflight({
    projectId: 'example-gchat-project',
    account: 'owner@example.com',
    secretsProtection: 'os-keyring'
  })

  assert.equal(seenEnvs[0]?.CLOUDSDK_CORE_DISABLE_PROMPTS, '1')
  assert.ok(seenArgs[0].includes('--quiet'))
  const orgPolicyCalls = seenArgs.filter((a) => a.join(' ').includes('org-policies describe'))
  assert.ok(orgPolicyCalls.length >= 2)
  for (const call of orgPolicyCalls) {
    assert.ok(call.includes('--effective'), 'org-policies describe must pass --effective')
  }
  assert.equal(res.preflight.state, 'collision')
  assert.equal(res.preflight.account, 'owner@example.com')
  assert.equal(res.preflight.existingApp?.displayName, 'Orca Bot Test')
  assert.equal(res.preflight.authMode, 'keyless')
  assert.equal(res.preflight.keyPolicyBlocked, true)
  assert.equal(res.preflight.saCreationBlocked, true)
  assert.equal(res.preflight.billingEnabled, false)
  assert.ok(res.preflight.workspaceNote?.includes('Google Workspace'))
})

test('provisioning: revokes orphan SA key if secrets.set fails, falls back to needs-console on 403, and includes classic publisher (GCP-19, GCP-24, GCP-46)', async () => {
  const keyJson = makeTestSaKeyJson()
  let deletedKeyId = ''
  let authzCalls = 0
  const subCreateArgs: string[][] = []
  const gcloud = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.includes('get-authorization')) {
          authzCalls += 1
          if (authzCalls === 1) return { ok: false, exitCode: 1, stdout: '', stderr: 'propagation' }
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify({
              serviceAccountEmail: 'service-123456789012@gcp-sa-gsuiteaddons.iam.gserviceaccount.com'
            }),
            stderr: ''
          }
        }
        if (joined.includes('subscriptions describe')) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'NOT_FOUND' }
        }
        if (joined.includes('subscriptions create')) {
          subCreateArgs.push([...args])
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        if (joined.includes('print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'tok', stderr: '' }
        }
        if (joined.includes('keys create -')) {
          return { ok: true, exitCode: 0, stdout: keyJson, stderr: '' }
        }
        if (joined.includes('keys delete ')) {
          deletedKeyId = args[4]
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    },
    fetchImpl: async (url, init) => {
      if (url.includes('chatAppConfig') && (init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify({ name: 'projects/123456789012/chatAppConfig' }), {
          status: 200
        })
      }
      if (url.includes('chatAppConfig') && init?.method === 'PATCH') {
        return new Response('forbidden', { status: 403 })
      }
      return new Response('{}', { status: 200 })
    }
  })

  const mgr = new ProvisioningManager(gcloud)
  const updates: Array<{ status: string; stages: string[]; consoleItems?: Array<{ value: string }> }> = []
  const storeMap = new Map<string, string>()
  let threw = false
  try {
    await mgr.run({
      jobId: 'job-1',
      projectId: 'example-gchat-project',
      projectNumber: '123456789012',
      displayName: 'Orca Test',
      account: 'owner@example.com',
      authMode: 'sa-key',
      secretsProtection: 'os-keyring',
      retryTiming: { authzAttempts: 3, authzBaseMs: 1 },
      onProgress: (j) =>
        updates.push({
          status: j.status,
          stages: j.stages.map((s) => s.label),
          consoleItems: j.consoleItems
        }),
      secrets: {
        get: async (k) => storeMap.get(k) ?? null,
        set: async (k, v) => {
          if (k.endsWith('.probe')) {
            storeMap.set(k, v)
            return
          }
          throw new Error('simulated keyring failure')
        },
        delete: async (k) => {
          storeMap.delete(k)
        }
      }
    })
  } catch {
    threw = true
  }

  assert.equal(threw, true)
  assert.equal(authzCalls, 2)
  assert.equal(subCreateArgs.length, 1)
  assert.ok(subCreateArgs[0].includes('--expiration-period=never'))
  const needsConsoleUpdate = updates.find((u) => u.status === 'needs-console')
  assert.ok(needsConsoleUpdate)
  assert.ok(
    needsConsoleUpdate!.consoleItems?.some((item) => item.value === CLASSIC_CHAT_PUBLISHER_EMAIL),
    'console fallback must include classic Chat publisher'
  )
  assert.ok(
    needsConsoleUpdate!.consoleItems?.some((item) => item.value === 'Orca Test'),
    'console fallback should use actual displayName'
  )
  assert.ok(!updates[0].stages.some((label) => /keychain/i.test(label)), 'OS-neutral stage label')
  assert.equal(deletedKeyId, 'k-orphan-1')
})

test('pairing: unambiguous code, rejects backlog & unverified DM, distinguishes auth error from non-DM (GCP-38)', async () => {
  const code = generatePairingCode()
  assert.ok(/^ORCA-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/.test(code))

  let replied = 0
  let now = 1_000_000
  let failDmCheck = false
  const observedStates: Array<{ error?: string; showTroubleshoot: boolean }> = []
  const transport: TransportAdapter = {
    createMessage: async (spaceName, body) => {
      replied += 1
      return { name: `${spaceName}/messages/ACK`, threadName: null, text: body.text ?? '' }
    },
    patchMessage: async (name) => ({ name, threadName: null, text: '' }),
    getSpace: async (name) => {
      if (failDmCheck) {
        throw new AuthError('reauth_required', 'Google Cloud session expired.')
      }
      return {
        name,
        displayName: '',
        spaceType: 'DIRECT_MESSAGE',
        singleUserBotDm: false
      }
    },
    findDirectMessage: async () => null,
    postChunked: async () => ({ threadName: null, messageNames: [] })
  }

  const pairing = new PairingManager({
    getTransport: async () => transport,
    onUpdate: (st) => {
      if (st) observedStates.push({ error: st.error, showTroubleshoot: st.showTroubleshoot })
    },
    now: () => now
  })
  const started = pairing.start({ connectionId: 'c1', mode: 'dm', targetBotId: 'b1' })

  // Backlog event before issuedAt is rejected.
  const staleMatched = await pairing.tryMatch(
    {
      kind: 'message',
      format: 'addon',
      senderId: 'users/1',
      senderName: 'Owner',
      senderEmail: 'owner@example.com',
      spaceName: 'spaces/DM1',
      spaceDisplayName: '',
      spaceType: 'DIRECT_MESSAGE',
      singleUserBotDm: true,
      threadName: null,
      messageName: 'spaces/DM1/messages/old',
      createTimeMs: now - 30_000,
      text: started.code,
      argumentText: '',
      hasBotMention: false,
      hasQuotedMessage: false,
      isResetCommand: false,
      appCommandId: null
    },
    now - 30_000
  )
  assert.equal(staleMatched, false)

  // Confirmed non-bot human-to-human DM is rejected cleanly without error.
  const h2hMatched = await pairing.tryMatch(
    {
      kind: 'message',
      format: 'addon',
      senderId: 'users/1',
      senderName: 'Owner',
      senderEmail: 'owner@example.com',
      spaceName: 'spaces/H2H',
      spaceDisplayName: '',
      spaceType: 'DIRECT_MESSAGE',
      singleUserBotDm: null,
      threadName: null,
      messageName: 'spaces/H2H/messages/1',
      createTimeMs: now,
      text: started.code,
      argumentText: '',
      hasBotMention: false,
      hasQuotedMessage: false,
      isResetCommand: false,
      appCommandId: null
    },
    now
  )
  assert.equal(h2hMatched, false)
  assert.equal(pairing.getState()?.error, undefined)

  // Auth error during DM verification records error on session and throws (so Pub/Sub does NOT ACK).
  failDmCheck = true
  let dmErr: unknown = null
  try {
    await pairing.tryMatch(
      {
        kind: 'message',
        format: 'addon',
        senderId: 'users/1',
        senderName: 'Owner',
        senderEmail: 'owner@example.com',
        spaceName: 'spaces/BOTDM',
        spaceDisplayName: '',
        spaceType: 'DIRECT_MESSAGE',
        singleUserBotDm: null,
        threadName: null,
        messageName: 'spaces/BOTDM/messages/auth-fail',
        createTimeMs: now + 100,
        text: started.code,
        argumentText: '',
        hasBotMention: false,
        hasQuotedMessage: false,
        isResetCommand: false,
        appCommandId: null
      },
      now + 100
    )
  } catch (err) {
    dmErr = err
  }
  assert.ok(dmErr instanceof AuthError)
  assert.ok(pairing.getState()?.error?.includes('Could not verify direct message'))
  assert.equal(pairing.getState()?.showTroubleshoot, true)
  assert.equal(pairing.getState()?.status, 'listening')

  // Code was NOT consumed on error; once auth recovers, fresh verified bot DM succeeds and clears error.
  failDmCheck = false
  const okMatched = await pairing.tryMatch(
    {
      kind: 'message',
      format: 'addon',
      senderId: 'users/1',
      senderName: 'Owner',
      senderEmail: 'owner@example.com',
      spaceName: 'spaces/BOTDM',
      spaceDisplayName: '',
      spaceType: 'DIRECT_MESSAGE',
      singleUserBotDm: true,
      threadName: null,
      messageName: 'spaces/BOTDM/messages/2',
      createTimeMs: now + 500,
      text: started.code,
      argumentText: '',
      hasBotMention: false,
      hasQuotedMessage: false,
      isResetCommand: false,
      appCommandId: null
    },
    now + 500
  )
  assert.equal(okMatched, true)
  assert.equal(pairing.getState()?.error, undefined)
  const confirmed = await pairing.confirm(true, '@Orca Test')
  assert.equal(confirmed.ok, true)
  assert.equal(replied, 1)
})

test('bundle: Setup Profile rejects secrets, cross-project resources, malformed SA email, and numeric expiresAt (GCP-36)', () => {
  const exported = exportSetupProfile({
    id: 'conn-1',
    appDisplayName: '@Orca Test',
    projectId: 'example-gchat-project',
    projectNumber: '123456789012',
    topic: 'projects/example-gchat-project/topics/orca-gchat-events',
    subscription: 'projects/example-gchat-project/subscriptions/orca-gchat-sub',
    authMode: 'keyless',
    markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
    runtimeSaEmail: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
    operatorAccount: 'owner@example.com',
    hostMachineLabel: 'this device',
    desiredState: 'paused',
    lastPullAt: null,
    lastEventAt: null,
    totalTurnsCompleted: 0,
    proactiveReady: true
  })
  const parsed = parseSetupProfile(exported)
  assert.equal(parsed.projectId, 'example-gchat-project')

  const base = JSON.parse(exported) as Record<string, unknown>
  assert.throws(() => parseSetupProfile(JSON.stringify({ ...base, private_key: 'secret' })), /credential-free/)

  // Cross-project topic
  assert.throws(
    () =>
      parseSetupProfile(
        JSON.stringify({ ...base, topic: 'projects/himmes-example-001/topics/orca-gchat-events' })
      ),
    /belongs to project "himmes-example-001"/
  )

  // Cross-project subscription
  assert.throws(
    () =>
      parseSetupProfile(
        JSON.stringify({
          ...base,
          subscription: 'projects/himmes-example-001/subscriptions/orca-gchat-sub'
        })
      ),
    /belongs to project "himmes-example-001"/
  )

  // Cross-project runtimeSaEmail
  assert.throws(
    () =>
      parseSetupProfile(
        JSON.stringify({
          ...base,
          projectId: 'himmes-example-001',
          topic: 'projects/himmes-example-001/topics/orca-gchat-events',
          subscription: 'projects/himmes-example-001/subscriptions/orca-gchat-sub',
          runtimeSaEmail: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com'
        })
      ),
    /belongs to project "example-gchat-project"/
  )

  // Malformed runtimeSaEmail ("@" or regular user email)
  assert.throws(
    () => parseSetupProfile(JSON.stringify({ ...base, runtimeSaEmail: '@' })),
    /invalid runtimeSaEmail/
  )
  assert.throws(
    () => parseSetupProfile(JSON.stringify({ ...base, runtimeSaEmail: 'owner@example.com' })),
    /invalid runtimeSaEmail/
  )

  // Non-string expiresAt (e.g. numeric timestamp in the past or future)
  assert.throws(
    () => parseSetupProfile(JSON.stringify({ ...base, expiresAt: 1000 }), 2_000_000),
    /invalid expiresAt/
  )
  assert.throws(
    () => parseSetupProfile(JSON.stringify({ ...base, expiresAt: '2020-01-01T00:00:00.000Z' }), Date.now()),
    /expired/
  )

  const toml = [
    '[alerts]',
    'alert_webhook = "https://secret.example/hook"',
    '',
    '[chat]',
    'project = "himmes-example-001"',
    'subscription = "himmes-chat-sub"',
    'space = "spaces/AAQA_ops"',
    'sa_key = "~/.himmes/key.json"'
  ].join('\n')
  const himmes = parseHimmesChatToml(toml)
  assert.equal(himmes.project, 'himmes-example-001')
  assert.equal(himmes.subscription, 'himmes-chat-sub')
  assert.equal(himmes.space, 'spaces/AAQA_ops')
  assert.equal('alert_webhook' in himmes, false)
})

test('GCP-01 & GCP-44: prepareExistingConnection never reuses foreign subscriptions, enables APIs, and creates/reuses only plugin-owned pull sub', async () => {
  const keyJson = makeTestSaKeyJson('k-new-1')
  let keyCreateCount = 0
  let apiEnableCount = 0
  let subCreated = false
  const boundSubIds: string[] = []
  const createdSubIds: string[] = []
  const storeMap = new Map<string, string>()
  const appTopic = 'projects/example-gchat-project/topics/orca-gchat-spike'

  const gcloud = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.includes('services enable')) {
          apiEnableCount += 1
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        }
        if (joined.includes('list-subscriptions')) {
          // Foreign subscriptions exist on the topic — must NEVER be reused!
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify([
              'projects/example-gchat-project/subscriptions/himmes-chat-sub',
              'projects/example-gchat-project/subscriptions/orca-gchat-spike-sub'
            ]),
            stderr: ''
          }
        }
        if (joined.includes('subscriptions describe')) {
          const subId = args[3]
          if (subId === DEFAULT_SUBSCRIPTION_ID && subCreated) {
            return {
              ok: true,
              exitCode: 0,
              stdout: JSON.stringify({ topic: appTopic, pushConfig: {} }),
              stderr: ''
            }
          }
          return { ok: false, exitCode: 1, stdout: '', stderr: 'NOT_FOUND' }
        }
        if (joined.includes('subscriptions create')) {
          subCreated = true
          createdSubIds.push(args[3])
          assert.ok(args.includes('--expiration-period=never'))
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        if (joined.includes('service-accounts describe')) {
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        if (joined.includes('subscriptions add-iam-policy-binding')) {
          boundSubIds.push(args[3])
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        if (joined.includes('keys create -')) {
          keyCreateCount += 1
          return { ok: true, exitCode: 0, stdout: keyJson, stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    },
    fetchImpl: async (url) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'valid-sa-tok', expires_in: 3600 }), {
          status: 200
        })
      }
      return new Response('{}', { status: 200 })
    }
  })

  const mgr = new ProvisioningManager(gcloud)
  const secrets = {
    get: async (k: string) => storeMap.get(k) ?? null,
    set: async (k: string, v: string) => {
      storeMap.set(k, v)
    },
    delete: async (k: string) => {
      storeMap.delete(k)
    }
  }

  const first = await mgr.prepareExistingConnection({
    projectId: 'example-gchat-project',
    projectNumber: '123456789012',
    displayName: 'Orca Bot Test',
    topic: appTopic,
    account: 'owner@example.com',
    authMode: 'sa-key',
    markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
    secretsProtection: 'os-keyring',
    secrets
  })

  assert.equal(apiEnableCount, 1)
  assert.equal(first.subscription, `projects/example-gchat-project/subscriptions/${DEFAULT_SUBSCRIPTION_ID}`)
  assert.equal(createdSubIds[0], DEFAULT_SUBSCRIPTION_ID)
  assert.equal(boundSubIds[0], DEFAULT_SUBSCRIPTION_ID)
  assert.ok(!boundSubIds.includes('himmes-chat-sub'))
  assert.ok(!boundSubIds.includes('orca-gchat-spike-sub'))
  assert.equal(keyCreateCount, 1)
  assert.equal(first.keyOwnedByPlugin, true)

  // Second run reuses exact plugin-owned orca-gchat-sub and validated SA key (with keyOwnedByPlugin: false).
  const second = await mgr.prepareExistingConnection({
    projectId: 'example-gchat-project',
    projectNumber: '123456789012',
    displayName: 'Orca Bot Test',
    topic: appTopic,
    account: 'owner@example.com',
    authMode: 'sa-key',
    markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
    secretsProtection: 'os-keyring',
    secrets
  })

  assert.equal(second.subscription, `projects/example-gchat-project/subscriptions/${DEFAULT_SUBSCRIPTION_ID}`)
  assert.equal(createdSubIds.length, 1) // reused on second call
  assert.equal(keyCreateCount, 1) // reused stored validated key
  assert.equal(second.keyOwnedByPlugin, false)
})

test('GCP-01: prepareExistingConnection creates a dedicated non-colliding sub if orca-gchat-sub points to another topic', async () => {
  const keyJson = makeTestSaKeyJson('k-ded-1')
  const createdSubIds: string[] = []
  const storeMap = new Map<string, string>()

  const gcloud = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.includes('subscriptions describe')) {
          if (args[3] === DEFAULT_SUBSCRIPTION_ID) {
            return {
              ok: true,
              exitCode: 0,
              stdout: JSON.stringify({
                topic: 'projects/example-gchat-project/topics/unrelated-topic',
                pushConfig: {}
              }),
              stderr: ''
            }
          }
          return { ok: false, exitCode: 1, stdout: '', stderr: 'NOT_FOUND' }
        }
        if (joined.includes('subscriptions create')) {
          createdSubIds.push(args[3])
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        if (joined.includes('keys create -')) {
          return { ok: true, exitCode: 0, stdout: keyJson, stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    }
  })

  const mgr = new ProvisioningManager(gcloud)
  const res = await mgr.prepareExistingConnection({
    projectId: 'example-gchat-project',
    projectNumber: '123456789012',
    displayName: 'Existing App',
    topic: 'projects/example-gchat-project/topics/existing-chat-topic',
    account: 'owner@example.com',
    authMode: 'sa-key',
    markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
    secretsProtection: 'os-keyring',
    secrets: {
      get: async (k) => storeMap.get(k) ?? null,
      set: async (k, v) => {
        storeMap.set(k, v)
      },
      delete: async (k) => {
        storeMap.delete(k)
      }
    }
  })

  assert.equal(createdSubIds.length, 1)
  assert.ok(createdSubIds[0].startsWith(`${DEFAULT_SUBSCRIPTION_ID}-`))
  assert.equal(
    res.subscription,
    `projects/example-gchat-project/subscriptions/${createdSubIds[0]}`
  )
})

test('GCP-02 & GCP-44: chatAppConfig GET 401/404/429/500/503 fails closed (no PATCH, preflight not ready); SERVICE_DISABLED and 403 reasons handled cleanly', async () => {
  for (const status of [401, 404, 429, 500, 503]) {
    let patchSent = false
    const gcloud = new GcloudClient({
      getGcloudBin: async () => '/gcloud',
      sleep: async () => {},
      exec: {
        exists: () => true,
        execFile: async (_bin, args) => {
          const joined = args.join(' ')
          if (joined.includes('print-access-token')) {
            return { ok: true, exitCode: 0, stdout: 'tok', stderr: '' }
          }
          if (joined.includes('org-policies describe')) {
            return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
          }
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        }
      },
      fetchImpl: async (url, init) => {
        if (url.includes('cloudresourcemanager') && !url.includes('testIamPermissions')) {
          return new Response(
            JSON.stringify({ projectNumber: '123456789012', name: 'Example', lifecycleState: 'ACTIVE' }),
            { status: 200 }
          )
        }
        if (url.includes('testIamPermissions')) {
          return new Response(JSON.stringify({ permissions: ALL_GRANTED_PERMS }), { status: 200 })
        }
        if (url.includes('chatAppConfig')) {
          if (init?.method === 'PATCH') patchSent = true
          return new Response(JSON.stringify({ error: { message: `err-${status}` } }), { status })
        }
        return new Response('{}', { status: 200 })
      }
    })

    const pf = await gcloud.runProjectPreflight({
      projectId: 'example-gchat-project',
      account: 'owner@example.com',
      secretsProtection: 'os-keyring'
    })
    assert.notEqual(pf.preflight.state, 'ready', `status ${status} must never yield ready`)
    if (status === 401) {
      assert.equal(pf.preflight.state, 'signed-out')
      let reauthThrown = false
      try {
        await gcloud.patchChatAppConfig({
          projectNumber: '123456789012',
          projectId: 'example-gchat-project',
          topic: 'projects/example-gchat-project/topics/orca-gchat-events',
          displayName: 'OpsBot',
          account: 'owner@example.com',
          token: 'tok'
        })
      } catch (err) {
        reauthThrown = err instanceof GcloudError && err.code === 'reauth_required'
      }
      assert.equal(reauthThrown, true)
    } else {
      assert.equal(pf.preflight.state, 'error')
      assert.ok(pf.preflight.summary.includes('Could not check existing Chat app'))
      const patchRes = await gcloud.patchChatAppConfig({
        projectNumber: '123456789012',
        projectId: 'example-gchat-project',
        topic: 'projects/example-gchat-project/topics/orca-gchat-events',
        displayName: 'OpsBot',
        account: 'owner@example.com',
        token: 'tok'
      })
      assert.equal(patchRes.ok, false)
    }
    assert.equal(patchSent, false, `status ${status} must never send PATCH`)
  }

  // Fresh project: 403 SERVICE_DISABLED -> preflight ready with note, but patchChatAppConfig still fails closed!
  let patchSentOnDisabled = false
  const disabledClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        if (args.join(' ').includes('print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'tok', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    },
    fetchImpl: async (url, init) => {
      if (url.includes('cloudresourcemanager') && !url.includes('testIamPermissions')) {
        return new Response(
          JSON.stringify({ projectNumber: '123456789012', name: 'Fresh', lifecycleState: 'ACTIVE' }),
          { status: 200 }
        )
      }
      if (url.includes('testIamPermissions')) {
        return new Response(JSON.stringify({ permissions: ALL_GRANTED_PERMS }), { status: 200 })
      }
      if (url.includes('chatAppConfig')) {
        if (init?.method === 'PATCH') patchSentOnDisabled = true
        return new Response(
          JSON.stringify({
            error: {
              code: 403,
              message: 'Google Workspace Add-ons API has not been used in project 123456789012 before or it is disabled.',
              details: [{ reason: 'SERVICE_DISABLED', metadata: { service: 'gsuiteaddons.googleapis.com' } }]
            }
          }),
          { status: 403 }
        )
      }
      return new Response('{}', { status: 200 })
    }
  })

  const freshPf = await disabledClient.runProjectPreflight({
    projectId: 'example-gchat-project',
    account: 'owner@example.com',
    secretsProtection: 'os-keyring'
  })
  assert.equal(freshPf.preflight.state, 'ready')
  assert.ok(freshPf.preflight.summary.includes('Add-ons API will be enabled'))
  assert.ok(!freshPf.preflight.summary.includes('Keychain'))

  const disabledPatch = await disabledClient.patchChatAppConfig({
    projectNumber: '123456789012',
    projectId: 'example-gchat-project',
    topic: 'projects/example-gchat-project/topics/orca-gchat-events',
    displayName: 'OpsBot',
    account: 'owner@example.com',
    token: 'tok'
  })
  assert.equal(disabledPatch.ok, false)
  assert.equal(patchSentOnDisabled, false)

  // 403 USER_PROJECT_DENIED -> preflight error with parsed reason
  const quotaDeniedClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        if (args.join(' ').includes('print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'tok', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    },
    fetchImpl: async (url) => {
      if (url.includes('cloudresourcemanager') && !url.includes('testIamPermissions')) {
        return new Response(
          JSON.stringify({ projectNumber: '123456789012', name: 'Quota', lifecycleState: 'ACTIVE' }),
          { status: 200 }
        )
      }
      if (url.includes('testIamPermissions')) {
        return new Response(JSON.stringify({ permissions: ALL_GRANTED_PERMS }), { status: 200 })
      }
      if (url.includes('chatAppConfig')) {
        return new Response(
          JSON.stringify({
            error: {
              code: 403,
              message: 'Caller does not have required permission to use project.',
              details: [{ reason: 'USER_PROJECT_DENIED' }]
            }
          }),
          { status: 403 }
        )
      }
      return new Response('{}', { status: 200 })
    }
  })
  const quotaPf = await quotaDeniedClient.runProjectPreflight({
    projectId: 'example-gchat-project',
    account: 'owner@example.com',
    secretsProtection: 'os-keyring'
  })
  assert.equal(quotaPf.preflight.state, 'error')
  assert.ok(quotaPf.preflight.summary.includes('USER_PROJECT_DENIED'))
  assert.ok(quotaPf.preflight.detail?.includes('serviceusage.services.use'))
})

test('GCP-06, GCP-32, GCP-33: interactive login with empty stdout/stderr detects newly added account, uses 300s timeout, strips OAuth URLs, and auth list failures throw', async () => {
  let loggedIn = false
  let loginTimeoutSeen = 0
  const seenArgs: Array<readonly string[]> = []

  const gcloud = new GcloudClient({
    getGcloudBin: async () => '/opt/homebrew/bin/gcloud',
    exec: {
      exists: () => true,
      execFile: async (_bin, args, opts) => {
        seenArgs.push(args)
        const joined = args.join(' ')
        if (joined.startsWith('auth list')) {
          const list = loggedIn
            ? [
                { account: 'stale@example.com', status: 'ACTIVE' },
                { account: 'fresh@example.com', status: '' }
              ]
            : [{ account: 'stale@example.com', status: 'ACTIVE' }]
          return { ok: true, exitCode: 0, stdout: JSON.stringify(list), stderr: '' }
        }
        if (joined.startsWith('auth login')) {
          loginTimeoutSeen = opts.timeoutMs
          loggedIn = true
          // Real gcloud auth login --no-activate prints empty stdout/stderr!
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '[]', stderr: '' }
      }
    }
  })

  const detailed = await gcloud.startInteractiveSignInDetailed()
  assert.equal(detailed.account, 'fresh@example.com')
  assert.equal(detailed.added, true)
  assert.deepEqual(detailed.accounts, ['stale@example.com', 'fresh@example.com'])
  assert.equal(loginTimeoutSeen, 300_000)
  const loginCall = seenArgs.find((a) => a.join(' ').startsWith('auth login'))!
  assert.ok(loginCall.includes('--force'))
  assert.ok(loginCall.includes('--no-activate'))
  assert.ok(loginCall.includes('--brief'))

  // Failure strips raw OAuth URL from error message (GCP-33).
  const failingLogin = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        if (args.join(' ').startsWith('auth list')) {
          return { ok: true, exitCode: 0, stdout: '[]', stderr: '' }
        }
        return {
          ok: false,
          exitCode: 1,
          stdout: '',
          stderr:
            'Your browser has been opened to visit:\n\n    https://accounts.google.com/o/oauth2/auth?client_id=123&redirect_uri=http://localhost\n\nERROR: (gcloud.auth.login) Failed to obtain credentials.'
        }
      }
    }
  })
  let loginErrMsg = ''
  try {
    await failingLogin.startInteractiveSignIn()
  } catch (err) {
    loginErrMsg = err instanceof Error ? err.message : ''
  }
  assert.ok(loginErrMsg.includes('Failed to obtain credentials'))
  assert.ok(!loginErrMsg.includes('https://accounts.google.com'))

  // Non-zero auth list throws GcloudError('failed') instead of silent null (GCP-32).
  const brokenAuthList = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    exec: {
      exists: () => true,
      execFile: async () => ({ ok: false, exitCode: 1, stdout: '', stderr: 'broken python runtime' })
    }
  })
  let authListCode = ''
  try {
    await brokenAuthList.listSignedInAccounts()
  } catch (err) {
    authListCode = err instanceof GcloudError ? err.code : ''
  }
  assert.equal(authListCode, 'failed')

  // Custom missing gcloudBinPath reports exact resolution detail (GCP-32).
  const missingBin = new GcloudClient({
    getGcloudBin: async () => null,
    getGcloudResolution: async () => ({
      resolved: null,
      source: 'settings.gcloudBinPath missing: /custom/missing/gcloud'
    }),
    exec: {
      exists: () => false,
      execFile: async () => ({ ok: false, exitCode: 1, stdout: '', stderr: '' })
    }
  })
  let missingMsg = ''
  try {
    await missingBin.listSignedInAccounts()
  } catch (err) {
    assert.ok(err instanceof GcloudError)
    assert.equal(err.code, 'cli_missing')
    missingMsg = err.message
  }
  assert.ok(missingMsg.includes('/custom/missing/gcloud'))
})

test('GCP-08: testIamPermissions handles {}, 400, 403, Viewer, Editor, and authMode-specific subsets', async () => {
  const runWithPerms = async (permResponse: Response, keyPolicyBlocked = false) => {
    const gcloud = new GcloudClient({
      getGcloudBin: async () => '/gcloud',
      exec: {
        exists: () => true,
        execFile: async (_bin, args) => {
          const joined = args.join(' ')
          if (joined.includes('print-access-token')) {
            return { ok: true, exitCode: 0, stdout: 'tok', stderr: '' }
          }
          if (joined.includes('disableServiceAccountKeyCreation')) {
            return {
              ok: true,
              exitCode: 0,
              stdout: JSON.stringify({ booleanPolicy: { enforced: keyPolicyBlocked } }),
              stderr: ''
            }
          }
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
      },
      fetchImpl: async (url) => {
        if (url.includes('cloudresourcemanager') && !url.includes('testIamPermissions')) {
          return new Response(
            JSON.stringify({ projectNumber: '123456789012', name: 'Example', lifecycleState: 'ACTIVE' }),
            { status: 200 }
          )
        }
        if (url.includes('testIamPermissions')) {
          return permResponse
        }
        if (url.includes('chatAppConfig')) {
          return new Response(JSON.stringify({ name: 'projects/123456789012/chatAppConfig' }), {
            status: 200
          })
        }
        return new Response('{}', { status: 200 })
      }
    })
    return gcloud.runProjectPreflight({
      projectId: 'example-gchat-project',
      account: 'owner@example.com',
      secretsProtection: 'os-keyring'
    })
  }

  // Empty object `{}` means ZERO permissions granted -> missing-iam!
  const emptyObj = await runWithPerms(new Response(JSON.stringify({}), { status: 200 }))
  assert.equal(emptyObj.preflight.state, 'missing-iam')
  assert.equal(
    emptyObj.preflight.missingPermissions?.length,
    REQUIRED_COMMON_PERMISSIONS.length + REQUIRED_SA_KEY_PERMISSIONS.length
  )

  // HTTP 400 / 403 -> error (never assumes all granted!)
  const err400 = await runWithPerms(new Response('bad request', { status: 400 }))
  assert.equal(err400.preflight.state, 'error')
  assert.ok(err400.preflight.summary.includes('Could not verify project IAM permissions'))

  const err403 = await runWithPerms(new Response('denied', { status: 403 }))
  assert.equal(err403.preflight.state, 'error')

  // Viewer set -> missing-iam even though chatAppConfig returned 200 empty
  const viewerPerms = [
    'resourcemanager.projects.get',
    'pubsub.topics.get',
    'pubsub.subscriptions.get',
    'iam.serviceAccounts.get'
  ]
  const viewer = await runWithPerms(
    new Response(JSON.stringify({ permissions: viewerPerms }), { status: 200 })
  )
  assert.equal(viewer.preflight.state, 'missing-iam')
  assert.ok(viewer.preflight.missingPermissions?.includes('pubsub.topics.setIamPolicy'))

  // Editor set (lacks pubsub.*.setIamPolicy & iam.serviceAccounts.setIamPolicy) -> missing-iam
  const editorPerms = REQUIRED_COMMON_PERMISSIONS.filter(
    (p) => !p.endsWith('setIamPolicy') && !p.endsWith('getIamPolicy')
  )
  const editor = await runWithPerms(
    new Response(JSON.stringify({ permissions: [...editorPerms, ...REQUIRED_SA_KEY_PERMISSIONS] }), {
      status: 200
    })
  )
  assert.equal(editor.preflight.state, 'missing-iam')
  assert.ok(editor.preflight.missingPermissions?.includes('pubsub.topics.setIamPolicy'))
  assert.ok(editor.preflight.missingPermissions?.includes('pubsub.subscriptions.setIamPolicy'))

  // Keyless mode checks REQUIRED_KEYLESS_PERMISSIONS (not REQUIRED_SA_KEY_PERMISSIONS)
  const keylessOk = await runWithPerms(
    new Response(
      JSON.stringify({ permissions: [...REQUIRED_COMMON_PERMISSIONS, ...REQUIRED_KEYLESS_PERMISSIONS] }),
      { status: 200 }
    ),
    true
  )
  assert.equal(keylessOk.preflight.state, 'ready')
  assert.equal(keylessOk.preflight.authMode, 'keyless')
})

test('GCP-09, GCP-35, GCP-42: patchChatAppConfig recognizes own app on retry, retries transient 429/503, merges testUsers, and verifies ACTIVE read-back', async () => {
  const expectedTopic = 'projects/example-gchat-project/topics/orca-gchat-events'
  let patchCount = 0

  // 1. Retry after stage-4 failure: GET already returns our exact topic -> ok without PATCH!
  const retryClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    exec: { exists: () => true, execFile: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }) },
    fetchImpl: async (_url, init) => {
      if (init?.method === 'PATCH') patchCount += 1
      return new Response(
        JSON.stringify({
          name: 'projects/123456789012/chatAppConfig',
          displayName: 'OpsBot',
          state: 'ACTIVE',
          markupSyntax: 'MARKUP_SYNTAX_CHAT',
          interactiveFeatureConfig: {
            connectionConfig: { cloudPubSubEndpointConfig: { topic: expectedTopic } }
          }
        }),
        { status: 200 }
      )
    }
  })

  const idempotentRes = await retryClient.patchChatAppConfig({
    projectNumber: '123456789012',
    projectId: 'example-gchat-project',
    topic: expectedTopic,
    displayName: 'OpsBot',
    account: 'owner@example.com',
    token: 'tok'
  })
  assert.equal(idempotentRes.ok, true)
  if (idempotentRes.ok) assert.equal(idempotentRes.markupSyntax, 'MARKUP_SYNTAX_CHAT')
  assert.equal(patchCount, 0)

  // 2. PATCH retries 429 & 503, merges & deduplicates testUsers, and verifies ACTIVE read-back!
  let getCalls = 0
  let patchAttempts = 0
  let sentBody: Record<string, unknown> | null = null
  const transientClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: { exists: () => true, execFile: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }) },
    fetchImpl: async (_url, init) => {
      if (init?.method === 'PATCH') {
        patchAttempts += 1
        sentBody = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        if (patchAttempts === 1) return new Response('rate limited', { status: 429 })
        if (patchAttempts === 2) return new Response('unavailable', { status: 503 })
        return new Response('{}', { status: 200 })
      }
      getCalls += 1
      if (getCalls === 1) {
        return new Response(JSON.stringify({ name: 'projects/123456789012/chatAppConfig' }), {
          status: 200
        })
      }
      return new Response(
        JSON.stringify({
          name: 'projects/123456789012/chatAppConfig',
          displayName: 'OpsBot',
          state: 'ACTIVE',
          interactiveFeatureConfig: {
            connectionConfig: { cloudPubSubEndpointConfig: { topic: expectedTopic } }
          }
        }),
        { status: 200 }
      )
    }
  })

  const retriedRes = await transientClient.patchChatAppConfig({
    projectNumber: '123456789012',
    projectId: 'example-gchat-project',
    topic: expectedTopic,
    displayName: 'OpsBot',
    account: 'owner@example.com',
    testUsers: ['OWNER@example.com', 'teammate@example.com', '  '],
    token: 'tok'
  })
  assert.equal(retriedRes.ok, true)
  assert.equal(patchAttempts, 3)
  const ifc = (sentBody!.interactiveFeatureConfig ?? {}) as { allowlistedTestingPrincipals?: string[] }
  assert.deepEqual(ifc.allowlistedTestingPrincipals, ['owner@example.com', 'teammate@example.com'])

  // 3. Read-back verification fails if app state is DISABLED instead of ACTIVE!
  let rbGetCalls = 0
  const unverifiedClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: { exists: () => true, execFile: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }) },
    fetchImpl: async (_url, init) => {
      if (init?.method === 'PATCH') return new Response('{}', { status: 200 })
      rbGetCalls += 1
      if (rbGetCalls === 1) {
        return new Response(JSON.stringify({ name: 'projects/123456789012/chatAppConfig' }), {
          status: 200
        })
      }
      return new Response(
        JSON.stringify({
          name: 'projects/123456789012/chatAppConfig',
          displayName: 'OpsBot',
          state: 'DISABLED',
          interactiveFeatureConfig: {
            connectionConfig: { cloudPubSubEndpointConfig: { topic: expectedTopic } }
          }
        }),
        { status: 200 }
      )
    }
  })
  const unverified = await unverifiedClient.patchChatAppConfig({
    projectNumber: '123456789012',
    projectId: 'example-gchat-project',
    topic: expectedTopic,
    displayName: 'OpsBot',
    account: 'owner@example.com',
    token: 'tok'
  })
  assert.equal(unverified.ok, false)
  if (!unverified.ok) assert.ok(unverified.reason.includes('DISABLED'))
})

test('GCP-15 & GCP-16: revoked stored SA key is deleted and replaced; 10-key limit gives clear error; replaceServiceAccountKey cleans up old plugin key', async () => {
  const revokedKey = makeTestSaKeyJson('k-revoked')
  const freshKey = makeTestSaKeyJson('k-fresh')
  const storeMap = new Map<string, string>([['sa:conn-example-gchat-project', revokedKey]])
  let deletedKeys: string[] = []
  let createdKeys = 0

  const gcloud = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.includes('subscriptions describe')) {
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify({
              topic: 'projects/example-gchat-project/topics/orca-gchat-events',
              pushConfig: {}
            }),
            stderr: ''
          }
        }
        if (joined.includes('keys create -')) {
          createdKeys += 1
          return { ok: true, exitCode: 0, stdout: freshKey, stderr: '' }
        }
        if (joined.includes('keys delete ')) {
          deletedKeys.push(args[4])
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    },
    fetchImpl: async (url) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }), {
          status: 400
        })
      }
      return new Response('{}', { status: 200 })
    }
  })

  const mgr = new ProvisioningManager(gcloud)
  const secrets = {
    get: async (k: string) => storeMap.get(k) ?? null,
    set: async (k: string, v: string) => {
      storeMap.set(k, v)
    },
    delete: async (k: string) => {
      storeMap.delete(k)
    }
  }

  const res = await mgr.prepareExistingConnection({
    projectId: 'example-gchat-project',
    projectNumber: '123456789012',
    displayName: 'OpsBot',
    topic: 'projects/example-gchat-project/topics/orca-gchat-events',
    account: 'owner@example.com',
    authMode: 'sa-key',
    markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
    secretsProtection: 'os-keyring',
    secrets
  })

  assert.equal(createdKeys, 1)
  assert.equal(res.keyId, 'k-fresh')
  assert.equal(res.keyOwnedByPlugin, true)
  assert.equal(storeMap.get('sa:conn-example-gchat-project'), freshKey)

  // replaceServiceAccountKey rotates key and revokes old plugin-owned key
  const replaced = await mgr.replaceServiceAccountKey({
    connectionId: 'conn-example-gchat-project',
    projectId: 'example-gchat-project',
    runtimeSaEmail: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
    account: 'owner@example.com',
    secrets,
    oldKeyId: 'k-old-plugin',
    oldKeyOwnedByPlugin: true
  })
  assert.equal(replaced.keyId, 'k-fresh')
  assert.equal(replaced.keyOwnedByPlugin, true)
  assert.equal(replaced.oldKeyDeleted, true)
  assert.deepEqual(deletedKeys, ['k-old-plugin'])

  // 10-key limit throws clear error naming the 10-key limit (GCP-16)
  const fullSaClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: {
      exists: () => true,
      execFile: async () => ({
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: 'ERROR: (gcloud.iam.service-accounts.keys.create) FAILED_PRECONDITION: Maximum number of keys on account reached (limit of 10).'
      })
    }
  })
  let limitErr = ''
  try {
    await fullSaClient.createServiceAccountKeyInMemory(
      'example-gchat-project',
      'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
      'owner@example.com'
    )
  } catch (err) {
    limitErr = err instanceof Error ? err.message : ''
  }
  assert.ok(limitErr.includes('10-key limit'))
  assert.ok(limitErr.includes('keys list'))

  // Org policy FAILED_PRECONDITION with disableServiceAccountKeyCreation still classifies as policy_blocked (not 10-key limit)
  const policySaClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: {
      exists: () => true,
      execFile: async () => ({
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr:
          'ERROR: FAILED_PRECONDITION: Key creation is not allowed on this service account. Constraint constraints/iam.disableServiceAccountKeyCreation violated.'
      })
    }
  })
  let policyCode = ''
  try {
    await policySaClient.createServiceAccountKeyInMemory(
      'example-gchat-project',
      'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
      'owner@example.com'
    )
  } catch (err) {
    policyCode = err instanceof GcloudError ? err.code : ''
  }
  assert.equal(policyCode, 'policy_blocked')
})

test('GCP-17: existing subscription with wrong topic, deleted topic, push endpoint, BigQuery, or Cloud Storage config is rejected', async () => {
  const cases = [
    {
      label: 'wrong topic',
      payload: { topic: 'projects/example-gchat-project/topics/other-topic' },
      expectRe: /points to topic/
    },
    {
      label: 'deleted topic',
      payload: { topic: '_deleted-topic_' },
      expectRe: /deleted/
    },
    {
      label: 'push endpoint',
      payload: {
        topic: 'projects/example-gchat-project/topics/orca-gchat-events',
        pushConfig: { pushEndpoint: 'https://push.example.com/hook' }
      },
      expectRe: /push endpoint/
    },
    {
      label: 'BigQuery config',
      payload: {
        topic: 'projects/example-gchat-project/topics/orca-gchat-events',
        bigqueryConfig: { table: 'example-gchat-project:ds.tbl' }
      },
      expectRe: /BigQuery/
    },
    {
      label: 'Cloud Storage config',
      payload: {
        topic: 'projects/example-gchat-project/topics/orca-gchat-events',
        cloudStorageConfig: { bucket: 'example-bucket' }
      },
      expectRe: /Cloud Storage/
    }
  ]

  for (const tc of cases) {
    const gcloud = new GcloudClient({
      getGcloudBin: async () => '/gcloud',
      sleep: async () => {},
      exec: {
        exists: () => true,
        execFile: async (_bin, args) => {
          if (args.join(' ').includes('subscriptions describe')) {
            return { ok: true, exitCode: 0, stdout: JSON.stringify(tc.payload), stderr: '' }
          }
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
      }
    })

    let errMsg = ''
    try {
      await gcloud.ensureTopicAndSubscription({
        projectId: 'example-gchat-project',
        account: 'owner@example.com',
        publisherEmail: 'service-123456789012@gcp-sa-gsuiteaddons.iam.gserviceaccount.com'
      })
    } catch (err) {
      errMsg = err instanceof Error ? err.message : ''
    }
    assert.ok(tc.expectRe.test(errMsg), `${tc.label}: expected ${tc.expectRe}, got "${errMsg}"`)

    let coexistErrMsg = ''
    try {
      await gcloud.createCoexistSubscription({
        projectId: 'example-gchat-project',
        topic: 'projects/example-gchat-project/topics/orca-gchat-events',
        subscriptionId: 'orca-gchat-coexist-sub',
        subscriberSaEmail: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
        account: 'owner@example.com'
      })
    } catch (err) {
      coexistErrMsg = err instanceof Error ? err.message : ''
    }
    assert.ok(
      tc.expectRe.test(coexistErrMsg),
      `coexist ${tc.label}: expected ${tc.expectRe}, got "${coexistErrMsg}"`
    )
  }
})

test('GCP-30: listProjectsDetailed passes --limit=201, truncates >200, throws on bad JSON; preflight rejects DELETE_REQUESTED projects', async () => {
  const seenArgs: Array<readonly string[]> = []
  const raw201 = Array.from({ length: 201 }, (_, i) => ({
    projectId: `example-proj-${String(i).padStart(3, '0')}`,
    projectNumber: String(100000 + i),
    name: `Project ${i}`
  }))

  const gcloud = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        seenArgs.push(args)
        const joined = args.join(' ')
        if (joined.startsWith('projects list')) {
          return { ok: true, exitCode: 0, stdout: JSON.stringify(raw201), stderr: '' }
        }
        if (joined.includes('print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'tok', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    },
    fetchImpl: async (url) => {
      if (url.includes('cloudresourcemanager') && !url.includes('testIamPermissions')) {
        return new Response(
          JSON.stringify({
            projectNumber: '123456789012',
            name: 'Deleting Soon',
            lifecycleState: 'DELETE_REQUESTED'
          }),
          { status: 200 }
        )
      }
      return new Response('{}', { status: 200 })
    }
  })

  const listed = await gcloud.listProjectsDetailed('owner@example.com')
  assert.ok(seenArgs[0].includes('--limit=201'))
  assert.equal(listed.truncated, true)
  assert.equal(listed.projects.length, 200)

  const deletingPf = await gcloud.runProjectPreflight({
    projectId: 'example-gchat-project',
    account: 'owner@example.com',
    secretsProtection: 'os-keyring'
  })
  assert.equal(deletingPf.preflight.state, 'error')
  assert.ok(deletingPf.preflight.summary.includes('DELETE_REQUESTED'))

  // Invalid JSON throws instead of silent []
  const badJsonClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    exec: {
      exists: () => true,
      execFile: async () => ({ ok: true, exitCode: 0, stdout: 'not-json', stderr: '' })
    }
  })
  let threwParse = false
  try {
    await badJsonClient.listProjectsDetailed('owner@example.com')
  } catch (err) {
    threwParse = err instanceof GcloudError && err.code === 'failed'
  }
  assert.equal(threwParse, true)
})

test('GCP-12, GCP-19, GCP-27, GCP-28, GCP-29, GCP-47: reauth classification, formatIamMember, --condition=None, IAM retries, domain-restricted sharing, classic publisher, and exact addon email verification', async () => {
  // GCP-28: formatIamMember
  assert.equal(formatIamMember('owner@example.com'), 'user:owner@example.com')
  assert.equal(
    formatIamMember('ops@example-gchat-project.iam.gserviceaccount.com'),
    'serviceAccount:ops@example-gchat-project.iam.gserviceaccount.com'
  )
  assert.throws(() => formatIamMember('principal://iam.googleapis.com/locations/global/workforcePools/p/subject/u'), /Workforce/)
  assert.throws(() => formatIamMember(''), /empty/)

  // GCP-29: --condition=None and retry on transient CONFLICT/NOT_FOUND
  let tokenCreatorAttempts = 0
  let tokenCreatorArgs: readonly string[] = []
  let classicPubArgs: readonly string[] = []
  const retryClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.includes('service-accounts add-iam-policy-binding')) {
          tokenCreatorAttempts += 1
          tokenCreatorArgs = args
          if (tokenCreatorAttempts === 1) {
            return { ok: false, exitCode: 1, stdout: '', stderr: 'ABORTED: concurrent policy change (ETag mismatch)' }
          }
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        if (joined.includes('topics add-iam-policy-binding')) {
          classicPubArgs = args
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    }
  })

  await retryClient.bindTokenCreator(
    'example-gchat-project',
    'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
    'owner@example.com'
  )
  assert.equal(tokenCreatorAttempts, 2)
  assert.ok(tokenCreatorArgs.includes('--condition=None'))
  assert.ok(tokenCreatorArgs.includes('--member=user:owner@example.com'))

  // GCP-19: bindClassicChatPublisher + console fallback items
  await retryClient.bindClassicChatPublisher(
    'projects/example-gchat-project/topics/orca-gchat-events',
    'example-gchat-project',
    'owner@example.com'
  )
  assert.ok(classicPubArgs.includes(`--member=serviceAccount:${CLASSIC_CHAT_PUBLISHER_EMAIL}`))
  assert.ok(classicPubArgs.includes('--role=roles/pubsub.publisher'))
  const fallbackItems = buildConsoleFallbackItems(
    'example-gchat-project',
    'projects/example-gchat-project/topics/orca-gchat-events',
    'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
    'OpsBot'
  )
  assert.ok(fallbackItems.some((i) => i.value === CLASSIC_CHAT_PUBLISHER_EMAIL))

  // GCP-27: domain-restricted sharing error on publisher binding throws policy_blocked immediately
  const drsClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: {
      exists: () => true,
      execFile: async () => ({
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: 'ERROR: Policy update violates constraint constraints/iam.allowedPolicyMemberDomains'
      })
    }
  })
  let drsErr: GcloudError | null = null
  try {
    await drsClient.bindClassicChatPublisher('orca-gchat-events', 'example-gchat-project', 'owner@example.com')
  } catch (err) {
    if (err instanceof GcloudError) drsErr = err
  }
  assert.equal(drsErr?.code, 'policy_blocked')
  assert.ok(drsErr?.message.includes('allowedPolicyMemberDomains'))

  // GCP-12: centralized reauth detection in runGcloud
  const reauthSamples = [
    'reauth related error (invalid_rapt)',
    'Token has been expired or revoked.',
    'There was a problem reauthenticating... reauth is required.',
    'Request had invalid authentication credentials. UNAUTHENTICATED',
    'ERROR: account [owner@example.com] does not have any valid credentials'
  ]
  for (const sample of reauthSamples) {
    const c = new GcloudClient({
      getGcloudBin: async () => '/gcloud',
      exec: {
        exists: () => true,
        execFile: async () => ({ ok: false, exitCode: 1, stdout: '', stderr: sample })
      }
    })
    let code = ''
    try {
      await c.enableMissingApis('example-gchat-project', 'owner@example.com')
    } catch (err) {
      code = err instanceof GcloudError ? err.code : ''
    }
    assert.equal(code, 'reauth_required', `expected reauth_required for: ${sample}`)
  }

  // Must NOT misclassify --cred-file or Context-Aware Access as reauth_required
  const nonReauthSamples: Array<{ text: string; expectedCode: GcloudError['code'] }> = [
    { text: 'Please run: $ gcloud auth login --cred-file=/tmp/cred.json', expectedCode: 'failed' },
    { text: 'Access was blocked by Context Aware Access policy.', expectedCode: 'permission_denied' }
  ]
  for (const sample of nonReauthSamples) {
    const c = new GcloudClient({
      getGcloudBin: async () => '/gcloud',
      exec: {
        exists: () => true,
        execFile: async () => ({ ok: false, exitCode: 1, stdout: '', stderr: sample.text })
      }
    })
    let code = ''
    try {
      await c.enableMissingApis('example-gchat-project', 'owner@example.com')
    } catch (err) {
      code = err instanceof GcloudError ? err.code : ''
    }
    assert.equal(code, sample.expectedCode, `wrong code for: ${sample.text}`)
  }

  // GCP-47: getAddonPublisherEmail rejects mismatched principal
  const mismatchClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: {
      exists: () => true,
      execFile: async () => ({
        ok: true,
        exitCode: 0,
        stdout: JSON.stringify({
          serviceAccountEmail: 'service-123456789012@gcp-sa-gsuiteaddons.iam.gserviceaccount.com'
        }),
        stderr: ''
      })
    }
  })
  let mismatchMsg = ''
  try {
    await mismatchClient.getAddonPublisherEmail(
      'example-gchat-project',
      '555555555555',
      'owner@example.com',
      2,
      1
    )
  } catch (err) {
    mismatchMsg = err instanceof Error ? err.message : ''
  }
  assert.ok(mismatchMsg.includes('Unexpected Workspace Add-on publisher identity'))
})

test('GCP-34: late cancel during ProvisioningManager.run prevents returning a saved connection', async () => {
  const keyJson = makeTestSaKeyJson('k-cancel-1')
  const storeMap = new Map<string, string>()
  let mgrRef: ProvisioningManager | null = null

  const gcloud = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.includes('get-authorization')) {
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify({
              serviceAccountEmail: 'service-123456789012@gcp-sa-gsuiteaddons.iam.gserviceaccount.com'
            }),
            stderr: ''
          }
        }
        if (joined.includes('subscriptions describe')) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'NOT_FOUND' }
        }
        if (joined.includes('print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'tok', stderr: '' }
        }
        if (joined.includes('keys create -')) {
          // Simulate user clicking Cancel right as the final command finishes!
          mgrRef?.cancel()
          return { ok: true, exitCode: 0, stdout: keyJson, stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    },
    fetchImpl: async (url, init) => {
      if (url.includes('chatAppConfig') && init?.method === 'PATCH') {
        return new Response('{}', { status: 200 })
      }
      if (url.includes('chatAppConfig')) {
        return new Response(
          JSON.stringify({
            name: 'projects/123456789012/chatAppConfig',
            displayName: 'OpsBot',
            state: 'ACTIVE',
            interactiveFeatureConfig: {
              connectionConfig: {
                cloudPubSubEndpointConfig: {
                  topic: 'projects/example-gchat-project/topics/orca-gchat-events'
                }
              }
            }
          }),
          { status: 200 }
        )
      }
      return new Response('{}', { status: 200 })
    }
  })

  const mgr = new ProvisioningManager(gcloud)
  mgrRef = mgr
  const statuses: string[] = []
  let completed = false
  let cancelled = false
  try {
    await mgr.run({
      jobId: 'job-cancel',
      projectId: 'example-gchat-project',
      projectNumber: '123456789012',
      displayName: 'OpsBot',
      account: 'owner@example.com',
      authMode: 'sa-key',
      secretsProtection: 'os-keyring',
      retryTiming: { authzAttempts: 1, authzBaseMs: 1 },
      onProgress: (j) => statuses.push(j.status),
      secrets: {
        get: async (k) => storeMap.get(k) ?? null,
        set: async (k, v) => {
          storeMap.set(k, v)
        },
        delete: async (k) => {
          storeMap.delete(k)
        }
      }
    })
    completed = true
  } catch {
    cancelled = true
  }

  assert.equal(completed, false)
  assert.equal(cancelled, true)
  assert.equal(statuses[statuses.length - 1], 'cancelled')
})

test('GCP-28, GCP-39, GCP-44: preflight warns on configured impersonation, parses VPC-SC 403, and fetchJson enforces HTTP timeout', async () => {
  const vpcClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.includes('print-access-token')) {
          return { ok: true, exitCode: 0, stdout: 'tok', stderr: '' }
        }
        if (joined.includes('config get-value auth/impersonate_service_account')) {
          return {
            ok: true,
            exitCode: 0,
            stdout: 'impersonated@example-gchat-project.iam.gserviceaccount.com\n',
            stderr: ''
          }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
    },
    fetchImpl: async (url) => {
      if (url.includes('cloudresourcemanager') && !url.includes('testIamPermissions')) {
        return new Response(
          JSON.stringify({ projectNumber: '123456789012', name: 'VPC', lifecycleState: 'ACTIVE' }),
          { status: 200 }
        )
      }
      if (url.includes('testIamPermissions')) {
        return new Response(JSON.stringify({ permissions: ALL_GRANTED_PERMS }), { status: 200 })
      }
      if (url.includes('chatAppConfig')) {
        return new Response(
          JSON.stringify({
            error: {
              code: 403,
              message: 'Request is prohibited by organization policy (VPC Service Controls).',
              details: [{ reason: 'VPC_SERVICE_CONTROLS' }]
            }
          }),
          { status: 403 }
        )
      }
      return new Response('{}', { status: 200 })
    }
  })

  const pf = await vpcClient.runProjectPreflight({
    projectId: 'example-gchat-project',
    account: 'owner@example.com',
    secretsProtection: 'os-keyring'
  })
  assert.equal(pf.preflight.state, 'error')
  assert.ok(pf.preflight.detail?.includes('VPC Service Controls'))
  assert.ok(pf.preflight.detail?.includes('impersonate_service_account'))

  // GCP-39: fetchJson aborts when timeout elapses
  let sawAbort = false
  const timeoutClient = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    exec: { exists: () => true, execFile: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }) },
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          sawAbort = true
          reject(new Error('aborted'))
        })
      })
  })
  let timedOut = false
  try {
    await timeoutClient.fetchJson('https://example.invalid/test', 'tok', { timeoutMs: 15 })
  } catch {
    timedOut = true
  }
  assert.equal(sawAbort, true)
  assert.equal(timedOut, true)
})
