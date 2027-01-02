"""Background work (Dale, 2026-12-09): the agent answers at once, the work runs beside the chat, and its answer is posted
to the conversation it came from. New messages never wait for it or stop it."""
import json
import threading
import unittest

from test_runtime import PA, Base, FakeFactory, turn  # noqa: F401  (shared fake factory over real HTTP)
from runtime import background, loop
from runtime.factory import Factory

DISCORD = {"channel": "discord", "channelId": "555"}


def start_call(task="Swap names 24 and 26 on the Top 50 list", summary="Top 50 swap", cid="bg1"):
    return {"role": "assistant", "content": "", "tool_calls": [{"id": cid, "type": "function", "function": {"name": "start_background_task", "arguments": json.dumps({"task": task, "summary": summary})}}]}


def last_user(messages):
    return [m for m in messages if m["role"] == "user"][-1]["content"]


class TestBackground(Base):
    def discord_posts(self, fake, channel="555"):
        return [r[2]["content"] for r in fake.requests if r[1] == f"/discord/channels/{channel}/messages"]

    def test_the_agent_answers_at_once_takes_a_quick_question_while_working_and_posts_the_result(self):
        seen = {"task_tools": None, "task_system": ""}
        holder = {}

        def quick_answered_wait():
            for _ in range(200):  # the work is still running when the quick question's answer is posted
                if "It is noon." in self.discord_posts(holder["fake"]):
                    return
                threading.Event().wait(0.05)

        def model(messages, tools):
            names = [t["function"]["name"] for t in (tools or [])]
            user = last_user(messages)
            if user.startswith(background.TASK_PREFIX):
                seen["task_tools"] = names
                seen["task_system"] = messages[0]["content"]
                quick_answered_wait()
                return {"role": "assistant", "content": "Done: 24 and 26 are swapped."}
            if user == "quick: what time is it?":
                return {"role": "assistant", "content": "It is noon."}
            if messages[-1]["role"] == "tool":
                return {"role": "assistant", "content": "On it, I'll post the list here."}
            self.assertIn("start_background_task", names)
            self.assertIn(background.GUIDANCE, messages[0]["content"])
            return start_call()

        fake = FakeFactory({**PA, "warmDownSeconds": 1}, [turn("swap names 24 and 26", reply=DISCORD)], model)
        fake.mailbox = [{"id": "m1", "payload": turn("quick: what time is it?", reply=DISCORD)}]
        holder["fake"] = fake
        self.fakes.append(fake)
        self.assertEqual(loop.main(Factory(fake.env())), 0)
        self.assertEqual(self.discord_posts(fake), ["On it, I'll post the list here.", "It is noon.", "Done: 24 and 26 are swapped."])
        # Only the task's own model calls say they are background work (the owner may have chosen a model for it).
        said = [(h.get("x-factory-work"), background.TASK_PREFIX in last_user(r[2]["messages"])) for r, h in zip(fake.requests, fake.headers_received) if r[1].endswith("/chat/completions")]
        self.assertTrue(any(task for _, task in said))
        self.assertTrue(all((work == "background") == task for work, task in said), said)
        # A task cannot start tasks, and it is not told to delegate.
        self.assertNotIn("start_background_task", seen["task_tools"])
        self.assertNotIn(background.GUIDANCE, seen["task_system"])
        self.assertIn(background.TASK_GUIDANCE, seen["task_system"])
        out = json.loads(self.result.read_text())["output"]
        self.assertEqual(out["summary"], "handled 2 turn(s)")
        self.assertEqual([(t["summary"], t["state"], t["delivered"]) for t in out["backgroundTasks"]], [("Top 50 swap", "succeeded", True)])
        self.assertNotIn("swapped", json.dumps(out["backgroundTasks"]), "the result names the work, never its content")
        busy = [r for r in fake.requests if r[1].endswith("/heartbeat") and (r[2] or {}).get("busy") is True]
        self.assertTrue(busy, "while work runs the heartbeat tells the factory the run is busy")

    def test_a_task_gets_its_own_larger_step_budget(self):
        rounds = {"n": 0}

        def model(messages, tools):
            if last_user(messages).startswith(background.TASK_PREFIX):
                rounds["n"] += 1
                if rounds["n"] < loop.MAX_ROUNDS + 3:
                    return {"role": "assistant", "content": "", "tool_calls": [{"id": f"s{rounds['n']}", "type": "function", "function": {"name": "nope", "arguments": "{}"}}]}
                return {"role": "assistant", "content": "finished after many steps"}
            if messages[-1]["role"] == "tool":
                return {"role": "assistant", "content": "On it."}
            return start_call()

        _, fake, _ = self.wake({**PA, "warmDownSeconds": 1}, [turn("big job", reply=DISCORD)], model)
        self.assertEqual(self.discord_posts(fake), ["On it.", "finished after many steps"])

    def test_beyond_the_cap_the_tool_refuses_and_the_agent_says_so(self):
        release = threading.Event()
        outs = []

        def model(messages, tools):
            if last_user(messages).startswith(background.TASK_PREFIX):
                release.wait(10)
                return {"role": "assistant", "content": "first done"}
            tool_msgs = [m for m in messages if m["role"] == "tool"]
            if len(tool_msgs) == 0:
                return start_call(cid="a")
            if len(tool_msgs) == 1:
                return start_call(task="second job", summary="second", cid="b")
            outs.extend(m["content"] for m in tool_msgs)
            release.set()
            return {"role": "assistant", "content": "Started the first; I'll take the second after."}

        cfg = {**PA, "warmDownSeconds": 1, "backgroundTasks": {"maxConcurrent": 1, "maxQueued": 0}}
        _, fake, result = self.wake(cfg, [turn("two jobs", reply=DISCORD)], model)
        self.assertTrue(json.loads(outs[0])["ok"])
        self.assertEqual(json.loads(outs[1])["error"], "busy")
        self.assertEqual(self.discord_posts(fake), ["Started the first; I'll take the second after.", "first done"])
        self.assertEqual(len(result["output"]["backgroundTasks"]), 1)

    def test_a_waiting_task_starts_when_a_slot_frees(self):
        def model(messages, tools):
            user = last_user(messages)
            if user.startswith(background.TASK_PREFIX):
                return {"role": "assistant", "content": "done: " + ("A" if "job A" in user else "B")}
            tool_msgs = [m for m in messages if m["role"] == "tool"]
            if len(tool_msgs) == 0:
                return start_call(task="job A", summary="A", cid="a")
            if len(tool_msgs) == 1:
                return start_call(task="job B", summary="B", cid="b")
            return {"role": "assistant", "content": "Both are in hand."}

        cfg = {**PA, "warmDownSeconds": 1, "backgroundTasks": {"maxConcurrent": 1, "maxQueued": 2}}
        _, fake, result = self.wake(cfg, [turn("two jobs", reply=DISCORD)], model)
        posts = self.discord_posts(fake)
        self.assertEqual(posts[0], "Both are in hand.")
        self.assertEqual(sorted(posts[1:]), ["done: A", "done: B"])
        self.assertEqual(sorted(t["state"] for t in result["output"]["backgroundTasks"]), ["succeeded", "succeeded"])

    def test_a_console_turn_gets_its_result_on_the_same_turn(self):
        def model(messages, tools):
            if last_user(messages).startswith(background.TASK_PREFIX):
                return {"role": "assistant", "content": "the report"}
            if messages[-1]["role"] == "tool":
                return {"role": "assistant", "content": "On it."}
            return start_call()

        _, fake, _ = self.wake({**PA, "warmDownSeconds": 1}, [turn("make the report")], model)
        replies = [(r[2]["turnId"], r[2]["content"]) for r in fake.requests if r[1].endswith("/reply")]
        self.assertEqual(replies, [("t1", "On it."), ("t1", "the report")])

    def test_a_task_that_fails_tells_the_person(self):
        def model(messages, tools):
            if last_user(messages).startswith(background.TASK_PREFIX):
                raise RuntimeError("model fell over")
            if messages[-1]["role"] == "tool":
                return {"role": "assistant", "content": "On it."}
            return start_call()

        _, fake, result = self.wake({**PA, "warmDownSeconds": 1}, [turn("job", reply=DISCORD)], model)
        posts = self.discord_posts(fake)
        self.assertEqual(posts[0], "On it.")
        self.assertIn("couldn't finish the background work", posts[1])
        self.assertEqual(result["output"]["backgroundTasks"][0]["state"], "failed")

    def test_status_lists_only_this_persons_work_in_this_conversation(self):
        tasks = background.BackgroundTasks(lambda p: threading.Event().wait(0.3) and "" or "x", lambda p, r: True)
        mine = turn("a", actor="user:steph", reply=DISCORD)
        theirs = turn("b", actor="user:dale", reply=DISCORD)
        tasks.start(mine, "job for steph", "steph job")
        tasks.start(theirs, "job for dale", "dale job")
        tasks.release()
        listed = json.loads(tasks.call("background_tasks", "{}", mine))["tasks"]
        self.assertEqual([t["summary"] for t in listed], ["steph job"])
        self.assertTrue(tasks.wait(5))

    def test_not_offered_on_scheduled_helper_smoke_or_voice_turns_or_when_turned_off(self):
        offered = background.BackgroundTasks.offered_for
        self.assertTrue(loop.background_offered(turn("x", reply=DISCORD)))
        self.assertFalse(loop.background_offered(turn("x", reply=DISCORD, source="schedule")))
        self.assertFalse(loop.background_offered({**turn("x", reply=DISCORD), "subagent": "reviewer"}))
        self.assertFalse(offered({**turn("x", reply=DISCORD), "factoryKind": "smoke"}))
        self.assertFalse(offered({**turn("x", reply=DISCORD), "backgroundTask": {"id": "bg-1"}}))
        self.assertFalse(offered({"message": "x", "caller": {"actor": "user:d", "channel": "voice"}, "replyTo": DISCORD}))
        self.assertFalse(offered({"message": "x", "caller": {"actor": "user:d"}}), "nowhere to post the result")
        seen = {}

        def model(messages, tools):
            seen["tools"] = [t["function"]["name"] for t in (tools or [])]
            return {"role": "assistant", "content": "ok"}

        self.wake({**PA, "backgroundTasks": {"enabled": False}}, [turn("x", reply=DISCORD)], model)
        self.assertNotIn("start_background_task", seen["tools"])
        self.wake(PA, [turn("x", reply=DISCORD, source="schedule")], model)
        self.assertNotIn("start_background_task", seen["tools"])

    def test_a_group_task_keeps_the_rooms_privacy_rules_and_posts_to_the_room(self):
        room = {"channel": "buzz", "channelId": "room-ops", "messageId": "a" * 64, "hop": 0}
        aud = {"kind": "group", "channel": "buzz", "complete": True, "participants": [{"actor": "user:dale", "agentRoles": []}]}
        seen = {}

        def model(messages, tools):
            if last_user(messages).startswith(background.TASK_PREFIX):
                seen["task_system"] = messages[0]["content"]
                return {"role": "assistant", "content": "room answer"}
            seen["front_system"] = messages[0]["content"]
            if messages[-1]["role"] == "tool":
                return {"role": "assistant", "content": "On it."}
            return start_call()

        _, fake, _ = self.wake(PA, [turn("research this", actor="user:dale", reply=room, audience=aud)], model)
        self.assertIn(loop.PA_GROUP_PRIVACY_NOTE, seen["front_system"])
        self.assertIn(loop.PA_GROUP_PRIVACY_NOTE, seen["task_system"], "the task has the same group privacy rules as the turn")
        posts = [r[2] for r in fake.requests if r[1] == "/buzz/publish"]
        self.assertEqual([p["content"] for p in posts], ["On it.", "room answer"])
        self.assertTrue(all(p.get("groupId") == "room-ops" or p.get("channelId") == "room-ops" or "room-ops" in json.dumps(p) for p in posts))


class TestSerializedMind(unittest.TestCase):
    def test_isinstance_and_attributes_pass_through(self):
        class Inner:
            archetype = "x"

            def tools(self):
                return [({"function": {"name": "t"}}, lambda args, who: "ran")]

        m = background.SerializedMind(Inner())
        self.assertIsInstance(m, Inner)
        self.assertEqual(m.archetype, "x")
        m.legacy = {"status": "none"}
        self.assertEqual(m.legacy, {"status": "none"})
        self.assertEqual(m.tools()[0][1]({}, "w"), "ran")


if __name__ == "__main__":
    unittest.main()
