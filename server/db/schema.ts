import type { CreateIndexesOptions, Db, Document, IndexSpecification } from 'mongodb'

/**
 * Collection names, database-side validation and indexes.
 * See docs/migration/DATABASE_MAPPING.md for the reasoning behind each choice.
 */

export const COLLECTIONS = {
  users: 'users',
  categories: 'categories',
  courses: 'courses',
  quizzes: 'quizzes',
  enrollments: 'enrollments',
  lessonProgress: 'lessonProgress',
  lessonNotes: 'lessonNotes',
  quizAttempts: 'quizAttempts',
  certificates: 'certificates',
  activity: 'activity',
  deposits: 'deposits',
  engineUsage: 'engineUsage',
  authUsers: 'authUsers',
  authSessions: 'authSessions',
  authTokens: 'authTokens',
  authThrottle: 'authThrottle',
  migrationRuns: '_migrationRuns',
} as const

export type CollectionName = (typeof COLLECTIONS)[keyof typeof COLLECTIONS]

const str = { bsonType: 'string' }
const nonEmpty = { bsonType: 'string', minLength: 1 }
const date = { bsonType: 'date' }
const bool = { bsonType: 'bool' }
const int = { bsonType: 'int' }
const nonNegativeInt = { bsonType: 'int', minimum: 0 }
const number = { bsonType: ['double', 'int', 'long', 'decimal'] }

function schema(required: string[], properties: Record<string, Document>): Document {
  return { $jsonSchema: { bsonType: 'object', required, properties } }
}

export const VALIDATORS: Partial<Record<CollectionName, Document>> = {
  /** Sign-in accounts (replaces Supabase auth.users). The password is stored only as a bcrypt hash. */
  authUsers: schema(['_id', 'email', 'passwordHash', 'emailConfirmedAt', 'metadata', 'createdAt', 'updatedAt', 'lastSignInAt'], {
    _id: nonEmpty,
    email: nonEmpty,
    passwordHash: str,
    emailConfirmedAt: { bsonType: ['date', 'null'] },
    metadata: { bsonType: 'object' },
    createdAt: date,
    updatedAt: date,
    lastSignInAt: { bsonType: ['date', 'null'] },
  }),
  authSessions: schema(['_id', 'userId', 'refreshHash', 'createdAt', 'lastUsedAt', 'expiresAt'], {
    _id: nonEmpty,
    userId: nonEmpty,
    refreshHash: nonEmpty,
    createdAt: date,
    lastUsedAt: date,
    expiresAt: date,
  }),
  authTokens: schema(['_id', 'userId', 'purpose', 'createdAt', 'expiresAt'], {
    _id: nonEmpty,
    userId: nonEmpty,
    purpose: { enum: ['confirm', 'reset'] },
    createdAt: date,
    expiresAt: date,
  }),
  users: schema(
    ['_id', 'fullName', 'email', 'mobile', 'country', 'countryCode', 'role', 'plan', 'questionsUsed', 'bonusQuestions', 'baazexId', 'emailPreferences', 'createdAt'],
    {
      _id: nonEmpty,
      fullName: str,
      email: str,
      mobile: str,
      country: str,
      countryCode: str,
      role: { enum: ['student', 'admin'] },
      plan: { enum: ['free', 'basic'] },
      questionsUsed: nonNegativeInt,
      bonusQuestions: nonNegativeInt,
      baazexId: str,
      avatar: { bsonType: ['string', 'null'] },
      emailPreferences: { bsonType: 'object' },
      createdAt: date,
    },
  ),
  categories: schema(['_id', 'slug', 'name', 'description', 'icon', 'difficulty', 'estimatedHours'], {
    _id: nonEmpty,
    slug: nonEmpty,
    name: str,
    description: str,
    icon: str,
    difficulty: str,
    estimatedHours: int,
  }),
  courses: schema(
    ['_id', 'slug', 'title', 'subtitle', 'description', 'categoryId', 'difficulty', 'durationHours', 'objectives', 'instructor', 'status', 'popular', 'featured', 'quizId', 'modules', 'createdAt', 'updatedAt'],
    {
      _id: nonEmpty,
      slug: nonEmpty,
      title: str,
      subtitle: str,
      description: str,
      categoryId: str,
      difficulty: str,
      durationHours: number,
      objectives: { bsonType: 'array' },
      instructor: str,
      status: { enum: ['draft', 'published'] },
      popular: bool,
      featured: bool,
      quizId: str,
      modules: { bsonType: 'array' },
      createdAt: date,
      updatedAt: date,
    },
  ),
  quizzes: schema(['_id', 'courseId', 'title', 'passingScore', 'questions'], {
    _id: nonEmpty,
    courseId: str,
    title: str,
    passingScore: int,
    questions: { bsonType: 'array' },
  }),
  enrollments: schema(['userId', 'courseId', 'enrolledAt', 'saved'], {
    userId: nonEmpty,
    courseId: nonEmpty,
    enrolledAt: date,
    saved: bool,
  }),
  lessonProgress: schema(['userId', 'courseId', 'lessonId', 'completed'], {
    userId: nonEmpty,
    courseId: nonEmpty,
    lessonId: nonEmpty,
    completed: bool,
    completedAt: { bsonType: ['date', 'null'] },
  }),
  lessonNotes: schema(['userId', 'lessonId', 'content', 'updatedAt'], {
    userId: nonEmpty,
    lessonId: nonEmpty,
    content: str,
    updatedAt: date,
  }),
  quizAttempts: schema(['_id', 'userId', 'quizId', 'courseId', 'answers', 'score', 'passed', 'submittedAt'], {
    _id: nonEmpty,
    userId: nonEmpty,
    quizId: str,
    courseId: str,
    answers: { bsonType: 'object' },
    score: int,
    passed: bool,
    submittedAt: date,
  }),
  certificates: schema(['_id', 'userId', 'courseId', 'studentName', 'courseName', 'completedAt'], {
    _id: nonEmpty,
    userId: nonEmpty,
    courseId: str,
    studentName: str,
    courseName: str,
    completedAt: date,
  }),
  activity: schema(['_id', 'userId', 'label', 'detail', 'type', 'at'], {
    _id: nonEmpty,
    userId: nonEmpty,
    label: str,
    detail: str,
    type: str,
    at: date,
  }),
  deposits: schema(['_id', 'userId', 'baazexId', 'amountUsd', 'questionsAdded', 'reference', 'createdAt'], {
    _id: nonEmpty,
    userId: nonEmpty,
    baazexId: str,
    amountUsd: { bsonType: 'decimal' },
    questionsAdded: { bsonType: 'int', minimum: 1 },
    reference: nonEmpty,
    createdAt: date,
  }),
  engineUsage: schema(['_id', 'used', 'expiresAt'], {
    _id: nonEmpty,
    used: nonNegativeInt,
    expiresAt: date,
  }),
}

