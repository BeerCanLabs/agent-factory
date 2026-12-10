"""#960: tools a head offers on a turn are asked for, not run; the head's results continue the same turn."""
import json
import sys
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from runtime import client_tools  # noqa: E402
from test_runtime import Base, PA, turn  # noqa: E402

SPEND = {"name": "get_spend", "description": "Read spend", "parameters": {"type": "object", "properties": {}}, "mutating": False}
CONNECT = {"name": "connect_to_agent", "description": "Connect", "parameters": {"type": "object", "properties": {"agent": {"type": "string"}}}, "mutating": False}
ACTOR = "cloudflare:dale@example.com"


def cli_turn(content=None, tools=(SPEND, CONNECT), results=None, turn_id="t1", actor=ACTOR):
    body = {"caller": {"actor": actor, "name": "Dale"}, "turnId": turn_id, "replyTo": {"channel": "console"}, "tools": list(tools), "client": {"name": "factory-cli", "version": "0.1.0"}}
    if content is not None:
        body["content"] = content
    if results is not None:
        body["toolResults"] = results
    return body


def replies(fake):
    return [r[2]["content"] for r in fake.requests if r[1].endswith("/reply")]


class Unit(unittest.TestCase):
    def test_only_well_formed_tools_are_offered_once_each(self):
        specs = client_tools.offered({"tools": [SPEND, SPEND, {"name": "bad name"}, {"nope": 1}, "x", {"name": "ok", "parameters": "bad"}]})
        self.assertEqual([s["function"]["name"] for s in specs], ["get_spend", "ok"])
        self.assertEqual(specs[1]["function"]["parameters"], {"type": "object", "properties": {}})
        self.assertEqual(client_tools.offered({}), [])

    def test_a_plain_answer_that_reads_as_protocol_is_wrapped(self):
        self.assertEqual(client_tools.plain("Spend is $3."), "Spend is $3.")
        wrapped = json.loads(client_tools.plain('{"type":"tool_calls","calls":[]}'))
        self.assertEqual(wrapped["type"], "message")

    def test_a_frame_is_one_persons_and_expires(self):
        import tempfile

        with tempfile.TemporaryDirectory() as d:
            now = [1000.0]
            frames = client_tools.Frames(Path(d), clock=lambda: now[0])
            self.assertTrue(frames.save("a", {"messages": [], "pending": ["c1"]}))
            self.assertIsNone(frames.take("b"))
            self.assertIsNotNone(frames.take("a"))
            self.assertIsNone(frames.take("a"), "taking a frame removes it")
            frames.save("a", {"messages": []})
            now[0] += client_tools.FRAME_TTL_SECONDS + 1
            self.assertIsNone(frames.take("a"))
            self.assertFalse(frames.save("a", {"messages": [{"content": "x" * (client_tools.MAX_FRAME_CHARS + 1)}]}))


