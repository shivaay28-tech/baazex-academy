# Project Audit: how Baazex Academy uses Supabase today

Status: **Phase 2 complete (code audit).** Live data counts are still pending; see "What could not be checked yet".

Branch: `feature/mongodb-database-migration`
Rollback reference (last commit on `main` before this work): `af79f1c3567a86e58f8240f891797417fda150ee`

---

## 1. The big picture in plain English

- **The website** is a React app built with Vite. It runs in the visitor's browser.
- **The "backend"** is very small: five Vercel serverless functions in `api/` (two admin tools, three for the AI Engine).
- **Supabase does two jobs:**
  1. **Login (Supabase Auth):** accounts, passwords, email confirmation, password-reset emails, and keeping people signed in.
  2. **Database (Postgres):** courses, enrollments, progress, quizzes, certificates and so on.
- **The browser talks to the database directly.** Supabase allows this because every table has security rules (Row-Level Security, or RLS) that decide who may read or write each row. MongoDB cannot work this way safely, so **the main job of this migration is building a small, secure backend API that sits between the browser and the database.**
- **One codebase, several academies.** `scripts/spawn-academies.mjs` produces branded copies (Trading King, NextGen FX, Trade Rise, TradesX, FX Nova, Sigma FX, plus Baazex itself). According to `docs/supabase.md`, **each academy has its own Supabase project**, so the migration has to run once per academy.
- **Demo mode.** Without Supabase keys, the app stores everything in the browser (localStorage). This mode stays as it is.

## 2. Technology

| Part | Technology |
| --- | --- |
| Language | TypeScript |
| Frontend | React 19, React Router 7, Tailwind CSS 4, Vite 8 |
| Backend | Vercel serverless functions (Node.js runtime) in `api/`, with shared logic in `server/` |
| Database | Supabase Postgres |
| Login | Supabase Auth (email + password) |
| Supabase library | `@supabase/supabase-js` 2.x |
| Hosting | Vercel |

## 3. Database tables (from `supabase/schema.sql`)

There are **10 tables**. None are unused, but `deposits` is only reached through the admin server API.

| Table | What it holds | Key | Links to | Used by |
| --- | --- | --- | --- | --- |
| `profiles` | One row per user: name, email, mobile, country, role (`student`/`admin`), plan, AI question counters, Baazex ID, email preferences | `id` (same UUID as the login account) | `auth.users` (deleted with it) | Login, profile, admin student list, credits |
| `categories` | Course categories | `id` (text), `slug` unique | – | Catalogue |
| `courses` | Courses. **Modules and lessons are stored inside the course** as JSON | `id` (text), `slug` unique | `categories` | Catalogue, admin course editor |
| `quizzes` | One quiz per course; questions are stored inside as JSON | `id` (text) | course (by value, no database link) | Quiz page, admin |
| `enrollments` | Which student enrolled in or saved which course | `user_id` + `course_id` | `profiles`, `courses` (**deleted when the course is deleted**) | My courses, dashboard |
| `lesson_progress` | Completed lessons | `user_id` + `course_id` + `lesson_id` | `profiles` | Progress, certificates |
| `lesson_notes` | A student's notes for each lesson | `user_id` + `lesson_id` | `profiles` | Lesson viewer |
| `quiz_attempts` | Every quiz submission, with answers and score | `id` (text) | `profiles` | Quiz results, certificates, admin |
| `certificates` | Issued certificates | `id` (text, e.g. `BAZ-ACAD-2026-XXXXX`) | `profiles` | Certificates page, admin |
| `activity` | Recent-activity feed entries | `id` (text) | `profiles` | Dashboard |
| `deposits` | Admin-recorded deposits that add AI question credit. Money amount in USD, unique reference | `id` (UUID), `reference` unique | `profiles` | Admin credits page (server only) |

The `auth.users` table belongs to Supabase Auth. It holds emails, **password hashes** and login metadata. The app never reads it directly.

## 4. Database logic that runs inside Supabase

| Name | Type | What it does | What replaces it |
| --- | --- | --- | --- |
| `handle_new_user` | Trigger on sign-up | Creates the `profiles` row from the sign-up form data | Backend "ensure profile" step on first sign-in |
| `protect_profile_role` | Trigger on profile update | Stops students from changing their own role, plan or bonus credit, or lowering their question count | Backend allows only safe fields to be updated |
| `touch_course_updated_at` | Trigger | Updates `courses.updated_at` | Set by the backend on every save |
| `is_admin()` | Function | Used by security rules | Backend admin check |
| `ensure_catalog_seed(payload)` | Function, callable by anyone | Fills an empty catalogue with the built-in courses on first page load | One-off seeding script plus an admin-only seed step |
| `consume_question()` | Function | Adds 1 to the user's AI question counter | Backend endpoint with an atomic `$inc` |
| RLS policies on all 10 tables | Security rules | Students see and change only their own rows; admins see everything; anyone can read published courses | Authorization checks in every backend endpoint |

## 5. Supabase features that are NOT used

Checked across the whole codebase:

