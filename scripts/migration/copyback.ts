import pg from 'pg'
import { Decimal128, type Db, type Document } from 'mongodb'
import { connectionConfig, qualified, type SourceOptions } from './source.js'
import { sourceName, TABLES, type Row, type TableSpec } from './tables.js'
import type { Reporter } from './run.js'
import { canonical, checksum, RecordError } from './values.js'

/**
 * Copy back: makes an academy's Supabase tables match its MongoDB data again, for a rollback after go-live.
 *
 * Safety rules:
 * - Everything happens in ONE database transaction: either Supabase ends up matching MongoDB completely,
 *   or nothing in Supabase changes.
 * - Only records that differ are written. Identical records are left exactly as they are.
 * - The only deletions allowed are the ones the MongoDB-mode app can cause: an admin deleting a course,
 *   which also removes its quiz and enrolments. Any other record missing from MongoDB stops the run.
 * - Any field that cannot be stored exactly, a user without a login account, or a record Supabase can't
 *   read also stops the run before anything is written.
 * - Plan mode (the default) shows what would change and writes nothing.
 */

export interface CopyBackOptions {
  /** Write the changes. Without it the transaction is always rolled back. */
  apply: boolean
  /** Allow the deletions in the plan (deleted courses, their quiz and enrolments). */
  allowDeletions: boolean
  batchSize?: number
}

export interface CopyBackTableResult {
  table: string
  collection: string
  supabaseRecords: number
  mongoRecords: number
  inserts: number
  updates: number
  unchanged: number
  deletions: number
}

export interface CopyBackResult {
  applied: boolean
  stopped: boolean
  problems: string[]
  tables: CopyBackTableResult[]
}

const SEP = '\u0000'

export function fieldFor(column: string, spec?: Pick<TableSpec, 'fields'>) {
  const named = spec?.fields?.[column]
  if (named) return named
  return column === 'id' ? '_id' : column.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
}

function quote(identifier: string) {
  if (!/^[a-z_][a-z0-9_]*$/.test(identifier)) throw new Error(`Unexpected identifier ${identifier}`)
  return `"${identifier}"`
}

function rowKey(spec: TableSpec, row: Row) {
  return spec.keyColumns.map((column) => String(row[column])).join(SEP)
}

function docKey(spec: TableSpec, doc: Document) {
  return spec.keyColumns.map((column) => String(doc[fieldFor(column, spec)])).join(SEP)
}

function printableKey(key: string) {
  return key.split(SEP).join(' | ')
}

/** Converts a MongoDB value into what Postgres expects for that column, without changing it. */
export function toPostgres(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Decimal128) return value.toString()
  if (typeof value === 'object') {
    const bsonType = (value as { _bsontype?: string })._bsontype
    if (bsonType === 'Int32' || bsonType === 'Double') return Number((value as { valueOf: () => number }).valueOf())
    if (bsonType === 'Long') return String(value)
    if (bsonType) throw new RecordError(`unsupported value type ${bsonType}`)
    return JSON.stringify(value)
  }
  return value
}

interface TablePlan {
  spec: TableSpec
  columns: string[]
  upserts: Document[]
  /** Keys of records that are new to Supabase. */
  inserted: Set<string>
  deletions: Row[]
  result: CopyBackTableResult
}

async function tableColumns(client: pg.Client, spec: TableSpec) {
  const { schema, name } = sourceName(spec)
  const { rows } = await client.query<{ column_name: string }>(
    'select column_name from information_schema.columns where table_schema = $1 and table_name = $2',
    [schema, name],
  )
  return new Set(rows.map((row) => row.column_name))
}

