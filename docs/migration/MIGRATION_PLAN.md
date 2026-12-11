# Migration Plan: Supabase to MongoDB

Status: **Architecture approved (2026-12-11).** Phases 5, 6, 7 and 10 built and tested against made-up data. No live database has been accessed.

---

> **Scope, 11 December 2026:** only **three academies** are moving: **Baazex Academy, SigmaFX Academy and Niskam Academy**. On the user's instruction, Trading King, NextGen FX, Trade Rise, TradesX and FX Nova are **not part of this migration**. The lead decided to **delete them permanently, without a backup** (see the migration log). The deleting is done by the user or lead in Supabase and Vercel, not by this migration.

## 1. Recommendation in one paragraph

Move the **data** to **MongoDB Atlas** and **keep Supabase Auth for login for now**. Add a small, secure **backend API on Vercel** that checks who the user is and then reads or writes MongoDB for them. The browser never talks to MongoDB directly. Use the **official MongoDB Node.js driver** (not Mongoose), with validation rules stored in the database. Run **one Atlas cluster with a separate database per academy**. Move each academy during a **short maintenance window (about 15–30 minutes, read-only)** rather than building live two-way syncing, because the data is small and the window is far safer and simpler.

## 2. Decisions and reasons

> **Update 2026-12-11: the lead chose the free Atlas tier.** Each academy gets its own Atlas project with one free cluster (Atlas allows one free cluster per project). The free tier has no dependable automatic backups, so the academy's own daily backup tool (`npm run db:backup`) replaces Atlas backups. Limits and how they're handled are in `MONGODB_SETUP.md`, section 1. The comparison below is kept for reference, for when an academy outgrows the free tier.

### 2.1 MongoDB Atlas, not self-hosted

| | Atlas (recommended) | Self-hosted |
| --- | --- | --- |
| Backups | Built in, automatic; point-in-time restore on dedicated tiers | You build and test them yourself |
| Security | TLS always on, network access lists, encryption at rest | You configure everything |
| Updates and failover | Automatic, 3-node replica set | Your job, around the clock |
| Transactions | Supported (needed for deposits) | Needs a replica set you run yourself |
| Cost | Monthly fee | Cheaper server, much more staff time |

Self-hosting saves a little money and costs a lot of reliability. With no dedicated operations team, Atlas is the safe choice.

**Suggested Atlas setup** (approximate prices; check the Atlas pricing page before buying):

