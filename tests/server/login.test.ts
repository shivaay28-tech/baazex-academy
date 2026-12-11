/**
 * Sign-in on MongoDB (AUTH_BACKEND=mongodb) against a disposable test database (MONGODB_TEST_URI).
 * Emails are captured instead of sent. Each run uses its own temporary database and drops it afterwards.
 */
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it } from 'node:test'
import bcrypt from 'bcryptjs'
import { clearTokenCacheForTests } from '../../server/auth.js'
import { handleAdminUsers } from '../../server/adminUsers.js'
import { handleDataRequest } from '../../server/dataRouter.js'
import { closeMongo, getDb } from '../../server/db/mongo.js'
import { ensureSchema } from '../../server/db/schema.js'
import { bypassMailConfigForTests, MESSAGES } from '../../server/login/accounts.js'
import { setMailerForTests, type MailMessage } from '../../server/login/mailer.js'

const testUri = process.env.MONGODB_TEST_URI
const SITE = 'https://academy.example.test'

let outbox: MailMessage[] = []
let ipCounter = 0

async function call(method: string, route: string, options: { token?: string; body?: unknown; ip?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-for': options.ip ?? `10.0.0.${++ipCounter % 250}` }
  if (options.token) headers.authorization = `Bearer ${options.token}`
  const response = await handleDataRequest(
    new Request(`http://attacker.example/api/data/${route}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
  )
  const text = await response.text()
  return { status: response.status, location: response.headers.get('location'), body: text ? JSON.parse(text) : {} }
}

function linkIn(message: MailMessage | undefined) {
  const match = message?.text.match(/https?:\/\/\S+/)
  assert.ok(match, 'email has a link')
  return new URL(match[0])
}

async function signUp(email: string, password = 'Password123') {
  return call('POST', 'auth/signup', { body: { email, password, fullName: 'Test Person', mobile: '555', country: 'India', countryCode: 'IN' } })
}

async function signIn(email: string, password = 'Password123') {
  return call('POST', 'auth/signin', { body: { email, password } })
}

/** Signs up, follows the confirmation link and signs in. */
async function newConfirmedUser(email: string, password = 'Password123') {
  outbox = []
  await signUp(email, password)
  const link = linkIn(outbox.at(-1))
  await call('GET', `auth/confirm${link.search}`)
  const result = await signIn(email, password)
  assert.equal(result.status, 200, JSON.stringify(result.body))
  return result.body as { session: { accessToken: string; refreshToken: string }; user: { id: string } }
}

describe('MongoDB sign-in', { skip: !testUri && 'MONGODB_TEST_URI not set' }, () => {
  const saved = { ...process.env }

  before(async () => {
    process.env.MONGODB_URI = testUri
    process.env.MONGODB_DB_NAME = `academy_login_test_${Date.now()}`
    process.env.DATA_BACKEND = 'mongodb'
    process.env.AUTH_BACKEND = 'mongodb'
    process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-0123456789'
    process.env.AUTH_SITE_URL = SITE
    process.env.AUTH_EMAIL_CONFIRMATION = ''
    setMailerForTests(async (message) => {
      outbox.push(message)
    })
    bypassMailConfigForTests(true)
    await ensureSchema(await getDb())
  })

  beforeEach(() => {
    outbox = []
  })

  after(async () => {
    await (await getDb()).dropDatabase()
    await closeMongo()
    setMailerForTests(null)
    bypassMailConfigForTests(false)
    process.env = saved
  })

  it('is refused while AUTH_BACKEND is not mongodb', async () => {
    process.env.AUTH_BACKEND = ''
    try {
      assert.equal((await signUp('off@example.test')).status, 503)
      assert.equal(outbox.length, 0)
    } finally {
      process.env.AUTH_BACKEND = 'mongodb'
    }
  })

  it('signs up, needs the emailed confirmation link, then signs in and reaches the data API', async () => {
    const created = await signUp('Asha@Example.test')
    assert.equal(created.status, 200)
    assert.equal(created.body.needsConfirmation, true)
    assert.equal(created.body.session, undefined)

    const db = await getDb()
    const account = await db.collection('authUsers').findOne({ email: 'asha@example.test' })
    assert.ok(account)
    assert.match(String(account.passwordHash), /^\$2[ab]\$10\$/)
    assert.notEqual(account.passwordHash, 'Password123')
    const profile = await db.collection('users').findOne({ _id: account._id } as never)
    assert.equal(profile?.fullName, 'Test Person')
    assert.equal(profile?.role, 'student')
    assert.equal(profile?.countryCode, 'IN')

    const early = await signIn('asha@example.test')
    assert.equal(early.status, 400)
    assert.equal(early.body.error, MESSAGES.notConfirmed)

    assert.equal(outbox.length, 1)
    const link = linkIn(outbox[0])
    assert.equal(link.origin, SITE, 'links use AUTH_SITE_URL, never the request address')
    const stored = JSON.stringify(await db.collection('authTokens').find().toArray())
    assert.ok(!stored.includes(link.searchParams.get('token') ?? '~'), 'only a hash of the link token is stored')

    const confirmed = await call('GET', `auth/confirm${link.search}`)
    assert.equal(confirmed.status, 303)
    assert.equal(confirmed.location, `${SITE}/login?confirmed=1`)
    assert.equal((await call('GET', `auth/confirm${link.search}`)).location, `${SITE}/login?confirm=expired`, 'links work once')

    const signedIn = await signIn('ASHA@example.test')
    assert.equal(signedIn.status, 200)
    const me = await call('GET', 'me', { token: signedIn.body.session.accessToken })
    assert.equal(me.status, 200)
    assert.equal(me.body.user.email, 'asha@example.test')
  })

  it('gives the same answer for an email that already has an account', async () => {
    await newConfirmedUser('taken@example.test')
    outbox = []
    const again = await signUp('taken@example.test', 'Different999')
    assert.equal(again.status, 200)
    assert.equal(again.body.message, MESSAGES.checkEmail)
    assert.equal(outbox.length, 0, 'no email for an already confirmed account')
    assert.equal(await (await getDb()).collection('authUsers').countDocuments({ email: 'taken@example.test' }), 1)
    assert.equal((await signIn('taken@example.test', 'Different999')).status, 400, 'the password was not changed')
  })

  it('does not reveal whether an email exists when the password is wrong', async () => {
    await newConfirmedUser('wrong@example.test')
    const wrong = await signIn('wrong@example.test', 'nope-nope-1')
    const unknown = await signIn('nobody@example.test', 'nope-nope-1')
    assert.equal(wrong.status, 400)
    assert.deepEqual(wrong.body, unknown.body)
    assert.equal(wrong.body.error, MESSAGES.badLogin)
  })

  it('swaps the refresh token on every use and refuses the old one', async () => {
    const { session } = await newConfirmedUser('refresh@example.test')
    const first = await call('POST', 'auth/refresh', { body: { refreshToken: session.refreshToken } })
    assert.equal(first.status, 200)
    assert.notEqual(first.body.session.refreshToken, session.refreshToken)
    assert.equal((await call('GET', 'me', { token: first.body.session.accessToken })).status, 200)
    assert.equal((await call('POST', 'auth/refresh', { body: { refreshToken: session.refreshToken } })).status, 401)
    assert.equal((await call('POST', 'auth/refresh', { body: { refreshToken: 'garbage' } })).status, 401)
  })

  it('signing out stops the access token and the refresh token at once', async () => {
    const { session } = await newConfirmedUser('out@example.test')
    assert.equal((await call('GET', 'me', { token: session.accessToken })).status, 200)
    assert.equal((await call('POST', 'auth/signout', { token: session.accessToken, body: { refreshToken: session.refreshToken } })).status, 200)
    assert.equal((await call('GET', 'me', { token: session.accessToken })).status, 401)
    assert.equal((await call('POST', 'auth/refresh', { body: { refreshToken: session.refreshToken } })).status, 401)
  })

  it('refuses forged, altered and expired-looking tokens', async () => {
    const { session } = await newConfirmedUser('forge@example.test')
    const [header, payload, signature] = session.accessToken.split('.') as [string, string, string]
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
    const adminClaims = Buffer.from(JSON.stringify({ ...claims, sub: 'someone-else' })).toString('base64url')
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
    const expired = Buffer.from(JSON.stringify({ ...claims, exp: 1 })).toString('base64url')
    for (const token of [`${header}.${adminClaims}.${signature}`, `${none}.${payload}.`, `${header}.${expired}.${signature}`, 'a.b.c']) {
      clearTokenCacheForTests()
      assert.equal((await call('GET', 'me', { token })).status, 401, token.slice(0, 20))
    }
  })

  it('forgot password: same answer for unknown emails, single-use link, old sessions signed out', async () => {
    const { session } = await newConfirmedUser('reset@example.test')
    outbox = []
    const unknown = await call('POST', 'auth/recover', { body: { email: 'ghost@example.test' } })
    const known = await call('POST', 'auth/recover', { body: { email: 'reset@example.test' } })
    assert.equal(unknown.status, 200)
    assert.deepEqual(unknown.body, known.body)
    assert.equal(outbox.length, 1)
    const link = linkIn(outbox[0])
    assert.equal(`${link.origin}${link.pathname}`, `${SITE}/reset-password`)
    const token = link.searchParams.get('token')

    assert.equal((await call('POST', 'auth/reset', { body: { token, password: 'short' } })).status, 400)
    const reset = await call('POST', 'auth/reset', { body: { token, password: 'BrandNew456' } })
    assert.equal(reset.status, 200)
    assert.equal((await call('POST', 'auth/reset', { body: { token, password: 'Another789' } })).body.error, MESSAGES.badResetLink)
    clearTokenCacheForTests()
    assert.equal((await call('GET', 'me', { token: session.accessToken })).status, 401, 'old sessions are signed out')
    assert.equal((await signIn('reset@example.test')).status, 400)
    assert.equal((await signIn('reset@example.test', 'BrandNew456')).status, 200)
  })

  it('change password: checks the current one, keeps this device, signs out the others', async () => {
    const one = await newConfirmedUser('change@example.test')
    const two = await signIn('change@example.test')
    const wrong = await call('POST', 'auth/password', { token: one.session.accessToken, body: { currentPassword: 'bad-guess-1', newPassword: 'Changed123' } })
    assert.equal(wrong.body.error, MESSAGES.wrongPassword)
    const ok = await call('POST', 'auth/password', { token: one.session.accessToken, body: { currentPassword: 'Password123', newPassword: 'Changed123' } })
    assert.equal(ok.status, 200)
    clearTokenCacheForTests()
    assert.equal((await call('GET', 'me', { token: one.session.accessToken })).status, 200)
    assert.equal((await call('GET', 'me', { token: two.body.session.accessToken })).status, 401)
    assert.equal((await signIn('change@example.test', 'Changed123')).status, 200)
  })

  it('accepts a password hash copied from Supabase without a new password', async () => {
    const now = new Date()
    const supabaseStyle = (await bcrypt.hash('OldSupabasePass1', 10)).replace(/^\$2b\$/, '$2a$')
    await (await getDb()).collection('authUsers').insertOne({
      _id: '11111111-2222-4333-8444-555555555555', email: 'moved@example.test', passwordHash: supabaseStyle,
      emailConfirmedAt: now, metadata: { full_name: 'Moved Person' }, createdAt: now, updatedAt: now, lastSignInAt: null,
    } as never)
    const result = await signIn('moved@example.test', 'OldSupabasePass1')
    assert.equal(result.status, 200)
    assert.equal(result.body.user.id, '11111111-2222-4333-8444-555555555555')
    const me = await call('GET', 'me', { token: result.body.session.accessToken })
    assert.equal(me.body.user.fullName, 'Moved Person')
  })

  it('slows down repeated password guessing for one email', async () => {
    await newConfirmedUser('guess@example.test')
    const statuses: number[] = []
    for (let attempt = 0; attempt < 11; attempt += 1) statuses.push((await signIn('guess@example.test', `guess-${attempt}-x`)).status)
    assert.equal(statuses.at(-1), 429)
    assert.equal((await signIn('guess@example.test')).status, 429, 'even the right password waits')
  })

  it('an admin can create a student who can sign in straight away', async () => {
    const admin = await newConfirmedUser('boss@example.test')
    await (await getDb()).collection('users').updateOne({ _id: admin.user.id } as never, { $set: { role: 'admin' } })
    const create = (token: string) => handleAdminUsers(new Request('http://local/api/admin/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ fullName: 'New Student', email: 'Pupil@Example.test', password: 'Student123', country: 'India', countryCode: 'IN' }),
    }))
    const student = await newConfirmedUser('notadmin@example.test')
    assert.equal((await create(student.session.accessToken)).status, 403)
    const response = await create(admin.session.accessToken)
    assert.equal(response.status, 201, await response.clone().text())
    assert.equal((await create(admin.session.accessToken)).status, 400, 'same email twice')
    const signedIn = await signIn('pupil@example.test', 'Student123')
    assert.equal(signedIn.status, 200)
    const me = await call('GET', 'me', { token: signedIn.body.session.accessToken })
    assert.equal(me.body.user.fullName, 'New Student')
  })

  it('an admin sets a new password; the student is signed out and signs in with it', async () => {
    const admin = await newConfirmedUser('resetter@example.test')
    await (await getDb()).collection('users').updateOne({ _id: admin.user.id } as never, { $set: { role: 'admin' } })
    const student = await newConfirmedUser('forgetful@example.test')
    const other = await newConfirmedUser('nosy@example.test')
    const set = (token: string, userId: string, password: string) => call('POST', 'auth/admin-password', { token, body: { userId, password } })
    assert.equal((await set(other.session.accessToken, student.user.id, 'Hijack1234')).status, 403, 'students cannot do it')
    assert.equal((await set(admin.session.accessToken, student.user.id, 'short')).status, 400)
    assert.equal((await set(admin.session.accessToken, 'no-such-user', 'Fresh12345')).status, 404)
    assert.equal((await set(admin.session.accessToken, student.user.id, 'Fresh12345')).status, 200)
    clearTokenCacheForTests()
    assert.equal((await call('GET', 'me', { token: student.session.accessToken })).status, 401, 'old sign-ins stop working')
    assert.equal((await signIn('forgetful@example.test')).status, 400, 'old password refused')
    assert.equal((await signIn('forgetful@example.test', 'Fresh12345')).status, 200)
  })

  it('without an email service, "forgot password" tells the student to contact the admin', async () => {
    bypassMailConfigForTests(false)
    try {
      const result = await call('POST', 'auth/recover', { body: { email: 'anyone@example.test' } })
      assert.equal(result.status, 200)
      assert.equal(result.body.message, MESSAGES.askAdmin)
      assert.equal(outbox.length, 0)
    } finally {
      bypassMailConfigForTests(true)
    }
  })

  it('without email confirmation, sign-up signs the person in at once', async () => {
    process.env.AUTH_EMAIL_CONFIRMATION = 'off'
    try {
      const result = await signUp('instant@example.test')
      assert.equal(result.status, 200)
      assert.ok(result.body.session.accessToken)
      assert.equal(outbox.length, 0)
      assert.equal((await signUp('instant@example.test')).status, 409)
    } finally {
      process.env.AUTH_EMAIL_CONFIRMATION = ''
    }
  })
})
