import os
import re
import io
import csv
import json
import time
import uuid
import secrets
import mimetypes
from datetime import datetime, timezone
from functools import wraps

import requests
import pandas as pd
from flask import (
    Flask, request, jsonify, render_template, redirect, url_for,
    session, send_from_directory, Response
)
from werkzeug.security import check_password_hash
from dotenv import load_dotenv
from pywebpush import webpush, WebPushException

from database import (
    init_db, get_or_create_contact, save_message, get_messages_for_contact,
    get_all_contacts, mark_messages_read, get_last_incoming_message,
    create_campaign, add_campaign_records, get_campaign_records_batch,
    update_campaign_progress, finish_campaign, add_campaign_log,
    get_campaigns, get_campaign, get_campaign_log, update_message_status_by_wamid,
    save_upload, get_upload, delete_message, get_message_by_id,
    search_messages, save_push_subscription, get_push_subscriptions,
    delete_push_subscription, get_team_members, add_team_member, delete_team_member,
    update_contacts_names, mark_contact_handled, unmark_contact_handled
)

load_dotenv()

app = Flask(__name__, static_folder="public", static_url_path="")

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------
PHONE_NUMBER_ID = os.getenv("WHATSAPP_PHONE_NUMBER_ID", "")
ACCESS_TOKEN = os.getenv("WHATSAPP_ACCESS_TOKEN", "")
WABA_ID = os.getenv("WHATSAPP_BUSINESS_ACCOUNT_ID", "")
GRAPH_VERSION = os.getenv("GRAPH_API_VERSION", "v20.0")
GRAPH_BASE = f"https://graph.facebook.com/{GRAPH_VERSION}"

APP_USERNAME = os.getenv("APP_USERNAME", "")
APP_PASSWORD_HASH = os.getenv("APP_PASSWORD_HASH", "")

BATCH_SIZE = int(os.getenv("BROADCAST_BATCH_SIZE", "15"))
SEND_DELAY_SECONDS = float(os.getenv("BROADCAST_SEND_DELAY_SECONDS", "0.35"))

_secret_key_env = os.getenv("SECRET_KEY", "")
if not _secret_key_env:
    print("WARNING: SECRET_KEY not set – using random key.")
app.secret_key = _secret_key_env or secrets.token_hex(32)

SAMPLES_DIR = os.path.join(os.path.dirname(__file__), "samples")
VERIFY_TOKEN = os.getenv("VERIFY_TOKEN", "")

VAPID_PUBLIC_KEY = os.getenv("VAPID_PUBLIC_KEY", "")
VAPID_PRIVATE_KEY = os.getenv("VAPID_PRIVATE_KEY", "")
VAPID_CLAIM_EMAIL = os.getenv("VAPID_CLAIM_EMAIL", "mailto:admin@example.com")

init_db()

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def graph_headers():
    return {
        "Authorization": f"Bearer {ACCESS_TOKEN}",
        "Content-Type": "application/json",
    }

def send_push_to_all(title, body, data=None):
    """Send a Web Push notification to every subscribed device.
    Silently does nothing if VAPID keys aren't configured, and prunes
    subscriptions the browser/OS has expired (410) or dropped (404).
    Returns a list of per-subscription results so callers (e.g. the
    /api/push/test diagnostic route) can see exactly what happened instead
    of it only being visible in server logs."""
    if not VAPID_PUBLIC_KEY or not VAPID_PRIVATE_KEY:
        return {"ok": False, "reason": "VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set", "results": []}
    subs = get_push_subscriptions()
    if not subs:
        return {"ok": False, "reason": "No devices are subscribed yet", "results": []}
    payload = json.dumps({"title": title, "body": body, "data": data or {}})
    results = []
    for sub in subs:
        subscription_info = {
            "endpoint": sub["endpoint"],
            "keys": {"p256dh": sub["p256dh"], "auth": sub["auth"]},
        }
        short_endpoint = sub["endpoint"][-24:]
        try:
            webpush(
                subscription_info=subscription_info,
                data=payload,
                vapid_private_key=VAPID_PRIVATE_KEY,
                vapid_claims={"sub": VAPID_CLAIM_EMAIL},
            )
            results.append({"endpoint": short_endpoint, "ok": True})
        except WebPushException as e:
            status = e.response.status_code if getattr(e, "response", None) is not None else None
            if status in (404, 410):
                delete_push_subscription(sub["endpoint"])
                results.append({"endpoint": short_endpoint, "ok": False, "status": status, "detail": "expired subscription, removed"})
            elif status in (401, 403):
                # Almost always means the subscription was created under a
                # different VAPID key than the one currently configured
                # (e.g. keys were regenerated after this device subscribed).
                # It will never succeed until that device unsubscribes and
                # resubscribes, so surface it clearly rather than just
                # printing to a log nobody's watching.
                results.append({"endpoint": short_endpoint, "ok": False, "status": status, "detail": "VAPID key mismatch — this device needs to resubscribe (reload the app on that device)"})
            else:
                results.append({"endpoint": short_endpoint, "ok": False, "status": status, "detail": str(e)})
            print("Push send error:", e)
        except Exception as e:
            results.append({"endpoint": short_endpoint, "ok": False, "status": None, "detail": str(e)})
            print("Push send error:", e)
    return {"ok": any(r["ok"] for r in results), "reason": None, "results": results}

