import json
import unittest

import discord


class DiscordSkillTests(unittest.TestCase):
    def test_dry_run_post(self):
        result = json.loads(discord.tools()[0]["handler"]({"channelId": "0", "content": "hi", "dryRun": True}, {"dryRun": True}))
        self.assertTrue(result["ok"])
        self.assertTrue(result["dryRun"])
