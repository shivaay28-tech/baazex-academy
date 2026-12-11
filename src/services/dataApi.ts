import { isMongoAuthEnabled, isSupabaseEnabled } from '@/services/backend'
import { mongoAuth } from '@/services/mongoAuth'
import { getSupabase } from '@/services/supabase'

/** Calls the academy's MongoDB data API (/api/data/...) with the signed-in user's access token. */

const TIMEOUT_MS = 15_000

/** The signed-in user's access token (MongoDB sign-in or Supabase), or null when signed out. */
export async function currentAccessToken() {
  if (!isSupabaseEnabled()) return null
  if (isMongoAuthEnabled()) return mongoAuth.accessToken()
  try {
    const { data } = await getSupabase().auth.getSession()
    return data.session?.access_token ?? null
  } catch {
    return null
  }
}

export class DataApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function dataRequest<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  route: string,
  options: { body?: unknown; query?: Record<string, string> } = {},
): Promise<T> {
  const token = await currentAccessToken()
  const base = import.meta.env.BASE_URL.replace(/\/$/, '')
  const query = options.query ? `?${new URLSearchParams(options.query).toString()}` : ''
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`

  const response = await fetch(`${base}/api/data/${route}${query}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new DataApiError(response.status, payload.error || `Request failed (${response.status})`)
  return payload
}
