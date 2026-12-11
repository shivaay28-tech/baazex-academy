/**
 * Request helpers shared by the data API: JSON responses, size-limited body parsing,
 * and strict input checks. Values from the request are never passed into a query unchecked,
 * which is what prevents NoSQL injection (e.g. {"$ne": null} instead of an id).
 */

export class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  })
}

const DEFAULT_BODY_LIMIT = 256 * 1024

export async function readJsonBody(request: Request, limit = DEFAULT_BODY_LIMIT): Promise<Record<string, unknown>> {
  const text = await request.text()
  if (text.length > limit) throw new HttpError(413, 'The request is too large.')
  if (!text) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'Invalid JSON body.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'Expected a JSON object.')
  return parsed as Record<string, unknown>
}

export function requireId(value: unknown, field: string, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HttpError(400, `${field} is missing or invalid.`)
  }
  return value
}

export function optionalText(value: unknown, field: string, max: number) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > max) throw new HttpError(400, `${field} is invalid.`)
  return value
}

export function optionalInt(value: unknown, field: string, min = 0, max = 1_000_000) {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${field} is invalid.`)
  }
  return value
}

/**
 * Stored JSON (lesson modules, quiz questions) must not contain keys MongoDB treats as operators or paths.
 */
export function assertPlainJson(value: unknown, field: string, depth = 0): void {
  if (depth > 20) throw new HttpError(400, `${field} is nested too deeply.`)
  if (Array.isArray(value)) {
    for (const item of value) assertPlainJson(item, field, depth + 1)
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key.startsWith('$') || key.includes('.') || key.includes('\0')) {
        throw new HttpError(400, `${field} contains a field name that is not allowed.`)
      }
      assertPlainJson(item, field, depth + 1)
    }
    return
  }
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return
  throw new HttpError(400, `${field} contains an unsupported value.`)
}

export function iso(value: unknown) {
  return value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : ''
}
