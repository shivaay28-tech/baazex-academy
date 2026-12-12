# Migration Log

A dated record of every migration step. No credentials or personal data belong here.

## 2026-12-11: Phase 1, branch created

- Starting branch: `main`, up to date with `origin/main`.
- Rollback reference (last commit on `main`): `af79f1c3567a86e58f8240f891797417fda150ee`.
- Created and switched to `feature/mongodb-database-migration`. `main` was not changed.
- Uncommitted work found: `package-lock.json` had 78 removed lines (npm removed `"libc"` entries, which happens when a different npm version rewrites the file; no package versions changed). It was **left exactly as it was**, uncommitted, and kept out of the migration commits. A copy of the diff was saved outside the project as a safety net.

## 2026-12-11: Phases 2 and 3, audit and recommendation

- Read every file that touches Supabase. Results: `PROJECT_AUDIT.md`.
- Recommendation written: `MIGRATION_PLAN.md`.
- No application code, configuration or database was changed.
- No database was accessed (no credentials are available on this machine).

## 2026-12-11: Approval received

- Owner approved the architecture in `MIGRATION_PLAN.md`.
- Owner approved fixing both security issues during the migration: (1) quiz scores and certificates decided by the server; (2) AI Engine credit checked on the server.

## 2026-12-11: Phase 5, schema mapping

- Wrote `DATABASE_MAPPING.md`: field-by-field mapping, types, defaults, unique rules, indexes and validation for all 11 tables, plus 2 new collections (`engineUsage`, `_migrationRuns`).
- Open decision: timestamp precision (milliseconds). Proposed default: store dates, keep exact originals in the backup and report any sub-millisecond differences.

## 2026-12-11: Phase 6, secure MongoDB connection

- Added the official driver `mongodb` 7.10.0 (production dependency) and `tsx` (developer tool to run TypeScript scripts and tests).
- New server-only code in `server/db/`: shared connection with pooling, timeouts, 2 connection attempts, a 5-second fail-fast after an outage, TLS required outside local development, credentials scrubbed from logs, optional slow-command monitoring, health check.
- One API entry point, `/api/data/<route>` (`api/data.ts` + `server/dataRouter.ts`), wired into Vercel rewrites and the local dev server. Only route so far: `health`.
- `npm run db:setup` creates collections, validators and indexes, and is safe to repeat.
- Tests: 14 of 14 passed (`npm run test:server`) against a disposable local MongoDB 8 in Docker. App build passes, no MongoDB code is in the browser bundle, lint shows only 3 old warnings in files not touched by this work.
- The Supabase code path is unchanged and still the only path the app uses.
- `package-lock.json` includes the new packages. It also contains the earlier uncommitted npm change (removed `"libc"` lines), which npm on this machine writes on every install. No package versions changed because of it.
- Known, unrelated: `npm audit` reports issues in `react-router` (existing dependency). To be covered in `SECURITY_REVIEW.md`; not changed here.

## 2026-12-11: Phase 10, app switched to the new backend (behind a switch)

- Owner approved continuing with Phases 7 and 10 using made-up data.
- New server endpoints under `/api/data/`: profile, student list, catalogue, course and quiz editing, catalogue seeding (admin-only), progress, enrolment, saved courses, lesson completion, notes, quiz submission, question counting.
- Login verification on the server uses the Supabase access token (cached for 60 seconds). A missing profile is created on first visit, replacing the Supabase sign-up trigger.
- Security fixes implemented as approved:
  - Quizzes are marked by the server; certificates are issued only by the server, after checking every lesson and a passing attempt.
  - The AI Engine counts each question on the server before calling the AI (refunded on failure), for signed-in users and guests (hashed address). The chat endpoint moved from Vercel's Edge runtime to Node.js.
  - **New finding fixed:** the AI Engine could send the academy's secret AI key to an address supplied by the browser. Now the key goes only to the academy's own configured address. This applies in both Supabase and MongoDB modes.
