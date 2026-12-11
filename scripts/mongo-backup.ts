/**
 * Backup tool for an academy's MongoDB database.
 *
 *   npm run db:backup -- backup  --env-file <file> --backup-dir <folder>
 *   npm run db:backup -- check   --backup <backup folder>
 *   npm run db:backup -- restore --env-file <file> --backup <backup folder> --target-db <empty database name>
 *
 * The env file holds MONGODB_URI and MONGODB_DB_NAME. The env file and all backups must be outside the
 * project folder: backups contain personal data and must never be committed to Git.
 * Restore only ever writes into an empty database; it never overwrites data.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MongoClient } from 'mongodb'
import { readMongoSettings, redactSecrets } from '../server/db/mongo.js'
import { checkBackup, createBackup, restoreBackup } from './backup/backup.js'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DB_NAME_PATTERN = /^[A-Za-z0-9_-]{1,63}$/

function parseArgs(argv: string[]) {
  const [mode, ...rest] = argv
  const flags = new Map<string, string>()
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index] ?? ''
    const value = rest[index + 1]
    if (!key.startsWith('--') || value === undefined || value.startsWith('--')) throw new Error(`Expected "--option value", got: ${key}`)
    flags.set(key.slice(2), value)
  }
  return { mode, flags }
}

function outsideProject(target: string, label: string) {
  const relative = path.relative(PROJECT_ROOT, path.resolve(target))
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) throw new Error(`Keep the ${label} outside the project folder.`)
  return path.resolve(target)
}

function required(flags: Map<string, string>, name: string) {
  const value = flags.get(name)
  if (!value) throw new Error(`--${name} is required.`)
  return value
}

async function connect(flags: Map<string, string>) {
  const envFile = flags.get('env-file')
  if (envFile) process.loadEnvFile(outsideProject(envFile, 'env file'))
  const settings = readMongoSettings()
  const client = new MongoClient(settings.uri, {
    appName: 'academy-backup',
    maxPoolSize: 2,
    serverSelectionTimeoutMS: 10_000,
    writeConcern: { w: 'majority' },
    readConcern: { level: 'majority' },
  })
  await client.connect()
  return { client, dbName: settings.dbName }
}

async function main() {
  const { mode, flags } = parseArgs(process.argv.slice(2))

  if (mode === 'check') {
    const folder = outsideProject(required(flags, 'backup'), 'backup')
    const result = await checkBackup(folder)
    if (!result.ok) {
      console.error(`Backup check FAILED:\n- ${result.problems.join('\n- ')}`)
      process.exitCode = 1
      return
    }
    const total = result.manifest!.collections.reduce((sum, item) => sum + item.count, 0)
    console.log(`Backup check passed: ${result.manifest!.collections.length} collections, ${total} records, all files complete and unchanged.`)
    return
  }

  if (mode === 'backup') {
    const backupDir = outsideProject(required(flags, 'backup-dir'), 'backup folder')
    const { client, dbName } = await connect(flags)
    try {
      const { folder, manifest } = await createBackup(client, dbName, backupDir)
      const check = await checkBackup(folder)
      for (const item of manifest.collections) console.log(`  ${item.name}: ${item.count}`)
      if (!check.ok) {
        console.error(`Backup written but its check FAILED:\n- ${check.problems.join('\n- ')}`)
        process.exitCode = 1
        return
      }
      console.log(`Backup complete and checked${manifest.snapshot ? ' (one consistent moment)' : ''}: ${folder}`)
    } finally {
      await client.close()
    }
    return
  }

  if (mode === 'restore') {
    const folder = outsideProject(required(flags, 'backup'), 'backup')
    const targetDb = required(flags, 'target-db')
    if (!DB_NAME_PATTERN.test(targetDb)) throw new Error('--target-db may only contain letters, numbers, "_" and "-".')
    const { client } = await connect(flags)
    try {
      const result = await restoreBackup(client, folder, targetDb)
      if (!result.ok) {
        console.error(`Restore finished but the comparison FAILED:\n- ${result.problems.join('\n- ')}`)
        process.exitCode = 1
        return
      }
      const total = result.manifest.collections.reduce((sum, item) => sum + item.count, 0)
      console.log(`Restore complete: ${total} records in "${targetDb}", identical to the backup.`)
    } finally {
      await client.close()
    }
    return
  }

  throw new Error('Usage: npm run db:backup -- <backup|check|restore> ... (see scripts/mongo-backup.ts)')
}

main().catch((error) => {
  console.error(error instanceof Error ? redactSecrets(error.message) : error)
  process.exitCode = 1
})
