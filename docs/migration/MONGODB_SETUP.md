# MongoDB Setup Guide

How to create the MongoDB databases for the academies and connect the app to them securely. Nothing in this guide deletes or changes Supabase.

## 1. Create the Atlas projects and free clusters

**Decision (2026-12-11): use the free Atlas tier.** Atlas allows **one free cluster per project**, so each academy gets its **own Atlas project** with its own free cluster. This also keeps academies fully separate.

1. Sign in at [cloud.mongodb.com](https://cloud.mongodb.com) and create an **Organization** (e.g. "Baazex").
2. For each academy, create a **Project** (e.g. "Trading King") and in it a **Free** cluster. Choose **AWS, us-east-1 (N. Virginia)**, the region closest to Vercel's default function region.
3. For testing, create one more project ("Staging") with its own free cluster.

### Limits of the free tier, and how we handle them

| Limit | What it means | How we handle it |
| --- | --- | --- |
| **No dependable automatic backups** | If data were lost in Atlas, Atlas could not bring it back | **Our own daily backups** with `npm run db:backup` (section 9), checked and test-restored |
| **512 MB of storage** per cluster | Enough for thousands of students; an academy that outgrows it must upgrade | The inventory (Phase 4) shows each academy's size; check storage in Atlas monthly. Atlas stops writes when full, so watch the alert |
| **About 100 operations per second** | Fine for a small academy; very busy moments may slow down | Watch response times after go-live; upgrade the busiest academy if needed |
| **500 connections** | Many Vercel servers at once could use them up | Set `MONGODB_MAX_POOL_SIZE=3` on free clusters |
| **May pause after 30+ days without activity** | Only a risk for an academy with no visitors | Live academies are used every day; the staging cluster may pause, and can be resumed in Atlas |
| **No uptime guarantee (SLA)** | Rare outages are possible | Supabase stays as a fallback during the waiting period (`ROLLBACK_GUIDE.md`) |

Upgrading an academy later (to Flex or M10) is done in Atlas in a few clicks, without moving data.

## 2. Database users (least privilege)

Create **one user per academy and per environment**. Each user may read and write **only its own database**.

Atlas → Database Access → Add New Database User:
- Authentication: **Password**. Use "Autogenerate Secure Password" and store it in your password manager.
- Database User Privileges → **Specific Privileges** → `readWrite` on database `<academy_db>` only.
- Do **not** use "Atlas admin" or "Read and write to any database" for the app.

Suggested database names (letters, numbers, `_` and `-` only):

| Academy | Database name |
| --- | --- |
| Baazex Academy | `baazex` |
| Trading King Academy | `trading_king` |
| NextGen FX Academy | `nextgen_fx` |
| Trade Rise Academy | `trade_rise` |
| TradesX Academy | `tradesx` |
| FX Nova Academy | `fx_nova` |
| Sigma FX Academy | `sigma_fx` |

For staging, use the same names on the staging cluster with separate users and passwords.

A separate **migration user** (`readWrite` on the target database) is used only while migrating, and is deleted afterwards.

## 3. Network access

Atlas → Network Access:
- Vercel functions don't have fixed IP addresses on standard plans, so Atlas must allow `0.0.0.0/0`. This is safe only because every connection still needs the user's password and TLS. Use long generated passwords.
- If you upgrade to Vercel's **Secure Compute** (fixed IPs) or use Atlas **Private Endpoints**, replace `0.0.0.0/0` with those addresses.
- For running the migration from your own computer, add **your current IP** temporarily and remove it afterwards.

## 4. Environment variables

The connection string is **server-only**. Never give it a `VITE_` prefix, because anything starting with `VITE_` is published to every visitor's browser.

| Variable | Example | Where |
| --- | --- | --- |
| `MONGODB_URI` | `mongodb+srv://<user>:<password>@<cluster-host>/?retryWrites=true&w=majority` | Vercel → Project → Settings → Environment Variables. **Production** gets the production cluster; **Preview** and **Development** get staging |
| `MONGODB_DB_NAME` | `trading_king` | Same |
| `MONGODB_MAX_POOL_SIZE` | `3` on free clusters (default `10`) | Same |
| `MONGODB_MONITOR` | `0` or `1` (optional; logs slow or failed database commands) | Same |

### Login variables (only when logins move to MongoDB)

All of these are **server-only** except `VITE_AUTH_BACKEND`, which is just an on/off switch.

| Variable | Example | What it is |
| --- | --- | --- |
| `AUTH_BACKEND` | `mongodb` | Turns on MongoDB logins on the server. Needs `DATA_BACKEND=mongodb` too |
| `VITE_AUTH_BACKEND` | `mongodb` | Same switch for the website. Must match `AUTH_BACKEND` |
| `AUTH_JWT_SECRET` | a long random value (at least 32 characters; 48+ recommended) | Signs the one-hour sign-in pass. **Different for every academy.** Changing it signs everyone out |
| `AUTH_SITE_URL` | `https://academy.example.com` | The academy's own address. Links in emails always use this, never an address taken from the request |
| `AUTH_EMAIL_CONFIRMATION` | **`off`** for Baazex, SigmaFX and Niskam | Whether new students must click an email link before signing in. The live sites don't ask for this (checked 2026-12-11: no confirmation email was ever sent, and every account was confirmed at sign-up), and the lead decided to keep it that way |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | **leave empty** (lead's decision: no email service) | Only if an email service is added later. Without them, "Forgot password" tells students to contact the admin, who uses **Set password** on the Students page |
| `SMTP_SECURE` | `true` for port 465, otherwise leave empty | Encrypted connection from the start |
| `MAIL_FROM` | `Academy Name <no-reply@academy.example.com>` | The sender shown to students. The domain must be verified with the email provider |

