"""wake_agent: a conversation turn can hand work to an agent on the config's wakeAgents list, and nothing else."""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from runtime.wake import WAKE_TOOL_NAME, wake_agents_of  # noqa: E402
from test_runtime import Base, PA, RUN, turn  # noqa: E402

CONDUCTOR = {**PA, "memory": {"archetype": "purpose-built"}, "wakeAgents": ["beercanlabs-pr-reviewer", "archie"]}
OWNER_TURN = {
    "message": "Please dispatch the reviewer to PR 842.",
    "caller": {"actor": "user:dale.sackrider", "name": "Dale", "isOwner": True, "roles": ["admin"], "agentRoles": ["Owner"]},
    "turnId": "t1",
    "replyTo": {"channel": "console"},
}


def calls_then_done(*calls):
    """A model that asks for the given tool calls on its first round, then answers with the last tool result."""
    state = {"round": 0}

    def model(messages, tools):
        state["round"] += 1
        if state["round"] == 1:
            return {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"id": f"c{i}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
                    for i, (name, args) in enumerate(calls)
                ],
            }
        return {"role": "assistant", "content": "done: " + messages[-1]["content"]}

    return model


class WakeAgents(unittest.TestCase):
    def test_only_valid_distinct_ids_are_taken_from_the_configuration(self):
        self.assertEqual(wake_agents_of({"wakeAgents": ["a", "a", "b-c", "bad id", 3, ""]}), ["a", "b-c"])
        self.assertEqual(wake_agents_of({}), [])
        self.assertEqual(wake_agents_of({"wakeAgents": "archie"}), [])


class WakeTool(Base):
    def test_a_configuration_without_wake_agents_has_no_wake_tool(self):
        seen = {}

        def model(messages, tools):
            seen["names"] = [t["function"]["name"] for t in tools or []]
            return {"role": "assistant", "content": "ok"}

        self.wake(PA, [turn("hi")], model)
        self.assertNotIn(WAKE_TOOL_NAME, seen["names"])

    def test_the_tool_names_the_allowed_agents_and_starts_the_run_on_the_wake_route(self):
        seen = {}
        inner = calls_then_done((WAKE_TOOL_NAME, {"agent": "beercanlabs-pr-reviewer", "message": "Call sdlc-review-pr with exactly these arguments: {}"}))

        def model(messages, tools):
            seen["tools"] = tools
            return inner(messages, tools)

        code, fake, result = self.wake(CONDUCTOR, [OWNER_TURN], model)
        self.assertEqual(code, 0)
        spec = next(t["function"] for t in seen["tools"] if t["function"]["name"] == WAKE_TOOL_NAME)
        self.assertEqual(spec["parameters"]["properties"]["agent"]["enum"], ["beercanlabs-pr-reviewer", "archie"])
        wake_posts = [r for r in fake.requests if "/wake/" in r[1]]
        self.assertEqual(len(wake_posts), 1)
        self.assertEqual(wake_posts[0][1], f"/api/v1/runs/{RUN}/wake/beercanlabs-pr-reviewer")
        self.assertEqual(wake_posts[0][2], {"input": {"message": "Call sdlc-review-pr with exactly these arguments: {}"}})
        self.assertEqual(result["output"]["wakes"], [{"agent": "beercanlabs-pr-reviewer", "ok": True, "runId": "woken-beercanlabs-pr-reviewer"}])

    def test_the_project_of_the_turn_goes_to_the_factory_beside_the_input(self):
        call = (WAKE_TOOL_NAME, {"agent": "archie", "message": "hi"})
        for project, sent in (("shop", {"input": {"message": "hi"}, "project_id": "shop"}), (None, {"input": {"message": "hi"}})):
            with self.subTest(project=project):
                _code, fake, _result = self.wake(CONDUCTOR, [{**OWNER_TURN, **({"project_id": project} if project else {})}], calls_then_done(call))
                self.assertEqual([r[2] for r in fake.requests if "/wake/" in r[1]], [sent])

    def test_an_agent_off_the_list_is_refused_before_any_request(self):
        code, fake, result = self.wake(CONDUCTOR, [OWNER_TURN], calls_then_done((WAKE_TOOL_NAME, {"agent": "finley", "message": "hi"})))
        self.assertEqual(code, 0)
        self.assertEqual([r for r in fake.requests if "/wake/" in r[1]], [])
        self.assertEqual(result["output"]["wakes"], [{"agent": "finley", "ok": False, "error": "wake_not_allowed"}])

    def test_a_refusal_from_the_factory_is_reported_to_the_model_and_in_the_run_result(self):
        def refuse(agent, body):
            return 403, {"error": "wake_not_allowed", "message": "flow may not wake archie"}

        outcome = {}
        inner = calls_then_done((WAKE_TOOL_NAME, {"agent": "archie", "message": "hi"}))

        def model(messages, tools):
            if len(messages) > 3:
                outcome["tool_result"] = json.loads(messages[-1]["content"])
            return inner(messages, tools)

        from test_runtime import FakeFactory
        from runtime import loop
        from runtime.factory import Factory

        fake = FakeFactory(CONDUCTOR, [OWNER_TURN], model)
        fake.wake_answer = refuse
        self.fakes.append(fake)
        code = loop.main(Factory(fake.env()))
        result = json.loads(self.result.read_text())
        self.assertEqual(code, 0)
        self.assertEqual(outcome["tool_result"]["ok"], False)
        self.assertEqual(outcome["tool_result"]["error"], "wake_not_allowed")
        self.assertEqual(result["output"]["wakes"], [{"agent": "archie", "ok": False, "error": "wake_not_allowed", "status": 403}])

    def test_a_child_speaker_cannot_wake_an_agent(self):
        child = {**OWNER_TURN, "caller": {"actor": "user:kid", "name": "Kid", "relationship": "child"}}
        code, fake, result = self.wake(CONDUCTOR, [child], calls_then_done((WAKE_TOOL_NAME, {"agent": "archie", "message": "hi"})))
        self.assertEqual([r for r in fake.requests if "/wake/" in r[1]], [])


class RelayOffer(Base):
    def _names(self, caller):
        seen = {}

        def model(messages, tools):
            seen["names"] = [t["function"]["name"] for t in tools or []]
            return {"role": "assistant", "content": "ok"}

        self.wake(CONDUCTOR, [{**OWNER_TURN, "caller": caller}], model)
        return seen["names"]

    def test_relay_message_to_owner_is_offered_only_to_a_family_caller(self):
        self.assertNotIn("relay_message_to_owner", self._names(OWNER_TURN["caller"]))
        self.assertNotIn("relay_message_to_owner", self._names({"actor": "system"}))
        self.assertIn("relay_message_to_owner", self._names({"actor": "user:steph", "name": "Stephanie", "relationship": "family"}))


if __name__ == "__main__":
    unittest.main()
