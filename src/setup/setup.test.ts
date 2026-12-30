// Offline unit tests for Phase 4 setup engine, pairing manager, Setup Profile, and himmes TOML importer.
import { generateKeyPairSync } from 'node:crypto'
import { assert, test } from 'orca/testing'
import type { TransportAdapter } from '../gchat/transport'
import { exportSetupProfile, parseHimmesChatToml, parseSetupProfile } from './bundle'
import { GcloudClient, ProvisioningManager } from './gcloud'
import { generatePairingCode, PairingManager } from './pairing'

function makeTestSaKeyJson(): string {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  })
  return JSON.stringify({
    type: 'service_account',
    project_id: 'example-gchat-project',
    private_key_id: 'k-orphan-1',
    private_key: privateKey,
    client_email: 'orca-gchat-bot@example-gchat-project.iam.gserviceaccount.com',
    token_uri: 'https://oauth2.googleapis.com/token'
  })
}

test('gcloud: enforces non-interactive env/--quiet, detects reauth, collision, and org-policy keyless fallback', async () => {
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
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify({ booleanPolicy: { enforced: true } }),
            stderr: ''
          }
        }
        return { ok: true, exitCode: 0, stdout: '[]', stderr: '' }
      }
    },
    fetchImpl: async (url) => {
      if (url.includes('cloudresourcemanager') && !url.includes('testIamPermissions')) {
        return new Response(
          JSON.stringify({ projectNumber: '123456789012', name: 'Orca Bot - Example' }),
          { status: 200 }
        )
      }
      if (url.includes('testIamPermissions')) {
        return new Response(JSON.stringify({ permissions: [] }), { status: 200 })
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
  assert.equal(res.preflight.state, 'collision')
  assert.equal(res.preflight.existingApp?.displayName, 'Orca Bot Test')
  assert.equal(res.preflight.authMode, 'keyless')
  assert.equal(res.preflight.keyPolicyBlocked, true)
  assert.equal(res.preflight.billingEnabled, false)
})

