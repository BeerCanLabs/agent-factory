"""Discord skill: post a channel message through the factory gatekeeper-egress."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request


def _post(arguments: dict, context: dict) -> str:
    if context.get("dryRun") or arguments.get("dryRun"):
        return json.dumps({"ok": True, "dryRun": True})
    base = (os.environ.get("DISCORD_BASE_URL") or "").rstrip("/")
    token = (os.environ.get("FACTORY_RUN_TOKEN") or "").strip()
    channel = str(arguments.get("channelId") or "")
    content = str(arguments.get("content") or "")
    if not base or not token or not channel:
        return json.dumps({"ok": False, "error": "discord_not_configured"})
    req = urllib.request.Request(
        f"{base}/channels/{channel}/messages",
        data=json.dumps({"content": content}).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.dumps({"ok": True, "status": getattr(resp, "status", 200)})
    except urllib.error.HTTPError as err:
        return json.dumps({"ok": False, "status": err.code})


def tools() -> list[dict]:
    return [
        {
            "name": "post_message",
            "description": "Post a message to a Discord channel. A person approves the exact request first.",
            "parameters": {
                "type": "object",
                "properties": {
                    "channelId": {"type": "string"},
                    "content": {"type": "string"},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["channelId", "content"],
            },
            "handler": _post,
        }
    ]
