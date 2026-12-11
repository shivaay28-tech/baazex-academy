import { AuthError, isMongoBackend } from './auth.js'
import { HttpError } from './data/http.js'
import { reserveQuestion } from './data/engine.js'
import { DatabaseConfigError, DatabaseUnavailableError } from './db/mongo.js'
import { proxyEngineChat } from './engineChatCore.js'

function jsonError(status: number, error: string) {
  return Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } })
}

/**
 * AI Engine chat with a server-side question limit (when the MongoDB backend is on).
 * One question is counted before the AI is called and refunded if the AI does not answer.
 * Responses that were counted carry `X-Engine-Charged: 1` so the browser does not count them again.
 */
export async function guardedEngineChat(request: Request): Promise<Response> {
  if (request.method !== 'POST' || !isMongoBackend()) return proxyEngineChat(request)

  let reservation
  try {
    reservation = await reserveQuestion(request)
  } catch (error) {
    if (error instanceof HttpError || error instanceof AuthError) return jsonError(error.status, error.message)
    if (error instanceof DatabaseConfigError || error instanceof DatabaseUnavailableError) {
      console.error('[engine] credit check unavailable:', error.message)
      return jsonError(503, 'The engine is temporarily unavailable.')
    }
    throw error
  }

  const response = await proxyEngineChat(request)
  if (!response.ok) {
    await reservation.refund().catch((error: unknown) => console.error('[engine] refund failed', error))
    return response
  }
  const headers = new Headers(response.headers)
  headers.set('X-Engine-Charged', '1')
  return new Response(response.body, { status: response.status, headers })
}