def missing_config():
    missing = []
    if not PHONE_NUMBER_ID:
        missing.append("WHATSAPP_PHONE_NUMBER_ID")
    if not ACCESS_TOKEN:
        missing.append("WHATSAPP_ACCESS_TOKEN")
    return missing

def login_configured():
    return bool(APP_USERNAME) and bool(APP_PASSWORD_HASH)

def normalize_phone(raw):
    if raw is None:
        return None
    s = str(raw).strip()
    s = re.sub(r"[^\d+]", "", s)
    if s.startswith("00"):
        s = "+" + s[2:]
    if not s.startswith("+"):
        s = "+" + s.lstrip("+")
    if len(s) < 9:
        return None
    return s

# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------
def login_required(view):
    @wraps(view)
    def wrapped(*args, **kwargs):
        if not login_configured():
            if request.path.startswith("/api/"):
                return jsonify({"error": "Login not configured."}), 503
            return render_template("login.html", not_configured=True), 503
        if session.get("logged_in"):
            return view(*args, **kwargs)
        if request.path.startswith("/api/"):
            return jsonify({"error": "Not logged in"}), 401
        return redirect(url_for("login", next=request.path))
    return wrapped

@app.route("/login", methods=["GET", "POST"])
def login():
    error = None
    if request.method == "POST":
        if not login_configured():
            error = "Login not configured."
        else:
            username = request.form.get("username", "")
            password = request.form.get("password", "")
            if username == APP_USERNAME and check_password_hash(APP_PASSWORD_HASH, password):
                session.clear()
                session["logged_in"] = True
                session["username"] = username
                dest = request.args.get("next") or url_for("index")
                return redirect(dest)
            error = "Incorrect username or password."
    return render_template("login.html", error=error, not_configured=not login_configured())

@app.route("/logout")
def logout():
    session.clear()
    return redirect(url_for("login"))

@app.route("/")
@login_required
def index():
    return render_template(
        "index.html",
        config_missing=missing_config(),
        waba_id=WABA_ID,
        phone_number_id=PHONE_NUMBER_ID,
        username=session.get("username", ""),
    )

@app.route("/samples/<path:filename>")
@login_required
def download_sample(filename):
    safe_names = {"sample_contacts.csv", "sample_contacts.xlsx"}
    if filename not in safe_names:
        return jsonify({"error": "Unknown sample file"}), 404
    return send_from_directory(SAMPLES_DIR, filename, as_attachment=True)

# ---------------------------------------------------------------------------
# 1) Upload & parse
# ---------------------------------------------------------------------------
@app.route("/api/upload", methods=["POST"])
@login_required
def upload_contacts():
    if "file" not in request.files:
        return jsonify({"error": "No file uploaded"}), 400
    f = request.files["file"]
    if f.filename == "":
        return jsonify({"error": "No file selected"}), 400

    ext = f.filename.rsplit(".", 1)[-1].lower()
    raw = f.read()

    try:
        if ext == "csv":
            df = pd.read_csv(io.BytesIO(raw), dtype=str).fillna("")
        elif ext in ("xls", "xlsx"):
            df = pd.read_excel(io.BytesIO(raw), dtype=str).fillna("")
        else:
            return jsonify({"error": "Only .csv, .xls or .xlsx files are supported"}), 400
    except Exception as e:
        return jsonify({"error": f"Could not read file: {e}"}), 400

    df.columns = [str(c).strip() for c in df.columns]
    columns = list(df.columns)

    phone_col_guess = None
    for c in columns:
        if c.lower() in ("phone", "phone_number", "mobile", "whatsapp", "number", "contact"):
            phone_col_guess = c
            break
    if not phone_col_guess and columns:
        phone_col_guess = columns[0]

    name_col_guess = None
    for c in columns:
        if c.lower() in ("name", "customer_name", "client_name", "full_name", "fullname", "contact_name", "client", "customer"):
            name_col_guess = c
            break

    records = df.to_dict(orient="records")

    # Auto-sync contact names if both phone and name columns are detected
    if phone_col_guess and name_col_guess:
        sync_tuples = []
        for r in records:
            norm = normalize_phone(r.get(phone_col_guess))
            cname = str(r.get(name_col_guess, "")).strip()
            if norm and cname:
                sync_tuples.append((norm, cname))
        if sync_tuples:
            try:
                update_contacts_names(sync_tuples)
            except Exception as e:
                print("Auto-sync contact names error:", e)

    cache_id = uuid.uuid4().hex
    save_upload(cache_id, columns, records, phone_col_guess)

    valid = sum(1 for r in records if normalize_phone(r.get(phone_col_guess, "")))

    return jsonify({
        "cache_id": cache_id,
        "columns": columns,
        "phone_col_guess": phone_col_guess,
        "name_col_guess": name_col_guess,
        "row_count": len(records),
        "valid_phone_count": valid,
        "preview": records[:10],
    })

