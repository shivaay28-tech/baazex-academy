import { requireAuth, type AuthUser } from '../auth.js'
import { getDb } from '../db/mongo.js'
import { COLLECTIONS } from '../db/schema.js'
import { toSessionUser, type EmailPreferences, type UserDoc } from './documents.js'
import { HttpError, json, optionalInt, optionalText, readJsonBody, requireId } from './http.js'

const DEFAULT_PREFS: EmailPreferences = { productUpdates: true, courseNotifications: true, weeklyDigest: false }

async function users() {
  return (await getDb()).collection<UserDoc>(COLLECTIONS.users)
}

function metaText(metadata: Record<string, unknown>, key: string) {
  const value = metadata[key]
  return typeof value === 'string' ? value : ''
}

/**
 * Replaces the Supabase `handle_new_user` trigger: the first time a signed-in user reaches the API,
 * their profile is created from the details they gave at sign-up. Never overwrites an existing profile.
 */
export async function ensureProfile(auth: AuthUser): Promise<UserDoc> {
  const collection = await users()
  const existing = await collection.findOne({ _id: auth.id })
  if (existing) return existing
  const created = auth.createdAt ? new Date(auth.createdAt) : new Date()
  const doc: UserDoc = {
    _id: auth.id,
    fullName: metaText(auth.metadata, 'full_name') || 'Student',
    email: auth.email,
    mobile: metaText(auth.metadata, 'mobile'),
    country: metaText(auth.metadata, 'country'),
    countryCode: metaText(auth.metadata, 'country_code'),
    role: 'student',
    plan: 'free',
    questionsUsed: 0,
    bonusQuestions: 0,
    baazexId: '',
    avatar: null,
    emailPreferences: { ...DEFAULT_PREFS },
    createdAt: Number.isNaN(created.getTime()) ? new Date() : created,
  }
  await collection.updateOne({ _id: auth.id }, { $setOnInsert: doc }, { upsert: true })
  return (await collection.findOne({ _id: auth.id })) ?? doc
}

export interface Caller {
  auth: AuthUser
  profile: UserDoc
  isAdmin: boolean
}

export async function requireCaller(request: Request): Promise<Caller> {
  const auth = await requireAuth(request)
  const profile = await ensureProfile(auth)
  return { auth, profile, isAdmin: profile.role === 'admin' }
}

export async function requireAdmin(request: Request): Promise<Caller> {
  const caller = await requireCaller(request)
  if (!caller.isAdmin) throw new HttpError(403, 'Only admins can do this.')
  return caller
}

function readPrefs(value: unknown): EmailPreferences | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'emailPreferences is invalid.')
  const prefs = value as Record<string, unknown>
  for (const key of Object.keys(prefs)) {
    if (!(key in DEFAULT_PREFS) || typeof prefs[key] !== 'boolean') throw new HttpError(400, 'emailPreferences is invalid.')
  }
  return { ...DEFAULT_PREFS, ...(prefs as Partial<EmailPreferences>) }
}

/**
 * Builds a safe update. Students may change only their own contact details, preferences and Baazex ID
 * (replaces the `protect_profile_role` trigger). Admins may also change role, plan and question credit.
 * Fields a student is not allowed to change are ignored, as the old trigger did.
 */
export function profileUpdate(body: Record<string, unknown>, asAdmin: boolean) {
  const set: Partial<UserDoc> = {}
  const fullName = optionalText(body.fullName, 'fullName', 120)
  const mobile = optionalText(body.mobile, 'mobile', 40)
  const country = optionalText(body.country, 'country', 80)
  const countryCode = optionalText(body.countryCode, 'countryCode', 8)
  const baazexId = optionalText(body.baazexId, 'baazexId', 80)
  const avatar = optionalText(body.avatar, 'avatar', 2_048)
  const prefs = readPrefs(body.emailPreferences)
  if (fullName !== undefined) set.fullName = fullName.trim() || 'Student'
  if (mobile !== undefined) set.mobile = mobile
  if (country !== undefined) set.country = country
  if (countryCode !== undefined) set.countryCode = countryCode
  if (baazexId !== undefined) set.baazexId = baazexId.trim()
  if (avatar !== undefined) set.avatar = avatar || null
  if (prefs) set.emailPreferences = prefs

  if (asAdmin) {
    if (body.role !== undefined) {
      if (body.role !== 'student' && body.role !== 'admin') throw new HttpError(400, 'role is invalid.')
      set.role = body.role
    }
    if (body.plan !== undefined) {
      if (body.plan !== 'free' && body.plan !== 'basic') throw new HttpError(400, 'plan is invalid.')
      set.plan = body.plan
    }
    const bonus = optionalInt(body.bonusQuestions, 'bonusQuestions')
    const used = optionalInt(body.questionsUsed, 'questionsUsed')
    if (bonus !== undefined) set.bonusQuestions = bonus
    if (used !== undefined) set.questionsUsed = used
  }
  return set
}

export async function handleGetMe(request: Request) {
  const { profile } = await requireCaller(request)
  return json(200, { user: toSessionUser(profile) })
}

export async function handlePatchMe(request: Request) {
  const caller = await requireCaller(request)
  const set = profileUpdate(await readJsonBody(request), caller.isAdmin)
  const collection = await users()
  const updated = Object.keys(set).length
    ? await collection.findOneAndUpdate({ _id: caller.profile._id }, { $set: set }, { returnDocument: 'after' })
    : caller.profile
  return json(200, { user: toSessionUser(updated ?? caller.profile) })
}

export async function handleListUsers(request: Request) {
  await requireAdmin(request)
  const list = await (await users()).find({}).sort({ createdAt: -1 }).limit(50_000).toArray()
  return json(200, { users: list.map(toSessionUser) })
}

export async function handlePatchUser(request: Request) {
  await requireAdmin(request)
  const body = await readJsonBody(request)
  const id = requireId(body.id, 'id')
  const set = profileUpdate(body, true)
  const collection = await users()
  const updated = Object.keys(set).length
    ? await collection.findOneAndUpdate({ _id: id }, { $set: set }, { returnDocument: 'after' })
    : await collection.findOne({ _id: id })
  if (!updated) throw new HttpError(404, 'Student not found.')
  return json(200, { user: toSessionUser(updated) })
}