- Admin "create student" and "record deposit" have MongoDB versions; deposits use a transaction.
- Browser services (`auth`, `catalog`, `progress`, `conversations`, `ai`) use the API when `VITE_DATA_BACKEND=mongodb`. Pages, design and wording are unchanged. With the switch off (the default), the app behaves exactly as before.
- While `DATA_BACKEND` is not `mongodb`, the data API refuses all requests except the health check, so no writes can reach MongoDB before cutover.

## 2026-12-11: Phase 7, migration tool

- `npm run db:migrate -- inventory|migrate|verify`: read-only snapshot of Supabase; batches with checkpoints and resume; dry run; repeatable; conflicts reported rather than overwritten; final-sync options; record-level checksum verification; reports outside the project.
- Added `pg` (developer-only) to read Postgres.
- Tested against a disposable local Postgres running `supabase/schema.sql` with made-up data, and a disposable local MongoDB.

## 2026-12-11: Test status

- 50 of 50 automated tests passed (`TESTING_REPORT.md`). The build passes; lint shows only the 3 earlier warnings.
- Not yet tested: real data, Atlas, browser flows with real logins, Vercel runtime and routing.

## 2026-12-11: Local browser test and guides

- The owner tested the app by hand on a local machine with MongoDB switched on (made-up data, local Supabase for logins): sign-in, sign-up, admin creating a student, enrolment, lessons, quiz, certificate, admin pages, bonus questions and the AI Engine question count all passed. Results are in `TESTING_REPORT.md`.
- Written: `SECURITY_REVIEW.md`, `ROLLBACK_GUIDE.md`, `DEPLOYMENT_GUIDE.md`.
- Found while writing the rollback guide: a "copy back" tool (MongoDB to Supabase) is needed so a rollback after go-live loses no new data. Added as a go-live requirement.
- No live database touched. Nothing merged into `main`.

## 2026-12-11: Free Atlas tier chosen; backup tool added

- The lead chose the **free MongoDB Atlas tier**. Atlas allows one free cluster per project, so each academy gets its own Atlas project.
- The free tier has no dependable automatic backups, so a backup tool was added (`npm run db:backup`: backup, check, restore). Restore only writes into an empty database. 4 new tests passed (54 in total). It was also run by hand on the local test database: 56 records backed up and restored identically.
- Guides updated: `MONGODB_SETUP.md` (free-tier limits, one project per academy, backups), `MIGRATION_PLAN.md`, `DEPLOYMENT_GUIDE.md`, `ROLLBACK_GUIDE.md`, `SECURITY_REVIEW.md` (R10), `TESTING_REPORT.md`.
- Decision needed: where daily backups run and where they are stored.

## 2026-12-11: Copy-back tool for rollback

- Built `npm run db:copy-back` (plan / apply). It makes Supabase match MongoDB again before switching an academy back, in one all-or-nothing transaction, then checks every record. It only deletes records explained by an admin deleting a course, and only with `--allow-deletions`. Anything unexpected stops it before it writes.
- 6 new tests passed (60 in total). Plan mode was also run by hand locally and wrote nothing.
- `ROLLBACK_GUIDE.md` now has the real step-by-step rollback. Still to do: rehearse it once on staging.

## 2026-12-11: Atlas staging connected

- The owner created a separate Atlas project "Baazex Staging" with a **free** cluster `staging` (AWS us-east-1), in the existing organization. The organization's other project (a different app, on a paid Flex cluster) was not touched.
- App database user `baazex_staging_app`: `readWrite` and `dbAdmin` on `baazex_staging` only. Settings kept in a private file outside the project.
- The admin user's password appeared in a screenshot; the owner was asked to change it.
- `npm run db:setup` against Atlas: 13 collections, validators and 20 indexes created; a second run changed nothing but refreshed validators (permissions confirmed). Backup and check against Atlas passed (empty database).
- On this Windows computer, Node.js couldn't do the `mongodb+srv://` lookup, so the private settings file uses the standard `mongodb://` form. Documented in `MONGODB_SETUP.md`.