@app.route("/api/contacts/sync-names", methods=["POST"])
@login_required
def sync_contact_names():
    if "file" not in request.files:
        return jsonify({"error": "No file uploaded"}), 400
    f = request.files["file"]
    if f.filename == "":
        return jsonify({"error": "No file selected"}), 400

    ext = f.filename.rsplit(".", 1)[-1].lower()
    raw = f.read()

    try:
        if ext == "csv":
            df = pd.read_csv(io.BytesIO(raw), dtype=str).fillna("")
        elif ext in ("xls", "xlsx"):
            df = pd.read_excel(io.BytesIO(raw), dtype=str).fillna("")
        else:
            return jsonify({"error": "Only .csv, .xls or .xlsx files are supported"}), 400
    except Exception as e:
        return jsonify({"error": f"Could not read file: {e}"}), 400

    df.columns = [str(c).strip() for c in df.columns]
    columns = list(df.columns)

    phone_col = None
    for c in columns:
        if c.lower() in ("phone", "phone_number", "mobile", "whatsapp", "number", "contact"):
            phone_col = c
            break
    if not phone_col and columns:
        phone_col = columns[0]

    name_col = None
    for c in columns:
        if c.lower() in ("name", "customer_name", "client_name", "full_name", "fullname", "contact_name", "client", "customer"):
            name_col = c
            break

    if not name_col:
        return jsonify({"error": f"No name column found in spreadsheet. Found columns: {', '.join(columns)}"}), 400

    records = df.to_dict(orient="records")
    sync_tuples = []
    for r in records:
        norm = normalize_phone(r.get(phone_col))
        cname = str(r.get(name_col, "")).strip()
        if norm and cname:
            sync_tuples.append((norm, cname))

    updated_count = update_contacts_names(sync_tuples)
    return jsonify({
        "success": True,
        "updated": updated_count,
        "phone_col": phone_col,
        "name_col": name_col
    })

# ---------------------------------------------------------------------------
# 2) Templates
# ---------------------------------------------------------------------------
@app.route("/api/templates", methods=["GET"])
@login_required
def list_templates():
    if not WABA_ID:
        return jsonify({"error": "WHATSAPP_BUSINESS_ACCOUNT_ID is not set"}), 400
    missing = missing_config()
    if missing:
        return jsonify({"error": f"Missing config: {', '.join(missing)}"}), 400

    try:
        resp = requests.get(
            f"{GRAPH_BASE}/{WABA_ID}/message_templates",
            headers=graph_headers(),
            params={"limit": 100},
            timeout=20,
        )
        data = resp.json()
        if resp.status_code >= 400:
            return jsonify({"error": data.get("error", data)}), resp.status_code
        return jsonify(data)
    except requests.RequestException as e:
        return jsonify({"error": str(e)}), 500

@app.route("/api/templates", methods=["POST"])
@login_required
def create_template():
    if not WABA_ID:
        return jsonify({"error": "WHATSAPP_BUSINESS_ACCOUNT_ID is not set"}), 400
    missing = missing_config()
    if missing:
        return jsonify({"error": f"Missing config: {', '.join(missing)}"}), 400

    body = request.get_json(force=True)
    name = body.get("name", "").strip()
    category = body.get("category", "MARKETING")
    language = body.get("language", "en_US")
    body_text = body.get("body_text", "").strip()
    header_text = body.get("header_text", "").strip()
    footer_text = body.get("footer_text", "").strip()

    if not name or not body_text:
        return jsonify({"error": "Template name and body text are required"}), 400
    if not re.match(r"^[a-z0-9_]+$", name):
        return jsonify({"error": "Template name must be lowercase letters, numbers, underscores only"}), 400

    components = []
    if header_text:
        components.append({"type": "HEADER", "format": "TEXT", "text": header_text})
    components.append({"type": "BODY", "text": body_text})
    if footer_text:
        components.append({"type": "FOOTER", "text": footer_text})

    payload = {
        "name": name,
        "category": category,
        "language": language,
        "components": components,
    }

    try:
        resp = requests.post(
            f"{GRAPH_BASE}/{WABA_ID}/message_templates",
            headers=graph_headers(),
            json=payload,
            timeout=20,
        )
        data = resp.json()
        if resp.status_code >= 400:
            return jsonify({"error": data.get("error", data)}), resp.status_code
        return jsonify(data)
    except requests.RequestException as e:
        return jsonify({"error": str(e)}), 500

# ---------------------------------------------------------------------------
# 3) Broadcast sending
# ---------------------------------------------------------------------------
def _button_component(r, button_param):
    if not button_param:
        return None
    if button_param.get("mode") == "column":
        code = str(r.get(button_param.get("column", ""), "")).strip()
    else:
        code = str(button_param.get("value", "")).strip()
    if not code:
        return None
    return {
        "type": "button",
        "sub_type": "copy_code",
        "index": 0,
        "parameters": [{"type": "coupon_code", "coupon_code": code}],
    }

