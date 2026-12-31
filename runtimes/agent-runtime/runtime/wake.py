"""wake_agent: a built-in runtime tool that hands work to another factory agent on the run-token wake route.

An agent whose admin-set policy names `wakeAgents` (for example the SDLC conductor handing a review to the reviewer) can
start one of those agents from any turn, not only from an event handler inside a skill. The factory still decides: it
refuses a target that is not on the caller's own `wakeAgents` list (403 wake_not_allowed) and meters the woken run.
The tool exists only when the configuration lists at least one agent to wake, and it names that list, so a turn that
cannot wake anyone is never offered a tool that can only fail. Every attempt is kept on the factory object so the run's
result reports it: a hand-off that failed is never silent.
"""
from __future__ import annotations

import json
import re
from typing import Any

from runtime.factory import Factory, FactoryError
from runtime.skills import Tool

WAKE_TOOL_NAME = "wake_agent"
AGENT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
MAX_MESSAGE = 200000  # the factory's limit on any turn; a longer message is refused, never cut


def wake_agents_of(config: dict) -> list[str]:
    raw = config.get("wakeAgents") if isinstance(config, dict) else None
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for item in raw:
        if isinstance(item, str) and AGENT_ID.match(item) and item not in out:
            out.append(item)
    return out


def wake_spec(allowed: list[str]) -> dict:
    return {
        "name": WAKE_TOOL_NAME,
        "description": (
            "Hand work to another factory agent: start a run of that agent with a message that tells it exactly what to do, "
            "including the tool to call and its arguments (for example 'Call sdlc-review-pr with exactly these arguments: "
            "{...}'). Use this when a person asks you to wake, dispatch to or hand work to one of these agents. "
            "It returns the started run's id, or an error such as wake_not_allowed. Never claim a hand-off happened "
            "unless this returned ok with a runId."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "agent": {"type": "string", "enum": allowed, "description": "The agent to wake."},
                "message": {"type": "string", "description": "What the woken agent must do, in full."},
            },
            "required": ["agent", "message"],
        },
    }


def wake_tools(factory: Factory, allowed: list[str]) -> list[Tool]:
    if not allowed:
        return []
    log: list[dict[str, Any]] = []
    factory.wakes = log

    def handler(args: dict, context: dict) -> str:
        agent = str(args.get("agent") or "").strip()
        message = str(args.get("message") or "").strip()
        if agent not in allowed:
            log.append({"agent": agent[:128], "ok": False, "error": "wake_not_allowed"})
            return json.dumps({"ok": False, "error": "wake_not_allowed", "message": f"you may wake only: {', '.join(allowed)}"})
        if not message:
            log.append({"agent": agent, "ok": False, "error": "empty"})
            return json.dumps({"ok": False, "error": "empty", "message": "the message is empty"})
        if len(message) > MAX_MESSAGE:
            log.append({"agent": agent, "ok": False, "error": "message_too_long"})
            return json.dumps({"ok": False, "error": "message_too_long", "max": MAX_MESSAGE, "message": f"the message is {len(message)} characters; the limit is {MAX_MESSAGE}. Nothing was sent."})
        try:
            # The project this turn is in. The factory hands it on when the job is for a team, so the woken agent opens the
            # same notebook, and does nothing with it otherwise.
            project = context.get("project")
            run = factory.wake(agent, message, *([project] if isinstance(project, str) and project.strip() else []))
        except FactoryError as err:
            body = err.body if isinstance(err.body, dict) else {}
            code = str(body.get("error") or f"wake_failed:{err.status}")[:80]
            log.append({"agent": agent, "ok": False, "error": code, "status": err.status})
            return json.dumps({"ok": False, "error": code, "status": err.status, "message": str(body.get("message") or "the factory refused the wake")[:300]})
        run_id = (run or {}).get("runId") if isinstance(run, dict) else None
        log.append({"agent": agent, "ok": bool(run_id), "runId": run_id})
        return json.dumps({"ok": bool(run_id), "agent": agent, "runId": run_id, "state": (run or {}).get("state") if isinstance(run, dict) else None})

    return [Tool("runtime", WAKE_TOOL_NAME, wake_spec(allowed)["description"], wake_spec(allowed)["parameters"], handler, data_class="public")]
