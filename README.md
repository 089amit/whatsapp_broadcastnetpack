# Broadcast — WhatsApp Bulk Sender

A small web app for sending WhatsApp template messages to a client list,
using Meta's official WhatsApp Cloud API. Upload a CSV/XLS file, map its
columns to your message template, and send — with a live progress log.

This version is set up to deploy on **Vercel**. It's password-protected, so
once deployed you (and only you) can open it from any device.

---

## What changed to make this work on Vercel

Vercel runs Flask apps as serverless functions: no persistent local disk,
and each request can execute in a fresh instance. The original design (a
SQLite file, a background thread sending the whole broadcast, contact
lists cached in memory) depended on a single always-running process, so it
needed rework, not just a config file:

- **Database**: SQLite → **Postgres**. Point `DATABASE_URL` at any hosted
  Postgres (Vercel Postgres, Neon, Supabase, etc.) — see step 1 below.
- **Sending model**: the background thread is gone. `/api/send` now just
  registers the campaign and its recipient list in the database.
  Sending happens via `/api/send/<job_id>/step`, which processes one small
  batch (15 messages by default) and returns — the browser tab calls it
  repeatedly (about twice a second) until the campaign is done. This is
  what actually drives the send forward, so **the tab still needs to stay
  open** to keep making progress, same as before.
- **Resilience upgrade**: because progress now lives in the database
  instead of process memory, closing the tab mid-send no longer loses
  anything. Reopen the app, go to **History**, and any campaign still
  marked "running" shows a **Resume sending** button that picks up exactly
  where it left off.
- **Uploads**: parsed contact lists are stored in Postgres (`uploads`
  table) instead of an in-memory dict, since the upload request and the
  send request can land on different serverless instances.
- **Static assets**: `style.css` and `script.js` moved from `static/` to
  `public/`, which is the folder Vercel serves directly from its CDN.

None of this changes how you use the app day to day.

---

## 1. Set up a Postgres database

Any hosted Postgres works. Two easy options:

- **Vercel Postgres** (via the Storage tab in your Vercel project) — it
  sets `POSTGRES_URL` (and friends) as project env vars automatically; copy
  the pooled one into `DATABASE_URL`.
- **Neon** or **Supabase** (both have a free tier) — copy the **pooled /
  "transaction mode"** connection string they give you, since a serverless
  function opens a fresh connection on most requests.

You don't need to create tables yourself — `init_db()` creates them on
first request.

## 2. Set up your WhatsApp credentials

