"""A turn the model provider's safety filter blocks must not lock the conversation (finish_reason content_filter)."""
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from runtime import loop  # noqa: E402
from runtime.factory import Factory  # noqa: E402
from runtime.mind import SET_ASIDE_NOTE, open_mind  # noqa: E402

BLOCKED = "Sorry, the model cannot answer this request."


def turn(text, actor="user:pat"):
    return {"message": text, "caller": {"actor": actor, "name": "Pat"}, "turnId": "t1", "replyTo": {"channel": "console"}}


def ok(text):
    return {"role": "assistant", "content": text, "finish_reason": "stop"}


def blocked():
    return {"role": "assistant", "content": BLOCKED, "finish_reason": "content_filter"}


class Stub:
    owners: list = []
    memory_dir = None
    timezone = None
    facts = None

    def __init__(self, answer):
        self.answer = answer
        self.seen: list[list[dict]] = []

    def complete(self, messages, tools=None):
        self.seen.append([dict(m) for m in messages])
        return self.answer(messages)


def poisoned(messages):
    """The provider blocks any request that carries the flagged earlier message."""
    if any(m.get("role") == "user" and "flagged words" in str(m.get("content")) for m in messages):
        return blocked()
    return ok(f"answer to: {messages[-1]['content']}")


class ModelClientCarriesFinishReason(unittest.TestCase):
    def test_finish_reason_from_the_chat_completion_reaches_the_loop(self):
        factory = Factory({"FACTORY_MODEL_BASE_URL": "http://models.invalid/v1"})
        factory._call = lambda method, url, body=None, timeout=300: {
            "choices": [{"message": {"role": "assistant", "content": BLOCKED}, "finish_reason": "content_filter"}]
        }
        answer = factory.complete([{"role": "user", "content": "hi"}])
        self.assertEqual(answer["finish_reason"], "content_filter")
        self.assertEqual(answer["content"], BLOCKED)

    def test_a_reply_without_finish_reason_still_works(self):
        factory = Factory({"FACTORY_MODEL_BASE_URL": "http://models.invalid/v1"})
        factory._call = lambda method, url, body=None, timeout=300: {"choices": [{"message": {"role": "assistant", "content": "ok"}}]}
        self.assertEqual(factory.complete([{"role": "user", "content": "hi"}]), {"role": "assistant", "content": "ok"})


class PersonalAssistantFilteredHistory(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.mind = open_mind({"archetype": "personal-assistant"}, Path(self.tmp.name) / "mind")

    def tearDown(self):
        self.mind.close()
        self.tmp.cleanup()

    def _seed_history(self, text):
        payload = turn(text)
        self.mind.remember(loop.who_of(payload), payload, text, "an earlier answer", surface="console", channel_id=None)

    def _turns(self):
        who = loop.who_of(turn("x"))
        sessions = self.mind.conversations(who, "list", None, 10)["conversations"]
        return {s["id"]: self.mind.conversations(who, "turns", s["id"], 50)["turns"] for s in sessions}, sessions

    def test_filtered_with_history_retries_alone_and_sets_the_history_aside(self):
        self._seed_history("some flagged words")
        before, _ = self._turns()
        old_session = next(iter(before))
        stub = Stub(poisoned)

        reply = loop.converse(stub, "Be helpful.", self.mind, {}, turn("Hello"))

        self.assertEqual(len(stub.seen), 2, "one retry, no more")
        self.assertTrue(any("flagged words" in str(m.get("content")) for m in stub.seen[0]), "the first request carried history")
        self.assertEqual([m["role"] for m in stub.seen[1]], ["system", "user"], "the retry carries only the system prompt and this message")
        self.assertEqual(stub.seen[1][-1]["content"], "Hello")
        self.assertTrue(reply.startswith("answer to: Hello"), reply)
        self.assertIn(SET_ASIDE_NOTE, reply)
        self.assertIn("/sessions", reply)

        after, sessions = self._turns()
        active = [s for s in sessions if s["is_active"]]
        self.assertEqual(len(active), 1)
        self.assertNotEqual(active[0]["id"], old_session, "a new conversation is active")
        self.assertEqual(len(after[old_session]), 2, "the earlier conversation is kept, not deleted")
        new_turns = after[active[0]["id"]]
        self.assertEqual([t["content"] for t in new_turns], ["Hello", "answer to: Hello"], "the note is not stored as the answer")

        # The next turn no longer carries the blocked history, so it answers on the first call.
        stub.seen.clear()
        nxt = loop.converse(stub, "Be helpful.", self.mind, {}, turn("And now?"))
        self.assertEqual(nxt, "answer to: And now?")
        self.assertEqual(len(stub.seen), 1)
        self.assertFalse(any("flagged words" in str(m.get("content")) for m in stub.seen[0]))

    def test_filtered_retry_returns_the_provider_message_and_keeps_nothing(self):
        self._seed_history("an earlier question")
        before, _ = self._turns()
        stub = Stub(lambda messages: blocked())

        reply = loop.converse(stub, "Be helpful.", self.mind, {}, turn("some flagged words"))

        self.assertEqual(reply, BLOCKED)
        self.assertEqual(len(stub.seen), 2, "one retry, no more")
        after, sessions = self._turns()
        self.assertEqual(after, before, "neither the blocked message nor the refusal is kept, and the conversation stays")
        self.assertEqual(len([s for s in sessions if s["is_active"]]), 1)

    def test_filtered_without_history_is_not_retried_or_kept(self):
        stub = Stub(lambda messages: blocked())
        reply = loop.converse(stub, "Be helpful.", self.mind, {}, turn("some flagged words"))
        self.assertEqual(reply, BLOCKED)
        self.assertEqual(len(stub.seen), 1, "nothing earlier to drop, so no retry")
        after, _ = self._turns()
        self.assertFalse(any(after.values()), "the blocked exchange is not kept")

    def test_normal_turn_is_unchanged(self):
        self._seed_history("an earlier question")
        stub = Stub(lambda messages: ok("fine"))
        reply = loop.converse(stub, "Be helpful.", self.mind, {}, turn("Hello"))
        self.assertEqual(reply, "fine")
        self.assertEqual(len(stub.seen), 1)
        self.assertTrue(any("an earlier question" in str(m.get("content")) for m in stub.seen[0]), "history is still sent")
        after, sessions = self._turns()
        self.assertEqual(len(sessions), 1)
        self.assertEqual([t["content"] for t in next(iter(after.values()))], ["an earlier question", "an earlier answer", "Hello", "fine"])


class PurposeBuiltFilteredHistory(unittest.TestCase):
    def test_the_live_window_is_cleared_when_it_was_the_trouble(self):
        with tempfile.TemporaryDirectory() as tmp:
            mind = open_mind({"archetype": "purpose-built"}, Path(tmp) / "mind")
            payload = turn("x")
            mind.remember(loop.who_of(payload), payload, "some flagged words", "an earlier answer", surface="console", channel_id=None)
            stub = Stub(poisoned)
            reply = loop.converse(stub, "Be helpful.", mind, {}, turn("Hello"))
            self.assertIn(SET_ASIDE_NOTE, reply)
            self.assertNotIn("/sessions", reply, "a live window keeps nothing to go back to")
            history, _ = mind.history(loop.who_of(payload), payload)
            contents = [str(m["content"]) for m in history]
            self.assertEqual(len(contents), 2, contents)
            self.assertTrue(contents[0].endswith("Hello") and contents[1] == "answer to: Hello", contents)
            mind.close()


if __name__ == "__main__":
    unittest.main()
