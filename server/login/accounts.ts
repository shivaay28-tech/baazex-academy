import { randomUUID } from 'node:crypto'
import bcrypt from 'bcryptjs'
import { MongoServerError } from 'mongodb'
import { bearerToken, forgetToken, isMongoAuth, type AuthUser } from '../auth.js'
import { getDb } from '../db/mongo.js'
import { COLLECTIONS } from '../db/schema.js'
import { HttpError, json, readJsonBody, requireId } from '../data/http.js'
import { ensureProfile, requireAdmin } from '../data/users.js'
import { confirmEmail, MailConfigError, resetEmail, sendMail } from './mailer.js'
import { hashToken, randomToken, sameHash, signAccessToken, verifyAccessToken } from './tokens.js'

/**
 * Sign-in accounts stored in MongoDB (replaces Supabase Auth when AUTH_BACKEND=mongodb).
 * Passwords are kept only as bcrypt hashes. Accounts copied from Supabase keep their existing hash,
 * so nobody has to choose a new password.
 */

export interface AuthUserDoc {
  _id: string
  email: string
  /** bcrypt hash; empty when the account has no password yet (it can be set with "Forgot password"). */
  passwordHash: string
  emailConfirmedAt: Date | null
  metadata: Record<string, unknown>
  createdAt: Date
  updatedAt: Date
  lastSignInAt: Date | null
}

interface SessionDoc {
  _id: string
  userId: string
  refreshHash: string
  createdAt: Date
  lastUsedAt: Date
  expiresAt: Date
}

interface TokenDoc {
  _id: string
  userId: string
  purpose: 'confirm' | 'reset'
  createdAt: Date
  expiresAt: Date
}

const BCRYPT_COST = 10
const SESSION_DAYS = 30
const CONFIRM_HOURS = 24
const RESET_HOURS = 1
const MINUTE = 60_000
const HOUR = 60 * MINUTE

export const MESSAGES = {
  badLogin: 'Invalid email or password.',
  notConfirmed: 'Email not confirmed. Open the confirmation link we emailed you, then sign in.',
  expired: 'Your session expired. Sign in again.',
  checkEmail: 'Check your email to confirm the account, then sign in.',
  recoverSent: 'If an account exists for this email, a reset link has been sent.',
  askAdmin: 'To reset your password, please contact the academy admin.',
  badResetLink: 'This reset link is invalid or has expired. Ask for a new one.',
  wrongPassword: 'Current password is incorrect.',
  tooMany: 'Too many attempts. Please wait a few minutes and try again.',
  emailTaken: 'A user with this email address has already been registered.',
} as const

function env(name: string) {
  return process.env[name]?.trim() ?? ''
}

/** Email confirmation is on unless AUTH_EMAIL_CONFIRMATION=off (Supabase had it on). */
export function confirmationRequired() {
  return env('AUTH_EMAIL_CONFIRMATION').toLowerCase() !== 'off'
}

/** Links in emails always use the configured address, never one taken from the request. */
function siteUrl() {
  const site = env('AUTH_SITE_URL').replace(/\/+$/, '')
  if (!/^https?:\/\/[^/]+/.test(site)) throw new HttpError(503, 'Sign-in emails are not set up on this server (AUTH_SITE_URL).')
  return site
}

async function collections() {
  const db = await getDb()
  return {
    users: db.collection<AuthUserDoc>(COLLECTIONS.authUsers),
    sessions: db.collection<SessionDoc>(COLLECTIONS.authSessions),
    tokens: db.collection<TokenDoc>(COLLECTIONS.authTokens),
    throttle: db.collection<{ _id: string; count: number; expiresAt: Date }>(COLLECTIONS.authThrottle),
  }
}

// ---------- checks on what the user typed ----------

export function normalizeEmail(value: unknown) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (email.length < 3 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'Enter a valid email address.')
  }
  return email
}

