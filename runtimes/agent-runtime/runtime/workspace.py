"""RT10: the tools of a run that has a workspace. They work in another program, beside this one: it copies the approved
repositories and runs their commands apart from the agent. This module only passes a call on and its answer back."""
from __future__ import annotations

import http.client
import json
import os
import socket
import sys

from runtime.skills import MAX_RESULT_CHARS, Tool

# The longest command is 20 minutes, and one may wait for another to end.
CALL_SECONDS = 2700.0
# A coding job takes many small steps. The agent's budget bounds what they cost.
WORKSPACE_MAX_ROUNDS = 80


class _Local(http.client.HTTPConnection):
    def __init__(self, path: str, timeout: float):
        super().__init__("localhost", timeout=timeout)
        self._path = path

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self._path)


def _ask(path: str, method: str, url: str, body: dict | None = None, timeout: float = CALL_SECONDS) -> dict:
    conn = _Local(path, timeout)
    try:
        conn.request(method, url, body=None if body is None else json.dumps(body))
        got = json.loads(conn.getresponse().read().decode("utf-8"))
        return got if isinstance(got, dict) else {"error": "the workspace gave no usable answer"}
    finally:
        conn.close()


def workspace_call(name: str, arguments: dict) -> dict:
    """One workspace tool, for a skill's own code: the whole answer, without the model in between. `{"error": ...}` when it
    failed or the run has no workspace. A supported contract: docs/design/workspaces.md."""
    path = os.environ.get("FACTORY_WORKSPACE_SOCKET")
    if not path:
        return {"error": "this run has no workspace", "code": "no_workspace"}
    try:
        return _ask(path, "POST", "/call", {"name": name, "arguments": arguments})
    except (OSError, ValueError, http.client.HTTPException) as err:
        return {"error": f"the workspace did not answer: {type(err).__name__}", "code": "workspace_unavailable"}


def workspace_tools() -> list[Tool]:
    """The workspace's tools, or none when this run has no workspace."""
    path = os.environ.get("FACTORY_WORKSPACE_SOCKET")
    if not path:
        return []

    def handler(name: str):
        def call(arguments: dict, _context: dict) -> str:
            return json.dumps(workspace_call(name, arguments), ensure_ascii=False)[:MAX_RESULT_CHARS]

        return call

    try:
        specs = _ask(path, "GET", "/tools", timeout=30).get("tools") or []
    except (OSError, ValueError, http.client.HTTPException) as err:
        print(f"[runtime] the workspace did not answer: {type(err).__name__}", file=sys.stderr)
        return []
    return [Tool("runtime", s["name"], s["description"], s["parameters"], handler(s["name"]), data_class="public") for s in specs]
