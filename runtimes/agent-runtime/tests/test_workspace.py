"""RT10: a run with a workspace gets its tools, and the runtime itself runs no command."""
import json
import os
import socketserver
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from runtime.workspace import workspace_call, workspace_tools  # noqa: E402
from test_runtime import Base, PA, turn  # noqa: E402

SPEC = {"name": "workspace_run", "description": "Run a command.", "parameters": {"type": "object", "properties": {"command": {"type": "string"}}}}


class FakeWorkspace:
    def __init__(self, path):
        calls = self.calls = []

        class Handler(BaseHTTPRequestHandler):
            def answer(self, value):
                raw = json.dumps(value).encode()
                self.send_response(200)
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                self.answer({"tools": [SPEC]})

            def do_POST(self):
                calls.append(json.loads(self.rfile.read(int(self.headers["content-length"]))))
                self.answer({"exitCode": 1, "output": f"step {len(calls)}"})

            def address_string(self):
                return "local"

            def log_message(self, *_):
                pass

        self.server = socketserver.ThreadingUnixStreamServer(path, Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class WorkspaceTools(Base):
    def setUp(self):
        super().setUp()
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "socket")

    def tearDown(self):
        os.environ.pop("FACTORY_WORKSPACE_SOCKET", None)
        self.dir.cleanup()
        super().tearDown()

    def test_no_workspace_means_no_tools(self):
        self.assertEqual(workspace_tools(), [])
        os.environ["FACTORY_WORKSPACE_SOCKET"] = self.path
        self.assertEqual(workspace_tools(), [])

    def test_a_call_is_passed_on_and_its_answer_comes_back(self):
        os.environ["FACTORY_WORKSPACE_SOCKET"] = self.path
        ws = FakeWorkspace(self.path)
        try:
            (tool,) = workspace_tools()
            self.assertEqual(json.loads(tool.handler({"command": "make test"}, {})), {"exitCode": 1, "output": "step 1"})
            self.assertEqual(ws.calls, [{"name": "workspace_run", "arguments": {"command": "make test"}}])
        finally:
            ws.close()
        self.assertIn("did not answer", tool.handler({}, {}))

    def test_a_skills_own_code_runs_a_command_and_reads_the_result_itself(self):
        skill = "def check():\n    from runtime.workspace import workspace_call\n    return workspace_call('workspace_run', {'repository': 'a/b', 'command': 'make test'})\n"
        scope: dict = {}
        exec(skill, scope)
        self.assertEqual(scope["check"](), {"error": "this run has no workspace", "code": "no_workspace"})
        os.environ["FACTORY_WORKSPACE_SOCKET"] = self.path
        self.assertEqual(scope["check"]()["code"], "workspace_unavailable")
        ws = FakeWorkspace(self.path)
        try:
            self.assertEqual(scope["check"](), {"exitCode": 1, "output": "step 1"})
            self.assertEqual(ws.calls, [{"name": "workspace_run", "arguments": {"repository": "a/b", "command": "make test"}}])
        finally:
            ws.close()

    def test_a_coding_turn_may_take_more_steps_than_a_chat_turn(self):
        os.environ["FACTORY_WORKSPACE_SOCKET"] = self.path
        ws = FakeWorkspace(self.path)
        steps = {"n": 0}

        def model(messages, tools):
            steps["n"] += 1
            if steps["n"] <= 20:
                return {"role": "assistant", "content": "", "tool_calls": [{"id": f"c{steps['n']}", "type": "function", "function": {"name": "workspace_run", "arguments": "{\"command\": \"make\"}"}}]}
            return {"role": "assistant", "content": "done: " + messages[-1]["content"]}

        try:
            code, fake, _ = self.wake({**PA, "memory": {"archetype": "purpose-built"}}, [turn("Fix the build.")], model)
        finally:
            ws.close()
        self.assertEqual(code, 0)
        self.assertEqual(len(ws.calls), 20)


if __name__ == "__main__":
    unittest.main()
