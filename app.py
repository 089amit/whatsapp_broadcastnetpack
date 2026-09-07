import os
import re
import io
import csv
import json
import time
import uuid
import secrets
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

from database import (
    init_db, get_or_create_contact, save_message, get_messages_for_contact,
    get_all_contacts, mark_messages_read, get_last_incoming_message,
    create_campaign, add_campaign_records, get_campaign_records_batch,
    update_campaign_progress, finish_campaign, add_campaign_log,
    get_campaigns, get_campaign, get_campaign_log, update_message_status_by_wamid,
    save_upload, get_upload,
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
    print(
        "WARNING: SECRET_KEY is not set — using a random one for this process "
        "only. On a serverless host this means people get logged out any time "
        "a new instance spins up. Set a fixed SECRET_KEY before deploying."
    )
app.secret_key = _secret_key_env or secrets.token_hex(32)

SAMPLES_DIR = os.path.join(os.path.dirname(__file__), "samples")
VERIFY_TOKEN = os.getenv("VERIFY_TOKEN", "")

# Initialize database (safe/idempotent — runs on every cold start)
init_db()


def graph_headers():
    return {
        "Authorization": f"Bearer {ACCESS_TOKEN}",
        "Content-Type": "application/json",
    }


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
    """
    Convert any phone input to a canonical E.164 string with leading '+'.
    Returns None if the number is invalid or too short.
    """
    if raw is None:
        return None
    s = str(raw).strip()
    # Remove all non-digit characters except '+'
    s = re.sub(r"[^\d+]", "", s)
    # Replace 00 with + (common international prefix)
    if s.startswith("00"):
        s = "+" + s[2:]
    # Ensure a leading '+'
    if not s.startswith("+"):
        s = "+" + s.lstrip("+")
    # Basic length check: at least 8 digits after the '+'
    if len(s) < 9:  # '+' + at least 8 digits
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
                return jsonify({"error": "Login is not configured. Set APP_USERNAME and APP_PASSWORD_HASH."}), 503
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
            error = "Login is not configured. Set APP_USERNAME and APP_PASSWORD_HASH."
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


# ---------------------------------------------------------------------------
# Static pages
# ---------------------------------------------------------------------------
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

    records = df.to_dict(orient="records")

    cache_id = uuid.uuid4().hex
    save_upload(cache_id, columns, records, phone_col_guess)

    valid = sum(1 for r in records if normalize_phone(r.get(phone_col_guess, "")))

    return jsonify({
        "cache_id": cache_id,
        "columns": columns,
        "phone_col_guess": phone_col_guess,
        "row_count": len(records),
        "valid_phone_count": valid,
        "preview": records[:10],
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
# 3) Send bulk — one small batch per request, driven by client polling
# ---------------------------------------------------------------------------
def _button_component(r, button_param):
    """
    Build the button component for a COPY_CODE button.
    Meta requires sub_type = 'copy_code' (lowercase) and the coupon_code parameter.
    Returns None if button_param is missing or the code is empty.
    """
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
        "sub_type": "copy_code",          # ✅ Must be lowercase
        "index": 0,
        "parameters": [{"type": "coupon_code", "coupon_code": code}],
    }


def _send_one(r, phone_col, template_name, language, var_columns, button_param=None):
    """Send a single templated message. Returns a campaign_log-shaped dict."""
    raw_phone = r.get(phone_col, "")
    phone = normalize_phone(raw_phone)
    now_str = datetime.now().strftime("%H:%M:%S")

    if not phone:
        name_for_log = r.get(phone_col, "") or "unknown"
        return {"phone": name_for_log, "status": "failed",
                "detail": "Invalid or missing phone number", "time": now_str}

    # --- FALLBACK: if button_param is None but we know this template has a Copy Code button ---
    # This ensures the button is always added for this template, even if frontend detection fails.
    # You can remove this block once you're confident the frontend sends button_param correctly.
    if button_param is None and template_name == "uk_delivery_rates_promo":
        # You can read the value from the row if you have a coupon_code column, or hardcode it.
        # Here we assume the code is fixed "UK15DIS" (your template's example code).
        # If your spreadsheet has a coupon_code column, you could use:
        # button_param = {"mode": "column", "column": "coupon_code"}
        button_param = {"mode": "fixed", "value": "UK15DIS"}
        print(f"🔧 FALLBACK: forced button_param for {template_name}: {button_param}")
    # --------------------------------------------------------------------------------

    parameters = [{"type": "text", "text": str(r.get(col, ""))} for col in var_columns]
    rendered = ", ".join(str(r.get(col, "")) for col in var_columns) or template_name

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
                "detail": "Coupon code was empty for this row — message not sent", "time": now_str}

    # Debug: log the payload to server logs (Vercel console or local terminal)
    print(f"🔍 Sending to {phone}: {json.dumps(payload, indent=2)}")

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
        get_or_create_contact(phone)
        save_message(phone, "outgoing", rendered, template_name, status="sent", wamid=wamid)
        return {"phone": phone, "status": "sent", "detail": "OK", "time": now_str}
    except requests.RequestException as e:
        return {"phone": phone, "status": "failed", "detail": str(e), "time": now_str}


def _advance_campaign(job_id):
    """Process the next batch of a campaign. Returns the status payload the
    frontend polls for, or None if the job_id doesn't exist."""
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
                           campaign["language"], var_columns, button_param)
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
    button_param = body.get("button_param")  # {"mode":"fixed","value":...} or {"mode":"column","column":...}

    print(f"🔍 Received button_param: {button_param}")

    upload = get_upload(cache_id)
    if not upload:
        return jsonify({"error": "Uploaded file not found — please re-upload"}), 400
    if not template_name:
        return jsonify({"error": "template_name is required"}), 400
    if not phone_col:
        return jsonify({"error": "phone_col is required"}), 400
    if button_param and button_param.get("mode") == "fixed" and not str(button_param.get("value", "")).strip():
        return jsonify({"error": "Coupon code value is required for the Copy Code button"}), 400
    if button_param and button_param.get("mode") == "column" and not button_param.get("column"):
        return jsonify({"error": "Coupon code column is required for the Copy Code button"}), 400

    records = upload["records"]
    job_id = uuid.uuid4().hex
    create_campaign(job_id, template_name, language, phone_col, var_columns, cache_id, len(records),
                     button_param=button_param)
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
    """Read-only snapshot — does not advance the job. Used for resuming a
    campaign that was left running in a previous browser session."""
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
# 3b) Campaign history — list / detail / CSV export / retry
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
        return jsonify({"error": "No retryable failed messages found for this campaign"}), 400

    var_columns = json.loads(campaign["var_columns"] or "[]")
    button_param = json.loads(campaign["button_param"]) if campaign.get("button_param") else None
    new_job_id = uuid.uuid4().hex
    create_campaign(new_job_id, campaign["template_name"], campaign["language"],
                     campaign["phone_col"], var_columns, campaign.get("cache_id"), len(records),
                     button_param=button_param)
    add_campaign_records(new_job_id, records)

    return jsonify({"job_id": new_job_id, "total": len(records), "retried_from": job_id})