def _render_body_text(body_text, r, var_columns):
    """Fill {{1}}, {{2}}, ... placeholders in a template's body text with this row's
    values, so what's stored/shown in Chat matches what WhatsApp actually delivered."""
    if not body_text:
        return None
    text = body_text
    for i, col in enumerate(var_columns):
        val = str(r.get(col, ""))
        text = re.sub(r"\{\{\s*%d\s*\}\}" % (i + 1), lambda m, v=val: v, text)
    return text

def _send_one(r, phone_col, template_name, language, var_columns, button_param=None, body_text=None, name_col=None):
    raw_phone = r.get(phone_col, "")
    phone = normalize_phone(raw_phone)
    now_str = datetime.now().strftime("%H:%M:%S")

    if not phone:
        return {"phone": raw_phone or "unknown", "status": "failed",
                "detail": "Invalid or missing phone number", "time": now_str}

    # Fallback for Copy Code button if frontend missed it
    if button_param is None and template_name == "uk_delivery_rates_promo":
        button_param = {"mode": "fixed", "value": "UK15DIS"}

    parameters = [{"type": "text", "text": str(r.get(col, ""))} for col in var_columns]
    # Prefer the real, rendered template body (what the recipient actually sees).
    # Fall back to a comma-joined list of the values, and only to the bare
    # template name if nothing else is available (e.g. very old campaigns).
    rendered = (
        _render_body_text(body_text, r, var_columns)
        or (", ".join(str(r.get(col, "")) for col in var_columns) if var_columns else None)
        or template_name
    )

    payload = {
        "messaging_product": "whatsapp",
        "to": phone,
        "type": "template",
        "template": {"name": template_name, "language": {"code": language}},
    }
    components = []
    if parameters:
        components.append({"type": "body", "parameters": parameters})
    btn_component = _button_component(r, button_param)
    if btn_component:
        components.append(btn_component)
    if components:
        payload["template"]["components"] = components

    if button_param and not btn_component:
        return {"phone": phone, "status": "failed",
                "detail": "Coupon code was empty for this row", "time": now_str}

    print(f"📤 Sending to {phone}: {json.dumps(payload, indent=2)}")

    try:
        resp = requests.post(
            f"{GRAPH_BASE}/{PHONE_NUMBER_ID}/messages",
            headers=graph_headers(), json=payload, timeout=20,
        )
        data = resp.json()
        if resp.status_code >= 400:
            err = data.get("error", {}).get("message", str(data))
            return {"phone": phone, "status": "failed", "detail": err, "time": now_str}
        wamid = (data.get("messages") or [{}])[0].get("id")
        contact_name = str(r.get(name_col, "")).strip() if name_col else None
        get_or_create_contact(phone, name=contact_name or None)
        save_message(phone, "outgoing", rendered, template_name, status="sent", wamid=wamid)
        return {"phone": phone, "status": "sent", "detail": "OK", "time": now_str}
    except requests.RequestException as e:
        return {"phone": phone, "status": "failed", "detail": str(e), "time": now_str}

def _advance_campaign(job_id):
    campaign = get_campaign(job_id)
    if not campaign:
        return None

    if campaign["status"] == "done":
        return {
            "job_id": job_id, "status": "done", "total": campaign["total"],
            "processed": campaign["processed"], "sent": campaign["sent"],
            "failed": campaign["failed"], "log": [], "log_count": campaign["processed"],
        }

    missing = missing_config()
    if missing:
        return {"error": f"Missing config: {', '.join(missing)}"}

    batch = get_campaign_records_batch(job_id, campaign["processed"], BATCH_SIZE)

    if not batch:
        finish_campaign(job_id)
        return {
            "job_id": job_id, "status": "done", "total": campaign["total"],
            "processed": campaign["processed"], "sent": campaign["sent"],
            "failed": campaign["failed"], "log": [], "log_count": campaign["processed"],
        }

    var_columns = json.loads(campaign["var_columns"] or "[]")
    button_param = json.loads(campaign["button_param"]) if campaign.get("button_param") else None
    processed, sent, failed = campaign["processed"], campaign["sent"], campaign["failed"]
    log_entries = []

    for i, item in enumerate(batch):
        r = item["row"]
        entry = _send_one(r, campaign["phone_col"], campaign["template_name"],
                           campaign["language"], var_columns, button_param,
                           body_text=campaign.get("body_text"),
                           name_col=campaign.get("name_col"))
        add_campaign_log(job_id, entry["phone"], entry["status"], entry["detail"], entry["time"], row=r)
        log_entries.append(entry)
        processed += 1
        if entry["status"] == "sent":
            sent += 1
        else:
            failed += 1
        if i < len(batch) - 1:
            time.sleep(SEND_DELAY_SECONDS)

    done = processed >= campaign["total"]
    update_campaign_progress(job_id, processed, sent, failed, status=("done" if done else "running"))
    if done:
        finish_campaign(job_id)

    return {
        "job_id": job_id, "status": "done" if done else "running",
        "total": campaign["total"], "processed": processed, "sent": sent,
        "failed": failed, "log": log_entries, "log_count": processed,
    }