export function checkNewPassword(value: unknown) {
  const password = typeof value === 'string' ? value : ''
  if (password.length < 8) throw new HttpError(400, 'Use a password of at least 8 characters.')
  // bcrypt only uses the first 72 bytes, so longer passwords are refused instead of silently cut.
  if (Buffer.byteLength(password, 'utf8') > 72) throw new HttpError(400, 'Use a password of 72 characters or fewer.')
  return password
}

function anyPassword(value: unknown) {
  const password = typeof value === 'string' ? value : ''
  if (!password || password.length > 256) throw new HttpError(400, MESSAGES.badLogin)
  return password
}

function text(value: unknown, max: number) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

// ---------- slowing down password guessing and email flooding ----------

function clientAddress(request: Request) {
  return (request.headers.get('x-forwarded-for') ?? '').split(',')[0]?.trim() || request.headers.get('x-real-ip') || 'unknown'
}

async function throttle(key: string, limit: number, windowMs: number) {
  const { throttle: store } = await collections()
  const now = new Date()
  const until = new Date(now.getTime() + windowMs)
  const live = { $gt: ['$expiresAt', now] }
  const update = [{ $set: {
    count: { $cond: [live, { $add: [{ $ifNull: ['$count', 0] }, 1] }, 1] },
    expiresAt: { $cond: [live, '$expiresAt', until] },
  } }]
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const doc = await store.findOneAndUpdate({ _id: hashToken(key) }, update, { upsert: true, returnDocument: 'after' })
      if ((doc?.count ?? 0) > limit) throw new HttpError(429, MESSAGES.tooMany)
      return
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000 && attempt === 0) continue
      throw error
    }
  }
}

// ---------- passwords ----------

let dummyHash: string | null = null

async function passwordMatches(password: string, hash: string | undefined) {
  // Always run bcrypt, even for unknown emails, so response time does not reveal which emails exist.
  if (!dummyHash) dummyHash = await bcrypt.hash('timing-equaliser-not-a-password', BCRYPT_COST)
  const usable = typeof hash === 'string' && /^\$2[aby]\$\d{2}\$/.test(hash)
  const ok = await bcrypt.compare(password, usable ? hash : dummyHash)
  return usable && ok
}

export function hashPassword(password: string) {
  return bcrypt.hash(password, BCRYPT_COST)
}

// ---------- sessions ----------

async function openSession(user: AuthUserDoc) {
  const { sessions, users } = await collections()
  const now = new Date()
  const sessionId = randomToken(16)
  const secret = randomToken(32)
  await sessions.insertOne({
    _id: sessionId,
    userId: user._id,
    refreshHash: hashToken(secret),
    createdAt: now,
    lastUsedAt: now,
    expiresAt: new Date(now.getTime() + SESSION_DAYS * 24 * HOUR),
  })
  await users.updateOne({ _id: user._id }, { $set: { lastSignInAt: now } })
  return sessionPayload(user, sessionId, secret)
}

function sessionPayload(user: AuthUserDoc, sessionId: string, secret: string) {
  const access = signAccessToken(user._id, sessionId, user.email)
  return {
    session: { accessToken: access.token, refreshToken: `${sessionId}.${secret}`, expiresAt: access.expiresAt },
    user: { id: user._id, email: user.email },
  }
}

function splitRefreshToken(value: unknown) {
  const token = typeof value === 'string' ? value : ''
  const [sessionId, secret, extra] = token.split('.')
  if (!sessionId || !secret || extra !== undefined || token.length > 200) return null
  return { sessionId, secret }
}

/** Used by server/auth.ts: checks an access token and that its session still exists (signed out = refused). */
export async function verifyMongoAccessToken(token: string): Promise<AuthUser | null> {
  const claims = verifyAccessToken(token)
  if (!claims) return null
  const { sessions, users } = await collections()
  const session = await sessions.findOne({ _id: claims.sid, userId: claims.sub, expiresAt: { $gt: new Date() } })
  if (!session) return null
  const user = await users.findOne({ _id: claims.sub })
  if (!user) return null
  return { id: user._id, email: user.email, createdAt: user.createdAt.toISOString(), metadata: user.metadata ?? {} }
}

// ---------- email links ----------

