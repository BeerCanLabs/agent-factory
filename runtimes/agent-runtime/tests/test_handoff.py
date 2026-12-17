"""handoff_conversation / handback_conversation: offered only on the policy's list, and the target can hand back."""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from runtime.handoff import HANDBACK_TOOL_NAME, HANDOFF_TOOL_NAME, handoff_agents_of  # noqa: E402
from test_runtime import PA, RUN, Base  # noqa: E402
from test_wake import OWNER_TURN, calls_then_done  # noqa: E402

FRONT = {**PA, "memory": {"archetype": "purpose-built"}, "handoffAgents": ["builder-x", "archie"]}
HELD_TURN = {**OWNER_TURN, "handoff": {"from": "front", "summary": "Build an agent"}}


class HandoffAgents(unittest.TestCase):
    def test_only_valid_distinct_ids_are_taken(self):
        self.assertEqual(handoff_agents_of({"handoffAgents": ["a", "a", "b-c", "bad id", 3]}), ["a", "b-c"])
        self.assertEqual(handoff_agents_of({}), [])


class HandoffTool(Base):
    def _names(self, config, turn):
        seen = {}

        def model(messages, tools):
            seen["tools"] = tools or []
            return {"role": "assistant", "content": "ok"}

        self.wake(config, [turn], model)
        return seen["tools"]

    def test_offered_with_exactly_the_policy_targets(self):
        tools = self._names(FRONT, OWNER_TURN)
        spec = next(t["function"] for t in tools if t["function"]["name"] == HANDOFF_TOOL_NAME)
        self.assertEqual(spec["parameters"]["properties"]["agent"]["enum"], ["builder-x", "archie"])

    def test_not_offered_without_handoff_agents(self):
        names = [t["function"]["name"] for t in self._names(PA, OWNER_TURN)]
        self.assertNotIn(HANDOFF_TOOL_NAME, names)
        self.assertNotIn(HANDBACK_TOOL_NAME, names)

    def test_a_target_off_the_list_is_refused_before_any_request(self):
        code, fake, result = self.wake(FRONT, [OWNER_TURN], calls_then_done((HANDOFF_TOOL_NAME, {"agent": "finley", "summary": "x"})))
        self.assertEqual([r for r in fake.requests if r[1].endswith("/handoff")], [])
        self.assertEqual(result["output"]["handoffs"], [{"agent": "finley", "ok": False, "error": "handoff_not_allowed"}])

    def test_the_call_goes_to_the_handoff_route(self):
        fake_routes = {f"/api/v1/runs/{RUN}/handoff": lambda body: (200, {"ok": True, "holder": body["to"]})}
        from test_runtime import FakeFactory
        from runtime import loop
        from runtime.factory import Factory

        fake = FakeFactory(FRONT, [OWNER_TURN], calls_then_done((HANDOFF_TOOL_NAME, {"agent": "archie", "summary": "Build it"})))
        fake.extra_routes.update(fake_routes)
        self.fakes.append(fake)
        self.assertEqual(loop.main(Factory(fake.env())), 0)
        posts = [r for r in fake.requests if r[1].endswith("/handoff")]
        self.assertEqual(posts[0][2], {"to": "archie", "summary": "Build it"})
        self.assertEqual(json.loads(self.result.read_text())["output"]["handoffs"], [{"agent": "archie", "ok": True}])

    def test_handback_is_offered_only_on_a_handed_over_turn(self):
        self.assertIn(HANDBACK_TOOL_NAME, [t["function"]["name"] for t in self._names(PA, HELD_TURN)])
        self.assertNotIn(HANDBACK_TOOL_NAME, [t["function"]["name"] for t in self._names(PA, OWNER_TURN)])

    def test_the_target_model_sees_the_summary_and_page_context(self):
        seen = {}

        def model(messages, tools):
            seen["system"] = messages[0]["content"]
            return {"role": "assistant", "content": "ok"}

        turn = {**OWNER_TURN, "handoff": {"from": "front", "summary": "Wants a billing-report agent", "pageContext": {"url": "https://example.test/agents"}}}
        self.wake(PA, [turn], model)
        self.assertIn("Wants a billing-report agent", seen["system"])
        self.assertIn("https://example.test/agents", seen["system"])
        self.assertIn("front", seen["system"])

    def test_no_handoff_note_on_an_ordinary_turn(self):
        seen = {}

        def model(messages, tools):
            seen["system"] = messages[0]["content"]
            return {"role": "assistant", "content": "ok"}

        self.wake(PA, [OWNER_TURN], model)
        self.assertNotIn("handed to you by another agent", seen["system"])

    def test_when_the_target_finishes_handback_returns_the_conversation(self):
        from test_runtime import FakeFactory
        from runtime import loop
        from runtime.factory import Factory

        fake = FakeFactory(PA, [HELD_TURN], calls_then_done((HANDBACK_TOOL_NAME, {})))
        fake.extra_routes[f"/api/v1/runs/{RUN}/handback"] = lambda body: (200, {"ok": True, "returnedTo": "front"})
        self.fakes.append(fake)
        self.assertEqual(loop.main(Factory(fake.env())), 0)
        self.assertEqual(len([r for r in fake.requests if r[1].endswith("/handback")]), 1)
        self.assertEqual(json.loads(self.result.read_text())["output"]["handoffs"], [{"back": True, "ok": True, "returnedTo": "front"}])


if __name__ == "__main__":
    unittest.main()
