import io
import json
import os
import sys
import threading
import unittest
import zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import github_actions as ga

RUN = {"id": 7, "name": "Tests", "head_branch": "main", "status": "completed", "conclusion": "success"}


def zipped(files: dict) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name, body in files.items():
            z.writestr(name, body)
    return out.getvalue()


class GithubActionsTest(unittest.TestCase):
    def setUp(self):
        self.answers, self.seen = {}, []
        test = self

        class Fake(BaseHTTPRequestHandler):
            def answer(self):
                body = self.rfile.read(int(self.headers.get("content-length") or 0))
                test.seen.append((self.command, self.path, body, self.headers.get("authorization")))
                got = test.answers.get(self.path.split("?")[0], (404, {"message": "Not Found"}))
                got = got.pop(0) if isinstance(got, list) else got
                status, value, *headers = got
                data = value if isinstance(value, bytes) else json.dumps(value).encode()
                self.send_response(status)
                for k, v in (headers[0] if headers else {}).items():
                    self.send_header(k, v)
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = answer

            def log_message(self, *_):
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.env = mock.patch.dict(os.environ, {"GITHUB_BASE_URL": f"http://127.0.0.1:{self.server.server_port}/github", "FACTORY_RUN_TOKEN": "run-token"})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.server.shutdown()
        self.server.server_close()

    def call(self, name, context=None, **args):
        tool = next(t for t in ga.tools() if t["name"] == name)
        return json.loads(tool["handler"]({"repository": "acme/app", **args}, context or {}))

    def on(self, path, *answer):
        self.answers["/github/repos/acme/app/actions" + path] = answer[0] if isinstance(answer[0], list) else answer

    def test_starts_a_job_and_returns_the_run_github_names(self):
        self.on("/workflows/test.yml/dispatches", 200, {"workflow_run_id": 7})
        out = self.call("start_ci_job", workflow="test.yml", ref="main", inputs={"branch": "agent/x"})
        self.assertEqual((out["ok"], out["runId"]), (True, 7))
        self.assertEqual(json.loads(self.seen[0][2]), {"ref": "main", "inputs": {"branch": "agent/x"}})
        self.assertEqual(self.seen[0][3], "Bearer run-token")

    def test_never_guesses_which_run_it_started(self):
        self.on("/workflows/test.yml/dispatches", 204, b"")
        out = self.call("start_ci_job", workflow="test.yml", ref="main")
        self.assertIsNone(out["runId"])
        self.assertEqual(len(self.seen), 1)

    def test_a_job_that_is_not_approved_is_reported_as_refused(self):
        self.on("/workflows/deploy.yml/dispatches", 403, {"error": "ci_job_not_approved"})
        out = self.call("start_ci_job", workflow="deploy.yml", ref="main")
        self.assertFalse(out["ok"])
        self.assertEqual(out["error"], "ci_job_not_approved")
        self.assertIn("admin", out["message"])

    def test_only_success_is_a_pass(self):
        self.on("/runs/7/jobs", 200, {"total_count": 1, "jobs": [{"id": 9, "name": "unit", "status": "completed", "conclusion": "failure", "steps": [{"name": "Build", "conclusion": "success"}, {"name": "Test", "conclusion": "failure"}]}]})
        for conclusion in ("success", "failure", "cancelled", "timed_out", "skipped", "neutral", "action_required", None):
            self.on("/runs/7", 200, {**RUN, "conclusion": conclusion})
            out = self.call("get_ci_job", runId=7)
            self.assertEqual(out["passed"], conclusion == "success", conclusion)
            self.assertEqual(out["result"], conclusion or "unknown")
        self.assertEqual(out["jobs"][0]["failedSteps"], ["Test"])
        self.on("/runs/7", 200, {**RUN, "status": "in_progress", "conclusion": None})
        out = self.call("get_ci_job", runId=7)
        self.assertEqual((out["finished"], out["passed"], out["result"]), (False, False, "not_finished"))

    def test_waits_for_the_end(self):
        self.on("/runs/7", [(200, {**RUN, "status": "queued", "conclusion": None}), (200, RUN)])
        self.on("/runs/7/jobs", 200, {"jobs": []})
        with mock.patch.object(ga, "POLL_SECONDS", 0.01):
            self.assertTrue(self.call("get_ci_job", runId=7, waitSeconds=5)["passed"])

    def test_reads_the_errors_and_the_end_of_a_log(self):
        log = "\ufeff2026-01-01T00:00:00.1Z first\n" + "2026-01-01T00:00:00.1Z filler\n" * 5000 + "2026-01-01T00:00:01.2Z ##[error]one test failed\n2026-01-01T00:00:01.3Z bye\n"
        self.on("/jobs/9/logs", 200, log.encode())
        out = self.call("read_ci_log", jobId=9)
        self.assertEqual(out["errors"], ["one test failed"])
        self.assertTrue(out["end"].endswith("bye"))
        self.assertTrue(out["shortened"])
        self.assertLessEqual(len(out["end"]), ga.MAX_TEXT_CHARS)
        self.on("/jobs/9/logs", 200, b"short", {"x-factory-truncated": "1"})
        self.assertTrue(self.call("read_ci_log", jobId=9)["shortened"])

    def test_reads_output_files_a_part_at_a_time(self):
        self.on("/runs/7/artifacts", 200, {"artifacts": [{"id": 3, "name": "report", "size_in_bytes": 10, "expired": False}]})
        self.assertEqual(self.call("list_ci_output", runId=7)["outputs"][0]["outputId"], 3)
        self.on("/artifacts/3/zip", 200, zipped({"a.txt": "hello", "big.txt": "x" * 20_000_000, "b.bin": b"\0\1"}))
        self.assertEqual([f["file"] for f in self.call("read_ci_output", outputId=3)["files"]], ["a.txt", "big.txt", "b.bin"])
        self.assertEqual(self.call("read_ci_output", outputId=3, file="a.txt")["text"], "hello")
        big = self.call("read_ci_output", outputId=3, file="big.txt")
        self.assertEqual((len(big["text"]), big["shortened"]), (ga.MAX_TEXT_CHARS, True))
        self.assertIsNone(self.call("read_ci_output", outputId=3, file="b.bin")["text"])
        self.assertEqual(self.call("read_ci_output", outputId=3, file="../a.txt")["error"], "file_not_found")
        self.on("/artifacts/3/zip", 200, b"not a zip")
        self.assertEqual(self.call("read_ci_output", outputId=3)["error"], "unreadable_output")
        self.on("/artifacts/3/zip", 413, {"error": "download_too_large"})
        self.assertFalse(self.call("read_ci_output", outputId=3)["ok"])

    def test_sends_nothing_for_a_bad_name(self):
        for tool, args in (("get_ci_job", {"runId": "7/../8"}), ("read_ci_log", {"jobId": "x"}), ("start_ci_job", {"workflow": "../x.yml", "ref": "main"}), ("list_ci_jobs", {"repository": "acme"}), ("list_ci_jobs", {"repository": "acme/.."})):
            self.assertFalse(self.call(tool, **args)["ok"], tool)
        self.assertEqual(self.seen, [])

    def test_a_dry_run_calls_nothing(self):
        for t in ga.tools():
            self.assertTrue(json.loads(t["handler"]({}, {"dryRun": True}))["dryRun"])
        self.assertEqual(self.seen, [])


if __name__ == "__main__":
    unittest.main()
