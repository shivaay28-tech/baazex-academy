import { guardedEngineChat } from '../../server/engineChatGuarded.js'

// Node.js runtime (was Edge): the question limit needs the MongoDB driver, which does not run on Edge.
// Web-standard handlers keep the streamed reply.
export const config = { runtime: 'nodejs' }

export function POST(request: Request) {
  return guardedEngineChat(request)
}

export function OPTIONS() {
  return new Response(null, { status: 204 })
}
