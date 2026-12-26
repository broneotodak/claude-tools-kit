#!/usr/bin/env python3
"""
watchdog.py — the watcher of the watcher (NACA, v1 · 2026-09-25)

Runs OFF the office failure domain (root cron */10 on the neo-twin VPS). It
only talks to neo-brain and Twilio, never to EdgeXpert, so it still works when
the office loses power, EdgeXpert is unplugged, or Siti's WhatsApp is dead:

  intrusion-watch heartbeat older than 35 min  -> SMS "security judge silent"
  sentinel-edge   heartbeat older than 30 min  -> SMS "EdgeXpert silent"
  wa-line-watch   stale > 20 min or line != up -> SMS "Siti line down"
  neo-brain unreachable                        -> SMS "neo-brain unreachable"

One SMS per signal per 6 h, plus one "back" SMS when a signal clears. Its own
heartbeat is `watchdog-twin` (intrusion-watch pages if THAT goes stale, so the
two watch each other). Twilio creds come from the vault at run time via the
get_credential RPC; numbers from config.json next to this file.

Files: ~/.naca/watchdog/{config.json,state.json,watchdog.log}
Env:   $WATCHDOG_ENV (default ~/.naca/watchdog/.env) with NEO_BRAIN_URL + key,
       or point it at an env file already on the box.
"""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

DIR = os.environ.get("WATCHDOG_DIR", os.path.expanduser("~/.naca/watchdog"))
ENV_FILE = os.environ.get("WATCHDOG_ENV", os.path.join(DIR, ".env"))
CFG_FILE = os.path.join(DIR, "config.json")
STATE_FILE = os.path.join(DIR, "state.json")
NAME = os.environ.get("WATCHDOG_NAME", "watchdog-twin")
# Local, root-only copy of the Twilio SMS login (22-24 Dec 2026). WHY: on 21 Dec 2026 neo-brain was paused for ~6 h; this watcher noticed
# at once and tried to SMS Neo every 10 minutes, but every attempt failed because the Twilio login was fetched FROM neo-brain's vault at
# send time ("SMS failed: Name or service not known"). A watcher that must work when the database is down cannot depend on the database
# for the one secret it needs to speak. The copy is refreshed from the vault (at most once a day, only while the database is up).
CRED_CACHE = os.path.join(DIR, "twilio.json")
NTFY_FILE = os.path.join(DIR, "ntfy.json")   # {"topic": "<random>"}: second channel, a different vendor from Twilio (24 Dec 2026). The topic name is the secret.
CRED_MAX_AGE_H = 24
SMS_PREFIX = os.environ.get("WATCHDOG_SMS_PREFIX", "NACA watchdog (neo-twin): ")   # a test run sets "[TEST - NOT A REAL ALERT] "
NEO_SELF = "00000000-0000-0000-0000-000000000001"
COOLDOWN_H = 6
CHECKS = [  # agent_name, max age (min), plain-English label
    ("intrusion-watch", 35, "the security judge on EdgeXpert"),
    ("sentinel-edge", 30, "EdgeXpert's sentinel"),
    ("wa-line-watch", 20, "Siti's WhatsApp line watcher"),
]
DRY = "--dry-run" in sys.argv


def log(msg):
    line = f"[{datetime.now(timezone.utc).isoformat(timespec='seconds')}] {NAME} {msg}"
    print(line)


def load_env():
    env = {}
    try:
        for line in open(ENV_FILE):
            m = re.match(r"^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$", line)
            if m:
                env[m.group(1)] = m.group(2).strip("'\"")
    except FileNotFoundError:
        pass
    return env


def http(url, method="GET", headers=None, body=None, timeout=20):
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, r.read().decode()


def push(text):
    """One push to Neo's phone via ntfy.sh. True only if ntfy accepted it; no topic file = channel not set up = False (quietly)."""
    try:
        cfg_ = json.load(open(NTFY_FILE))
        topic = cfg_.get("topic")
        if not topic:
            return False
        req = urllib.request.Request(f"{cfg_.get('server', 'https://ntfy.sh')}/{topic}", data=text[:900].encode(), method="POST",
                                     headers={"Title": "NACA watchdog (neo-twin)", "Priority": "urgent", "Tags": "rotating_light"})
        with urllib.request.urlopen(req, timeout=15) as r:
            return 200 <= r.status < 300
    except Exception as e:
        log(f"push failed: {type(e).__name__}")
        return False


def read_cred_cache():
    try:
        d = json.load(open(CRED_CACHE))
        return d if d.get("sid") and d.get("token") else {}
    except Exception:
        return {}


def write_cred_cache(sid, token):
    """Atomic, mode 0600 from the first byte (never world-readable, even briefly). Never logs the values."""
    tmp = CRED_CACHE + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({"sid": sid, "token": token, "saved_at": time.time()}, f)
    os.chmod(tmp, 0o600)
    os.replace(tmp, CRED_CACHE)


def fetch_twilio_from_vault(url, H):
    def cred(t):
        body = json.dumps({"p_owner_id": NEO_SELF, "p_service": "twilio", "p_credential_type": t, "p_environment": "production"}).encode()
        _, out = http(f"{url}/rest/v1/rpc/get_credential", "POST", H, body)
        rows_ = json.loads(out)
        return rows_[0]["credential_value"] if rows_ else None
    sid, tok = cred("account_sid"), cred("auth_token")
    if sid and tok:
        write_cred_cache(sid, tok)
    return sid, tok


