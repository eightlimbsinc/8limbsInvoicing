# 8 Limbs Inc — Invoicing

Invoicing for 8 Limbs Inc.: customers, one-off and recurring invoices,
payment tracking, and a client-facing invoice page with a **Pay Invoice Here**
button and PDF download. Data lives in a Supabase (Postgres) database.

## Features

- **Invoice names** — each invoice has a name (e.g. "Podcast Services") shown first in the list; recurring invoices are named after their schedule. Needs `supabase/migrations/20261026000004_invoice_names.sql`.
- **Invoices** — line items with per-line tax, discount, issue/due dates,
  payment terms (Due on receipt, Net 7/15/30/45/60/90 or custom), payment link
  and rich terms & notes. Numbers are assigned by the database
  (`INV-000156`, `INV-000157`, …) so they never collide.
- **Status tracking** — Draft → Sent → Paid, plus **Void** (keeps the record but
  removes it from what's owed). Sent invoices past due show as **Overdue**.
  Dashboard totals for outstanding, overdue and paid-this-year.
- **Recurring invoices** — issue an invoice every week / 2 weeks / month /
  quarter / 6 months / year (or custom) starting on a chosen date, each with its
  own payment terms (e.g. Net 30 → due 30 days after each issue date). Optional
  end date or number of invoices. Pause, resume (skips the paused periods),
  cancel or duplicate. Month-end dates don't drift (Jan 31 → Feb 28 → Mar 31).
- **Client link** — every sent invoice has a private link
  (`…/#/i/<token>`) that shows the invoice without signing in, with the pay
  button and "Click here to download pdf". Drafts are never shown.
- **Email invoices** — "Email invoice" on any invoice sends it from the app
  (To, CC, subject and message are editable) with the amount, dates and a
  "View & pay invoice" button. Replies go to the business email in Settings;
  a draft becomes Sent; each invoice lists the emails sent. Needs the
  **Emailing invoices** setup below.
- **Slack notifications** — every new invoice (created in the app or by a
  recurring schedule) is sent automatically as a PDF to a Slack DM, with the
  customer, amount, due date and a link back to the app. Choose "recurring
  only" or turn it off in Settings → Slack; "Send to Slack" on an invoice
  resends it. Needs the **Slack notifications** setup below.
- **Terms & notes template** — one paragraph per line, `**bold**`, and
  placeholders: `{invoice_number}` `{due_date}` `{issue_date}` `{amount_due}`
  `{client_name}` `{terms}` (e.g. "Net 30") `{terms_days}`.
- **Settings** — business name, logo, address, website, currency, default tax,
  default terms, numbering (prefix, digits, next number), time zone, default
  payment link and notes. JSON backup download/import.

## How recurring invoices are generated

The database function `generate_due_recurring_invoices()` issues every invoice
that has come due (and any missed periods). It runs:

1. **hourly** via `pg_cron` inside Supabase — so invoices are created on the
   scheduled date even if nobody opens the app; and
2. whenever the app loads, as a catch-up.

"Today" is evaluated in the time zone set in Settings. Running twice can't
create duplicates (row locks plus a unique index on schedule + issue date).

## Setup (one time)

1. **Create a Supabase project** at <https://supabase.com> (free tier is fine).
2. **Create the database**: in the Supabase dashboard open **SQL Editor**, paste
   and run `supabase/migrations/20261012000001_init.sql`, then
   `supabase/migrations/20261012000002_schedule.sql`.
   (Or with the Supabase CLI: `supabase link` then `supabase db push`.)
3. **Auth**: under **Authentication → URL Configuration**, set the Site URL to
   your GitHub Pages URL (`https://eightlimbsinc.github.io/8limbsInvoicing/`).
4. **Connect the app**: copy the Project URL and the `anon` public key from
   **Project Settings → API**. In GitHub open the repo's **Settings → Secrets and
   variables → Actions → Variables** and add `SUPABASE_URL` and
   `SUPABASE_ANON_KEY`. Re-run the deploy workflow (or push).
5. **Create accounts (admin only)**: the app has no public sign-up. Turn off
   sign-ups in Supabase (**Authentication → Sign In / Providers → Email → Allow
   new users to sign up** off), then add each user under **Authentication →
   Users → Add user → Create new user** with an email and password (tick
   **Auto Confirm User**). After the **Team & users** setup below, admins can do
   this from the app's **Users** page instead.
6. In **Settings**, add your logo, address, website, payment link and bank
   details (start from the Net 30 + bank wire template), and set **Next number**
   to continue your existing sequence (e.g. 157).

Coming from the earlier browser-only version? Open Settings on the same
browser and click **Import … invoices saved in this browser**.

## Team & users

The workspace belongs to the account owner (the first admin). Admins add
people from the app's **Users** page; everyone works on the same invoices,
customers and numbering.

| | Admin | Member |
| --- | --- | --- |
| Invoices: view, create, edit, mark sent/paid, PDF, client link | ✅ | ✅ |
| Add a customer while creating an invoice | ✅ | ✅ |
| Delete / void invoices | ✅ | — |
| Customers page, Recurring, Settings | ✅ | — |
| Users: add, change role, reset password, remove | ✅ | — |

The rules are enforced by row-level security in the database, not just
hidden in the app. The account owner always stays an admin and can't be
removed, and the last admin can't be demoted.

One-time setup:

1. **Run the migration**: in Supabase **SQL Editor**, run
   `supabase/migrations/20261013000003_team_roles.sql`. Existing accounts
   become the admin of their own workspace; data is unchanged.
2. **Deploy the function**: in Supabase **Edge Functions → Deploy a new
   function → Via Editor**, name it exactly `admin-users`, replace the code with
   `supabase/functions/admin-users/index.ts`, and deploy. (CLI alternative:
   `supabase functions deploy admin-users`.) It uses the project's built-in
   service-role key, which never reaches the browser.
3. Keep **Allow new users to sign up** off in Supabase Auth settings.

## Emailing invoices

Emails go out through [Resend](https://resend.com) (free for up to 3,000
emails a month) from your own domain. One-time setup:

1. **Create a Resend account**, then **Domains → Add domain** →
   `8limbsinc.net`. Add the DNS records it shows at your domain host and click
   **Verify** (usually minutes, up to a few hours).
2. **API Keys → Create API key** with *Sending access*; copy it.
3. In Supabase **Edge Functions → Secrets**, add:
   - `RESEND_API_KEY` = the key from step 2
   - `EMAIL_FROM` = `8 Limbs Inc. <invoices@8limbsinc.net>` (any address on
     the verified domain)
4. **Run the migration**: in **SQL Editor**, run
   `supabase/migrations/20261110000005_invoice_emails.sql` (the sent-email log).
5. **Deploy the function**: **Edge Functions → Deploy a new function → Via
   Editor**, name it exactly `send-invoice`, replace the code with
   `supabase/functions/send-invoice/index.ts`, and deploy. (CLI alternative:
   `supabase functions deploy send-invoice`.)

Set your business **Email** in Settings so customers' replies reach you.

## Slack notifications

New invoices are sent as `INV-000161.pdf` to a Slack DM by the `notify-slack`
Edge Function, which a database trigger calls the moment an invoice is
created. One-time setup:

1. **Create the Slack app**: [api.slack.com/apps](https://api.slack.com/apps)
   → **Create New App → From scratch**, name it e.g. *Invoicing*, pick your
   workspace. Under **OAuth & Permissions → Bot Token Scopes** add
   `chat:write`, `files:write`, `im:write`, `users:read`, `users:read.email`.
   Click **Install to Workspace** and copy the **Bot User OAuth Token**
   (`xoxb-…`).
2. **Make a shared secret**: any long random string, e.g. from a password
   generator. It proves to the function that a call came from your database.
3. In Supabase **Edge Functions → Secrets**, add:
   - `SLACK_BOT_TOKEN` = the `xoxb-…` token
   - `NOTIFY_SECRET` = the shared secret
   - `APP_URL` = `https://eightlimbsinc.github.io/8limbsInvoicing/` (optional:
     adds an "Open in Invoicing" link to each message)
4. **Deploy the function**: **Edge Functions → Deploy a new function → Via
   Editor**, name it exactly `notify-slack`, and add both files from
   `supabase/functions/notify-slack/` (`index.ts` and `pdf.ts`). In the
   function's settings turn **Verify JWT** off: the function checks the
   shared secret or the user's sign-in itself. (CLI alternative:
   `supabase functions deploy notify-slack --no-verify-jwt`.)
5. **SQL Editor**: run
   `supabase/migrations/20261201000006_slack_notify.sql`, then store the two
   values the trigger needs (use your project URL and the same shared secret):
   ```sql
   select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
   select vault.create_secret('<the shared secret>', 'invoice_notify_secret');
   ```
6. In the app's **Settings → Slack**, enter the email of the Slack account that
   should get the DMs, then open any invoice and click **Send to Slack** to test.

Only invoices issued in the last few days are sent, so importing old invoices
doesn't flood the DM. If Slack is down or misconfigured, invoices are still
created normally; the error shows in the function's logs.

## Development

```bash
cp .env.example .env.local   # fill in your Supabase URL + anon key
npm install
npm run dev
npm test        # money + schedule date math (mirrors the SQL)
npm run lint
npm run build
```

Stack: React 19, TypeScript, Vite, Tailwind CSS, Zustand, Supabase
(Postgres, Auth, pg_cron). Pushing to `main` or a `claude/**` branch lints,
tests, builds and deploys to GitHub Pages.

## Data model

| Table | Holds |
| --- | --- |
| `settings` | One row per user: business details, defaults, numbering counter |
| `clients` | Customers |
| `invoices` | Every invoice (`items` as JSON, stored `total`, `share_token`, `recurring_id`) |
| `recurring_invoices` | Schedules: frequency, anchor date, terms, end condition, invoice content |
| `invoice_emails` | Log of invoices emailed from the app: to, cc, subject, who sent it |

`settings.slack_notify` / `slack_dm_email` control the Slack DMs; the
`invoices_notify_slack` trigger calls the `notify-slack` function via pg_net.

All tables have row-level security limiting each signed-in user to their own
rows. Customers referenced by invoices or schedules can't be deleted.
