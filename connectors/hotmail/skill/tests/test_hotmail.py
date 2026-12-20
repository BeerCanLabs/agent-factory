import json
import unittest

import hotmail


class HotmailSkillTests(unittest.TestCase):
    def test_tools_and_dry_run_search(self):
        names = [t["name"] for t in hotmail.tools()]
        self.assertEqual(names, ["search_mail", "create_draft", "send_email"])
        result = json.loads(hotmail.tools()[0]["handler"]({"dryRun": True}, {"dryRun": True}))
        self.assertTrue(result["ok"])
        self.assertTrue(result["dryRun"])