@app.route("/api/send", methods=["POST"])
@login_required
def send_bulk():
    missing = missing_config()
    if missing:
        return jsonify({"error": f"Missing config: {', '.join(missing)}"}), 400

    body = request.get_json(force=True)
    cache_id = body.get("cache_id")
    phone_col = body.get("phone_col")
    template_name = body.get("template_name", "").strip()
    language = body.get("language", "en_US")
    var_columns = body.get("var_columns", [])
    button_param = body.get("button_param")
    body_text = body.get("body_text")
    name_col = body.get("name_col")

    upload = get_upload(cache_id)
    if not upload:
        return jsonify({"error": "Uploaded file not found — please re-upload"}), 400
    if not template_name:
        return jsonify({"error": "template_name is required"}), 400
    if not phone_col:
        return jsonify({"error": "phone_col is required"}), 400
    if button_param and button_param.get("mode") == "fixed" and not str(button_param.get("value", "")).strip():
        return jsonify({"error": "Coupon code value is required"}), 400
    if button_param and button_param.get("mode") == "column" and not button_param.get("column"):
        return jsonify({"error": "Coupon code column is required"}), 400

    records = upload["records"]
    if name_col:
        for r in records:
            raw_phone = r.get(phone_col)
            norm = normalize_phone(raw_phone)
            cname = str(r.get(name_col, "")).strip()
            if norm and cname:
                get_or_create_contact(norm, name=cname)

    job_id = uuid.uuid4().hex
    create_campaign(job_id, template_name, language, phone_col, var_columns, cache_id, len(records),
                     button_param=button_param, body_text=body_text, name_col=name_col)
    add_campaign_records(job_id, records)

    return jsonify({"job_id": job_id, "total": len(records)})

@app.route("/api/send/<job_id>/step", methods=["POST"])
@login_required
def send_step(job_id):
    result = _advance_campaign(job_id)
    if result is None:
        return jsonify({"error": "Unknown job id"}), 404
    if "error" in result:
        return jsonify(result), 400
    return jsonify(result)

@app.route("/api/status/<job_id>")
@login_required
def job_status(job_id):
    campaign = get_campaign(job_id)
    if not campaign:
        return jsonify({"error": "Unknown job id"}), 404
    since = int(request.args.get("since", 0))
    log = get_campaign_log(job_id)
    return jsonify({
        "job_id": job_id, "status": campaign["status"], "total": campaign["total"],
        "processed": campaign["processed"], "sent": campaign["sent"],
        "failed": campaign["failed"], "log": log[since:], "log_count": len(log),
    })

# ---------------------------------------------------------------------------
# 3b) Campaign history
# ---------------------------------------------------------------------------
@app.route("/api/campaigns")
@login_required
def campaigns_list():
    return jsonify(get_campaigns())

@app.route("/api/campaigns/<job_id>")
@login_required
def campaign_detail(job_id):
    campaign = get_campaign(job_id)
    if not campaign:
        return jsonify({"error": "Unknown campaign"}), 404
    campaign["log"] = get_campaign_log(job_id)
    return jsonify(campaign)

@app.route("/api/campaigns/<job_id>/export")
@login_required
def campaign_export(job_id):
    campaign = get_campaign(job_id)
    if not campaign:
        return jsonify({"error": "Unknown campaign"}), 404
    log = get_campaign_log(job_id)
    si = io.StringIO()
    writer = csv.writer(si)
    writer.writerow(["time", "phone", "status", "detail"])
    for entry in log:
        writer.writerow([entry["time"], entry["phone"], entry["status"], entry["detail"]])
    return Response(
        si.getvalue(),
        mimetype="text/csv",
        headers={"Content-Disposition": f'attachment; filename="campaign_{job_id[:8]}_log.csv"'},
    )

@app.route("/api/campaigns/<job_id>/retry", methods=["POST"])
@login_required
def campaign_retry(job_id):
    missing = missing_config()
    if missing:
        return jsonify({"error": f"Missing config: {', '.join(missing)}"}), 400

    campaign = get_campaign(job_id)
    if not campaign:
        return jsonify({"error": "Unknown campaign"}), 404

    failed_entries = get_campaign_log(job_id, only_failed=True)
    records = []
    for entry in failed_entries:
        if entry.get("row_json"):
            try:
                records.append(json.loads(entry["row_json"]))
            except (TypeError, ValueError):
                pass
    if not records:
        return jsonify({"error": "No retryable failed messages found"}), 400

    var_columns = json.loads(campaign["var_columns"] or "[]")
    button_param = json.loads(campaign["button_param"]) if campaign.get("button_param") else None
    new_job_id = uuid.uuid4().hex
    create_campaign(new_job_id, campaign["template_name"], campaign["language"],
                     campaign["phone_col"], var_columns, campaign.get("cache_id"), len(records),
                     button_param=button_param, body_text=campaign.get("body_text"),
                     name_col=campaign.get("name_col"))
    add_campaign_records(new_job_id, records)

    return jsonify({"job_id": new_job_id, "total": len(records), "retried_from": job_id})

