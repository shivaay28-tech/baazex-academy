import type { CollectionName } from '../../server/db/schema.js'
import { exactDecimal, exactNumber, int32, parseTimestamp, RecordError, type PrecisionNote } from './values.js'

/**
 * One entry per Supabase table: where it goes, its key, its expected columns and how each row is converted.
 * Field-by-field reasoning: docs/migration/DATABASE_MAPPING.md.
 */

export type Row = Record<string, unknown>

export interface ColumnRule {
  /** Used only when the column does not exist in this academy's database (older schema). */
  defaultIfMissing?: unknown
}

export interface TableSpec {
  table: string
  collection: CollectionName
  keyColumns: string[]
  columns: Record<string, ColumnRule>
  /** True when MongoDB generates `_id` and the record is identified by other fields. */
  generatedId: boolean
  identity: (doc: Record<string, unknown>) => Record<string, string>
  convert: (row: Row) => { doc: Record<string, unknown>; precision: PrecisionNote[] }
}

class Reader {
  readonly precision: PrecisionNote[] = []
  private readonly row: Row
  private readonly columns: Record<string, ColumnRule>
  constructor(row: Row, columns: Record<string, ColumnRule>) {
    this.row = row
    this.columns = columns
  }

  private value(column: string) {
    if (column in this.row) return this.row[column]
    const rule = this.columns[column]
    if (rule && 'defaultIfMissing' in rule) return rule.defaultIfMissing
    throw new RecordError(`${column}: column is missing from the source table`)
  }

  text(column: string): string {
    const value = this.value(column)
    if (typeof value !== 'string') throw new RecordError(`${column}: expected text, found ${value === null ? 'null' : typeof value}`)
    return value
  }

  nullableText(column: string): string | null {
    const value = this.value(column)
    if (value === null || value === undefined) return null
    if (typeof value !== 'string') throw new RecordError(`${column}: expected text or null`)
    return value
  }

  oneOf<T extends string>(column: string, allowed: readonly T[]): T {
    const value = this.text(column)
    if (!allowed.includes(value as T)) throw new RecordError(`${column}: unexpected value "${value}"`)
    return value as T
  }

  int(column: string) {
    return int32(this.value(column), column)
  }

  bool(column: string) {
    const value = this.value(column)
    if (typeof value !== 'boolean') throw new RecordError(`${column}: expected true/false`)
    return value
  }

  json(column: string, shape: 'object' | 'array') {
    const value = this.value(column)
    const ok = shape === 'array' ? Array.isArray(value) : value !== null && typeof value === 'object' && !Array.isArray(value)
    if (!ok) throw new RecordError(`${column}: expected a JSON ${shape}`)
    assertStorableJson(value, column)
    return value
  }

  date(column: string) {
    const value = this.value(column)
    if (typeof value !== 'string') throw new RecordError(`${column}: expected a timestamp`)
    return parseTimestamp(value, column, this.precision)
  }

  nullableDate(column: string) {
    const value = this.value(column)
    if (value === null || value === undefined) return null
    if (typeof value !== 'string') throw new RecordError(`${column}: expected a timestamp or null`)
    return parseTimestamp(value, column, this.precision)
  }

  number(column: string) {
    return exactNumber(String(this.value(column)), column)
  }

  decimal(column: string) {
    return exactDecimal(String(this.value(column)), column)
  }
}

/** MongoDB cannot safely store field names that start with "$" or contain "." or NUL. Report, do not rename. */
function assertStorableJson(value: unknown, column: string, depth = 0): void {
  if (depth > 100) throw new RecordError(`${column}: JSON nested too deeply`)
  if (Array.isArray(value)) {
    value.forEach((item) => assertStorableJson(item, column, depth + 1))
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key.startsWith('$') || key.includes('.') || key.includes('\0')) {
        throw new RecordError(`${column}: JSON key "${key}" cannot be stored in MongoDB unchanged`)
      }
      assertStorableJson(item, column, depth + 1)
    }
  }
}

