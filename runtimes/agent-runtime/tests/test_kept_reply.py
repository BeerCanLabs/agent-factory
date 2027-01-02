"""TSK-743: a wake that asks with keepReply stores the agent's final answer as output.reply; other runs do not."""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from runtime import loop  # noqa: E402
from test_runtime import Base, HELPER, helper_turn, turn  # noqa: E402

AGENT = {"soul": "You are Flo.", "memory": {"archetype": "purpose-built"}, "skills": []}


def wake_input(message="Onboard the product.", **extra):
    return {"event": {"type": "product-saved"}, "source": "product-portal", "startKey": "k", "message": message, "keepReply": True,
            "caller": {"actor": "user:pat", "roles": ["operator"]}, **extra}


def says(text):
    return lambda m, t: {"role": "assistant", "content": text}


class TestKeptReply(Base):
    def test_a_wake_that_asks_stores_the_final_answer(self):
        answer = 'Done.\n\n```json\n{"onboarding": {"repo": "acme/notes"}}\n```'
        code, _, result = self.wake(AGENT, [wake_input()], says(answer))
        self.assertEqual(code, 0)
        self.assertEqual(result["output"]["reply"], answer)
        self.assertEqual(result["output"]["summary"], "handled 1 turn(s)")

    def test_a_wake_that_does_not_ask_stores_no_answer(self):
        plain = wake_input()
        del plain["keepReply"]
        for payload in (plain, wake_input(keepReply=False), wake_input(keepReply="true"), wake_input(keepReply=1)):
            code, _, result = self.wake(AGENT, [payload], says("Hello."))
            self.assertEqual(code, 0)
            self.assertNotIn("reply", result["output"], payload)

    def test_other_runs_store_no_answer(self):
        for payload in (
            {**turn("hi"), "keepReply": True},
            {"message": "a webhook", "keepReply": True},
            wake_input(source="schedule", scheduleId="s1"),
            wake_input(replyTo={"channel": "discord", "channelId": "1"}, turnId="t1"),
            wake_input(turnId="t1"),
        ):
            code, _, result = self.wake(AGENT, [payload], says("Hello."))
            self.assertEqual(code, 0)
            self.assertNotIn("reply", result["output"], payload)
        self.assertFalse(loop.keeps_reply(wake_input(factoryKind="conversation-request")))

    def test_helpers_keep_their_own_behaviour(self):
        long = "x" * (loop.MAX_HELPER_REPLY_CHARS + 10)
        _, _, result = self.wake(HELPER, [helper_turn(caller={"actor": "user:pat"})], says(long))
        self.assertEqual(result["output"]["reply"], loop.capped_helper_reply(long))

    def test_a_large_map_fits_whole(self):
        text = json.dumps({"intentMap": {"epics": [{"note": "y" * 1000}] * 80}}, indent=2)
        self.assertLess(len(text), loop.MAX_KEPT_REPLY_CHARS)
        self.assertEqual(loop.capped_kept_reply(text), text)

    def test_a_long_answer_keeps_its_end(self):
        tail = '```json\n{"onboarding": {"repo": "acme/notes"}}\n```'
        _, _, result = self.wake(AGENT, [wake_input()], says("A" * loop.MAX_KEPT_REPLY_CHARS + tail))
        reply = result["output"]["reply"]
        self.assertEqual(len(reply), loop.MAX_KEPT_REPLY_CHARS)
        self.assertTrue(reply.startswith(loop.KEPT_REPLY_TRUNCATION))
        self.assertTrue(reply.endswith(tail))

    def test_an_answer_that_grows_when_encoded_still_fits_the_result_limit(self):
        reply = loop.capped_kept_reply("\u0001" * loop.MAX_KEPT_REPLY_CHARS)
        self.assertLessEqual(len(json.dumps(reply, ensure_ascii=False).encode()), loop.MAX_KEPT_REPLY_BYTES)


if __name__ == "__main__":
    unittest.main()
