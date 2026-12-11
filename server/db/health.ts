import { checkDatabaseHealth, DatabaseConfigError, readMongoSettings } from './mongo.js'

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

/** Public health check. Reports only up/down and latency, never configuration details. */
export async function handleDatabaseHealth(request: Request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return json(405, { error: 'Use GET.' })
  try {
    readMongoSettings()
  } catch (error) {
    if (error instanceof DatabaseConfigError) return json(503, { status: 'not_configured' })
    throw error
  }
  const health = await checkDatabaseHealth()
  return json(health.ok ? 200 : 503, { status: health.ok ? 'ok' : 'unavailable', latencyMs: health.latencyMs })
}