- **Production:** one **M10** dedicated cluster (about US $57/month and up) shared by all academies. You get continuous backups with point-in-time restore, which supports the zero-data-loss goal. Use the same cloud region as the Vercel functions (Vercel's default is Washington DC, `iad1` = AWS `us-east-1`) for fast responses.
- **Staging/testing:** a free **M0** or low-cost **Flex** cluster.
- **Budget option:** a **Flex** cluster for production (roughly $8–30/month). It has daily snapshots but no point-in-time restore. That's acceptable at today's size, but if a problem strikes between snapshots you could lose up to a day of changes.

### 2.2 One cluster, one database per academy

Each academy gets its own database (for example `trading_king`, `sigma_fx`) and **its own database user, allowed to touch only that database**. That keeps the academies as separate as they are today, at the price of one cluster instead of seven projects.

### 2.3 Keep Supabase Auth for login (for now)

> **Update, 11 December 2026:** the lead decided to **move logins to MongoDB as well**. This is now built, with its own on/off switch (`AUTH_BACKEND` / `VITE_AUTH_BACKEND`). Logins can move in the same window as the data or later. Everyone keeps their password, because the existing bcrypt hashes are copied, but everyone signs in once more after the switch. Sending emails needs an email provider (still to be chosen). The text below explains the original reasoning.

MongoDB is a database. It does not send password-reset emails, confirm email addresses or manage sessions. Supabase Auth already does all of that, and it is separate from the Supabase database tables.

- **Keeping it:** nobody has to reset a password, nobody gets signed out, and the sign-in, register and reset pages keep working unchanged. The new backend verifies the Supabase login token on every request.
- **Moving away later (optional, separate project):** Supabase stores passwords as standard **bcrypt** hashes, which other systems can reuse, so a later move to a self-hosted login system would also not force password resets. It would still mean rebuilding email sending, reset links and sessions, so it is not worth doing at the same time as the database move.
- **One thing to watch:** a Supabase project on the **free plan pauses after a week without activity**. Academies with real students should be on a paid Supabase plan, or at least be checked for this.

### 2.4 Native MongoDB driver, not Mongoose

The data model is small (10 collections) and the backend runs as short-lived serverless functions, where Mongoose's extra start-up time and memory bring little benefit. The official driver plus database-side validation (`$jsonSchema`) plus input checks in the API is simpler, faster and keeps fewer dependencies.

### 2.5 Backend API shape

- Every database read and write goes through `/api/...` functions on Vercel.
- **One router function** (for example `api/data/[...route].ts`) handles all the new data endpoints. Vercel's Hobby plan allows at most 12 functions per deployment and 5 are already in use.
- **Connection reuse:** one cached MongoDB client per function instance, with a small pool (`maxPoolSize` around 5–10), short timeouts and limited retries, so serverless functions don't exhaust Atlas connections.
- **Authorization** replaces Row-Level Security: every endpoint verifies the Supabase token, loads the user's role, and filters by `userId` unless the user is an admin.
- **The frontend keeps the same shapes.** Only the inside of `src/services/catalog.ts`, `progress.ts`, `auth.ts` (profile parts) and `conversations.ts` (credit) changes, from "call Supabase" to "call our API". Pages, components, design and wording stay the same.
- **Demo mode** (no keys, localStorage) stays as it is.

### 2.6 Collection design (summary; full field mapping comes in Phase 5)

The current structure already suits MongoDB well: courses already keep modules and lessons inside them, and quizzes keep questions inside them. So the design stays close to what exists, changed only where MongoDB works better.

| Supabase table | MongoDB collection | `_id` | Key indexes | Notes |
| --- | --- | --- | --- | --- |
| `profiles` | `users` | same UUID string as the Supabase login | `email`, `baazexId`, `createdAt` | `role`/`plan`/`bonusQuestions` can only be changed by admins or server logic |
| `categories` | `categories` | same text id | `slug` (unique) | |
| `courses` | `courses` | same text id | `slug` (unique), `status`, `categoryId` | modules and lessons stay embedded |
| `quizzes` | `quizzes` | same text id | `courseId` | questions stay embedded |
| `enrollments` | `enrollments` | generated | `{userId, courseId}` (unique) | |
| `lesson_progress` | `lessonProgress` | generated | `{userId, courseId, lessonId}` (unique) | |
| `lesson_notes` | `lessonNotes` | generated | `{userId, lessonId}` (unique) | |
| `quiz_attempts` | `quizAttempts` | same text id | `{userId, submittedAt}` | |
| `certificates` | `certificates` | same text id | `{userId, courseId}` (unique) | prevents duplicate certificates |
| `activity` | `activity` | same text id | `{userId, at}` | |
| `deposits` | `deposits` | same UUID string | `reference` (unique), `createdAt` | money stored as `Decimal128` (exact, no rounding); deposit + credit in one transaction |

Why progress is **not** embedded inside each user document: it grows without limit, and admins need to query it across all users. Separate collections with good indexes are faster and safer.

Preserving data exactly:
- All existing IDs are kept unchanged, so every link between records still works.
- JSON fields (modules, objectives, questions, answers, email preferences) are copied as-is.
- Text keeps its full Unicode content; nulls and empty strings stay distinct; booleans stay booleans.
- **Timestamps:** Postgres keeps microseconds; MongoDB dates keep milliseconds. Most timestamps here are written by the app, which already uses milliseconds. A few database defaults (for example `profiles.created_at`) may have extra microsecond digits. **Proposal:** store normal MongoDB dates and keep the exact original value in the backup and the verification report, so nothing is lost. **Needs your decision** (see section 5).

## 3. How the move will work (per academy)

1. **Backup** the Supabase database, including the Auth schema, and prove it restores into an isolated Docker container.
2. **Count and check** every table (the data inventory).
3. **Migrate into staging** (Atlas test cluster) with the migration script: dry run first, then the real run. The script can be re-run safely.
4. **Verify** record by record with checksums, not just counts.
5. **Test** the full app against staging.
6. **Your approval.**
7. **Maintenance window:** the app shows read-only mode for 15–30 minutes, so no writes can be lost.
8. **Final migration and verification** into production MongoDB.
9. **Switch** the academy's Vercel environment to MongoDB and redeploy.
10. **Smoke test and monitor.** Supabase data stays untouched as a fallback during an agreed stabilization period.

**Why a maintenance window instead of live syncing:** keeping two databases in sync while both accept writes (change capture, conflict handling) is complex and is itself a source of data loss. With this data size, a short, announced read-only window is the most reliable way to guarantee nothing is missed. If you need zero downtime, it can be designed, at significant extra effort.

**Rollback:** if MongoDB has a serious problem after the switch, anything written to MongoDB after the switch is exported and written back to Supabase **before** switching back, so new data is not lost. Details go in `ROLLBACK_GUIDE.md` (Phase 15).

## 4. The migration tool (Phase 7)

`npm run db:migrate -- <mode> --env-file <file> --report-dir <folder>`

- The **env file** and the **report folder** must both be outside the project folder; the tool refuses otherwise. The env file holds `SUPABASE_DB_URL`, `SUPABASE_DB_CA_FILE` (Supabase's certificate, so the connection can't be intercepted), `MONGODB_URI` and `MONGODB_DB_NAME`.
- It **only reads Supabase**, inside a read-only snapshot. Supabase itself rejects any write through this connection (tested).

| Mode | What it does |
| --- | --- |
| `inventory` | Counts every table, finds schema differences, extra tables, accounts without profiles, duplicate Baazex IDs, duplicate certificates, records pointing at deleted courses, deposit totals, and files in Supabase Storage. Changes nothing |
| `migrate --dry-run` | Shows exactly what would be copied. Writes nothing |
| `migrate` | Copies in batches, with checkpoints. Already-copied identical records are skipped, so it is safe to repeat. A record that differs in MongoDB is **reported as a conflict, not overwritten** |
| `migrate --resume <run id>` | Continues an interrupted run from its last checkpoint |
| `migrate --update-changed` | Final sync during the maintenance window: replaces records that changed in Supabase since the first copy |
| `verify` | Compares **every record, field by field**, using checksums: missing, duplicates, mismatches, records no longer in Supabase, money totals. Produces the Phase 12 table |
| `verify --delete-extras` | Final sync only: removes MongoDB records that were deleted in Supabase |

Nothing is skipped silently. A record that can't be stored exactly (for example a number that would be rounded, or a JSON key MongoDB can't hold) goes into `failed.jsonl`. A column the tool doesn't know stops that table. Timestamps with sub-millisecond digits go into `precision.jsonl`. Reports contain record IDs and field names only, never the values.

