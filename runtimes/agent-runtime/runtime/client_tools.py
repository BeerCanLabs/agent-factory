"""Caller-executed tools (#960): tools a head offers on a turn, which the head runs, not the runtime.

A head such as the factory CLI sends, with a person's turn, the tools that person may use (`tools`: name, description,
JSON-schema parameters, `mutating`). The runtime offers them to the model next to its own tools. When the model asks for
one, the runtime does not run it: it ends the turn with a protocol reply the head reads,

    {"type": "tool_calls", "calls": [{"id", "name", "arguments"}], "text"?: "..."}

and keeps the turn's working messages (a "frame") in the agent's own notebook directory. The head runs the calls as the
person (asking before anything that changes state) and sends the results as the next turn (`toolResults`: id, name, ok,
result | error | declined). The runtime restores the frame, answers the open calls and continues the same turn.

The runtime holds no power here: it only relays what the model asked for, the head decides whether to run it, and the
factory decides every call the head makes. Only a tool offered on the turn can be asked for; a frame belongs to one
person, is bounded in size and expires. A plain answer on a turn that offered tools is plain text, unless it would read as
protocol, in which case it is wrapped as {"type": "message", "text": ...} so a model cannot make the head act by writing
JSON in its words.
"""
from __future__ import annotations

import hashlib
import json
import re
import time
from pathlib import Path

NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
MAX_TOOLS = 64
MAX_DESCRIPTION = 600
MAX_RESULT_CHARS = 12000
MAX_FRAME_CHARS = 200000
FRAME_TTL_SECONDS = 1800
# Model rounds one turn may take across all of its client-tool hops.
MAX_TURN_ROUNDS = 16


def offered(payload: dict) -> list[dict]:
    """The head's tools for this turn as model tool specs (deduplicated, bounded). Empty when none were offered."""
    raw = payload.get("tools") if isinstance(payload, dict) else None
    if not isinstance(raw, list):
        return []
    out: list[dict] = []
    seen: set[str] = set()
    for t in raw[:MAX_TOOLS]:
        if not isinstance(t, dict):
            continue
        name = t.get("name")
        if not isinstance(name, str) or not NAME.match(name) or name in seen:
            continue
        params = t.get("parameters")
        if not isinstance(params, dict) or params.get("type") != "object":
            params = {"type": "object", "properties": {}}
        seen.add(name)
        out.append(
            {
                "type": "function",
                "function": {"name": name, "description": str(t.get("description") or "")[:MAX_DESCRIPTION], "parameters": params},
            }
        )
    return out


def names(specs: list[dict]) -> set[str]:
    return {s["function"]["name"] for s in specs}


def results_of(payload: dict) -> list[dict] | None:
    raw = payload.get("toolResults") if isinstance(payload, dict) else None
    return [r for r in raw if isinstance(r, dict)] if isinstance(raw, list) else None


def _clip(value: object) -> str:
    text = json.dumps(value, ensure_ascii=False)
    return text if len(text) <= MAX_RESULT_CHARS else text[:MAX_RESULT_CHARS] + "...[truncated]"


def result_message(call_id: str, result: dict | None) -> dict:
    if result is None:
        body: dict = {"ok": False, "error": "no result"}
    else:
        body = {"ok": bool(result.get("ok"))}
        for k in ("result", "error", "declined"):
            if k in result:
                body[k] = result[k]
    return {"role": "tool", "tool_call_id": call_id, "content": _clip(body)}


def protocol_calls(calls: list[dict], text: str) -> str:
    out = []
    for c in calls:
        fn = c.get("function") or {}
        try:
            args = json.loads(fn.get("arguments") or "{}")
        except (TypeError, ValueError):
            args = {}
        out.append({"id": str(c.get("id") or ""), "name": str(fn.get("name") or ""), "arguments": args if isinstance(args, dict) else {}})
    body: dict = {"type": "tool_calls", "calls": out}
    if text.strip():
        body["text"] = text.strip()
    return json.dumps(body, ensure_ascii=False)


def plain(text: str) -> str:
    """A plain answer that would read as protocol is wrapped, so it is shown, never acted on."""
    if text.lstrip()[:1] in ("{", "["):
        return json.dumps({"type": "message", "text": text}, ensure_ascii=False)
    return text


class Frames:
    """Open client-tool turns, one per person, in the agent's own notebook directory."""

    def __init__(self, memory_dir: Path | None, clock=time.time):
        self.dir = Path(memory_dir) / "client-tool-frames" if memory_dir else None
        self.clock = clock

    def _path(self, who: str) -> Path | None:
        if self.dir is None or not who:
            return None
        return self.dir / f"{hashlib.sha256(who.encode('utf-8')).hexdigest()[:32]}.json"

    def save(self, who: str, frame: dict) -> bool:
        path = self._path(who)
        if path is None:
            return False
        data = json.dumps({**frame, "who": who, "savedAt": self.clock()}, ensure_ascii=False)
        if len(data) > MAX_FRAME_CHARS:
            return False
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data, "utf-8")
        return True

    def take(self, who: str) -> dict | None:
        """The person's open frame, removed from the store. None when absent, unreadable, someone else's or expired."""
        path = self._path(who)
        if path is None or not path.exists():
            return None
        try:
            frame = json.loads(path.read_text("utf-8"))
        except (OSError, ValueError):
            frame = None
        try:
            path.unlink()
        except OSError:
            pass
        if not isinstance(frame, dict) or frame.get("who") != who:
            return None
        if self.clock() - float(frame.get("savedAt") or 0) > FRAME_TTL_SECONDS:
            return None
        return frame

    def drop(self, who: str) -> None:
        self.take(who)


def resume(frame: dict, results: list[dict]) -> list[dict]:
    """The frame's messages with every open call answered: by the head's result, or `no result` when it sent none."""
    messages = list(frame.get("messages") or [])
    by_id = {str(r.get("id")): r for r in results}
    for call_id in frame.get("pending") or []:
        messages.append(result_message(call_id, by_id.get(call_id)))
    return messages
