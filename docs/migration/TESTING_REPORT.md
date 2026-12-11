# Testing Report

Status: **in progress.** This report covers automated tests run so far, all against made-up data on a local machine. Nothing here has been tested against a real academy, real logins or a real Atlas cluster yet. Those rows say **Not tested** and must not be read as passed.

Last run: 2026-12-11 · Branch `feature/mongodb-database-migration`

## How to run

```
npm run test:server
```

Integration tests need two disposable local databases (Docker). Without them they are skipped, not passed.

| Variable | Example |
| --- | --- |
| `MONGODB_TEST_URI` | `mongodb://127.0.0.1:27018/?directConnection=true` (one-node replica set) |
| `MIGRATION_TEST_PG_URI` | `postgres://postgres:<local password>@127.0.0.1:54329/postgres` |

The Postgres test runs the real `supabase/schema.sql` on top of small stand-ins for Supabase's `auth` and `storage` schemas (`tests/fixtures/fake-supabase.sql`), filled with made-up records (`tests/fixtures/sample-data.sql`).

## Results: 78 of 78 passed, 0 skipped

Added since: quiz answers hidden from students until they submit (1 test); admin **Set password**: only admins can use it, old sign-ins stop, the new password works; "Forgot password" without an email service says to contact the admin (2 tests).

### MongoDB logins (`tests/server/login.test.ts`): 13 passed (added 11 December 2026)
Refused while the switch is off · sign-up needs the emailed link, then signs in and reaches the data API · links use the configured address and work once · only hashes of links and passwords are stored · same answer for an email that already has an account · wrong password and unknown email look the same · "stay signed in" token changes on every use and the old one is refused · sign-out stops both tokens at once · forged, altered, expired and unsigned passes refused · forgot password (same answer for unknown emails, single-use link, other devices signed out) · change password (checks the current one, keeps this device, signs out others) · a password hash copied from Supabase signs in without a new password · repeated guessing is slowed down · an admin-created student can sign in at once · with email confirmation off, sign-up signs in at once.

### Login copy (in `migration.test.ts` and `copyback.test.ts`)
Login accounts copied with their exact password hash; Supabase-internal values not copied; accounts using phone, Google or a ban are reported and not copied · copy back writes new accounts and changed passwords to Supabase's login table, adds the sign-in record Supabase needs, and leaves Supabase-only columns untouched.

### Database connection (`tests/server/db.test.ts`): 14 passed
TLS required outside local development · bad settings rejected · passwords removed from messages · health check · schema setup is safe to repeat · validation rejects bad documents · exact money values · unique rules · transactions · outage returns a clean 503 without connection details · fail-fast after an outage.

### Data API and security fixes (`tests/server/data-api.test.ts`): 22 passed
| Area | Checked |
| --- | --- |
| Switch | Data API refuses requests while `DATA_BACKEND` is not `mongodb` |
| Login | Invalid or missing token rejected; profile created from sign-up details on first visit; an expired login still sees the public catalogue |
| Profiles | Students cannot change their role, plan or credit; admins can |
| Admin-only | Student list, course editing and credit changes return 403 for students |
| Catalogue | Drafts visible to admins only |
| Injection | `{"$ne": null}` as an id → 400; `$`-keys inside lesson JSON → 400 |
| Enrol / save | Idempotent, one activity entry, unknown course → 404 |
| **Quiz fix** | A submitted score of 100 is ignored; the server's mark is stored |
| **Certificate fix** | Issued only after all lessons and a pass; never twice; unknown lesson → 404 |
| Notes | One per student per lesson; Unicode preserved |
| Progress scope | Students see only their own; admins see all |
| Deposits | Admin-only; credit added once; duplicate reference refused without double credit; amount stored exactly |
| Course delete | Quiz and enrollments removed with it |
| Catalogue seed | Admin-only; never touches a non-empty catalogue |
| **AI limit fix** | Signed-in user stopped at the limit and the AI is not called; question refunded when the AI fails; guests limited per hashed address; the address is not stored |
| **AI key fix** | The academy key is never sent to a browser-supplied address; still used for the academy's own address |
| App constant | Server free-question count matches the app's `FREE_QUESTIONS` |

