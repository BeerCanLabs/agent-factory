#!/usr/bin/env python3
"""Factory Manager: optional house staff shipped with the Agent Factory (DESIGN_AUTHORITY.md section 6.17)."""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path

from session import ModelClient, Notebook, encode, turn

HERE = Path(__file__).parent
WARM_SECONDS = int(os.environ.get("MANAGER_WARM_SECONDS", "900"))
# The factory stops a run WARM_SECONDS (its `warmDownSeconds`) plus a grace of up to 15s after the run's last turn. The worker
# must be gone before that, or the factory kills it mid long-poll and the run ends "worker exited 128". The window is counted
# from when the turn arrived, not from when this worker finished answering it.
SAFETY_SECONDS = 30
POLL_SECONDS = 20
MAX_BACKOFF = 30.0


def read_input() -> dict:
    raw = os.environ.get("FACTORY_INPUT")
    if not raw:
        path = Path(os.environ.get("FACTORY_INPUT_FILE", "/tmp/factory-input.json"))
        if path.exists():
            raw = path.read_text("utf-8")
    if not raw:
        return {}
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        return {"content": raw}
    return value if isinstance(value, dict) else {}


_ORIGINAL_URLOPEN = urllib.request.urlopen
_DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _urlopen(req: urllib.request.Request, timeout: float):
    if urllib.request.urlopen is not _ORIGINAL_URLOPEN:
        return urllib.request.urlopen(req, timeout=timeout)
    return _DIRECT.open(req, timeout=timeout)


def _call(method: str, path: str, body: dict | None = None, timeout: int = 40) -> dict:
    url = os.environ.get("FACTORY_URL", "").rstrip("/")
    run_id = os.environ.get("FACTORY_RUN_ID", "")
    token = os.environ.get("FACTORY_RUN_TOKEN", "")
    if not (url and run_id and token):
        return {"error": "factory_unconfigured"}
    req = urllib.request.Request(
        f"{url}/api/v1/runs/{run_id}/{path}",
        data=json.dumps(body).encode("utf-8") if body is not None else None,
        method=method,
        headers={"content-type": "application/json", "authorization": f"Bearer {token}"},
    )
    try:
        with _urlopen(req, timeout=timeout) as res:
            raw = res.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        return {"error": f"http_{err.code}"}
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
        return {"error": "unreachable"}


def reply(payload: dict, answer: dict) -> None:
    """Answers a console turn (AM2). The factory shows it only to the person who asked and adds the AP3 footnote."""
    reply_to = payload.get("replyTo") or {}
    turn_id = payload.get("turnId")
    if reply_to.get("channel") == "console" and isinstance(turn_id, str):
        content = json.dumps(answer["body"]) if answer.get("type") == "raw" else encode(answer)
        sent = _call("POST", "reply", {"turnId": turn_id, "content": content})
        if sent.get("error"):
            print(f"[factory-manager] reply was not delivered: {sent['error']}", flush=True)


def conversation_request(payload: dict) -> dict:
    """AM5: the console asks every agent for a person's conversations. The manager keeps none a console should list."""
    request = payload.get("request") or {}
    if request.get("op") == "turns":
        return {"type": "raw", "body": {"conversation": None, "turns": []}}
    return {"type": "raw", "body": {"conversations": []}}


def handle(payload: dict, soul: str, memory: Path, model: ModelClient) -> dict:
    if payload.get("kind") == "conversation-request":
        answer = conversation_request(payload)
        reply(payload, answer)
        return {"type": "message", "text": ""}
    caller = payload.get("caller") or {}
    actor = caller.get("actor") if isinstance(caller, dict) else None
    if not isinstance(actor, str) or not actor:
        answer = {"type": "message", "text": "I only talk to people the factory has identified."}
    else:
        answer = turn(payload, soul, Notebook(memory, actor), model)
    reply(payload, answer)
    return answer


def stay_warm(last: dict, handle_next, started: float, *, poll=None, clock=time.time, sleep=time.sleep) -> dict:
    """Answer follow-up turns until the warm window closes, never past it.

    The window ends WARM_SECONDS - SAFETY_SECONDS after the last turn arrived (the run's start before any), and each long
    poll is cut to what is left of it, so a poll can never outlive the factory's own timeout for this run.
    """
    poll = poll or (lambda wait_ms, http_timeout: _call("GET", f"mailbox?timeout={wait_ms}", timeout=http_timeout))
    window = max(1, WARM_SECONDS - SAFETY_SECONDS)
    deadline = started + window
    backoff = 1.0
    while True:
        remaining = deadline - clock()
        if remaining < 1:
            return last
        wait = min(POLL_SECONDS, remaining)
        got = poll(int(wait * 1000), int(wait) + 20)
        if got.get("error"):
            sleep(min(backoff, max(0.0, deadline - clock())))  # never spin against the control plane (GAP-030)
            backoff = min(backoff * 2, MAX_BACKOFF)
            continue
        backoff = 1.0
        arrived = clock()
        message = got.get("message")
        if not message:
            continue
        nxt = message.get("payload") if isinstance(message, dict) else None
        if not isinstance(nxt, dict):
            continue
        if nxt.get("done"):
            return last
        last = handle_next(nxt)
        deadline = arrived + window


def main() -> int:
    memory = Path(os.environ.get("MEMORY_DIR", "/tmp/factory-manager-mind"))
    soul = (HERE / "soul.md").read_text("utf-8")
    model = ModelClient()
    started = time.time()
    payload = read_input()

    if payload.get("factoryKind") == "smoke":
        content = str(payload.get("content") or payload.get("message") or payload.get("text") or "Activation smoke check")
        last = turn({"content": content}, soul, Notebook(memory, "factory:smoke"), model)
        reply_text = last.get("text", "")
        out = Path(os.environ.get("FACTORY_RESULT_FILE", "/tmp/factory-result.json"))
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(
            json.dumps(
                {
                    "status": "succeeded",
                    "message": reply_text,
                    "reply": reply_text,
                    "output": {"reply": reply_text, "message": reply_text},
                },
                indent=2,
            ),
            "utf-8",
        )
        return 0

    last = handle(payload, soul, memory, model)

    # Stay warm for follow-up turns: the CLI sends tool results and the person's next words here (GAP-176).
    last = stay_warm(last, lambda nxt: handle(nxt, soul, memory, model), started)

    reply_text = last.get("text", "")
    out = Path(os.environ.get("FACTORY_RESULT_FILE", "/tmp/factory-result.json"))
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(
        json.dumps(
            {
                "status": "succeeded",
                "message": reply_text,
                "reply": reply_text,
                "output": {"reply": reply_text, "message": reply_text},
            },
            indent=2,
        ),
        "utf-8",
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
