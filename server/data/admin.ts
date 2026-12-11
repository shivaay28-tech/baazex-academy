import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { Decimal128, MongoServerError } from 'mongodb'
import { AuthError, isMongoAuth } from '../auth.js'
import { getDb, getMongoClient } from '../db/mongo.js'
import { COLLECTIONS } from '../db/schema.js'
import { toSessionUser, type DepositDoc, type UserDoc } from './documents.js'
import { HttpError, json, readJsonBody } from './http.js'
import { checkNewPassword, createAccount } from '../login/accounts.js'
import { requireAdmin } from './users.js'

/** MongoDB versions of /api/admin/users and /api/admin/deposits. Sign-in accounts are in Supabase Auth, or in MongoDB when AUTH_BACKEND=mongodb. */

function adminError(error: unknown, fallback: string) {
  if (error instanceof HttpError || error instanceof AuthError) return json(error.status, { error: error.message, message: error.message })
  throw error instanceof Error ? error : new Error(fallback)
}

export function questionsFor(amountUsd: number) {
  return Math.round(amountUsd * 0.15)
}

export async function recordDepositMongo(baazexIdInput: string, amountUsd: number, referenceInput: string) {
  const baazexId = baazexIdInput.trim()
  const reference = referenceInput.trim()
  const questions = questionsFor(amountUsd)
  if (!baazexId || baazexId.length > 80) throw new HttpError(400, 'Enter the Baazex ID.')
  if (!Number.isFinite(amountUsd) || amountUsd <= 0 || amountUsd > 10_000_000) throw new HttpError(400, 'Enter the deposit amount in dollars.')
  if (!reference || reference.length > 200) throw new HttpError(400, 'Enter a deposit reference so it is only counted once.')
  if (questions < 1) throw new HttpError(400, 'That deposit is too small to add credit.')

  const db = await getDb()
  const users = db.collection<UserDoc>(COLLECTIONS.users)
  const deposits = db.collection<DepositDoc>(COLLECTIONS.deposits)
  const matches = await users.find({ baazexId }, { projection: { _id: 1, email: 1, fullName: 1 } }).limit(2).toArray()
  if (!matches.length) throw new HttpError(400, 'No student has saved that Baazex ID.')
  if (matches.length > 1) throw new HttpError(400, 'More than one student uses that Baazex ID.')
  const profile = matches[0] as UserDoc

  // Deposit and credit are saved together or not at all.
  const session = (await getMongoClient()).startSession()
  let bonusQuestions = 0
  try {
    await session.withTransaction(async () => {
      await deposits.insertOne(
        {
          _id: randomUUID(),
          userId: profile._id,
          baazexId,
          amountUsd: Decimal128.fromString(String(amountUsd)),
          questionsAdded: questions,
          reference,
          createdAt: new Date(),
        },
        { session },
      )
      const updated = await users.findOneAndUpdate(
        { _id: profile._id },
        { $inc: { bonusQuestions: questions } },
        { session, returnDocument: 'after' },
      )
      bonusQuestions = updated?.bonusQuestions ?? 0
    })
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) throw new HttpError(400, 'That deposit reference was already added.')
    throw error
  } finally {
    await session.endSession()
  }
  return { questions, bonusQuestions, email: profile.email ?? '', fullName: profile.fullName ?? '' }
}

export async function handleDepositsMongo(request: Request) {
  try {
    await requireAdmin(request)
    if (request.method === 'GET') {
      const rows = await (await getDb())
        .collection<DepositDoc>(COLLECTIONS.deposits)
        .find({})
        .sort({ createdAt: -1 })
        .limit(20)
        .toArray()
      return json(200, {
        deposits: rows.map((row) => ({
          id: row._id,
          baazexId: row.baazexId,
          amountUsd: Number(row.amountUsd.toString()),
          questionsAdded: row.questionsAdded,
          reference: row.reference,
          createdAt: row.createdAt.toISOString(),
        })),
      })
    }
    if (request.method !== 'POST') return json(405, { error: 'Use GET or POST.' })
    const body = await readJsonBody(request)
    const result = await recordDepositMongo(
      typeof body.baazexId === 'string' ? body.baazexId : '',
      Number(body.amountUsd),
      typeof body.reference === 'string' ? body.reference : '',
    )
    return json(200, { ok: true, ...result })
  } catch (error) {
    return adminError(error, 'Could not record the deposit.')
  }
}

function text(value: unknown, max: number) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

export async function handleCreateStudentMongo(request: Request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 })
  if (request.method !== 'POST') return json(405, { message: 'Method not allowed.' })
  try {
    await requireAdmin(request)
  } catch (error) {
    return adminError(error, 'Only admins can create student accounts.')
  }

  const mongoAuth = isMongoAuth()
  const url = process.env.SUPABASE_URL?.trim() || process.env.VITE_SUPABASE_URL?.trim() || ''
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || ''
  if (!mongoAuth && (!url || !service)) return json(503, { message: 'Supabase admin keys are not configured on the server.' })

  let body: Record<string, unknown>
  try {
    body = await readJsonBody(request)
  } catch (error) {
    return adminError(error, 'Invalid JSON body.')
  }
  const fullName = text(body.fullName, 120)
  const email = text(body.email, 254).toLowerCase()
  const password = typeof body.password === 'string' ? body.password : ''
  const country = text(body.country, 80)
  const countryCode = text(body.countryCode, 8)
  const mobile = text(body.mobile, 40)
  if (!fullName || !email || password.length < 8 || password.length > 128) {
    return json(400, { message: 'Name, email, and a password of at least 8 characters are required.' })
  }

  const metadata = { full_name: fullName, mobile, country, country_code: countryCode }
  let userId: string
  if (mongoAuth) {
    try {
      // The admin typed the password for the student, so the email counts as confirmed (as with Supabase).
      userId = (await createAccount({ email, password: checkNewPassword(password), metadata, confirmed: true }))._id
    } catch (error) {
      if (error instanceof HttpError) return json(error.status === 409 ? 400 : error.status, { message: error.message })
      throw error
    }
  } else {
    const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } })
    const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: metadata })
    if (error || !data.user) return json(400, { message: error?.message ?? 'Could not create the student.' })
    userId = data.user.id
  }

  const doc: UserDoc = {
    _id: userId,
    fullName,
    email,
    mobile,
    country,
    countryCode,
    role: 'student',
    plan: 'free',
    questionsUsed: 0,
    bonusQuestions: 0,
    baazexId: '',
    avatar: null,
    emailPreferences: { productUpdates: true, courseNotifications: true, weeklyDigest: false },
    createdAt: new Date(),
  }
  const users = (await getDb()).collection<UserDoc>(COLLECTIONS.users)
  await users.updateOne({ _id: doc._id }, { $setOnInsert: doc }, { upsert: true })
  const saved = (await users.findOne({ _id: doc._id })) ?? doc
  return json(201, { message: 'Student account created.', user: toSessionUser(saved) })
}
