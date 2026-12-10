"""#964: each staff-pack member runs on the shared runtime from its configuration alone: its soul leads the system prompt,
it is offered the tools its delegated sets and the person's console or CLI provide, and none of the personal-assistant
extras its runtime settings exclude."""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_runtime import Base  # noqa: E402

PACK = ROOT.parent.parent / "agents" / "staff-pack"
PERSON = {"actor": "user:dale", "name": "Dale", "roles": ["admin"]}
SPEND = {"name": "spend_summary", "description": "Spend this month", "parameters": {"type": "object", "properties": {}}, "mutating": False}


def config_of(agent_id: str) -> dict:
    """What agentConfigForRun serves for an imported member once its policy template is applied."""
    bundle = json.loads((PACK / agent_id / "bundle.json").read_text())
    settings = bundle["settings"]
    runtime = settings.get("runtime", {})
    policy = bundle.get("policy") or {}
    return {
        "soul": (PACK / agent_id / "soul.md").read_text(),
        "memory": settings["memory"],
        "skills": [],
        **({"backgroundTasks": runtime["backgroundTasks"]} if "backgroundTasks" in runtime else {}),
        **({"excludeTools": runtime["excludeTools"]} if runtime.get("excludeTools") else {}),
        **({"delegatedOps": policy["delegatedOps"]} if policy.get("delegatedOps") else {}),
    }


class StaffPack(Base):
    def _turn(self, agent_id, payload):
        seen = {}

        def model(messages, tools):
            seen.setdefault("system", messages[0]["content"])
            seen.setdefault("names", sorted(t["function"]["name"] for t in tools or []))
            return {"role": "assistant", "content": "Hello."}

        code, fake, result = self.wake(config_of(agent_id), [payload], model)
        self.assertEqual(code, 0)
        return seen

    def _payload(self, **extra):
        return {"message": "Hi", "caller": PERSON, "turnId": "t1", "replyTo": {"channel": "console"}, **extra}

    def test_factory_manager_uses_the_person_s_console_tools_and_no_assistant_extras(self):
        seen = self._turn("factory-manager", self._payload(tools=[SPEND], client={"name": "console", "version": "1"}))
        self.assertIn("# Soul: Factory Manager", seen["system"])
        self.assertIn("spend_summary", seen["names"])
        for name in ("set_preferred_dm", "get_preferred_dm", "list_privacy_settings", "start_background_task", "publish_agent", "attach_skill"):
            self.assertNotIn(name, seen["names"])

    def test_agent_builder_gets_agents_build_only(self):
        seen = self._turn("agent-builder", self._payload())
        self.assertIn("# Soul: Agent Builder", seen["system"])
        for name in ("agent_catalog", "validate_agent", "publish_agent"):
            self.assertIn(name, seen["names"])
        for name in ("attach_skill", "register_skill_package", "set_preferred_dm", "start_background_task"):
            self.assertNotIn(name, seen["names"])

    def test_skill_builder_gets_skills_build_only(self):
        seen = self._turn("skill-builder", self._payload())
        self.assertIn("# Soul: Skill Builder", seen["system"])
        for name in ("search_skills", "validate_skill_package", "register_skill_package", "attach_skill", "list_systems", "propose_system", "discover_external"):
            self.assertIn(name, seen["names"])
        for name in ("publish_agent", "set_preferred_dm", "start_background_task"):
            self.assertNotIn(name, seen["names"])


if __name__ == "__main__":
    unittest.main()
