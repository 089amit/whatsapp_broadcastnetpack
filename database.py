import os
import json
from datetime import datetime, timezone
import psycopg
from psycopg.rows import dict_row

DATABASE_URL = os.getenv("DATABASE_URL", "")

def utc_now_iso():
    return datetime.now(timezone.utc).isoformat()

def get_db():
    if not DATABASE_URL:
        raise RuntimeError("DATABASE_URL is not set.")
    return psycopg.connect(DATABASE_URL, row_factory=dict_row)

def init_db():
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
            direction TEXT,
            content TEXT,
            timestamp TEXT,
            status TEXT,
            template_name TEXT,
            wamid TEXT,
            reply_to_id INTEGER,
            deleted BOOLEAN DEFAULT FALSE,
            media_type TEXT,
            media_id TEXT,
            media_url TEXT
        )
    ''')
    # Add missing columns to contacts idempotently
    for col, dtype in [
        ('last_agent_name', 'TEXT'),
        ('handled_app', 'TEXT'),
        ('handled_at', 'TEXT')
    ]:
        c.execute(f"ALTER TABLE contacts ADD COLUMN IF NOT EXISTS {col} {dtype}")

    # Add missing columns idempotently
    for col, dtype in [
        ('reply_to_id', 'INTEGER'),
        ('deleted', 'BOOLEAN DEFAULT FALSE'),
        ('media_type', 'TEXT'),
        ('media_id', 'TEXT'),
        ('media_url', 'TEXT'),
        ('agent_name', 'TEXT')
    ]:
        c.execute(f"ALTER TABLE messages ADD COLUMN IF NOT EXISTS {col} {dtype}")
    c.execute('CREATE INDEX IF NOT EXISTS idx_messages_phone ON messages(phone)')
    c.execute('CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp)')
    c.execute('CREATE INDEX IF NOT EXISTS idx_messages_wamid ON messages(wamid)')
    c.execute('CREATE INDEX IF NOT EXISTS idx_messages_reply_to ON messages(reply_to_id)')

    # Team members table
    c.execute('''
        CREATE TABLE IF NOT EXISTS team_members (
            id SERIAL PRIMARY KEY,
            name TEXT UNIQUE NOT NULL,
            created_at TEXT
        )
    ''')

    # Campaigns tables
    c.execute('''
        CREATE TABLE IF NOT EXISTS campaigns (
            job_id TEXT PRIMARY KEY,
            template_name TEXT,
            language TEXT,
            phone_col TEXT,
            var_columns TEXT,
            button_param TEXT,
            body_text TEXT,
            cache_id TEXT,
            total INTEGER,
            processed INTEGER DEFAULT 0,
            sent INTEGER DEFAULT 0,
            failed INTEGER DEFAULT 0,
            status TEXT DEFAULT 'queued',
            created_at TEXT,
            finished_at TEXT
        )
    ''')
    c.execute('ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS button_param TEXT')
    c.execute('ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS body_text TEXT')
    c.execute('ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS name_col TEXT')
    c.execute('''
        CREATE TABLE IF NOT EXISTS campaign_log (
            id SERIAL PRIMARY KEY,
            job_id TEXT,
            phone TEXT,
            status TEXT,
            detail TEXT,
            time TEXT,
            row_json TEXT
        )
    ''')
    c.execute('CREATE INDEX IF NOT EXISTS idx_campaign_log_job ON campaign_log(job_id)')
    c.execute('''
        CREATE TABLE IF NOT EXISTS campaign_records (
            job_id TEXT,
            position INTEGER,
            row_json TEXT,
            PRIMARY KEY (job_id, position)
        )
    ''')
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
    c.execute('''
        CREATE TABLE IF NOT EXISTS push_subscriptions (
            endpoint TEXT PRIMARY KEY,
            p256dh TEXT,
            auth TEXT,
            created_at TEXT
        )
    ''')
    conn.commit()
    conn.close()

def get_or_create_contact(phone, name=None):
    conn = get_db()
    c = conn.cursor()
    c.execute('SELECT * FROM contacts WHERE phone = %s', (phone,))
    row = c.fetchone()
    if not row:
        now = utc_now_iso()
        c.execute('INSERT INTO contacts (phone, name, last_message_at) VALUES (%s, %s, %s)',
                  (phone, name, now))
        conn.commit()
        conn.close()
        return {'phone': phone, 'name': name, 'last_message_at': now}
    else:
        if name and row['name'] != name:
            c.execute('UPDATE contacts SET name = %s WHERE phone = %s', (name, phone))
            conn.commit()
            row['name'] = name
        conn.close()
        return row

def update_contacts_names(contact_tuples):
    """Batch updates or inserts contacts with their names."""
    if not contact_tuples:
        return 0
    conn = get_db()
    c = conn.cursor()
    now = utc_now_iso()
    c.executemany('''
        INSERT INTO contacts (phone, name, last_message_at)
        VALUES (%s, %s, %s)
        ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name
        WHERE EXCLUDED.name IS NOT NULL AND EXCLUDED.name != ''
    ''', [(phone, name, now) for phone, name in contact_tuples if phone and name])
    conn.commit()
    conn.close()
    return len(contact_tuples)

def mark_contact_handled(phone, agent_name, app_type='WhatsApp Business'):
    """Updates a contact's handling agent and app without creating dummy message bubbles."""
    conn = get_db()
    c = conn.cursor()
    now = utc_now_iso()
    c.execute('''
        UPDATE contacts
        SET last_agent_name = %s,
            handled_app = %s,
            handled_at = %s,
            last_message_at = %s
        WHERE phone = %s
    ''', (agent_name, app_type, now, now, phone))
    conn.commit()
    conn.close()
    return True

def unmark_contact_handled(phone):
    """Reopens a contact conversation by clearing the handled status."""
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        UPDATE contacts
        SET handled_at = NULL,
            last_agent_name = NULL,
            handled_app = NULL
        WHERE phone = %s
    ''', (phone,))
    conn.commit()
    conn.close()
    return True

