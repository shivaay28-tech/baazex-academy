import { MongoClient, type Db, type MongoClientOptions } from 'mongodb'

/**
 * One MongoDB client per server instance, reused across requests.
 * Server-only: never import this from `src/` (the browser bundle).
 */

export class DatabaseConfigError extends Error {}
export class DatabaseUnavailableError extends Error {}

interface MongoSettings {
  uri: string
  dbName: string
  maxPoolSize: number
  monitor: boolean
}

interface MongoCache {
  client: MongoClient | null
  connecting: Promise<MongoClient> | null
  failedAt: number
}

const globalCache = globalThis as typeof globalThis & { __academyMongo?: MongoCache }
const cache: MongoCache = globalCache.__academyMongo ?? { client: null, connecting: null, failedAt: 0 }
globalCache.__academyMongo = cache

const DB_NAME_PATTERN = /^[A-Za-z0-9_-]{1,38}$/
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', 'host.docker.internal'])

function env(name: string) {
  return process.env[name]?.trim() || ''
}

export function isProductionRuntime() {
  return env('VERCEL_ENV') === 'production' || env('NODE_ENV') === 'production'
}

/** Remove credentials from any text before it is logged or returned. */
export function redactSecrets(text: string) {
  return text.replace(/(mongodb(?:\+srv)?:\/\/)[^@\s/]+@/gi, '$1***@')
}

function hostsOf(uri: string) {
  const withoutScheme = uri.replace(/^mongodb(\+srv)?:\/\//i, '')
  const authority = withoutScheme.split('/')[0] ?? ''
  const hostList = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority
  return hostList.split(',').map((host) => host.replace(/:\d+$/, '').toLowerCase())
}

function queryFlag(uri: string, name: string) {
  const query = uri.split('?')[1] ?? ''
  return new URLSearchParams(query).get(name)?.toLowerCase() ?? null
}

/** TLS is required everywhere except a local development database. */
export function assertSecureTransport(uri: string, production: boolean) {
  const isSrv = /^mongodb\+srv:\/\//i.test(uri)
  const tls = queryFlag(uri, 'tls') ?? queryFlag(uri, 'ssl')
  const tlsOn = isSrv ? tls !== 'false' : tls === 'true'
  if (tlsOn) return
  const localOnly = hostsOf(uri).every((host) => LOCAL_HOSTS.has(host))
  if (localOnly && !production) return
  throw new DatabaseConfigError('MONGODB_URI must use TLS (mongodb+srv:// or tls=true) outside local development.')
}

export function readMongoSettings(): MongoSettings {
  const uri = env('MONGODB_URI')
  const dbName = env('MONGODB_DB_NAME')
  if (!uri) throw new DatabaseConfigError('MONGODB_URI is not set on the server.')
  if (!/^mongodb(\+srv)?:\/\//i.test(uri)) throw new DatabaseConfigError('MONGODB_URI is not a MongoDB connection string.')
  if (!dbName) throw new DatabaseConfigError('MONGODB_DB_NAME is not set on the server.')
  if (!DB_NAME_PATTERN.test(dbName)) throw new DatabaseConfigError('MONGODB_DB_NAME may only contain letters, numbers, "_" and "-".')
  assertSecureTransport(uri, isProductionRuntime())

  const pool = Number(env('MONGODB_MAX_POOL_SIZE') || 10)
  return {
    uri,
    dbName,
    maxPoolSize: Number.isInteger(pool) && pool > 0 && pool <= 100 ? pool : 10,
    monitor: env('MONGODB_MONITOR') === '1',
  }
}

function clientOptions(settings: MongoSettings): MongoClientOptions {
  return {
    appName: 'academy-api',
    maxPoolSize: settings.maxPoolSize,
    minPoolSize: 0,
    maxIdleTimeMS: 60_000,
    serverSelectionTimeoutMS: 5_000,
    connectTimeoutMS: 10_000,
    socketTimeoutMS: 30_000,
    retryReads: true,
    retryWrites: true,
    writeConcern: { w: 'majority' },
    readConcern: { level: 'majority' },
    monitorCommands: settings.monitor,
  }
}

const SLOW_COMMAND_MS = 500

function attachMonitoring(client: MongoClient, settings: MongoSettings) {
  client.on('connectionPoolCleared', () => console.warn('[mongo] connection pool cleared'))
  client.on('serverHeartbeatFailed', (event) => {
    console.warn('[mongo] heartbeat failed', redactSecrets(String(event.failure?.message ?? '')))
  })
  if (!settings.monitor) return
  client.on('commandSucceeded', (event) => {
    if (event.duration >= SLOW_COMMAND_MS) {
      console.warn(`[mongo] slow ${event.commandName} ${Math.round(event.duration)}ms`)
    }
  })
  client.on('commandFailed', (event) => {
    console.warn(`[mongo] ${event.commandName} failed`, redactSecrets(String(event.failure?.message ?? '')))
  })
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function connectWithRetry(settings: MongoSettings, attempts = 2) {
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const client = new MongoClient(settings.uri, clientOptions(settings))
    try {
      await client.connect()
      attachMonitoring(client, settings)
      return client
    } catch (error) {
      lastError = error
      await client.close().catch(() => undefined)
      if (attempt < attempts) await wait(200 * 2 ** (attempt - 1))
    }
  }
  const reason = lastError instanceof Error ? redactSecrets(lastError.message) : 'unknown error'
  console.error('[mongo] could not connect:', reason)
  throw new DatabaseUnavailableError('The database is temporarily unavailable.')
}

/** After a failed connection, fail fast for a short time instead of making every request wait. */
const FAIL_FAST_MS = 5_000

export async function getMongoClient() {
  if (cache.client) return cache.client
  if (!cache.connecting) {
    const settings = readMongoSettings()
    if (Date.now() - cache.failedAt < FAIL_FAST_MS) {
      throw new DatabaseUnavailableError('The database is temporarily unavailable.')
    }
    cache.connecting = connectWithRetry(settings)
      .then((client) => {
        cache.client = client
        cache.failedAt = 0
        return client
      })
      .catch((error: unknown) => {
        cache.failedAt = Date.now()
        throw error
      })
      .finally(() => {
        cache.connecting = null
      })
  }
  return cache.connecting
}

export async function getDb(): Promise<Db> {
  const client = await getMongoClient()
  return client.db(readMongoSettings().dbName)
}

export interface DatabaseHealth {
  ok: boolean
  latencyMs: number
}

export async function checkDatabaseHealth(): Promise<DatabaseHealth> {
  const started = Date.now()
  try {
    const db = await getDb()
    await db.command({ ping: 1 }, { timeoutMS: 3_000 })
    return { ok: true, latencyMs: Date.now() - started }
  } catch (error) {
    console.error('[mongo] health check failed:', error instanceof Error ? redactSecrets(error.message) : error)
    return { ok: false, latencyMs: Date.now() - started }
  }
}

/** For scripts and tests. Serverless functions keep the client open between requests. */
export async function closeMongo() {
  const client = cache.client
  cache.client = null
  cache.failedAt = 0
  if (client) await client.close()
}
