"""Runtime built-in tool `list_privacy_settings` (#784 AC8).

Reads the agent's privacy-settings record (`GET /api/v1/runs/<run>/privacy-settings`) and pending approval
requests from the factory and renders them in plain words. Only available when the verified caller is an owner.
"""
from __future__ import annotations

from typing import Any

from runtime.factory import Factory, FactoryError
from runtime.skills import Tool

LIST_PRIVACY_TOOL_NAME = "list_privacy_settings"
PRIVACY_TOOL_NAMES = frozenset({LIST_PRIVACY_TOOL_NAME})


def is_owner_caller(context: object) -> bool:
    caller = context.get("caller") if isinstance(context, dict) else None
    if not isinstance(caller, dict):
        return False
    if caller.get("isOwner") is True:
        return True
    roles = caller.get("agentRoles")
    return isinstance(roles, list) and any(isinstance(r, str) and r.strip().lower() == "owner" for r in roles)


def format_privacy_settings_plain_words(data: object) -> str:
    """Render applied privacy settings and pending requests in plain words."""
    if not isinstance(data, dict):
        return "Privacy settings could not be read."
    unprotected = [str(s) for s in (data.get("unprotectedSources") or []) if isinstance(s, str) and s.strip()]
    sharing_raw = data.get("privilegedSharing") or []
    sharing_lines: list[str] = []
    for entry in sharing_raw:
        if not isinstance(entry, dict):
            continue
        role = entry.get("role")
        cats = [str(c) for c in (entry.get("categories") or []) if isinstance(c, str) and c.strip()]
        if isinstance(role, str) and role.strip() and cats:
            sharing_lines.append(f"{role.strip()}: {', '.join(cats)}")

    pending_lines: list[str] = []
    for item in data.get("pending") or []:
        if not isinstance(item, dict):
            continue
        chg = item.get("change")
        if not isinstance(chg, dict):
            continue
        ctype = chg.get("type")
        exp = item.get("expiresAt")
        exp_note = f" (expires {exp})" if isinstance(exp, str) and exp else ""
        if ctype == "privacy-unprotect" and isinstance(chg.get("source"), str):
            pending_lines.append(f"unprotect source {chg['source']}{exp_note}")
        elif ctype == "privacy-share" and isinstance(chg.get("role"), str):
            cats = [str(c) for c in (chg.get("categories") or []) if isinstance(c, str)]
            pending_lines.append(f"share {', '.join(cats)} with {chg['role']}{exp_note}")

    lines = [
        f"Unprotected sources (allowed in groups without redaction): {', '.join(unprotected) if unprotected else 'none (default: protected sources stay private in groups)'}.",
        f"Privileged role sharing in complete verified rooms: {'; '.join(sharing_lines) if sharing_lines else 'none'}.",
    ]
    if pending_lines:
        lines.append(f"Pending changes waiting for approval in Approvals: {'; '.join(pending_lines)}.")
    else:
        lines.append("Pending privacy change requests: none.")
    return "\n".join(lines)


def privacy_tools(factory: Factory) -> list[Tool]:
    params = {"type": "object", "properties": {}, "required": []}

    def list_handler(args: dict, context: dict) -> str:
        if not is_owner_caller(context):
            return "error: requester_not_owner (only the agent owner may read privacy settings)"
        try:
            data = factory.privacy_settings()
        except FactoryError as err:
            body = err.body if isinstance(err.body, dict) else {}
            code = str(body.get("error") or f"http_{err.status}")
            msg = str(body.get("message") or code)
            return f"error: {code} ({msg})"
        return format_privacy_settings_plain_words(data)

    return [
        Tool(
            "runtime",
            LIST_PRIVACY_TOOL_NAME,
            (
                "Show your owner the current applied privacy settings (unprotected sources and role-based sharing grants) "
                "plus any pending privacy change requests waiting in Approvals, rendered in plain words."
            ),
            params,
            list_handler,
            data_class="protected",
        )
    ]
