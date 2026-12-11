# Deployment Guide (how to move one academy to MongoDB)

This guide describes how to move **one academy** from Supabase to MongoDB, safely and with no data loss. Repeat it for each academy, one at a time, starting with a small pilot academy.

Nothing in this guide may be started without the owner's approval. Every step marked **⚠ Approval** needs a separate "yes" at the time.

No passwords, keys or connection strings belong in this document, in chat, or in Git. They live only in Vercel settings, the Atlas website, a password manager, or a private file **outside** the project folder (for example `D:\baazex-migration-secrets\`).

---

## 1. Before you start: go-live requirements

All of these must be ticked before the first academy is switched.

**Decisions**
- [x] The lead approved **MongoDB Atlas, free tier** (2026-12-11). One Atlas project and free cluster per academy (see `MONGODB_SETUP.md`).
- [ ] **Daily backups** are scheduled for the academy, and one backup has been restored successfully as a test (see `MONGODB_SETUP.md`, section 9).
- [ ] The **pilot academy** is chosen.
- [x] Decisions made by the lead (2026-12-11):
  - quiz answers hidden until a quiz is submitted (R1, built)
  - guest AI limit kept at 5 per network address (R3)
  - timestamps kept to the millisecond
  - no confirm-email step, as on the live sites
  - production region in Asia
  - daily backups run on the office computer
  - the "pentest" admin account on Baazex is kept

**Work still to be done**
- [x] The **"copy back" tool** for rollbacks is built and tested on made-up data (`npm run db:copy-back`, see `ROLLBACK_GUIDE.md`, section 4).
- [ ] The copy back has been rehearsed once on the staging setup.
- [ ] A **Vercel Preview** deployment of the migration branch has been tested: the AI Engine (which now runs on a different Vercel server type) and the `/api/data/...` routing.
- [ ] A **staging** run (section 3) has passed for the pilot academy.

**Logins (moving to MongoDB, approved by the lead on 2026-12-11)**
- [x] MongoDB login built and tested locally (sign-up, email confirmation, sign-in, sign-out, forgot/reset/change password, admin-created students).
- [x] **No email service** (lead's decision, 2026-12-11). "Forgot password" tells students to contact the academy admin. The admin uses **Set password** on the admin Students page: the student is signed out everywhere, and the admin passes on the new password privately. Leave the `SMTP_...` and `MAIL_FROM` settings empty. An email service can be added later without code changes.
- [ ] Students told in the announcement: **sign in once more after the window, with the same password.**
- [x] Copy back of login accounts rehearsed against a **local** Supabase with the real Supabase login service (11 December 2026): all 17 steps passed after one fix.
- [ ] The same rehearsal against a **hosted** staging Supabase project. This checks that hosted Supabase lets the tool write its login table.

**Setup**
- [ ] Atlas staging and production clusters, users and alerts are set up as in `MONGODB_SETUP.md`.
- [ ] The academy's Supabase plan is checked (free plans pause after a week without activity).
- [ ] Vercel Firewall rate limits are added for `/api/` (see `SECURITY_REVIEW.md`, R2).

## 2. Files you'll need (kept outside the project)

| File | Contains | Example location |
| --- | --- | --- |
| Migration settings file | `SUPABASE_DB_URL`, `SUPABASE_DB_CA_FILE`, `MONGODB_URI`, `MONGODB_DB_NAME` | `D:\baazex-migration-secrets\<academy>.env` |
| Supabase certificate | Downloaded from Supabase → Project Settings → Database → SSL | `D:\baazex-migration-secrets\<academy>-ca.crt` |
| Reports folder | Migration and verification reports (IDs only) | `D:\baazex-migration-reports\<academy>\` |
| Backups folder | Supabase backup files (contain personal data) | `D:\baazex-migration-backups\<academy>\` |

The migration tool refuses to run if the settings file or the reports folder is inside the project folder, so they can't be committed by mistake.

In the commands below, `<env>` means the settings file and `<reports>` the reports folder.

## 3. Rehearsal on staging (days before go-live)

Point the settings file's `MONGODB_URI` at the **staging** cluster.

1. **Backup** Supabase (Phase 4) and test-restore it into a private, local copy. Don't continue if the restore fails.
2. **Create the collections:** `npm run db:setup`, with the staging settings.
3. **Count and check:** `npm run db:migrate -- inventory --env-file <env> --report-dir <reports>`. Read the report; fix or explain anything flagged (accounts without profiles, duplicates, records pointing to deleted courses).
4. **Practice run:** `npm run db:migrate -- migrate --dry-run --env-file <env> --report-dir <reports>`. Nothing is written.
5. **Copy:** `npm run db:migrate -- migrate --env-file <env> --report-dir <reports>`
6. **Check every record:** `npm run db:migrate -- verify --env-file <env> --report-dir <reports>`. The result must show **0 missing, 0 duplicates, 0 mismatches, 0 failed**, and equal money totals.
7. **Test the app** on a Vercel Preview deployment connected to staging: sign in, enrol, lessons, notes, quiz, certificate, profile, admin pages, deposits, AI Engine.
8. **Time it.** Note how long steps 5 and 6 took, to plan the maintenance window.

## 4. Copy to production in advance (day before, ⚠ Approval)

Point the settings file at the **production** cluster and repeat steps 2–6 of section 3. The academy keeps running on Supabase during this. Doing the big copy in advance keeps the maintenance window short.

## 5. Go-live day: the maintenance window (⚠ Approval)

Suggested time: the academy's quietest hour. Expected length: 15–30 minutes.

**a. Announce** the window to students in advance (for example the day before).

**b. Freeze Supabase** so nothing new is written while the final copy runs:
1. Supabase → Authentication → turn off **Allow new users to sign up**.
2. Supabase → SQL Editor: first **save the current permissions** (copy the result to the reports folder):
   ```sql
   select grantee, table_name, privilege_type
   from information_schema.role_table_grants
   where table_schema = 'public' and grantee in ('anon', 'authenticated')
   order by 1, 2, 3;
   ```
3. Then stop students and visitors from saving:
   ```sql
   revoke insert, update, delete on all tables in schema public from anon, authenticated;
   ```
   This changes no data and can be undone (step e). Students can still sign in and read; saving shows an error until the window ends.
4. Admins must **not** record deposits or create students during the window.
5. Ask admins and staff not to change passwords during the window. Supabase can't block password changes with the steps above. A change made before the final check (step c.4) is copied. A change made after it is lost: that person signs in with their old password or uses "Forgot password".

**c. Final copy and check:**
1. Back up the copy made the day before: `npm run db:backup -- backup --env-file <env> --backup-dir <backups>`.
2. `npm run db:migrate -- migrate --update-changed --env-file <env> --report-dir <reports>` (copies anything that changed since the day before)
3. `npm run db:migrate -- verify --delete-extras --env-file <env> --report-dir <reports>` (removes MongoDB records that were deleted in Supabase since then)
4. `npm run db:migrate -- verify --env-file <env> --report-dir <reports>` must show **all zeros** and equal money totals.

**Do not continue if the check is not clean.** Undo the freeze (step e) and investigate. Nothing has changed for students.

**d. Switch** (⚠ Approval):
1. Vercel → the academy's project → Settings → Environment Variables → **Production**:
   - `MONGODB_URI` = production connection string for this academy's user
   - `MONGODB_DB_NAME` = the academy's database name
   - `ENGINE_USAGE_SALT` = a long random value
   - `MONGODB_MAX_POOL_SIZE` = `3` (free tier)
   - `DATA_BACKEND` = `mongodb`
   - `VITE_DATA_BACKEND` = `mongodb`
   - For MongoDB logins (if switching logins in this window): `AUTH_BACKEND` = `mongodb`, `VITE_AUTH_BACKEND` = `mongodb`, `AUTH_JWT_SECRET`, `AUTH_SITE_URL`, and the `SMTP_...` and `MAIL_FROM` settings. Logins can also be switched in a later window. The copy keeps `authUsers` up to date either way.
2. Deploy the approved code to production. The migration branch must be merged into `main` first, which needs separate approval.
3. Open `https://<academy-domain>/api/data/health` and check it shows `"status":"ok"`.
4. Write the exact switch time in `MIGRATION_LOG.md`. The rollback needs it.

**e. Reopen:**
1. Restore the Supabase permissions exactly as saved in step b.2 (usually `grant insert, update, delete on all tables in schema public to anon, authenticated;`, but only if that's what the saved list shows). Supabase is still the fallback, so keeping its permissions as they were matters.
2. Turn **Allow new users to sign up** back on.
3. **Smoke test** with a test student and an admin: sign in (with MongoDB logins: also "Forgot password?" and check the email arrives), enrol, mark a lesson complete, take a quiz, check the admin students list, ask the AI Engine one question. Check the records appear in MongoDB.

## 6. After go-live

- **Backups:** the first scheduled daily backup runs that night; check it the next morning with `npm run db:backup -- check`.
- **First 24 hours:** watch Vercel logs (lines starting `[mongo]` or `[data]`) and Atlas alerts. If something serious happens, follow `ROLLBACK_GUIDE.md`.
- **First week:** compare the number of new enrolments, quiz attempts and deposits with a normal week.
- **Clean-up:** delete the migration database user and remove your computer's address from Atlas Network Access.
- **Waiting period (suggested 30 days):** keep Supabase data untouched. Removing it, or turning off the Supabase database, needs **separate approval** later. Supabase Auth stays in use for logins.

## 7. Next academy

Repeat sections 3–6 for each remaining academy, one at a time, after the pilot has run smoothly for at least a week.
