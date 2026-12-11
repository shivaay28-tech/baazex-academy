/**
 * Creates the academy's MongoDB collections, validation rules and indexes.
 * Safe to run more than once. It never deletes or changes documents.
 *
 *   npm run db:setup              (reads MONGODB_URI and MONGODB_DB_NAME from .env.local or the shell)
 */
import { checkDatabaseHealth, closeMongo, getDb, readMongoSettings, redactSecrets } from '../server/db/mongo.js'
import { ensureSchema } from '../server/db/schema.js'

async function main() {
  const { dbName } = readMongoSettings()
  const health = await checkDatabaseHealth()
  if (!health.ok) throw new Error('Could not reach MongoDB. Check MONGODB_URI and the Atlas network access list.')
  console.log(`Connected to database "${dbName}" (${health.latencyMs} ms).`)

  const report = await ensureSchema(await getDb())
  console.log(`Collections created: ${report.created.join(', ') || 'none'}`)
  console.log(`Validators refreshed: ${report.updated.join(', ') || 'none'}`)
  console.log(`Indexes in place: ${report.indexes.length}`)
  if (report.problems.length) {
    console.error('Problems (nothing was forced or deleted):')
    for (const problem of report.problems) console.error(`  - ${redactSecrets(problem)}`)
    process.exitCode = 1
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? redactSecrets(error.message) : error)
    process.exitCode = 1
  })
  .finally(() => closeMongo())
