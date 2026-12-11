import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Small, strict helpers for sign-in tokens.
 * - Access token: a signed JWT (HS256) that lives for one hour. Only this server can sign it.
 * - Refresh token / email link token: long random values. Only their SHA-256 hash is stored,
 *   so a copy of the database cannot be used to sign in.
 */

export const ACCESS_TOKEN_SECONDS = 60 * 60
const AUDIENCE = 'academy'

export class TokenConfigError extends Error {}

export function jwtSecret() {
  const secret = process.env.AUTH_JWT_SECRET?.trim() ?? ''
  if (secret.length < 32) throw new TokenConfigError('AUTH_JWT_SECRET must be set to at least 32 characters.')
  return secret
}

function b64(value: Buffer | string) {
  return Buffer.from(value).toString('base64url')
}

const HEADER = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))

export interface AccessClaims {
  sub: string
  sid: string
  email: string
  iat: number
  exp: number
  aud: string
}

function sign(input: string, secret: string) {
  return createHmac('sha256', secret).update(input).digest()
}

export function signAccessToken(userId: string, sessionId: string, email: string, now = Date.now()) {
  const iat = Math.floor(now / 1000)
  const claims: AccessClaims = { sub: userId, sid: sessionId, email, iat, exp: iat + ACCESS_TOKEN_SECONDS, aud: AUDIENCE }
  const body = `${HEADER}.${b64(JSON.stringify(claims))}`
  return { token: `${body}.${b64(sign(body, jwtSecret()))}`, expiresAt: claims.exp }
}

/** Returns the claims of a valid, unexpired token signed by this server, otherwise null. */
export function verifyAccessToken(token: string, now = Date.now()): AccessClaims | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [header, payload, signature] = parts as [string, string, string]
  // Only the exact header we issue is accepted, so "alg: none" and algorithm-swap tricks are refused.
  if (header !== HEADER) return null
  const expected = sign(`${header}.${payload}`, jwtSecret())
  const given = Buffer.from(signature, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  let claims: Partial<AccessClaims>
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<AccessClaims>
  } catch {
    return null
  }
  if (
    typeof claims.sub !== 'string' || typeof claims.sid !== 'string' || typeof claims.email !== 'string' ||
    typeof claims.exp !== 'number' || claims.aud !== AUDIENCE
  ) {
    return null
  }
  if (claims.exp * 1000 <= now) return null
  return claims as AccessClaims
}

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url')
}

export function hashToken(value: string) {
  return createHash('sha256').update(value).digest('base64url')
}

/** Compares two hashes without leaking timing information. */
export function sameHash(a: string, b: string) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