# ---------------------------------------------------------------------------
# 4) Webhook (handles incoming messages, media, and statuses)
# ---------------------------------------------------------------------------
@app.route("/webhook", methods=["GET", "POST"])
def webhook():
    if request.method == "GET":
        mode = request.args.get("hub.mode")
        token = request.args.get("hub.verify_token")
        challenge = request.args.get("hub.challenge")
        if mode == "subscribe" and token == VERIFY_TOKEN:
            return challenge, 200
        return "Verification failed", 403

    data = request.get_json(force=True)
    if not data:
        return "OK", 200

    try:
        entry = data["entry"][0]
        changes = entry["changes"][0]
        value = changes["value"]

        if "messages" in value:
            for msg in value["messages"]:
                sender = msg.get("from")
                profile_name = msg.get("profile", {}).get("name")
                # Extract text or media
                text = msg.get("text", {}).get("body")
                image = msg.get("image", {})
                document = msg.get("document", {})
                media_type = None
                media_id = None
                content = text
                if image:
                    media_type = "image"
                    media_id = image.get("id")
                    content = "[Image]"
                elif document:
                    media_type = "document"
                    media_id = document.get("id")
                    content = f"[Document: {document.get('filename', 'file')}]"
                if sender:
                    contact = get_or_create_contact(sender, name=profile_name)
                    save_message(
                        phone=sender,
                        direction='incoming',
                        content=content or "",
                        template_name=None,
                        status='sent',
                        wamid=msg.get("id"),
                        media_type=media_type,
                        media_id=media_id,
                    )
                    display_name = (contact.get("name") if contact else None) or profile_name or sender
                    notify_body = content if content else "New message"
                    push_result = send_push_to_all(
                        f"💬 {display_name}",
                        notify_body[:120],
                        data={"phone": sender},
                    )
                    print("Push result for incoming message:", push_result, flush=True)

        if "statuses" in value:
            for st in value["statuses"]:
                wamid = st.get("id")
                status = st.get("status")
                if wamid and status:
                    update_message_status_by_wamid(wamid, status)
    except Exception as e:
        print("Webhook error:", e, flush=True)

    return "OK", 200

# ---------------------------------------------------------------------------
# 4b) Push notifications
# ---------------------------------------------------------------------------
@app.route("/api/push/vapid-public-key")
@login_required
def push_vapid_public_key():
    return jsonify({"public_key": VAPID_PUBLIC_KEY})

@app.route("/api/push/subscribe", methods=["POST"])
@login_required
def push_subscribe():
    data = request.get_json(force=True) or {}
    endpoint = data.get("endpoint")
    keys = data.get("keys") or {}
    if not endpoint or not keys.get("p256dh") or not keys.get("auth"):
        return jsonify({"error": "Invalid subscription"}), 400
    save_push_subscription(endpoint, keys["p256dh"], keys["auth"])
    return jsonify({"ok": True})

@app.route("/api/push/unsubscribe", methods=["POST"])
@login_required
def push_unsubscribe():
    data = request.get_json(force=True) or {}
    endpoint = data.get("endpoint")
    if endpoint:
        delete_push_subscription(endpoint)
    return jsonify({"ok": True})

@app.route("/api/push/test", methods=["POST"])
@login_required
def push_test():
    """Fires a real push through the same code path as an incoming WhatsApp
    reply, and reports back exactly what happened per subscribed device —
    so you can tell in one click whether the problem is missing VAPID keys,
    no subscribed device, a stale/mismatched subscription, or something
    else, instead of guessing."""
    result = send_push_to_all("🔔 Test notification", "If you see this, push is working.", data={})
    if result is None:
        return jsonify({"ok": False, "reason": "VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set"}), 200
    return jsonify(result), 200

# ---------------------------------------------------------------------------
# 5) Chat API (including reply, forward, delete, search, media upload)
# ---------------------------------------------------------------------------
@app.route("/api/contacts")
@login_required
def get_contacts():
    return jsonify(get_all_contacts())

@app.route("/api/messages/<phone>")
@login_required
def get_messages(phone):
    msgs = get_messages_for_contact(phone)
    mark_messages_read(phone)
    return jsonify(msgs)

