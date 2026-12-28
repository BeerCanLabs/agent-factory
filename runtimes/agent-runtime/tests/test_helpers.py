"""cancel_helper stops a helper this run started; and nothing the runtime passes on is cut without saying so (GAP-543, GAP-544)."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from runtime import background, handoff, relay, wake  # noqa: E402
from runtime.factory import FactoryError  # noqa: E402
from runtime.helpers import CANCEL_HELPER_TOOL_NAME, helper_tools, helpers_of  # noqa: E402
from test_runtime import Base, PA, RUN, turn  # noqa: E402
from test_wake import calls_then_done  # noqa: E402


class FakeFactory:
    def __init__(self, error=None):
        self.error = error
        self.calls = []

    def _take(self, *args):
        self.calls.append(args)
        if self.error:
            raise self.error
        return {"ok": True, "runId": "r", "state": "CANCELLED"}

    cancel_helper = wake = handoff = _take


class CancelHelper(Base):
    def test_the_tool_is_offered_only_to_an_agent_that_may_start_helpers(self):
        seen = []

        def model(messages, tools):
            seen.append([t["function"]["name"] for t in tools or []])
            return {"role": "assistant", "content": "ok"}

        self.wake(PA, [turn("hi")], model)
        self.wake({**PA, "subagents": ["juror"]}, [turn("hi")], model)
        self.assertNotIn(CANCEL_HELPER_TOOL_NAME, seen[0])
        self.assertIn(CANCEL_HELPER_TOOL_NAME, seen[1])
        self.assertEqual(helpers_of({"subagents": "juror"}), [])

    def test_it_calls_the_cancel_route_with_the_run_token(self):
        _, fake, _ = self.wake({**PA, "subagents": ["juror"]}, [turn("stop it")], calls_then_done((CANCEL_HELPER_TOOL_NAME, {"helperRunId": "run-h1"})))
        posts = [r for r in fake.requests if r[1] == f"/api/v1/runs/{RUN}/subagents/runs/run-h1/cancel"]
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0][0], "POST")

    def test_a_refusal_is_reported_and_a_bad_id_is_never_sent(self):
        refused = FakeFactory(FactoryError(403, {"error": "not_your_helper_run"}))
        tool = helper_tools(refused, ["juror"])[0]
        self.assertEqual(json.loads(tool.handler({"helperRunId": "x"}, {}))["error"], "not_your_helper_run")
        self.assertEqual(json.loads(tool.handler({"helperRunId": "../x"}, {}))["error"], "invalid_run_id")
        self.assertEqual(len(refused.calls), 1)


class NothingIsCut(unittest.TestCase):
    def test_a_wake_message_and_a_handoff_summary_are_sent_whole_or_refused_with_the_limit(self):
        for tool, field, limit in (
            (lambda f: wake.wake_tools(f, ["archie"])[0], "message", wake.MAX_MESSAGE),
            (lambda f: next(t for t in handoff.handoff_tools(f, ["archie"]) if t.name != handoff.HANDBACK_TOOL_NAME), "summary", handoff.MAX_SUMMARY),
        ):
            fake = FakeFactory()
            handler = tool(fake).handler
            handler({"agent": "archie", field: "z" * limit}, {})
            self.assertEqual(fake.calls, [("archie", "z" * limit)])
            out = json.loads(handler({"agent": "archie", field: "z" * (limit + 1)}, {}))
            self.assertFalse(out["ok"])
            self.assertEqual(out["max"], limit)
            self.assertEqual(len(fake.calls), 1)

    def test_a_background_task_over_the_limit_is_refused_with_the_limit(self):
        ran = []
        bg = background.BackgroundTasks(lambda p: ran.append(p) or "", lambda p, r: None)
        out = json.loads(bg.call(background.START_TOOL_NAME, json.dumps({"task": "z" * (background.MAX_TASK_CHARS + 1)}), turn("hi")))
        self.assertIn(str(background.MAX_TASK_CHARS), out["error"])
        self.assertEqual(ran, [])

    def test_a_message_for_the_owner_over_the_limit_is_refused_with_the_limit(self):
        with tempfile.TemporaryDirectory() as d:
            out = relay.leave_message(
                memory_dir=Path(d),
                owners=[{"actor": "user:owner", "name": "Owner"}],
                caller={"actor": "user:kin", "name": "Kin", "relationship": "family"},
                content="z" * (relay.MAX_CONTENT + 1),
                send_dm=None,
            )
        self.assertFalse(out["ok"])
        self.assertEqual(out["max"], relay.MAX_CONTENT)


if __name__ == "__main__":
    unittest.main()
