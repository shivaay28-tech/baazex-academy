import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  MongoBulkWriteError,
  MongoNetworkError,
  MongoServerError,
  MongoServerSelectionError,
  type AnyBulkWriteOperation,
  type Db,
  type Document,
} from 'mongodb'
import { COLLECTIONS } from '../../server/db/schema.js'
import type { Source, TableInventory } from './source.js'
import { KNOWN_TABLES, TABLES, type Row, type TableSpec } from './tables.js'
import { checksum, differingFields, normalizeDecimal, RecordError } from './values.js'

export interface RunOptions {
  dryRun: boolean
  tables?: string[]
  batchSize: number
  resume?: string
  updateChanged: boolean
  deleteExtras: boolean
  reportDir: string
  /** Testing aid: stop after this many batches to simulate an interruption. */
  maxBatches?: number
}

export interface TableResult {
  table: string
  collection: string
  read: number
  inserted: number
  unchanged: number
  updated: number
  conflicts: number
  failed: number
  precisionNotes: number
  complete: boolean
}

interface Checkpoint {
  lastKey: unknown[] | null
  complete: boolean
  result: TableResult
}

interface RunDoc {
  _id: string
  startedAt: Date
  updatedAt: Date
  status: 'running' | 'interrupted' | 'finished'
  dryRun: boolean
  tables: Record<string, Checkpoint>
}

export class Reporter {
  readonly dir: string
  readonly runId: string
  constructor(baseDir: string, runId: string) {
    this.runId = runId
    this.dir = path.join(baseDir, runId)
    mkdirSync(this.dir, { recursive: true })
  }
  line(file: string, entry: unknown) {
    appendFileSync(path.join(this.dir, file), `${JSON.stringify(entry)}\n`, 'utf8')
  }
  write(file: string, content: string) {
    writeFileSync(path.join(this.dir, file), content, 'utf8')
  }
}

export function newRunId(prefix: string) {
  return `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}`
}

function selectedTables(names?: string[]) {
  if (!names?.length) return TABLES
  const unknown = names.filter((name) => !KNOWN_TABLES.has(name))
  if (unknown.length) throw new Error(`Unknown table(s): ${unknown.join(', ')}`)
  return TABLES.filter((spec) => names.includes(spec.table))
}

function keyText(spec: TableSpec, row: Row) {
  return spec.keyColumns.map((column) => String(row[column])).join(' | ')
}

function identityText(spec: TableSpec, doc: Record<string, unknown>) {
  return JSON.stringify(spec.identity(doc))
}

