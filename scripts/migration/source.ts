import { readFileSync } from 'node:fs'
import pg from 'pg'
import { sourceName, type Row, type TableSpec } from './tables.js'

/**
 * Read-only access to the Supabase Postgres database.
 * Everything is read inside one REPEATABLE READ, READ ONLY transaction: a consistent snapshot,
 * and the database refuses any write attempted through this connection.
 */

const TEXT_TYPES = [1082 /* date */, 1114 /* timestamp */, 1184 /* timestamptz */, 1700 /* numeric */, 20 /* int8 */]

export interface SourceOptions {
  url: string
  caFile?: string
  insecureTls?: boolean
}

function quote(identifier: string) {
  if (!/^[a-z_][a-z0-9_]*$/.test(identifier)) throw new Error(`Unexpected identifier ${identifier}`)
  return `"${identifier}"`
}

/** "public"."profiles" or "auth"."users". */
export function qualified(spec: Pick<TableSpec, 'table'>) {
  const { schema, name } = sourceName(spec)
  return `${quote(schema)}.${quote(name)}`
}

export function connectionConfig(options: SourceOptions): pg.ClientConfig {
  const url = new URL(options.url)
  for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) url.searchParams.delete(key)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  let ssl: pg.ClientConfig['ssl'] = false
  if (!local) {
    if (options.caFile) ssl = { ca: readFileSync(options.caFile, 'utf8'), rejectUnauthorized: true }
    else if (options.insecureTls) {
      console.warn('WARNING: TLS certificate of the source database is NOT verified (--insecure-tls).')
      ssl = { rejectUnauthorized: false }
    } else {
      throw new Error('Remote source needs TLS verification: set SUPABASE_DB_CA_FILE to the Supabase CA certificate (or pass --insecure-tls).')
    }
  }
  return {
    connectionString: url.toString(),
    ssl,
    application_name: 'academy-migration',
    statement_timeout: 120_000,
    types: {
      getTypeParser: ((oid: number, format?: string) =>
        TEXT_TYPES.includes(oid) ? (value: string) => value : pg.types.getTypeParser(oid, format as never)) as never,
    },
  }
}

export interface TableInventory {
  table: string
  exists: boolean
  rows: number
  bytes: number
  primaryKey: string[]
  foreignKeys: string[]
  columns: string[]
  missingColumns: string[]
  unexpectedColumns: string[]
}

export class Source {
  private readonly client: pg.Client
  private constructor(client: pg.Client) {
    this.client = client
  }

  static async open(options: SourceOptions) {
    const client = new pg.Client(connectionConfig(options))
    await client.connect()
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await client.query("SET LOCAL TIME ZONE 'UTC'")
    return new Source(client)
  }

  async close() {
    await this.client.query('ROLLBACK').catch(() => undefined)
    await this.client.end()
  }

  async query<T extends pg.QueryResultRow = Row>(text: string, values: unknown[] = []) {
    return (await this.client.query<T>(text, values)).rows
  }

  /** Public tables by name, plus "auth.users" when the login table exists. */
  async publicTables() {
    const rows = await this.query<{ table_name: string }>(
      `select case when table_schema = 'public' then table_name else table_schema || '.' || table_name end as table_name
       from information_schema.tables
       where table_type = 'BASE TABLE' and (table_schema = 'public' or (table_schema = 'auth' and table_name = 'users')) order by 1`,
    )
    return rows.map((row) => row.table_name)
  }

  async columns(spec: Pick<TableSpec, 'table'>) {
    const { schema, name } = sourceName(spec)
    const rows = await this.query<{ column_name: string }>(
      'select column_name from information_schema.columns where table_schema = $1 and table_name = $2 order by ordinal_position',
      [schema, name],
    )
    return rows.map((row) => row.column_name)
  }

