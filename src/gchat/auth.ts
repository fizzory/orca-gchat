// Dual runtime Google OAuth2 authentication: OS-keyring SA key (RS256 JWT) and keyless impersonation.
import { createSign } from 'node:crypto'

export const GCHAT_SCOPE = 'https://www.googleapis.com/auth/chat.bot'
export const PUBSUB_SCOPE = 'https://www.googleapis.com/auth/pubsub'

const ALLOWED_TOKEN_URIS = new Set([
  'https://oauth2.googleapis.com/token',
  'https://www.googleapis.com/oauth2/v4/token'
])

const EARLY_REFRESH_MARGIN_MS = 120_000
const DEFAULT_TOKEN_LIFETIME_SEC = 3600
const JWT_IAT_BACKDATE_SEC = 30
export const DEFAULT_HTTP_TIMEOUT_MS = 20_000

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

export function isContextAwareAccessText(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    lower.includes('context aware access') ||
    lower.includes('context-aware access')
  )
}

export function parseGoogleApiErrorReason(text: string): string | null {
  if (!text || !text.trim()) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const root = parsed as Record<string, unknown>
  const errObj =
    root.error && typeof root.error === 'object' && !Array.isArray(root.error)
      ? (root.error as Record<string, unknown>)
      : root
  const details = Array.isArray(errObj.details) ? errObj.details : []
  for (const item of details) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const reason = (item as Record<string, unknown>).reason
    if (typeof reason === 'string' && reason.trim()) {
      return reason.trim()
    }
  }
  return null
}

export function isScopeErrorText(text: string): boolean {
  const lower = text.toLowerCase()
  if (
    lower.includes('insufficient authentication scopes') ||
    lower.includes('access_token_scope_insufficient') ||
    lower.includes('insufficientpermissions')
  ) {
    return true
  }
  return parseGoogleApiErrorReason(text) === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT'
}

export function isReauthErrorText(text: string): boolean {
  const lower = text.toLowerCase()
  // Exclude service-account credential hints and Context-Aware Access blocks that interactive re-login cannot fix.
  if (
    lower.includes('--cred-file') ||
    lower.includes('activate-service-account') ||
    isContextAwareAccessText(text)
  ) {
    return false
  }
  return (
    lower.includes('reauthentication required') ||
    lower.includes('reauthentication failed') ||
    lower.includes('reauth is required') ||
    lower.includes('invalid_rapt') ||
    lower.includes('refresherror') ||
    lower.includes('invalid_grant') ||
    lower.includes('cannot prompt for password') ||
    (lower.includes('please run') && lower.includes('auth login')) ||
    lower.includes('token has expired') ||
    lower.includes('token has been expired or revoked') ||
    lower.includes('credentials are no longer valid') ||
    lower.includes('unauthenticated') ||
    lower.includes('invalid authentication credentials') ||
    lower.includes('does not have any valid credentials') ||
    lower.includes('insufficient authentication scopes') ||
    lower.includes('google cloud session expired')
  )
}

function makeAbortError(): Error {
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(makeAbortError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeAbortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

export async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit | undefined,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS
): Promise<Response> {
  const callerSignal = init?.signal
  if (callerSignal?.aborted) {
    throw makeAbortError()
  }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onCallerAbort = () => controller.abort()
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } catch (err) {
    if (timedOut && !callerSignal?.aborted) {
      throw new Error(`HTTP request timed out after ${timeoutMs}ms`)
    }
    throw err
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', onCallerAbort)
  }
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
  timeoutMs?: number
}

export class SaKeyTokenProvider implements TokenProvider {
  private readonly key: ServiceAccountKeyJson
  private readonly fetchImpl: FetchLike
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly cache = new Map<string, CachedToken>()
  private readonly inFlight = new Map<string, Promise<string>>()

  constructor(options: SaKeyProviderOptions) {
    this.key = options.key
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.now = options.now ?? (() => Date.now())
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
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
    if (signal?.aborted) {
      throw makeAbortError()
    }
    const cached = this.cache.get(scope)
    if (cached && cached.expiresAtMs - EARLY_REFRESH_MARGIN_MS > this.now()) {
      return cached.token
    }
    let promise = this.inFlight.get(scope)
    if (!promise) {
      // Detach shared mint from any individual caller's AbortSignal so one abort does not poison concurrent waiters.
      promise = this.mintToken(scope).finally(() => {
        this.inFlight.delete(scope)
      })
      void promise.catch(() => {})
      this.inFlight.set(scope, promise)
    }
    return awaitWithAbort(promise, signal)
  }

  private createSignedJwt(scope: string, nowSec: number): string {
    const issuedAt = nowSec - JWT_IAT_BACKDATE_SEC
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
        iat: issuedAt,
        exp: issuedAt + DEFAULT_TOKEN_LIFETIME_SEC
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

  private async mintToken(scope: string): Promise<string> {
    const nowMs = this.now()
    const assertion = this.createSignedJwt(scope, Math.floor(nowMs / 1000))
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    })

