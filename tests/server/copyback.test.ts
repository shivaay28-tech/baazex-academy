/**
 * Copy-back (rollback) tests: a disposable local Postgres standing in for Supabase, and a disposable MongoDB.
 * Made-up data only. Needs MIGRATION_TEST_PG_URI and MONGODB_TEST_URI (see migration.test.ts).
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { Decimal128, MongoClient, ObjectId, type Db } from 'mongodb'
import pg from 'pg'
import { ensureSchema } from '../../server/db/schema.js'
import { runCopyBack, type CopyBackOptions } from '../../scripts/migration/copyback.js'
import { Reporter, runMigration, runVerification, type RunOptions } from '../../scripts/migration/run.js'
import { Source } from '../../scripts/migration/source.js'

const pgUri = process.env.MIGRATION_TEST_PG_URI
const mongoUri = process.env.MONGODB_TEST_URI
const root = path.resolve(import.meta.dirname, '../..')
const JOSE = '22222222-2222-4222-8222-222222222222'
const PRIYA = '33333333-3333-4333-8333-333333333333'
const NEWBIE = '55555555-5555-4555-8555-555555555555'
/** bcrypt hash of a made-up test password. */
const NEWBIE_HASH = '$2a$10$00.3KW99VrumO.wiYL3G3eKygUjJ.w5XtGHHjg7KPgecQQq/lTYqm'.replace('00.3KW99', '11.3KW99')