function transient(error: unknown) {
  return (
    error instanceof MongoNetworkError ||
    error instanceof MongoServerSelectionError ||
    (error instanceof MongoServerError && error.hasErrorLabel('RetryableWriteError'))
  )
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------- inventory

export async function runInventory(source: Source, reporter: Reporter) {
  const existing = new Set(await source.publicTables())
  const tables: TableInventory[] = []
  for (const spec of TABLES) tables.push(await source.inventory(spec, existing.has(spec.table)))
  const unknownTables = [...existing].filter((name) => !KNOWN_TABLES.has(name))
  const checks = await source.extraChecks()
  const summary = { generatedAt: new Date().toISOString(), tables, unknownTables, checks }
  reporter.write('inventory.json', JSON.stringify(summary, null, 2))

  const lines = [
    '| Table | Exists | Records | Size (bytes) | Primary key | Links | Destination | Schema differences |',
    '|---|---|---|---|---|---|---|---|',
    ...tables.map((item) => {
      const spec = TABLES.find((table) => table.table === item.table)
      const diff = [
        item.missingColumns.length ? `missing: ${item.missingColumns.join(', ')}` : '',
        item.unexpectedColumns.length ? `**extra: ${item.unexpectedColumns.join(', ')}**` : '',
      ].filter(Boolean).join('; ')
      return `| ${item.table} | ${item.exists ? 'yes' : '**no**'} | ${item.rows} | ${item.bytes} | ${item.primaryKey.join(', ')} | ${item.foreignKeys.length} | ${spec?.collection} | ${diff || 'none'} |`
    }),
  ]
  reporter.write('inventory.md', `${lines.join('\n')}\n\nTables not covered by the migration: ${unknownTables.join(', ') || 'none'}\n\nChecks:\n\n${Object.entries(checks).map(([key, value]) => `- ${key}: ${Array.isArray(value) ? value.length : value ?? 'not available'}`).join('\n')}\n`)
  return summary
}

// ---------------------------------------------------------------- migrate

async function loadRun(db: Db, options: RunOptions, runId: string): Promise<RunDoc> {
  const runs = db.collection<RunDoc>(COLLECTIONS.migrationRuns)
  if (options.resume) {
    const run = await runs.findOne({ _id: options.resume })
    if (!run) throw new Error(`No migration run "${options.resume}" to resume.`)
    return run
  }
  const run: RunDoc = { _id: runId, startedAt: new Date(), updatedAt: new Date(), status: 'running', dryRun: options.dryRun, tables: {} }
  if (!options.dryRun) await runs.insertOne(run)
  return run
}

async function saveCheckpoint(db: Db, options: RunOptions, run: RunDoc) {
  if (options.dryRun) return
  run.updatedAt = new Date()
  await db.collection<RunDoc>(COLLECTIONS.migrationRuns).replaceOne({ _id: run._id }, run)
}

interface Planned {
  key: string
  doc: Record<string, unknown>
  sum: string
}

async function existingByIdentity(db: Db, spec: TableSpec, planned: Planned[]) {
  const collection = db.collection(spec.collection)
  const filter = spec.generatedId
    ? { $or: planned.map((item) => spec.identity(item.doc)) }
    : { _id: { $in: planned.map((item) => String(item.doc._id)) } }
  const found = new Map<string, Document>()
  if (!planned.length) return found
  for (const doc of await collection.find(filter as Document).toArray()) found.set(identityText(spec, doc), doc)
  return found
}

async function writeBatch(db: Db, spec: TableSpec, planned: Planned[], options: RunOptions, result: TableResult, reporter: Reporter) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const existing = await existingByIdentity(db, spec, planned)
      const ops: AnyBulkWriteOperation<Document>[] = []
      const opKeys: string[] = []
      const counts = { inserted: 0, unchanged: 0, updated: 0, conflicts: 0 }
      for (const item of planned) {
        const current = existing.get(identityText(spec, item.doc))
        if (!current) {
          counts.inserted += 1
          ops.push({ insertOne: { document: { ...item.doc } } })
          opKeys.push(item.key)
        } else if (checksum(current, spec.generatedId) === item.sum) {
          counts.unchanged += 1
        } else if (options.updateChanged) {
          counts.updated += 1
          const { _id: _ignored, ...fields } = item.doc
          ops.push({ replaceOne: { filter: spec.generatedId ? { _id: current._id } : { _id: item.doc._id }, replacement: spec.generatedId ? fields : item.doc } })
          opKeys.push(item.key)
        } else {
          counts.conflicts += 1
          reporter.line('conflicts.jsonl', { table: spec.table, key: item.key, fields: differingFields(current, item.doc, spec.generatedId) })
        }
      }
      let failedOps = 0
      if (ops.length && !options.dryRun) {
        try {
          await db.collection(spec.collection).bulkWrite(ops, { ordered: false })
        } catch (error) {
          if (!(error instanceof MongoBulkWriteError) || transient(error)) throw error
          const writeErrors = Array.isArray(error.writeErrors) ? error.writeErrors : [error.writeErrors]
          for (const writeError of writeErrors) {
            failedOps += 1
            reporter.line('failed.jsonl', {
              table: spec.table,
              key: opKeys[writeError.index] ?? 'unknown',
              reason: writeError.code === 11000 ? 'duplicate value for a unique rule (e.g. same user and course twice)' : writeError.errmsg,
              code: writeError.code,
            })
          }
        }
      }
      result.inserted += counts.inserted
      result.unchanged += counts.unchanged
      result.updated += counts.updated
      result.conflicts += counts.conflicts
      result.failed += failedOps
      if (failedOps) result.inserted = Math.max(0, result.inserted - failedOps)
      return
    } catch (error) {
      if (!transient(error) || attempt >= 4) throw error
      console.warn(`  temporary database problem, retrying batch (attempt ${attempt + 1}/4)`)
      await wait(500 * 2 ** (attempt - 1))
    }
  }
}

