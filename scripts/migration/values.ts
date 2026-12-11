import { createHash } from 'node:crypto'
import { Decimal128, ObjectId } from 'mongodb'

/** A source record that cannot be converted safely. It is reported, never skipped silently. */
export class RecordError extends Error {}

export interface PrecisionNote {
  field: string
  original: string
  stored: string
}

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:([+-]\d{2})(?::?(\d{2}))?|Z)?$/

/**
 * Postgres timestamps arrive as text (microseconds). MongoDB dates keep milliseconds.
 * Extra non-zero digits are recorded as a precision note so nothing is lost without trace.
 */
export function parseTimestamp(value: string, field: string, notes: PrecisionNote[]) {
  const match = TIMESTAMP.exec(value.trim())
  if (!match) throw new RecordError(`${field}: unsupported timestamp "${value}"`)
  const [, day, time, fraction = '', offsetHours = '+00', offsetMinutes = '00'] = match
  const millis = fraction.slice(0, 3).padEnd(3, '0')
  const iso = `${day}T${time}.${millis}${offsetHours}:${offsetMinutes}`
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) throw new RecordError(`${field}: invalid timestamp "${value}"`)
  if (/[1-9]/.test(fraction.slice(3))) notes.push({ field, original: value, stored: date.toISOString() })
  return date
}

/** "1.50" → "1.5", "-0.0" → "0", "007" → "7". Used to compare decimals exactly. */
export function normalizeDecimal(value: string) {
  let text = value.trim().replace(/^\+/, '')
  const negative = text.startsWith('-')
  if (negative) text = text.slice(1)
  let [whole = '0', fraction = ''] = text.split('.')
  whole = whole.replace(/^0+(?=\d)/, '')
  fraction = fraction.replace(/0+$/, '')
  const result = fraction ? `${whole}.${fraction}` : whole
  return negative && result !== '0' ? `-${result}` : result
}

/** Converts a Postgres numeric to a JS number only if that is exact; otherwise the record is reported. */
export function exactNumber(value: string, field: string) {
  if (!/^[+-]?\d+(\.\d+)?$/.test(value.trim())) throw new RecordError(`${field}: not a plain decimal "${value}"`)
  const number = Number(value)
  const back = String(number)
  if (!Number.isFinite(number) || back.includes('e') || normalizeDecimal(back) !== normalizeDecimal(value)) {
    throw new RecordError(`${field}: ${value} cannot be stored exactly as a number`)
  }
  return number
}

export function exactDecimal(value: string, field: string) {
  if (!/^[+-]?\d+(\.\d+)?$/.test(value.trim())) throw new RecordError(`${field}: not a plain decimal "${value}"`)
  const decimal = Decimal128.fromString(value.trim())
  if (normalizeDecimal(decimal.toString()) !== normalizeDecimal(value)) throw new RecordError(`${field}: ${value} changed when stored`)
  return decimal
}

const INT32_MIN = -2_147_483_648
const INT32_MAX = 2_147_483_647

export function int32(value: unknown, field: string) {
  const number = typeof value === 'string' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isInteger(number) || number < INT32_MIN || number > INT32_MAX) {
    throw new RecordError(`${field}: not a 32-bit whole number (${String(value)})`)
  }
  return number
}

/** Canonical form used for checksums: sorted keys, dates as ISO text, decimals normalized. */
export function canonical(value: unknown): unknown {
  if (value instanceof Date) return { $date: value.toISOString() }
  if (value instanceof Decimal128) return { $decimal: normalizeDecimal(value.toString()) }
  if (value instanceof ObjectId) return { $oid: value.toHexString() }
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    const bsonType = (value as { _bsontype?: string })._bsontype
    if (bsonType === 'Int32' || bsonType === 'Double') return Number((value as { valueOf: () => number }).valueOf())
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

export function checksum(doc: Record<string, unknown>, ignoreId: boolean) {
  const { _id, ...rest } = doc
  const body = ignoreId ? rest : { _id, ...rest }
  return createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex')
}

/** Names of fields whose values differ. Values themselves are not reported (they may be personal data). */
export function differingFields(a: Record<string, unknown>, b: Record<string, unknown>, ignoreId: boolean) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  if (ignoreId) keys.delete('_id')
  return [...keys]
    .filter((key) => JSON.stringify(canonical(a[key])) !== JSON.stringify(canonical(b[key])))
    .sort()
}