async function issueLinkToken(userId: string, purpose: TokenDoc['purpose'], hours: number) {
  const { tokens } = await collections()
  const token = randomToken(32)
  const now = new Date()
  await tokens.deleteMany({ userId, purpose })
  await tokens.insertOne({ _id: hashToken(token), userId, purpose, createdAt: now, expiresAt: new Date(now.getTime() + hours * HOUR) })
  return token
}

async function consumeLinkToken(token: unknown, purpose: TokenDoc['purpose']) {
  if (typeof token !== 'string' || !token || token.length > 200) return null
  const { tokens } = await collections()
  // Taking the token out in the same step makes every link single-use.
  return tokens.findOneAndDelete({ _id: hashToken(token), purpose, expiresAt: { $gt: new Date() } })
}

function mailIsConfigured() {
  return Boolean(env('SMTP_HOST') && env('MAIL_FROM')) || mailCheckBypassed
}

let mailCheckBypassed = false
/** Tests only: a fake mailer is installed, so SMTP settings are not needed. */
export function bypassMailConfigForTests(value: boolean) {
  mailCheckBypassed = value
}

async function sendConfirmation(user: AuthUserDoc) {
  const token = await issueLinkToken(user._id, 'confirm', CONFIRM_HOURS)
  await sendMail(confirmEmail(user.email, `${siteUrl()}/api/data/auth/confirm?token=${encodeURIComponent(token)}`))
}

// ---------- creating accounts ----------

interface NewAccount {
  email: string
  password: string
  metadata: Record<string, unknown>
  confirmed: boolean
}

/** Creates the sign-in account and its profile. Throws HttpError 409 when the email is taken. */
export async function createAccount(input: NewAccount): Promise<AuthUserDoc> {
  const { users } = await collections()
  const now = new Date()
  const doc: AuthUserDoc = {
    _id: randomUUID(),
    email: input.email,
    passwordHash: await hashPassword(input.password),
    emailConfirmedAt: input.confirmed ? now : null,
    metadata: input.metadata,
    createdAt: now,
    updatedAt: now,
    lastSignInAt: null,
  }
  try {
    await users.insertOne(doc)
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) throw new HttpError(409, MESSAGES.emailTaken)
    throw error
  }
  // Same job as Supabase's handle_new_user trigger: the profile exists from the start.
  await ensureProfile({ id: doc._id, email: doc.email, createdAt: now.toISOString(), metadata: doc.metadata })
  return doc
}

// ---------- HTTP handlers: /api/data/auth/* ----------

function requireMongoAuth() {
  if (!isMongoAuth()) throw new HttpError(503, 'Sign-in through MongoDB is not enabled on this deployment.')
}

export async function handleSignUp(request: Request) {
  requireMongoAuth()
  const body = await readJsonBody(request, 16 * 1024)
  const email = normalizeEmail(body.email)
  const password = checkNewPassword(body.password)
  const metadata = {
    full_name: text(body.fullName, 120),
    mobile: text(body.mobile, 40),
    country: text(body.country, 80),
    country_code: text(body.countryCode, 8),
  }
  const needsConfirmation = confirmationRequired()
  if (needsConfirmation && !mailIsConfigured()) throw new MailConfigError('Email sending is not set up (SMTP_HOST and MAIL_FROM).')
  await throttle(`signup:ip:${clientAddress(request)}`, 20, HOUR)
  await throttle(`signup:email:${email}`, 5, HOUR)

  const { users } = await collections()
  const existing = await users.findOne({ email })
  if (existing) {
    if (!needsConfirmation) throw new HttpError(409, MESSAGES.emailTaken)
    // Same answer as a new sign-up, so this form cannot be used to find out who has an account.
    if (!existing.emailConfirmedAt) await sendConfirmation(existing)
    return json(200, { needsConfirmation: true, message: MESSAGES.checkEmail })
  }

  let account: AuthUserDoc
  try {
    account = await createAccount({ email, password, metadata, confirmed: !needsConfirmation })
  } catch (error) {
    if (error instanceof HttpError && error.status === 409 && needsConfirmation) {
      return json(200, { needsConfirmation: true, message: MESSAGES.checkEmail })
    }
    throw error
  }
  if (needsConfirmation) {
    await sendConfirmation(account)
    return json(200, { needsConfirmation: true, message: MESSAGES.checkEmail })
  }
  return json(200, await openSession(account))
}