test('provisioning: revokes orphan SA key if secrets.set fails, and falls back to needs-console on chatAppConfig 403', async () => {
  const keyJson = makeTestSaKeyJson()
  let deletedKeyId = ''
  let authzCalls = 0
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
  const updates: string[] = []
  const storeMap = new Map<string, string>()
  let threw = false
  try {
    await mgr.run({
      jobId: 'job-1',
      projectId: 'example-gchat-project',
      projectNumber: '123456789012',
      displayName: 'Orca Test',
      account: 'u@t',
      authMode: 'sa-key',
      secretsProtection: 'os-keyring',
      retryTiming: { authzAttempts: 3, authzBaseMs: 1 },
      onProgress: (j) => updates.push(j.status),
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
  assert.ok(updates.includes('needs-console'))
  assert.equal(deletedKeyId, 'k-orphan-1')
})

test('pairing: unambiguous code, rejects backlog & unverified DM, sends verified reply before success', async () => {
  const code = generatePairingCode()
  assert.ok(/^ORCA-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/.test(code))

  let replied = 0
  let now = 1_000_000
  const transport: TransportAdapter = {
    createMessage: async (spaceName, body) => {
      replied += 1
      return { name: `${spaceName}/messages/ACK`, threadName: null, text: body.text ?? '' }
    },
    patchMessage: async (name) => ({ name, threadName: null, text: '' }),
    getSpace: async (name) => ({
      name,
      displayName: '',
      spaceType: 'DIRECT_MESSAGE',
      singleUserBotDm: false // simulate human-to-human DM
    }),
    findDirectMessage: async () => null,
    listSpaces: async () => [],
    postChunked: async () => ({ threadName: null, messageNames: [] })
  }

  const pairing = new PairingManager({
    getTransport: async () => transport,
    onUpdate: () => {},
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
      senderEmail: 'o@t',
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

  // Non-bot human-to-human DM is rejected.
  const h2hMatched = await pairing.tryMatch(
    {
      kind: 'message',
      format: 'addon',
      senderId: 'users/1',
      senderName: 'Owner',
      senderEmail: 'o@t',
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

  // Fresh verified bot DM matches once and confirms with a verified reply.
  const okMatched = await pairing.tryMatch(
    {
      kind: 'message',
      format: 'addon',
      senderId: 'users/1',
      senderName: 'Owner',
      senderEmail: 'o@t',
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
  const confirmed = await pairing.confirm(true, '@Orca Test')
  assert.equal(confirmed.ok, true)
  assert.equal(replied, 1)
})

test('bundle: Setup Profile rejects embedded secrets and himmes TOML skips alert_webhook', () => {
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
    operatorAccount: 'u@t',
    hostMachineLabel: 'this Mac',
    desiredState: 'paused',
    lastPullAt: null,
    lastEventAt: null,
    totalTurnsCompleted: 0,
    proactiveReady: true
  })
  const parsed = parseSetupProfile(exported)
  assert.equal(parsed.projectId, 'example-gchat-project')

  const badObj = { ...JSON.parse(exported), private_key: 'secret' }
  assert.throws(() => parseSetupProfile(JSON.stringify(badObj)), /credential-free/)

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

test('prepareExistingConnection discovers spike subscription, binds subscriber, stores SA key once, and reuses it', async () => {
  const keyJson = makeTestSaKeyJson()
  let keyCreateCount = 0
  const boundSubMembers: string[] = []
  const storeMap = new Map<string, string>()

  const gcloud = new GcloudClient({
    getGcloudBin: async () => '/gcloud',
    sleep: async () => {},
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        const joined = args.join(' ')
        if (joined.includes('list-subscriptions')) {
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify([
              'projects/example-gchat-project/subscriptions/other-sub',
              'projects/example-gchat-project/subscriptions/orca-gchat-spike-sub'
            ]),
            stderr: ''
          }
        }
        if (joined.includes('service-accounts describe')) {
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        if (joined.includes('subscriptions add-iam-policy-binding')) {
          boundSubMembers.push(args[3])
          return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
        }
        if (joined.includes('keys create -')) {
          keyCreateCount += 1
          return { ok: true, exitCode: 0, stdout: keyJson, stderr: '' }
        }
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '' }
      }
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
    topic: 'projects/example-gchat-project/topics/orca-gchat-spike',
    account: 'owner@example.com',
    authMode: 'sa-key',
    markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
    secretsProtection: 'os-keyring',
    secrets
  })

  assert.equal(first.subscription, 'projects/example-gchat-project/subscriptions/orca-gchat-spike-sub')
  assert.equal(first.appDisplayName, '@Orca Bot Test')
  assert.equal(first.authMode, 'sa-key')
  assert.equal(keyCreateCount, 1)
  assert.equal(boundSubMembers[0], 'orca-gchat-spike-sub')

  const second = await mgr.prepareExistingConnection({
    projectId: 'example-gchat-project',
    projectNumber: '123456789012',
    displayName: 'Orca Bot Test',
    topic: 'projects/example-gchat-project/topics/orca-gchat-spike',
    account: 'owner@example.com',
    authMode: 'sa-key',
    markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
    secretsProtection: 'os-keyring',
    secrets
  })

  assert.equal(second.subscription, 'projects/example-gchat-project/subscriptions/orca-gchat-spike-sub')
  assert.equal(keyCreateCount, 1) // reused stored SA key without creating a duplicate!
})

test('gcloud: startInteractiveSignIn uses --force and parses newly logged-in account; listProjects uses --limit=200', async () => {
  const seenArgs: Array<readonly string[]> = []
  const gcloud = new GcloudClient({
    getGcloudBin: async () => '/opt/homebrew/bin/gcloud',
    exec: {
      exists: () => true,
      execFile: async (_bin, args) => {
        seenArgs.push(args)
        const joined = args.join(' ')
        if (joined.startsWith('auth login')) {
          return {
            ok: true,
            exitCode: 0,
            stdout: '',
            stderr: 'You are now logged in as [fresh@example.com].\n'
          }
        }
        if (joined.startsWith('auth list')) {
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify([{ account: 'stale@example.com', status: 'ACTIVE' }]),
            stderr: ''
          }
        }
        if (joined.startsWith('projects list')) {
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify([
              { projectId: 'example-gchat-project', projectNumber: '123456789012', name: 'Example Chat' }
            ]),
            stderr: ''
          }
        }
        return { ok: true, exitCode: 0, stdout: '[]', stderr: '' }
      }
    }
  })

  const account = await gcloud.startInteractiveSignIn()
  assert.equal(account, 'fresh@example.com')
  assert.ok(seenArgs[0].includes('--force'))
  assert.ok(seenArgs[0].includes('--no-activate'))

  const projects = await gcloud.listProjects(account)
  assert.equal(projects.length, 1)
  assert.equal(projects[0].id, 'example-gchat-project')
  assert.ok(seenArgs[1].includes('--limit=200'))
  assert.ok(seenArgs[1].includes('--account=fresh@example.com'))
})