- **Storage (files):** not used. Images are static files in `public/images`. Lesson PDFs are generated in the browser (`src/utils/lessonPdf.ts`). The `avatar` column exists but nothing in the UI sets it.
- **Realtime subscriptions:** not used.
- **Edge Functions:** not used.
- **Scheduled jobs and webhooks:** none.
- **Social login, phone OTP, magic links:** not used. Email + password only.
- **Payments:** no payment processor. The `deposits` table is a manual admin record.

This means Phase 9 (storage and other services) is very small.

## 6. Every file that depends on Supabase

| File | What it does with Supabase |
| --- | --- |
| `src/services/backend.ts` | `isSupabaseEnabled()`, the switch between live mode and demo mode |
| `src/services/supabase.ts` | Creates the browser Supabase client |
| `src/services/auth.ts` | Sign in, register, forgot/reset password, change password, sign out, session restore, profile load/update, admin student list, admin create student |
| `src/services/catalog.ts` | Calls `ensure_catalog_seed`; reads courses and quizzes; admin saves and deletes courses and quizzes |
| `src/services/progress.ts` | Enrollments, saved courses, lesson completion, notes, quiz attempts, certificates, activity feed |
| `src/services/conversations.ts` | Calls `consume_question` (AI credit). The chat history itself stays in the browser |
| `src/services/mappers.ts` | Converts database rows to app objects (no direct Supabase calls) |
| `src/pages/admin/CreditsPage.tsx` | Gets the session token to call `/api/admin/deposits` |
| `src/pages/auth/LoginPage.tsx`, `RegisterPage.tsx`, `PasswordPages.tsx` | Only change wording based on `isSupabaseEnabled()` |
| `src/pages/public/LegalPages.tsx` | Privacy text mentions Supabase (text only) |
| `src/App.tsx` | Demo-mode preload when Supabase is off |
| `src/context/AcademyContext.tsx` | Triggers catalogue and progress loading (through the services) |
| `server/adminUsers.ts` + `api/admin/users.ts` | Admin creates a student: checks the admin's token, then uses the **service-role key** |
| `server/deposits.ts` + `api/admin/deposits.ts` | Admin records and lists deposits, adds bonus credit (service-role key) |
| `server/adminApiPlugin.ts` | Runs the two admin APIs during local development |
| `.env.example`, `docs/supabase.md`, `supabase/schema.sql` | Configuration and documentation |

Not connected to Supabase: `api/engine/*` (AI chat, quotes, chart reading), all UI components, and the seed data in `src/data/`.

## 7. Environment variables

| Name | Where | Secret? |
| --- | --- | --- |
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` | Browser and server | Public by design (RLS protects the data) |
| `SUPABASE_SERVICE_ROLE_KEY` | Server only | **Yes** |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | Server-only aliases | No |

No `.env` file exists in this folder, so there are no real credentials on this machine and none in Git (checked: `.gitignore` excludes `.env` and `.env.*`).

## 8. Problems found during the audit

These already exist today. They are not caused by the migration, but the migration is the natural moment to fix them. **Nothing has been changed yet. Each fix needs your approval.**

| # | Problem | Why it matters | Severity |
| --- | --- | --- | --- |
| 1 | Students can write their own `quiz_attempts` and `certificates` rows directly. The security rules only check that the row belongs to them | A student with basic technical skill could give themselves a passing score or a certificate without doing the course | **High** |
| 2 | The AI Engine endpoint (`/api/engine/chat`) does not check who is calling or how much credit they have left. The credit limit is enforced only in the browser | Anyone could use the AI provider key without limit, which costs money | **High** (not database-related, but affects the credit system) |
| 3 | Recording a deposit is two separate steps (insert the deposit, then add credit) with a manual undo if the second fails | A crash between the steps could leave a deposit without credit | Medium |
| 4 | Admin pages load whole tables in one request. Supabase returns at most 1,000 rows per request by default | Once an academy has more than 1,000 enrollments or progress rows, admin screens may silently show incomplete numbers | Medium |
| 5 | Deleting a course also deletes all its enrollments (database cascade), but leaves progress, attempts and certificates | Inconsistent history after a course is deleted | Low; the MongoDB version must copy today's behaviour unless you decide otherwise |
| 6 | `ensure_catalog_seed` can be called by anyone, even when signed out | Low risk: it only acts when the catalogue is empty | Low |
| 7 | *(found in Phase 10)* The AI Engine endpoint takes an AI service address from the browser and, if no key is sent with it, attaches **the academy's own secret AI key** | Anyone could point it at a server they control and collect the key | **High**. **Fixed** (applies with Supabase or MongoDB) |

## 9. Tools on this machine

- Node.js 24 and npm 11: installed
- Docker: installed. It can run `pg_dump`, Postgres and MongoDB in isolated containers, so nothing else has to be installed for backup testing
- `pg_dump`, `psql`, Supabase CLI, `mongosh`, `mongodump`: **not installed** (Docker covers these)

## 10. What could not be checked yet

I need access to the live data for these. They are listed as blockers in `MIGRATION_PLAN.md`.

- Real row counts and data size per table, for each academy
- Whether the live database matches `supabase/schema.sql` exactly (extra columns, tables or policies added by hand in the dashboard)
- Which academies are live and hold real student data
- Supabase Auth settings: whether email confirmation is on, and the password rules
