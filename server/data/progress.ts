import { randomBytes } from 'node:crypto'
import { MongoServerError, type Db } from 'mongodb'
import { getDb } from '../db/mongo.js'
import { COLLECTIONS } from '../db/schema.js'
import { quizReview,
  toActivity,
  toAttempt,
  toCertificate,
  toEnrollment,
  toNote,
  toProgress,
  type ActivityDoc,
  type ActivityType,
  type CertificateDoc,
  type CourseDoc,
  type EnrollmentDoc,
  type LessonNoteDoc,
  type LessonProgressDoc,
  type QuizAttemptDoc,
  type QuizDoc,
  type UserDoc,
} from './documents.js'
import { HttpError, json, readJsonBody, requireId } from './http.js'
import { requireCaller } from './users.js'

/** Same pass mark the quiz page shows (src/utils/constants.ts PASSING_SCORE). */
export const PASSING_SCORE = 70
const NOTE_MAX = 50_000
const ADMIN_LIST_MAX = 50_000

function cols(db: Db) {
  return {
    users: db.collection<UserDoc>(COLLECTIONS.users),
    courses: db.collection<CourseDoc>(COLLECTIONS.courses),
    quizzes: db.collection<QuizDoc>(COLLECTIONS.quizzes),
    enrollments: db.collection<EnrollmentDoc>(COLLECTIONS.enrollments),
    progress: db.collection<LessonProgressDoc>(COLLECTIONS.lessonProgress),
    notes: db.collection<LessonNoteDoc>(COLLECTIONS.lessonNotes),
    attempts: db.collection<QuizAttemptDoc>(COLLECTIONS.quizAttempts),
    certificates: db.collection<CertificateDoc>(COLLECTIONS.certificates),
    activity: db.collection<ActivityDoc>(COLLECTIONS.activity),
  }
}

/** Same id style as the browser's uid() helper: prefix_ + random + time. */
export function newId(prefix: string) {
  const random = BigInt(`0x${randomBytes(8).toString('hex')}`).toString(36).slice(0, 8).padStart(8, '0')
  return `${prefix}_${random}${Date.now().toString(36).slice(-4)}`
}

export function courseLessons(course: CourseDoc) {
  return (course.modules ?? []).flatMap((module) => (Array.isArray(module.lessons) ? module.lessons : []))
}

async function addActivity(db: Db, userId: string, type: ActivityType, label: string, detail: string, at: Date) {
  const doc: ActivityDoc = { _id: newId('act'), userId, type, label, detail, at }
  await cols(db).activity.insertOne(doc)
  return toActivity(doc)
}

export function gradeQuiz(quiz: QuizDoc, answers: Record<string, string>) {
  const questions = quiz.questions ?? []
  if (!questions.length) throw new HttpError(400, 'This quiz has no questions.')
  const correct = questions.filter((question) => answers[question.id] === question.correctOptionId).length
  const score = Math.round((correct / questions.length) * 100)
  return { score, passed: score >= PASSING_SCORE }
}

/**
 * Issues a certificate only when every lesson is complete and a passing attempt is on record.
 * Students can no longer create certificates themselves.
 */
export async function maybeIssueCertificate(db: Db, userId: string, courseId: string) {
  const c = cols(db)
  const existing = await c.certificates.findOne({ userId, courseId })
  if (existing) return { certificate: toCertificate(existing), created: false }

  const course = await c.courses.findOne({ _id: courseId })
  if (!course) return null
  const lessonIds = courseLessons(course).map((lesson) => lesson.id)
  const done = new Set(
    (await c.progress.find({ userId, courseId, completed: true }, { projection: { lessonId: 1 } }).toArray()).map((item) => item.lessonId),
  )
  if (!lessonIds.every((id) => done.has(id))) return null
  const quiz = await c.quizzes.findOne({ courseId })
  if (!quiz) return null
  if (!(await c.attempts.findOne({ userId, quizId: quiz._id, passed: true }))) return null

  const user = await c.users.findOne({ _id: userId })
  const now = new Date()
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const doc: CertificateDoc = {
      _id: `BAZ-ACAD-${now.getFullYear()}-${randomBytes(4).readUInt32BE(0).toString(36).slice(-5).toUpperCase().padStart(5, '0')}`,
      userId,
      courseId,
      studentName: user?.fullName || 'Student',
      courseName: course.title,
      completedAt: now,
    }
    try {
      await c.certificates.insertOne(doc)
      return { certificate: toCertificate(doc), created: true }
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === 11000)) throw error
      const raced = await c.certificates.findOne({ userId, courseId })
      if (raced) return { certificate: toCertificate(raced), created: false }
    }
  }
  throw new HttpError(500, 'Could not issue the certificate. Please try again.')
}

