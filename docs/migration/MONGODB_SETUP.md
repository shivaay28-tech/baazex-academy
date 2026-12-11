# MongoDB Setup Guide

How to create the MongoDB databases for the academies and connect the app to them securely. Nothing in this guide deletes or changes Supabase.

## 1. Create the Atlas project and clusters

1. Sign in at [cloud.mongodb.com](https://cloud.mongodb.com) and create an **Organization** (e.g. "Baazex") and a **Project** (e.g. "Academies").
2. Create a **staging** cluster: tier **M0 (free)** or **Flex**. Choose **AWS, us-east-1 (N. Virginia)**, the region closest to Vercel's default function region.
3. Later, after the plan is tested: create the **production** cluster. **M10** is recommended (point-in-time restore); Flex is the budget option. Same region.
4. Production cluster settings:
   - **Backup:** turn on Cloud Backup and **Continuous Cloud Backup** (point-in-time restore).
   - **Termination protection:** on.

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
| `MONGODB_MAX_POOL_SIZE` | `10` (optional) | Same |
| `MONGODB_MONITOR` | `0` or `1` (optional; logs slow or failed database commands) | Same |

For local development, put the same variables in `.env.local` (Git already ignores it) and point them at the **staging** cluster or a local Docker database, never production.

The app **refuses to start the database connection** if the string doesn't use TLS (`mongodb+srv://` or `tls=true`). The only exception is a database on your own machine during development.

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
