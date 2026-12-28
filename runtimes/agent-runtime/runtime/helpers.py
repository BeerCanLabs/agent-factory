"""cancel_helper: a built-in runtime tool that stops a helper run this agent started.

An agent whose admin-set policy allows it helpers starts them from a skill. A helper that is stuck, or whose answer is no
longer needed, keeps spending the agent's budget until it ends, so the agent can stop it. The factory still decides: it
refuses any run that is not this run's own helper (403 not_your_helper_run) and records who stopped it. The tool exists
only when the configuration lists at least one helper.
"""
from __future__ import annotations

import json
import re

from runtime.factory import Factory, FactoryError
from runtime.skills import Tool

CANCEL_HELPER_TOOL_NAME = "cancel_helper"
RUN_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$")


def helpers_of(config: dict) -> list[str]:
    raw = config.get("subagents") if isinstance(config, dict) else None
    return [h for h in raw if isinstance(h, str) and h] if isinstance(raw, list) else []


def helper_tools(factory: Factory, helpers: list[str]) -> list[Tool]:
    if not helpers:
        return []

    def handler(args: dict, context: dict) -> str:
        run_id = str(args.get("helperRunId") or "").strip()
        if not RUN_ID.match(run_id):
            return json.dumps({"ok": False, "error": "invalid_run_id", "message": "helperRunId is the run id returned when the helper was started"})
        try:
            out = factory.cancel_helper(run_id)
        except FactoryError as err:
            body = err.body if isinstance(err.body, dict) else {}
            return json.dumps({"ok": False, "error": str(body.get("error") or f"cancel_failed:{err.status}")[:80], "status": err.status})
        return json.dumps({"ok": True, "helperRunId": run_id, "state": out.get("state")})

    description = (
        "Stop a helper run you started, when it is stuck or its answer is no longer needed, so it stops spending. Give the "
        "run id returned when the helper was started. A helper that already ended is left as it ended: check the returned "
        "state. Never claim a helper was stopped unless this returned ok."
    )
    parameters = {
        "type": "object",
        "properties": {"helperRunId": {"type": "string", "description": "The helper run to stop."}},
        "required": ["helperRunId"],
    }
    return [Tool("runtime", CANCEL_HELPER_TOOL_NAME, description, parameters, handler, data_class="public")]
