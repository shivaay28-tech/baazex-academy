# Security Review

Status: **review of the code on the migration branch, 11 December 2026.** It covers the new MongoDB data layer, the security fixes made during the migration, and the risks that remain. It has not been checked against a live Atlas cluster or a live Vercel deployment yet (see "Not reviewed yet" at the end).

This document contains no passwords, keys, connection strings or personal data.

---

## 1. How the app is protected after the move

| Layer | What protects it |
| --- | --- |
| **Who is calling** | Every data request must carry the user's Supabase login token. The server checks it with Supabase before doing anything. Visitors who aren't signed in can only read the published course catalogue. |
| **What they may do** | The user's role (student or admin) is read **from the database on every request**, never from the browser. Students can only read and change their own records; only admins can see other users or edit courses. |
| **Which fields they may change** | Students can only edit safe profile fields (name, mobile, country, avatar, email preferences). Role, plan, bonus questions and used questions can only be changed by an admin or by the server itself. |
| **Database access** | The browser never talks to MongoDB. The connection string lives only on the server and is never given a `VITE_` prefix. A check of the built website confirmed it contains no MongoDB code or address. |
| **Connection security** | The app refuses to connect to MongoDB without encryption (TLS), except to a database on the developer's own computer. Each academy gets its own database user, allowed to touch only its own database. |
| **Bad input** | Requests larger than 256 KB are refused. Field names starting with `$` or containing `.` are rejected, which blocks the common "NoSQL injection" tricks. Every collection also has validation rules inside MongoDB itself. |
| **Duplicates** | Unique indexes stop duplicate enrollments, duplicate certificates for the same course, and duplicate deposit references, even when two requests arrive at the same moment. |
| **Logs** | Passwords and connection strings are automatically removed from error messages before they are logged. The health check shows only "up/down" and response time. |

## 2. Problems found in the audit, and what happened to them

| # | Problem | Severity | Status |
| --- | --- | --- | --- |
| 1 | Students could write their own quiz scores and certificates directly | High | **Fixed (MongoDB mode).** The server now grades the quiz from the stored answer key and issues the certificate itself, only when every lesson is complete and the quiz is passed (70% or more). The browser sends only the chosen answers. Tested. |
| 2 | The AI Engine didn't check who was calling or how many questions they had left | High | **Fixed (MongoDB mode).** The server reserves one question *before* asking the AI, using a single atomic database step, so two quick clicks can't both slip through. If the AI fails, the question is given back. When the limit is reached the server answers "no questions left" and the browser does not fall back to another AI. Tested by hand and automatically. |
| 3 | Recording a deposit was two separate steps that could leave a deposit without credit | Medium | **Fixed (MongoDB mode).** Deposit and credit are saved in one transaction: both happen or neither does. Money is stored as an exact decimal, with no rounding. |
| 4 | Admin pages could silently show only the first 1,000 records | Medium | **Improved (MongoDB mode).** The limit is now 50,000 records per list. Proper paging should be added before any academy gets close to that. |
| 5 | Deleting a course leaves old progress, attempts and certificates | Low | **Unchanged on purpose** to keep today's behaviour. Deleting a course and its enrollments now happens in one transaction. |
| 6 | Anyone could trigger the catalogue seeding | Low | **Fixed (MongoDB mode).** Only an admin can seed, and only when the catalogue is empty. |
| 7 | The AI Engine could be tricked into sending the academy's secret AI key to someone else's server | High | **Fixed for both Supabase and MongoDB.** The academy's key is only sent to the academy's own configured AI address. Tested. |

Fixes 1–4 and 6 take effect only once an academy is switched to MongoDB. Until then, the academy still runs on Supabase with the old behaviour.

## 2b. How MongoDB logins are protected (built 11 December 2026)

- **Passwords** are stored only as **bcrypt** hashes, the same method Supabase uses. Nobody, including admins and us, can read a password.
- **Sign-in passes:**
  - The short pass lasts 1 hour and is signed with a server-only secret.
  - The "stay signed in" token is a long random value. Only its one-way hash is stored, and it changes every time it is used.
  - Signing out, or resetting a password, ends the session on the server.
- **Email links** (confirm and reset) work once, expire after 24 hours / 1 hour, and only their hash is stored. They always point at the academy's configured address (`AUTH_SITE_URL`), never at an address taken from the request, so they can't be redirected to a fake site.
- **No account fishing:** "forgot password" and sign-up give the same answer whether or not an email has an account, and a wrong password and an unknown email look the same.
- **Tampered passes are refused:** forged, altered, expired or "no-signature" passes are all rejected (tested).

