"""RT3: a warm agent rides through a control-plane restart."""
import json
import socket
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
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

    def test_rt3_a_direct_message_is_never_repeated(self):
        """It carries no key that prevents a repeat, so a second try could post twice."""
        f = Factory({"FACTORY_URL": "http://127.0.0.1:9", "FACTORY_RUN_ID": RUN, "FACTORY_RUN_TOKEN": "t"})
        with mock.patch.object(client.time, "sleep", side_effect=AssertionError("waited to try again")):
            with self.assertRaises(FactoryError):
                f.send_dm("x")


class Egress(BaseHTTPRequestHandler):
    """A gatekeeper-egress that gives the answers it is told to, one per call: (status, body, headers), or None to cut the call off."""

    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)))
        self.server.bodies.append(body)
        answer = self.server.answers.pop(0)
        if answer is None:
            self.connection.shutdown(socket.SHUT_RDWR)
            return
        status, out, headers = answer
        data = json.dumps(out).encode()
        self.send_response(status)
        for k, v in {**headers, "content-length": str(len(data))}.items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)


NOT_SENT = (503, {"error": "control_plane_unavailable"}, {"x-factory-not-sent": "1"})
ANSWER = (200, {"choices": [{"message": {"role": "assistant", "content": "ok"}}]}, {})


class EgressRestart(unittest.TestCase):
    def setUp(self):
        for name, value in (("RETRY_FIRST_WAIT", 0.02), ("RETRY_MAX_WAIT", 0.1)):
            p = mock.patch.object(client, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.server = self.serve(("127.0.0.1", 0))
        self.addCleanup(lambda: self.server.server_close())
        url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.factory = Factory({"FACTORY_URL": url, "FACTORY_RUN_ID": RUN, "FACTORY_RUN_TOKEN": "t", "FACTORY_MODEL_BASE_URL": f"{url}/models/v1", "DISCORD_BASE_URL": f"{url}/discord", "BUZZ_BASE_URL": f"{url}/buzz"})

    def serve(self, address):
        server = ThreadingHTTPServer(address, Egress)
        server.bodies, server.answers = [], []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        return server

    def model(self):
        return self.factory.complete([{"role": "user", "content": "x"}])

    def test_rt3_a_model_call_is_made_again_only_when_nothing_was_sent(self):
        self.server.answers = [NOT_SENT, NOT_SENT, ANSWER]
        self.assertEqual(self.model()["content"], "ok")
        self.assertEqual(len(self.server.bodies), 3)

    def test_rt3_a_model_call_that_may_have_arrived_is_reported_and_never_made_again(self):
        for answer in (None, (503, {"error": "control_plane_unavailable"}, {}), (502, {"error": "upstream_unreachable"}, {}), (504, {"error": "upstream_timeout"}, {})):
            self.server.bodies.clear()
            self.server.answers = [answer, ANSWER]
            with self.assertRaises(FactoryError):
                self.model()
            self.assertEqual(len(self.server.bodies), 1, answer)

    def test_rt3_a_model_call_waits_for_an_egress_that_refuses_connections(self):
        address = self.server.server_address
        self.server.shutdown()
        self.server.server_close()

        def back():
            time.sleep(0.3)
            self.server = self.serve(address)
            self.server.answers = [ANSWER]

        t = threading.Thread(target=back)
        t.start()
        self.assertEqual(self.model()["content"], "ok")
        t.join()

    def test_rt3_a_discord_reply_is_repeated_under_one_nonce(self):
        self.server.answers = [NOT_SENT, None, (502, {"error": "upstream_unreachable"}, {}), (503, "busy", {}), (200, {"id": "1"}, {})]
        self.factory.reply_discord("123", "hi")
        self.assertEqual(len(self.server.bodies), 5)
        self.assertEqual(len({b["nonce"] for b in self.server.bodies}), 1)
        self.assertTrue(all(b["enforce_nonce"] is True and len(b["nonce"]) <= 25 for b in self.server.bodies))
        self.server.answers = [(200, {"id": "2"}, {})]
        self.factory.reply_discord("123", "hi")
        self.assertNotEqual(self.server.bodies[-1]["nonce"], self.server.bodies[0]["nonce"], "another reply is another message")

    def test_rt3_a_discord_reply_that_may_have_arrived_is_not_sent_after_the_nonce_is_forgotten(self):
        self.server.answers = [None] + [NOT_SENT] * 50
        with mock.patch.object(client, "DISCORD_NONCE_SECONDS", 0.2):
            with self.assertRaises(FactoryError):
                self.factory.reply_discord("123", "hi")
        self.assertLess(len(self.server.bodies), 20)

    def test_rt3_a_buzz_reply_is_repeated_as_the_same_event(self):
        self.server.answers = [NOT_SENT, None, (502, {"error": "relay_timeout"}, {}), (200, {"ok": True}, {})]
        with mock.patch.object(client.time, "time", side_effect=iter(range(1_800_000_000, 1_800_000_900, 7))):
            self.factory.reply_buzz("room-ops", "hi")
        self.assertEqual(len(self.server.bodies), 4)
        self.assertTrue(all(b == self.server.bodies[0] for b in self.server.bodies))
        self.assertIsInstance(self.server.bodies[0]["createdAt"], int)

    def test_rt3_a_channel_refusal_is_not_tried_again(self):
        for post, answer in (
            (lambda: self.factory.reply_discord("123", "hi"), (403, {"error": "route_not_allowed"}, {})),
            (lambda: self.factory.reply_discord("123", "hi"), (503, {"error": "paused"}, {})),
            (lambda: self.factory.reply_buzz("room-ops", "hi"), (502, {"error": "relay_rejected"}, {})),
        ):
            self.server.bodies.clear()
            self.server.answers = [answer]
            with self.assertRaises(FactoryError):
                post()
            self.assertEqual(len(self.server.bodies), 1)


if __name__ == "__main__":
    unittest.main()
