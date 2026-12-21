import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import gmail


class GmailSkillTests(unittest.TestCase):
    def test_tools_and_dry_run_search(self):
        names = [t["name"] for t in gmail.tools()]
        self.assertEqual(names, ["search_mail", "create_draft"])
        result = json.loads(gmail.tools()[0]["handler"]({"dryRun": True}, {"dryRun": True}))
        self.assertTrue(result["ok"])
        self.assertTrue(result["dryRun"])

    def test_send_stays_gated(self):
        import gmail_api

        result = gmail_api.send_message("a@example.com", "Hi", "Body")
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "SendGated")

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
