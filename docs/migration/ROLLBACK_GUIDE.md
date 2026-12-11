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
| **During the maintenance window**, before students are let back in | Easiest case. Nothing new was written to MongoDB. Do **step 1 (switch) and step 5 (reopen)** only. |
| **After students are back in** | Do **all the steps** in section 4, in order. |
| **After the agreed waiting period** (suggested: 30 days), with Supabase data already removed | Not possible with these steps. That's why Supabase data must not be removed until the owner confirms the move is final. |

## 4. Rollback steps (after students are back in)

Expected time: 20–40 minutes. Students should be told it's a short maintenance break.

The order matters: **first stop all saving everywhere, then copy, then reopen.** That way nothing a student does can fall between the two databases.

**Step 1: stop saving to Supabase, then switch back (stops saving to MongoDB)**
1. Freeze Supabase exactly as on go-live day (`DEPLOYMENT_GUIDE.md`, section 5b): turn off new sign-ups, save the current permissions, and remove write permission for students and visitors. Admins must not record deposits or create students until the end.
2. In **Vercel → the academy's project → Settings → Environment Variables → Production**, set `DATA_BACKEND` and `VITE_DATA_BACKEND` to empty (or delete them). Leave `MONGODB_URI` in place.
3. **Redeploy** the latest production deployment. A redeploy is needed because `VITE_` settings are built into the website.
4. From now on the MongoDB data API refuses every request except the health check, so nothing more is written to MongoDB. The site reads from Supabase, which can't be written to yet.

**Step 2: back up MongoDB.** Run `npm run db:backup -- backup --env-file <env> --backup-dir <backups>`. This is a safety copy of everything students did since the switch.

**Step 3: preview the copy back (writes nothing)**

```
npm run db:copy-back -- plan --env-file <env> --report-dir <reports>
```

This compares every MongoDB record with Supabase and lists, per table, how many records would be added, updated, left unchanged, or deleted. The details go to the reports folder, with record IDs only.

The tool **stops without writing anything** if it finds something it can't handle safely:
- a record missing from MongoDB that isn't explained by an admin deleting a course
- a field Supabase has no column for
- a student profile without a Supabase login account
- a Supabase record it can't read

If it stops, do not continue: the reports say exactly which records, so the cause can be fixed first.

**Step 4: copy back (⚠ Approval)**

```
npm run db:copy-back -- apply --env-file <env> --report-dir <reports> --confirm <academy database name> [--allow-deletions]
```

- `--confirm` must name the academy's database, so the wrong academy can't be changed by mistake.
- `--allow-deletions` is only needed if the plan shows deleted courses. It removes those courses, their quiz and their enrolments from Supabase, exactly as the admin did in MongoDB. Check the plan first.
- Everything is written in **one transaction**: either Supabase ends up matching MongoDB completely, or nothing changes.
- Only records that differ are written. Records that didn't change are left exactly as they were.
- Database triggers that would overwrite times (such as a course's "last updated") are paused for this one transaction and switched back on before it's saved.
- Straight afterwards, the tool **checks every record**, the same way the migration was checked, including money totals. It must say **"Check passed"**. If it doesn't, keep the academy frozen and investigate.

**Step 5: reopen**
1. Restore the Supabase permissions exactly as saved in step 1, and turn sign-ups back on.
2. Check (about 10 minutes):
   - Sign in as a test student and see the dashboard, enrolled courses and certificates.
   - Mark a lesson complete and check it appears in the Supabase table.
   - Sign in as an admin and check the students list and a deposit total.
3. Write what happened, when, and why in `MIGRATION_LOG.md`.

**One known difference:** the free AI question count for visitors who aren't signed in is kept only in MongoDB (Supabase never tracked it), so it starts again from zero after a rollback. Signed-in students' counts are copied back.

## 6. After a rollback

- Keep the MongoDB database as it is (don't delete it). It helps find what went wrong.
- Find and fix the cause on the migration branch and test it again on staging.
- Re-run the migration from the start for that academy before trying the switch again. The tool can safely be re-run.

## 6b. Logins after a rollback (only if logins had moved to MongoDB)

- The copy back also writes **login accounts** back to Supabase: new accounts, changed passwords and confirmed emails. Passwords are stored as the same kind of hash Supabase uses, so everyone keeps the password they have now.
- New accounts get the "email" sign-in record that Supabase needs.
- Everyone has to **sign in once more** after the rollback, because sign-in passes from MongoDB are not valid in Supabase.
- When switching back, also set `AUTH_BACKEND` and `VITE_AUTH_BACKEND` back to empty in Vercel.
- To check before go-live: Supabase must allow the tool to write its login table. This is checked in the staging rehearsal. If Supabase refuses, the tool changes nothing, because everything happens in one step.

## 7. What a rollback does **not** do

- It does not change anyone's password or sign anyone out.
- It does not touch other academies. Each academy is switched separately.
- It does not delete anything from MongoDB or Supabase.
