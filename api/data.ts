import { handleDataRequest } from '../server/dataRouter.js'

export const config = { runtime: 'nodejs' }

function header(value: string | string[] | undefined) {
  if (Array.isArray(value)) return value[0] ?? ''
  return value ?? ''
}

export default async function handler(
  req: {
    method?: string
    url?: string
    headers: Record<string, string | string[] | undefined>
    body?: unknown
  },
  res: {
    statusCode: number
    setHeader: (key: string, value: string) => void
    end: (body?: string) => void
  },
) {
  const method = req.method ?? 'GET'
  const hasBody = method !== 'GET' && method !== 'HEAD'
  const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})
  const request = new Request(new URL(req.url ?? '/api/data', 'http://local'), {
    method,
    headers: {
      'content-type': header(req.headers['content-type']) || 'application/json',
      authorization: header(req.headers.authorization),
      'x-forwarded-for': header(req.headers['x-forwarded-for']),
    },
    body: hasBody ? raw || undefined : undefined,
  })
  const response = await handleDataRequest(request)
  res.statusCode = response.status
  response.headers.forEach((value, key) => {
    res.setHeader(key, value)
  })
  res.end(await response.text())
}