## 5. Switching an academy to MongoDB (Phase 10)

The app code supports both databases. Which one it uses is decided by two settings per Vercel project:

| Setting | Where | Value for MongoDB |
| --- | --- | --- |
| `DATA_BACKEND` | Server | `mongodb` |
| `VITE_DATA_BACKEND` | Browser build | `mongodb` |

While these are empty, the app behaves exactly as today (Supabase), and the MongoDB data API **refuses every request** apart from the health check. So nothing can be written to MongoDB by accident before cutover, and the two databases can't drift apart.

## 6. Effort and ongoing costs

- **Development effort:** mostly the new backend API and authorization rules (Phases 6, 10, 11), then the migration script and verification tooling (Phases 7, 12). The UI is not touched.
- **Running costs:** Atlas (see 2.1) plus Supabase (still needed for login). Vercel usage rises slightly because data requests now pass through functions.
- **Maintenance:** Atlas handles servers, patches and backups. You maintain the API code, indexes and database users.

**Honest note:** today Supabase provides both login and database, with security enforced inside the database. After the move you'll run two services (Supabase Auth + MongoDB) and own more security code. The gains are a backend you control (which fixes the security issues in the audit), atomic credit handling, no 1,000-row limit on admin screens, and one database cluster for all academies.

## 7. Decisions and access needed from you (blockers)

