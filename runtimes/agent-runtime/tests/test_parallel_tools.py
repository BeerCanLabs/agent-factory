"""RT8: read-only tools a skill's manifest marks run together; everything else runs alone and in order."""
import json
import sys
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_runtime import PA, turn  # noqa: E402
from test_runtime import TestSkills as SkillsBase  # noqa: E402

BODY = """
import json, threading, time
LOCK = threading.Lock()
RUNNING, LOG = [], []
def work(kind):
    def handler(args, ctx):
        with LOCK:
            LOG.append(('start', kind, args.get('n'), list(RUNNING)))
            RUNNING.append(kind)
        time.sleep(args.get('s', 0.4))
        with LOCK:
            RUNNING.remove(kind)
            LOG.append(('end', kind, args.get('n'), list(RUNNING)))
        if args.get('fail'):
            raise ValueError('broken')
        return f"{kind} {args.get('n')}"
    return handler
def tools():
    spec = {'type': 'object', 'properties': {}}
    return [{'name': 'look', 'description': 'd', 'parameters': spec, 'handler': work('look')},
            {'name': 'save', 'description': 'd', 'parameters': spec, 'handler': work('save')},
            {'name': 'history', 'description': 'd', 'parameters': spec, 'handler': lambda a, c: json.dumps(LOG)}]
"""


class ParallelTools(SkillsBase):
    def round(self, calls, marked=("look",), methods=("GET",)):
        self.write_skill(body=BODY)
        seen = {"n": 0}

        def model(messages, tools):
            seen["n"] += 1
            if seen["n"] == 1:
                seen["t0"] = time.time()
                return {"role": "assistant", "content": "", "tool_calls": [
                    {"id": f"c{i}", "type": "function", "function": {"name": n, "arguments": json.dumps({"n": i, **a})}} for i, (n, a) in enumerate(calls)]}
            if seen["n"] == 2:
                seen["took"] = time.time() - seen["t0"]
                seen["results"] = [(m["tool_call_id"], m["content"]) for m in messages if m["role"] == "tool"]
                return {"role": "assistant", "content": "", "tool_calls": [{"id": "h", "type": "function", "function": {"name": "history", "arguments": "{}"}}]}
            seen["log"] = json.loads(messages[-1]["content"])
            return {"role": "assistant", "content": "done"}

        code, _, _ = self.wake({**PA, "skills": [{"id": "notes", "parallelTools": list(marked), "actionMethods": list(methods)}]}, [turn("go")], model)
        self.assertEqual(code, 0)
        return seen

    def test_rt8_three_reads_take_as_long_as_one_and_answer_in_order(self):
        seen = self.round([("look", {"s": 0.9}), ("look", {"s": 0.6}), ("look", {"s": 0.3})])
        self.assertLess(seen["took"], 1.5)
        self.assertEqual(seen["results"], [("c0", "look 0"), ("c1", "look 1"), ("c2", "look 2")])

    def test_rt8_a_write_among_them_never_overlaps(self):
        seen = self.round([("look", {}), ("look", {}), ("save", {}), ("look", {}), ("save", {}), ("save", {})])
        self.assertEqual([r[1] for r in seen["results"]], ["look 0", "look 1", "save 2", "look 3", "save 4", "save 5"])
        for what, kind, n, others in seen["log"]:
            if kind == "save":
                self.assertEqual(others, [], f"save {n} overlapped")
        starts = [n for what, _, n, _ in seen["log"] if what == "start"]
        self.assertEqual(sorted(starts[:2]), [0, 1])
        self.assertEqual(starts[2:], [2, 3, 4, 5])

    def test_rt8_nothing_runs_together_unless_the_manifest_says_so(self):
        seen = self.round([("look", {"s": 0.2})] * 3, marked=())
        self.assertGreaterEqual(seen["took"], 0.6)
        self.assertTrue(all(others == [] for _, _, _, others in seen["log"]))

    def one_at_a_time(self, methods):
        seen = self.round([("look", {"s": 0.2})] * 3, methods=methods)
        self.assertGreaterEqual(seen["took"], 0.6)
        self.assertTrue(all(others == [] for _, _, _, others in seen["log"]))

    def test_rt8_a_skill_that_writes_runs_one_at_a_time_whatever_its_list_says(self):
        self.one_at_a_time(("GET", "POST"))

    def test_rt8_a_skill_that_declares_no_actions_runs_one_at_a_time(self):
        self.one_at_a_time(())

    def test_rt8_one_that_fails_does_not_disturb_the_others(self):
        seen = self.round([("look", {"s": 0.1}), ("look", {"s": 0.1, "fail": True}), ("look", {"s": 0.1})])
        self.assertEqual([r[1] for r in seen["results"]], ["look 0", "error: broken", "look 2"])


# Only this file's own tests, not the ones the base class brings along.
for _name in [n for n in dir(SkillsBase) if n.startswith("test_")]:
    setattr(ParallelTools, _name, None)
del SkillsBase

if __name__ == "__main__":
    unittest.main()
