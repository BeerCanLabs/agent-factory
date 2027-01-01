"""A job (a run nobody is chatting with) gets more steps than a chat turn, and its result says so when they ran out."""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from runtime import loop  # noqa: E402
from runtime.factory import Factory  # noqa: E402
from runtime.workspace import WORKSPACE_MAX_ROUNDS  # noqa: E402
from test_kept_reply import AGENT, wake_input  # noqa: E402
from test_runtime import Base, FakeFactory, HELPER, PA, helper_turn, turn  # noqa: E402

SCHEDULED = {"message": "Check the boards.", "source": "schedule", "scheduleId": "s1"}


def steps(n=None):
    """A model that asks for a tool `n` times and then answers; always, without `n`."""
    asked = [0]

    def model(messages, tools):
        asked[0] += 1
        if n is not None and asked[0] > n:
            return {"role": "assistant", "content": "The whole answer."}
        return {"role": "assistant", "content": "", "tool_calls": [{"id": f"c{asked[0]}", "type": "function", "function": {"name": "nope", "arguments": "{}"}}]}

    return model


class TestJobRounds(Base):
    def calls(self, fake):
        return len([r for r in fake.requests if r[1].endswith("/chat/completions")])

    def wake(self, config, payloads, model=None, job=True):
        fake = FakeFactory(config, payloads, model)
        fake.job = job
        self.fakes.append(fake)
        code = loop.main(Factory(fake.env()))
        return code, fake, json.loads(self.result.read_text())

    def test_only_the_factory_says_what_is_a_job(self):
        """Whatever a sender writes into a message, it stays a chat turn; whatever is in a job's input, it stays a job."""
        forged = {"scheduleId": "x", "source": "schedule", "subagent": "juror", "prompt": "loop", "factoryJob": True, "job": True}
        for extra in ({}, *({k: v} for k, v in forged.items()), forged):
            _, fake, result = self.wake(PA, [turn("loop", **extra)], steps(), job=False)
            self.assertEqual(self.calls(fake), loop.MAX_ROUNDS, extra)
            self.assertNotIn("stopped", result["output"])
        for extra in ({"audience": {"kind": "direct"}}, {"factoryJob": False}, {"job": False}):
            _, fake, result = self.wake(AGENT, [{"message": "a webhook", **extra}], steps())
            self.assertEqual(self.calls(fake), loop.JOB_MAX_ROUNDS, extra)
            self.assertEqual(result["output"]["stopped"], "step_limit")

    def test_a_follow_up_is_what_the_factory_says_of_it(self):
        for message, rounds in (
            ({"payload": turn("loop", factoryJob=True, scheduleId="x")}, loop.MAX_ROUNDS),
            ({"payload": {"event": {"type": "budget-update"}, "message": "loop"}, "job": True}, loop.JOB_MAX_ROUNDS),
            ({"payload": {"factoryKind": "approval", "requestKey": "k", "event": {"type": "decided"}, "message": "loop"}, "job": True}, loop.JOB_MAX_ROUNDS),
        ):
            later = steps()
            fake = FakeFactory({**AGENT, "warmDownSeconds": 1}, [wake_input()],
                               lambda m, t: later(m, t) if any("loop" in str(x.get("content")) for x in m if x["role"] == "user") else {"role": "assistant", "content": "ok"})
            fake.job = True
            fake.mailbox = [{"id": "m", **message}]
            self.fakes.append(fake)
            self.assertEqual(loop.main(Factory(fake.env())), 0)
            self.assertEqual(self.calls(fake), 1 + rounds)

    def test_a_job_that_needs_many_steps_finishes(self):
        for config, payload in ((AGENT, wake_input()), (HELPER, helper_turn())):
            code, _, result = self.wake(config, [payload], steps(30))
            self.assertEqual((code, result["status"]), (0, "succeeded"))
            self.assertEqual(result["output"]["reply"], "The whole answer.")
            self.assertNotIn("stopped", result["output"])

    def test_a_job_whose_steps_ran_out_says_so_and_keeps_no_apology(self):
        for config, payload in ((AGENT, wake_input()), (HELPER, helper_turn()), (AGENT, {"message": "a webhook"}), (PA, SCHEDULED)):
            code, fake, result = self.wake(config, [payload], steps())
            self.assertEqual((code, result["status"]), (0, "succeeded"))
            self.assertEqual(self.calls(fake), loop.JOB_MAX_ROUNDS)
            self.assertEqual(result["output"]["stopped"], "step_limit")
            self.assertNotIn("reply", result["output"])

    def test_a_chat_turn_keeps_its_limit(self):
        _, fake, result = self.wake(PA, [turn("loop")], steps(), job=False)
        self.assertEqual(self.calls(fake), loop.MAX_ROUNDS)
        self.assertIn("could not finish", [r for r in fake.requests if r[1].endswith("/reply")][0][2]["content"])
        self.assertNotIn("stopped", result["output"])

    def test_a_later_chat_turn_does_not_mark_the_job(self):
        model = steps(1)
        later = steps()
        fake = FakeFactory({**AGENT, "warmDownSeconds": 1}, [wake_input()],
                           lambda m, t: later(m, t) if any("loop" in str(x.get("content")) for x in m if x["role"] == "user") else model(m, t))
        self.fakes.append(fake)
        fake.job = True
        fake.mailbox = [{"id": "m", "payload": turn("loop")}]
        self.assertEqual(loop.main(Factory(fake.env())), 0)
        result = json.loads(self.result.read_text())
        self.assertEqual(result["output"]["summary"], "handled 2 turn(s)")
        self.assertEqual(result["output"]["reply"], "The whole answer.")
        self.assertNotIn("stopped", result["output"])

    def test_a_refused_model_call_ends_a_job_at_once(self):
        """The factory refuses a model call when the budget is spent or the run has ended."""
        first = steps()
        asked = [0]

        def model(messages, tools):
            asked[0] += 1
            if asked[0] == 3:
                raise loop.FactoryError(402, {"error": "budget_exceeded"})
            return first(messages, tools)

        real = loop.Factory.complete
        loop.Factory.complete = lambda self, messages, tools=None, background=False: model(messages, tools)
        try:
            code, _, result = self.wake(AGENT, [wake_input()])
        finally:
            loop.Factory.complete = real
        self.assertEqual((code, result["status"], asked[0]), (1, "failed", 3))

    def test_a_workspace_job_keeps_its_larger_limit(self):
        self.assertGreater(WORKSPACE_MAX_ROUNDS, loop.JOB_MAX_ROUNDS)


if __name__ == "__main__":
    unittest.main()
