/**
 * Data API tests against a disposable MongoDB (MONGODB_TEST_URI). Supabase login is replaced by a fake verifier.
 * Each run uses its own temporary database and drops it afterwards.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, describe, it } from 'node:test'
import { setTokenVerifierForTests, type AuthUser } from '../../server/auth.js'
import { handleDataRequest } from '../../server/dataRouter.js'
import { FREE_QUESTIONS } from '../../server/data/engine.js'
import { closeMongo, getDb } from '../../server/db/mongo.js'
import { ensureSchema } from '../../server/db/schema.js'
import { handleDeposits } from '../../server/deposits.js'
import { guardedEngineChat } from '../../server/engineChatGuarded.js'
import { proxyEngineChat } from '../../server/engineChatCore.js'

const testUri = process.env.MONGODB_TEST_URI

const people: Record<string, AuthUser> = {
  'token-admin': { id: '00000000-0000-4000-8000-000000000001', email: 'admin@example.test', createdAt: '2026-01-01T00:00:00.000Z', metadata: { full_name: 'Ada Admin' } },
  'token-sam': { id: '00000000-0000-4000-8000-000000000002', email: 'sam@example.test', createdAt: '2026-02-01T00:00:00.000Z', metadata: { full_name: 'Sam Student', mobile: '123', country: 'India', country_code: 'IN' } },
  'token-kim': { id: '00000000-0000-4000-8000-000000000003', email: 'kim@example.test', createdAt: null, metadata: {} },
}
const ADMIN = people['token-admin']!
const SAM = people['token-sam']!

async function call(method: string, route: string, options: { token?: string; body?: unknown; query?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (options.token) headers.authorization = `Bearer ${options.token}`
  const response = await handleDataRequest(
    new Request(`http://local/api/data/${route}${options.query ? `?${options.query}` : ''}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
  )
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : {} }
}

const lessons = [
  { id: 'l1', slug: 'one', title: 'Lesson one', durationMinutes: 5, order: 1, summary: '', content: [], resourceName: '' },
  { id: 'l2', slug: 'two', title: 'Lesson two', durationMinutes: 5, order: 2, summary: '', content: [], resourceName: '' },
]
const course = {
  id: 'course-fx', slug: 'forex-basics', title: 'Forex Basics', subtitle: '', description: 'Intro', categoryId: 'cat-1',
  difficulty: 'Beginner', durationHours: 1.5, objectives: ['Learn'], instructor: 'Academy', status: 'published',
  popular: false, featured: false, quizId: 'quiz-fx', modules: [{ id: 'm1', title: 'Module 1', order: 1, lessons }],
}
const quiz = {
  id: 'quiz-fx', courseId: 'course-fx', title: 'Forex quiz', passingScore: 70,
  questions: [
    { id: 'q1', prompt: '?', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctOptionId: 'a', explanation: '' },
    { id: 'q2', prompt: '?', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctOptionId: 'b', explanation: '' },
  ],
}

describe('data API', { skip: !testUri && 'MONGODB_TEST_URI not set' }, () => {
  const saved = { ...process.env }

  before(async () => {
    process.env.MONGODB_URI = testUri
    process.env.MONGODB_DB_NAME = `academy_api_test_${Date.now()}`
    process.env.DATA_BACKEND = 'mongodb'
    setTokenVerifierForTests(async (token) => people[token] ?? null)
    await ensureSchema(await getDb())
    await call('GET', 'me', { token: 'token-admin' })
    await (await getDb()).collection('users').updateOne({ _id: ADMIN.id } as never, { $set: { role: 'admin' } })
    await call('PUT', 'courses', { token: 'token-admin', body: course })
    await call('PUT', 'quizzes', { token: 'token-admin', body: quiz })
    await call('PUT', 'courses', { token: 'token-admin', body: { ...course, id: 'course-draft', slug: 'draft', title: 'Draft', status: 'draft', quizId: '' } })
  })

  after(async () => {
    await (await getDb()).dropDatabase()
    await closeMongo()
    setTokenVerifierForTests(null)
    process.env = saved
  })

  it('refuses data requests while the MongoDB backend is switched off', async () => {
    process.env.DATA_BACKEND = ''
    try {
      assert.equal((await call('GET', 'catalog')).status, 503)
    } finally {
      process.env.DATA_BACKEND = 'mongodb'
    }
  })

  it('rejects invalid tokens and missing sign-in', async () => {
    assert.equal((await call('GET', 'me', { token: 'forged' })).status, 401)
    assert.equal((await call('GET', 'me')).status, 401)
  })

  it('creates a profile from sign-up details on first visit', async () => {
    const { status, body } = await call('GET', 'me', { token: 'token-sam' })
    assert.equal(status, 200)
    assert.equal(body.user.id, SAM.id)
    assert.equal(body.user.fullName, 'Sam Student')
    assert.equal(body.user.countryCode, 'IN')
    assert.equal(body.user.role, 'student')
    assert.equal(body.user.createdAt, '2026-02-01T00:00:00.000Z')
  })

  it('lets students change only safe profile fields', async () => {
    const { body } = await call('PATCH', 'me', {
      token: 'token-sam',
      body: { fullName: 'Sam S', baazexId: 'BX-1', role: 'admin', plan: 'basic', bonusQuestions: 999, questionsUsed: 0 },
    })
    assert.equal(body.user.fullName, 'Sam S')
    assert.equal(body.user.baazexId, 'BX-1')
    assert.equal(body.user.role, 'student')
    assert.equal(body.user.plan, 'free')
    assert.equal(body.user.bonusQuestions, 0)
  })

  it('keeps admin-only endpoints for admins', async () => {
    assert.equal((await call('GET', 'users', { token: 'token-sam' })).status, 403)
    assert.equal((await call('PUT', 'courses', { token: 'token-sam', body: course })).status, 403)
    assert.equal((await call('PATCH', 'users', { token: 'token-sam', body: { id: SAM.id, bonusQuestions: 50 } })).status, 403)
    const list = await call('GET', 'users', { token: 'token-admin' })
    assert.equal(list.status, 200)
    assert.ok(list.body.users.length >= 2)
    const patched = await call('PATCH', 'users', { token: 'token-admin', body: { id: SAM.id, bonusQuestions: 3 } })
    assert.equal(patched.body.user.bonusQuestions, 3)
  })

  it('shows drafts to admins only', async () => {
    const guest = await call('GET', 'catalog')
    const admin = await call('GET', 'catalog', { token: 'token-admin' })
    assert.deepEqual(guest.body.courses.map((item: { id: string }) => item.id), ['course-fx'])
    assert.equal(admin.body.courses.length, 2)
    assert.equal(guest.body.courses[0].durationHours, 1.5)
    const stale = await call('GET', 'catalog', { token: 'expired-token' })
    assert.equal(stale.status, 200, 'an expired login still sees the public catalogue')
    assert.equal(stale.body.courses.length, 1)
    assert.equal(guest.body.quizzes[0].questions.length, 2)
  })

  it('blocks NoSQL injection in ids and stored JSON', async () => {
    assert.equal((await call('POST', 'enrollments', { token: 'token-sam', body: { courseId: { $ne: null } } })).status, 400)
    const bad = { ...course, id: 'course-bad', slug: 'bad', modules: [{ id: 'm', lessons: [{ id: 'x', $where: 'sleep(1000)' }] }] }
    assert.equal((await call('PUT', 'courses', { token: 'token-admin', body: bad })).status, 400)
  })

  it('enrolls once, with one activity entry', async () => {
    const first = await call('POST', 'enrollments', { token: 'token-sam', body: { courseId: 'course-fx' } })
    const second = await call('POST', 'enrollments', { token: 'token-sam', body: { courseId: 'course-fx' } })
    assert.equal(first.body.activity.length, 1)
    assert.equal(second.body.activity.length, 0)
    assert.equal((await call('POST', 'enrollments', { token: 'token-sam', body: { courseId: 'nope' } })).status, 404)
    const progress = await call('GET', 'progress', { token: 'token-sam' })
    assert.equal(progress.body.enrollments.length, 1)
    assert.equal(progress.body.activity[0].label, 'Enrolled in a course')
  })

  it('toggles saved courses', async () => {
    const on = await call('POST', 'enrollments/saved', { token: 'token-sam', body: { courseId: 'course-fx' } })
    const off = await call('POST', 'enrollments/saved', { token: 'token-sam', body: { courseId: 'course-fx' } })
    assert.equal(on.body.saved, true)
    assert.equal(off.body.saved, false)
  })

  it('grades quizzes on the server and ignores a submitted score', async () => {
    const { body } = await call('POST', 'quizzes/submit', {
      token: 'token-sam',
      body: { quizId: 'quiz-fx', courseId: 'course-fx', answers: { q1: 'b', q2: 'a' }, score: 100, passed: true },
    })
    assert.equal(body.attempt.score, 0)
    assert.equal(body.attempt.passed, false)
    assert.equal(body.certificate, null)
  })

  it('hides quiz answers from students until they submit; admins still see them', async () => {
    const student = (await call('GET', 'catalog', { token: 'token-sam' })).body.quizzes.find((q: { id: string }) => q.id === 'quiz-fx')
    for (const question of student.questions) {
      assert.equal(question.correctOptionId, '')
      assert.equal(question.explanation, '')
      assert.equal(question.options.length, 2, 'the choices are still there')
    }
    const guest = (await call('GET', 'catalog')).body.quizzes.find((q: { id: string }) => q.id === 'quiz-fx')
    assert.ok(guest.questions.every((q: { correctOptionId: string }) => q.correctOptionId === ''))
    const admin = (await call('GET', 'catalog', { token: 'token-admin' })).body.quizzes.find((q: { id: string }) => q.id === 'quiz-fx')
    assert.deepEqual(admin.questions.map((q: { correctOptionId: string }) => q.correctOptionId), ['a', 'b'])
    const result = await call('POST', 'quizzes/submit', { token: 'token-sam', body: { quizId: 'quiz-fx', courseId: 'course-fx', answers: { q1: 'b', q2: 'b' } } })
    assert.equal(result.body.attempt.score, 50)
    assert.deepEqual(result.body.review.map((q: { id: string; correctOptionId: string }) => [q.id, q.correctOptionId]), [['q1', 'a'], ['q2', 'b']], 'answers revealed after submitting')
  })

  it('issues a certificate only after every lesson and a pass', async () => {
    const pass = await call('POST', 'quizzes/submit', { token: 'token-sam', body: { quizId: 'quiz-fx', courseId: 'course-fx', answers: { q1: 'a', q2: 'b' } } })
    assert.equal(pass.body.attempt.score, 100)
    assert.equal(pass.body.certificate, null, 'lessons not finished yet')
    assert.equal((await call('POST', 'lessons/complete', { token: 'token-sam', body: { courseId: 'course-fx', lessonId: 'fake' } })).status, 404)
    const one = await call('POST', 'lessons/complete', { token: 'token-sam', body: { courseId: 'course-fx', lessonId: 'l1' } })
    assert.equal(one.body.certificate, null)
    const two = await call('POST', 'lessons/complete', { token: 'token-sam', body: { courseId: 'course-fx', lessonId: 'l2' } })
    assert.match(two.body.certificate.id, /^BAZ-ACAD-\d{4}-[0-9A-Z]{5}$/)
    assert.equal(two.body.certificate.studentName, 'Sam S')
    assert.equal(two.body.activity[0].type, 'certificate')
    const again = await call('POST', 'lessons/complete', { token: 'token-sam', body: { courseId: 'course-fx', lessonId: 'l2' } })
    assert.equal(again.body.certificate.id, two.body.certificate.id, 'no second certificate')
    assert.equal(await (await getDb()).collection('certificates').countDocuments({ userId: SAM.id }), 1)
  })

  it('keeps notes per student and lesson', async () => {
    await call('PUT', 'notes', { token: 'token-sam', body: { lessonId: 'l1', content: 'first ✓ नमस्ते' } })
    await call('PUT', 'notes', { token: 'token-sam', body: { lessonId: 'l1', content: 'second ✓ नमस्ते' } })
    const { body } = await call('GET', 'progress', { token: 'token-sam' })
    assert.equal(body.notes.length, 1)
    assert.equal(body.notes[0].content, 'second ✓ नमस्ते')
  })

  it('scopes progress to the student; admins can see everyone', async () => {
    await call('POST', 'enrollments', { token: 'token-kim', body: { courseId: 'course-fx' } })
    const sam = await call('GET', 'progress', { token: 'token-sam', query: 'scope=all' })
    assert.ok(sam.body.enrollments.every((item: { userId: string }) => item.userId === SAM.id))
    const admin = await call('GET', 'progress', { token: 'token-admin', query: 'scope=all' })
    assert.equal(admin.body.enrollments.length, 2)
  })

  it('records deposits atomically and only once per reference', async () => {
    const deposit = (token: string, body: unknown) =>
      handleDeposits(new Request('http://local/api/admin/deposits', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }))
    assert.equal((await deposit('token-sam', { baazexId: 'BX-1', amountUsd: 100, reference: 'R1' })).status, 403)
    const ok = await deposit('token-admin', { baazexId: 'BX-1', amountUsd: 100.1, reference: 'R1' })
    assert.equal(ok.status, 200)
    assert.equal(((await ok.json()) as { questions: number }).questions, 15)
    const dup = await deposit('token-admin', { baazexId: 'BX-1', amountUsd: 100, reference: 'R1' })
    assert.equal(dup.status, 400)
    const user = await (await getDb()).collection('users').findOne({ _id: SAM.id } as never)
    assert.equal(user?.bonusQuestions, 3 + 15, 'credit added once')
    const stored = await (await getDb()).collection('deposits').findOne({ reference: 'R1' })
    assert.equal(String(stored?.amountUsd), '100.1')
  })

  it('deletes a course with its quiz and enrollments', async () => {
    await call('PUT', 'courses', { token: 'token-admin', body: { ...course, id: 'course-tmp', slug: 'tmp', quizId: 'quiz-tmp' } })
    await call('PUT', 'quizzes', { token: 'token-admin', body: { ...quiz, id: 'quiz-tmp', courseId: 'course-tmp' } })
    await call('POST', 'enrollments', { token: 'token-sam', body: { courseId: 'course-tmp' } })
    assert.equal((await call('DELETE', 'courses', { token: 'token-admin', query: 'id=course-tmp' })).status, 200)
    const db = await getDb()
    assert.equal(await db.collection('enrollments').countDocuments({ courseId: 'course-tmp' }), 0)
    assert.equal(await db.collection('quizzes').countDocuments({ courseId: 'course-tmp' }), 0)
  })

  it('seeds an empty catalogue for admins only', async () => {
    const payload = { categories: [], courses: [course], quizzes: [quiz] }
    assert.equal((await call('POST', 'catalog/seed', { token: 'token-sam', body: payload })).status, 403)
    const result = await call('POST', 'catalog/seed', { token: 'token-admin', body: payload })
    assert.equal(result.body.seeded, false, 'catalogue already has courses')
  })
})

describe('AI Engine limits and key protection', { skip: !testUri && 'MONGODB_TEST_URI not set' }, () => {
  const saved = { ...process.env }
  let upstream: Server
  let upstreamUrl = ''
  let upstreamStatus = 200
  let seenHeaders: IncomingHttpHeaders[] = []

  before(async () => {
    upstream = createServer((req, res) => {
      seenHeaders.push(req.headers)
      req.resume()
      req.on('end', () => {
        if (upstreamStatus !== 200) {
          res.writeHead(upstreamStatus, { 'content-type': 'application/json' }).end('{"error":"down"}')
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n')
      })
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`
    process.env.MONGODB_URI = testUri
    process.env.MONGODB_DB_NAME = `academy_engine_test_${Date.now()}`
    process.env.DATA_BACKEND = 'mongodb'
    process.env.AI_BASE_URL = upstreamUrl
    process.env.AI_API_KEY = 'sk-academy-secret'
    setTokenVerifierForTests(async (token) => people[token] ?? null)
    await ensureSchema(await getDb())
  })

  beforeEach(() => {
    upstreamStatus = 200
    seenHeaders = []
  })

  after(async () => {
    await (await getDb()).dropDatabase()
    await closeMongo()
    setTokenVerifierForTests(null)
    upstream.close()
    process.env = saved
  })

  const chat = (headers: Record<string, string>, body: Record<string, unknown> = {}) =>
    guardedEngineChat(new Request('http://local/api/engine/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }], ...body }),
    }))

  it('matches the free question count shown in the app', () => {
    const constants = readFileSync(new URL('../../src/utils/constants.ts', import.meta.url), 'utf8')
    assert.match(constants, new RegExp(`FREE_QUESTIONS = ${FREE_QUESTIONS}\\b`))
  })

  it('stops a signed-in user at their limit and marks counted replies', async () => {
    for (let index = 0; index < FREE_QUESTIONS; index += 1) {
      const response = await chat({ authorization: 'Bearer token-kim' })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('x-engine-charged'), '1')
      await response.text()
    }
    const blocked = await chat({ authorization: 'Bearer token-kim' })
    assert.equal(blocked.status, 402)
    assert.equal(seenHeaders.length, FREE_QUESTIONS, 'the AI was not called once the limit was reached')
  })

  it('gives the question back when the AI fails', async () => {
    upstreamStatus = 500
    const response = await chat({ authorization: 'Bearer token-sam' })
    assert.equal(response.status, 500)
    const user = await (await getDb()).collection('users').findOne({ _id: SAM.id } as never)
    assert.equal(user?.questionsUsed, 0)
  })

  it('limits guests by a hashed address, without storing the address', async () => {
    for (let index = 0; index < FREE_QUESTIONS; index += 1) {
      await (await chat({ 'x-forwarded-for': '203.0.113.7' })).text()
    }
    assert.equal((await chat({ 'x-forwarded-for': '203.0.113.7' })).status, 402)
    assert.equal((await chat({ 'x-forwarded-for': '203.0.113.8' })).status, 200)
    const stored = JSON.stringify(await (await getDb()).collection('engineUsage').find({}).toArray())
    assert.ok(!stored.includes('203.0.113'))
  })

  it('never sends the academy key to an address chosen by the browser', async () => {
    const response = await proxyEngineChat(new Request('http://local/api/engine/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // Points at the local stand-in server under a different path, so nothing leaves this machine.
      body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }], baseUrl: `${upstreamUrl.replace('/v1', '')}/attacker-pollinations/v1`, apiKey: '' }),
    }))
    await response.text()
    assert.equal(seenHeaders.length, 1, 'the request reached the stand-in server')
    assert.equal(seenHeaders[0]?.authorization, undefined, 'no key was attached')
  })

  it('still uses the academy key for the academy address', async () => {
    await (await proxyEngineChat(new Request('http://local/api/engine/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }),
    }))).text()
    assert.equal(seenHeaders[0]?.authorization, 'Bearer sk-academy-secret')
  })
})
