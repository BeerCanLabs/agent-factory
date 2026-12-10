"""#961: narrowing-only runtime settings from the configuration, and the stay-warm window."""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from runtime import loop  # noqa: E402
from test_runtime import Base, PA, turn  # noqa: E402


class Window(unittest.TestCase):
    def test_the_window_keeps_a_safety_margin_and_never_goes_below_a_second(self):
        self.assertEqual(loop.warm_window(0), 0)
        self.assertEqual(loop.warm_window(1), 1)
        self.assertEqual(loop.warm_window(20), 10)
        self.assertEqual(loop.warm_window(900), 870)


class Excluded(Base):
    def names(self, config):
        seen = {}

        def model(messages, tools):
            seen["names"] = [t["function"]["name"] for t in tools or []]
            return {"role": "assistant", "content": "ok"}

        self.wake(config, [turn("hi")], model)
        return seen["names"]

    def test_excluded_runtime_tools_are_not_offered(self):
        everything = self.names(PA)
        self.assertIn("start_background_task", everything)
        self.assertIn("get_preferred_dm", everything)
        narrowed = self.names({**PA, "excludeTools": ["get_preferred_dm", "recall_conversation"]})
        self.assertNotIn("get_preferred_dm", narrowed)
        self.assertNotIn("recall_conversation", narrowed)
        self.assertIn("start_background_task", narrowed)

    def test_background_tasks_can_be_switched_off(self):
        self.assertNotIn("start_background_task", self.names({**PA, "backgroundTasks": {"enabled": False}}))

    def test_an_excluded_tool_the_model_calls_anyway_is_not_run(self):
        state = {"n": 0, "last": None}

        def model(messages, tools):
            state["n"] += 1
            if state["n"] == 1:
                return {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "recall_conversation", "arguments": "{}"}}]}
            state["last"] = messages[-1]
            return {"role": "assistant", "content": "done"}

        self.wake({**PA, "excludeTools": ["recall_conversation"]}, [turn("hi")], model)
        self.assertEqual(state["last"]["content"], "error: no tool named recall_conversation")


if __name__ == "__main__":
    unittest.main()