def save_message(phone, direction, content, template_name=None, status='sent', wamid=None,
                 reply_to_id=None, media_type=None, media_id=None, media_url=None, agent_name=None):
    conn = get_db()
    c = conn.cursor()
    timestamp = utc_now_iso()
    # Use RETURNING to get the inserted row back directly, in the same
    # query. psycopg cursors have no .lastrowid (that's a sqlite-only
    # attribute), and reopening a cursor after conn.close() raises
    # "the connection is closed" — both bugs are avoided by doing it this way.
    c.execute('''
        INSERT INTO messages (phone, direction, content, timestamp, status, template_name, wamid,
                              reply_to_id, media_type, media_id, media_url, agent_name)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        RETURNING *
    ''', (phone, direction, content, timestamp, status, template_name, wamid,
          reply_to_id, media_type, media_id, media_url, agent_name))
    row = c.fetchone()
    c.execute('UPDATE contacts SET last_message_at = %s WHERE phone = %s', (timestamp, phone))
    conn.commit()
    conn.close()
    return row

def update_message_status_by_wamid(wamid, status):
    conn = get_db()
    c = conn.cursor()
    c.execute('UPDATE messages SET status = %s WHERE wamid = %s', (status, wamid))
    conn.commit()
    conn.close()

def get_message_by_id(msg_id):
    conn = get_db()
    c = conn.cursor()
    c.execute('SELECT * FROM messages WHERE id = %s', (msg_id,))
    row = c.fetchone()
    conn.close()
    return row

def delete_message(msg_id, delete_for_everyone=False):
    conn = get_db()
    c = conn.cursor()
    if delete_for_everyone:
        c.execute('UPDATE messages SET deleted = TRUE, content = %s WHERE id = %s',
                  ("[This message was deleted]", msg_id))
    else:
        c.execute('UPDATE messages SET deleted = TRUE WHERE id = %s', (msg_id,))
    conn.commit()
    conn.close()
    return True

