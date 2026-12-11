import { MongoServerError } from 'mongodb'
import { authenticate, AuthError } from '../auth.js'
import { getDb, getMongoClient } from '../db/mongo.js'
import { COLLECTIONS } from '../db/schema.js'
import { toCourse, toPublicQuiz, toQuiz, type CategoryDoc, type CourseDoc, type EnrollmentDoc, type QuizDoc } from './documents.js'
import { assertPlainJson, HttpError, json, readJsonBody, requireId } from './http.js'
import { ensureProfile, requireAdmin } from './users.js'

const COURSE_BODY_LIMIT = 2 * 1024 * 1024
const SORT_COLLATION = { locale: 'en' }

async function collections() {
  const db = await getDb()
  return {
    db,
    categories: db.collection<CategoryDoc>(COLLECTIONS.categories),
    courses: db.collection<CourseDoc>(COLLECTIONS.courses),
    quizzes: db.collection<QuizDoc>(COLLECTIONS.quizzes),
    enrollments: db.collection<EnrollmentDoc>(COLLECTIONS.enrollments),
  }
}

/** The catalogue is public: an expired login is treated as a signed-out visitor, not an error. */
async function callerIsAdmin(request: Request) {
  try {
    const auth = await authenticate(request)
    if (!auth) return false
    return (await ensureProfile(auth)).role === 'admin'
  } catch (error) {
    if (error instanceof AuthError) return false
    throw error
  }
}

/** Published courses for everyone; drafts as well for admins (same rule as the old RLS policy). */
export async function handleGetCatalog(request: Request) {
  const isAdmin = await callerIsAdmin(request)
  const { courses, quizzes } = await collections()
  const [courseDocs, quizDocs] = await Promise.all([
    courses.find(isAdmin ? {} : { status: 'published' }).collation(SORT_COLLATION).sort({ title: 1 }).toArray(),
    quizzes.find({}).toArray(),
  ])
  // Students get quizzes without the answers (approved security fix); admins need them to edit quizzes.
  return json(200, { courses: courseDocs.map(toCourse), quizzes: quizDocs.map((doc) => (isAdmin ? toQuiz(doc) : toPublicQuiz(doc))) })
}

function text(value: unknown, field: string, max: number, fallback?: string) {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'string' || value.length > max) throw new HttpError(400, `${field} is invalid.`)
  return value
}

function list(value: unknown, field: string): unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new HttpError(400, `${field} must be a list.`)
  assertPlainJson(value, field)
  return value
}

export function courseFromInput(input: Record<string, unknown>) {
  const durationHours = input.durationHours === undefined ? 1 : Number(input.durationHours)
  if (!Number.isFinite(durationHours) || durationHours < 0 || durationHours > 10_000) throw new HttpError(400, 'durationHours is invalid.')
  if (input.status !== undefined && input.status !== 'draft' && input.status !== 'published') throw new HttpError(400, 'status is invalid.')
  const modules = list(input.modules, 'modules')
  for (const module of modules) {
    if (!module || typeof module !== 'object') throw new HttpError(400, 'modules is invalid.')
    const lessons = (module as { lessons?: unknown }).lessons
    if (lessons !== undefined && !Array.isArray(lessons)) throw new HttpError(400, 'lessons must be a list.')
  }
  return {
    _id: requireId(input.id, 'id'),
    slug: requireId(input.slug, 'slug'),
    title: text(input.title, 'title', 300),
    subtitle: text(input.subtitle, 'subtitle', 1_000, ''),
    description: text(input.description, 'description', 20_000, ''),
    categoryId: requireId(input.categoryId, 'categoryId'),
    difficulty: text(input.difficulty, 'difficulty', 40, 'Beginner'),
    durationHours,
    objectives: list(input.objectives, 'objectives').filter((item): item is string => typeof item === 'string'),
    instructor: text(input.instructor, 'instructor', 200, ''),
    status: (input.status ?? 'draft') as CourseDoc['status'],
    popular: input.popular === true,
    featured: input.featured === true,
    quizId: text(input.quizId, 'quizId', 200, ''),
    modules: modules as CourseDoc['modules'],
  }
}

