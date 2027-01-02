"""Hotmail skill entry: search, draft and send through Microsoft Graph and the factory gatekeeper-egress."""

from __future__ import annotations

import json

import email_api


def _search(arguments: dict, context: dict) -> str:
    if context.get("dryRun") or arguments.get("dryRun"):
        return json.dumps({"ok": True, "dryRun": True, "messages": []})
    return json.dumps({
        "ok": True,
        "messages": email_api.search_messages(
            query=str(arguments.get("query") or ""),
            max_results=int(arguments.get("maxResults") or 5),
            unread_only=bool(arguments.get("unreadOnly")),
        ),
    })


def _draft(arguments: dict, context: dict) -> str:
    if context.get("dryRun") or arguments.get("dryRun"):
        return json.dumps({"ok": True, "dryRun": True, "status": "draft_created"})
    return json.dumps(email_api.create_draft(str(arguments.get("to") or ""), str(arguments.get("subject") or ""), str(arguments.get("body") or "")))


def _send(arguments: dict, context: dict) -> str:
    if context.get("dryRun") or arguments.get("dryRun"):
        return json.dumps({"ok": True, "dryRun": True, "status": "held"})
    return json.dumps(email_api.send_message(str(arguments.get("to") or ""), str(arguments.get("subject") or ""), str(arguments.get("body") or "")))


def tools() -> list[dict]:
    return [
        {
            "name": "search_mail",
            "description": "Search Hotmail or Outlook messages through the factory.",
            "parameters": {"type": "object", "properties": {"query": {"type": "string"}, "maxResults": {"type": "integer"}, "unreadOnly": {"type": "boolean"}, "dryRun": {"type": "boolean"}}},
            "handler": _search,
        },
        {
            "name": "create_draft",
            "description": "Create a Hotmail draft.",
            "parameters": {"type": "object", "properties": {"to": {"type": "string"}, "subject": {"type": "string"}, "body": {"type": "string"}, "dryRun": {"type": "boolean"}}, "required": ["to", "subject", "body"]},
            "handler": _draft,
        },
        {
            "name": "send_email",
            "description": "Send a Hotmail message. The factory holds the send for a person to approve.",
            "parameters": {"type": "object", "properties": {"to": {"type": "string"}, "subject": {"type": "string"}, "body": {"type": "string"}, "dryRun": {"type": "boolean"}}, "required": ["to", "subject", "body"]},
            "handler": _send,
        },
    ]
