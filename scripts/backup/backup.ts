/**
 * Backup, check and restore for an academy's MongoDB database.
 *
 * The free Atlas tier has no dependable automatic backups, so these are the academy's own.
 * - backup:  every document of every collection, as Canonical Extended JSON (keeps exact types:
 *            dates, Decimal128 money, numbers), one file per collection, plus a manifest with
 *            counts and checksums.
 * - check:   re-reads a backup and proves every file is complete and unchanged.
 * - restore: copies a backup into an EMPTY database, then compares it document by document.
 *            It never writes into a database that already holds data, so it cannot overwrite anything.
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { BSON, type ClientSession, type Db, type Document, type MongoClient } from 'mongodb'
import { ensureSchema } from '../../server/db/schema.js'

export const MANIFEST = 'manifest.json'
// Documents are read with promoteValues: false so whole-number doubles, int32 and int64 keep their exact
// MongoDB types through backup and restore (plain JS numbers would turn 5.0 into 5).
const FORMAT = 'academy-mongo-backup/1'

export interface CollectionEntry {
  name: string
  file: string
  count: number
  /** sha256 of the file bytes: proves the file was not cut short or changed. */
  fileSha256: string
  /** Order-independent digest of the documents: proves a restore holds exactly the same documents. */
  contentDigest: string
}

export interface Manifest {
  format: string
  database: string
  startedAt: string
  finishedAt: string
  /** true when all collections were read from one point-in-time snapshot. */
  snapshot: boolean
  collections: CollectionEntry[]
}

export interface CheckResult {
  ok: boolean
  problems: string[]
  manifest?: Manifest
}

export function documentHash(doc: Document) {
  return createHash('sha256').update(BSON.EJSON.stringify(doc, { relaxed: false })).digest('hex')
}

/** Digest of a set of documents, independent of the order they are read in. */
class ContentDigest {
  private hashes: string[] = []
  add(doc: Document) {
    this.hashes.push(documentHash(doc))
  }
  get count() {
    return this.hashes.length
  }
  value() {
    const sorted = [...this.hashes].sort()
    return createHash('sha256').update(sorted.join('\n')).digest('hex')
  }
}

function stamp(date: Date) {
  return date.toISOString().replace(/[:.]/g, '-')
}

async function writeLine(stream: NodeJS.WritableStream, line: string) {
  if (!stream.write(line)) await once(stream, 'drain')
}

async function closeStream(stream: ReturnType<typeof createWriteStream>) {
  stream.end()
  await once(stream, 'finish')
}