export function quizFromInput(input: Record<string, unknown>): QuizDoc {
  const passingScore = input.passingScore === undefined ? 70 : input.passingScore
  if (typeof passingScore !== 'number' || !Number.isInteger(passingScore) || passingScore < 0 || passingScore > 100) {
    throw new HttpError(400, 'passingScore is invalid.')
  }
  const questions = list(input.questions, 'questions')
  for (const question of questions) {
    if (!question || typeof question !== 'object' || typeof (question as { id?: unknown }).id !== 'string') {
      throw new HttpError(400, 'Each question needs an id.')
    }
  }
  return {
    _id: requireId(input.id, 'id'),
    courseId: requireId(input.courseId, 'courseId'),
    title: text(input.title, 'title', 300),
    passingScore,
    questions: questions as QuizDoc['questions'],
  }
}

function duplicateSlug(error: unknown) {
  return error instanceof MongoServerError && error.code === 11000
}

export async function handleSaveCourse(request: Request) {
  await requireAdmin(request)
  const course = courseFromInput(await readJsonBody(request, COURSE_BODY_LIMIT))
  const { courses } = await collections()
  const now = new Date()
  const { _id, ...fields } = course
  try {
    await courses.updateOne({ _id }, { $set: { ...fields, updatedAt: now }, $setOnInsert: { createdAt: now } }, { upsert: true })
  } catch (error) {
    if (duplicateSlug(error)) throw new HttpError(409, 'Another course already uses this slug.')
    throw error
  }
  const saved = await courses.findOne({ _id })
  return json(200, { course: saved ? toCourse(saved) : null })
}

/** Deletes the course, its quiz and its enrollments together, as the old database cascade did. */
export async function handleDeleteCourse(request: Request) {
  await requireAdmin(request)
  const id = requireId(new URL(request.url).searchParams.get('id') ?? undefined, 'id')
  const { courses, quizzes, enrollments } = await collections()
  const session = (await getMongoClient()).startSession()
  try {
    await session.withTransaction(async () => {
      await quizzes.deleteMany({ courseId: id }, { session })
      await enrollments.deleteMany({ courseId: id }, { session })
      await courses.deleteOne({ _id: id }, { session })
    })
  } finally {
    await session.endSession()
  }
  return json(200, { ok: true })
}

export async function handleSaveQuiz(request: Request) {
  await requireAdmin(request)
  const quiz = quizFromInput(await readJsonBody(request, COURSE_BODY_LIMIT))
  const { quizzes } = await collections()
  const { _id, ...fields } = quiz
  await quizzes.updateOne({ _id }, { $set: fields }, { upsert: true })
  return json(200, { quiz: toQuiz(quiz) })
}

/**
 * Replaces `ensure_catalog_seed`. The old function could be called by anyone; this one is admin-only.
 * It only fills an empty catalogue and never changes existing courses.
 */
export async function handleSeedCatalog(request: Request) {
  await requireAdmin(request)
  const body = await readJsonBody(request, 8 * 1024 * 1024)
  const { categories, courses, quizzes } = await collections()
  if (await courses.estimatedDocumentCount()) return json(200, { seeded: false })

  const now = new Date()
  const categoryDocs: CategoryDoc[] = list(body.categories, 'categories').map((item) => {
    const input = item as Record<string, unknown>
    return {
      _id: requireId(input.id, 'category id'),
      slug: requireId(input.slug, 'category slug'),
      name: text(input.name, 'category name', 200),
      description: text(input.description, 'category description', 5_000, ''),
      icon: text(input.icon, 'category icon', 200, ''),
      difficulty: text(input.difficulty, 'category difficulty', 40),
      estimatedHours: Math.trunc(Number(input.estimatedHours ?? 0)) || 0,
    }
  })
  const courseDocs = list(body.courses, 'courses').map((item) => {
    const input = item as Record<string, unknown>
    return { ...courseFromInput({ status: 'published', ...input }), createdAt: now, updatedAt: now }
  })
  const quizDocs = list(body.quizzes, 'quizzes').map((item) => quizFromInput(item as Record<string, unknown>))

  const insertAll = async <T extends { _id: string }>(target: { insertMany: (docs: T[], options: { ordered: boolean }) => Promise<unknown> }, docs: T[]) => {
    if (!docs.length) return
    try {
      await target.insertMany(docs, { ordered: false })
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === 11000)) throw error
    }
  }
  await insertAll(categories as never, categoryDocs)
  await insertAll(courses as never, courseDocs)
  await insertAll(quizzes as never, quizDocs)
  return json(200, { seeded: true })
}