## 3. Risks that remain

| # | Risk | Severity | Recommendation |
| --- | --- | --- | --- |
| R1 | **FIXED (lead decision 2026-12-11).** Students now receive quizzes without answers or explanations; the server marks the quiz and sends them back with the result. Before: **Quiz answers were sent to the browser** so the page can show results. A technical student could read them before answering. Certificates still require completing all lessons. | Medium | **Your decision.** Hiding answers until the quiz is submitted would need a small change to how results are shown. |
| R2 | **No request rate limits** on the data API or the AI Engine. Someone could flood them with requests. | Medium | Add rate-limit rules in the Vercel Firewall (for example 100 requests per minute per address on `/api/`) at go-live. This needs no code change. |
| R3 | **Kept as is (lead decision 2026-12-11).** **Visitors who aren't signed in share 5 free AI questions per network address** for 30 days. People on the same office Wi-Fi share them; someone using a VPN can get more. Addresses are stored only as a scrambled code, never in plain form. | Low | **Your decision.** Alternative: require sign-in to use the AI Engine. |
| R4 | **Two other AI tools (`/api/engine/chart-label`, `/api/engine/quotes`) don't check who is calling.** This was true before the migration. | Low–Medium | Add a sign-in check later, as a separate change. Covered in the meantime by R2's rate limits. |
| R5 | **Atlas must accept connections from any address**, because Vercel servers don't have fixed addresses on standard plans. | Low | Safe because every connection needs a long generated password and encryption. Use Vercel Secure Compute or Atlas Private Endpoints if the budget allows. |
| R6 | **Sign-out takes up to 60 seconds to reach the server.** To stay fast, the server remembers a checked login for 60 seconds. A role change from admin to student takes effect immediately, because the role is always read from the database. | Low | Acceptable. |
| R7 | **A library warning** (`npm audit`): 2 "high" warnings in React Router. They concern server-side page rendering, which this app does not use. This was true before the migration. | Low | Update React Router in a separate, tested change. |
| R8 | **During and after the move, student data lives in two places** (Supabase and MongoDB). | Low | Keep Supabase access limited to the people who need it. Remove the old Supabase data only with separate approval, after the agreed waiting period (see `ROLLBACK_GUIDE.md`). |
| R9 | **A free-plan Supabase project pauses after a week without activity**, which would stop all logins. | Medium (if on free plan) | Check each live academy's Supabase plan before go-live. |
| R11 | **Login secrets.** Anyone who has `AUTH_JWT_SECRET` could create sign-in passes for any account. | High if leaked | Server-only, long and random, different per academy, never in Git or chat. If it leaks, change it: everyone is signed out at once. |
| R12 | **Password guessing.** | Low | Built-in limits: 10 sign-in attempts per email and 50 per network address every 15 minutes, plus limits on sign-up, reset and change-password. Add the Vercel Firewall limits (R2) as well. |
| R13 | **Admin password resets.** With no email service, admins set new passwords for students. Someone pretending to be a student could ask an admin for a reset. | Medium | Admins should check who is asking (for example by phone or the registered mobile number) before setting a password, and send it privately. Every reset is logged on the server, and it signs the student out everywhere. If an email service is added later, verify its sending domain (SPF/DKIM). |
| R10 | **The free Atlas tier has no dependable automatic backups and no uptime guarantee.** | Medium | Our own daily backups, checked and test-restored monthly (`MONGODB_SETUP.md`, section 9). Store them encrypted, outside the project, with a second copy elsewhere. Upgrade an academy if it needs an uptime guarantee. |

## 4. Secrets checklist for go-live

- [ ] MongoDB connection string stored only in Vercel environment settings (server), never with a `VITE_` prefix.
- [ ] One database user per academy, with `readWrite` on that academy's database only.
- [ ] The migration user is deleted after the move.
- [ ] Your own computer's address is removed from Atlas Network Access after the move.
- [ ] `ENGINE_USAGE_SALT` is set to a long random value in each Vercel project.
- [ ] Backups are stored outside the project folder and never committed to Git.
- [ ] Atlas alerts are on (see `MONGODB_SETUP.md`, section 7).

## 5. Not reviewed yet

- A live Atlas cluster: user permissions, network rules, backup settings.
- A Vercel Preview deployment: that the routing rules and the AI Engine's new server type work as they did locally.
- A load test (how the app behaves with many students at once).
