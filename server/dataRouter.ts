import { handleDatabaseHealth } from './db/health.js'
import { DatabaseConfigError, DatabaseUnavailableError, redactSecrets } from './db/mongo.js'

/**
 * Single entry point for every MongoDB-backed endpoint: /api/data/<route>.
 * One Vercel function keeps the project inside the per-deployment function limit.
 */

type Handler = (request: Request) => Promise<Response>

const routes: Record<string, Handler> = {
  health: handleDatabaseHealth,
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

export function routeOf(url: URL) {
  const fromQuery = url.searchParams.get('path')
  const raw = fromQuery ?? url.pathname.replace(/^\/api\/data\/?/, '')
  return raw.replace(/^\/+|\/+$/g, '')
}

export async function handleDataRequest(request: Request) {
  const route = routeOf(new URL(request.url))
  const handler = routes[route]
  if (!handler) return json(404, { error: 'Not found.' })
  try {
    return await handler(request)
  } catch (error) {
    if (error instanceof DatabaseConfigError) {
      console.error('[data] configuration error:', error.message)
      return json(503, { error: 'The database is not configured.' })
    }
    if (error instanceof DatabaseUnavailableError) return json(503, { error: error.message })
    console.error('[data] unhandled error on', route, error instanceof Error ? redactSecrets(error.stack ?? error.message) : error)
    return json(500, { error: 'Something went wrong. Please try again.' })
  }
}