export async function runMigration(source: Source, db: Db, options: RunOptions, reporter: Reporter) {
  const run = await loadRun(db, options, reporter.runId)
  const existing = new Set(await source.publicTables())
  const results: TableResult[] = []
  let batches = 0
  let interrupted = false

  for (const spec of selectedTables(options.tables)) {
    const checkpoint: Checkpoint = run.tables[spec.table] ?? {
      lastKey: null,
      complete: false,
      result: { table: spec.table, collection: spec.collection, read: 0, inserted: 0, unchanged: 0, updated: 0, conflicts: 0, failed: 0, precisionNotes: 0, complete: false },
    }
    run.tables[spec.table] = checkpoint
    results.push(checkpoint.result)
    if (checkpoint.complete) {
      console.log(`${spec.table}: already complete in this run`)
      continue
    }
    if (!existing.has(spec.table)) {
      reporter.line('failed.jsonl', { table: spec.table, key: '*', reason: 'table does not exist in the source database' })
      checkpoint.result.failed += 1
      continue
    }
    const inventory = await source.inventory(spec, true)
    if (inventory.unexpectedColumns.length) {
      // Never drop data silently: a column we do not know about stops this table.
      reporter.line('failed.jsonl', { table: spec.table, key: '*', reason: `unmapped columns: ${inventory.unexpectedColumns.join(', ')}` })
      checkpoint.result.failed += 1
      console.error(`${spec.table}: stopped, unmapped columns ${inventory.unexpectedColumns.join(', ')}`)
      continue
    }
    const columns = Object.keys(spec.columns).filter((column) => inventory.columns.includes(column))

    for await (const batch of source.batches(spec, columns, options.batchSize, checkpoint.lastKey)) {
      const planned: Planned[] = []
      for (const row of batch.rows) {
        checkpoint.result.read += 1
        const key = keyText(spec, row)
        try {
          const { doc, precision } = spec.convert(row)
          for (const note of precision) {
            checkpoint.result.precisionNotes += 1
            reporter.line('precision.jsonl', { table: spec.table, key, ...note })
          }
          planned.push({ key, doc, sum: checksum(doc, spec.generatedId) })
        } catch (error) {
          if (!(error instanceof RecordError)) throw error
          checkpoint.result.failed += 1
          reporter.line('failed.jsonl', { table: spec.table, key, reason: error.message })
        }
      }
      await writeBatch(db, spec, planned, options, checkpoint.result, reporter)
      checkpoint.lastKey = batch.lastKey
      await saveCheckpoint(db, options, run)
      batches += 1
      if (options.maxBatches && batches >= options.maxBatches) {
        interrupted = true
        break
      }
    }
    if (interrupted) break
    checkpoint.complete = true
    checkpoint.result.complete = true
    await saveCheckpoint(db, options, run)
    const r = checkpoint.result
    console.log(`${spec.table} → ${spec.collection}: read ${r.read}, inserted ${r.inserted}, unchanged ${r.unchanged}, updated ${r.updated}, conflicts ${r.conflicts}, failed ${r.failed}`)
  }

  run.status = interrupted ? 'interrupted' : 'finished'
  await saveCheckpoint(db, options, run)
  const lines = [
    `Run: ${run._id}${options.dryRun ? ' (DRY RUN: nothing was written)' : ''}`,
    '',
    '| Source table | Collection | Read | Inserted | Unchanged | Updated | Conflicts | Failed | Precision notes | Complete |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...results.map((r) => `| ${r.table} | ${r.collection} | ${r.read} | ${r.inserted} | ${r.unchanged} | ${r.updated} | ${r.conflicts} | ${r.failed} | ${r.precisionNotes} | ${r.complete ? 'yes' : 'no'} |`),
  ]
  reporter.write('migration-summary.md', `${lines.join('\n')}\n`)
  reporter.write('migration-summary.json', JSON.stringify({ runId: run._id, status: run.status, dryRun: options.dryRun, results }, null, 2))
  return { runId: run._id, status: run.status, results }
}

// ---------------------------------------------------------------- verify

export interface VerifyResult {
  table: string
  collection: string
  sourceRecords: number
  targetRecords: number
  missing: number
  duplicates: number
  mismatches: number
  extras: number
  unconvertible: number
  status: 'PASS' | 'FAIL'
}

function sumDecimals(values: string[]) {
  const scale = Math.max(0, ...values.map((value) => (normalizeDecimal(value).split('.')[1] ?? '').length))
  const total = values.reduce((acc, value) => {
    const [whole = '0', fraction = ''] = normalizeDecimal(value).replace('-', '').split('.')
    const units = BigInt(whole + fraction.padEnd(scale, '0'))
    return acc + (value.trim().startsWith('-') ? -units : units)
  }, 0n)
  const text = (total < 0n ? -total : total).toString().padStart(scale + 1, '0')
  const result = scale ? `${text.slice(0, -scale)}.${text.slice(-scale)}` : text
  return normalizeDecimal(`${total < 0n ? '-' : ''}${result}`)
}