interface IndexDefinition {
  key: IndexSpecification
  options: CreateIndexesOptions & { name: string }
}

const index = (name: string, key: IndexSpecification, extra: CreateIndexesOptions = {}): IndexDefinition => ({
  key,
  options: { name, ...extra },
})

export const INDEXES: Partial<Record<CollectionName, IndexDefinition[]>> = {
  users: [index('email', { email: 1 }), index('baazexId', { baazexId: 1 }), index('createdAt', { createdAt: -1 })],
  categories: [index('slug_unique', { slug: 1 }, { unique: true })],
  courses: [index('slug_unique', { slug: 1 }, { unique: true }), index('status_title', { status: 1, title: 1 })],
  quizzes: [index('courseId', { courseId: 1 })],
  enrollments: [
    index('user_course_unique', { userId: 1, courseId: 1 }, { unique: true }),
    index('courseId', { courseId: 1 }),
  ],
  lessonProgress: [index('user_course_lesson_unique', { userId: 1, courseId: 1, lessonId: 1 }, { unique: true })],
  lessonNotes: [index('user_lesson_unique', { userId: 1, lessonId: 1 }, { unique: true })],
  quizAttempts: [index('user_submittedAt', { userId: 1, submittedAt: -1 }), index('submittedAt', { submittedAt: -1 })],
  certificates: [
    index('user_course_unique', { userId: 1, courseId: 1 }, { unique: true }),
    index('completedAt', { completedAt: -1 }),
  ],
  activity: [index('user_at', { userId: 1, at: -1 }), index('at', { at: -1 })],
  deposits: [index('reference_unique', { reference: 1 }, { unique: true }), index('createdAt', { createdAt: -1 })],
  engineUsage: [index('expiresAt_ttl', { expiresAt: 1 }, { expireAfterSeconds: 0 })],
  authUsers: [index('email_unique', { email: 1 }, { unique: true })],
  authSessions: [index('userId', { userId: 1 }), index('expiresAt_ttl', { expiresAt: 1 }, { expireAfterSeconds: 0 })],
  authTokens: [index('userId_purpose', { userId: 1, purpose: 1 }), index('expiresAt_ttl', { expiresAt: 1 }, { expireAfterSeconds: 0 })],
  authThrottle: [index('expiresAt_ttl', { expiresAt: 1 }, { expireAfterSeconds: 0 })],
}

export interface SchemaReport {
  created: string[]
  updated: string[]
  indexes: string[]
  problems: string[]
}

/**
 * Creates collections, validators and indexes. Safe to run again: it never drops data.
 * A failed index (for example a unique index over existing duplicates) is reported, not forced.
 */
export async function ensureSchema(db: Db): Promise<SchemaReport> {
  const report: SchemaReport = { created: [], updated: [], indexes: [], problems: [] }
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name))

  for (const name of Object.values(COLLECTIONS)) {
    const validator = VALIDATORS[name]
    if (!existing.has(name)) {
      await db.createCollection(name, validator ? { validator, validationLevel: 'strict', validationAction: 'error' } : {})
      report.created.push(name)
    } else if (validator) {
      await db.command({ collMod: name, validator, validationLevel: 'strict', validationAction: 'error' })
      report.updated.push(name)
    }

    for (const definition of INDEXES[name] ?? []) {
      try {
        await db.collection(name).createIndex(definition.key, definition.options)
        report.indexes.push(`${name}.${definition.options.name}`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        report.problems.push(`${name}.${definition.options.name}: ${message}`)
      }
    }
  }
  return report
}