### Migration tool (`tests/server/migration.test.ts`): 14 passed
| Area | Checked |
| --- | --- |
| Conversion | Milliseconds kept and extra digits reported; numbers that would change are refused; checksums ignore key order |
| Inventory | Counts, schema differences, account without profile, duplicate Baazex IDs, Storage objects, progress for a deleted course, deposit total |
| Dry run | Writes nothing, including no checkpoint |
| Interruption | Run stopped part-way and resumed: no duplicates, nothing missing |
| Verification | Every record matches field by field; deposit totals equal (USD 12,345,779.24) |
| Exact values | Accented, Hindi and emoji text; null vs empty; JSON; `1.50` hours; `100.10` USD; timestamps |
| Re-run | Second run inserts and updates nothing |
| Changes after copy | Edit, insert and delete in Supabase detected; edit reported as a conflict, not overwritten; synced with `--update-changed` / `--delete-extras`; verification passes again |
| Tampering | A changed MongoDB value is detected |
| Unsafe record | Reported in `failed.jsonl` and in verification, never skipped |
| Unknown column | Table stopped instead of losing the column |
| Read-only | A write through the migration connection is refused by Postgres |

The command-line tool was also run by hand (inventory → migrate → verify, verification passed), and it refused a report folder inside the project.

### Backup tool (`tests/server/backup.test.ts`): 4 passed
| Area | Checked |
| --- | --- |
| Complete | Every collection backed up with the right count, including an empty one and 1,203 records in batches |
| Exact | After restore, every record identical; money, dates, large integers, whole-number decimals, Unicode, nulls and empty text kept exactly |
| Safe | Refuses to restore into a database that holds data; nothing written |
| Damage found | A changed file, a shortened file and a missing manifest are all detected, and a damaged backup is not restored |

Also run by hand on the local test database: backup (one consistent moment) → check → restore into an empty database: 56 records, identical. Restoring over the live test database was refused.

### Copy back for rollback (`tests/server/copyback.test.ts`): 6 passed
Starts from a clean migration, then simulates activity in MongoDB after the switch: a new student, profile changes, enrolments, lessons, notes, a quiz, a certificate, a deposit, a course edit and a course deletion.

| Area | Checked |
| --- | --- |
| Plan | Shows the right number of inserts, updates and deletions; writes nothing |
| Deletions | Not done without `--allow-deletions`; nothing written |
| Unexplained missing record | Stops; nothing written |
| No login account / extra field | Stops; nothing written |
| Apply | Afterwards the full record-by-record check passes, money totals equal; a course's edit time is kept (not replaced by a trigger); triggers are switched back on; unchanged records keep their exact original timestamps |
| Repeat | A second run finds nothing left to do |

Also run by hand in plan mode against the local setup: it correctly stopped (the local Supabase has no data tables) and wrote nothing.

## Other checks

| Check | Result |
| --- | --- |
| Type check (app + server + scripts + tests) | Passed |
| Production build | Passed |
| MongoDB code or settings in the browser bundle | None found |
| Lint | 3 warnings, all pre-existing, in files not changed by this work |

## Manual browser test on a local machine (11 December 2026)

Setup: the app running on the tester's computer with the MongoDB switch on, a local MongoDB (replica set in Docker), and a local Supabase for logins only. Made-up accounts only. Checked by a person in the browser and in MongoDB Compass.

| Check | Result |
| --- | --- |
| Student and admin sign in | Passed |
| Self sign-up ("Create your account"): new user appears in `users` | Passed |
| Admin creates a student; that student can sign in | Passed |
| Enrol in a course: record in `enrollments` | Passed |
| Mark lessons complete: records in `lessonProgress` | Passed |
| Take a quiz: score saved in `quizAttempts` | Passed |
| Certificate issued only after the last lesson and a pass; no duplicate on a second pass | Passed |
| Admin students page lists everyone | Passed |
| Admin adds bonus questions: student total goes up | Passed |
| AI Engine question counted on the server (`questionsUsed` 0 to 1) | Passed |

Not checked by hand yet: notes, profile edits, password reset email, deposits page, the 6th AI question being blocked (covered by automated tests).

## Not tested yet

| Item | Needs |
| --- | --- |
| Real academy data (inventory, migration, verification) | Supabase connection string (blocker 3) |
| Atlas connection (TLS, user permissions, network rules) | Atlas staging cluster (blocker 4) |
| App in a browser against Atlas and a real (staging) Supabase project. The local run above used local copies of both | A staging Supabase project for logins, plus Atlas staging |
| AI chat on Vercel's Node runtime (moved from Edge), including streamed replies | A Vercel Preview deployment |
| `/api/data/*` routing through `vercel.json` on Vercel | A Vercel Preview deployment |
| Performance before and after | Phase 11 |
| Supabase backup and restore test (real data) | Phase 4, blocker 3 |
