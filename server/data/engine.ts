import { createHmac } from 'node:crypto'
import { MongoServerError } from 'mongodb'
import { authenticate } from '../auth.js'
import { getDb } from '../db/mongo.js'
import { COLLECTIONS } from '../db/schema.js'
import type { EngineUsageDoc, UserDoc } from './documents.js'
import { HttpError, json } from './http.js'
import { ensureProfile, requireCaller } from './users.js'

/** Free AI questions per account or guest. Must match FREE_QUESTIONS in src/utils/constants.ts (checked by a test). */
export const FREE_QUESTIONS = 5
const GUEST_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

export const NO_CREDIT_MESSAGE = 'No questions left. Add credit to keep asking.'
export const NO_GUEST_CREDIT_MESSAGE = 'Your free questions are used up. Create an account or sign in to keep asking.'

export interface Reservation {
  refund: () => Promise<void>
}

/** Guests are identified by a keyed one-way hash of their network address. The address itself is never stored. */
export function guestKey(request: Request) {
  const forwarded = request.headers.get('x-forwarded-for') ?? ''
  const ip = forwarded.split(',')[0]?.trim() || request.headers.get('x-real-ip') || 'unknown'
  const salt = process.env.ENGINE_USAGE_SALT?.trim() || `academy:${process.env.MONGODB_DB_NAME ?? ''}`
  return `guest:${createHmac('sha256', salt).update(ip).digest('base64url')}`
}

/**
 * Counts one question before the AI is called, and only if credit remains.
 * The check and the count happen in one database step, so parallel requests cannot overspend.
 */
export async function reserveQuestion(request: Request): Promise<Reservation> {
  const db = await getDb()
  const auth = await authenticate(request)
  if (auth) {
    await ensureProfile(auth)
    const users = db.collection<UserDoc>(COLLECTIONS.users)
    const updated = await users.findOneAndUpdate(
      { _id: auth.id, $expr: { $lt: ['$questionsUsed', { $add: [FREE_QUESTIONS, { $max: [0, '$bonusQuestions'] }] }] } },
      { $inc: { questionsUsed: 1 } },
      { returnDocument: 'after' },
    )
    if (!updated) throw new HttpError(402, NO_CREDIT_MESSAGE)
    return {
      refund: async () => {
        await users.updateOne({ _id: auth.id, questionsUsed: { $gt: 0 } }, { $inc: { questionsUsed: -1 } })
      },
    }
  }

  const usage = db.collection<EngineUsageDoc>(COLLECTIONS.engineUsage)
  const key = guestKey(request)
  try {
    await usage.updateOne(
      { _id: key, used: { $lt: FREE_QUESTIONS } },
      { $inc: { used: 1 }, $setOnInsert: { expiresAt: new Date(Date.now() + GUEST_WINDOW_MS) } },
      { upsert: true },
    )
  } catch (error) {
    // The filter did not match an existing record (limit reached), so the upsert tried to insert a duplicate.
    if (error instanceof MongoServerError && error.code === 11000) throw new HttpError(402, NO_GUEST_CREDIT_MESSAGE)
    throw error
  }
  return {
    refund: async () => {
      await usage.updateOne({ _id: key, used: { $gt: 0 } }, { $inc: { used: -1 } })
    },
  }
}

/** Replaces `consume_question()`: counts a question answered without the AI (chart readings). */
export async function handleConsume(request: Request) {
  const caller = await requireCaller(request)
  const updated = await (await getDb())
    .collection<UserDoc>(COLLECTIONS.users)
    .findOneAndUpdate({ _id: caller.profile._id }, { $inc: { questionsUsed: 1 } }, { returnDocument: 'after' })
  return json(200, { questionsUsed: updated?.questionsUsed ?? caller.profile.questionsUsed + 1 })
}