def main():
    os.makedirs(DIR, exist_ok=True)
    env = load_env()
    url = (env.get("NEO_BRAIN_URL") or "").rstrip("/")
    key = env.get("NEO_BRAIN_SERVICE_ROLE_KEY") or env.get("NEO_BRAIN_KEY")
    if not url or not key:
        log(f"no NEO_BRAIN_URL/key in {ENV_FILE}")
        return 2
    H = {"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    try:
        cfg = json.load(open(CFG_FILE))
    except Exception:
        cfg = {}
    try:
        state = json.load(open(STATE_FILE))
    except Exception:
        state = {}
    state.setdefault("last_alerts", {})
    state.setdefault("active", {})
    now = time.time()
    problems = {}  # key -> text

    # 1. neo-brain reachable + the three heartbeats
    names = ",".join(f'"{c[0]}"' for c in CHECKS)
    try:
        code, txt = http(f"{url}/rest/v1/agent_heartbeats?select=agent_name,reported_at,meta&agent_name=in.({names})", headers=H)
        rows = {r["agent_name"]: r for r in json.loads(txt)}
    except Exception as e:
        rows = None
        problems["brain"] = f"neo-brain unreachable from neo-twin ({type(e).__name__}). Either Supabase is down or its key was revoked."
    ages = {}
    if rows is not None:
        for agent, max_min, label in CHECKS:
            r = rows.get(agent)
            age = (now - datetime.fromisoformat(r["reported_at"].replace("Z", "+00:00")).timestamp()) / 60 if r else None
            ages[agent] = None if age is None else round(age)
            if age is None or age > max_min:
                problems[f"stale:{agent}"] = f"{label} has not reported for {'ever' if age is None else str(round(age)) + ' min'} (limit {max_min}). If EdgeXpert is off, Siti and the security judge are both dark."
            if agent == "wa-line-watch" and r and (r.get("meta") or {}).get("line_state") not in (None, "up"):
                problems["siti:line"] = f"Siti's WhatsApp line is {r['meta'].get('line_state')} (wa-line-watch). WhatsApp alerts cannot reach you right now."

    # 2. SMS via Twilio (creds from the vault RPC, numbers from config.json)
    def sms_twilio(text):
        if DRY:
            log(f"DRY SMS -> {text[:120]}")
            return True
        frm, to = cfg.get("sms_from"), cfg.get("sms_to")
        if not frm or not to:
            log("no sms_from/sms_to in config.json — cannot SMS")
            return False
        import base64

        def send_with(sid, tok):
            auth = "Basic " + base64.b64encode(f"{sid}:{tok}".encode()).decode()
            body = urllib.parse.urlencode({"From": frm, "To": to, "Body": text[:300]}).encode()
            code, _ = http(f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json", "POST", {"Authorization": auth, "Content-Type": "application/x-www-form-urlencoded"}, body)
            return code in (200, 201)

        try:
            c = read_cred_cache()
            if c:
                try:
                    return send_with(c["sid"], c["token"])     # works with neo-brain down: no database call at all
                except urllib.error.HTTPError as e:
                    if e.code not in (401, 403):
                        raise
                    log("SMS: local Twilio login refused (rotated?) — trying the vault")
            sid, tok = fetch_twilio_from_vault(url, H)         # no local copy yet, or it was refused: needs neo-brain
            return bool(sid and tok) and send_with(sid, tok)
        except Exception as e:
            log(f"SMS failed: {type(e).__name__}: {str(e)[:120]}")
            return False

    def sms(text):
        # Both channels, independently; delivered if EITHER got through, so a dead Twilio account cannot hide an alert.
        a = sms_twilio(text)
        b = True if DRY else push(text)
        return a or b

    sent = 0
    for k, text in problems.items():
        last = state["last_alerts"].get(k, 0)
        state["active"][k] = True
        if now - last < COOLDOWN_H * 3600:
            continue
        if sms(f"{SMS_PREFIX}{text}"):
            state["last_alerts"][k] = now
            sent += 1
            log(f"SMS sent: {k}")
    for k in list(state["active"].keys()):
        if state["active"].get(k) and k not in problems:
            state["active"][k] = False
            if sms(f"{SMS_PREFIX}back to normal — {k.split(':')[-1]} is reporting again."):
                log(f"recovery SMS: {k}")

    if not DRY:
        json.dump(state, open(STATE_FILE, "w"))
        try:
            os.chmod(STATE_FILE, 0o600)
        except Exception:
            pass
    # 2b. keep the local Twilio copy fresh: only while neo-brain answers, at most once a day (each vault read is audited)
    if rows is not None and not DRY:
        try:
            c = read_cred_cache()
            if not c or time.time() - float(c.get("saved_at", 0)) > CRED_MAX_AGE_H * 3600:
                fetch_twilio_from_vault(url, H)
                log("local Twilio login refreshed from the vault")
        except Exception as e:
            log(f"local Twilio refresh skipped: {type(e).__name__}")

    # 3. own heartbeat (only if neo-brain is reachable)
    if rows is not None and not DRY:
        meta = {"version": "watchdog-v1.0", "ages_min": ages, "problems": list(problems.keys()), "sms_sent": sent, "host": "neo-twin"}
        body = json.dumps({"agent_name": NAME, "status": "degraded" if problems else "ok", "reported_at": datetime.now(timezone.utc).isoformat(), "meta": meta}).encode()
        try:
            http(f"{url}/rest/v1/agent_heartbeats?on_conflict=agent_name", "POST", {**H, "Prefer": "resolution=merge-duplicates,return=minimal"}, body)
        except Exception as e:
            log(f"heartbeat failed: {e}")
    log(f"ages={ages} problems={list(problems.keys()) or '-'} sms={sent}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
