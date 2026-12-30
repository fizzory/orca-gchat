// Dual runtime Google OAuth2 authentication: OS-keyring SA key (RS256 JWT) and keyless impersonation.
import { createSign } from 'node:crypto'

export const GCHAT_SCOPE = 'https://www.googleapis.com/auth/chat.bot'
export const PUBSUB_SCOPE = 'https://www.googleapis.com/auth/pubsub'
export const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'

const ALLOWED_TOKEN_URIS = new Set([
  'https://oauth2.googleapis.com/token',
  'https://www.googleapis.com/oauth2/v4/token'
])

const EARLY_REFRESH_MARGIN_MS = 120_000
const DEFAULT_TOKEN_LIFETIME_SEC = 3600

export type AuthErrorCode =
  | 'reauth_required'
  | 'invalid_key'
  | 'token_exchange_failed'
  | 'impersonation_denied'
  | 'keyring_unavailable'

export class AuthError extends Error {
  readonly code: AuthErrorCode
  readonly status?: number

  constructor(code: AuthErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'AuthError'
    this.code = code
    this.status = status
  }
}

export type ServiceAccountKeyJson = {
  type: 'service_account'
  project_id: string
  private_key_id: string
  private_key: string
  client_email: string
  token_uri: string
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface TokenProvider {
  getAccessToken(scope: string, signal?: AbortSignal): Promise<string>
  invalidate(scope?: string): void
  getMode(): 'sa-key' | 'keyless'
  getPrincipalEmail(): string
}

type CachedToken = {
  token: string
  expiresAtMs: number
}

export function saSecretKey(connectionId: string): string {
  return `sa:${connectionId}`
}

export function isReauthErrorText(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    lower.includes('reauthentication required') ||
    lower.includes('reauthentication failed') ||
    lower.includes('refresherror') ||
    lower.includes('invalid_grant') ||
    lower.includes('cannot prompt for password') ||
    lower.includes('please run') && lower.includes('auth login') ||
    lower.includes('token has expired') ||
    lower.includes('credentials are no longer valid')
  )
}

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function assertNonEmptyString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key]
  if (typeof val !== 'string' || !val.trim()) {
    throw new AuthError('invalid_key', `Service account key is missing required field "${key}".`)
  }
  return val.trim()
}

export function validateServiceAccountKeyJson(raw: string): ServiceAccountKeyJson {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new AuthError('invalid_key', 'Service account key is not valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AuthError('invalid_key', 'Service account key must be a JSON object.')
  }
  const obj = parsed as Record<string, unknown>
  if (obj.type !== 'service_account') {
    throw new AuthError('invalid_key', 'JSON key must have type "service_account".')
  }
  const project_id = assertNonEmptyString(obj, 'project_id')
  const private_key_id = assertNonEmptyString(obj, 'private_key_id')
  const private_key = assertNonEmptyString(obj, 'private_key')
  const client_email = assertNonEmptyString(obj, 'client_email')
  const token_uri =
    typeof obj.token_uri === 'string' && obj.token_uri.trim()
      ? obj.token_uri.trim()
      : 'https://oauth2.googleapis.com/token'

  if (!ALLOWED_TOKEN_URIS.has(token_uri)) {
    throw new AuthError(
      'invalid_key',
      `Service account key token_uri is not an allowed Google OAuth endpoint.`
    )
  }
  if (!private_key.includes('-----BEGIN PRIVATE KEY-----')) {
    throw new AuthError('invalid_key', 'Service account private_key is missing a valid PEM header.')
  }
  if (!client_email.includes('@')) {
    throw new AuthError('invalid_key', 'Service account client_email is invalid.')
  }

  return {
    type: 'service_account',
    project_id,
    private_key_id,
    private_key,
    client_email,
    token_uri
  }
}

export function redactErrorBody(body: string, maxLen = 240): string {
  const sanitized = body
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_KEY]')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED_TOKEN]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
  return sanitized.length > maxLen ? `${sanitized.slice(0, maxLen)}…` : sanitized
}