/** Compares one table. Problems are added to `problems`; nothing is written here. */
async function planTable(client: pg.Client, db: Db, spec: TableSpec, mongoCourseIds: Set<string>, problems: string[], reporter: Reporter): Promise<TablePlan> {
  const result: CopyBackTableResult = { table: spec.table, collection: spec.collection, supabaseRecords: 0, mongoRecords: 0, inserts: 0, updates: 0, unchanged: 0, deletions: 0 }
  const existing = await tableColumns(client, spec)
  if (!existing.size) {
    problems.push(`${spec.table}: table does not exist in Supabase`)
    return { spec, columns: [], upserts: [], inserted: new Set(), deletions: [], result }
  }
  const ignored = new Set(spec.ignored ?? [])
  const unknown = [...existing].filter((column) => !(column in spec.columns) && !ignored.has(column))
  if (unknown.length) problems.push(`${spec.table}: Supabase has columns the tool does not know (${unknown.join(', ')}); they would not be filled`)
  const checkOnly = new Set(spec.checkOnly ?? [])
  // Read every known column (check-only ones are needed to convert the record); write only the mapped ones.
  const readColumns = Object.keys(spec.columns).filter((column) => existing.has(column))
  const columns = readColumns.filter((column) => !checkOnly.has(column))
  const missingColumns = Object.keys(spec.columns).filter((column) => !existing.has(column) && !checkOnly.has(column))
  const expectedFields = new Set(Object.keys(spec.columns).filter((column) => !checkOnly.has(column)).map((column) => fieldFor(column, spec)))
  if (spec.generatedId) expectedFields.delete('_id')

  const supabase = new Map<string, { row: Row; sum: string }>()
  const { rows } = await client.query<Row>(`select ${readColumns.map(quote).join(', ')} from ${qualified(spec)}`)
  for (const row of rows) {
    result.supabaseRecords += 1
    try {
      const { doc } = spec.convert(row)
      supabase.set(rowKey(spec, row), { row, sum: checksum(doc, spec.generatedId) })
    } catch (error) {
      if (!(error instanceof RecordError)) throw error
      problems.push(`${spec.table} ${printableKey(rowKey(spec, row))}: Supabase record cannot be read (${error.message})`)
    }
  }

  const upserts: Document[] = []
  const inserted = new Set<string>()
  const seen = new Set<string>()
  for await (const doc of db.collection(spec.collection).find({})) {
    result.mongoRecords += 1
    const key = docKey(spec, doc)
    if (seen.has(key)) {
      problems.push(`${spec.collection} ${printableKey(key)}: duplicate in MongoDB`)
      continue
    }
    seen.add(key)
    const fields = Object.keys(doc).filter((field) => !(spec.generatedId && field === '_id'))
    const extra = fields.filter((field) => !expectedFields.has(field))
    const absent = [...expectedFields].filter((field) => !fields.includes(field))
    if (extra.length || absent.length) {
      problems.push(`${spec.collection} ${printableKey(key)}: fields do not match Supabase columns (${[...extra.map((f) => `extra ${f}`), ...absent.map((f) => `missing ${f}`)].join(', ')})`)
      continue
    }
    for (const column of missingColumns) {
      const fallback = spec.columns[column]?.defaultIfMissing
      if (JSON.stringify(canonical(doc[fieldFor(column, spec)])) !== JSON.stringify(canonical(fallback))) {
        problems.push(`${spec.collection} ${printableKey(key)}: ${fieldFor(column, spec)} has a value but Supabase has no ${column} column`)
      }
    }
    const current = supabase.get(key)
    if (!current) {
      result.inserts += 1
      upserts.push(doc)
      inserted.add(key)
      reporter.line('copyback-changes.jsonl', { table: spec.table, key: printableKey(key), change: 'insert' })
    } else if (current.sum !== checksum(doc, spec.generatedId)) {
      result.updates += 1
      upserts.push(doc)
      reporter.line('copyback-changes.jsonl', { table: spec.table, key: printableKey(key), change: 'update' })
    } else {
      result.unchanged += 1
    }
  }

  // Records in Supabase that MongoDB no longer has. Only course deletions can explain them.
  const deletions: Row[] = []
  for (const [key, { row }] of supabase) {
    if (seen.has(key)) continue
    const explained =
      spec.table === 'courses' ||
      ((spec.table === 'quizzes' || spec.table === 'enrollments') && !mongoCourseIds.has(String(row.course_id)))
    if (!explained) {
      problems.push(`${spec.table} ${printableKey(key)}: in Supabase but not in MongoDB, and not explained by a deleted course`)
      continue
    }
    result.deletions += 1
    deletions.push(row)
    reporter.line('copyback-changes.jsonl', { table: spec.table, key: printableKey(key), change: 'delete (course was deleted)' })
  }
  return { spec, columns, upserts, inserted, deletions, result }
}

