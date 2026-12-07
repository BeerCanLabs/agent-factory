"""Preferred DM channel tools for all personal-assistant archetype agents (#778, AM2, S1)."""
from __future__ import annotations

import json
from typing import Any

from memory import ARCHETYPE_PERSONAL_ASSISTANT, canonical_archetype
from runtime.factory import Factory, FactoryError
from runtime.skills import Tool

GET_PREFERRED_DM_TOOL_NAME = "get_preferred_dm"
SET_PREFERRED_DM_TOOL_NAME = "set_preferred_dm"

_SURFACE_LABELS = {"discord": "Discord", "buzz": "Buzz", "console": "the console"}


def _surface_label(surface: str) -> str:
    clean = surface.strip()
    if not clean:
        return "none"
    return _SURFACE_LABELS.get(clean.lower(), clean)


def _available_list(factory: Factory, err_body: dict[str, Any]) -> list[str]:
    raw = err_body.get("available")
    if isinstance(raw, list):
        return [str(s) for s in raw if isinstance(s, str) and s.strip()]
    try:
        return factory.dm_surfaces()
    except Exception:
        return []


def preferred_dm_tools(factory: Factory, archetype: str) -> list[Tool]:
    """Build get_preferred_dm / set_preferred_dm tools for personal-assistant runs only (#778)."""
    try:
        is_pa = canonical_archetype(archetype or "") == ARCHETYPE_PERSONAL_ASSISTANT
    except Exception:
        is_pa = False
    if not is_pa:
        return []

    def get_handler(_args: dict, _context: dict) -> str:
        try:
            res = factory.get_preferred_dm()
        except FactoryError as err:
            body = err.body if isinstance(err.body, dict) else {}
            code = str(body.get("error") or f"http_{err.status}")[:80]
            return json.dumps({"ok": False, "error": code})
        stored = res.get("stored") if isinstance(res.get("stored"), dict) else None
        stored_surface = str(stored.get("surface") or "").strip() if stored else ""
        default = str(res.get("default") or "none").strip() or "none"
        effective = str(res.get("effective") or default).strip() or default
        available = [str(s) for s in (res.get("available") or []) if isinstance(s, str) and s.strip()]
        if stored_surface:
            summary = f"Your preferred DM channel is set to {_surface_label(stored_surface)} ({stored_surface})."
            if res.get("storedReachable") is False:
                avail_text = ", ".join(_surface_label(s) for s in available) if available else "none"
                summary += f" It is not currently reachable; available options right now: {avail_text}."
        else:
            avail_text = ", ".join(_surface_label(s) for s in available) if available else "none"
            summary = (
                f"Default is {_surface_label(default)} ({default}); you haven't picked one yet. "
                f"Available DM channels: {avail_text}."
            )
        return json.dumps(
            {
                "ok": True,
                "stored": stored,
                "effective": effective,
                "default": default,
                "available": available,
                "summary": summary,
            }
        )

    def set_handler(args: dict, context: dict) -> str:
        if any(k in args for k in ("person", "to", "actor", "principalId", "user")):
            return json.dumps(
                {
                    "ok": False,
                    "error": "person_parameter_forbidden",
                    "message": "Preferred DM can only be saved for the verified caller; do not specify a person.",
                }
            )
        if context.get("scheduled"):
            return json.dumps({"ok": False, "error": "scheduled_run_forbidden", "message": "Cannot change preferred DM from a scheduled run."})
        if context.get("helper") or context.get("smoke"):
            return json.dumps({"ok": False, "error": "recipient_not_allowed", "message": "Helper and smoke runs cannot change preferred DM."})
        caller = context.get("caller") if isinstance(context.get("caller"), dict) else {}
        actor = str(caller.get("actor") or "").strip().lower()
        if not context.get("isPrimaryCaller") or not actor or actor in ("system", "unlinked"):
            return json.dumps({"ok": False, "error": "owner_required", "message": "Only the verified owner caller can change preferred DM."})

        surface = str(args.get("surface") or "").strip().lower()
        if not surface:
            available = _available_list(factory, {})
            return json.dumps(
                {
                    "ok": False,
                    "error": "surface_not_private",
                    "available": available,
                    "message": f"Surface is missing. Available DM channels right now: {', '.join(available) if available else 'none'}.",
                }
            )
        try:
            res = factory.set_preferred_dm(surface)
        except FactoryError as err:
            body = err.body if isinstance(err.body, dict) else {}
            code = str(body.get("error") or f"http_{err.status}")[:80]
            available = _available_list(factory, body)
            avail_text = ", ".join(available) if available else "none"
            return json.dumps(
                {
                    "ok": False,
                    "error": code,
                    "available": available,
                    "message": f"Cannot save '{surface}' as your DM channel ({code}). Nothing was saved. Available DM channels right now: {avail_text}.",
                }
            )

        stored = res.get("stored") if isinstance(res.get("stored"), dict) else {}
        saved = str(stored.get("surface") or res.get("effective") or "").strip()
        if not saved:
            return json.dumps({"ok": False, "error": "invalid_factory_response", "message": "Factory did not confirm a saved DM surface."})
        available = [str(s) for s in (res.get("available") or []) if isinstance(s, str) and s.strip()]
        return json.dumps(
            {
                "ok": True,
                "surface": saved,
                "stored": stored,
                "effective": str(res.get("effective") or saved),
                "available": available,
                "summary": f"Saved: I'll DM you on {_surface_label(saved)}.",
            }
        )

    get_tool = Tool(
        "runtime",
        GET_PREFERRED_DM_TOOL_NAME,
        (
            "Ask the factory where private DMs go for the verified caller right now: returns their saved preferred DM "
            "surface (or confirms they haven't picked one yet and gives the factory default) plus currently available DM surfaces."
        ),
        {"type": "object", "properties": {}, "additionalProperties": False},
        get_handler,
        data_class="public",
    )
    set_tool = Tool(
        "runtime",
        SET_PREFERRED_DM_TOOL_NAME,
        (
            "Save the verified owner caller's preferred private 1:1 DM surface on their factory profile (takes only `surface`, "
            "no person argument). Read the saved `surface` back from the tool result when confirming to the user; on failure "
            "(such as surface_not_private or surface_not_linked), tell the user nothing was saved and list the `available` options."
        ),
        {
            "type": "object",
            "properties": {
                "surface": {
                    "type": "string",
                    "description": "The private_dm surface id to save (for example discord, buzz, console, or any factory-offered DM surface).",
                },
            },
            "required": ["surface"],
            "additionalProperties": False,
        },
        set_handler,
        data_class="public",
    )
    return [get_tool, set_tool]