describe('copy back (MongoDB → Supabase) for rollback', { skip: !(pgUri && mongoUri) && 'MIGRATION_TEST_PG_URI / MONGODB_TEST_URI not set' }, () => {
  const sourceDb = `academy_cb_${Date.now()}`
  let admin: pg.Client
  let sql: pg.Client
  let mongo: MongoClient
  let db: Db
  let reportDir: string
  const url = () => {
    const value = new URL(pgUri ?? '')
    value.pathname = `/${sourceDb}`
    return value.toString()
  }
  const runOptions = (): RunOptions => ({ dryRun: false, batchSize: 500, updateChanged: false, deleteExtras: false, reportDir })
  const reporter = () => new Reporter(reportDir, `r-${Math.random().toString(36).slice(2)}`)
  const copyBack = (options: Partial<CopyBackOptions> = {}) =>
    runCopyBack({ url: url() }, db, { apply: false, allowDeletions: false, ...options }, reporter())
  async function verify() {
    const source = await Source.open({ url: url() })
    try {
      return await runVerification(source, db, runOptions(), reporter())
    } finally {
      await source.close()
    }
  }
  const one = async (text: string, values: unknown[] = []) => (await sql.query(text, values)).rows[0]
  const table = (result: Awaited<ReturnType<typeof copyBack>>, name: string) => result.tables.find((t) => t.table === name)!

  before(async () => {
    reportDir = mkdtempSync(path.join(tmpdir(), 'academy-copyback-'))
    admin = new pg.Client({ connectionString: pgUri })
    await admin.connect()
    await admin.query(`create database ${sourceDb}`)
    sql = new pg.Client({ connectionString: url() })
    await sql.connect()
    for (const file of ['tests/fixtures/fake-supabase.sql', 'supabase/schema.sql', 'tests/fixtures/sample-data.sql']) {
      await sql.query(readFileSync(path.join(root, file), 'utf8'))
    }
    // Go-live requires a clean migration, so start from one: fix the sample's deliberate duplicate Baazex ID.
    await sql.query(`update public.profiles set baazex_id = 'BX-101' where id = $1`, [PRIYA])
    mongo = new MongoClient(mongoUri ?? '')
    await mongo.connect()
    db = mongo.db(`academy_copyback_test_${Date.now()}`)
    await ensureSchema(db)
    const source = await Source.open({ url: url() })
    try {
      await runMigration(source, db, runOptions(), reporter())
    } finally {
      await source.close()
    }
    assert.equal((await verify()).passed, true, 'forward migration is clean before go-live')

    // ---- A month of activity in MongoDB after the switch (logins are in MongoDB too; Supabase untouched) ----
    await db.collection('authUsers').insertOne({
      _id: NEWBIE as never, email: 'newbie@example.test', passwordHash: NEWBIE_HASH, emailConfirmedAt: new Date('2026-12-01T10:05:00Z'),
      metadata: { full_name: 'New Bie' }, createdAt: new Date('2026-12-01T10:00:00.123Z'), updatedAt: new Date('2026-12-01T10:05:00Z'), lastSignInAt: null,
    })
    // José changed his password in the MongoDB app.
    await db.collection('authUsers').updateOne({ _id: JOSE as never }, { $set: { passwordHash: NEWBIE_HASH, updatedAt: new Date('2026-12-08T00:00:00Z'), lastSignInAt: new Date('2026-12-08T00:00:01Z') } })
    await db.collection('users').insertOne({
      _id: NEWBIE as never, fullName: 'New Bie', email: 'newbie@example.test', mobile: '+1 555', country: 'Canada', countryCode: 'CA',
      role: 'student', plan: 'free', questionsUsed: 2, bonusQuestions: 10, baazexId: 'BX-200', avatar: null,
      emailPreferences: { productUpdates: true, courseNotifications: true, weeklyDigest: false }, createdAt: new Date('2026-12-01T10:00:00.123Z'),
    })
    await db.collection('users').updateOne({ _id: JOSE as never }, { $inc: { questionsUsed: 1, bonusQuestions: 5 } })
    await db.collection('enrollments').insertOne({ userId: NEWBIE, courseId: 'course-1', enrolledAt: new Date('2026-12-02T00:00:00Z'), saved: false })
    await db.collection('enrollments').updateOne({ userId: JOSE, courseId: 'course-1' }, { $set: { saved: true } })
    await db.collection('lessonProgress').insertOne({ userId: NEWBIE, courseId: 'course-1', lessonId: 'l1', completed: true, completedAt: new Date('2026-12-03T00:00:00.5Z') })
    await db.collection('lessonNotes').updateOne({ userId: JOSE, lessonId: 'l1' }, { $set: { content: 'Edited note ✓', updatedAt: new Date('2026-12-04T00:00:00Z') } })
    await db.collection('quizAttempts').insertOne({ _id: 'attempt_new' as never, userId: NEWBIE, quizId: 'quiz-1', courseId: 'course-1', answers: { q1: 'a' }, score: 100, passed: true, submittedAt: new Date('2026-12-05T00:00:00Z') })
    await db.collection('certificates').insertOne({ _id: 'BAZ-ACAD-2026-NEW01' as never, userId: NEWBIE, courseId: 'course-1', studentName: 'New Bie', courseName: 'Forex 101', completedAt: new Date('2026-12-05T00:00:01Z') })
    await db.collection('activity').insertOne({ _id: 'act_new' as never, userId: NEWBIE, label: 'Quiz passed', detail: 'Forex 101', type: 'quiz', at: new Date('2026-12-05T00:00:02Z') })
    await db.collection('deposits').insertOne({ _id: 'aaaaaaaa-0000-4000-8000-000000000009' as never, userId: NEWBIE, baazexId: 'BX-200', amountUsd: Decimal128.fromString('50.25'), questionsAdded: 8, reference: 'REF-9', createdAt: new Date('2026-12-06T00:00:00Z') })
    await db.collection('courses').updateOne({ _id: 'course-1' as never }, { $set: { title: 'Forex 101 (updated)', updatedAt: new Date('2026-12-07T08:09:10.111Z') } })
    // An admin deleted course-2: the app removes the course, its quizzes and its enrolments.
    await db.collection('enrollments').deleteMany({ courseId: 'course-2' })
    await db.collection('quizzes').deleteMany({ courseId: 'course-2' })
    await db.collection('courses').deleteOne({ _id: 'course-2' as never })
  })

  after(async () => {
    await db?.dropDatabase()
    await mongo?.close()
    await sql?.end()
    await admin?.query(`drop database if exists ${sourceDb} with (force)`)
    await admin?.end()
    rmSync(reportDir, { recursive: true, force: true })
  })

  it('plan shows the changes and writes nothing', async () => {
    const plan = await copyBack({ allowDeletions: true })
    assert.equal(plan.applied, false)
    assert.deepEqual(plan.problems, [])
    assert.deepEqual([table(plan, 'auth.users').inserts, table(plan, 'auth.users').updates], [1, 1], 'new account and changed password')
    assert.deepEqual([table(plan, 'profiles').inserts, table(plan, 'profiles').updates], [1, 1])
    assert.deepEqual([table(plan, 'enrollments').inserts, table(plan, 'enrollments').updates, table(plan, 'enrollments').deletions], [1, 1, 1])
    assert.equal(table(plan, 'courses').updates, 1)
    assert.equal(table(plan, 'courses').deletions, 1)
    assert.equal(table(plan, 'deposits').inserts, 1)
    assert.equal((await one(`select title from public.courses where id = 'course-1'`)).title, 'Forex 101')
    assert.equal(Number((await one(`select count(*) from public.courses`)).count), 2)
  })

  it('will not delete course records without --allow-deletions', async () => {
    const result = await copyBack({ apply: true })
    assert.equal(result.applied, false)
    assert.match(result.problems.join('\n'), /allow-deletions/)
    assert.equal(Number((await one(`select count(*) from public.courses`)).count), 2, 'nothing written')
  })

  it('stops, writing nothing, when MongoDB lacks a record that a course deletion does not explain', async () => {
    const saved = await db.collection('activity').findOne({ _id: 'act_1' as never })
    await db.collection('activity').deleteOne({ _id: 'act_1' as never })
    try {
      const result = await copyBack({ apply: true, allowDeletions: true })
      assert.equal(result.applied, false)
      assert.match(result.problems.join('\n'), /activity act_1: in Supabase but not in MongoDB/)
      assert.equal(Number((await one(`select count(*) from public.deposits`)).count), 3, 'nothing written')
    } finally {
      await db.collection('activity').insertOne(saved!)
    }
  })

  it('stops when a user has no login account or a record has a field Supabase cannot hold', async () => {
    await db.collection('users').insertOne({ ...(await db.collection('users').findOne({ _id: NEWBIE as never }))!, _id: '66666666-6666-4666-8666-666666666666' as never, email: 'ghost@example.test', baazexId: 'BX-300' })
    const extraId = new ObjectId()
    await db.collection('lessonNotes').insertOne({ _id: extraId, userId: JOSE, lessonId: 'l9', content: 'x', updatedAt: new Date(), mood: 'happy' })
    try {
      const result = await copyBack({ apply: true, allowDeletions: true })
      assert.equal(result.applied, false)
      assert.match(result.problems.join('\n'), /66666666-6666-4666-8666-666666666666: user has no Supabase login account/)
      assert.match(result.problems.join('\n'), /extra mood/)
      assert.equal(Number((await one(`select count(*) from public.profiles where id = '66666666-6666-4666-8666-666666666666'`)).count), 0, 'nothing written')
      assert.equal((await one(`select questions_used from public.profiles where id = $1`, [JOSE])).questions_used, 3, 'existing profile unchanged')
    } finally {
      await db.collection('users').deleteOne({ _id: '66666666-6666-4666-8666-666666666666' as never })
      await db.collection('lessonNotes').deleteOne({ _id: extraId })
    }
  })

  it('applies everything in one go, and Supabase then matches MongoDB record for record', async () => {
    const before = await one(`select created_at::text as at from public.profiles where id = '11111111-1111-4111-8111-111111111111'`)
    const result = await copyBack({ apply: true, allowDeletions: true })
    assert.deepEqual(result.problems, [])
    assert.equal(result.applied, true)

    const check = await verify()
    assert.equal(check.passed, true, JSON.stringify(check.results.filter((r) => r.status !== 'PASS')))
    assert.equal(check.totals.sourceDepositTotalUsd, check.totals.targetDepositTotalUsd)

    const course = await one(`select title, updated_at from public.courses where id = 'course-1'`)
    assert.equal(course.title, 'Forex 101 (updated)')
    assert.equal(new Date(course.updated_at).toISOString(), '2026-12-07T08:09:10.111Z', 'kept the real edit time, not the copy time')
    const triggers = await one(`select count(*) filter (where tgenabled = 'D') as off from pg_trigger where not tgisinternal and tgrelid in ('public.courses'::regclass, 'public.profiles'::regclass)`)
    assert.equal(Number(triggers.off), 0, 'triggers are switched back on')
    assert.equal((await one(`select created_at::text as at from public.profiles where id = '11111111-1111-4111-8111-111111111111'`)).at, before.at, 'unchanged records keep their exact original value (microseconds)')
    assert.equal((await one(`select amount_usd::text as a from public.deposits where reference = 'REF-9'`)).a, '50.25')
    const newbie = await one(`select bonus_questions, questions_used, baazex_id, country from public.profiles where id = $1`, [NEWBIE])
    assert.deepEqual(newbie, { bonus_questions: 10, questions_used: 2, baazex_id: 'BX-200', country: 'Canada' })
    assert.equal(Number((await one(`select count(*) from public.courses where id = 'course-2'`)).count), 0)

    const account = await one(`select email, encrypted_password, aud, role, raw_app_meta_data, raw_user_meta_data from auth.users where id = $1`, [NEWBIE])
    assert.deepEqual(account, {
      email: 'newbie@example.test', encrypted_password: NEWBIE_HASH, aud: 'authenticated', role: 'authenticated',
      raw_app_meta_data: { provider: 'email', providers: ['email'] }, raw_user_meta_data: { full_name: 'New Bie' },
    })
    const tokens = await one(`select confirmation_token, recovery_token, email_change_token_new, email_change from auth.users where id = $1`, [NEWBIE])
    assert.deepEqual(tokens, { confirmation_token: '', recovery_token: '', email_change_token_new: '', email_change: '' }, 'blank, not empty: Supabase login cannot read empty ones')
    const identity = await one(`select provider, provider_id, identity_data->>'email' as email from auth.identities where user_id = $1`, [NEWBIE])
    assert.deepEqual(identity, { provider: 'email', provider_id: NEWBIE, email: 'newbie@example.test' })
    assert.equal((await one(`select encrypted_password from auth.users where id = $1`, [JOSE])).encrypted_password, NEWBIE_HASH, 'changed password copied back')
    assert.equal((await one(`select confirmation_token from auth.users where id = $1`, [JOSE])).confirmation_token, 'internal-not-copied', 'Supabase-only columns untouched')
  })

  it('a second run finds nothing left to do', async () => {
    const result = await copyBack({ apply: true, allowDeletions: true })
    assert.deepEqual(result.problems, [])
    for (const t of result.tables) assert.equal(t.inserts + t.updates + t.deletions, 0, t.table)
  })
})