async function checkLoginAccounts(client: pg.Client, plan: TablePlan | undefined, accounts: TablePlan | undefined, problems: string[]) {
  const comingBack = new Set(accounts?.upserts.map((doc) => String(doc._id)) ?? [])
  const ids = plan?.upserts.map((doc) => String(doc._id)).filter((id) => !comingBack.has(id)) ?? []
  if (!ids.length) return
  try {
    await client.query('savepoint auth_check')
    const { rows } = await client.query<{ id: string }>('select id::text as id from auth.users where id = any($1::uuid[])', [ids])
    await client.query('release savepoint auth_check')
    const found = new Set(rows.map((row) => row.id))
    for (const id of ids) if (!found.has(id)) problems.push(`profiles ${id}: user has no Supabase login account, so the profile cannot be stored`)
  } catch {
    await client.query('rollback to savepoint auth_check')
    problems.push('Could not read Supabase login accounts (auth.users) to check new profiles')
  }
}

async function userTriggers(client: pg.Client, spec: TableSpec) {
  const { rows } = await client.query<{ name: string }>(
    `select tgname as name from pg_trigger where tgrelid = $1::regclass and not tgisinternal and tgenabled <> 'D' order by 1`,
    [qualified(spec)],
  )
  return rows.map((row) => row.name)
}

async function writeTable(client: pg.Client, plan: TablePlan, batchSize: number) {
  const { spec, columns } = plan
  const keyColumns = spec.keyColumns
  const updateColumns = columns.filter((column) => !keyColumns.includes(column))
  // Extra columns Supabase needs for a brand-new record only (updates never touch them).
  const extras = Object.entries(spec.insertDefaults ?? {}).filter(([column]) => !columns.includes(column))
  const allColumns = [...columns, ...extras.map(([column]) => column)]
  for (let start = 0; start < plan.upserts.length; start += batchSize) {
    const batch = plan.upserts.slice(start, start + batchSize)
    const values: unknown[] = []
    const tuples = batch.map((doc) => {
      const placeholders = columns.map((column) => {
        values.push(toPostgres(doc[fieldFor(column, spec)]))
        return `$${values.length}`
      })
      for (const [, value] of extras) {
        values.push(toPostgres(value))
        placeholders.push(`$${values.length}`)
      }
      return `(${placeholders.join(', ')})`
    })
    const onConflict = updateColumns.length
      ? `do update set ${updateColumns.map((column) => `${quote(column)} = excluded.${quote(column)}`).join(', ')}`
      : 'do nothing'
    await client.query(
      `insert into ${qualified(spec)} (${allColumns.map(quote).join(', ')}) values ${tuples.join(', ')} on conflict (${keyColumns.map(quote).join(', ')}) ${onConflict}`,
      values,
    )
  }
}

/** Supabase signs people in through auth.identities as well: new accounts get their "email" identity. */
async function addLoginIdentities(client: pg.Client, plan: TablePlan) {
  for (const doc of plan.upserts) {
    if (!plan.inserted.has(docKey(plan.spec, doc))) continue
    const id = String(doc._id)
    const identity = JSON.stringify({ sub: id, email: doc.email, email_verified: Boolean(doc.emailConfirmedAt), phone_verified: false })
    await client.query(
      `insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
       select $1::text, $1::text::uuid, $2::jsonb, 'email', $3::timestamptz, $3::timestamptz
       where not exists (select 1 from auth.identities where user_id = $1::text::uuid and provider = 'email')`,
      [id, identity, toPostgres(doc.createdAt)],
    )
  }
}