async function certificateWithActivity(db: Db, userId: string, courseId: string) {
  const result = await maybeIssueCertificate(db, userId, courseId)
  if (!result?.created) return { certificate: result?.certificate ?? null, activity: [] }
  const activity = await addActivity(db, userId, 'certificate', 'Certificate issued', result.certificate.courseName, new Date(result.certificate.completedAt))
  return { certificate: result.certificate, activity: [activity] }
}

/** Students get their own records; admins can ask for everyone's (scope=all), as before. */
export async function handleGetProgress(request: Request) {
  const caller = await requireCaller(request)
  const all = caller.isAdmin && new URL(request.url).searchParams.get('scope') === 'all'
  const filter = all ? {} : { userId: caller.profile._id }
  const c = cols(await getDb())
  const [enrollments, progress, notes, attempts, certificates, activity] = await Promise.all([
    c.enrollments.find(filter).limit(ADMIN_LIST_MAX).toArray(),
    c.progress.find(filter).limit(ADMIN_LIST_MAX).toArray(),
    c.notes.find(filter).limit(ADMIN_LIST_MAX).toArray(),
    c.attempts.find(filter).sort({ submittedAt: -1 }).limit(ADMIN_LIST_MAX).toArray(),
    c.certificates.find(filter).sort({ completedAt: -1 }).limit(ADMIN_LIST_MAX).toArray(),
    c.activity.find(filter).sort({ at: -1 }).limit(40).toArray(),
  ])
  return json(200, {
    enrollments: enrollments.map(toEnrollment),
    progress: progress.map(toProgress),
    notes: notes.map(toNote),
    attempts: attempts.map(toAttempt),
    certificates: certificates.map(toCertificate),
    activity: activity.map(toActivity),
  })
}

export async function handleEnroll(request: Request) {
  const caller = await requireCaller(request)
  const courseId = requireId((await readJsonBody(request)).courseId, 'courseId')
  const db = await getDb()
  const c = cols(db)
  const userId = caller.profile._id
  const course = await c.courses.findOne({ _id: courseId }, { projection: { title: 1 } })
  if (!course) throw new HttpError(404, 'Course not found.')

  const existing = await c.enrollments.findOne({ userId, courseId })
  if (existing) return json(200, { enrollment: toEnrollment(existing), activity: [] })
  const doc: EnrollmentDoc = { userId, courseId, enrolledAt: new Date(), saved: false }
  try {
    await c.enrollments.insertOne({ ...doc })
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) {
      const raced = await c.enrollments.findOne({ userId, courseId })
      return json(200, { enrollment: toEnrollment(raced ?? doc), activity: [] })
    }
    throw error
  }
  const activity = await addActivity(db, userId, 'enroll', 'Enrolled in a course', course.title || 'Course', doc.enrolledAt)
  return json(200, { enrollment: toEnrollment(doc), activity: [activity] })
}

export async function handleToggleSaved(request: Request) {
  const caller = await requireCaller(request)
  const courseId = requireId((await readJsonBody(request)).courseId, 'courseId')
  const c = cols(await getDb())
  const userId = caller.profile._id
  if (!(await c.courses.findOne({ _id: courseId }, { projection: { _id: 1 } }))) throw new HttpError(404, 'Course not found.')
  const existing = await c.enrollments.findOne({ userId, courseId })
  const saved = existing ? !existing.saved : true
  const enrollment = await c.enrollments.findOneAndUpdate(
    { userId, courseId },
    { $set: { saved }, $setOnInsert: { userId, courseId, enrolledAt: new Date() } },
    { upsert: true, returnDocument: 'after' },
  )
  return json(200, { enrollment: enrollment ? toEnrollment(enrollment) : null, saved })
}