def get_messages_for_contact(phone, limit=200):
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        SELECT m.*, parent.content as reply_content, parent.phone as reply_phone
        FROM messages m
        LEFT JOIN messages parent ON m.reply_to_id = parent.id
        WHERE m.phone = %s AND m.deleted = FALSE AND (m.media_type != 'personal_reply' OR m.media_type IS NULL)
        ORDER BY m.timestamp ASC LIMIT %s
    ''', (phone, limit))
    rows = c.fetchall()
    conn.close()
    return rows

def get_all_contacts():
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        SELECT phone, name, last_message_at,
               contacts.last_agent_name, contacts.handled_app, contacts.handled_at,
               (SELECT COUNT(*) FROM messages WHERE phone = contacts.phone AND direction = 'incoming' AND status != 'read' AND deleted = FALSE) as unread,
               (SELECT COUNT(*) FROM messages WHERE phone = contacts.phone AND direction = 'incoming' AND deleted = FALSE) as incoming_count,
               (SELECT timestamp FROM messages WHERE phone = contacts.phone AND direction = 'incoming' AND deleted = FALSE ORDER BY timestamp DESC LIMIT 1) as last_incoming_at,
               (SELECT content FROM messages WHERE phone = contacts.phone AND deleted = FALSE AND (media_type != 'personal_reply' OR media_type IS NULL) ORDER BY timestamp DESC LIMIT 1) as last_content,
               (SELECT direction FROM messages WHERE phone = contacts.phone AND deleted = FALSE AND (media_type != 'personal_reply' OR media_type IS NULL) ORDER BY timestamp DESC LIMIT 1) as last_direction,
               (SELECT status FROM messages WHERE phone = contacts.phone AND deleted = FALSE AND (media_type != 'personal_reply' OR media_type IS NULL) ORDER BY timestamp DESC LIMIT 1) as last_status,
               (SELECT media_type FROM messages WHERE phone = contacts.phone AND deleted = FALSE AND (media_type != 'personal_reply' OR media_type IS NULL) ORDER BY timestamp DESC LIMIT 1) as last_media_type,
               COALESCE(contacts.last_agent_name, (SELECT agent_name FROM messages WHERE phone = contacts.phone AND deleted = FALSE ORDER BY timestamp DESC LIMIT 1)) as last_agent_name
        FROM contacts
        ORDER BY last_message_at DESC NULLS LAST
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

def search_messages(query):
    conn = get_db()
    c = conn.cursor()
    # Search contacts
    c.execute("SELECT phone, name FROM contacts WHERE name ILIKE %s OR phone ILIKE %s LIMIT 20",
              (f"%{query}%", f"%{query}%"))
    contacts = c.fetchall()
    # Search messages
    c.execute("""
        SELECT id, phone, content, timestamp, direction
        FROM messages
        WHERE content ILIKE %s AND deleted = FALSE
        ORDER BY timestamp DESC LIMIT 50
    """, (f"%{query}%",))
    messages = c.fetchall()
    conn.close()
    return contacts, messages

# Uploads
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

# Push subscriptions
def save_push_subscription(endpoint, p256dh, auth):
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at)
        VALUES (%s, %s, %s, %s)
        ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth
    ''', (endpoint, p256dh, auth, utc_now_iso()))
    conn.commit()
    conn.close()

def get_push_subscriptions():
    conn = get_db()
    c = conn.cursor()
    c.execute('SELECT * FROM push_subscriptions')
    rows = c.fetchall()
    conn.close()
    return rows

def delete_push_subscription(endpoint):
    conn = get_db()
    c = conn.cursor()
    c.execute('DELETE FROM push_subscriptions WHERE endpoint = %s', (endpoint,))
    conn.commit()
    conn.close()

# Campaigns
def create_campaign(job_id, template_name, language, phone_col, var_columns, cache_id, total,
                     button_param=None, body_text=None, name_col=None):
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        INSERT INTO campaigns (job_id, template_name, language, phone_col, var_columns,
                                button_param, body_text, cache_id, total, created_at, status, name_col)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'queued', %s)
    ''', (job_id, template_name, language, phone_col, json.dumps(var_columns),
          json.dumps(button_param) if button_param else None,
          body_text,
          cache_id, total, utc_now_iso(), name_col))
    conn.commit()
    conn.close()

def add_campaign_records(job_id, records):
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

# Team Members
def get_team_members():
    conn = get_db()
    c = conn.cursor()
    c.execute('SELECT name, created_at FROM team_members ORDER BY name ASC')
    rows = c.fetchall()
    conn.close()
    return rows

def add_team_member(name):
    name = (name or '').strip()
    if not name:
        return None
    conn = get_db()
    c = conn.cursor()
    c.execute('''
        INSERT INTO team_members (name, created_at)
        VALUES (%s, %s)
        ON CONFLICT (name) DO NOTHING
        RETURNING *
    ''', (name, utc_now_iso()))
    row = c.fetchone()
    conn.commit()
    conn.close()
    return row or {'name': name}

def delete_team_member(name):
    name = (name or '').strip()
    if not name:
        return
    conn = get_db()
    c = conn.cursor()
    c.execute('DELETE FROM team_members WHERE name = %s', (name,))
    conn.commit()
    conn.close()