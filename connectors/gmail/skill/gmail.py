"""Gmail skill entry: search and draft through the factory gatekeeper-egress."""

from __future__ import annotations

import json

import gmail_api


def _search(arguments: dict, context: dict) -> str:
    if context.get("dryRun") or arguments.get("dryRun"):
        return json.dumps({"ok": True, "dryRun": True, "threads": []})
    query = str(arguments.get("query") or "is:unread")
    max_results = int(arguments.get("maxResults") or 5)
    return json.dumps({"ok": True, "threads": gmail_api.search_threads(query=query, max_results=max_results)})


def _draft(arguments: dict, context: dict) -> str:
    if context.get("dryRun") or arguments.get("dryRun"):
        return json.dumps({"ok": True, "dryRun": True, "status": "draft_created"})
    return json.dumps(
        gmail_api.create_draft(
            str(arguments.get("to") or ""),
            str(arguments.get("subject") or ""),
            str(arguments.get("body") or ""),
            arguments.get("threadId"),
        )
    )


def tools() -> list[dict]:
    return [
        {
            "name": "search_mail",
            "description": "Search Gmail threads through the factory. Does not send mail.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string"},
                    "maxResults": {"type": "integer"},
                    "dryRun": {"type": "boolean"},
                },
            },
            "handler": _search,
        },
        {
            "name": "create_draft",
            "description": "Create a Gmail draft for a person to review. Direct sending stays gated.",
            "parameters": {
                "type": "object",
                "properties": {
                    "to": {"type": "string"},
                    "subject": {"type": "string"},
                    "body": {"type": "string"},
                    "threadId": {"type": "string"},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["to", "subject", "body"],
            },
            "handler": _draft,
        },
    ]