export async function handleCompleteLesson(request: Request) {
  const caller = await requireCaller(request)
  const body = await readJsonBody(request)
  const courseId = requireId(body.courseId, 'courseId')
  const lessonId = requireId(body.lessonId, 'lessonId')
  const db = await getDb()
  const c = cols(db)
  const userId = caller.profile._id
  const course = await c.courses.findOne({ _id: courseId })
  if (!course) throw new HttpError(404, 'Course not found.')
  const lesson = courseLessons(course).find((item) => item.id === lessonId)
  if (!lesson) throw new HttpError(404, 'Lesson not found in this course.')

  const completedAt = new Date()
  await c.progress.updateOne(
    { userId, courseId, lessonId },
    { $set: { completed: true, completedAt }, $setOnInsert: { userId, courseId, lessonId } },
    { upsert: true },
  )
  const activity = [await addActivity(db, userId, 'lesson', 'Lesson completed', String(lesson.title ?? ''), completedAt)]
  const issued = await certificateWithActivity(db, userId, courseId)
  return json(200, {
    progress: toProgress({ userId, courseId, lessonId, completed: true, completedAt }),
    certificate: issued.certificate,
    activity: [...issued.activity, ...activity],
  })
}

export async function handleSaveNote(request: Request) {
  const caller = await requireCaller(request)
  const body = await readJsonBody(request)
  const lessonId = requireId(body.lessonId, 'lessonId')
  if (typeof body.content !== 'string' || body.content.length > NOTE_MAX) throw new HttpError(400, 'Note is too long.')
  const userId = caller.profile._id
  const updatedAt = new Date()
  await cols(await getDb()).notes.updateOne(
    { userId, lessonId },
    { $set: { content: body.content, updatedAt }, $setOnInsert: { userId, lessonId } },
    { upsert: true },
  )
  return json(200, { note: toNote({ userId, lessonId, content: body.content, updatedAt }) })
}

function readAnswers(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'answers is invalid.')
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > 500) throw new HttpError(400, 'answers is invalid.')
  const answers: Record<string, string> = {}
  for (const [key, answer] of entries) {
    if (typeof answer !== 'string' || key.length > 200 || answer.length > 200 || key.startsWith('$') || key.includes('.')) {
      throw new HttpError(400, 'answers is invalid.')
    }
    answers[key] = answer
  }
  return answers
}

/** The server marks the quiz. Any score sent by the browser is ignored. */
export async function handleSubmitQuiz(request: Request) {
  const caller = await requireCaller(request)
  const body = await readJsonBody(request)
  const quizId = requireId(body.quizId, 'quizId')
  const courseId = requireId(body.courseId, 'courseId')
  const answers = readAnswers(body.answers)
  const db = await getDb()
  const c = cols(db)
  const userId = caller.profile._id
  const [quiz, course] = await Promise.all([c.quizzes.findOne({ _id: quizId }), c.courses.findOne({ _id: courseId })])
  if (!quiz || !course) throw new HttpError(404, 'Quiz not found.')
  if (quiz.courseId !== courseId && course.quizId !== quizId) throw new HttpError(400, 'This quiz does not belong to that course.')

  const { score, passed } = gradeQuiz(quiz, answers)
  const attempt: QuizAttemptDoc = { _id: newId('attempt'), userId, quizId, courseId, answers, score, passed, submittedAt: new Date() }
  await c.attempts.insertOne(attempt)
  const activity = [
    await addActivity(db, userId, 'quiz', passed ? 'Quiz passed' : 'Quiz submitted', `${course.title} · ${score}%`, attempt.submittedAt),
  ]
  const issued = passed ? await certificateWithActivity(db, userId, courseId) : { certificate: null, activity: [] }
  // The answers and explanations are revealed only now, after the attempt is saved.
  return json(200, { attempt: toAttempt(attempt), certificate: issued.certificate, activity: [...issued.activity, ...activity], review: quizReview(quiz) })
}
