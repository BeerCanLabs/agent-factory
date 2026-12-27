"""RT6: a turn being handled is not idle time."""
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_runtime import PA, RUN, Base, turn  # noqa: E402

from runtime import loop  # noqa: E402

BEAT = f"/api/v1/runs/{RUN}/heartbeat"


class TurnHeartbeat(Base):
    def test_rt6_a_long_turn_tells_the_factory_it_is_busy_until_it_ends(self):
        at = {}

        def model(messages, tools):
            at["from"] = len(self.fakes[-1].requests)
            time.sleep(0.5)
            at["to"] = len(self.fakes[-1].requests)
            return {"role": "assistant", "content": "done"}

        with mock.patch.object(loop, "TURN_BEAT_SECONDS", 0.1):
            code, fake, _ = self.wake(PA, [turn("a long one")], model)
        self.assertEqual(code, 0)
        during = [b for _, p, b, _ in fake.requests[at["from"] : at["to"]] if p == BEAT]
        self.assertGreaterEqual(len(during), 3)
        self.assertTrue(all(b["busy"] is True for b in during))
        self.assertEqual([list(b["stages"]) for b in during if "stages" in b], [["firstModelCall"]], "RT4: told once")
        after = [b for _, p, b, _ in fake.requests[at["to"] :] if p == BEAT]
        self.assertTrue(after and all(b == {"busy": True} for b in after), "one more as the turn ends")
        self.assertEqual(fake.requests[-1][1], BEAT)
        said = len(fake.requests)
        time.sleep(0.3)
        self.assertEqual(len(fake.requests), said, "then none")

    def test_rt6_the_stay_awake_window_counts_from_the_end_of_a_turn(self):
        """A turn longer than the window is followed by the whole window, so a follow-up is still answered warm."""
        def model(messages, tools):
            if messages[-1]["content"] == "long":
                time.sleep(1.3)
                self.fakes[-1].mailbox = [{"id": "m1", "payload": turn("next", turnId="t2")}, {"id": "done", "payload": None}]
            return {"role": "assistant", "content": "ok"}

        with mock.patch.object(loop, "warm_window", lambda warm: 1.0):
            _, fake, _ = self.wake({**PA, "warmDownSeconds": 2}, [turn("long")], model)
        self.assertEqual([b["turnId"] for _, p, b, _ in fake.requests if p.endswith("/reply")], ["t1", "t2"])


if __name__ == "__main__":
    unittest.main()
