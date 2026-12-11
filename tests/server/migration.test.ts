/**
 * End-to-end migration tests: a disposable local Postgres running supabase/schema.sql with made-up data,
 * migrated into a disposable MongoDB. Needs both:
 *   MIGRATION_TEST_PG_URI=postgres://postgres:<pw>@127.0.0.1:54329/postgres
 *   MONGODB_TEST_URI=mongodb://127.0.0.1:27018/?directConnection=true
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { MongoClient, type Db } from 'mongodb'
import pg from 'pg'
import { ensureSchema } from '../../server/db/schema.js'
import { Reporter, runInventory, runMigration, runVerification, type RunOptions } from '../../scripts/migration/run.js'
import { Source } from '../../scripts/migration/source.js'
import { canonical, exactNumber, normalizeDecimal, parseTimestamp, RecordError } from '../../scripts/migration/values.js'

const pgUri = process.env.MIGRATION_TEST_PG_URI
const mongoUri = process.env.MONGODB_TEST_URI
const root = path.resolve(import.meta.dirname, '../..')

describe('value conversion', () => {
  it('keeps milliseconds and reports extra digits', () => {
    const notes: { field: string; original: string; stored: string }[] = []
    assert.equal(parseTimestamp('2025-02-03 11:22:33.987654+00', 'x', notes).toISOString(), '2025-02-03T11:22:33.987Z')
    assert.equal(notes.length, 1)
    assert.equal(parseTimestamp('2025-02-03 11:22:33.987000+00', 'x', notes).toISOString(), '2025-02-03T11:22:33.987Z')
    assert.equal(notes.length, 1, 'trailing zeros are not a loss')
    assert.equal(parseTimestamp('2025-02-03 11:22:33+05:30', 'x', notes).toISOString(), '2025-02-03T05:52:33.000Z')
    assert.throws(() => parseTimestamp('infinity', 'x', notes), RecordError)
  })

  it('refuses numbers that would change', () => {
    assert.equal(exactNumber('1.50', 'x'), 1.5)
    assert.equal(exactNumber('0.1', 'x'), 0.1)
    assert.throws(() => exactNumber('0.12345678901234567890', 'x'), RecordError)
    assert.equal(normalizeDecimal('-0.00'), '0')
    assert.equal(normalizeDecimal('007.10'), '7.1')
  })

  it('builds the same checksum regardless of key order', () => {
    assert.deepEqual(canonical({ b: 1, a: { d: 2, c: 3 } }), canonical({ a: { c: 3, d: 2 }, b: 1 }))
  })
})

describe('Supabase → MongoDB migration', { skip: !(pgUri && mongoUri) && 'MIGRATION_TEST_PG_URI / MONGODB_TEST_URI not set' }, () => {
  const sourceDb = `academy_src_${Date.now()}`
  let admin: pg.Client
  let writer: pg.Client
  let mongo: MongoClient
  let db: Db
  let reportDir: string
  const sourceUrl = () => {
    const url = new URL(pgUri ?? '')
    url.pathname = `/${sourceDb}`
    return url.toString()
  }
  const options = (extra: Partial<RunOptions> = {}): RunOptions => ({
    dryRun: false, batchSize: 500, updateChanged: false, deleteExtras: false, reportDir, ...extra,
  })
  async function migrate(extra: Partial<RunOptions> = {}, runId = `run-${Math.random().toString(36).slice(2)}`) {
    const source = await Source.open({ url: sourceUrl() })
    try {
      return await runMigration(source, db, options(extra), new Reporter(reportDir, extra.resume ?? runId))
    } finally {
      await source.close()
    }
  }
  async function verify(extra: Partial<RunOptions> = {}) {
    const source = await Source.open({ url: sourceUrl() })
    try {
      return await runVerification(source, db, options(extra), new Reporter(reportDir, `verify-${Math.random().toString(36).slice(2)}`))
    } finally {
      await source.close()
    }
  }
  const byTable = <T extends { table: string }>(items: T[], table: string) => items.find((item) => item.table === table) as T

  before(async () => {
    reportDir = mkdtempSync(path.join(tmpdir(), 'academy-migration-'))
    admin = new pg.Client({ connectionString: pgUri })
    await admin.connect()
    await admin.query(`create database ${sourceDb}`)
    writer = new pg.Client({ connectionString: sourceUrl() })
    await writer.connect()
    for (const file of ['tests/fixtures/fake-supabase.sql', 'supabase/schema.sql', 'tests/fixtures/sample-data.sql']) {
      await writer.query(readFileSync(path.join(root, file), 'utf8'))
    }
    mongo = new MongoClient(mongoUri ?? '')
    await mongo.connect()
    db = mongo.db(`academy_migration_test_${Date.now()}`)
    await ensureSchema(db)
  })

  after(async () => {
    await db?.dropDatabase()
    await mongo?.close()
    await writer?.end()
    await admin?.query(`drop database if exists ${sourceDb} with (force)`)
    await admin?.end()
    rmSync(reportDir, { recursive: true, force: true })
  })

  it('takes an inventory of the source', async () => {
    const source = await Source.open({ url: sourceUrl() })
    try {
      const inventory = await runInventory(source, new Reporter(reportDir, 'inventory'))
      assert.equal(byTable(inventory.tables, 'profiles').rows, 3)
      assert.equal(byTable(inventory.tables, 'activity').rows, 7)
      assert.ok(inventory.tables.every((table) => table.exists && !table.unexpectedColumns.length))
      assert.deepEqual(inventory.unknownTables, [])
      assert.equal(inventory.checks.authUsers, 4)
      assert.equal(inventory.checks.authUsersWithoutProfile, 1)
      assert.equal(inventory.checks.duplicateBaazexIds, 1)
      assert.equal(inventory.checks.storageObjects, 0)
      assert.equal(inventory.checks.progressForMissingCourses, 1)
      assert.equal(normalizeDecimal(String(inventory.checks.depositTotalUsd)), '12345779.24')
    } finally {
      await source.close()
    }
  })

  it('dry run writes nothing', async () => {
    const outcome = await migrate({ dryRun: true })
    assert.equal(byTable(outcome.results, 'profiles').inserted, 3)
    assert.equal(await db.collection('users').countDocuments(), 0)
    assert.equal(await db.collection('_migrationRuns').countDocuments(), 0)
  })

  it('resumes an interrupted run without duplicates', async () => {
    const first = await migrate({ batchSize: 2, maxBatches: 3 }, 'run-resume')
    assert.equal(first.status, 'interrupted')
    const second = await migrate({ batchSize: 2, resume: 'run-resume' })
    assert.equal(second.status, 'finished')
    for (const result of second.results) {
      assert.equal(result.failed, 0, `${result.table} failed`)
      assert.equal(result.conflicts, 0, `${result.table} conflicts`)
    }
    assert.equal(await db.collection('users').countDocuments(), 3)
    assert.equal(await db.collection('activity').countDocuments(), 7)
  })

  it('verifies every record, field by field', async () => {
    const result = await verify()
    assert.ok(result.passed, JSON.stringify(result.results.filter((item) => item.status !== 'PASS')))
    assert.equal(result.totals.sourceDepositTotalUsd, '12345779.24')
    assert.equal(result.totals.targetDepositTotalUsd, '12345779.24')
  })

  it('preserves values exactly', async () => {
    const jose = await db.collection('users').findOne({ _id: '22222222-2222-4222-8222-222222222222' } as never)
    assert.equal(jose?.fullName, 'José Núñez 🙂')
    assert.equal(jose?.bonusQuestions, 15)
    assert.deepEqual(jose?.emailPreferences, { productUpdates: false, courseNotifications: true, weeklyDigest: true })
    const priya = await db.collection('users').findOne({ _id: '33333333-3333-4333-8333-333333333333' } as never)
    assert.equal(priya?.fullName, 'प्रिया शर्मा')
    assert.equal(priya?.avatar, null)
    const course = await db.collection('courses').findOne({ _id: 'course-1' } as never)
    assert.equal(course?.durationHours, 1.5)
    assert.equal(course?.updatedAt.toISOString(), '2025-02-03T11:22:33.987Z')
    assert.equal(course?.modules[0].lessons[1].title, 'Lesson B')
    const progress = await db.collection('lessonProgress').findOne({ lessonId: 'l2' })
    assert.equal(progress?.completedAt, null)
    const note = await db.collection('lessonNotes').findOne({ userId: '33333333-3333-4333-8333-333333333333' })
    assert.equal(note?.content, '')
    const deposit = await db.collection('deposits').findOne({ reference: 'REF-1' })
    assert.equal(String(deposit?.amountUsd), '100.10')
  })

  it('is safe to run again', async () => {
    const outcome = await migrate()
    for (const result of outcome.results) {
      assert.equal(result.inserted, 0, `${result.table} inserted again`)
      assert.equal(result.updated, 0)
      assert.equal(result.unchanged, result.read)
    }
  })

  it('reports changes made in Supabase after the copy, then syncs them on request', async () => {
    await writer.query("update public.profiles set full_name = 'José N.' where id = '22222222-2222-4222-8222-222222222222'")
    await writer.query("insert into public.activity values ('act_new', '22222222-2222-4222-8222-222222222222', 'Enrolled in a course', 'X', 'enroll', now())")
    await writer.query("delete from public.activity where id = 'act_1'")

    const check = await verify()
    const activity = byTable(check.results, 'activity')
    assert.equal(byTable(check.results, 'profiles').mismatches, 1)
    assert.equal(activity.missing, 1)
    assert.equal(activity.extras, 1)
    assert.equal(check.passed, false)

    const plain = await migrate()
    assert.equal(byTable(plain.results, 'profiles').conflicts, 1, 'changed record reported, not overwritten')
    assert.equal(byTable(plain.results, 'activity').inserted, 1)
    const synced = await migrate({ updateChanged: true })
    assert.equal(byTable(synced.results, 'profiles').updated, 1)

    await verify({ deleteExtras: true })
    assert.ok((await verify()).passed)
  })

  it('catches tampering in MongoDB', async () => {
    await db.collection('deposits').updateOne({ reference: 'REF-2' }, { $set: { questionsAdded: 99 } })
    const result = await verify()
    assert.equal(byTable(result.results, 'deposits').mismatches, 1)
    assert.equal(result.passed, false)
    await migrate({ updateChanged: true, tables: ['deposits'] })
    assert.ok((await verify()).passed)
  })

  it('reports records it cannot store safely instead of skipping them', async () => {
    await writer.query(`insert into public.quizzes values ('quiz-bad', 'course-2', 'Bad', 70, '[{"id":"q","$where":"x"}]')`)
    const outcome = await migrate({ tables: ['quizzes'] })
    assert.equal(byTable(outcome.results, 'quizzes').failed, 1)
    const failures = readFileSync(path.join(reportDir, outcome.runId, 'failed.jsonl'), 'utf8')
    assert.match(failures, /quiz-bad/)
    const check = await verify({ tables: ['quizzes'] })
    assert.equal(byTable(check.results, 'quizzes').unconvertible, 1)
    await writer.query("delete from public.quizzes where id = 'quiz-bad'")
  })

  it('copies login accounts with their password hash, so nobody needs a new password', async () => {
    const accounts = db.collection('authUsers')
    assert.equal(await accounts.countDocuments(), 4)
    const ada = await accounts.findOne({ _id: '11111111-1111-4111-8111-111111111111' } as never)
    const source = (await writer.query(`select encrypted_password from auth.users where id = '11111111-1111-4111-8111-111111111111'`)).rows[0]
    assert.equal(ada?.passwordHash, source.encrypted_password)
    assert.equal(ada?.email, 'admin@example.test')
    assert.equal((ada?.emailConfirmedAt as Date).toISOString(), '2025-01-02T03:04:06.654Z')
    assert.deepEqual(ada?.metadata, { full_name: 'Ada Admin' })
    assert.deepEqual(Object.keys(ada ?? {}).sort(), ['_id', 'createdAt', 'email', 'emailConfirmedAt', 'lastSignInAt', 'metadata', 'passwordHash', 'updatedAt'],
      'Supabase-internal values such as confirmation tokens are not copied')
    const unconfirmed = await accounts.findOne({ _id: '44444444-4444-4444-8444-444444444444' } as never)
    assert.equal(unconfirmed?.emailConfirmedAt, null)
  })

  it('refuses login accounts the new sign-in cannot serve, instead of skipping them', async () => {
    await writer.query(`insert into auth.users (id, email, raw_app_meta_data, created_at) values
      ('77777777-7777-4777-8777-777777777777', 'google@example.test', '{"provider":"google","providers":["google"]}', now()),
      ('88888888-8888-4888-8888-888888888888', 'banned@example.test', '{"provider":"email","providers":["email"]}', now())`)
    await writer.query(`update auth.users set banned_until = now() + interval '1 year' where id = '88888888-8888-4888-8888-888888888888'`)
    try {
      const outcome = await migrate({ tables: ['auth.users'] })
      assert.equal(byTable(outcome.results, 'auth.users').failed, 2)
      const failures = readFileSync(path.join(reportDir, outcome.runId, 'failed.jsonl'), 'utf8')
      assert.match(failures, /google/)
      assert.match(failures, /banned/)
      assert.equal(await db.collection('authUsers').countDocuments({ email: { $in: ['google@example.test', 'banned@example.test'] } }), 0)
    } finally {
      await writer.query(`delete from public.profiles where id in ('77777777-7777-4777-8777-777777777777', '88888888-8888-4888-8888-888888888888')`)
      await writer.query(`delete from auth.users where id in ('77777777-7777-4777-8777-777777777777', '88888888-8888-4888-8888-888888888888')`)
    }
  })

  it('stops a table that has columns it does not know about', async () => {
    await writer.query('alter table public.categories add column color text')
    try {
      const outcome = await migrate({ tables: ['categories'] })
      assert.equal(byTable(outcome.results, 'categories').failed, 1)
      assert.equal(byTable(outcome.results, 'categories').read, 0)
    } finally {
      await writer.query('alter table public.categories drop column color')
    }
  })

  it('never writes to Supabase', async () => {
    const source = await Source.open({ url: sourceUrl() })
    try {
      await assert.rejects(source.query("update public.profiles set full_name = 'x'"), /read-only transaction/)
    } finally {
      await source.close()
    }
  })
})