export async function runVerification(source: Source, db: Db, options: RunOptions, reporter: Reporter) {
  const existing = new Set(await source.publicTables())
  const results: VerifyResult[] = []
  const totals: Record<string, string> = {}

  for (const spec of selectedTables(options.tables)) {
    const result: VerifyResult = { table: spec.table, collection: spec.collection, sourceRecords: 0, targetRecords: 0, missing: 0, duplicates: 0, mismatches: 0, extras: 0, unconvertible: 0, status: 'PASS' }
    results.push(result)
    const expected = new Map<string, { key: string; doc: Record<string, unknown>; sum: string }>()
    if (existing.has(spec.table)) {
      const inventory = await source.inventory(spec, true)
      const columns = Object.keys(spec.columns).filter((column) => inventory.columns.includes(column))
      for await (const batch of source.batches(spec, columns, options.batchSize, null)) {
        for (const row of batch.rows) {
          result.sourceRecords += 1
          const key = keyText(spec, row)
          try {
            const { doc } = spec.convert(row)
            expected.set(identityText(spec, doc), { key, doc, sum: checksum(doc, spec.generatedId) })
          } catch (error) {
            if (!(error instanceof RecordError)) throw error
            result.unconvertible += 1
            reporter.line('verify-problems.jsonl', { table: spec.table, key, problem: 'unconvertible', reason: error.message })
          }
        }
      }
    }

    const seen = new Set<string>()
    const extras: Document[] = []
    for await (const doc of db.collection(spec.collection).find({})) {
      result.targetRecords += 1
      const identity = identityText(spec, doc)
      if (seen.has(identity)) {
        result.duplicates += 1
        reporter.line('verify-problems.jsonl', { table: spec.table, identity, problem: 'duplicate' })
        continue
      }
      seen.add(identity)
      const source = expected.get(identity)
      if (!source) {
        result.extras += 1
        extras.push(doc)
        reporter.line('verify-problems.jsonl', { table: spec.table, identity, problem: 'not in source (created or deleted since?)' })
      } else if (checksum(doc, spec.generatedId) !== source.sum) {
        result.mismatches += 1
        reporter.line('verify-problems.jsonl', { table: spec.table, key: source.key, problem: 'mismatch', fields: differingFields(doc, source.doc, spec.generatedId) })
      }
    }
    for (const [identity, item] of expected) {
      if (!seen.has(identity)) {
        result.missing += 1
        reporter.line('verify-problems.jsonl', { table: spec.table, key: item.key, problem: 'missing in MongoDB' })
      }
    }
    if (options.deleteExtras && !options.dryRun && extras.length) {
      await db.collection(spec.collection).deleteMany({ _id: { $in: extras.map((doc) => doc._id) } })
      reporter.line('deleted-extras.jsonl', { table: spec.table, count: extras.length })
      console.log(`${spec.table}: removed ${extras.length} record(s) that no longer exist in the source`)
      result.extras = 0
    }
    if (spec.table === 'deposits') {
      const sourceAmounts = [...expected.values()].map((item) => String(item.doc.amountUsd))
      const targetAmounts = (await db.collection(spec.collection).find({}, { projection: { amountUsd: 1 } }).toArray()).map((doc) => String(doc.amountUsd))
      totals.sourceDepositTotalUsd = sumDecimals(sourceAmounts)
      totals.targetDepositTotalUsd = sumDecimals(targetAmounts)
      if (totals.sourceDepositTotalUsd !== totals.targetDepositTotalUsd) result.mismatches += 1
    }
    const problems = result.missing + result.duplicates + result.mismatches + result.extras + result.unconvertible
    result.status = problems === 0 && result.sourceRecords === result.targetRecords ? 'PASS' : 'FAIL'
    console.log(`${spec.table}: ${result.status} (source ${result.sourceRecords}, mongo ${result.targetRecords}, missing ${result.missing}, duplicates ${result.duplicates}, mismatches ${result.mismatches}, extras ${result.extras})`)
  }

  const lines = [
    '| Source Table | MongoDB Collection | Source Records | Migrated Records | Missing | Duplicates | Mismatches | Not in source | Unconvertible | Status |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...results.map((r) => `| ${r.table} | ${r.collection} | ${r.sourceRecords} | ${r.targetRecords} | ${r.missing} | ${r.duplicates} | ${r.mismatches} | ${r.extras} | ${r.unconvertible} | ${r.status} |`),
  ]
  const totalsText = Object.keys(totals).length ? `\n\nDeposit totals (USD): source ${totals.sourceDepositTotalUsd}, MongoDB ${totals.targetDepositTotalUsd}\n` : '\n'
  reporter.write('verification.md', `${lines.join('\n')}${totalsText}`)
  reporter.write('verification.json', JSON.stringify({ results, totals }, null, 2))
  return { results, totals, passed: results.every((r) => r.status === 'PASS') }
}