async function deleteRows(client: pg.Client, plan: TablePlan) {
  const keys = plan.spec.keyColumns
  for (const row of plan.deletions) {
    const where = keys.map((column, index) => `${quote(column)} = $${index + 1}`).join(' and ')
    await client.query(`delete from ${qualified(plan.spec)} where ${where}`, keys.map((column) => row[column]))
  }
}

export async function runCopyBack(sourceOptions: SourceOptions, db: Db, options: CopyBackOptions, reporter: Reporter): Promise<CopyBackResult> {
  const client = new pg.Client({ ...connectionConfig(sourceOptions), application_name: 'academy-copy-back' })
  await client.connect()
  const problems: string[] = []
  const plans: TablePlan[] = []
  let applied = false
  try {
    await client.query('begin isolation level repeatable read')
    await client.query("set local time zone 'UTC'")
    await client.query("set local lock_timeout = '15s'")

    const mongoCourseIds = new Set((await db.collection('courses').find({}, { projection: { _id: 1 } }).toArray()).map((doc) => String(doc._id)))
    for (const spec of TABLES) plans.push(await planTable(client, db, spec, mongoCourseIds, problems, reporter))
    await checkLoginAccounts(client, plans.find((plan) => plan.spec.table === 'profiles'), plans.find((plan) => plan.spec.table === 'auth.users'), problems)

    const deletions = plans.reduce((sum, plan) => sum + plan.deletions.length, 0)
    if (deletions && !options.allowDeletions) {
      problems.push(`${deletions} record(s) of deleted courses would be removed from Supabase; review the plan and run again with --allow-deletions`)
    }

    if (options.apply && !problems.length) {
      // Children first for deletions, parents first for inserts and updates.
      for (const plan of [...plans].reverse()) await deleteRows(client, plan)
      for (const plan of plans) {
        if (!plan.upserts.length) continue
        // Triggers would replace values (for example a course's "updated at" time) with new ones.
        // They are switched off for this transaction only and switched back on before it is saved.
        // Supabase's own login table belongs to Supabase, so its triggers are left alone: the sign-up trigger may add
        // a profile for a returning account, and the profiles step right after replaces it with the MongoDB profile.
        const own = sourceName(plan.spec).schema === 'public'
        const triggers = own ? await userTriggers(client, plan.spec) : []
        for (const name of triggers) await client.query(`alter table ${qualified(plan.spec)} disable trigger ${quote(name)}`)
        await writeTable(client, plan, options.batchSize ?? 200)
        for (const name of triggers) await client.query(`alter table ${qualified(plan.spec)} enable trigger ${quote(name)}`)
        if (plan.spec.table === 'auth.users') await addLoginIdentities(client, plan)
      }
      await client.query('commit')
      applied = true
    } else {
      await client.query('rollback')
    }
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    await client.end()
  }

  const tables = plans.map((plan) => plan.result)
  const stopped = problems.length > 0
  for (const problem of problems) reporter.line('copyback-problems.jsonl', { problem })
  const lines = [
    `Copy back ${applied ? 'APPLIED' : stopped ? 'STOPPED: nothing was written' : 'PLAN ONLY: nothing was written'}`,
    '',
    '| Supabase table | MongoDB collection | Supabase records | MongoDB records | To insert | To update | Unchanged | To delete |',
    '|---|---|---|---|---|---|---|---|',
    ...tables.map((t) => `| ${t.table} | ${t.collection} | ${t.supabaseRecords} | ${t.mongoRecords} | ${t.inserts} | ${t.updates} | ${t.unchanged} | ${t.deletions} |`),
    '',
    problems.length ? `Problems (${problems.length}):\n\n${problems.map((p) => `- ${p}`).join('\n')}` : 'Problems: none',
  ]
  reporter.write('copyback-summary.md', `${lines.join('\n')}\n`)
  reporter.write('copyback-summary.json', JSON.stringify({ applied, stopped, problems, tables }, null, 2))
  return { applied, stopped, problems, tables }
}