| # | Needed | Why |
| --- | --- | --- |
| 1 | ~~Approve the architecture~~ | **Approved 2026-12-11** |
| 2 | **Which academies are live** with real students, and which one to migrate first | Suggest a low-traffic academy as the pilot |
| 3 | **Supabase database connection string** (Dashboard → Connect → "Session pooler" or direct) for the pilot academy, saved by you in a file **outside this project folder**, e.g. `D:\baazex-migration-secrets\<academy>.env` | Required for the backup (Phase 4) and the data inventory. Never paste it in chat and never commit it |
| 4 | **A MongoDB Atlas account**: **free tier approved by the lead (2026-12-11)**, one project and free cluster per academy plus one for staging | I can't create accounts for you |
| 5 | ~~Fix the security issues~~ | **Approved 2026-12-11**: server-side quiz grading and certificate issuing; server-side AI credit checks |
| 6 | **Timestamp precision** (section 2.6): accept millisecond dates, with exact originals kept in the backup? | Affects the "zero mismatch" verification rule |
| 7 | **Backup storage location** outside the project folder, e.g. `D:\baazex-migration-backups\` | Backups contain personal data and password hashes |

## 8. Progress tracker

| Phase | Name | Status |
| --- | --- | --- |
| 1 | Create migration branch | **Completed** |
| 2 | Project and database audit (code) | **Completed**; Baazex Academy live inventory done |
| 3 | Architecture recommendation | **Verified** (approved by owner) |
| 4 | Supabase backup | **Verified** for Baazex Academy (backup restore-tested, contents identical) |
| 5 | Schema mapping | **Completed** (`DATABASE_MAPPING.md`); to be checked against the live database in Phase 4 |
| 6 | Secure MongoDB setup | **Completed locally** (code + tests against local MongoDB). Atlas staging connection pending (blocker 4) |
| 7 | Migration script | **Verified**: Baazex Academy practice copy into Atlas staging passed |
| 8 | Authentication | **Built and tested locally** (lead decided to move logins to MongoDB). Behind `AUTH_BACKEND` / `VITE_AUTH_BACKEND`. Email provider to be chosen |
| 9 | Storage and other services | Pending (audit: nothing to move) |
| 10 | Codebase update | **Completed** behind a switch (`DATA_BACKEND` / `VITE_DATA_BACKEND`); browser test with real logins needs a staging Supabase project |
| 11 | Performance and security | **Security review written** (`SECURITY_REVIEW.md`); performance/load test pending |
| 12 | Zero-data-loss verification | **Verified for the Baazex Academy practice copy** (`DATA_VERIFICATION_REPORT.md`); final check at go-live |
| 13 | Testing | **In progress**: local browser test passed (made-up data); Atlas and Vercel Preview tests pending |
| 14 | Production cutover | **Guide written** (`DEPLOYMENT_GUIDE.md`); not started, needs your explicit approval |
| 15 | Rollback plan | **Completed** (`ROLLBACK_GUIDE.md`, copy-back tool built and tested on made-up data); rehearsal on staging pending |
| 16 | Documentation and handover | In progress |