export type SaKeyProviderOptions = {
  key: ServiceAccountKeyJson
  fetchImpl?: FetchLike
  now?: () => number
}

export class SaKeyTokenProvider implements TokenProvider {
  private readonly key: ServiceAccountKeyJson
  private readonly fetchImpl: FetchLike
  private readonly now: () => number
  private readonly cache = new Map<string, CachedToken>()
  private readonly inFlight = new Map<string, Promise<string>>()

  constructor(options: SaKeyProviderOptions) {
    this.key = options.key
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.now = options.now ?? (() => Date.now())
  }

  getMode(): 'sa-key' {
    return 'sa-key'
  }

  getPrincipalEmail(): string {
    return this.key.client_email
  }

  invalidate(scope?: string): void {
    if (scope) {
      this.cache.delete(scope)
      return
    }
    this.cache.clear()
  }

  async getAccessToken(scope: string, signal?: AbortSignal): Promise<string> {
    const cached = this.cache.get(scope)
    if (cached && cached.expiresAtMs - EARLY_REFRESH_MARGIN_MS > this.now()) {
      return cached.token
    }
    const existing = this.inFlight.get(scope)
    if (existing) return existing

    const promise = this.mintToken(scope, signal).finally(() => {
      this.inFlight.delete(scope)
    })
    this.inFlight.set(scope, promise)
    return promise
  }

  private createSignedJwt(scope: string, nowSec: number): string {
    const header = base64UrlEncode(
      JSON.stringify({
        alg: 'RS256',
        typ: 'JWT',
        kid: this.key.private_key_id
      })
    )
    const claim = base64UrlEncode(
      JSON.stringify({
        iss: this.key.client_email,
        scope,
        aud: this.key.token_uri,
        iat: nowSec,
        exp: nowSec + DEFAULT_TOKEN_LIFETIME_SEC
      })
    )
    const signingInput = `${header}.${claim}`
    let signature: Buffer
    try {
      const signer = createSign('RSA-SHA256')
      signer.update(signingInput)
      signer.end()
      signature = signer.sign(this.key.private_key)
    } catch {
      throw new AuthError('invalid_key', 'Failed to sign JWT with service account private key.')
    }
    return `${signingInput}.${base64UrlEncode(signature)}`
  }

  private async mintToken(scope: string, signal?: AbortSignal): Promise<string> {
    const nowMs = this.now()
    const assertion = this.createSignedJwt(scope, Math.floor(nowMs / 1000))
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    })

    const res = await this.fetchImpl(this.key.token_uri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal
    })

    const text = await res.text()
    if (!res.ok) {
      throw new AuthError(
        'token_exchange_failed',
        `Google OAuth2 token exchange failed (HTTP ${res.status}): ${redactErrorBody(text)}`,
        res.status
      )
    }

    let parsed: { access_token?: unknown; expires_in?: unknown }
    try {
      parsed = JSON.parse(text) as { access_token?: unknown; expires_in?: unknown }
    } catch {
      throw new AuthError('token_exchange_failed', 'Google OAuth2 returned invalid JSON.')
    }
    if (typeof parsed.access_token !== 'string' || !parsed.access_token) {
      throw new AuthError('token_exchange_failed', 'Google OAuth2 response omitted access_token.')
    }
    const expiresInSec =
      typeof parsed.expires_in === 'number' && parsed.expires_in > 0
        ? parsed.expires_in
        : DEFAULT_TOKEN_LIFETIME_SEC

    this.cache.set(scope, {
      token: parsed.access_token,
      expiresAtMs: nowMs + expiresInSec * 1000
    })
    return parsed.access_token
  }
}

export type KeylessProviderOptions = {
  serviceAccountEmail: string
  projectId: string
  getOperatorAccessToken: (signal?: AbortSignal) => Promise<string>
  fetchImpl?: FetchLike
  now?: () => number
}

