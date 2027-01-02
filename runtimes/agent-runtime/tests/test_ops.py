"""Delegated operations (#962): tools for the sets the configuration grants, only for a verified person, and the factory's
confirmation answer reaches the model and the run result."""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from runtime import ops  # noqa: E402
from runtime.ops import TOOL_NAMES, delegated_ops_of  # noqa: E402
from test_runtime import Base, PA, RUN, FakeFactory, turn  # noqa: E402
from test_wake import calls_then_done  # noqa: E402

MANAGER = {**PA, "memory": {"archetype": "purpose-built"}, "delegatedOps": ["skills.build"]}
PERSON = {
    "message": "Propose the weather API as a system.",
    "caller": {"actor": "user:dale.sackrider", "name": "Dale", "isOwner": True, "roles": ["admin"]},
    "turnId": "t1",
    "replyTo": {"channel": "console"},
}


class Described(unittest.TestCase):
    def test_validating_a_package_says_its_dry_run_is_read_by_validating_again(self):
        text = next(o[3] for o in ops.OPS if o[0] == "validate_skill_package")
        for part in ("dryRun", "validate the same package again", "dryRun.ran is true"):
            self.assertIn(part, text)
        self.assertNotIn("the package is not run", text)


class Granted(unittest.TestCase):
    def test_only_known_sets_are_taken(self):
        self.assertEqual(delegated_ops_of({"delegatedOps": ["skills.build", "root", "agents.build"]}), ["agents.build", "skills.build"])
        self.assertEqual(delegated_ops_of({"delegatedOps": "skills.build"}), [])
        self.assertEqual(delegated_ops_of({}), [])


class OpsTools(Base):
    def _names(self, config, payload):
        seen = {}

        def model(messages, tools):
            seen["names"] = [t["function"]["name"] for t in tools or []]
            return {"role": "assistant", "content": "ok"}

        self.wake(config, [payload], model)
        return seen["names"]

    def test_tools_follow_the_granted_sets_and_a_verified_person(self):
        names = self._names(MANAGER, PERSON)
        self.assertIn("propose_system", names)
        self.assertIn("validate_skill_package", names)
        self.assertNotIn("publish_agent", names, "agents.build was not granted")
        self.assertFalse(TOOL_NAMES & set(self._names(PA, PERSON)), "no grant, no tools")
        self.assertFalse(TOOL_NAMES & set(self._names(MANAGER, {**PERSON, "caller": {"actor": "system"}})))

    def _run(self, answer, payload=PERSON):
        from runtime import loop
        from runtime.factory import Factory

        outcome = {}
        inner = calls_then_done(("propose_system", {"domain": "api.weather.gov"}))

        def model(messages, tools):
            if len(messages) > 3:
                outcome["tool_result"] = json.loads(messages[-1]["content"])
            return inner(messages, tools)

        fake = FakeFactory(MANAGER, [payload], model)
        fake.extra_routes = {f"/api/v1/runs/{RUN}/skill-builder": answer}
        self.fakes.append(fake)
        code = loop.main(Factory(fake.env()))
        result = json.loads(self.result.read_text())
        return code, fake, outcome, result

    def test_a_mutation_returns_the_confirmation_card_to_the_model(self):
        card = {"ok": False, "error": "confirmation_required", "confirmationId": "pa_1", "pendingAction": {"id": "pa_1", "summary": "Propose external system api.weather.gov"}}
        code, fake, outcome, result = self._run(lambda body: (202, card))
        self.assertEqual(code, 0)
        posts = [r for r in fake.requests if r[1].endswith("/skill-builder")]
        self.assertEqual(posts[0][2], {"domain": "api.weather.gov", "op": "propose_system"})
        self.assertEqual(outcome["tool_result"]["error"], "confirmation_required")
        self.assertEqual(outcome["tool_result"]["pendingAction"]["id"], "pa_1")
        self.assertEqual(result["output"]["delegatedOps"], [{"op": "propose_system", "ok": False, "error": "confirmation_required", "pendingAction": "pa_1"}])

    def test_a_refusal_is_reported(self):
        code, fake, outcome, result = self._run(lambda body: (403, {"error": "forbidden", "privilege": "systems.propose"}))
        self.assertEqual(outcome["tool_result"]["ok"], False)
        self.assertEqual(outcome["tool_result"]["status"], 403)
        self.assertEqual(result["output"]["delegatedOps"][0]["error"], "forbidden")

    def test_a_turn_without_a_person_never_calls_the_factory(self):
        code, fake, outcome, result = self._run(lambda body: (200, {"ok": True}), {**PERSON, "caller": {"actor": "system"}})
        self.assertEqual([r for r in fake.requests if r[1].endswith("/skill-builder")], [])


class SetupAction(Base):
    def test_setup_action_tool_is_offered_and_relays_the_route_body(self):
        from runtime import loop
        from runtime.factory import Factory

        self.assertEqual(delegated_ops_of({"delegatedOps": ["factory.setup"]}), ["factory.setup"])
        cfg = {**PA, "memory": {"archetype": "purpose-built"}, "delegatedOps": ["factory.setup"]}
        seen = {}
        inner = calls_then_done(("setup_action", {"op": "set_spend_budgets", "body": {"totalMonthUsd": 5}}))

        def model(messages, tools):
            seen["names"] = [t["function"]["name"] for t in tools or []]
            if len(messages) > 3:
                seen["result"] = json.loads(messages[-1]["content"])
            return inner(messages, tools)

        card = {"error": "confirmation_required", "confirmationId": "pa_9"}
        fake = FakeFactory(cfg, [PERSON], model)
        fake.extra_routes = {f"/api/v1/runs/{RUN}/setup-action": lambda body: (202, card)}
        self.fakes.append(fake)
        self.assertEqual(loop.main(Factory(fake.env())), 0)
        self.assertIn("setup_action", seen["names"])
        posts = [r for r in fake.requests if r[1].endswith("/setup-action")]
        self.assertEqual(posts[0][2], {"op": "set_spend_budgets", "body": {"totalMonthUsd": 5}})
        self.assertEqual(seen["result"]["error"], "confirmation_required")


if __name__ == "__main__":
    unittest.main()
