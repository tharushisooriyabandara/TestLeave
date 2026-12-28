# Leave Logs

Delivergate leave tracker. The page (`index.html`) is served by a small Node server (`server.js`) that stores everything in MySQL.

## Requirements

- Node.js 21.7 or newer
- MySQL 8.0.16 or newer

## Setup

1. Install dependencies:

   ```
   npm install
   ```

2. Copy `.env.example` to `.env` and fill in your MySQL connection details.

3. Create the database and tables:

   ```
   npm run setup-db
   ```

   This creates the `leave_logs` database and one admin account with PIN `0000`.

4. Start the server:

   ```
   npm start
   ```

   Open http://localhost:3000 and sign in with PIN `0000`. Change that PIN straight away under **Edit profile**.

Always open the page through the server. Opening `index.html` directly as a file won't work, because the page loads its data from the server's `/api` routes.

## Updating an existing database

New features sometimes need a database change. On a database created before the change, run the matching command once (each is safe to re-run):

| Command | Adds |
|---|---|
| `npm run migrate-company-holidays` | Company holidays that admins add and everyone's calendar shows (optional: the server also creates this table the first time it is used) |
| `npm run migrate-other-leave` | "Other" leave type, with no allowance (optional: the server also does this on the first leave save) |

A database created with `npm run setup-db` after the change already has it.

## Moving existing data from Supabase

After step 3, run:

```
npm run import-supabase
```

This copies every profile and leave entry from the old Supabase project into MySQL. You can run it more than once: rows that are already in MySQL are skipped. Any row that can't be copied is listed with the reason, for example an entry for a user that no longer exists.

To restore from a Supabase backup file (**Database → Backups** in the Supabase dashboard) instead:

```
npm run import-backup -- "db_cluster-17-09-2026@07-35-19.backup"
```

Both commands skip leave entries whose `user_id` isn't a profile. These are entries from before profiles existed, and the app never showed them. The skipped entries are listed so you can check them. Backup files contain every PIN, and `.gitignore` excludes `*.backup` so they never reach GitHub.

If one of your existing users has PIN `0000`, delete the seeded admin before importing:

```
mysql -u root -p leave_logs -e "DELETE FROM leave_profiles WHERE id = 'prof_admin'"
```

## Deploying to Vercel

Vercel serves `index.html` as a static page and runs the API in `api/index.js` (`vercel.json` routes `/api/*` there). The database must be online, since Vercel can't reach a MySQL on your laptop.

1. Create an online MySQL 8 database, for example a free Aiven for MySQL service.
2. Put its connection details in `.env`, including `DB_SSL_CA`, then run `npm run setup-db`.
3. In Vercel, open **Project Settings → Environment Variables** and add `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` and `DB_SSL_CA` with the same values.
4. Push to GitHub. Vercel redeploys automatically.

Never commit `.env`: it holds the database password, and `.gitignore` already excludes it.

## Daily leave emails

Admins open **Leave emails** to choose who gets an email, and whose leave each person sees. Every morning at 8:00 AM Sri Lanka time, each recipient gets that day's leave and covering details for their picked employees. On a day with nothing to report, no email is sent. **Send now** sends today's email straight away, even if it's empty, so you can test it.

Each user can have an email address: admins set it in **Add user** or **Manage users → Edit** (that window also changes name, join date, role, PIN and worksheet link), and users can set their own in **Your profile**. It's optional. Employees with an email (the one typed in **Worksheet sync**, else the one in their profile) who aren't recipients also get the 8:00 AM email, listing only their own leave and covering, on days they have any. Someone who is already a recipient (same person or same email) gets just the one email.

To turn on sending, add these environment variables (`.env` locally; **Project Settings → Environment Variables** on Vercel, then redeploy):

| Variable | Value |
|---|---|
| `SMTP_HOST` | Your mail server, e.g. `smtp.gmail.com` or `smtp.office365.com` |
| `SMTP_PORT` | `587` (or `465` with `SMTP_SECURE=true`) |
| `SMTP_USER` / `SMTP_PASS` | The sending mailbox and its password. Gmail needs an app password. |
| `MAIL_FROM` | Sender shown on the email, e.g. `Delivergate Leave Logs <leave@delivergate.com>` |
| `CRON_SECRET` | Any long random string. Vercel's daily job sends it, so no one else can trigger the emails. |