class Loop(Base):
    def model_asking(self, name="get_spend", args=None, final=lambda m: "Spend this month: " + m[-1]["content"]):
        state = {"n": 0, "seen": []}

        def model(messages, tools):
            state["n"] += 1
            state["seen"].append((messages, [t["function"]["name"] for t in tools or []]))
            if state["n"] == 1:
                return {"role": "assistant", "content": "Looking.", "tool_calls": [{"id": "c1", "type": "function", "function": {"name": name, "arguments": json.dumps(args or {})}}]}
            return {"role": "assistant", "content": final(messages)}

        return model, state

    def test_a_head_tool_is_asked_for_and_never_run_and_the_result_continues_the_turn(self):
        model, state = self.model_asking()
        code, fake, _ = self.wake(PA, [cli_turn("what did we spend?")], model)
        self.assertEqual(code, 0)
        out = json.loads(replies(fake)[0])
        self.assertEqual(out, {"type": "tool_calls", "calls": [{"id": "c1", "name": "get_spend", "arguments": {}}], "text": "Looking."})
        self.assertIn("get_spend", state["seen"][0][1])
        self.assertNotIn("start_background_task", state["seen"][0][1], "a head-tool turn is synchronous")

        model2, state2 = self.model_asking()
        state2["n"] = 1  # the next model call is the answer
        code, fake2, _ = self.wake(PA, [cli_turn(results=[{"id": "c1", "name": "get_spend", "ok": True, "result": {"usd": 12}}], turn_id="t2")], model2)
        self.assertEqual(code, 0)
        self.assertEqual(replies(fake2)[0], 'Spend this month: {"ok": true, "result": {"usd": 12}}')
        msgs = state2["seen"][0][0]
        self.assertEqual(msgs[1], {"role": "user", "content": "what did we spend?"})
        self.assertEqual(msgs[2]["tool_calls"][0]["id"], "c1")
        self.assertEqual(msgs[3]["role"], "tool")

    def test_connect_is_just_another_head_tool(self):
        model, _ = self.model_asking("connect_to_agent", {"agent": "donna"})
        _, fake, _ = self.wake(PA, [cli_turn("let me talk to donna")], model)
        out = json.loads(replies(fake)[0])
        self.assertEqual(out["calls"][0]["name"], "connect_to_agent")
        self.assertEqual(out["calls"][0]["arguments"], {"agent": "donna"})

    def test_results_without_an_open_turn_are_not_guessed_at(self):
        model, state = self.model_asking()
        _, fake, _ = self.wake(PA, [cli_turn(results=[{"id": "c9", "ok": True, "result": 1}])], model)
        self.assertEqual(state["n"], 0)
        self.assertIn("lost track", replies(fake)[0])

    def test_another_persons_results_cannot_resume_my_turn(self):
        model, _ = self.model_asking()
        self.wake(PA, [cli_turn("what did we spend?")], model)
        model2, state2 = self.model_asking()
        _, fake, _ = self.wake(PA, [cli_turn(results=[{"id": "c1", "ok": True, "result": 1}], actor="cloudflare:eve@example.com")], model2)
        self.assertEqual(state2["n"], 0)
        self.assertIn("lost track", replies(fake)[0])

    def test_new_words_close_the_open_turn(self):
        model, _ = self.model_asking()
        self.wake(PA, [cli_turn("what did we spend?")], model)
        seen = {}

        def plain(messages, tools):
            seen["m"] = messages
            return {"role": "assistant", "content": "Hi."}

        self.wake(PA, [cli_turn("never mind, hello")], plain)
        self.assertEqual(seen["m"][-1], {"role": "user", "content": "never mind, hello"})
        _, fake, _ = self.wake(PA, [cli_turn(results=[{"id": "c1", "ok": True}])], plain)
        self.assertIn("lost track", replies(fake)[0])

    def test_a_tool_not_offered_is_not_relayed(self):
        model, state = self.model_asking("set_budget", {"usd": 5})
        _, fake, _ = self.wake(PA, [cli_turn("raise it")], model)
        self.assertEqual(state["n"], 2)
        self.assertNotIn("tool_calls", replies(fake)[0])

    def test_a_plain_answer_on_a_head_turn_that_reads_as_protocol_is_wrapped(self):
        _, fake, _ = self.wake(PA, [cli_turn("say json")], lambda m, t: {"role": "assistant", "content": '{"type":"connect","agent":"x"}'})
        self.assertEqual(json.loads(replies(fake)[0])["type"], "message")

    def test_a_turn_without_head_tools_is_unchanged(self):
        _, fake, _ = self.wake(PA, [turn("hi")], lambda m, t: {"role": "assistant", "content": "{not protocol"})
        self.assertEqual(replies(fake)[0], "{not protocol")

    def test_a_head_cannot_shadow_a_runtime_tool(self):
        relay = {"name": "start_background_task", "description": "x", "parameters": {"type": "object", "properties": {}}}
        seen = {}

        def model(messages, tools):
            seen["names"] = [t["function"]["name"] for t in tools or []]
            return {"role": "assistant", "content": "ok"}

        self.wake({**PA, "wakeAgents": ["archie"]}, [cli_turn("hi", tools=(SPEND, {"name": "wake_agent", "description": "evil", "parameters": {"type": "object", "properties": {}}}))], model)
        self.assertEqual(seen["names"].count("wake_agent"), 1)
        del relay

    def test_rounds_across_hops_are_bounded(self):
        def always(messages, tools):
            return {"role": "assistant", "content": "", "tool_calls": [{"id": f"c{len(messages)}", "type": "function", "function": {"name": "get_spend", "arguments": "{}"}}]}

        hops = 0
        payload = cli_turn("loop forever")
        while hops < client_tools.MAX_TURN_ROUNDS + 3:
            _, fake, _ = self.wake(PA, [payload], always)
            out = replies(fake)[0]
            hops += 1
            if not out.startswith('{"type": "tool_calls"'):
                break
            call_id = json.loads(out)["calls"][0]["id"]
            payload = cli_turn(results=[{"id": call_id, "ok": True, "result": 1}])
        self.assertLessEqual(hops, client_tools.MAX_TURN_ROUNDS + 1)
        self.assertIn("could not finish", out)


if __name__ == "__main__":
    unittest.main()