To make a random secret on your computer: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`. Put it straight into Vercel or your private settings file. Never paste it into chat, documents or Git.

For local development, put the same variables in `.env.local` (Git already ignores it) and point them at the **staging** cluster or a local Docker database, never production.

The app **refuses to start the database connection** if the string doesn't use TLS (`mongodb+srv://` or `tls=true`). The only exception is a database on your own machine during development.

### If connecting from a Windows computer fails with `querySrv ECONNREFUSED`

Some Windows setups make Node.js ask a DNS server that doesn't answer the special lookup used by `mongodb+srv://` addresses. Windows itself can still find the servers. Fix, for your own computer only: in Atlas → Connect → Drivers, turn on **Legacy URI String** (the `mongodb://` form that lists the three servers), and use that in your private settings file. Add `tls=true` if it isn't there. Vercel doesn't have this problem and keeps the `mongodb+srv://` form.

## 5. Create the collections and indexes

With the environment variables set (in `.env.local` or the shell):

```
npm run db:setup
```

This creates every collection, its validation rules and its indexes. It's safe to run again and never deletes data. Run it once per academy database.

## 6. Check the connection

- Locally: `npm run dev`, then open `/api/data/health`. You should see `{"status":"ok", ...}`.
- On Vercel after deploying: `https://<academy-domain>/api/data/health`.

The health check only says up or down and how fast. It never shows configuration details.

## 7. Monitoring

- Atlas → Project → **Alerts**: turn on alerts for *Host is down*, *Replication lag*, *Connections above 80% of limit*, *Disk space above 80%*, and *Backup failed*. Send them to an email address the team watches.
- Vercel → Logs: database problems appear with the prefix `[mongo]` or `[data]`. Credentials are removed from all log messages automatically.

## 8. Running the tests locally

Requires Docker Desktop.

```
docker run -d --name baazex-mongo-test -p 127.0.0.1:27018:27017 mongo:8 --replSet rs0
docker exec baazex-mongo-test mongosh --eval "rs.initiate({_id:'rs0',members:[{_id:0,host:'127.0.0.1:27017'}]})"
set MONGODB_TEST_URI=mongodb://127.0.0.1:27018/?directConnection=true   (PowerShell: $env:MONGODB_TEST_URI="...")
npm run test:server
```

The tests create and drop their own temporary database.

## 9. Backups (required on the free tier)

The free tier has no dependable automatic backups, so we make our own. A backup is a copy of every record in the academy's database, saved as files with exact types (dates, money, numbers) and a checksum for each file.

```
npm run db:backup -- backup  --env-file <settings file> --backup-dir <backups folder>
npm run db:backup -- check   --backup <one backup folder>
npm run db:backup -- restore --env-file <settings file> --backup <one backup folder> --target-db <new empty database>
```

- **backup** reads every collection at one consistent moment and checks the result straight away.
- **check** proves a backup is complete and unchanged. Run it before relying on a backup.
- **restore** only writes into an **empty** database and refuses otherwise, so it can never overwrite live data. Afterwards it compares every record with the backup.
- The settings file and the backups folder must be **outside the project folder** (the tool refuses otherwise). Backups contain personal data: never put them in Git, chat or email.

**Schedule (decision needed):** run a backup **at least once a day** for each live academy, and keep the last 30 days. Options: Windows Task Scheduler on an always-on office computer, or a scheduled job on a server. Keep a second copy on a separate encrypted drive or private cloud storage.

**Restore test:** once a month, restore the latest backup into a new empty database (for example `<academy>_restore_test`), confirm it says "identical to the backup", then delete that test database.

To recover after a real loss: restore the latest backup into a new empty database, check it, then point the academy's `MONGODB_DB_NAME` to it (this needs approval).