The daily send runs on Vercel only (`crons` in `vercel.json`). The local server doesn't send on a schedule, but **Send now** works there too.

## Worksheet sync

Admins open **Worksheet sync** to link an employee's Google Sheet work log, using the Delivergate template: dates in column A (`2026/01/02`, or `11/26/2026` / `26/11/2026`; which way round is worked out from the tab), and `Leave` in the Log-in Time column on leave days. The sheet must be shared as "Anyone with the link can view". Paste the shared link of the whole spreadsheet: each employee's tab is found by their name (full name, then first name, e.g. a tab called `Tharushi`). A link to one tab (with `gid=` in it) is used as it is. **Link & sync everyone** takes the shared link once, links every employee whose name matches a tab, and syncs them all. Their email comes from an earlier link or from **Leave emails**; anyone without one is listed so you can add it with **Edit** (their leave is still copied, but no email is sent until then). Each row also has **Sync now** to sync one employee.

Every morning (before the leave emails), and whenever an admin clicks **Sync now**, the app reads each linked sheet and:

- adds each row with the word "leave" in any cell (`Leave`, `On leave`, `Half day leave`, `Sick leave`, ...) as leave. "Half day" or "full day" in the note decides the length; otherwise, if the row also has work times, it's a half day. Notes that mention "cover" on the same line (a covering day, e.g. `Covered full day for Dec 21 leave`) are skipped, and so are power outages and power cuts (`Power Outage Leave`, `Power cut`). A cover note such as `Will be covered on 2026/04/25` or `COVERED BY: Dec 13 (Sun) 9.30 AM - 6.30 PM` makes it covered leave.
- updates copied leave when the sheet changes, and removes it when the row no longer says `Leave`. Leave entered by hand in the app is never changed.
- emails the employee about new days straight away. Until they fill in the form, a reminder is sent every morning with the daily run (8:00 AM), at most once a day. **Sync now** always sends one email listing every day still waiting. Each day has a **Fill in leave details** button. It opens a form, already filled in from the worksheet, asking for the type, full day / half day / covered (with the cover days), and the reason, just like **Add leave** in the app. Until they save it, the leave shows as **Waiting for type** and doesn't count towards any balance. Once saved, later sheet changes to that day no longer overwrite their answer. When several days are waiting, the email has one button for all of them: the form lists every day (each with its own full/half day, and cover days if covered), and days can be split across leave types: pick a type (e.g. Casual), tick its days and give a reason, then **+ Add another leave type** for the next (e.g. Annual, "USA trip"). Each day goes under one type, and balances are checked across all groups. A day left unticked stays waiting to fill in later.

The links in that email are signed, so a link only works for that one leave day. Set `LINK_SECRET` (any long random text) in the environment variables to sign them. If it isn't set, `CRON_SECRET` is used.

## Security

PINs are checked in the browser, and the API has no login of its own. Anyone who can reach the server can read or change every record, including the PINs shown in the admin user list. Only run the server where it's reachable by people you trust, such as the office network or a VPN.

## Backups

Your data is stored in the Docker volume `leavelogs-data`. It survives restarts and container re-creation. It is lost only if Docker Desktop is uninstalled or reset, or the disk fails. Keep backup files outside Docker to guard against that:

```powershell
powershell -ExecutionPolicy Bypass -File backup.ps1
```

This saves `backups\leave_logs_<date>.sql` and keeps the newest 30. Backups contain PINs, so store them somewhere private.

To restore a backup (this replaces the current data):

```powershell
docker cp backups\leave_logs_2026-09-24_2044.sql leavelogs-mysql:/tmp/restore.sql
docker exec -e MYSQL_PWD=<DB_PASSWORD from .env> leavelogs-mysql sh -c "mysql -uroot --default-character-set=utf8mb4 < /tmp/restore.sql"
```
