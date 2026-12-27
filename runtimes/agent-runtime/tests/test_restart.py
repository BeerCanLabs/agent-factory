"""RT3: a warm agent rides through a control-plane restart."""
import sys
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_runtime import PA, RUN, Base, FakeFactory, turn  # noqa: E402

from runtime import factory as client  # noqa: E402
from runtime import loop  # noqa: E402
from runtime.factory import Factory, FactoryError  # noqa: E402

MAILBOX = f"/api/v1/runs/{RUN}/mailbox"


class Restart(Base):
    def setUp(self):
        super().setUp()
        for name, value in (("RETRY_FIRST_WAIT", 0.02), ("RETRY_MAX_WAIT", 0.1)):
            p = mock.patch.object(client, name, value)
            p.start()
            self.addCleanup(p.stop)

    def fake(self, config, payloads, model=None):
        fake = FakeFactory(config, payloads, model)
        self.fakes.append(fake)
        return fake

    def test_rt3_a_warm_agent_answers_the_next_message_after_the_factory_was_gone(self):
        fake = self.fake({**PA, "warmDownSeconds": 30}, [turn("first")])
        address, handler = fake.server.server_address, fake.server.RequestHandlerClass
        out = {}
        t = threading.Thread(target=lambda: out.update(code=loop.main(Factory(fake.env()))))
        t.start()
        while not any(path == MAILBOX for _, path, _, _ in fake.requests):
            time.sleep(0.01)
        fake.server.shutdown()
        fake.server.server_close()  # connections are refused from here
        time.sleep(0.4)
        fake.mailbox = [{"id": "m1", "payload": turn("second", turnId="t2")}, {"id": "done", "payload": None}]
        fake.server = ThreadingHTTPServer(address, handler)
        threading.Thread(target=fake.server.serve_forever, daemon=True).start()
        t.join(20)
        self.assertEqual(out.get("code"), 0)
        self.assertEqual([b["turnId"] for _, p, b, _ in fake.requests if p.endswith("/reply")], ["t1", "t2"])

    def test_rt3_answers_that_say_the_factory_is_restarting_are_tried_again(self):
        fake = self.fake({**PA, "warmDownSeconds": 30}, [turn("first")])
        fake.mailbox = [(503, {}), (502, {}), (504, {}), {"id": "m1", "payload": turn("second", turnId="t2")}, {"id": "done", "payload": None}]
        self.assertEqual(loop.main(Factory(fake.env())), 0)
        self.assertEqual(len([1 for _, p, _, _ in fake.requests if p.endswith("/reply")]), 2)

    def test_rt3_a_refusal_is_not_tried_again(self):
        fake = self.fake({**PA, "warmDownSeconds": 30}, [turn("first")])
        fake.mailbox = [(500, {})]
        self.assertEqual(loop.main(Factory(fake.env())), 1)
        self.assertEqual(len([1 for _, p, _, _ in fake.requests if p == MAILBOX]), 1)

    def test_rt3_it_gives_up_after_the_limit(self):
        f = Factory({"FACTORY_URL": "http://127.0.0.1:9", "FACTORY_RUN_ID": RUN, "FACTORY_RUN_TOKEN": "t"})
        with mock.patch.object(client, "RETRY_SECONDS", 0.3):
            t0 = time.time()
            for call in (f.config, f.input, lambda: f.next_message(10)):
                with self.assertRaises(FactoryError) as err:
                    call()
                self.assertTrue(err.exception.restarting)
        self.assertLess(time.time() - t0, 3)

    def test_rt3_a_console_reply_is_repeated_under_one_key(self):
        fake = self.fake(PA, [turn("hi")])
        answers = [(503, {}), (200, {"ok": True})]
        fake.reply_answer = lambda: answers.pop(0)
        self.assertEqual(loop.main(Factory(fake.env())), 0)
        keys = [h.get("idempotency-key") for (_, p, _, _), h in zip(fake.requests, fake.headers_received) if p.endswith("/reply")]
        self.assertEqual(len(keys), 2)
        self.assertTrue(keys[0])
        self.assertEqual(keys[0], keys[1])

    def test_rt3_a_direct_message_and_a_model_call_are_never_repeated(self):
        """They carry no key that prevents a repeat, so a second try could post or bill twice."""
        f = Factory({"FACTORY_URL": "http://127.0.0.1:9", "FACTORY_RUN_ID": RUN, "FACTORY_RUN_TOKEN": "t", "FACTORY_MODEL_BASE_URL": "http://127.0.0.1:9/v1"})
        with mock.patch.object(client.time, "sleep", side_effect=AssertionError("waited to try again")):
            for call in (lambda: f.complete([{"role": "user", "content": "x"}]), lambda: f.send_dm("x")):
                with self.assertRaises(FactoryError):
                    call()


if __name__ == "__main__":
    unittest.main()
