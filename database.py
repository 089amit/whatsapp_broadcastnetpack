import os
import json
from datetime import datetime, timezone

import psycopg
from psycopg.rows import dict_row

DATABASE_URL = os.getenv("DATABASE_URL", "")


def utc_now_iso():
    """Timezone-aware UTC timestamp (includes an explicit +00:00 offset).

    Storing a bare `datetime.now().isoformat()` (no offset) is what caused
    the date/time mismatch in the UI: the server runs in UTC, but the
    browser's `new Date(...)` treats an offset-less string as already being
    in the *viewer's* local time, silently double-shifting it. Including the
    offset lets the frontend convert to the correct local time everywhere.
    """
    return datetime.now(timezone.utc).isoformat()


def get_db():
    """Return a Postgres connection. Rows come back as plain dicts."""
    if not DATABASE_URL:
        raise RuntimeError(
            "DATABASE_URL is not set. This app now stores its data in Postgres "
            "(SQLite files don't persist on serverless hosts like Vercel). "
            "Set DATABASE_URL to a Postgres connection string — see the README."
        )
    return psycopg.connect(DATABASE_URL, row_factory=dict_row)


def init_db():
    """Create tables if they don't exist. Safe to call on every cold start."""
    conn = get_db()
    c = conn.cursor()

    c.execute('''
        CREATE TABLE IF NOT EXISTS contacts (
            phone TEXT PRIMARY KEY,
            name TEXT,
            last_message_at TEXT
        )
    ''')
    c.execute('''
        CREATE TABLE IF NOT EXISTS messages (
            id SERIAL PRIMARY KEY,
            phone TEXT,
            direction TEXT,        -- 'incoming' or 'outgoing'
            content TEXT,
            timestamp TEXT,
            status TEXT,           -- 'sent', 'delivered', 'read', 'failed'
            template_name TEXT,    -- if sent via template
            wamid TEXT             -- WhatsApp message id, for delivery/read receipts
        )
    ''')
    c.execute('ALTER TABLE messages ADD COLUMN IF NOT EXISTS wamid TEXT')
    c.execute('CREATE INDEX IF NOT EXISTS idx_messages_phone ON messages(phone)')
    c.execute('CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp)')
    c.execute('CREATE INDEX IF NOT EXISTS idx_messages_wamid ON messages(wamid)')

    c.execute('''
        CREATE TABLE IF NOT EXISTS campaigns (
            job_id TEXT PRIMARY KEY,
            template_name TEXT,
            language TEXT,
            phone_col TEXT,
            var_columns TEXT,      -- JSON list, e.g. ["name","order_id"]
            button_param TEXT,     -- JSON, e.g. {"mode":"fixed","value":"UK15DIS"}
                                    --      or  {"mode":"column","column":"coupon_code"}
                                    -- null when the template has no button that needs one
            cache_id TEXT,
            total INTEGER,
            processed INTEGER DEFAULT 0,
            sent INTEGER DEFAULT 0,
            failed INTEGER DEFAULT 0,
            status TEXT DEFAULT 'queued',   -- queued / running / done
            created_at TEXT,
            finished_at TEXT
        )
    ''')
    c.execute('ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS button_param TEXT')
    c.execute('''
        CREATE TABLE IF NOT EXISTS campaign_log (
            id SERIAL PRIMARY KEY,
            job_id TEXT,
            phone TEXT,
            status TEXT,           -- 'sent' or 'failed'
            detail TEXT,
            time TEXT,
            row_json TEXT          -- original spreadsheet row, so failed rows can be retried
        )
    ''')
    c.execute('CREATE INDEX IF NOT EXISTS idx_campaign_log_job ON campaign_log(job_id)')

    # Pending/queued recipients for a campaign. Populated up front when a send
    # starts (or a retry is created); a "step" call reads the next batch
    # starting at campaigns.processed, so progress survives across separate
    # serverless invocations and across the user closing/reopening the tab.
    c.execute('''
        CREATE TABLE IF NOT EXISTS campaign_records (
            job_id TEXT,
            position INTEGER,
            row_json TEXT,
            PRIMARY KEY (job_id, position)
        )
    ''')

    # Parsed contact-list uploads. Replaces the old in-memory CONTACT_CACHE —
    # upload and send are separate requests that may land on different
    # serverless instances, so the parsed rows have to live somewhere shared.
    c.execute('''
        CREATE TABLE IF NOT EXISTS uploads (
            cache_id TEXT PRIMARY KEY,
            columns_json TEXT,
            rows_json TEXT,
            phone_col_guess TEXT,
            row_count INTEGER,
            created_at TEXT
        )
    ''')

    conn.commit()
    conn.close()