export async function handleSignIn(request: Request) {
  requireMongoAuth()
  const body = await readJsonBody(request, 16 * 1024)
  let email: string
  try {
    email = normalizeEmail(body.email)
  } catch {
    throw new HttpError(400, MESSAGES.badLogin)
  }
  const password = anyPassword(body.password)
  await throttle(`signin:ip:${clientAddress(request)}`, 50, 15 * MINUTE)
  await throttle(`signin:email:${email}`, 10, 15 * MINUTE)

  const { users } = await collections()
  const user = await users.findOne({ email })
  const ok = await passwordMatches(password, user?.passwordHash)
  if (!user || !ok) throw new HttpError(400, MESSAGES.badLogin)
  if (!user.emailConfirmedAt && confirmationRequired()) throw new HttpError(400, MESSAGES.notConfirmed)
  return json(200, await openSession(user))
}

export async function handleRefresh(request: Request) {
  requireMongoAuth()
  const body = await readJsonBody(request, 4 * 1024)
  const parts = splitRefreshToken(body.refreshToken)
  if (!parts) throw new HttpError(401, MESSAGES.expired)
  const { sessions, users } = await collections()
  const now = new Date()
  const session = await sessions.findOne({ _id: parts.sessionId, expiresAt: { $gt: now } })
  if (!session || !sameHash(session.refreshHash, hashToken(parts.secret))) throw new HttpError(401, MESSAGES.expired)
  const user = await users.findOne({ _id: session.userId })
  if (!user) {
    await sessions.deleteOne({ _id: session._id })
    throw new HttpError(401, MESSAGES.expired)
  }
  // A refresh token works once: it is swapped for a new one in the same step.
  const secret = randomToken(32)
  const swapped = await sessions.updateOne(
    { _id: session._id, refreshHash: session.refreshHash },
    { $set: { refreshHash: hashToken(secret), lastUsedAt: now, expiresAt: new Date(now.getTime() + SESSION_DAYS * 24 * HOUR) } },
  )
  if (swapped.modifiedCount !== 1) throw new HttpError(401, MESSAGES.expired)
  return json(200, sessionPayload(user, session._id, secret))
}

export async function handleSignOut(request: Request) {
  requireMongoAuth()
  const body = await readJsonBody(request, 4 * 1024)
  const { sessions } = await collections()
  const access = bearerToken(request)
  const claims = verifyAccessToken(access)
  if (claims) await sessions.deleteOne({ _id: claims.sid, userId: claims.sub })
  forgetToken(access)
  const parts = splitRefreshToken(body.refreshToken)
  if (parts) {
    const session = await sessions.findOne({ _id: parts.sessionId })
    if (session && sameHash(session.refreshHash, hashToken(parts.secret))) await sessions.deleteOne({ _id: session._id })
  }
  return json(200, { ok: true })
}

export async function handleConfirm(request: Request) {
  requireMongoAuth()
  const site = siteUrl()
  const token = new URL(request.url).searchParams.get('token')
  const used = await consumeLinkToken(token, 'confirm')
  if (used) {
    const { users } = await collections()
    const now = new Date()
    await users.updateOne({ _id: used.userId, emailConfirmedAt: null }, { $set: { emailConfirmedAt: now, updatedAt: now } })
  }
  return new Response(null, {
    status: 303,
    headers: { location: `${site}/login${used ? '?confirmed=1' : '?confirm=expired'}`, 'cache-control': 'no-store' },
  })
}