export class KeylessImpersonationTokenProvider implements TokenProvider {
  private readonly saEmail: string
  private readonly projectId: string
  private readonly getOperatorAccessToken: (signal?: AbortSignal) => Promise<string>
  private readonly fetchImpl: FetchLike
  private readonly now: () => number
  private readonly cache = new Map<string, CachedToken>()
  private readonly inFlight = new Map<string, Promise<string>>()

  constructor(options: KeylessProviderOptions) {
    this.saEmail = options.serviceAccountEmail
    this.projectId = options.projectId
    this.getOperatorAccessToken = options.getOperatorAccessToken
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.now = options.now ?? (() => Date.now())
  }

  getMode(): 'keyless' {
    return 'keyless'
  }

  getPrincipalEmail(): string {
    return this.saEmail
  }

  invalidate(scope?: string): void {
    if (scope) {
      this.cache.delete(scope)
      return
    }
    this.cache.clear()
  }

  async getAccessToken(scope: string, signal?: AbortSignal): Promise<string> {
    const cached = this.cache.get(scope)
    if (cached && cached.expiresAtMs - EARLY_REFRESH_MARGIN_MS > this.now()) {
      return cached.token
    }
    const existing = this.inFlight.get(scope)
    if (existing) return existing

    const promise = this.mintImpersonatedToken(scope, signal).finally(() => {
      this.inFlight.delete(scope)
    })
    this.inFlight.set(scope, promise)
    return promise
  }

  private async mintImpersonatedToken(scope: string, signal?: AbortSignal): Promise<string> {
    let operatorToken: string
    try {
      operatorToken = await this.getOperatorAccessToken(signal)
    } catch (err) {
      if (err instanceof AuthError) throw err
      const msg = err instanceof Error ? err.message : String(err)
      if (isReauthErrorText(msg)) {
        throw new AuthError(
          'reauth_required',
          'Google Cloud session expired. Sign in again to refresh keyless credentials.'
        )
      }
      throw new AuthError(
        'token_exchange_failed',
        `Unable to obtain operator access token: ${redactErrorBody(msg)}`
      )
    }

    const endpoint = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(this.saEmail)}:generateAccessToken`
    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${operatorToken}`,
        'content-type': 'application/json',
        'x-goog-user-project': this.projectId
      },
      body: JSON.stringify({
        scope: [scope],
        lifetime: `${DEFAULT_TOKEN_LIFETIME_SEC}s`
      }),
      signal
    })

    const text = await res.text()
    if (!res.ok) {
      if (res.status === 401 || isReauthErrorText(text)) {
        throw new AuthError(
          'reauth_required',
          'Google Cloud session expired. Sign in again to refresh keyless credentials.',
          res.status
        )
      }
      if (res.status === 403) {
        throw new AuthError(
          'impersonation_denied',
          `Impersonation denied for ${this.saEmail}: ${redactErrorBody(text)}`,
          res.status
        )
      }
      throw new AuthError(
        'token_exchange_failed',
        `generateAccessToken failed (HTTP ${res.status}): ${redactErrorBody(text)}`,
        res.status
      )
    }

    let parsed: { accessToken?: unknown; expireTime?: unknown }
    try {
      parsed = JSON.parse(text) as { accessToken?: unknown; expireTime?: unknown }
    } catch {
      throw new AuthError('token_exchange_failed', 'generateAccessToken returned invalid JSON.')
    }
    if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
      throw new AuthError(
        'token_exchange_failed',
        'generateAccessToken response omitted accessToken.'
      )
    }

    const parsedExpire =
      typeof parsed.expireTime === 'string' ? Date.parse(parsed.expireTime) : NaN
    const expiresAtMs = Number.isFinite(parsedExpire)
      ? parsedExpire
      : this.now() + DEFAULT_TOKEN_LIFETIME_SEC * 1000

    this.cache.set(scope, {
      token: parsed.accessToken,
      expiresAtMs
    })
    return parsed.accessToken
  }
}
