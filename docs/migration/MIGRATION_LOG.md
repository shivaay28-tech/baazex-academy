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
