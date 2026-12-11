import { createHash } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'

/**
 * Who is calling? Checks the access token sent by the browser: a Supabase token, or one of our own
 * MongoDB sign-in tokens when AUTH_BACKEND=mongodb. Results are cached briefly so each request does not
 * need a database round trip.
 */

export interface AuthUser {
  id: string
  email: string
  createdAt: string | null
  metadata: Record<string, unknown>
}

export type TokenVerifier = (token: string) => Promise<AuthUser | null>

export class AuthError extends Error {
  readonly status: number
  constructor(message: string, status = 401) {
    super(message)
    this.status = status
  }
}

function env(name: string) {
  return process.env[name]?.trim() || ''
}

let supabase: SupabaseClient | null = null

function supabaseForVerification() {
  const url = env('SUPABASE_URL') || env('VITE_SUPABASE_URL')
  const anon = env('SUPABASE_ANON_KEY') || env('VITE_SUPABASE_ANON_KEY')
  if (!url || !anon) throw new AuthError('Sign-in is not configured on the server.', 503)
  if (!supabase) supabase = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } })
  return supabase
}

const supabaseVerifier: TokenVerifier = async (token) => {
  const { data, error } = await supabaseForVerification().auth.getUser(token)
  if (error || !data.user) return null
  return {
    id: data.user.id,
    email: data.user.email ?? '',
    createdAt: data.user.created_at ?? null,
    metadata: (data.user.user_metadata ?? {}) as Record<string, unknown>,
  }
}

const mongoVerifier: TokenVerifier = async (token) => {
  // Loaded on first use, which keeps the login module out of Supabase-only deployments.
  const { verifyMongoAccessToken } = await import('./login/accounts.js')
  return verifyMongoAccessToken(token)
}

let testVerifier: TokenVerifier | null = null

function verifier(token: string) {
  if (testVerifier) return testVerifier(token)
  return isMongoAuth() ? mongoVerifier(token) : supabaseVerifier(token)
}

/** Tests only: replace the real check with a fake verifier. */
export function setTokenVerifierForTests(next: TokenVerifier | null) {
  testVerifier = next
  tokenCache.clear()
}

/** Tests only: forget cached tokens. */
export function clearTokenCacheForTests() {
  tokenCache.clear()
}

/** After sign-out, a cached token must stop working at once on this server instance. */
export function forgetToken(token: string) {
  if (token) tokenCache.delete(tokenKey(token))
}

const CACHE_MS = 60_000
const CACHE_MAX = 1_000
const tokenCache = new Map<string, { user: AuthUser; until: number }>()

function tokenKey(token: string) {
  return createHash('sha256').update(token).digest('base64url')
}

export function bearerToken(request: Request) {
  const header = request.headers.get('authorization') ?? ''
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : ''
}

/** Returns the signed-in user, null when no token was sent, or throws when the token is invalid. */
export async function authenticate(request: Request): Promise<AuthUser | null> {
  const token = bearerToken(request)
  if (!token) return null
  if (token.length > 8_192) throw new AuthError('Your session expired. Sign in again.')
  const key = tokenKey(token)
  const cached = tokenCache.get(key)
  if (cached && cached.until > Date.now()) return cached.user

  const user = await verifier(token)
  if (!user) {
    tokenCache.delete(key)
    throw new AuthError('Your session expired. Sign in again.')
  }
  if (tokenCache.size >= CACHE_MAX) {
    const oldest = tokenCache.keys().next().value
    if (oldest) tokenCache.delete(oldest)
  }
  tokenCache.set(key, { user, until: Date.now() + CACHE_MS })
  return user
}

export async function requireAuth(request: Request) {
  const user = await authenticate(request)
  if (!user) throw new AuthError('Sign in to continue.')
  return user
}

export function isMongoBackend() {
  return env('DATA_BACKEND').toLowerCase() === 'mongodb'
}

/** Sign-in on MongoDB as well. Profiles live in MongoDB, so this needs the MongoDB data backend too. */
export function isMongoAuth() {
  return isMongoBackend() && env('AUTH_BACKEND').toLowerCase() === 'mongodb'
}