function spec(definition: Omit<TableSpec, 'convert'> & { build: (read: Reader) => Record<string, unknown> }): TableSpec {
  const { build, ...rest } = definition
  return {
    ...rest,
    convert(row) {
      const read = new Reader(row, definition.columns)
      return { doc: build(read), precision: read.precision }
    },
  }
}

const byId = (doc: Record<string, unknown>) => ({ _id: String(doc._id) })
const cols = (...names: string[]) => Object.fromEntries(names.map((name) => [name, {}])) as Record<string, ColumnRule>

export const TABLES: TableSpec[] = [
  spec({
    table: 'profiles',
    collection: 'users',
    keyColumns: ['id'],
    generatedId: false,
    identity: byId,
    columns: {
      ...cols('id', 'full_name', 'email', 'mobile', 'country', 'country_code', 'role', 'plan', 'questions_used', 'avatar', 'email_preferences', 'created_at'),
      baazex_id: { defaultIfMissing: '' },
      bonus_questions: { defaultIfMissing: 0 },
    },
    build: (r) => ({
      _id: r.text('id'),
      fullName: r.text('full_name'),
      email: r.text('email'),
      mobile: r.text('mobile'),
      country: r.text('country'),
      countryCode: r.text('country_code'),
      role: r.oneOf('role', ['student', 'admin'] as const),
      plan: r.oneOf('plan', ['free', 'basic'] as const),
      questionsUsed: r.int('questions_used'),
      bonusQuestions: r.int('bonus_questions'),
      baazexId: r.text('baazex_id'),
      avatar: r.nullableText('avatar'),
      emailPreferences: r.json('email_preferences', 'object'),
      createdAt: r.date('created_at'),
    }),
  }),
  spec({
    table: 'categories',
    collection: 'categories',
    keyColumns: ['id'],
    generatedId: false,
    identity: byId,
    columns: cols('id', 'slug', 'name', 'description', 'icon', 'difficulty', 'estimated_hours'),
    build: (r) => ({
      _id: r.text('id'),
      slug: r.text('slug'),
      name: r.text('name'),
      description: r.text('description'),
      icon: r.text('icon'),
      difficulty: r.text('difficulty'),
      estimatedHours: r.int('estimated_hours'),
    }),
  }),
  spec({
    table: 'courses',
    collection: 'courses',
    keyColumns: ['id'],
    generatedId: false,
    identity: byId,
    columns: cols('id', 'slug', 'title', 'subtitle', 'description', 'category_id', 'difficulty', 'duration_hours', 'objectives', 'instructor', 'status', 'popular', 'featured', 'quiz_id', 'modules', 'created_at', 'updated_at'),
    build: (r) => ({
      _id: r.text('id'),
      slug: r.text('slug'),
      title: r.text('title'),
      subtitle: r.text('subtitle'),
      description: r.text('description'),
      categoryId: r.text('category_id'),
      difficulty: r.text('difficulty'),
      durationHours: r.number('duration_hours'),
      objectives: r.json('objectives', 'array'),
      instructor: r.text('instructor'),
      status: r.oneOf('status', ['draft', 'published'] as const),
      popular: r.bool('popular'),
      featured: r.bool('featured'),
      quizId: r.text('quiz_id'),
      modules: r.json('modules', 'array'),
      createdAt: r.date('created_at'),
      updatedAt: r.date('updated_at'),
    }),
  }),
  spec({
    table: 'quizzes',
    collection: 'quizzes',
    keyColumns: ['id'],
    generatedId: false,
    identity: byId,
    columns: cols('id', 'course_id', 'title', 'passing_score', 'questions'),
    build: (r) => ({
      _id: r.text('id'),
      courseId: r.text('course_id'),
      title: r.text('title'),
      passingScore: r.int('passing_score'),
      questions: r.json('questions', 'array'),
    }),
  }),
  spec({
    table: 'enrollments',
    collection: 'enrollments',
    keyColumns: ['user_id', 'course_id'],
    generatedId: true,
    identity: (doc) => ({ userId: String(doc.userId), courseId: String(doc.courseId) }),
    columns: cols('user_id', 'course_id', 'enrolled_at', 'saved'),
    build: (r) => ({
      userId: r.text('user_id'),
      courseId: r.text('course_id'),
      enrolledAt: r.date('enrolled_at'),
      saved: r.bool('saved'),
    }),
  }),
  spec({
    table: 'lesson_progress',
    collection: 'lessonProgress',
    keyColumns: ['user_id', 'course_id', 'lesson_id'],
    generatedId: true,
    identity: (doc) => ({ userId: String(doc.userId), courseId: String(doc.courseId), lessonId: String(doc.lessonId) }),
    columns: cols('user_id', 'course_id', 'lesson_id', 'completed', 'completed_at'),
    build: (r) => ({
      userId: r.text('user_id'),
      courseId: r.text('course_id'),
      lessonId: r.text('lesson_id'),
      completed: r.bool('completed'),
      completedAt: r.nullableDate('completed_at'),
    }),
  }),
  spec({
    table: 'lesson_notes',
    collection: 'lessonNotes',
    keyColumns: ['user_id', 'lesson_id'],
    generatedId: true,
    identity: (doc) => ({ userId: String(doc.userId), lessonId: String(doc.lessonId) }),
    columns: cols('user_id', 'lesson_id', 'content', 'updated_at'),
    build: (r) => ({
      userId: r.text('user_id'),
      lessonId: r.text('lesson_id'),
      content: r.text('content'),
      updatedAt: r.date('updated_at'),
    }),
  }),
  spec({
    table: 'quiz_attempts',
    collection: 'quizAttempts',
    keyColumns: ['id'],
    generatedId: false,
    identity: byId,
    columns: cols('id', 'user_id', 'quiz_id', 'course_id', 'answers', 'score', 'passed', 'submitted_at'),
    build: (r) => ({
      _id: r.text('id'),
      userId: r.text('user_id'),
      quizId: r.text('quiz_id'),
      courseId: r.text('course_id'),
      answers: r.json('answers', 'object'),
      score: r.int('score'),
      passed: r.bool('passed'),
      submittedAt: r.date('submitted_at'),
    }),
  }),
  spec({
    table: 'certificates',
    collection: 'certificates',
    keyColumns: ['id'],
    generatedId: false,
    identity: byId,
    columns: cols('id', 'user_id', 'course_id', 'student_name', 'course_name', 'completed_at'),
    build: (r) => ({
      _id: r.text('id'),
      userId: r.text('user_id'),
      courseId: r.text('course_id'),
      studentName: r.text('student_name'),
      courseName: r.text('course_name'),
      completedAt: r.date('completed_at'),
    }),
  }),
  spec({
    table: 'activity',
    collection: 'activity',
    keyColumns: ['id'],
    generatedId: false,
    identity: byId,
    columns: cols('id', 'user_id', 'label', 'detail', 'type', 'at'),
    build: (r) => ({
      _id: r.text('id'),
      userId: r.text('user_id'),
      label: r.text('label'),
      detail: r.text('detail'),
      type: r.text('type'),
      at: r.date('at'),
    }),
  }),
  spec({
    table: 'deposits',
    collection: 'deposits',
    keyColumns: ['id'],
    generatedId: false,
    identity: byId,
    columns: cols('id', 'user_id', 'baazex_id', 'amount_usd', 'questions_added', 'reference', 'created_at'),
    build: (r) => ({
      _id: r.text('id'),
      userId: r.text('user_id'),
      baazexId: r.text('baazex_id'),
      amountUsd: r.decimal('amount_usd'),
      questionsAdded: r.int('questions_added'),
      reference: r.text('reference'),
      createdAt: r.date('created_at'),
    }),
  }),
]

export const KNOWN_TABLES = new Set(TABLES.map((table) => table.table))
