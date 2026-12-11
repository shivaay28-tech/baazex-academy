/**
 * Backup, check and restore tests against a disposable local MongoDB (MONGODB_TEST_URI). Made-up data only.
 */
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { Decimal128, Double, Int32, Long, MongoClient } from 'mongodb'
import { checkBackup, createBackup, describeDatabase, restoreBackup } from '../../scripts/backup/backup.js'

const testUri = process.env.MONGODB_TEST_URI
const suffix = `${process.pid}_${Date.now()}`
const sourceName = `backup_src_${suffix}`
const restoreName = `backup_dst_${suffix}`

describe('backup and restore', { skip: !testUri && 'MONGODB_TEST_URI not set' }, () => {
  let client: MongoClient
  let dir: string
  let folder: string

  before(async () => {
    client = new MongoClient(testUri!)
    await client.connect()
    dir = mkdtempSync(path.join(tmpdir(), 'academy-backup-test-'))
    const db = client.db(sourceName)
    await db.collection('people').insertMany([
      { _id: 'u1' as never, fullName: 'Zoë Ünïcode 学生', mobile: '', avatar: null, createdAt: new Date('2026-01-02T03:04:05.678Z'), questionsUsed: 3, prefs: { a: true, b: [1, 'x', null] } },
      { _id: 'u2' as never, fullName: 'Second', ratio: new Double(5), small: new Int32(7), big: Long.fromString('9007199254740993') },
    ])
    await db.collection('money').insertOne({ _id: 'd1' as never, amount: Decimal128.fromString('1234.56'), currency: 'USD' })
    await db.createCollection('emptyOne')
    const many = Array.from({ length: 1203 }, (_, index) => ({ _id: `p${index}` as never, n: index }))
    await db.collection('items').insertMany(many)
    ;({ folder } = await createBackup(client, sourceName, dir))
  })

  after(async () => {
    await client.db(sourceName).dropDatabase().catch(() => undefined)
    await client.db(restoreName).dropDatabase().catch(() => undefined)
    await client.db(`${restoreName}_b`).dropDatabase().catch(() => undefined)
    await client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('backs up every collection with correct counts', async () => {
    const result = await checkBackup(folder)
    assert.equal(result.ok, true, result.problems.join('; '))
    const counts = Object.fromEntries(result.manifest!.collections.map((item) => [item.name, item.count]))
    assert.deepEqual(counts, { emptyOne: 0, items: 1203, money: 1, people: 2 })
  })

  it('restores into an empty database with identical documents and exact types', async () => {
    const result = await restoreBackup(client, folder, restoreName, 100)
    assert.equal(result.ok, true, result.problems.join('; '))

    const source = await describeDatabase(client.db(sourceName))
    const restored = await describeDatabase(client.db(restoreName))
    for (const [name, summary] of source) assert.deepEqual(restored.get(name), summary, name)

    const u2 = await client.db(restoreName).collection('people').findOne({ _id: 'u2' as never }, { promoteValues: false })
    assert.ok(u2?.ratio instanceof Double, 'whole-number double stays a double')
    assert.ok(u2?.small instanceof Int32)
    assert.equal(String(u2?.big as Long | undefined), '9007199254740993', 'large integer kept exactly')
    const d1 = await client.db(restoreName).collection('money').findOne({ _id: 'd1' as never })
    assert.equal(String(d1?.amount as Decimal128 | undefined), '1234.56', 'money kept exactly')
    const u1 = await client.db(restoreName).collection('people').findOne({ _id: 'u1' as never })
    assert.equal(u1?.fullName, 'Zoë Ünïcode 学生')
    assert.equal(u1?.avatar, null)
    assert.equal(u1?.mobile, '')
    assert.equal(u1 && (u1.createdAt as Date).toISOString(), '2026-01-02T03:04:05.678Z')
  })

  it('refuses to restore into a database that holds data', async () => {
    await assert.rejects(restoreBackup(client, folder, restoreName), /already holds data/)
    await assert.rejects(restoreBackup(client, folder, sourceName), /already holds data/)
  })

  it('detects a changed, shortened or incomplete backup and will not restore it', async () => {
    const copy = mkdtempSync(path.join(dir, 'damaged-'))
    for (const name of ['manifest.json', 'people.jsonl', 'money.jsonl', 'items.jsonl', 'emptyOne.jsonl']) {
      writeFileSync(path.join(copy, name), readFileSync(path.join(folder, name)))
    }
    appendFileSync(path.join(copy, 'people.jsonl'), '{"_id":"u3"}\n')
    const lines = readFileSync(path.join(copy, 'items.jsonl'), 'utf8').split('\n')
    writeFileSync(path.join(copy, 'items.jsonl'), lines.slice(0, 500).join('\n') + '\n')

    const result = await checkBackup(copy)
    assert.equal(result.ok, false)
    assert.ok(result.problems.some((item) => item.startsWith('people:')))
    assert.ok(result.problems.some((item) => item.startsWith('items:')))
    await assert.rejects(restoreBackup(client, copy, `${restoreName}_b`), /failed its check/)
    assert.equal((await client.db(`${restoreName}_b`).listCollections().toArray()).length, 0, 'nothing written')

    rmSync(path.join(copy, 'manifest.json'))
    assert.match((await checkBackup(copy)).problems[0] ?? '', /did not finish/)
  })
})
