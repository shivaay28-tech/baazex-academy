import type { Decimal128 } from 'mongodb'
import { iso } from './http.js'

/** MongoDB document shapes. Field names follow docs/migration/DATABASE_MAPPING.md. */

export interface EmailPreferences {
  productUpdates: boolean
  courseNotifications: boolean
  weeklyDigest: boolean
}

export interface UserDoc {
  _id: string
  fullName: string
  email: string
  mobile: string
  country: string
  countryCode: string
  role: 'student' | 'admin'
  plan: 'free' | 'basic'
  questionsUsed: number
  bonusQuestions: number
  baazexId: string
  avatar: string | null
  emailPreferences: EmailPreferences
  createdAt: Date
}

export interface CategoryDoc {
  _id: string
  slug: string
  name: string
  description: string
  icon: string
  difficulty: string
  estimatedHours: number
}

export interface LessonData {
  id: string
  title?: string
  [key: string]: unknown
}

export interface ModuleData {
  id?: string
  lessons?: LessonData[]
  [key: string]: unknown
}

export interface CourseDoc {
  _id: string
  slug: string
  title: string
  subtitle: string
  description: string
  categoryId: string
  difficulty: string
  durationHours: number
  objectives: string[]
  instructor: string
  status: 'draft' | 'published'
  popular: boolean
  featured: boolean
  quizId: string
  modules: ModuleData[]
  createdAt: Date
  updatedAt: Date
}

export interface QuizQuestionData {
  id: string
  correctOptionId?: string
  [key: string]: unknown
}

export interface QuizDoc {
  _id: string
  courseId: string
  title: string
  passingScore: number
  questions: QuizQuestionData[]
}

export interface EnrollmentDoc {
  userId: string
  courseId: string
  enrolledAt: Date
  saved: boolean
}

export interface LessonProgressDoc {
  userId: string
  courseId: string
  lessonId: string
  completed: boolean
  completedAt: Date | null
}

export interface LessonNoteDoc {
  userId: string
  lessonId: string
  content: string
  updatedAt: Date
}

export interface QuizAttemptDoc {
  _id: string
  userId: string
  quizId: string
  courseId: string
  answers: Record<string, string>
  score: number
  passed: boolean
  submittedAt: Date
}

export interface CertificateDoc {
  _id: string
  userId: string
  courseId: string
  studentName: string
  courseName: string
  completedAt: Date
}

export type ActivityType = 'lesson' | 'quiz' | 'enroll' | 'certificate' | 'account'

export interface ActivityDoc {
  _id: string
  userId: string
  label: string
  detail: string
  type: string
  at: Date
}

export interface DepositDoc {
  _id: string
  userId: string
  baazexId: string
  amountUsd: Decimal128
  questionsAdded: number
  reference: string
  createdAt: Date
}

export interface EngineUsageDoc {
  _id: string
  used: number
  expiresAt: Date
}

// ---- documents to API objects (same shapes as src/types/index.ts) ----

export function toSessionUser(doc: UserDoc) {
  const prefs = doc.emailPreferences ?? {}
  return {
    id: doc._id,
    fullName: doc.fullName || 'Student',
    email: doc.email,
    mobile: doc.mobile,
    country: doc.country,
    countryCode: doc.countryCode,
    role: doc.role === 'admin' ? ('admin' as const) : ('student' as const),
    avatar: doc.avatar || undefined,
    createdAt: iso(doc.createdAt),
    emailPreferences: {
      productUpdates: prefs.productUpdates !== false,
      courseNotifications: prefs.courseNotifications !== false,
      weeklyDigest: prefs.weeklyDigest === true,
    },
    plan: doc.plan === 'basic' ? ('basic' as const) : ('free' as const),
    questionsUsed: doc.questionsUsed ?? 0,
    baazexId: doc.baazexId ?? '',
    bonusQuestions: doc.bonusQuestions ?? 0,
  }
}

export function toCourse(doc: CourseDoc) {
  return {
    id: doc._id,
    slug: doc.slug,
    title: doc.title,
    subtitle: doc.subtitle,
    description: doc.description,
    categoryId: doc.categoryId,
    difficulty: doc.difficulty,
    durationHours: Number(doc.durationHours ?? 1),
    objectives: Array.isArray(doc.objectives) ? doc.objectives.filter((item) => typeof item === 'string') : [],
    instructor: doc.instructor,
    status: doc.status === 'draft' ? ('draft' as const) : ('published' as const),
    popular: doc.popular === true,
    featured: doc.featured === true,
    quizId: doc.quizId,
    modules: Array.isArray(doc.modules) ? doc.modules : [],
  }
}

export function toQuiz(doc: QuizDoc) {
  return {
    id: doc._id,
    courseId: doc.courseId,
    title: doc.title,
    passingScore: Number(doc.passingScore ?? 70),
    questions: Array.isArray(doc.questions) ? doc.questions : [],
  }
}

/**
 * A quiz as students see it before they answer: no correct answers and no explanations.
 * They are sent back with the result (see handleSubmitQuiz). Admins still receive the full quiz.
 */
export function toPublicQuiz(doc: QuizDoc) {
  const quiz = toQuiz(doc)
  return {
    ...quiz,
    questions: quiz.questions.map((question) => ({ ...question, correctOptionId: '', explanation: '' })),
  }
}

export function quizReview(doc: QuizDoc) {
  return (Array.isArray(doc.questions) ? doc.questions : []).map((question) => {
    const item = question as { id?: unknown; correctOptionId?: unknown; explanation?: unknown }
    return { id: String(item.id ?? ''), correctOptionId: String(item.correctOptionId ?? ''), explanation: String(item.explanation ?? '') }
  })
}

export const toEnrollment = (doc: EnrollmentDoc) => ({
  userId: doc.userId,
  courseId: doc.courseId,
  enrolledAt: iso(doc.enrolledAt),
  saved: doc.saved === true,
})

export const toProgress = (doc: LessonProgressDoc) => ({
  userId: doc.userId,
  courseId: doc.courseId,
  lessonId: doc.lessonId,
  completed: doc.completed !== false,
  completedAt: doc.completedAt ? iso(doc.completedAt) : undefined,
})

export const toNote = (doc: LessonNoteDoc) => ({
  userId: doc.userId,
  lessonId: doc.lessonId,
  content: doc.content,
  updatedAt: iso(doc.updatedAt),
})

export const toAttempt = (doc: QuizAttemptDoc) => ({
  id: doc._id,
  userId: doc.userId,
  quizId: doc.quizId,
  courseId: doc.courseId,
  answers: doc.answers ?? {},
  score: doc.score,
  passed: doc.passed === true,
  submittedAt: iso(doc.submittedAt),
})

export const toCertificate = (doc: CertificateDoc) => ({
  id: doc._id,
  userId: doc.userId,
  courseId: doc.courseId,
  studentName: doc.studentName || 'Student',
  courseName: doc.courseName || 'Course',
  completedAt: iso(doc.completedAt),
})

const ACTIVITY_TYPES = new Set(['lesson', 'quiz', 'enroll', 'certificate', 'account'])

export const toActivity = (doc: ActivityDoc) => ({
  id: doc._id,
  userId: doc.userId,
  label: doc.label,
  detail: doc.detail,
  at: iso(doc.at),
  type: (ACTIVITY_TYPES.has(doc.type) ? doc.type : 'account') as ActivityType,
})
