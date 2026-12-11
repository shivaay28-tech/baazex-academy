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

## Results: 50 of 50 passed, 0 skipped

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

## Other checks

| Check | Result |
| --- | --- |
| Type check (app + server + scripts + tests) | Passed |
| Production build | Passed |
| MongoDB code or settings in the browser bundle | None found |
| Lint | 3 warnings, all pre-existing, in files not changed by this work |

## Not tested yet

| Item | Needs |
| --- | --- |
| Real academy data (inventory, migration, verification) | Supabase connection string (blocker 3) |
| Atlas connection (TLS, user permissions, network rules) | Atlas staging cluster (blocker 4) |
| App in a browser with MongoDB on: sign in, register, reset password, dashboard, enrol, lessons, notes, quiz, certificate, profile, admin pages, AI Engine, deposits | A staging Supabase project for logins, plus Atlas staging |
| AI chat on Vercel's Node runtime (moved from Edge), including streamed replies | A Vercel Preview deployment |
| `/api/data/*` routing through `vercel.json` on Vercel | A Vercel Preview deployment |
| Performance before and after | Phase 11 |
| Backup restore | Phase 4 |
