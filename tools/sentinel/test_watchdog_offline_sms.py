"""Tests for watchdog.py's local Twilio copy (the 21 Dec 2026 fix). Run:  python3 -m unittest tools/sentinel/test_watchdog_offline_sms.py -v
Everything is faked: no network, no Twilio, no SMS. Uses a throwaway WATCHDOG_DIR."""
import importlib.util
import io
import json
import os
import stat
import tempfile
import time
import unittest
import urllib.error

TMP = tempfile.mkdtemp(prefix="watchdog-test-")
os.environ["WATCHDOG_DIR"] = TMP
os.environ["WATCHDOG_ENV"] = os.path.join(TMP, "env")
open(os.environ["WATCHDOG_ENV"], "w").write("NEO_BRAIN_URL=https://brain.example.test\nNEO_BRAIN_SERVICE_ROLE_KEY=fake-key\n")
_spec = importlib.util.spec_from_file_location("watchdog", os.path.join(os.path.dirname(__file__), "watchdog.py"))
W = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(W)

NOW_ISO = time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime())
HEARTBEATS = json.dumps([{"agent_name": n, "reported_at": NOW_ISO, "meta": {"line_state": "up"}} for n in ("intrusion-watch", "sentinel-edge", "wa-line-watch")])


class Fake:
    """Stands in for W.http: brain up/down, Twilio ok/401, records every call (never the secret values)."""
    def __init__(self, brain_up=True, twilio_status=201, vault_creds=("ACvault", "tokvault")):
        self.brain_up, self.twilio_status, self.vault_creds = brain_up, twilio_status, vault_creds
        self.calls = []

    def __call__(self, url, method="GET", headers=None, body=None, timeout=20):
        self.calls.append(("twilio" if "twilio.com" in url else "vault" if "get_credential" in url else "brain", url.split("?")[0][-40:]))
        if "twilio.com" in url:
            if self.twilio_status in (200, 201):
                return self.twilio_status, "{}"
            raise urllib.error.HTTPError(url, self.twilio_status, "refused", {}, io.BytesIO(b""))
        if not self.brain_up:
            raise urllib.error.URLError("[Errno -2] Name or service not known")
        if "get_credential" in url:
            t = json.loads(body)["p_credential_type"]
            return 200, json.dumps([{"credential_value": self.vault_creds[0] if t == "account_sid" else self.vault_creds[1]}])
        if "agent_heartbeats?on_conflict" in url:
            return 201, ""
        return 200, HEARTBEATS

    def n(self, kind):
        return sum(1 for k, _ in self.calls if k == kind)


