# Data Verification Report

This report records how each academy's data was checked after copying from Supabase to MongoDB. It contains counts and totals only: no names, emails or other personal data. Detailed reports (record IDs and field names only) are kept outside the project, in the private reports folder.

**How the check works:** the tool reads every Supabase record through a read-only connection, converts it exactly as the migration does, and compares it with the matching MongoDB record field by field, using checksums. It reports records that are missing, duplicated, different, or present in MongoDB but not in Supabase, plus records that could not be converted. Money totals are added up with exact decimal arithmetic.

---

## Baazex Academy: practice copy into Atlas staging (11 December 2026)

Target: free Atlas staging cluster, database `baazex` (separate from the made-up test data). This was a **practice copy**. The live website still runs on Supabase, and Supabase was only read.

Before copying: a full Supabase backup was taken and restore-tested (all 13 tables identical; see `MIGRATION_LOG.md`).

| Source Table | MongoDB Collection | Source Records | Migrated Records | Missing | Duplicates | Mismatches | Not in source | Unconvertible | Status |
|---|---|---|---|---|---|---|---|---|---|
| profiles | users | 16 | 16 | 0 | 0 | 0 | 0 | 0 | PASS |
| categories | categories | 8 | 8 | 0 | 0 | 0 | 0 | 0 | PASS |
| courses | courses | 11 | 11 | 0 | 0 | 0 | 0 | 0 | PASS |
| quizzes | quizzes | 11 | 11 | 0 | 0 | 0 | 0 | 0 | PASS |
| enrollments | enrollments | 8 | 8 | 0 | 0 | 0 | 0 | 0 | PASS |
| lesson_progress | lessonProgress | 3 | 3 | 0 | 0 | 0 | 0 | 0 | PASS |
| lesson_notes | lessonNotes | 4 | 4 | 0 | 0 | 0 | 0 | 0 | PASS |
| quiz_attempts | quizAttempts | 0 | 0 | 0 | 0 | 0 | 0 | 0 | PASS |
| certificates | certificates | 0 | 0 | 0 | 0 | 0 | 0 | 0 | PASS |
| activity | activity | 11 | 11 | 0 | 0 | 0 | 0 | 0 | PASS |
| deposits | deposits | 5 | 5 | 0 | 0 | 0 | 0 | 0 | PASS |

**Deposit totals (USD):** Supabase 257, MongoDB 257.

**Login accounts:** 16 in Supabase Auth, every one with a profile. Logins stay in Supabase, so they were not copied.

**Timestamp precision:** 43 timestamps had digits finer than a millisecond (profiles created 16, courses created and updated 22, deposits created 5). MongoDB stores milliseconds. The exact originals are in the Supabase backup and listed in the private `precision.jsonl` report. Whether this is acceptable is still an open decision (see `MIGRATION_PLAN.md`, section 7, item 6).

**Result:** practice copy **verified, with zero data loss** at the millisecond level. This is not the final migration. The final copy happens during the maintenance window and is checked again the same way (`DEPLOYMENT_GUIDE.md`, section 5).

## Baazex Academy: login accounts, read-only trial (11 December 2026)

| Supabase table | MongoDB collection | Accounts read | Could be copied | Refused | Written |
| --- | --- | --- | --- | --- | --- |
| auth.users | authUsers | 16 | 16 | 0 | 0 (trial only) |

- Every account uses email and password. None uses a phone, Google or single sign-on, and none is banned or deleted.
- 61 timestamps (created, updated, email confirmed, last sign-in) have digits below a millisecond. They are kept to the millisecond, as with the other tables.
- **This is not yet a verified copy.** The real copy and its field-by-field check are the next step.

## Baazex Academy: login accounts copied and verified (11 December 2026)

Approved by the user. The practice database in Atlas staging was backed up first (backup checked).

| Supabase table | MongoDB collection | Supabase | MongoDB | Missing | Duplicates | Mismatches | Extras | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| auth.users | authUsers | 16 | 16 | 0 | 0 | 0 | 0 | **PASS** |

- The full check of all 12 tables was run again afterwards, and every table passed.
- Independent cross-check:
  - all 16 accounts have a student profile with the same ID and email
  - no profile is without an account
  - all 16 password hashes are intact bcrypt hashes, identical to Supabase
  - all 16 emails are confirmed
- Supabase was only read.

## SigmaFX Academy: practice copy into Atlas staging (11 December 2026)

Source: SigmaFX Academy Supabase (read-only). Target: practice database `sigma_fx` on the Atlas staging cluster. The Supabase backup was restore-tested beforehand (all 13 tables identical).

| Supabase table | MongoDB collection | Supabase | MongoDB | Missing | Duplicates | Mismatches | Extras | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| auth.users | authUsers | 4 | 4 | 0 | 0 | 0 | 0 | PASS |
| profiles | users | 4 | 4 | 0 | 0 | 0 | 0 | PASS |
| categories | categories | 8 | 8 | 0 | 0 | 0 | 0 | PASS |
| courses | courses | 11 | 11 | 0 | 0 | 0 | 0 | PASS |
| quizzes | quizzes | 11 | 11 | 0 | 0 | 0 | 0 | PASS |
| enrollments | enrollments | 2 | 2 | 0 | 0 | 0 | 0 | PASS |
| lesson_progress | lessonProgress | 3 | 3 | 0 | 0 | 0 | 0 | PASS |
| lesson_notes | lessonNotes | 3 | 3 | 0 | 0 | 0 | 0 | PASS |
| quiz_attempts | quizAttempts | 0 | 0 | 0 | 0 | 0 | 0 | PASS |
| certificates | certificates | 0 | 0 | 0 | 0 | 0 | 0 | PASS |
| activity | activity | 5 | 5 | 0 | 0 | 0 | 0 | PASS |
| deposits | deposits | 0 | 0 | 0 | 0 | 0 | 0 | PASS |

- Dry run first: 51 records, 0 conflicts, 0 failed. Then the copy: the same counts.
- 40 timestamps had digits below a millisecond (login and course dates). They are kept to the millisecond, as for Baazex.