@app.route("/api/media/upload", methods=["POST"])
@login_required
def upload_media():
    if "file" not in request.files:
        return jsonify({"error": "No file provided"}), 400
    f = request.files["file"]
    if f.filename == "":
        return jsonify({"error": "Empty filename"}), 400

    mime_type, _ = mimetypes.guess_type(f.filename)
    if not mime_type:
        mime_type = "application/octet-stream"

    files = {
        "file": (f.filename, f.stream, mime_type),
        "type": (None, mime_type),
        "messaging_product": (None, "whatsapp"),
    }
    headers = {"Authorization": f"Bearer {ACCESS_TOKEN}"}
    url = f"https://graph.facebook.com/{GRAPH_VERSION}/{PHONE_NUMBER_ID}/media"

    try:
        resp = requests.post(url, files=files, headers=headers)
        data = resp.json()
        if resp.status_code >= 400:
            return jsonify({"error": data.get("error", data)}), resp.status_code
        return jsonify({"media_id": data.get("id"), "mime_type": mime_type})
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route("/api/messages/<int:msg_id>/reply", methods=["POST"])
@login_required
def reply_to_message(msg_id):
    data = request.get_json(force=True)
    phone = data.get("phone")
    content = data.get("content", "").strip()
    media_id = data.get("media_id")
    media_type = data.get("media_type")  # "image", "document"
    agent_name = data.get("agent_name")

    if not phone:
        return jsonify({"error": "Phone required"}), 400
    if not content and not media_id:
        return jsonify({"error": "Either content or media is required"}), 400

    original = get_message_by_id(msg_id)
    if not original:
        return jsonify({"error": "Message not found"}), 404

    # Build payload
    payload = {"messaging_product": "whatsapp", "to": phone}
    if content:
        payload["type"] = "text"
        payload["text"] = {"body": content}
    else:
        payload["type"] = media_type or "image"
        payload[media_type or "image"] = {"id": media_id}

    try:
        resp = requests.post(
            f"{GRAPH_BASE}/{PHONE_NUMBER_ID}/messages",
            headers=graph_headers(), json=payload, timeout=20,
        )
        result = resp.json()
        if resp.status_code >= 400:
            return jsonify({"error": result.get("error", {}).get("message", str(result))}), resp.status_code
        wamid = (result.get("messages") or [{}])[0].get("id")
        saved = save_message(
            phone=phone,
            direction='outgoing',
            content=content or "",
            template_name=None,
            status='sent',
            wamid=wamid,
            reply_to_id=msg_id,
            media_type=media_type if media_id else None,
            media_id=media_id if media_id else None,
            agent_name=agent_name,
        )
        return jsonify({"success": True, "message": saved})
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route("/api/messages/<int:msg_id>/forward", methods=["POST"])
@login_required
def forward_message(msg_id):
    data = request.get_json(force=True)
    target_phone = data.get("target_phone")
    if not target_phone:
        return jsonify({"error": "target_phone required"}), 400

    original = get_message_by_id(msg_id)
    if not original:
        return jsonify({"error": "Message not found"}), 404

    # Re-send the same content/media
    payload = {"messaging_product": "whatsapp", "to": target_phone}
    if original.get('media_id'):
        payload["type"] = original.get('media_type', 'image')
        payload[original.get('media_type', 'image')] = {"id": original['media_id']}
    else:
        payload["type"] = "text"
        payload["text"] = {"body": original['content']}

    try:
        resp = requests.post(
            f"{GRAPH_BASE}/{PHONE_NUMBER_ID}/messages",
            headers=graph_headers(), json=payload, timeout=20,
        )
        result = resp.json()
        if resp.status_code >= 400:
            return jsonify({"error": result.get("error", {}).get("message", str(result))}), resp.status_code
        wamid = (result.get("messages") or [{}])[0].get("id")
        saved = save_message(
            phone=target_phone,
            direction='outgoing',
            content=original['content'] or "",
            template_name=None,
            status='sent',
            wamid=wamid,
            media_type=original.get('media_type'),
            media_id=original.get('media_id'),
        )
        return jsonify({"success": True, "message": saved})
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route("/api/messages/<int:msg_id>/delete", methods=["DELETE"])
@login_required
def delete_message_endpoint(msg_id):
    data = request.get_json(force=True) or {}
    delete_for_everyone = data.get("delete_for_everyone", False)
    phone = data.get("phone")

    if delete_for_everyone and not phone:
        return jsonify({"error": "phone required for delete for everyone"}), 400

    if delete_for_everyone:
        msg = get_message_by_id(msg_id)
        if not msg or not msg.get('wamid'):
            return jsonify({"error": "No wamid found"}), 400
        delete_url = f"{GRAPH_BASE}/{PHONE_NUMBER_ID}/messages/{msg['wamid']}"
        try:
            resp = requests.delete(delete_url, headers=graph_headers())
            if resp.status_code >= 400:
                return jsonify({"error": "Meta delete failed"}), resp.status_code
        except Exception as e:
            return jsonify({"error": str(e)}), 500

    success = delete_message(msg_id, delete_for_everyone)
    if not success:
        return jsonify({"error": "Message not found"}), 404
    return jsonify({"success": True})

@app.route("/api/search")
@login_required
def search():
    q = request.args.get("q", "")
    if len(q) < 2:
        return jsonify({"contacts": [], "messages": []})
    contacts, messages = search_messages(q)
    return jsonify({"contacts": contacts, "messages": messages})

