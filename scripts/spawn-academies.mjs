import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const outRoot = path.join(root, '.academy-copies')

const ice = {
  navy: '#a9dfff',
  navy800: '#8ed4ff',
  navy700: '#6ec6ff',
  navy600: '#d4f0ff',
  baazex: '#5eb8f5',
  baazex600: '#3aa6ef',
  bright: '#7ed0ff',
  accent: '#1468b8',
  ink: '#0a1f44',
  muted: '#5a7194',
  canvas: '#f5f9ff',
  line: '#c9daf2',
  onButton: '#0a1f44',
  glow: '94 184 245',
}

const academies = [
  {
    repo: 'sigma-fx-academy',
    name: 'Sigma FX Academy',
    shortName: 'Sigma FX',
    engineName: 'Sigma FX Engine',
    company: 'Sigma FX Academy',
    url: 'https://www.sigmafxacademy.com',
    host: 'sigmafxacademy.com',
    storagePrefix: 'sigmafx.academy',
    colors: {
      navy: '#0c3d28',
      navy800: '#0a3322',
      navy700: '#145c38',
      navy600: '#1d7a4a',
      baazex: '#1fa85a',
      baazex600: '#17864a',
      bright: '#5dcc96',
      accent: '#128a45',
      ink: '#12261c',
      muted: '#5c7266',
      canvas: '#ffffff',
      line: '#d5e8dc',
      onButton: '#ffffff',
      glow: '31 168 90',
    },
  },
]

function brandFile(academy) {
  const emailHost = academy.host
  return `export const BRAND = {
  id: '${academy.repo}',
  name: '${academy.name}',
  shortName: '${academy.shortName}',
  engineName: '${academy.engineName}',
  company: '${academy.company}',
  url: '${academy.url}',
  host: '${academy.host}',
  storagePrefix: '${academy.storagePrefix}',
  demoStudentEmail: 'student@${emailHost}',
  demoAdminEmail: 'admin@${emailHost}',
  colors: ${JSON.stringify(academy.colors, null, 4).replace(/\n/g, '\n  ')},
} as const

export type Brand = typeof BRAND
`
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with ${result.status}`)
  }
}

await mkdir(outRoot, { recursive: true })

for (const academy of academies) {
  const dest = path.join(outRoot, academy.repo)
  console.log(`\n=== Copy ${academy.name} ===`)
  run('rsync', [
    '-a',
    '--delete',
    '--exclude', 'node_modules',
    '--exclude', 'dist',
    '--exclude', '.git',
    '--exclude', '.vercel',
    '--exclude', '.academy-copies',
    '--exclude', '.cursor',
    '--exclude', '.env.local',
    '--exclude', '.env',
    `${root}/`,
    `${dest}/`,
  ])
  await writeFile(path.join(dest, 'server/brand.ts'), brandFile(academy))
  const pkgPath = path.join(dest, 'package.json')
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  pkg.name = academy.repo
  await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
  const readmePath = path.join(dest, 'README.md')
  if (existsSync(readmePath)) {
    const readme = await readFile(readmePath, 'utf8')
    await writeFile(
      readmePath,
      readme
        .replaceAll('Baazex Academy', academy.name)
        .replaceAll('for **Baazex.**', `for **${academy.company}.**`)
        .replaceAll('https://baazex-academy.vercel.app/', academy.url)
        .replaceAll('student@baazex.com', `student@${academy.host}`)
        .replaceAll('admin@baazex.com', `admin@${academy.host}`),
    )
  }
  const envPath = path.join(dest, '.env.example')
  if (existsSync(envPath)) {
    const env = await readFile(envPath, 'utf8')
    await writeFile(
      envPath,
      env
        .replaceAll('Baazex Academy', academy.name)
        .replaceAll('VITE_COMPANY_NAME=Baazex', `VITE_COMPANY_NAME=${academy.company}`)
        .replaceAll('https://www.baazex.com', academy.url)
        .replaceAll('https://api.baazex.com/academy/v1', `${academy.url}/academy/v1`),
    )
  }
}
