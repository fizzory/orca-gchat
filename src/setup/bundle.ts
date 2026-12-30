// Credential-free Setup Profile export/import and paused himmes [chat] TOML importer.
import { isValidSubscriptionPath } from '../gchat/pubsub'
import type { MarkupSyntax } from '../gchat/markdown'
import type { AuthMode } from '../protocol'
import type { StoredConnection } from '../core/store'
import { PROJECT_ID_RE } from './gcloud'

export const SETUP_PROFILE_KIND = 'orca-gchat-setup-profile'
export const SETUP_PROFILE_VERSION = 1
const MAX_IMPORT_BYTES = 64 * 1024

export type SetupProfileV1 = {
  kind: typeof SETUP_PROFILE_KIND
  schemaVersion: typeof SETUP_PROFILE_VERSION
  issuedAt: string
  expiresAt?: string
  appDisplayName: string
  projectId: string
  projectNumber: string
  topic: string
  subscription: string
  runtimeSaEmail: string
  authMode: AuthMode
  markupSyntax: MarkupSyntax
}

export type HimmesChatConfig = {
  project: string
  subscription: string
  space: string
  saKeyPath: string
  saKeyPermissionWarning?: string
}

const FORBIDDEN_SECRET_FIELDS = new Set([
  'private_key',
  'private_key_id',
  'sa_key_json',
  'serviceAccountKey',
  'access_token',
  'alert_webhook'
])

export function exportSetupProfile(conn: StoredConnection, nowMs = Date.now()): string {
  const profile: SetupProfileV1 = {
    kind: SETUP_PROFILE_KIND,
    schemaVersion: SETUP_PROFILE_VERSION,
    issuedAt: new Date(nowMs).toISOString(),
    appDisplayName: conn.appDisplayName,
    projectId: conn.projectId,
    projectNumber: conn.projectNumber,
    topic: conn.topic,
    subscription: conn.subscription,
    runtimeSaEmail: conn.runtimeSaEmail,
    authMode: conn.authMode,
    markupSyntax: conn.markupSyntax
  }
  return JSON.stringify(profile, null, 2)
}

const TOPIC_PATH_RE = /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/topics\/[A-Za-z0-9._~+%:-]+$/
const SUBSCRIPTION_PROJECT_RE = /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/subscriptions\/[^/]+$/
const SA_EMAIL_RE =
  /^[a-z][a-z0-9-]{0,28}[a-z0-9]@([a-z][a-z0-9-]{4,28}[a-z0-9])\.iam\.gserviceaccount\.com$/

export function parseSetupProfile(rawJson: string, nowMs = Date.now()): SetupProfileV1 {
  if (Buffer.byteLength(rawJson, 'utf8') > MAX_IMPORT_BYTES) {
    throw new Error('Setup profile exceeds the 64 KiB size limit.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    throw new Error('Setup profile is not valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Setup profile must be a JSON object.')
  }
  const obj = parsed as Record<string, unknown>

  // Strictly reject credential-bearing bundles!
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SECRET_FIELDS.has(key)) {
      throw new Error(
        `Setup profiles must be credential-free (unexpected field "${key}").`
      )
    }
  }
  if (obj.kind !== SETUP_PROFILE_KIND) {
    throw new Error('Unrecognized setup profile format.')
  }
  if (obj.schemaVersion !== SETUP_PROFILE_VERSION) {
    throw new Error(`Unsupported setup profile schemaVersion: ${String(obj.schemaVersion)}.`)
  }
  let expiresAt: string | undefined
  if (obj.expiresAt !== undefined) {
    if (typeof obj.expiresAt !== 'string' || !obj.expiresAt.trim()) {
      throw new Error('Setup profile has an invalid expiresAt timestamp (expected ISO-8601 string).')
    }
    const exp = Date.parse(obj.expiresAt)
    if (!Number.isFinite(exp)) {
      throw new Error('Setup profile has an invalid expiresAt timestamp (expected ISO-8601 string).')
    }
    if (exp < nowMs) {
      throw new Error('Setup profile has expired.')
    }
    expiresAt = obj.expiresAt.trim()
  }

  const projectId = typeof obj.projectId === 'string' ? obj.projectId.trim() : ''
  const projectNumber = typeof obj.projectNumber === 'string' ? obj.projectNumber.trim() : ''
  const topic = typeof obj.topic === 'string' ? obj.topic.trim() : ''
  const subscription = typeof obj.subscription === 'string' ? obj.subscription.trim() : ''
  const runtimeSaEmail = typeof obj.runtimeSaEmail === 'string' ? obj.runtimeSaEmail.trim() : ''
  const appDisplayName = typeof obj.appDisplayName === 'string' ? obj.appDisplayName.trim() : ''

  if (!PROJECT_ID_RE.test(projectId)) throw new Error('Setup profile has an invalid projectId.')
  if (!/^\d{6,20}$/.test(projectNumber)) throw new Error('Setup profile has an invalid projectNumber.')

  const topicMatch = TOPIC_PATH_RE.exec(topic)
  if (!topicMatch) {
    throw new Error('Setup profile has an invalid topic path.')
  }
  if (topicMatch[1] !== projectId) {
    throw new Error(
      `Setup profile topic belongs to project "${topicMatch[1]}", expected "${projectId}".`
    )
  }

  if (!isValidSubscriptionPath(subscription)) {
    throw new Error('Setup profile has an invalid subscription path.')
  }
  const subMatch = SUBSCRIPTION_PROJECT_RE.exec(subscription)
  if (!subMatch || subMatch[1] !== projectId) {
    throw new Error(
      `Setup profile subscription belongs to project "${subMatch?.[1] ?? 'unknown'}", expected "${projectId}".`
    )
  }

  const saMatch = SA_EMAIL_RE.exec(runtimeSaEmail)
  if (!saMatch) {
    throw new Error(
      'Setup profile has an invalid runtimeSaEmail (expected <name>@<project>.iam.gserviceaccount.com).'
    )
  }
  if (saMatch[1] !== projectId) {
    throw new Error(
      `Setup profile runtimeSaEmail belongs to project "${saMatch[1]}", expected "${projectId}".`
    )
  }

  if (!appDisplayName) throw new Error('Setup profile is missing appDisplayName.')

  const authMode: AuthMode = obj.authMode === 'keyless' ? 'keyless' : 'sa-key'
  const markupSyntax: MarkupSyntax =
    obj.markupSyntax === 'MARKUP_SYNTAX_CHAT'
      ? 'MARKUP_SYNTAX_CHAT'
      : 'MARKUP_SYNTAX_MARKDOWN'

  return {
    kind: SETUP_PROFILE_KIND,
    schemaVersion: SETUP_PROFILE_VERSION,
    issuedAt: typeof obj.issuedAt === 'string' ? obj.issuedAt : new Date(nowMs).toISOString(),
    ...(expiresAt ? { expiresAt } : {}),
    appDisplayName,
    projectId,
    projectNumber,
    topic,
    subscription,
    runtimeSaEmail,
    authMode,
    markupSyntax
  }
}