export async function handleRecover(request: Request) {
  requireMongoAuth()
  const body = await readJsonBody(request, 4 * 1024)
  const email = normalizeEmail(body.email)
  // Without an email service (the lead's choice), an admin sets a new password instead.
  if (!mailIsConfigured()) return json(200, { ok: true, message: MESSAGES.askAdmin })
  const site = siteUrl()
  await throttle(`recover:ip:${clientAddress(request)}`, 20, HOUR)
  await throttle(`recover:email:${email}`, 3, HOUR)
  const { users } = await collections()
  const user = await users.findOne({ email })
  if (user) {
    try {
      const token = await issueLinkToken(user._id, 'reset', RESET_HOURS)
      await sendMail(resetEmail(user.email, `${site}/reset-password?token=${encodeURIComponent(token)}`))
    } catch (error) {
      // Not shown to the caller: a different answer would reveal that the account exists.
      console.error('[auth] reset email failed:', error instanceof Error ? error.message : 'unknown error')
    }
  }
  return json(200, { ok: true, message: MESSAGES.recoverSent })
}

export async function handleReset(request: Request) {
  requireMongoAuth()
  const body = await readJsonBody(request, 4 * 1024)
  const password = checkNewPassword(body.password)
  await throttle(`reset:ip:${clientAddress(request)}`, 30, HOUR)
  const used = await consumeLinkToken(body.token, 'reset')
  if (!used) throw new HttpError(400, MESSAGES.badResetLink)
  const { users, sessions } = await collections()
  const now = new Date()
  const user = await users.findOne({ _id: used.userId })
  if (!user) throw new HttpError(400, MESSAGES.badResetLink)
  await users.updateOne(
    { _id: user._id },
    // Opening the emailed link proves the address works, so it also counts as confirmed.
    { $set: { passwordHash: await hashPassword(password), updatedAt: now, emailConfirmedAt: user.emailConfirmedAt ?? now } },
  )
  await sessions.deleteMany({ userId: user._id })
  return json(200, { ok: true, message: 'Password updated. You can sign in now.' })
}

/** Admins set a new password for a student (used when there is no email service for reset links). */
export async function handleAdminSetPassword(request: Request) {
  requireMongoAuth()
  const caller = await requireAdmin(request)
  const body = await readJsonBody(request, 4 * 1024)
  const userId = requireId(body.userId, 'userId')
  const password = checkNewPassword(body.password)
  await throttle(`admin-password:${caller.auth.id}`, 30, 15 * MINUTE)
  const { users, sessions, tokens } = await collections()
  const user = await users.findOne({ _id: userId })
  if (!user) throw new HttpError(404, 'This student has no sign-in account.')
  const now = new Date()
  // Setting a password also counts as confirming the account, so the student can sign in at once.
  await users.updateOne({ _id: userId }, { $set: { passwordHash: await hashPassword(password), updatedAt: now, emailConfirmedAt: user.emailConfirmedAt ?? now } })
  await sessions.deleteMany({ userId })
  await tokens.deleteMany({ userId, purpose: 'reset' })
  console.info('[auth] admin set a new password', { admin: caller.auth.id, user: userId })
  return json(200, { ok: true, message: 'New password set. The student was signed out everywhere.' })
}

export async function handleChangePassword(request: Request) {
  requireMongoAuth()
  const claims = verifyAccessToken(bearerToken(request))
  if (!claims) throw new HttpError(401, MESSAGES.expired)
  const body = await readJsonBody(request, 4 * 1024)
  const next = checkNewPassword(body.newPassword)
  const current = typeof body.currentPassword === 'string' ? body.currentPassword : ''
  await throttle(`password:user:${claims.sub}`, 10, 15 * MINUTE)
  const { users, sessions } = await collections()
  const session = await sessions.findOne({ _id: claims.sid, userId: claims.sub })
  const user = session ? await users.findOne({ _id: claims.sub }) : null
  if (!user) throw new HttpError(401, MESSAGES.expired)
  if (!(await passwordMatches(current, user.passwordHash))) throw new HttpError(400, MESSAGES.wrongPassword)
  await users.updateOne({ _id: user._id }, { $set: { passwordHash: await hashPassword(next), updatedAt: new Date() } })
  // Other devices are signed out; this one stays signed in.
  await sessions.deleteMany({ userId: user._id, _id: { $ne: claims.sid } })
  return json(200, { ok: true, message: 'Password updated.' })
}

