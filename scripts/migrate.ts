/**
 * Supabase (Postgres) → MongoDB migration tool. Reads Supabase only; never writes to it.
 *
 *   npm run db:migrate -- <mode> --env-file <file outside the project> --report-dir <folder outside the project> [options]
 *
 * Modes
 *   inventory   Count every table, check the schema, list anything unusual. Reads only.
 *   migrate     Copy records into MongoDB. Safe to run again: unchanged records are skipped,
 *               changed records are reported as conflicts (or replaced with --update-changed).
 *   verify      Compare every record in both databases using checksums. Reads only,
 *               unless --delete-extras is given.
 *
 * Options
 *   --dry-run            Do everything except write to MongoDB.
 *   --tables a,b         Only these Supabase tables.
 *   --batch-size N       Records per batch (default 500).
 *   --resume RUN_ID      Continue an interrupted migrate run from its last checkpoint.
 *   --update-changed     Replace MongoDB records whose content differs from Supabase (final sync).
 *   --delete-extras      In verify: remove MongoDB records no longer in Supabase (final sync only).
 *   --insecure-tls       Do not verify the Supabase certificate (not recommended).
 *
 * The env file holds SUPABASE_DB_URL, MONGODB_URI, MONGODB_DB_NAME and optionally SUPABASE_DB_CA_FILE.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeMongo, getDb, redactSecrets } from '../server/db/mongo.js'
import { ensureSchema } from '../server/db/schema.js'
import { newRunId, Reporter, runInventory, runMigration, runVerification, type RunOptions } from './migration/run.js'
import { Source } from './migration/source.js'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv: string[]) {
  const [mode, ...rest] = argv
  const flags = new Map<string, string | true>()
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? ''
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`)
    const next = rest[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(arg.slice(2), next)
      index += 1
    } else flags.set(arg.slice(2), true)
  }
  return { mode, flags }
}

function insideProject(target: string) {
  const relative = path.relative(PROJECT_ROOT, path.resolve(target))
  return !relative.startsWith('..') && !path.isAbsolute(relative)
}

async function main() {
  const { mode, flags } = parseArgs(process.argv.slice(2))
  if (mode !== 'inventory' && mode !== 'migrate' && mode !== 'verify') {
    throw new Error('Usage: npm run db:migrate -- <inventory|migrate|verify> --env-file <file> --report-dir <folder> [options]')
  }
  const envFile = flags.get('env-file')
  if (typeof envFile === 'string') {
    if (insideProject(envFile)) throw new Error('Keep the env file with credentials outside the project folder.')
    process.loadEnvFile(envFile)
  }
  const reportDir = flags.get('report-dir')
  if (typeof reportDir !== 'string') throw new Error('--report-dir is required.')
  if (insideProject(reportDir)) throw new Error('Reports contain record ids; write them outside the project folder.')

  const sourceUrl = process.env.SUPABASE_DB_URL?.trim()
  if (!sourceUrl) throw new Error('SUPABASE_DB_URL is not set.')

  const options: RunOptions = {
    dryRun: flags.has('dry-run'),
    tables: typeof flags.get('tables') === 'string' ? String(flags.get('tables')).split(',').map((item) => item.trim()) : undefined,
    batchSize: Number(flags.get('batch-size') ?? 500),
    resume: typeof flags.get('resume') === 'string' ? String(flags.get('resume')) : undefined,
    updateChanged: flags.has('update-changed'),
    deleteExtras: flags.has('delete-extras'),
    reportDir,
    maxBatches: flags.has('max-batches') ? Number(flags.get('max-batches')) : undefined,
  }
  if (!Number.isInteger(options.batchSize) || options.batchSize < 1 || options.batchSize > 10_000) throw new Error('--batch-size must be 1–10000.')

  const reporter = new Reporter(reportDir, options.resume ?? newRunId(mode))
  const source = await Source.open({
    url: sourceUrl,
    caFile: process.env.SUPABASE_DB_CA_FILE?.trim() || undefined,
    insecureTls: flags.has('insecure-tls'),
  })
  try {
    if (mode === 'inventory') {
      await runInventory(source, reporter)
      console.log(`Inventory written to ${reporter.dir}`)
      return
    }
    const db = await getDb()
    if (mode === 'migrate') {
      if (!options.dryRun) {
        const schema = await ensureSchema(db)
        if (schema.problems.length) throw new Error(`MongoDB schema problems: ${schema.problems.join('; ')}`)
      }
      const outcome = await runMigration(source, db, options, reporter)
      const failed = outcome.results.reduce((sum, item) => sum + item.failed + item.conflicts, 0)
      console.log(`\n${outcome.status === 'interrupted' ? `Interrupted. Resume with --resume ${outcome.runId}` : 'Finished.'} Report: ${reporter.dir}`)
      if (failed) {
        console.error(`${failed} record(s) failed or conflicted. See failed.jsonl / conflicts.jsonl. Do not approve the migration until resolved.`)
        process.exitCode = 2
      }
      return
    }
    const verification = await runVerification(source, db, options, reporter)
    console.log(`\nVerification ${verification.passed ? 'PASSED' : 'FAILED'}. Report: ${reporter.dir}`)
    if (!verification.passed) process.exitCode = 2
  } finally {
    await source.close()
    await closeMongo()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? redactSecrets(error.message) : error)
  process.exitCode = 1
})