  async inventory(spec: TableSpec, exists: boolean): Promise<TableInventory> {
    const expected = Object.keys(spec.columns)
    if (!exists) {
      return { table: spec.table, exists, rows: 0, bytes: 0, primaryKey: [], foreignKeys: [], columns: [], missingColumns: expected, unexpectedColumns: [] }
    }
    const columns = await this.columns(spec)
    const ignored = new Set(spec.ignored ?? [])
    const [{ rows, bytes }] = await this.query<{ rows: string; bytes: string }>(
      `select (select count(*) from ${qualified(spec)})::text as rows, pg_total_relation_size($1::regclass)::text as bytes`,
      [qualified(spec)],
    ) as [{ rows: string; bytes: string }]
    const primaryKey = (
      await this.query<{ column_name: string }>(
        `select a.attname as column_name from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
         where i.indrelid = $1::regclass and i.indisprimary order by array_position(i.indkey, a.attnum)`,
        [qualified(spec)],
      )
    ).map((row) => row.column_name)
    const foreignKeys = (
      await this.query<{ definition: string }>(
        "select pg_get_constraintdef(oid) as definition from pg_constraint where conrelid = $1::regclass and contype = 'f' order by conname",
        [qualified(spec)],
      )
    ).map((row) => row.definition)
    return {
      table: spec.table,
      exists,
      rows: Number(rows),
      bytes: Number(bytes),
      primaryKey,
      foreignKeys,
      columns,
      missingColumns: expected.filter((column) => !columns.includes(column)),
      unexpectedColumns: columns.filter((column) => !expected.includes(column) && !ignored.has(column)),
    }
  }

  /** Reads the table in key order, `batchSize` rows at a time, starting after `afterKey`. */
  async *batches(spec: TableSpec, columns: string[], batchSize: number, afterKey: unknown[] | null) {
    const select = columns.map(quote).join(', ')
    const keys = spec.keyColumns.map(quote).join(', ')
    let cursor = afterKey
    while (true) {
      const placeholders = spec.keyColumns.map((_, index) => `$${index + 1}`).join(', ')
      const where = cursor ? `where (${keys}) > (${placeholders})` : ''
      const rows = await this.query(
        `select ${select} from ${qualified(spec)} ${where} order by ${keys} limit ${Math.trunc(batchSize)}`,
        cursor ?? [],
      )
      if (!rows.length) return
      cursor = spec.keyColumns.map((column) => (rows[rows.length - 1] as Row)[column])
      yield { rows, lastKey: cursor }
      if (rows.length < batchSize) return
    }
  }

  /** Checks outside the main tables. Each returns null when the schema or permission is not available. */
  async extraChecks() {
    const safe = async <T>(fn: () => Promise<T>) => {
      await this.client.query('SAVEPOINT extra_check')
      try {
        const value = await fn()
        await this.client.query('RELEASE SAVEPOINT extra_check')
        return value
      } catch {
        await this.client.query('ROLLBACK TO SAVEPOINT extra_check')
        return null
      }
    }
    const one = async (sql: string) => Number(((await this.query<{ n: string }>(sql))[0] as { n: string }).n)
    return {
      authUsers: await safe(() => one('select count(*)::text as n from auth.users')),
      authUsersWithoutProfile: await safe(() =>
        one('select count(*)::text as n from auth.users u where not exists (select 1 from public.profiles p where p.id = u.id)'),
      ),
      storageObjects: await safe(() => one('select count(*)::text as n from storage.objects')),
      duplicateBaazexIds: await safe(() =>
        one("select count(*)::text as n from (select baazex_id from public.profiles where baazex_id <> '' group by 1 having count(*) > 1) d"),
      ),
      duplicateCertificates: await safe(() =>
        one('select count(*)::text as n from (select user_id, course_id from public.certificates group by 1, 2 having count(*) > 1) d'),
      ),
      progressForMissingCourses: await safe(() =>
        one('select count(*)::text as n from public.lesson_progress p where not exists (select 1 from public.courses c where c.id = p.course_id)'),
      ),
      attemptsForMissingCourses: await safe(() =>
        one('select count(*)::text as n from public.quiz_attempts a where not exists (select 1 from public.courses c where c.id = a.course_id)'),
      ),
      certificatesForMissingCourses: await safe(() =>
        one('select count(*)::text as n from public.certificates x where not exists (select 1 from public.courses c where c.id = x.course_id)'),
      ),
      depositTotalUsd: await safe(async () => ((await this.query<{ n: string }>('select coalesce(sum(amount_usd), 0)::text as n from public.deposits'))[0] as { n: string }).n),
      policies: await safe(async () => (await this.query<{ name: string }>("select tablename || '.' || policyname as name from pg_policies where schemaname = 'public' order by 1")).map((row) => row.name)),
      functions: await safe(async () => (await this.query<{ name: string }>("select p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' order by 1")).map((row) => row.name)),
      triggers: await safe(async () => (await this.query<{ name: string }>("select distinct event_object_schema || '.' || event_object_table || ':' || trigger_name as name from information_schema.triggers where event_object_schema in ('public', 'auth') order by 1")).map((row) => row.name)),
    }
  }
}
