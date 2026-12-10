import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import agent


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class StayWarmTest(unittest.TestCase):
    """The worker must leave before the factory's own timeout (warmDownSeconds plus up to 15s) so a long poll is never cut off."""

    def run_loop(self, replies, handle_next=lambda n: {"text": "answered"}):
        clock = Clock()
        polls = []

        def poll(wait_ms, http_timeout):
            polls.append((clock.now, wait_ms, http_timeout))
            reply = replies(clock, len(polls)) if callable(replies) else replies.pop(0)
            return reply

        out = agent.stay_warm({"text": "first"}, handle_next, clock.now, poll=poll, clock=clock, sleep=lambda s: setattr(clock, "now", clock.now + s))
        return out, polls, clock

    def test_never_polls_past_the_factory_timeout(self):
        window = agent.WARM_SECONDS - agent.SAFETY_SECONDS

        def idle(clock, n):
            clock.now += agent.POLL_SECONDS  # an empty long poll waits its full time
            return {}

        out, polls, clock = self.run_loop(idle)
        self.assertEqual(out, {"text": "first"})
        last_start, wait_ms, _ = polls[-1]
        self.assertLessEqual(last_start - 1000.0 + wait_ms / 1000, window + 0.001)
        self.assertLess(clock.now - 1000.0, agent.WARM_SECONDS)  # gone before the factory's timeout, with room for its grace

    def test_a_poll_near_the_end_is_shortened_to_what_is_left(self):
        window = agent.WARM_SECONDS - agent.SAFETY_SECONDS

        def idle(clock, n):
            clock.now = 1000.0 + window - 5 if n == 1 else clock.now + 5
            return {}

        _, polls, _ = self.run_loop(idle)
        self.assertEqual(polls[0][1], agent.POLL_SECONDS * 1000)
        self.assertLessEqual(polls[1][1], 5000)

    def test_a_turn_restarts_the_window_from_when_it_arrived_not_when_it_was_answered(self):
        window = agent.WARM_SECONDS - agent.SAFETY_SECONDS
        seen = []

        def handle(n):
            clock_ref["c"].now += 60  # answering takes a minute
            seen.append(n)
            return {"text": "answered"}

        clock_ref = {}

        def replies(clock, n):
            clock_ref["c"] = clock
            if n == 1:
                clock.now += 10
                return {"message": {"payload": {"content": "hi"}}}
            clock.now += agent.POLL_SECONDS
            return {}

        out, polls, clock = self.run_loop(replies, handle)
        self.assertEqual(out, {"text": "answered"})
        self.assertEqual(len(seen), 1)
        arrived = 1010.0
        self.assertLessEqual(clock.now, arrived + window + agent.POLL_SECONDS)

    def test_done_ends_the_loop_and_errors_back_off_without_spinning(self):
        out, polls, clock = self.run_loop([{"error": "boom"}, {"error": "boom"}, {"message": {"payload": {"done": True}}}])
        self.assertEqual(out, {"text": "first"})
        self.assertEqual(len(polls), 3)
        self.assertGreaterEqual(clock.now - 1000.0, 3.0)  # 1s then 2s


if __name__ == "__main__":
    unittest.main()
