/**
 * Database layer tests.
 * Unit tests always run. Integration tests need a disposable database:
 *   MONGODB_TEST_URI=mongodb://127.0.0.1:27018/?directConnection=true npm run test:server
 * They create and drop their own temporary database and never touch any other.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { Decimal128, MongoClient, type Db } from 'mongodb'
import { routeOf, handleDataRequest } from '../../server/dataRouter.js'
import { assertSecureTransport, closeMongo, DatabaseConfigError, readMongoSettings, redactSecrets } from '../../server/db/mongo.js'
import { ensureSchema } from '../../server/db/schema.js'

function withEnv(values: Record<string, string | undefined>, run: () => void) {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key]
    if (values[key] === undefined) delete process.env[key]
    else process.env[key] = values[key]
  }
  try {
    run()
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

describe('connection settings', () => {
  it('requires TLS for remote hosts', () => {
    assert.throws(() => assertSecureTransport('mongodb://user:pw@db.example.com:27017', false), DatabaseConfigError)
    assert.throws(() => assertSecureTransport('mongodb+srv://user:pw@cluster.example.net/?tls=false', false), DatabaseConfigError)
    assert.doesNotThrow(() => assertSecureTransport('mongodb+srv://user:pw@cluster.example.net/', true))
    assert.doesNotThrow(() => assertSecureTransport('mongodb://db.example.com:27017/?tls=true', true))
  })

  it('allows plain local connections only outside production', () => {
    assert.doesNotThrow(() => assertSecureTransport('mongodb://127.0.0.1:27017', false))
    assert.throws(() => assertSecureTransport('mongodb://127.0.0.1:27017', true), DatabaseConfigError)
    assert.throws(() => assertSecureTransport('mongodb://localhost:27017,db.example.com:27017', false), DatabaseConfigError)
  })

  it('rejects missing or unsafe settings', () => {
    withEnv({ MONGODB_URI: undefined, MONGODB_DB_NAME: 'x' }, () => assert.throws(readMongoSettings, DatabaseConfigError))
    withEnv({ MONGODB_URI: 'mongodb://127.0.0.1', MONGODB_DB_NAME: undefined }, () => assert.throws(readMongoSettings, DatabaseConfigError))
    withEnv({ MONGODB_URI: 'mongodb://127.0.0.1', MONGODB_DB_NAME: 'bad name$' }, () => assert.throws(readMongoSettings, DatabaseConfigError))
    withEnv({ MONGODB_URI: 'postgres://x', MONGODB_DB_NAME: 'ok' }, () => assert.throws(readMongoSettings, DatabaseConfigError))
  })

  it('removes credentials from messages', () => {
    const text = redactSecrets('failed: mongodb+srv://admin:S3cret!@cluster0.example.net/db')
    assert.ok(!text.includes('S3cret'))
    assert.ok(!text.includes('admin:'))
    assert.ok(text.includes('mongodb+srv://***@cluster0.example.net'))
  })
})

describe('data router', () => {
  it('reads the route from the rewrite query or the path', () => {
    assert.equal(routeOf(new URL('http://x/api/data?path=health')), 'health')
    assert.equal(routeOf(new URL('http://x/api/data/health/')), 'health')
  })

  it('returns 404 for unknown routes', async () => {
    const response = await handleDataRequest(new Request('http://x/api/data/nope'))
    assert.equal(response.status, 404)
  })

  it('reports not_configured without leaking details', async () => {
    let status = 0
    let body = ''
    const saved = { uri: process.env.MONGODB_URI, db: process.env.MONGODB_DB_NAME }
    delete process.env.MONGODB_URI
    try {
      const response = await handleDataRequest(new Request('http://x/api/data/health'))
      status = response.status
      body = await response.text()
    } finally {
      if (saved.uri !== undefined) process.env.MONGODB_URI = saved.uri
      if (saved.db !== undefined) process.env.MONGODB_DB_NAME = saved.db
    }
    assert.equal(status, 503)
    assert.deepEqual(JSON.parse(body), { status: 'not_configured' })
  })
})

const testUri = process.env.MONGODB_TEST_URI

describe('against a real MongoDB', { skip: !testUri && 'MONGODB_TEST_URI not set' }, () => {
  const dbName = `academy_test_${Date.now()}`
  let client: MongoClient
  let db: Db

  before(async () => {
    client = new MongoClient(testUri ?? '')
    await client.connect()
    db = client.db(dbName)
    const report = await ensureSchema(db)
    assert.deepEqual(report.problems, [])
  })

  after(async () => {
    await db?.dropDatabase()
    await client?.close()
    await closeMongo()
  })

  it('is safe to apply the schema twice', async () => {
    const report = await ensureSchema(db)
    assert.deepEqual(report.created, [])
    assert.deepEqual(report.problems, [])
  })

  it('rejects documents that break the rules', async () => {
    const users = db.collection<{ _id: string } & Record<string, unknown>>('users')
    await assert.rejects(users.insertOne({ _id: 'u1', role: 'superuser' }))
    await assert.rejects(
      db.collection('deposits').insertOne({
        _id: 'd1', userId: 'u1', baazexId: 'B1', amountUsd: 10.5, questionsAdded: 1, reference: 'r', createdAt: new Date(),
      } as never),
      'amountUsd must be an exact decimal, not a floating-point number',
    )
  })

  it('accepts valid documents and keeps decimals exact', async () => {
    await db.collection('deposits').insertOne({
      _id: 'd2', userId: 'u1', baazexId: 'B1', amountUsd: Decimal128.fromString('100.10'), questionsAdded: 15, reference: 'ref-1', createdAt: new Date(),
    } as never)
    const stored = await db.collection('deposits').findOne({ _id: 'd2' } as never)
    assert.equal(String(stored?.amountUsd), '100.10')
  })

  it('enforces uniqueness like the old primary keys', async () => {
    const doc = { userId: 'u1', courseId: 'c1', enrolledAt: new Date(), saved: false }
    await db.collection('enrollments').insertOne({ ...doc })
    await assert.rejects(db.collection('enrollments').insertOne({ ...doc }), /duplicate key/)
    await assert.rejects(
      db.collection('deposits').insertOne({
        _id: 'd3', userId: 'u1', baazexId: 'B1', amountUsd: Decimal128.fromString('5'), questionsAdded: 1, reference: 'ref-1', createdAt: new Date(),
      } as never),
      /duplicate key/,
    )
  })

  it('supports transactions (needed for deposits)', async () => {
    const session = client.startSession()
    try {
      await session.withTransaction(async () => {
        await db.collection('activity').insertOne(
          { _id: 'a1', userId: 'u1', label: 'x', detail: '', type: 'account', at: new Date() } as never,
          { session },
        )
      })
    } finally {
      await session.endSession()
    }
    assert.equal(await db.collection('activity').countDocuments({ _id: 'a1' } as never), 1)
  })
})

describe('when the database is down', () => {
  it('fails with a clean 503 and no connection details', async () => {
    const saved = { uri: process.env.MONGODB_URI, db: process.env.MONGODB_DB_NAME }
    process.env.MONGODB_URI = 'mongodb://user:TopSecret@127.0.0.1:1/?serverSelectionTimeoutMS=300&connectTimeoutMS=300'
    process.env.MONGODB_DB_NAME = 'unreachable'
    const errors: string[] = []
    const original = console.error
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '))
    try {
      await closeMongo()
      const response = await handleDataRequest(new Request('http://x/api/data/health'))
      assert.equal(response.status, 503)
      const body = await response.text()
      assert.ok(!body.includes('TopSecret') && !body.includes('127.0.0.1'))
      assert.ok(errors.every((line) => !line.includes('TopSecret')))
    } finally {
      console.error = original
      if (saved.uri === undefined) delete process.env.MONGODB_URI
      else process.env.MONGODB_URI = saved.uri
      if (saved.db === undefined) delete process.env.MONGODB_DB_NAME
      else process.env.MONGODB_DB_NAME = saved.db
      await closeMongo()
    }
  })
})

describe('fail-fast after an outage', () => {
  it('answers the next request immediately instead of waiting again', async () => {
    const saved = { uri: process.env.MONGODB_URI, db: process.env.MONGODB_DB_NAME }
    process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/'
    process.env.MONGODB_DB_NAME = 'unreachable'
    const original = console.error
    console.error = () => undefined
    try {
      await closeMongo()
      await handleDataRequest(new Request('http://x/api/data/health'))
      const started = Date.now()
      const response = await handleDataRequest(new Request('http://x/api/data/health'))
      assert.equal(response.status, 503)
      assert.ok(Date.now() - started < 500, 'second request should not wait for a new connection attempt')
    } finally {
      console.error = original
      if (saved.uri === undefined) delete process.env.MONGODB_URI
      else process.env.MONGODB_URI = saved.uri
      if (saved.db === undefined) delete process.env.MONGODB_DB_NAME
      else process.env.MONGODB_DB_NAME = saved.db
      await closeMongo()
    }
  })
})