    const res = await fetchWithTimeout(
      this.fetchImpl,
      this.key.token_uri,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString()
      },
      this.timeoutMs
    )

    const text = await res.text()
    if (!res.ok) {
      const clockHint = text.toLowerCase().includes('invalid_grant')
        ? ' Verify your system clock is accurate and that the service account key has not been revoked.'
        : ''
      throw new AuthError(
        'token_exchange_failed',
        `Google OAuth2 token exchange failed (HTTP ${res.status}): ${redactErrorBody(text)}${clockHint}`,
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
  timeoutMs?: number
}

export class KeylessImpersonationTokenProvider implements TokenProvider {
  private readonly saEmail: string
  private readonly projectId: string
  private readonly getOperatorAccessToken: (signal?: AbortSignal) => Promise<string>
  private readonly fetchImpl: FetchLike
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly cache = new Map<string, CachedToken>()
  private readonly inFlight = new Map<string, Promise<string>>()

  constructor(options: KeylessProviderOptions) {
    this.saEmail = options.serviceAccountEmail
    this.projectId = options.projectId
    this.getOperatorAccessToken = options.getOperatorAccessToken
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.now = options.now ?? (() => Date.now())
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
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
    if (signal?.aborted) {
      throw makeAbortError()
    }
    const cached = this.cache.get(scope)
    if (cached && cached.expiresAtMs - EARLY_REFRESH_MARGIN_MS > this.now()) {
      return cached.token
    }
    let promise = this.inFlight.get(scope)
    if (!promise) {
      // Detach shared mint from any individual caller's AbortSignal so one abort does not poison concurrent waiters.
      promise = this.mintImpersonatedToken(scope).finally(() => {
        this.inFlight.delete(scope)
      })
      void promise.catch(() => {})
      this.inFlight.set(scope, promise)
    }
    return awaitWithAbort(promise, signal)
  }

  private async mintImpersonatedToken(scope: string): Promise<string> {
    let operatorToken: string
    try {
      operatorToken = await this.getOperatorAccessToken()
    } catch (err) {
      if (err instanceof AuthError) throw err
      const errCode =
        err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : null
      if (errCode === 'reauth_required') {
        throw new AuthError(
          'reauth_required',
          'Google Cloud session expired. Sign in again to refresh keyless credentials.'
        )
      }
      const msg = err instanceof Error ? err.message : String(err)
      if (isContextAwareAccessText(msg)) {
        throw new AuthError(
          'impersonation_denied',
          `Access blocked by Google Workspace Context-Aware Access policy. Signing in again will not resolve this; contact your Workspace administrator. (${redactErrorBody(msg)})`
        )
      }
      if (isScopeErrorText(msg)) {
        throw new AuthError(
          'reauth_required',
          'Google Cloud credentials have insufficient authentication scopes. Sign in again to grant the required scopes.'
        )
      }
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
    const res = await fetchWithTimeout(
      this.fetchImpl,
      endpoint,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${operatorToken}`,
          'content-type': 'application/json',
          'x-goog-user-project': this.projectId
        },
        body: JSON.stringify({
          scope: [scope],
          lifetime: `${DEFAULT_TOKEN_LIFETIME_SEC}s`
        })
      },
      this.timeoutMs
    )

    const text = await res.text()
    if (!res.ok) {
      if (isContextAwareAccessText(text)) {
        throw new AuthError(
          'impersonation_denied',
          `Access blocked by Google Workspace Context-Aware Access policy for ${this.saEmail}. Signing in again will not resolve this; contact your Workspace administrator.`,
          res.status
        )
      }
      const reason = parseGoogleApiErrorReason(text)
      if (reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' || isScopeErrorText(text)) {
        throw new AuthError(
          'reauth_required',
          'Google Cloud credentials have insufficient authentication scopes. Sign in again to refresh keyless credentials with required scopes.',
          res.status
        )
      }
      if (res.status === 401 || isReauthErrorText(text)) {
        throw new AuthError(
          'reauth_required',
          'Google Cloud session expired. Sign in again to refresh keyless credentials.',
          res.status
        )
      }
      if (res.status === 403) {
        if (reason === 'SERVICE_DISABLED') {
          throw new AuthError(
            'impersonation_denied',
            `IAM Service Account Credentials API (iamcredentials.googleapis.com) is disabled in project ${this.projectId}. Enable the API and retry.`,
            res.status
          )
        }
        if (reason === 'USER_PROJECT_DENIED') {
          throw new AuthError(
            'impersonation_denied',
            `Operator account lacks serviceusage.services.use permission (roles/serviceusage.serviceUsageConsumer) on project ${this.projectId}. Grant this role and retry.`,
            res.status
          )
        }
        if (reason === 'VPC_SERVICE_CONTROLS' || /vpc service controls/i.test(text)) {
          throw new AuthError(
            'impersonation_denied',
            `Request blocked by VPC Service Controls perimeter on project ${this.projectId}. Ask your GCP administrator to allow access.`,
            res.status
          )
        }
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
