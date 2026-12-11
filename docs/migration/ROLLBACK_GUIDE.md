# Rollback Guide (how to undo the switch)

This guide explains how to put an academy back on Supabase if something goes wrong after it has been switched to MongoDB. It is written so a non-technical person can follow the decisions, and a developer can follow the steps.

**The most important rule:** after the switch, new student activity (enrolments, lessons, quiz results, certificates, deposits, AI usage) is saved **only in MongoDB**. Switching back without first copying that activity to Supabase would **lose it**. So a rollback has two parts: *copy new data back*, then *switch*.

---

## 1. Why rolling back is possible at all

- **Supabase is never changed or deleted by the migration.** The migration tool only reads from Supabase, and Supabase rejects any write through the tool's connection (tested).
- **Logins never move.** Supabase still handles sign-in before and after the switch, so nobody's password or session is affected by a rollback.
- **The app code supports both databases.** Which one an academy uses is controlled by two settings, not by different code.
- **A full Supabase backup** is taken and test-restored before the switch (Phase 4). It is the last line of defence.
- **Daily MongoDB backups** (our own tool, because the free Atlas tier has none) can rebuild the MongoDB data into a new, empty database if it is ever damaged, without switching back to Supabase. See `MONGODB_SETUP.md`, section 9.
- **Git:** the code before the migration is commit `af79f1c` on `main`. Nothing on the migration branch reaches `main` without approval.

## 2. When to roll back

Roll back if any of these happen after the switch and cannot be fixed quickly (within about an hour):

- Students can't sign in, enrol, open lessons or take quizzes.
- Data looks wrong or missing (for example courses, progress or certificates not showing).
- Deposits or AI question credits are wrong.
- The data API is down or very slow (`/api/data/health` not showing `ok`).

Small problems that don't affect data (a typo, a slow page) should be fixed forward, not rolled back.

**Who decides:** the owner (or someone they name) approves every rollback, the same way they approve the switch.

## 3. Rollback timeline

| When the problem is found | What to do |
| --- | --- |
| **During the maintenance window**, before students are let back in | Easiest case. Nothing new was written to MongoDB. Do **Part B only** (switch back). |
| **After students are back in** | Do **Part A** (copy new data back to Supabase), then **Part B**. |
| **After the agreed waiting period** (suggested: 30 days), with Supabase data already removed | Not possible with these steps. That's why Supabase data must not be removed until the owner confirms the move is final. |

## 4. Part A: copy new data back to Supabase

**Honest status: the "copy back" tool has not been built yet.** The migration tool copies Supabase → MongoDB only. Before the first academy goes live, a reverse tool must be built and tested on made-up data, the same way the migration tool was. This is a **go-live requirement** (see `DEPLOYMENT_GUIDE.md`).

What it must do:

1. Put the academy in maintenance (read-only) mode first, so nothing new is written while copying.
2. Find every MongoDB record created or changed **after the switch time** (recorded in `MIGRATION_LOG.md` for each academy).
3. Write those records into the matching Supabase tables, using the same IDs, so nothing is duplicated:
   - users → `profiles` (only the fields that can change: name, mobile, country, avatar, preferences, plan, bonus and used questions)
   - enrollments, lessonProgress, lessonNotes, quizAttempts, certificates, activity, deposits → their tables
   - courses, categories, quizzes → their tables (if admins edited the catalogue)
4. Check record counts and money totals match before switching back.
5. Save a report outside the project folder, with IDs only, no personal data.

Student accounts created after the switch are already in Supabase's login system, because sign-up always goes through Supabase. Only their profile details need copying.

## 5. Part B: switch the academy back to Supabase

1. In **Vercel → the academy's project → Settings → Environment Variables**, for **Production**:
   - set `DATA_BACKEND` to empty (or delete it)
   - set `VITE_DATA_BACKEND` to empty (or delete it)
2. **Redeploy** the latest production deployment. A redeploy is needed because `VITE_` settings are built into the website.
3. Leave `MONGODB_URI` in place. While the two settings above are empty, the MongoDB data API refuses every request except the health check, so nothing more can be written to MongoDB.
4. If maintenance mode was used to freeze Supabase writes, undo it (see `DEPLOYMENT_GUIDE.md`, section 5).
5. Check (about 10 minutes):
   - Sign in as a test student and see the dashboard, enrolled courses and certificates.
   - Mark a lesson complete and check it appears in the Supabase table.
   - Sign in as an admin and check the students list and a deposit total.
6. Write what happened, when, and why in `MIGRATION_LOG.md`.

**Time needed for Part B:** about 5–10 minutes, plus the redeploy.

## 6. After a rollback

- Keep the MongoDB database as it is (don't delete it). It helps find what went wrong.
- Find and fix the cause on the migration branch and test it again on staging.
- Re-run the migration from the start for that academy before trying the switch again. The tool can safely be re-run.

## 7. What a rollback does **not** do

- It does not change anyone's password or sign anyone out.
- It does not touch other academies. Each academy is switched separately.
- It does not delete anything from MongoDB or Supabase.
