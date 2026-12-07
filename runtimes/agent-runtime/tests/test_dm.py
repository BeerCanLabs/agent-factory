"""#783: the runtime's one way to DM a person is the factory's generic DM route."""
import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from runtime.factory import Factory, FactoryError  # noqa: E402


class _Handler(BaseHTTPRequestHandler):
    seen: list = []

    def _answer(self, status, body):
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        size = int(self.headers.get("content-length") or 0)
        body = json.loads(self.rfile.read(size) or b"{}")
        self.seen.append(("POST", self.path, self.headers.get("authorization"), body))
        if body.get("to") == "token:mallory":
            return self._answer(403, {"error": "recipient_not_allowed"})
        if body.get("surface") == "nope":
            return self._answer(400, {"error": "surface_not_private"})
        if self.path.endswith("/console-dm"):
            return self._answer(200, {"ok": True, "delivered": "console", "seq": 1001})
        self._answer(200, {"ok": True, "delivered": body.get("surface") or "discord"})

    def do_GET(self):
        self.seen.append(("GET", self.path, self.headers.get("authorization"), None))
        self._answer(200, {"surfaces": [{"surface": "discord", "private_dm": True}, {"surface": "fake-sms", "private_dm": True}]})

    def log_message(self, *args):
        pass


class SendDm(unittest.TestCase):
    def setUp(self):
        _Handler.seen = []
        self.server = HTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.factory = Factory({"FACTORY_URL": f"http://127.0.0.1:{self.server.server_port}", "FACTORY_RUN_ID": "run 1", "FACTORY_RUN_TOKEN": "tok"})

    def tearDown(self):
        self.server.shutdown()

    def test_send_dm_posts_to_the_run_dm_route_with_the_run_token(self):
        out = self.factory.send_dm("hello", surface="fake-sms")
        self.assertEqual(out["delivered"], "fake-sms")
        method, path, auth, body = _Handler.seen[0]
        self.assertEqual((method, path, auth), ("POST", "/api/v1/runs/run%201/dm", "Bearer tok"))
        self.assertEqual(body, {"content": "hello", "surface": "fake-sms"})

    def test_no_surface_leaves_the_choice_to_the_factory(self):
        self.factory.send_dm("hello")
        self.assertEqual(_Handler.seen[0][3], {"content": "hello"})

    def test_handoff_retry_marks_the_request_for_audit(self):
        self.factory.send_dm("hello", handoff_retry=True)
        self.assertEqual(_Handler.seen[0][3], {"content": "hello", "handoffRetry": True})

    def test_a_refusal_is_a_factory_error_with_the_reason(self):
        with self.assertRaises(FactoryError) as caught:
            self.factory.send_dm("hello", surface="nope")
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.body, {"error": "surface_not_private"})

    def test_dm_surfaces_lists_what_the_factory_offers(self):
        self.assertEqual(self.factory.dm_surfaces(), ["discord", "fake-sms"])


class SendConsoleDm(unittest.TestCase):
    def setUp(self):
        _Handler.seen = []
        self.server = HTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.factory = Factory({"FACTORY_URL": f"http://127.0.0.1:{self.server.server_port}", "FACTORY_RUN_ID": "run 1", "FACTORY_RUN_TOKEN": "tok"})

    def tearDown(self):
        self.server.shutdown()

    def test_send_console_dm_posts_to_console_dm_route_with_run_token(self):
        out = self.factory.send_console_dm("hello in console")
        self.assertEqual(out, {"ok": True, "delivered": "console", "seq": 1001})
        method, path, auth, body = _Handler.seen[0]
        self.assertEqual((method, path, auth), ("POST", "/api/v1/runs/run%201/console-dm", "Bearer tok"))
        self.assertEqual(body, {"content": "hello in console"})

    def test_send_console_dm_forwards_to_and_raises_on_refusal(self):
        self.factory.send_console_dm("hi owner", to="token:alice")
        self.assertEqual(_Handler.seen[0][3], {"content": "hi owner", "to": "token:alice"})
        with self.assertRaises(FactoryError) as caught:
            self.factory.send_console_dm("no", to="token:mallory")
        self.assertEqual(caught.exception.status, 403)
        self.assertEqual(caught.exception.body, {"error": "recipient_not_allowed"})


if __name__ == "__main__":
    unittest.main()