/** Strict minimal TOML parser that reads ONLY the `[chat]` section and skips unrelated sections/secrets. */
export function parseHimmesChatToml(tomlText: string): HimmesChatConfig {
  if (Buffer.byteLength(tomlText, 'utf8') > MAX_IMPORT_BYTES) {
    throw new Error('himmes config exceeds the 64 KiB size limit.')
  }
  const lines = tomlText.replace(/\r\n/g, '\n').split('\n')
  let inChat = false
  const values: Record<string, string> = {}

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const sectionMatch = /^\[([A-Za-z0-9_.-]+)\]\s*(?:#.*)?$/.exec(trimmed)
    if (sectionMatch) {
      inChat = sectionMatch[1] === 'chat'
      continue
    }
    if (!inChat) continue

    // Reject multiline/array syntax cleanly rather than mis-parsing.
    if (trimmed.includes('"""') || trimmed.includes("'''")) {
      throw new Error('Unsupported multiline string in [chat] section.')
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(trimmed)
    if (!kv) {
      throw new Error(`Unsupported TOML syntax in [chat]: ${trimmed.slice(0, 60)}`)
    }
    const key = kv[1]
    if (key !== 'project' && key !== 'subscription' && key !== 'space' && key !== 'sa_key') {
      continue // ignore unknown or unrelated keys
    }
    let val = kv[2].trim()
    if (val.startsWith('"')) {
      const end = val.indexOf('"', 1)
      if (end === -1) throw new Error(`Unterminated string for [chat].${key}.`)
      val = val.slice(1, end).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    } else if (val.startsWith("'")) {
      const end = val.indexOf("'", 1)
      if (end === -1) throw new Error(`Unterminated literal string for [chat].${key}.`)
      val = val.slice(1, end)
    } else {
      val = val.replace(/\s+#.*$/, '').trim()
    }
    values[key] = val
  }

  const project = values.project ?? ''
  const subscription = values.subscription ?? ''
  const space = values.space ?? ''
  const saKeyPath = values.sa_key ?? ''
  if (!project || !subscription || !space) {
    throw new Error('himmes [chat] section requires project, subscription, and space.')
  }
  return { project, subscription, space, saKeyPath }
}

export async function loadLocalConfigFile(
  rawPath: string
): Promise<{
  resolvedPath: string
  kind: 'profile' | 'himmes'
  content: string
  permissionWarning?: string
}> {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')

  const trimmed = rawPath.trim()
  if (!trimmed) throw new Error('Enter a local file path to import.')
  const expanded = trimmed.startsWith('~/')
    ? path.join(os.homedir(), trimmed.slice(2))
    : trimmed
  if (!path.isAbsolute(expanded)) {
    throw new Error('Config path must be an absolute path (or start with ~/ ).')
  }
  const stat = fs.statSync(expanded)
  if (!stat.isFile()) {
    throw new Error('Config path must point to a regular file.')
  }
  if (stat.size > MAX_IMPORT_BYTES) {
    throw new Error('Config file exceeds the 64 KiB limit.')
  }
  const mode = stat.mode & 0o077
  const permissionWarning =
    mode !== 0 ? 'File is readable by other local users (consider chmod 600).' : undefined
  const content = fs.readFileSync(expanded, 'utf8')
  const kind = expanded.toLowerCase().endsWith('.toml') ? 'himmes' : 'profile'
  return { resolvedPath: expanded, kind, content, permissionWarning }
}
