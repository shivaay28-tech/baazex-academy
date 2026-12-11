# Database Mapping: Supabase tables to MongoDB collections

Status: **Phase 5: design complete.** It will be checked against the live database during the Phase 4 inventory, because the live tables may differ from `supabase/schema.sql`.

## General rules

| Rule | What it means |
| --- | --- |
| **IDs never change** | The Supabase `id` becomes MongoDB `_id`, as the same string. User IDs stay the same as the Supabase login IDs, so login keeps working and every link between records still points at the right record |
| **Field names** | `snake_case` becomes `camelCase`, the same names the app already uses in `src/types/index.ts`. That lets the API return documents in exactly the shape the frontend expects today |
| **Timestamps** | Stored as MongoDB dates (millisecond precision). The migration script reports any source value that had sub-millisecond digits, and the backup keeps the exact original. *Pending decision 6 in `MIGRATION_PLAN.md`* |
| **Money** | `Decimal128`: exact, never rounded |
| **Other decimal numbers** (`durationHours`) | Stored as normal numbers. The script checks that each value converts back to exactly the same text and **reports any that do not**, so none can change silently |
| **Whole numbers** | 32-bit integers |
| **JSON columns** | Copied as-is (embedded objects and arrays) |
| **Nulls vs empty text** | Kept distinct: `null` stays `null`, `''` stays `''` |
| **No migration-only fields in documents** | Run history, checkpoints and checksums live in a separate `_migrationRuns` collection |
| **Validation** | Each collection gets a MongoDB `$jsonSchema` validator, so the database itself rejects malformed documents |

## 1. `profiles` → `users`

| Supabase column | Type | MongoDB field | Type | Required | Default | Rules |
| --- | --- | --- | --- | --- | --- | --- |
| `id` | uuid | `_id` | string (UUID) | yes | from Supabase Auth | unique |
| `full_name` | text | `fullName` | string | yes | `'Student'` | |
| `email` | text | `email` | string | yes | | indexed (not unique; Supabase Auth already enforces uniqueness) |
| `mobile` | text | `mobile` | string | yes | `''` | |
| `country` | text | `country` | string | yes | `''` | |
| `country_code` | text | `countryCode` | string | yes | `''` | |
| `role` | text | `role` | string | yes | `'student'` | `student` or `admin`; only admins can change it |
| `plan` | text | `plan` | string | yes | `'free'` | `free` or `basic`; only admins can change it |
| `questions_used` | int | `questionsUsed` | int | yes | 0 | ≥ 0; changed only by the server, never lowered by a student |
| `bonus_questions` | int | `bonusQuestions` | int | yes | 0 | ≥ 0; changed only by admins or deposits |
| `baazex_id` | text | `baazexId` | string | yes | `''` | indexed; duplicates are **reported** during inventory (the deposit tool refuses ambiguous IDs) |
| `avatar` | text, nullable | `avatar` | string or null | no | null | |
| `email_preferences` | jsonb | `emailPreferences` | object | yes | `{productUpdates:true, courseNotifications:true, weeklyDigest:false}` | |
| `created_at` | timestamptz | `createdAt` | date | yes | now | indexed (admin list sorts by it) |

Fields students may change about themselves: `fullName`, `mobile`, `country`, `countryCode`, `emailPreferences`, `avatar`, `baazexId`. Everything else is server- or admin-controlled. This replaces the `protect_profile_role` trigger.

## 2. `categories` → `categories`

| Column | → Field | Type | Rules |
| --- | --- | --- | --- |
| `id` | `_id` | string | unique |
| `slug` | `slug` | string | **unique index** |
| `name` | `name` | string | required |
| `description` | `description` | string | default `''` |
| `icon` | `icon` | string | default `''` |
| `difficulty` | `difficulty` | string | required |
| `estimated_hours` | `estimatedHours` | int | default 0 |

## 3. `courses` → `courses`