# ---------------------------------------------------------------------------
# 4) Webhook (receives incoming messages — saves to DB)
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
                text = msg.get("text", {}).get("body")
                profile_name = msg.get("profile", {}).get("name")  # <-- capture name
                if sender and text is not None:
                    get_or_create_contact(sender, name=profile_name)  # <-- pass name
                    save_message(phone=sender, direction='incoming', content=text,
                                 status='sent', template_name=None)

        if "statuses" in value:
            for st in value["statuses"]:
                wamid = st.get("id")
                status = st.get("status")
                if wamid and status:
                    update_message_status_by_wamid(wamid, status)
    except Exception as e:
        print("Webhook error:", e)

    return "OK", 200


# ---------------------------------------------------------------------------
# 5) Chat API (contacts, messages, reply)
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

    if not phone:
        return jsonify({"error": "Phone is required"}), 400
    if message_type == "freeform" and not content:
        return jsonify({"error": "Message content is required"}), 400
    if message_type == "template" and not template_name:
        return jsonify({"error": "template_name required for template message"}), 400

    if message_type == "freeform":
        last_in = get_last_incoming_message(phone)
        if last_in:
            last_time = datetime.fromisoformat(last_in['timestamp'])
            # Compare with current UTC time (timezone-aware)
            time_diff = (datetime.now(timezone.utc) - last_time).total_seconds()
            if time_diff > 24 * 3600:
                return jsonify({"error": "Cannot send free-form: 24-hour window expired. Use a template."}), 400
        else:
            return jsonify({"error": "No prior conversation; free-form requires a recent incoming message. Use a template."}), 400

    payload = {"messaging_product": "whatsapp", "to": phone}
    if message_type == "freeform":
        payload["type"] = "text"
        payload["text"] = {"body": content}
        stored_content = content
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
                         template_name if message_type == 'template' else None, status='failed')
            return jsonify({"error": error_msg}), resp.status_code
        wamid = (result.get("messages") or [{}])[0].get("id")
        save_message(phone, 'outgoing', stored_content,
                     template_name if message_type == 'template' else None,
                     status='sent', wamid=wamid)
        return jsonify({"success": True, "result": result})
    except requests.RequestException as e:
        return jsonify({"error": str(e)}), 500


if __name__ == "__main__":
    port = int(os.getenv("PORT", 5000))
    debug_mode = os.getenv("FLASK_DEBUG", "false").lower() == "true"
    if not login_configured():
        print("WARNING: APP_USERNAME / APP_PASSWORD_HASH are not set — every page will return 503.")
    app.run(host="0.0.0.0", port=port, debug=debug_mode)