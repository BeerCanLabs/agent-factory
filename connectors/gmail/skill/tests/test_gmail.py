import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import gmail

SKILL_ROOT = Path(__file__).resolve().parents[1]


class GmailSkillTests(unittest.TestCase):
    def test_tools_and_dry_run_search(self):
        names = [t["name"] for t in gmail.tools()]
        self.assertEqual(names, ["search_mail", "create_draft", "list_calendars", "list_calendar_events"])
        result = json.loads(gmail.tools()[0]["handler"]({"dryRun": True}, {"dryRun": True}))
        self.assertTrue(result["ok"])
        self.assertTrue(result["dryRun"])

    def test_send_stays_gated(self):
        import gmail_api

        result = gmail_api.send_message("a@example.com", "Hi", "Body")
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "SendGated")

    def test_calendar_read_dry_run(self):
        tools = {t["name"]: t for t in gmail.tools()}
        calendars = json.loads(tools["list_calendars"]["handler"]({"dryRun": True}, {"dryRun": True}))
        events = json.loads(tools["list_calendar_events"]["handler"]({"dryRun": True}, {"dryRun": True}))
        self.assertTrue(calendars["ok"])
        self.assertTrue(calendars["dryRun"])
        self.assertEqual(calendars["calendars"], [])
        self.assertTrue(events["ok"])
        self.assertTrue(events["dryRun"])
        self.assertEqual(events["events"], [])

    def test_calendar_skill_does_not_hardcode_google_hosts(self):
        text = (SKILL_ROOT / "calendar_api.py").read_text(encoding="utf-8")
        for host in ("calendar.google.com", "www.googleapis.com", "googleapis.com"):
            self.assertNotIn(host, text)
        self.assertNotIn("htmlLink", text)
        self.assertIn("GOOGLE_CALENDAR_BASE_URL", (SKILL_ROOT / "google_gatekeeper_egress.py").read_text(encoding="utf-8"))
        self.assertIn("gw.CALENDAR", text)

    def test_thread_link_is_a_browser_url(self):
        import gmail_api

        self.assertEqual(
            gmail_api.thread_link("abc123"),
            "https://mail.google.com/mail/u/0/#all/abc123",
        )
        self.assertEqual(
            gmail_api.thread_link("id/with space"),
            "https://mail.google.com/mail/u/0/#all/id%2Fwith%20space",
        )