# ---------------------------------------------------------------------------
# Reply endpoint (existing, extended with reply_to_id and media)
# ---------------------------------------------------------------------------
@app.route("/api/reply", methods=["POST"])
@login_required
def reply():
    data = request.get_json(force=True)
    phone = data.get("phone")
    message_type = data.get("type", "freeform")
    content = data.get("content", "").strip()
    template_name = data.get("template_name", "").strip()
    variables = data.get("variables", [])
    language = data.get("language", "en_US")
    reply_to_id = data.get("reply_to_id")
    media_id = data.get("media_id")
    media_type = data.get("media_type")
    agent_name = data.get("agent_name")

    if not phone:
        return jsonify({"error": "Phone is required"}), 400
    if message_type == "freeform" and not content and not media_id:
        return jsonify({"error": "Message content or media is required"}), 400
    if message_type == "template" and not template_name:
        return jsonify({"error": "template_name required for template message"}), 400

    if message_type == "freeform":
        last_in = get_last_incoming_message(phone)
        if last_in:
            last_time = datetime.fromisoformat(last_in['timestamp'])
            time_diff = (datetime.now(timezone.utc) - last_time).total_seconds()
            if time_diff > 24 * 3600:
                return jsonify({"error": "24-hour window expired. Use a template."}), 400
        else:
            return jsonify({"error": "No prior conversation; use a template."}), 400

    payload = {"messaging_product": "whatsapp", "to": phone}
    if message_type == "freeform":
        if content:
            payload["type"] = "text"
            payload["text"] = {"body": content}
        elif media_id:
            payload["type"] = media_type or "image"
            payload[media_type or "image"] = {"id": media_id}
        else:
            return jsonify({"error": "No content"}), 400
        stored_content = content or f"[{media_type}]"
    else:
        parameters = [{"type": "text", "text": str(v)} for v in variables]
        payload["type"] = "template"
        payload["template"] = {"name": template_name, "language": {"code": language}}
        if parameters:
            payload["template"]["components"] = [{"type": "body", "parameters": parameters}]
        stored_content = ", ".join(str(v) for v in variables) if variables else template_name

    try:
        resp = requests.post(
            f"{GRAPH_BASE}/{PHONE_NUMBER_ID}/messages",
            headers=graph_headers(), json=payload, timeout=20,
        )
        result = resp.json()
        if resp.status_code >= 400:
            error_msg = result.get("error", {}).get("message", str(result))
            save_message(phone, 'outgoing', stored_content,
                         template_name if message_type == 'template' else None,
                         status='failed', reply_to_id=reply_to_id, agent_name=agent_name)
            return jsonify({"error": error_msg}), resp.status_code
        wamid = (result.get("messages") or [{}])[0].get("id")
        saved = save_message(
            phone=phone,
            direction='outgoing',
            content=stored_content,
            template_name=template_name if message_type == 'template' else None,
            status='sent',
            wamid=wamid,
            reply_to_id=reply_to_id,
            media_type=media_type if media_id else None,
            media_id=media_id if media_id else None,
            agent_name=agent_name,
        )
        return jsonify({"success": True, "result": result, "message": saved})
    except requests.RequestException as e:
        return jsonify({"error": str(e)}), 500

# ---------------------------------------------------------------------------
# Team Members API
# ---------------------------------------------------------------------------
@app.route("/api/team", methods=["GET"])
@login_required
def get_team():
    return jsonify(get_team_members())

@app.route("/api/team", methods=["POST"])
@login_required
def add_team():
    data = request.get_json(force=True) or {}
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "Member name is required"}), 400
    member = add_team_member(name)
    return jsonify({"success": True, "member": member})

@app.route("/api/team/<name>", methods=["DELETE"])
@login_required
def remove_team(name):
    delete_team_member(name)
    return jsonify({"success": True})

# ---------------------------------------------------------------------------
# Personal Reply Logging API
# ---------------------------------------------------------------------------
@app.route("/api/messages/personal-reply", methods=["POST"])
@login_required
def log_personal_reply():
    data = request.get_json(force=True) or {}
    phone = data.get("phone")
    agent_name = (data.get("agent_name") or "").strip()
    app_type = (data.get("app_type") or "WhatsApp Business").strip()
    if not phone:
        return jsonify({"error": "Phone is required"}), 400
    if not agent_name:
        return jsonify({"error": "Agent name is required"}), 400

    mark_contact_handled(phone, agent_name, app_type)
    return jsonify({
        "success": True,
        "phone": phone,
        "agent_name": agent_name,
        "app_type": app_type
    })

@app.route("/api/messages/unmark-handled", methods=["POST"])
@login_required
def unmark_handled():
    data = request.get_json(force=True) or {}
    phone = data.get("phone")
    if not phone:
        return jsonify({"error": "Phone is required"}), 400
    unmark_contact_handled(phone)
    return jsonify({"success": True, "phone": phone})

# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------
if __name__ == "__main__":
    port = int(os.getenv("PORT", 5000))
    debug_mode = os.getenv("FLASK_DEBUG", "false").lower() == "true"
    app.run(host="0.0.0.0", port=port, debug=debug_mode)