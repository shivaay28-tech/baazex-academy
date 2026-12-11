/**
 * Copy back: before switching an academy back to Supabase (rollback), make Supabase match MongoDB.
 * See docs/migration/ROLLBACK_GUIDE.md. Run it only while the academy is frozen (no writes anywhere).
 *
 *   npm run db:copy-back -- plan  --env-file <file> --report-dir <folder>
 *   npm run db:copy-back -- apply --env-file <file> --report-dir <folder> --confirm <MONGODB_DB_NAME> [--allow-deletions]
 *
 * plan   shows what would change. Writes nothing.
 * apply  writes the changes in one transaction (all or nothing), then checks every record.
 *
 * The env file (outside the project) holds SUPABASE_DB_URL, SUPABASE_DB_CA_FILE, MONGODB_URI, MONGODB_DB_NAME.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeMongo, getDb, readMongoSettings, redactSecrets } from '../server/db/mongo.js'
import { runCopyBack } from './migration/copyback.js'
import { newRunId, Reporter, runVerification } from './migration/run.js'
import { Source } from './migration/source.js'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function insideProject(target: string) {
  const relative = path.relative(PROJECT_ROOT, path.resolve(target))
  return !relative.startsWith('..') && !path.isAbsolute(relative)
}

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

async function main() {
  const { mode, flags } = parseArgs(process.argv.slice(2))
  if (mode !== 'plan' && mode !== 'apply') throw new Error('Usage: npm run db:copy-back -- <plan|apply> --env-file <file> --report-dir <folder> [--confirm <db name>] [--allow-deletions]')

  const envFile = flags.get('env-file')
  if (typeof envFile === 'string') {
    if (insideProject(envFile)) throw new Error('Keep the env file with credentials outside the project folder.')
    process.loadEnvFile(envFile)
  }
  const reportDir = flags.get('report-dir')
  if (typeof reportDir !== 'string') throw new Error('--report-dir is required.')
  if (insideProject(reportDir)) throw new Error('Reports contain record ids; write them outside the project folder.')

  const url = process.env.SUPABASE_DB_URL?.trim()
  if (!url) throw new Error('SUPABASE_DB_URL is not set.')
  const { dbName } = readMongoSettings()
  if (mode === 'apply' && flags.get('confirm') !== dbName) {
    throw new Error(`apply writes to Supabase. Confirm the academy by adding: --confirm ${dbName}`)
  }

  const sourceOptions = { url, caFile: process.env.SUPABASE_DB_CA_FILE?.trim() || undefined, insecureTls: flags.has('insecure-tls') }
  const db = await getDb()
  const reporter = new Reporter(reportDir, newRunId(`copyback-${mode}`))
  const result = await runCopyBack(sourceOptions, db, { apply: mode === 'apply', allowDeletions: flags.has('allow-deletions') }, reporter)

  for (const t of result.tables) {
    console.log(`${t.table}: insert ${t.inserts}, update ${t.updates}, unchanged ${t.unchanged}, delete ${t.deletions}`)
  }
  if (result.stopped) {
    console.error(`\nSTOPPED, nothing was written to Supabase. Problems:\n- ${result.problems.join('\n- ')}`)
    console.error(`Details: ${reporter.dir}`)
    process.exitCode = 1
    return
  }
  if (!result.applied) {
    console.log(`\nPlan only, nothing was written. Details: ${reporter.dir}`)
    return
  }

  console.log('\nWritten to Supabase. Now checking every record...')
  const source = await Source.open(sourceOptions)
  try {
    const check = await runVerification(source, db, { dryRun: true, batchSize: 500, updateChanged: false, deleteExtras: false, reportDir }, reporter)
    if (!check.passed) {
      console.error(`CHECK FAILED: Supabase does not fully match MongoDB. Do not switch back yet. Details: ${reporter.dir}`)
      process.exitCode = 1
      return
    }
    console.log(`Check passed: Supabase matches MongoDB record for record. Details: ${reporter.dir}`)
  } finally {
    await source.close()
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? redactSecrets(error.message) : error)
    process.exitCode = 1
  })
  .finally(() => closeMongo())