def get_or_create_contact(phone):
    conn = get_db()
    c = conn.cursor()
    c.execute('SELECT * FROM contacts WHERE phone = %s', (phone,))
    row = c.fetchone()
    if not row:
        now = utc_now_iso()
        c.execute('INSERT INTO contacts (phone, last_message_at) VALUES (%s, %s)', (phone, now))
        conn.commit()
        conn.close()
        return {'phone': phone, 'name': None, 'last_message_at': now}
    conn.close()
    return row


def save_message(phone, direction, content, template_name=None, status='sent', wamid=None):
    conn = get_db()
    c = conn.cursor()
    timestamp = utc_now_iso()
    c.execute('''
        INSERT INTO messages (phone, direction, content, timestamp, status, template_name, wamid)
        VALUES (%s, %s, %s, %s, %s, %s, %s)
    ''', (phone, direction, content, timestamp, status, template_name, wamid))
    c.execute('UPDATE contacts SET last_message_at = %s WHERE phone = %s', (timestamp, phone))
    conn.commit()
    conn.close()


def update_message_status_by_wamid(wamid, status):
    """Called from the webhook when Meta reports sent/delivered/read/failed."""
    conn = get_db()
    c = conn.cursor()
    c.execute('UPDATE messages SET status = %s WHERE wamid = %s', (status, wamid))
    conn.commit()
    conn.close()


def get_messages_for_contact(phone, limit=200):
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        SELECT * FROM messages WHERE phone = %s
        ORDER BY timestamp ASC LIMIT %s
    ''', (phone, limit))
    rows = c.fetchall()
    conn.close()
    return rows


def get_all_contacts():
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        SELECT phone, name, last_message_at,
               (SELECT COUNT(*) FROM messages WHERE phone = contacts.phone AND direction = 'incoming' AND status != 'read') as unread
        FROM contacts
        ORDER BY last_message_at DESC
    ''')
    rows = c.fetchall()
    conn.close()
    return rows


def mark_messages_read(phone):
    conn = get_db()
    c = conn.cursor()
    c.execute('UPDATE messages SET status = %s WHERE phone = %s AND direction = %s',
              ('read', phone, 'incoming'))
    conn.commit()
    conn.close()


def get_last_incoming_message(phone):
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        SELECT * FROM messages WHERE phone = %s AND direction = 'incoming'
        ORDER BY timestamp DESC LIMIT 1
    ''', (phone,))
    row = c.fetchone()
    conn.close()
    return row


# ---------------------------------------------------------------------------
# Uploads — parsed contact-list storage (replaces the old in-memory cache)
# ---------------------------------------------------------------------------
def save_upload(cache_id, columns, records, phone_col_guess):
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        INSERT INTO uploads (cache_id, columns_json, rows_json, phone_col_guess, row_count, created_at)
        VALUES (%s, %s, %s, %s, %s, %s)
    ''', (cache_id, json.dumps(columns), json.dumps(records), phone_col_guess,
          len(records), utc_now_iso()))
    conn.commit()
    conn.close()


def get_upload(cache_id):
    conn = get_db()
    c = conn.cursor()
    c.execute('SELECT * FROM uploads WHERE cache_id = %s', (cache_id,))
    row = c.fetchone()
    conn.close()
    if not row:
        return None
    row['columns'] = json.loads(row['columns_json'])
    row['records'] = json.loads(row['rows_json'])
    return row