| Column | → Field | Type | Rules |
| --- | --- | --- | --- |
| `id` | `_id` | string | unique |
| `slug` | `slug` | string | **unique index** |
| `title`, `subtitle`, `description`, `instructor` | same names | string | `title` required, the rest default `''` |
| `category_id` | `categoryId` | string | required; must match a category (checked by the API and the verification step) |
| `difficulty` | `difficulty` | string | required |
| `duration_hours` | `durationHours` | number | default 1; exact-conversion check |
| `objectives` | `objectives` | array of strings | default `[]` |
| `status` | `status` | string | `draft` or `published`; indexed |
| `popular`, `featured` | same names | boolean | default false |
| `quiz_id` | `quizId` | string | default `''` |
| `modules` | `modules` | array (modules → lessons, embedded) | default `[]` |
| `created_at`, `updated_at` | `createdAt`, `updatedAt` | date | `updatedAt` is set by the API on every save (replaces the trigger) |

Indexes: `slug` (unique), `{status, title}`.
Visibility: signed-out users and students see only `published`; admins see all (same as today's rule).

## 4. `quizzes` → `quizzes`

| Column | → Field | Type | Rules |
| --- | --- | --- | --- |
| `id` | `_id` | string | unique |
| `course_id` | `courseId` | string | indexed |
| `title` | `title` | string | required |
| `passing_score` | `passingScore` | int | default 70 |
| `questions` | `questions` | array (embedded) | default `[]`; each question holds `correctOptionId` |

**Security fix (approved):** quizzes are now graded on the server. The browser sends only the chosen answers; the server works out the score and pass/fail from the stored quiz. Students can no longer submit a made-up score.

## 5. `enrollments` → `enrollments`

| Column | → Field | Type | Rules |
| --- | --- | --- | --- |
| (none) | `_id` | ObjectId (new) | |
| `user_id` | `userId` | string | required |
| `course_id` | `courseId` | string | required |
| `enrolled_at` | `enrolledAt` | date | required |
| `saved` | `saved` | boolean | default false |

Indexes: `{userId, courseId}` **unique** (same as the old primary key), plus `{courseId}`.
Behaviour kept: deleting a course also deletes its enrollments, as the database cascade does today.

## 6. `lesson_progress` → `lessonProgress`

| Column | → Field | Type |
| --- | --- | --- |
| (none) | `_id` | ObjectId (new) |
| `user_id`, `course_id`, `lesson_id` | `userId`, `courseId`, `lessonId` | string |
| `completed` | `completed` | boolean (default true) |
| `completed_at` | `completedAt` | date or null |

Index: `{userId, courseId, lessonId}` **unique**.
**Security fix:** the server marks a lesson complete only if the lesson really exists in that course.

## 7. `lesson_notes` → `lessonNotes`

| Column | → Field | Type |
| --- | --- | --- |
| (none) | `_id` | ObjectId (new) |
| `user_id`, `lesson_id` | `userId`, `lessonId` | string |
| `content` | `content` | string (default `''`; size-limited by the API) |
| `updated_at` | `updatedAt` | date |

Index: `{userId, lessonId}` **unique**.

## 8. `quiz_attempts` → `quizAttempts`

| Column | → Field | Type |
| --- | --- | --- |
| `id` | `_id` | string |
| `user_id`, `quiz_id`, `course_id` | `userId`, `quizId`, `courseId` | string |
| `answers` | `answers` | object (question id → option id) |
| `score` | `score` | int (0–100) |
| `passed` | `passed` | boolean |
| `submitted_at` | `submittedAt` | date |

Index: `{userId, submittedAt: -1}`.
Historic attempts are migrated exactly as stored, including any whose score would come out differently if re-graded. They are never changed.

## 9. `certificates` → `certificates`

| Column | → Field | Type |
| --- | --- | --- |
| `id` | `_id` | string (e.g. `BAZ-ACAD-2026-XXXXX`) |
| `user_id`, `course_id` | `userId`, `courseId` | string |
| `student_name`, `course_name` | `studentName`, `courseName` | string |
| `completed_at` | `completedAt` | date |

Index: `{userId, courseId}` **unique**. One certificate per student per course, which the app already assumes.
If existing data already holds duplicates, they are **reported, not dropped**, and the unique index waits until you decide what to do with them.
**Security fix (approved):** only the server issues certificates, and only after checking that every lesson is complete and a passing attempt exists.

## 10. `activity` → `activity`

| Column | → Field | Type |
| --- | --- | --- |
| `id` | `_id` | string |
| `user_id` | `userId` | string |
| `label`, `detail`, `type` | same names | string |
| `at` | `at` | date |

Index: `{userId, at: -1}` and `{at: -1}` (admin feed).
Written only by the server, as a side-effect of real actions.

## 11. `deposits` → `deposits`

| Column | → Field | Type | Rules |
| --- | --- | --- | --- |
| `id` | `_id` | string (UUID) | |
| `user_id` | `userId` | string | required |
| `baazex_id` | `baazexId` | string | required |
| `amount_usd` | `amountUsd` | **Decimal128** | > 0, exact |
| `questions_added` | `questionsAdded` | int | > 0 |
| `reference` | `reference` | string | **unique index** |
| `created_at` | `createdAt` | date | indexed |

**Fix:** recording a deposit and adding the credit happen in **one transaction**, so either both happen or neither does.

## 11b. `auth.users` (Supabase's login table) → `authUsers`

Added when the lead decided to move logins to MongoDB too (11 December 2026).

| Supabase column | MongoDB field | Notes |
| --- | --- | --- |
| `id` | `_id` | Same UUID, so the profile and all progress still belong to the same person |
| `email` | `email` | Unique. Must already be lower-case without spaces, otherwise the account is reported, not changed |
| `encrypted_password` | `passwordHash` | The **bcrypt hash**, copied unchanged. Nobody can read a password from it, and everyone keeps their current password. Empty when the account has no password |
| `email_confirmed_at` | `emailConfirmedAt` | `null` = not confirmed yet |
| `raw_user_meta_data` | `metadata` | Name, mobile and country given at sign-up |
| `created_at`, `updated_at`, `last_sign_in_at` | `createdAt`, `updatedAt`, `lastSignInAt` | Milliseconds kept; extra digits are listed in the report, as for other tables |

**Checked, not copied:** `phone`, `banned_until`, `deleted_at`, `is_sso_user`, `is_anonymous`, `raw_app_meta_data`. An account that signs in by phone, Google or single sign-on, or is banned or deleted, **stops the copy for that account** with a clear reason. It is never skipped quietly.

**Supabase-internal columns, not copied:** pending confirmation and reset tokens, pending email changes, `aud`, `role`, `instance_id` and similar. They hold no academy data. Effect: an unused confirmation or reset link from before the switch stops working, and the student asks for a new one.

## 12. New collections (not in Supabase)

| Collection | Purpose |
| --- | --- |
| `authSessions` | One record per signed-in device. Holds only a **one-way hash** of the "stay signed in" token. Removed automatically 30 days after last use |
| `authTokens` | Email links (confirm email, reset password). Only a hash is stored. Each link works once and expires (24 hours / 1 hour) |
| `authThrottle` | Counters that slow down password guessing and email flooding. Expire automatically |
| `engineUsage` | **Security fix (approved):** server-side AI question limits. Signed-in users' counts stay in `users.questionsUsed`. Signed-out guests are tracked by a one-way hash of their network address (never the address itself), with an automatic expiry |
| `_migrationRuns` | Migration checkpoints, counts and checksums. No personal data |

## 13. Things that change behaviour (all approved or kept on purpose)

| Area | Before | After |
| --- | --- | --- |
| Quiz scores | Browser computed and sent the score | Server computes it |
| Certificates | Browser could insert one | Server issues them after checking |
| AI question limit | Checked only in the browser | Checked and counted on the server before the AI is called |
| Deposits | Two steps with a manual undo | One transaction |
| Admin lists | Silently capped at 1,000 rows by Supabase | All rows (paged by the API) |
| User deleted in Supabase Auth | Database deleted all their rows automatically | Not automatic. An admin script removes or keeps their data (to be agreed before cutover) |
| Filling an empty catalogue with the built-in courses | Any visitor's browser could trigger it | Only an admin can trigger it (their first visit to an empty academy) |
| Guests' free AI questions | Counted only in the browser | Also counted on the server, per hashed network address, for 30 days |

## 14. Integrity checks during migration

- Every `userId` must exist in `users`, every `courses.categoryId` in `categories`, and every `enrollments.courseId` in `courses`. Any orphan is **reported**, never silently dropped or "fixed".
- `lessonProgress`, `quizAttempts` and `certificates` have no database link to courses today, so they may legitimately point at deleted courses. They are migrated as they are and listed in the report.