async function hashFile(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function listUserCollections(db: Db) {
  const list = await db.listCollections({}, { nameOnly: true }).toArray()
  return list
    .filter((item) => item.type === undefined || item.type === 'collection')
    .map((item) => item.name)
    .filter((name) => !name.startsWith('system.'))
    .sort()
}

/** Backs up every collection of `dbName` into a new folder under `targetDir`. Returns the folder. */
export async function createBackup(client: MongoClient, dbName: string, targetDir: string, now = new Date()) {
  const db = client.db(dbName)
  const folder = path.join(targetDir, `${dbName}-${stamp(now)}`)
  if (existsSync(folder)) throw new Error(`Backup folder already exists: ${folder}`)
  mkdirSync(folder, { recursive: true })

  // One snapshot for all collections when the server allows it, so the backup is one consistent moment.
  let session: ClientSession | undefined = client.startSession({ snapshot: true })
  try {
    await db.collection(MANIFEST).findOne({}, { session })
  } catch {
    await session.endSession()
    session = undefined
  }

  const startedAt = new Date().toISOString()
  const collections: CollectionEntry[] = []
  try {
    for (const name of await listUserCollections(db)) {
      const file = `${name}.jsonl`
      const filePath = path.join(folder, file)
      const stream = createWriteStream(filePath, { encoding: 'utf8', flags: 'wx' })
      const digest = new ContentDigest()
      const cursor = db.collection(name).find({}, { session, sort: { _id: 1 }, promoteValues: false })
      for await (const doc of cursor) {
        digest.add(doc)
        await writeLine(stream, `${BSON.EJSON.stringify(doc, { relaxed: false })}\n`)
      }
      await closeStream(stream)
      collections.push({ name, file, count: digest.count, fileSha256: await hashFile(filePath), contentDigest: digest.value() })
    }
  } finally {
    await session?.endSession()
  }

  const manifest: Manifest = {
    format: FORMAT,
    database: dbName,
    startedAt,
    finishedAt: new Date().toISOString(),
    snapshot: Boolean(session),
    collections,
  }
  writeFileSync(path.join(folder, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' })
  return { folder, manifest }
}

async function* readDocuments(filePath: string) {
  const lines = createInterface({ input: createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line) continue
    yield BSON.EJSON.parse(line, { relaxed: false }) as Document
  }
}

/** Proves a backup folder is complete: every file present, unchanged, readable, with the expected count. */
export async function checkBackup(folder: string): Promise<CheckResult> {
  const problems: string[] = []
  const manifestPath = path.join(folder, MANIFEST)
  if (!existsSync(manifestPath)) return { ok: false, problems: ['manifest.json is missing: the backup did not finish.'] }
  let manifest: Manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest
  } catch {
    return { ok: false, problems: ['manifest.json cannot be read.'] }
  }
  if (manifest.format !== FORMAT) problems.push(`Unknown backup format: ${String(manifest.format)}`)

  for (const entry of manifest.collections ?? []) {
    const filePath = path.join(folder, path.basename(entry.file))
    if (!existsSync(filePath)) {
      problems.push(`${entry.name}: file missing`)
      continue
    }
    if ((await hashFile(filePath)) !== entry.fileSha256) problems.push(`${entry.name}: file changed or damaged`)
    const digest = new ContentDigest()
    try {
      for await (const doc of readDocuments(filePath)) digest.add(doc)
    } catch {
      problems.push(`${entry.name}: a record cannot be read`)
      continue
    }
    if (digest.count !== entry.count) problems.push(`${entry.name}: ${digest.count} records, expected ${entry.count}`)
    else if (digest.value() !== entry.contentDigest) problems.push(`${entry.name}: records differ from when the backup was made`)
  }
  return { ok: problems.length === 0, problems, manifest }
}

/** Database content summary, for comparing a restored database with its backup. */
export async function describeDatabase(db: Db) {
  const result = new Map<string, { count: number; contentDigest: string }>()
  for (const name of await listUserCollections(db)) {
    const digest = new ContentDigest()
    for await (const doc of db.collection(name).find({}, { promoteValues: false })) digest.add(doc)
    result.set(name, { count: digest.count, contentDigest: digest.value() })
  }
  return result
}

/**
 * Restores a checked backup into `targetDbName`, which must be empty.
 * Returns the comparison of every collection with the backup.
 */
export async function restoreBackup(client: MongoClient, folder: string, targetDbName: string, batchSize = 500) {
  const check = await checkBackup(folder)
  if (!check.ok || !check.manifest) throw new Error(`The backup failed its check, so it was not restored:\n- ${check.problems.join('\n- ')}`)
  const manifest = check.manifest

  const target = client.db(targetDbName)
  for (const name of await listUserCollections(target)) {
    if ((await target.collection(name).estimatedDocumentCount()) > 0 || (await target.collection(name).countDocuments({}, { limit: 1 })) > 0) {
      throw new Error(`Database "${targetDbName}" already holds data (${name}). Restore only into an empty database; nothing was written.`)
    }
  }

  // Same collections, validation rules and indexes as the live app, then the documents exactly as saved.
  await ensureSchema(target)
  for (const entry of manifest.collections) {
    const collection = target.collection(entry.name)
    let batch: Document[] = []
    for await (const doc of readDocuments(path.join(folder, path.basename(entry.file)))) {
      batch.push(doc)
      if (batch.length >= batchSize) {
        await collection.insertMany(batch, { ordered: true, bypassDocumentValidation: true })
        batch = []
      }
    }
    if (batch.length) await collection.insertMany(batch, { ordered: true, bypassDocumentValidation: true })
  }

  const restored = await describeDatabase(target)
  const problems: string[] = []
  for (const entry of manifest.collections) {
    const actual = restored.get(entry.name)
    if (!actual) {
      if (entry.count > 0) problems.push(`${entry.name}: missing after restore`)
      else await target.createCollection(entry.name)
    }
    else if (actual.count !== entry.count) problems.push(`${entry.name}: ${actual.count} records, backup has ${entry.count}`)
    else if (actual.contentDigest !== entry.contentDigest) problems.push(`${entry.name}: records differ from the backup`)
  }
  return { ok: problems.length === 0, problems, manifest }
}
