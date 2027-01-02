import json
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import tavily_search as ts


class DummyResponse:
    def __init__(self, data: dict, status: int = 200):
        self.raw = json.dumps(data).encode("utf-8")
        self.status = status

    def read(self, *args, **kwargs):
        return self.raw

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass


class TavilySearchTest(unittest.TestCase):
    def setUp(self):
        self.env = mock.patch.dict(
            os.environ,
            {
                "TAVILY_BASE_URL": "http://127.0.0.1:8081/tavily",
                "FACTORY_RUN_TOKEN": "test-run-token",
            },
        )
        self.env.start()

    def tearDown(self):
        self.env.stop()

    @mock.patch("urllib.request.urlopen")
    def test_search_success(self, mock_urlopen):
        mock_urlopen.return_value = DummyResponse({
            "results": [
                {"title": "Test Title", "url": "https://example.com", "content": "Sample content"}
            ]
        })
        res = ts.search("Queen Creek housing market")
        self.assertTrue(res.get("ok"))
        self.assertEqual(len(res["results"]), 1)
        self.assertEqual(res["results"][0]["title"], "Test Title")

        call_args = mock_urlopen.call_args
        req = call_args[0][0]
        self.assertEqual(req.full_url, "http://127.0.0.1:8081/tavily/search")
        self.assertEqual(req.headers.get("Authorization"), "Bearer test-run-token")
        body = json.loads(req.data.decode("utf-8"))
        self.assertEqual(body["query"], "Queen Creek housing market")
        self.assertNotIn("api_key", body)
        self.assertNotIn("TAVILY_API_KEY", json.dumps(body))

    def test_search_empty_query(self):
        res = ts.search("   ")
        self.assertFalse(res["ok"])
        self.assertEqual(res["error"], "invalid_request")

    def test_missing_base_url(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            res = ts.search("test query")
            self.assertFalse(res["ok"])
            self.assertEqual(res["error"], "GatekeeperEgressNotConfigured")

    @mock.patch("urllib.request.urlopen")
    def test_extract_success(self, mock_urlopen):
        mock_urlopen.return_value = DummyResponse({
            "results": [
                {"url": "https://example.com/article", "raw_content": "# Article\nClean markdown"}
            ]
        })
        res = ts.extract("https://example.com/article")
        self.assertTrue(res.get("ok"))
        call_args = mock_urlopen.call_args
        req = call_args[0][0]
        self.assertEqual(req.full_url, "http://127.0.0.1:8081/tavily/extract")
        body = json.loads(req.data.decode("utf-8"))
        self.assertEqual(body["urls"], ["https://example.com/article"])

    def test_extract_empty_urls(self):
        res = ts.extract([])
        self.assertFalse(res["ok"])
        self.assertEqual(res["error"], "invalid_request")

    @mock.patch("urllib.request.urlopen")
    def test_tool_calling_dispatcher(self, mock_urlopen):
        mock_urlopen.return_value = DummyResponse({"results": []})
        defs = ts.tool_definitions()
        self.assertEqual(len(defs), 2)
        names = [d["function"]["name"] for d in defs]
        self.assertIn("web_search", names)
        self.assertIn("web_extract", names)

        res = ts.handle_tool_call("web_search", {"query": "AZ real estate"})
        self.assertTrue(res.get("ok"))

        err = ts.handle_tool_call("unknown_tool", {})
        self.assertFalse(err.get("ok"))

    def test_tools_dry_run_does_not_call_tavily(self):
        names = [t["name"] for t in ts.tools()]
        self.assertEqual(names, ["web_search", "web_extract"])
        result = json.loads(ts.tools()[0]["handler"]({"query": "test", "dryRun": True}, {"dryRun": True}))
        self.assertTrue(result["ok"])
        self.assertTrue(result["dryRun"])
        self.assertEqual(result["tool"], "web_search")


if __name__ == "__main__":
    unittest.main()
