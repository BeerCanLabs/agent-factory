#!/usr/bin/env python3
"""Skill Builder house staff. One wake is one turn. The notebook is $MEMORY_DIR."""
from __future__ import annotations

import json
import os
from pathlib import Path

from client import ModelClient, SkillBuilderClient
from session import load_state, save_state, state_path, turn


def read_input() -> dict:
    raw = os.environ.get("FACTORY_INPUT")
    if not raw:
        path = Path(os.environ.get("FACTORY_INPUT_FILE", "/tmp/factory-input.json"))
        if path.exists():
            raw = path.read_text(encoding="utf-8")
    if not raw:
        return {}
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        return {"message": raw}
    return value if isinstance(value, dict) else {"message": str(value)}


def actor_of(payload: dict) -> str:
    caller = payload.get("caller")
    if isinstance(caller, dict) and isinstance(caller.get("actor"), str) and caller["actor"].strip():
        return caller["actor"].strip()
    return "anonymous"


def write_result(reply: str) -> None:
    body = {
        "status": "succeeded",
        "message": reply,
        "reply": reply,
        "output": {"reply": reply, "message": reply},
    }
    out = Path(os.environ.get("FACTORY_RESULT_FILE", "/tmp/factory-result.json"))
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(body, indent=2), encoding="utf-8")
    print(reply)


def handle(payload: dict, memory: Path, client: SkillBuilderClient | None = None, model: ModelClient | None = None) -> str:
    if payload.get("factoryKind") == "smoke":
        return "skill-builder ready"
    path = state_path(memory, actor_of(payload))
    state = load_state(path)
    reply = turn(state, payload, client or SkillBuilderClient(), model or ModelClient(), memory)
    save_state(path, state)
    return reply


def main() -> int:
    memory = Path(os.environ.get("MEMORY_DIR", "/tmp/skill-builder-mind"))
    write_result(handle(read_input(), memory))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