You said you already have Cloud API access — you'll need three things from
[Meta's Developer Console](https://developers.facebook.com/apps):

1. **Phone Number ID** — WhatsApp → API Setup page in your app.
2. **Access Token** — use a **permanent** System User token, not the 24‑hour
   temporary one shown on that same page. Create it under
   *Business Settings → Users → System Users → Generate Token*, with the
   `whatsapp_business_messaging` and `whatsapp_business_management`
   permissions.
3. **WhatsApp Business Account ID (WABA ID)** — same API Setup page, needed
   only for the template list/create features.

## 3. Set up the login

1. Pick a username — this becomes `APP_USERNAME`.
2. Generate a password hash (never store the plain password itself):

   ```bash
   python3 -c "from werkzeug.security import generate_password_hash; print(generate_password_hash('your-password-here'))"
   ```

   This becomes `APP_PASSWORD_HASH`.
3. Generate a fixed session secret:

   ```bash
   python3 -c "import secrets; print(secrets.token_hex(32))"
   ```

   This becomes `SECRET_KEY`. **This one matters more on Vercel than it did
   before** — without a fixed value, every new serverless instance gets its
   own random key, which logs everyone out unpredictably rather than just
   on restart.

## 4. Deploy to Vercel

1. Push this repo to GitHub (or GitLab/Bitbucket).
2. Copy `.env.example` to `.env` and fill it in for local testing (`pip
   install -r requirements.txt && python3 app.py`, then open
   `http://localhost:5000`). This step is optional but worth doing once
   before you deploy.
3. In Vercel, **Add New → Project**, import the repo. Vercel auto-detects
   this as a Flask app (it looks for a `Flask` instance named `app` in
   `app.py`, which is already the entrypoint) — no build configuration
   needed.
4. Before the first deploy, add these as **Environment Variables** in the
   Vercel project settings (Production, and Preview if you use it):
   `DATABASE_URL`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`,
   `WHATSAPP_BUSINESS_ACCOUNT_ID`, `GRAPH_API_VERSION`, `APP_USERNAME`,
   `APP_PASSWORD_HASH`, `SECRET_KEY`, `VERIFY_TOKEN`, `VAPID_PUBLIC_KEY`,
   `VAPID_PRIVATE_KEY`, `VAPID_CLAIM_EMAIL`. Don't upload `.env`
   itself — set these directly in the dashboard.

   **The three `VAPID_*` variables are what make push notifications work.**
   Without them, `send_push_to_all()` in `app.py` silently does nothing —
   no error, the app just never sends a notification. Generate a keypair
   with:

   ```bash
   python3 gen_vapid.py
   ```

   and copy its two printed lines into `VAPID_PUBLIC_KEY` and
   `VAPID_PRIVATE_KEY` in Vercel; set `VAPID_CLAIM_EMAIL` to
   `mailto:you@yourdomain.com`. Redeploy after adding them — if they were
   added after your first deploy, a plain redeploy (no code changes needed)
   is enough to pick them up. After that, open the app on your phone once
   (to accept the notification permission prompt and register a push
   subscription), and new replies will notify you even with the app fully
   closed.
5. Deploy. Vercel gives you an `https://your-project.vercel.app` URL —
   HTTPS is automatic, so there's nothing extra to do there.

`vercel.json` already raises the function's `maxDuration` to 60 seconds so
a batch of sends always has room to finish; the Hobby plan supports up to
300 seconds if you ever want to raise `BROADCAST_BATCH_SIZE` a lot.

### Receiving replies (webhook)

If you want incoming messages / delivery receipts to show up in the Chat
tab, point Meta's webhook at `https://your-project.vercel.app/webhook` with
the same `VERIFY_TOKEN` you set above, in *WhatsApp → Configuration* in
the Meta Developer Console.

## 5. Creating a message template (since you don't have one yet)

WhatsApp only lets a business *start* a conversation with a pre-approved
**template message**. Free-form text only works if the customer messaged
you first, within the last 24 hours — so for a cold bulk send, you need a
template.

The app's **"Create new"** tab under step 1 submits a template to Meta for
you. A few rules Meta enforces:

- **Name**: lowercase letters, numbers, underscores only (e.g. `order_update_v1`).
- **Category**: `MARKETING`, `UTILITY`, or `AUTHENTICATION` — pick the one
  that actually matches the content; Meta checks this and can reject or
  reclassify mismatched templates.
- **Body**: plain text with numbered placeholders for personalization, e.g.

  ```
  Hi {{1}}, your order {{2}} has shipped and will arrive by {{3}}.
  ```

  Placeholders must be used in order (`{{1}}`, `{{2}}`, `{{3}}`…) with no
  gaps.
- Avoid content that reads like spam (ALL CAPS, excessive emoji, generic
  "click here" links) — this is the most common reason templates get
  rejected.
- Marketing templates sent to a country/region may also require the
  recipient to have opted in — Meta can suspend your number for sending to
  people who haven't consented, so make sure your contact list is genuinely
  opted-in clients, not a cold list.

Approval is usually automatic within minutes, but can take up to 24 hours
for manual review. Once approved, it'll show up under the **"Use existing"**
tab.

## 6. Your contact file

CSV, XLS, or XLSX. One row per client. Example:

| name | phone | order_id | eta |
|---|---|---|---|
| Ramesh Shrestha | +9779812345678 | ORD1042 | Sept 5 |
| Sita Gurung | 9779801122334 | ORD1043 | Sept 6 |

A working example in both formats (`sample_contacts.csv` and
`sample_contacts.xlsx`) ships with the app itself, under `samples/` —
once logged in, step 2 of the wizard has a "Download sample" link.

- Phone numbers should include the country code (with or without `+`).
- Any other columns can be mapped to your template's `{{1}}`, `{{2}}`, etc.
  in step 3 of the wizard.
- Rows with an unusable phone number are automatically skipped and logged
  as failed, rather than stopping the whole send.

## 7. Sending

Step 4 sends messages in small batches with a short delay between each,
comfortably under WhatsApp's rate limits, and shows a live log of
successes/failures per contact. **Keep the tab open until it finishes** —
that's what's driving the send. If you do close it partway through, open
**History** afterwards and click **Resume sending** on the campaign to
pick up where it left off.

If a send fails for a contact, the log shows Meta's exact error message
(e.g. invalid number, template mismatch, re-engagement window expired) —
useful for cleaning your list before a re-run.

## Notes & limits

- WhatsApp Cloud API has its own messaging limits based on your business
  verification tier (starts around 250 unique recipients/24h and scales up
  automatically with good quality ratings) — Meta will reject sends past
  your current tier rather than silently drop them, and the log will show
  that error if you hit it.
- For lists in the thousands, this still works, but it needs the tab open
  for the whole run (or several Resume sessions) — there's no server-side
  background worker on this hosting model.
- There's a single shared login for the app, not per-user accounts — fine
  for one person or a small trusted team sharing one password, not meant
  for giving separate access levels to different people.

## Deploying somewhere other than Vercel

Render, Railway, Fly.io, or a small VPS all still work, and don't need the
Postgres/batching changes above to be worth it — `gunicorn -w 1 -b
0.0.0.0:5000 app:app` (the `Procfile` already has this) runs fine on any of
them once `DATABASE_URL` points at a Postgres instance. A VPS needs
HTTPS in front of it (Nginx/Caddy + Let's Encrypt); the others provide it
automatically.