class T(unittest.TestCase):
    def setUp(self):
        for f in ("twilio.json", "twilio.json.tmp", "state.json", "watchdog.log"):
            try:
                os.remove(os.path.join(TMP, f))
            except FileNotFoundError:
                pass
        json.dump({"sms_from": "+10000000000", "sms_to": "+60100000000"}, open(os.path.join(TMP, "config.json"), "w"))
        W.DRY = False

    def run_main(self, fake):
        W.http = fake
        return W.main()

    def test_outage_with_local_copy_still_sends_the_sms_without_touching_the_database(self):
        W.write_cred_cache("ACcache", "tokcache")
        f = Fake(brain_up=False)
        self.run_main(f)
        self.assertEqual(f.n("twilio"), 1, "the SMS was sent")
        self.assertEqual(f.n("vault"), 0, "no vault call while the database is down")
        st = json.load(open(os.path.join(TMP, "state.json")))
        self.assertIn("brain", st["last_alerts"], "alert recorded, so the 6 h cooldown applies")

    def test_outage_without_a_local_copy_fails_quietly_and_retries_next_run(self):
        f = Fake(brain_up=False)
        self.run_main(f)
        self.assertEqual(f.n("twilio"), 0)
        st = json.load(open(os.path.join(TMP, "state.json")))
        self.assertNotIn("brain", st["last_alerts"], "not marked sent: it tries again in 10 minutes")

    def test_database_up_and_no_copy_creates_the_local_copy_root_only(self):
        f = Fake(brain_up=True)
        self.run_main(f)
        p = os.path.join(TMP, "twilio.json")
        self.assertTrue(os.path.exists(p))
        self.assertEqual(stat.S_IMODE(os.stat(p).st_mode), 0o600)
        self.assertEqual(W.read_cred_cache()["sid"], "ACvault")
        self.assertEqual(f.n("twilio"), 0, "healthy fleet: no SMS")

    def test_fresh_copy_is_not_refetched_every_run(self):
        W.write_cred_cache("ACcache", "tokcache")
        f = Fake(brain_up=True)
        self.run_main(f)
        self.assertEqual(f.n("vault"), 0, "each vault read is audited: only refresh daily")

    def test_stale_copy_is_refreshed_while_the_database_is_up(self):
        W.write_cred_cache("ACold", "tokold")
        d = json.load(open(W.CRED_CACHE)); d["saved_at"] = time.time() - 26 * 3600; json.dump(d, open(W.CRED_CACHE, "w"))
        f = Fake(brain_up=True)
        self.run_main(f)
        self.assertEqual(W.read_cred_cache()["sid"], "ACvault")

    def test_rotated_login_refused_by_twilio_falls_back_to_the_vault(self):
        W.write_cred_cache("ACold", "tokold")
        calls = {"n": 0}
        base = Fake(brain_up=True)
        def http(url, *a, **k):
            if "twilio.com" in url:
                calls["n"] += 1
                if calls["n"] == 1:
                    raise urllib.error.HTTPError(url, 401, "refused", {}, io.BytesIO(b""))
                return 201, "{}"
            return base(url, *a, **k)
        W.http = http
        # force a problem so an SMS is attempted: stale heartbeats
        old = W.CHECKS
        try:
            W.CHECKS = [("nobody", 1, "a thing that never reports")]
            W.main()
        finally:
            W.CHECKS = old
        self.assertEqual(calls["n"], 2, "refused once, retried with the vault copy")
        self.assertEqual(W.read_cred_cache()["sid"], "ACvault")

    def test_secrets_are_never_written_to_the_log(self):
        W.write_cred_cache("ACsecretsid", "SECRETTOKEN123")
        self.run_main(Fake(brain_up=False))
        log = open(os.path.join(TMP, "watchdog.log")).read() if os.path.exists(os.path.join(TMP, "watchdog.log")) else ""
        self.assertNotIn("SECRETTOKEN123", log)
        self.assertNotIn("ACsecretsid", log)

    def test_sms_prefix_can_mark_a_test_run(self):
        self.assertTrue(W.SMS_PREFIX.startswith("NACA watchdog") or W.SMS_PREFIX.startswith("[TEST"))

    def test_push_is_a_second_channel_and_counts_as_delivered_when_twilio_is_dead(self):
        json.dump({"topic": "naca-test-topic"}, open(os.path.join(TMP, "ntfy.json"), "w"))
        W.write_cred_cache("ACcache", "tokcache")
        pushed = []
        real_urlopen = W.urllib.request.urlopen
        class R:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *a): return False
        W.urllib.request.urlopen = lambda req, timeout=15: (pushed.append(req.full_url), R())[1]
        try:
            f = Fake(brain_up=False, twilio_status=401)   # database down AND Twilio inactive: the real 21-24 Dec situation
            self.run_main(f)
        finally:
            W.urllib.request.urlopen = real_urlopen
        self.assertEqual(pushed, ["https://ntfy.sh/naca-test-topic"])
        st = json.load(open(os.path.join(TMP, "state.json")))
        self.assertIn("brain", st["last_alerts"], "push alone marks it delivered")

    def test_no_topic_file_means_no_push_and_no_crash(self):
        try:
            os.remove(os.path.join(TMP, "ntfy.json"))
        except FileNotFoundError:
            pass
        self.assertFalse(W.push("x"))


if __name__ == "__main__":
    unittest.main()
