import { STORAGE_KEYS } from '@/utils/constants'

/**
 * Browser side of the academy's own sign-in (/api/data/auth), used when VITE_AUTH_BACKEND=mongodb.
 * Keeps the session in this browser like Supabase did, and renews the one-hour access token automatically.
 */

export interface MongoSession {
  accessToken: string
  refreshToken: string
  /** Seconds since 1970, when the access token stops working. */
  expiresAt: number
  user: { id: string; email: string }
}

interface Reply {
  ok: boolean
  status: number
  body: Record<string, unknown>
}

const OFFLINE = 'Could not reach the server. Check your connection and try again.'
const RENEW_BEFORE_MS = 60_000

type Listener = (session: MongoSession | null) => void
const listeners = new Set<Listener>()

function isSession(value: unknown): value is MongoSession {
  const item = value as Partial<MongoSession> | null
  return Boolean(
    item && typeof item.accessToken === 'string' && typeof item.refreshToken === 'string' &&
      typeof item.expiresAt === 'number' && item.user && typeof item.user.id === 'string',
  )
}

function read(): MongoSession | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEYS.authSession) ?? 'null')
    return isSession(parsed) ? parsed : null
  } catch {
    return null
  }
}

function write(session: MongoSession | null) {
  if (session) localStorage.setItem(STORAGE_KEYS.authSession, JSON.stringify(session))
  else localStorage.removeItem(STORAGE_KEYS.authSession)
  for (const listener of listeners) listener(session)
}

function fromReply(body: Record<string, unknown>): MongoSession | null {
  const session = body.session as Partial<MongoSession> | undefined
  const user = body.user as MongoSession['user'] | undefined
  const candidate = session && user ? { ...session, user } : null
  return isSession(candidate) ? candidate : null
}

async function post(route: string, body: unknown, token?: string): Promise<Reply> {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '')
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  try {
    const response = await fetch(`${base}/api/data/auth/${route}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    })
    const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>
    return { ok: response.ok, status: response.status, body: parsed }
  } catch {
    return { ok: false, status: 0, body: { error: OFFLINE } }
  }
}

function messageOf(reply: Reply, fallback: string) {
  return typeof reply.body.error === 'string' ? reply.body.error : typeof reply.body.message === 'string' ? reply.body.message : fallback
}

let renewing: Promise<MongoSession | null> | null = null

function renew(current: MongoSession) {
  renewing ??= (async () => {
    const reply = await post('refresh', { refreshToken: current.refreshToken })
    const next = reply.ok ? fromReply(reply.body) : null
    if (next) {
      write(next)
      return next
    }
    // Another tab may have renewed it a moment earlier with the same token.
    const latest = read()
    if (latest && latest.refreshToken !== current.refreshToken) return latest
    if (reply.status === 401) {
      write(null)
      return null
    }
    // Offline or server busy: keep the session; it is tried again on the next request.
    return current.expiresAt * 1000 > Date.now() ? current : null
  })().finally(() => {
    renewing = null
  })
  return renewing
}

export const mongoAuth = {
  /** The current session, renewed first when the access token is about to expire. */
  async getSession(): Promise<MongoSession | null> {
    const session = read()
    if (!session) return null
    if (session.expiresAt * 1000 - Date.now() > RENEW_BEFORE_MS) return session
    return renew(session)
  },

  async accessToken() {
    return (await this.getSession())?.accessToken ?? null
  },

  async signIn(email: string, password: string) {
    const reply = await post('signin', { email, password })
    const session = reply.ok ? fromReply(reply.body) : null
    if (!session) return { ok: false as const, message: messageOf(reply, 'Email or password is incorrect.') }
    write(session)
    return { ok: true as const, session }
  },

  async signUp(details: { email: string; password: string; fullName: string; mobile: string; country: string; countryCode: string }) {
    const reply = await post('signup', details)
    if (!reply.ok) return { ok: false as const, message: messageOf(reply, 'Could not create the account.') }
    const session = fromReply(reply.body)
    if (session) write(session)
    return { ok: true as const, session, message: messageOf(reply, '') }
  },

  async signOut() {
    const session = read()
    write(null)
    if (session) await post('signout', { refreshToken: session.refreshToken }, session.accessToken)
  },

  async recover(email: string) {
    const reply = await post('recover', { email })
    return { ok: reply.ok, message: messageOf(reply, 'If an account exists for this email, a reset link has been sent.') }
  },

  async reset(token: string, password: string) {
    const reply = await post('reset', { token, password })
    return { ok: reply.ok, message: messageOf(reply, 'Password updated. You can sign in now.') }
  },

  async changePassword(currentPassword: string, newPassword: string) {
    const token = await this.accessToken()
    if (!token) return { ok: false, message: 'Your session expired. Sign in again.' }
    const reply = await post('password', { currentPassword, newPassword }, token)
    return { ok: reply.ok, message: messageOf(reply, 'Password updated.') }
  },

  /** Called when this tab or another tab signs in or out. */
  onChange(listener: Listener) {
    listeners.add(listener)
    const fromOtherTab = (event: StorageEvent) => {
      if (event.key === STORAGE_KEYS.authSession) listener(read())
    }
    window.addEventListener('storage', fromOtherTab)
    return () => {
      listeners.delete(listener)
      window.removeEventListener('storage', fromOtherTab)
    }
  },
}