## 2026-12-11: Pilot academy (provisional)

- The owner provisionally chose **Baazex Academy** as the pilot, pending the lead's confirmation.
- Prepared (outside the project): a private settings file with placeholders for its Supabase details, and empty folders for its backups and reports. The practice copy will go into a separate database `baazex` on the Atlas staging cluster, so it doesn't mix with the made-up test data in `baazex_staging`.
- Nothing has been read from or written to the academy's Supabase yet.

## 2026-12-11: Baazex Academy inventory (read-only)

- The owner reset the Baazex Academy Supabase database password (nobody had it; the website doesn't use it) and saved it in the private settings file. Connection test: secure, certificate verified, Postgres 17.11.
- Read-only inventory: profiles 16, categories 8, courses 11, quizzes 11, enrollments 8, lesson_progress 3, lesson_notes 4, quiz_attempts 0, certificates 0, activity 11, deposits 5 (total US $257). Login accounts 16, none without a profile. No duplicates, no orphan records, no storage files, no unknown tables or columns. Total size about 0.5 MB.
- Database functions and triggers match `supabase/schema.sql`. Nothing was written.

## 2026-12-11: Baazex Academy backup taken and restore-tested (Phase 4)

- Read-only `pg_dump` (schemas `public` and `auth`, PostgreSQL 17 client in Docker, certificate verified) saved outside the project in the backups folder, with a manifest (size, SHA-256, counts). About 190 KB.
- Restore test: loaded into a throwaway local PostgreSQL 17. All counts matched the inventory (including 16 login accounts with password hashes and the US $257 deposit total), and content fingerprints of all 13 tables were identical to the live database. The throwaway database was then deleted.
- Supabase itself also keeps daily backups of this project (Pro plan).
- Nothing in Supabase was changed.

## 2026-12-11: Baazex Academy practice copy into Atlas staging

- Atlas user `baazex_staging_app` given `readWrite` and `dbAdmin` on the new practice database `baazex`; `npm run db:setup` created 13 collections and 20 indexes there.
- Dry run, then the copy: 77 records copied, 0 conflicts, 0 failed. 43 timestamps had sub-millisecond digits (listed in the private precision report).
- Verification: every table PASS, deposit totals equal (USD 257). Results in `DATA_VERIFICATION_REPORT.md`.
- Supabase was only read. The live website is unchanged.

## 2026-12-11: Logins moved to MongoDB (built and tested locally)

- The lead decided to move logins from Supabase to MongoDB as well.
- Built behind its own switch (`AUTH_BACKEND` / `VITE_AUTH_BACKEND`): sign-up with email confirmation, sign-in, sign-out, forgot/reset/change password, admin-created students. Pages and messages look the same.
- New collections: `authUsers`, `authSessions`, `authTokens`, `authThrottle`. Created in Atlas staging `baazex_staging` with `npm run db:setup`.
- The copy tool now also copies Supabase's login table (`auth.users` → `authUsers`), keeping each password hash. The copy-back tool writes login accounts back for a rollback.
- Tests: 75 of 75 pass. Checked by hand on the local app with a local test mailbox: sign-up, confirmation email, sign-in and sign-out all work.
- **Read-only trial against Baazex Supabase** (`migrate --dry-run --tables auth.users`): 16 of 16 login accounts can be moved, 0 refused, nothing written. 61 timestamps have sub-millisecond digits (same decision as before).
- Nothing pushed to GitHub, Vercel unchanged, nothing in Supabase changed.

## 2026-12-11: Baazex login accounts copied into the Atlas practice database

- `db:setup` added the 4 login collections to `baazex`. A backup of `baazex` was taken and checked first.
- `migrate --tables auth.users`: 16 read, 16 copied, 0 failed. `verify`: all 12 tables PASS. Details in `DATA_VERIFICATION_REPORT.md`.
- Supabase only read. Live website unchanged.

## 2026-12-11: Real-account sign-in test and catch-up copy

- The local app was pointed at the practice database `baazex`. The Baazex admin account signed in through "Forgot password". The email reached the local test mailbox and the link worked. Only the practice copy's password changed. The admin dashboard showed the real counts: 11 courses, 14 students, 8 enrolments.
- `verify` then found 2 login accounts different from Supabase:
  - the admin password reset done on the practice copy
  - a real student who signed in on the live site after the copy
- This confirms the final catch-up copy in the maintenance window is needed, and that the check catches such changes.
- `migrate --update-changed`: 2 accounts updated, everything else unchanged. `verify`: all 12 tables PASS. The admin's original password is back in the practice copy.
- Not yet done: a sign-in with an original, unchanged password by someone who knows it.

## 2026-12-11: Switch-back rehearsal against real Supabase login (local)

- On this computer only: the academy tables were added to the local Supabase in Docker (a backup was taken first), with a scratch MongoDB database.
- Steps:
  - an account made by real Supabase login was copied to MongoDB, and its original password worked there
  - on MongoDB: the account changed its password, an admin added a course, and a new student signed up, enrolled and completed a lesson
  - everything was copied back to Supabase
- **Problem found and fixed:** the student who signed up on MongoDB could not sign in to Supabase afterwards ("Database error querying schema"). Supabase's login service can't read some of its internal fields when they are empty (NULL) instead of blank text. The copy-back tool now writes blank text there, like Supabase itself does. A test checks this.
- Re-run from a clean start, all 17 steps passed:
  - Supabase matched MongoDB record for record
  - the old password was refused and the changed password accepted
  - the new student signed in through real Supabase login and saw their profile, enrolment and progress
  - all triggers were back on
- Still to check in the staging rehearsal: that a hosted Supabase project lets the tool write its login table. A local Supabase does.

## 2026-12-11: SigmaFX Academy, connection and read-only inventory

- Second academy, chosen by the user. Supabase project confirmed against the SigmaFX Academy website's Vercel settings. Region: Singapore, Postgres 17.11.
- The database password was reset by the user and stored only in the private settings folder (outside the project). The read-only connection test passed with the certificate verified.
- Inventory, read-only:
  - 4 login accounts, all with a profile
  - 8 categories, 11 courses, 11 quizzes
  - 2 enrolments, 3 lesson progress records, 3 notes, 5 activity entries
  - 0 quiz attempts, 0 certificates, 0 deposits
  - same table layout as Baazex, with no unknown tables or columns
  - no duplicates or orphans, no stored files
- Nothing in Supabase was changed.

## 2026-12-11: SigmaFX Academy backup taken and restore-tested

- Full backup of the Supabase database (`pg_dump`, schemas `public` and `auth`, certificate verified) saved outside the project in the private backups folder, with its size and SHA-256 recorded next to it.
- Restored into a throwaway local database and compared with the live database, table by table (record counts and content fingerprints): all 13 tables IDENTICAL, including the 4 login accounts with their password hashes. The 20 security rules and 6 functions are also present.
- The throwaway database was deleted afterwards. Supabase was only read.

## 2026-12-11: SigmaFX Academy practice copy into Atlas staging

- Atlas user `baazex_staging_app` was given `readWrite` and `dbAdmin` on `sigma_fx`. `db:setup` created the collections and 26 indexes.
- Dry run, then the copy: 51 records copied, 0 failed. `verify`: all 12 tables PASS, including the 4 login accounts. Details in `DATA_VERIFICATION_REPORT.md`.
- Supabase was only read. The live SigmaFX Academy website is unchanged.

## 2026-12-11: Niskam Academy, connection and read-only inventory (paused: extra payment feature)

- Supabase project confirmed against the Niskam Academy website's Vercel settings. Nothing there uses the database password. Region: Singapore, Postgres 17.11.
- The password was reset by the user and stored only in the private settings folder. The read-only connection passed with the certificate verified.
- Inventory, read-only:
  - 29 login accounts, all with a profile
  - 8 categories, 11 courses, 11 quizzes
  - 9 enrolments, 4 lesson progress records, 4 notes, 1 quiz attempt, 19 activity entries, 0 deposits
  - no duplicates or orphans, no stored files
- **Difference found:** Niskam has two tables the other academies don't have:
  - `payment_requests` (0 records): students ask to pay by UPI, bank or crypto
  - `payment_settings` (1 record): the academy's payment details and price
- Neither the copy tool nor the MongoDB version of the app supports these yet. **Niskam can't move until they are added**, otherwise its payment settings would be lost and its payment page would stop working. Niskam's website code also differs from this project, so its code is needed to add them correctly.
- Nothing in Supabase was changed.

## 2026-12-11: Niskam Academy backup taken and restore-tested

- Full backup (`pg_dump`, schemas `public` and `auth`, certificate verified) saved outside the project in the private backups folder, with its size and SHA-256 recorded.
- Restored into a throwaway local database and compared table by table with the live database: all 15 tables IDENTICAL, including the 29 login accounts with their password hashes and the two payment tables. The 23 security rules and 6 functions are also present. The throwaway database was deleted afterwards.
- Niskam's move stays paused until payment support is added (see the previous entry). Supabase was only read.

## 2026-12-11: Scope reduced to three academies

- The user asked to move only Baazex, SigmaFX and Niskam, and to drop Trading King, NextGen FX, Trade Rise, TradesX and FX Nova from the migration.
- Only the plan changed. Their Supabase projects, websites and the code that generates them were not touched. Deleting them would need the lead's decision and a backup first.

## 2026-12-11: Lead decisions recorded; quiz answers hidden

- Decisions:
  - no confirm-email step, as on the live sites (checked read-only: none of the three academies ever sent one)
  - the lead won't do an original-password sign-in test; the automatic test and the rehearsal cover it
  - keep the "pentest" admin account
  - hide quiz answers
  - keep the guest AI limit
  - millisecond timestamps accepted
  - daily backups on this computer
  - production in Asia
- Built: students no longer receive quiz answers or explanations before submitting. The server marks the quiz and returns them with the result, so the result screen looks the same. Admins still get full quizzes for editing. Tests: 76 of 76 pass.

## 2026-12-11: The 5 dropped academies stay as they are

- Decision: Trading King, NextGen FX, Trade Rise, TradesX and FX Nova are **not deleted**. They stay exactly as before, on Supabase, and are not part of this migration. Nothing was changed for them.

## 2026-12-11: No email service; admins set new passwords

- Lead's decision: no email service.
- Built (MongoDB sign-in only):
  - a **Set password** button on the admin Students page, in a pop-up like "Create student"
  - only admins can use it; it signs the student out everywhere, and each use is logged on the server
  - "Forgot password" now says "please contact the academy admin" when no email service is set up
- With Supabase sign-in (the live sites today) nothing looks different.
- Tests: 78 of 78 pass.

## 2026-12-11: The 5 dropped academies will be deleted, without a backup

- Decision (user and lead): Trading King, NextGen FX, Trade Rise, TradesX and FX Nova are to be **deleted permanently**, and **no backup is kept**. This replaces the earlier entry saying they stay as they are.
- Consequence, explained to the user: once deleted, their courses, student accounts and progress cannot be recovered.
- The deleting itself (Supabase projects, Vercel projects, optionally GitHub repos) is done by the user or lead. Nothing was deleted from here.
- Code: the 5 were removed from `scripts/spawn-academies.mjs`, so the script can no longer recreate them. It now only builds SigmaFX. Baazex and SigmaFX code and data are not affected.

## 2026-12-11: Niskam code prepared for MongoDB (local branch only)

- Niskam's website runs from its own code (repository `nishkam-academy`), copied from Baazex in October and changed since: its own design, a "superadmin" role and different pages. SigmaFX, by contrast, is generated from Baazex's code.
- A local copy of Niskam's code was made outside this project, with a new branch `feature/mongodb-database-migration`. All of the Baazex MongoDB work was merged in, and Niskam's design and pages were kept. Nothing was pushed; the live Niskam site is unchanged.
- Niskam-specific changes:
  - a superadmin has the same powers as an admin in the MongoDB version, as it does today
  - the Credits page gets its sign-in token from whichever sign-in system is active
  - the old "Basic plan" payment tables (`payment_settings`: 1 record; `payment_requests`: 0) are copied to MongoDB as a stored record. No page uses them any more; Niskam replaced them with the Baazex ID deposits.
- Checks: type checks OK, website builds, 79 of 79 automatic tests pass (one new test for the superadmin).
- Next: the Atlas database user needs `readWrite` and `dbAdmin` on the database `niskam`, then the practice copy.

## 2026-12-11: Niskam practice copy made and verified

- Atlas user `baazex_staging_app` was given `readWrite` and `dbAdmin` on `niskam`. `db:setup` created 19 collections and 27 indexes.
- Trial run (no writes): 0 failures. Then the copy: 29 accounts, 29 profiles, 8 categories, 11 courses, 11 quizzes, 9 enrolments, 4 lesson progress, 4 notes, 1 quiz attempt, 19 activity entries, 1 payment settings record; 0 failed.
- `verify`: all 14 tables PASS (missing 0, mismatches 0, extras 0).
- Niskam has 1 admin and 28 students; no superadmin accounts exist today.
- Niskam runs locally from its own branch on port 5174 against the practice copy: the catalogue shows 11 courses, quiz answers are hidden, and sign-in gives the generic error for wrong details.
- Supabase was only read. The live Niskam website is unchanged.

## 2026-12-12: Production database created; daily backups scheduled

- The user decided to skip the private online preview. The first online run will be the switch-over itself, with switch-back to Supabase ready.
- New Atlas project "Academy Production", cluster `academy-production`: Free tier, AWS Singapore (ap-southeast-1). Network access 0.0.0.0/0 (Vercel has no fixed addresses); each database is protected by its own user and password.
- One database user per academy (`baazex_prod_app`, `sigmafx_prod_app`, `niskam_prod_app`), each with `readWrite` and `dbAdmin` on its own database only. Checked: each user is refused by the other two databases. Passwords are kept only in private files outside the project.
- `db:setup` created the collections and indexes in `baazex`, `sigma_fx` and `niskam` (Niskam with its two payment collections). No data copied yet.
- Daily backups: Windows task "Academy MongoDB daily backup" runs at 9 PM (or as soon as the computer is on after that), backs up all three databases, checks each backup and keeps the newest 30 per academy. Backups and the log are outside the project. First run: all three OK.

## 2026-12-12: Baazex switched to MongoDB (live)

- Final copy from live Supabase to the production database: 16 accounts, 16 profiles, 8 categories, 11 courses, 11 quizzes, 8 enrolments, 3 lesson progress, 4 notes, 11 activity entries, 5 deposits; 0 failed. `verify`: all 12 tables PASS.
- Production settings added in Vercel (Production only). Deployed from this computer with Vercel CLI; a new `.vercelignore` makes sure private settings files are never uploaded.
- Checks on baazexacademy.com straight after: data health OK, catalogue served from MongoDB (11 courses, quiz answers hidden), sign-in answers with the generic message, "Forgot password" shows "contact the academy admin" (browser is on MongoDB sign-in). `verify` again after the switch: all PASS, so nothing changed in between.
- Supabase was only read and is kept unchanged as the fallback (switch back: remove the Production MongoDB settings in Vercel and redeploy).
- Not merged into `main` yet (needs separate approval); the live deployment was made from the migration branch.
- Niskam: production data copied and verified, Vercel settings saved, but the redeploy is waiting (the lead's authentication was needed). Its data must be re-checked with `migrate --update-changed` right before its switch.

## 2026-12-12: SigmaFX switched to MongoDB (live)

- SigmaFX's code (repository `sigma-fx-academy`) had been changed by hand since it was generated from Baazex. The MongoDB work was merged into it on its own branch, keeping its design and catalogue. SigmaFX-specific: the server counts 10 points per AI Engine question (50 to start), deposit messages use the SigmaFX name, and the catalogue step adds the built-in courses and replaces old forex rows, so stored quizzes match what students see (on screen this was already the case). Tests: 79 of 79 pass.
- Final copy from live Supabase: 4 accounts, 4 profiles, 8 categories, 11 courses, 11 quizzes, 2 enrolments, 3 lesson progress, 3 notes, 5 activity entries; 0 failed. `verify`: all 12 tables PASS.
- Then the catalogue step on the production database: 28 added (14 courses, 14 quizzes), 17 replaced. Merged into SigmaFX's `main` with the user's approval; Vercel deployed it with the Production MongoDB settings.
- Checks on sigma-fx-academy.vercel.app: data health OK, 25 courses and 25 quizzes served from MongoDB with answers hidden, "Forgot password" answers "contact the academy admin". `verify` after the switch: every student table PASS (no changes in between); only categories, courses and quizzes differ, which is the expected result of the catalogue step.
- Supabase was only read and is kept unchanged as the fallback.

## 2026-12-12: Niskam switched to MongoDB (live) — all three academies moved

- Catch-up copy (`migrate --update-changed`): nothing had changed since the morning copy; `verify`: all 14 tables PASS.
- With the user's approval, an empty commit on Niskam's `main` made Vercel rebuild the live site with the Production MongoDB settings saved earlier (no Vercel login needed).
- Checks on nishkamaiengine.com: data health OK, 11 courses and 11 quizzes from MongoDB with answers hidden, "Forgot password" answers "contact the academy admin". `verify` after the switch: all PASS.
- Baazex, SigmaFX and Niskam now all run on the production MongoDB database. Supabase is unchanged and kept as the fallback until the user approves turning it off.

## 2026-12-12: Database passwords changed (short outage)

- Goal: replace the short, hand-typed database passwords with 16-character generated ones.
- What happened: the new passwords were set on the users the live sites were using (instead of on new users), so all three sites could not reach the database for about 20 minutes (the data API answered "unavailable"; no data was written or lost during that time, because nothing could be saved).
- Fix: the new passwords were kept (they are strong), each site's Production `MONGODB_URI` in Vercel was updated, and all three were redeployed (Baazex from this computer, SigmaFX and Niskam with an empty commit). All three back online and healthy; a manual backup run with the new passwords: all OK.
- Private files on this computer updated; temporary copies deleted. The three extra Atlas users created during the attempt (`*_app_v2`) are not used and should be deleted.
- Lesson for next time: change one site at a time, and update Vercel straight after the password change.

## 2026-12-12: Supabase turned off and deleted

- Asked for by the lead. Checked first: no live page reads or writes Supabase, no stored record links to Supabase, and none of the three projects had any files in Supabase Storage. Admin sign-in was tested on all three live sites.
- Final backups taken (read-only `pg_dump`, schemas `public`, `auth` and `storage`, certificate verified) and kept outside the project in the private backups folder, each with its size and SHA-256 recorded. Restore test into a throwaway database passed for all three (accounts, profiles and courses counted: Baazex 16/16/11, SigmaFX 4/4/11, Niskam 29/29/11).
- Pausing was not possible: the organisation was on the Pro plan, and moving it to Free was refused because of Supabase's limit of two free projects per owner. With the user's go-ahead, the three Supabase projects were deleted by the user, one at a time (SigmaFX, Niskam, Baazex). After each deletion the live site was checked: data health OK, catalogue served, sign-in answering normally, admin pages working.
- The Supabase subscription was then cancelled and the payment card removed by the user.
- The extra Atlas users (`*_app_v2`) mentioned above were never created, so nothing needed deleting.
- Still to do (separate approval): remove the old Supabase settings from Vercel and the unused Supabase code from the three academies.