# ---------------------------------------------------------------------------
# Campaign (broadcast job) persistence — history, export, retry, resume
# ---------------------------------------------------------------------------
def create_campaign(job_id, template_name, language, phone_col, var_columns, cache_id, total,
                     button_param=None):
    """button_param, when the template has a Copy Code button, is a dict:
    {"mode": "fixed", "value": "UK15DIS"} to send the same code to everyone, or
    {"mode": "column", "column": "coupon_code"} to read it per-row from the sheet.
    Pass None for templates with no button that needs a send-time value."""
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        INSERT INTO campaigns (job_id, template_name, language, phone_col, var_columns,
                                button_param, cache_id, total, created_at, status)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, 'queued')
    ''', (job_id, template_name, language, phone_col, json.dumps(var_columns),
          json.dumps(button_param) if button_param else None,
          cache_id, total, utc_now_iso()))
    conn.commit()
    conn.close()


def add_campaign_records(job_id, records):
    """Bulk-store the recipient rows a campaign will work through, in order."""
    conn = get_db()
    c = conn.cursor()
    c.executemany(
        'INSERT INTO campaign_records (job_id, position, row_json) VALUES (%s, %s, %s)',
        [(job_id, i, json.dumps(r)) for i, r in enumerate(records)],
    )
    conn.commit()
    conn.close()


def get_campaign_records_batch(job_id, start_position, batch_size):
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        SELECT position, row_json FROM campaign_records
        WHERE job_id = %s AND position >= %s
        ORDER BY position LIMIT %s
    ''', (job_id, start_position, batch_size))
    rows = c.fetchall()
    conn.close()
    return [{'position': r['position'], 'row': json.loads(r['row_json'])} for r in rows]


def update_campaign_progress(job_id, processed, sent, failed, status=None):
    conn = get_db()
    c = conn.cursor()
    if status:
        c.execute('''
            UPDATE campaigns SET processed = %s, sent = %s, failed = %s, status = %s
            WHERE job_id = %s
        ''', (processed, sent, failed, status, job_id))
    else:
        c.execute('''
            UPDATE campaigns SET processed = %s, sent = %s, failed = %s
            WHERE job_id = %s
        ''', (processed, sent, failed, job_id))
    conn.commit()
    conn.close()


def finish_campaign(job_id):
    conn = get_db()
    c = conn.cursor()
    c.execute('UPDATE campaigns SET status = %s, finished_at = %s WHERE job_id = %s',
              ('done', utc_now_iso(), job_id))
    conn.commit()
    conn.close()


def add_campaign_log(job_id, phone, status, detail, time, row=None):
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        INSERT INTO campaign_log (job_id, phone, status, detail, time, row_json)
        VALUES (%s, %s, %s, %s, %s, %s)
    ''', (job_id, phone, status, detail, time, json.dumps(row) if row is not None else None))
    conn.commit()
    conn.close()


def get_campaigns():
    conn = get_db()
    c = conn.cursor()
    c.execute('SELECT * FROM campaigns ORDER BY created_at DESC')
    rows = c.fetchall()
    conn.close()
    return rows


def get_campaign(job_id):
    conn = get_db()
    c = conn.cursor()
    c.execute('SELECT * FROM campaigns WHERE job_id = %s', (job_id,))
    row = c.fetchone()
    conn.close()
    return row


def get_campaign_log(job_id, only_failed=False):
    conn = get_db()
    c = conn.cursor()
    if only_failed:
        c.execute('SELECT * FROM campaign_log WHERE job_id = %s AND status = %s ORDER BY id',
                   (job_id, 'failed'))
    else:
        c.execute('SELECT * FROM campaign_log WHERE job_id = %s ORDER BY id', (job_id,))
    rows = c.fetchall()
    conn.close()
    return rows