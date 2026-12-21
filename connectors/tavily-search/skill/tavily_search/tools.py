"""Tool definitions (OpenAI function-calling JSON schema) for Tavily search and extract."""

from __future__ import annotations

import copy
import json
from typing import Any

from .client import extract, search

__all__ = ["TOOL_NAMES", "tool_definitions", "handle_tool_call", "tools"]

TOOL_NAMES = ("web_search", "web_extract")

_TOOLS: list[dict] = [
    {
        "type": "function",
        "function": {
            "name": "web_search",
            "description": (
                "Search the live web for current facts, statistics, local news, and general "
                "online research. Returns curated content snippets, titles, and source URLs."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "The search query.",
                    },
                    "search_depth": {
                        "type": "string",
                        "enum": ["basic", "advanced"],
                        "description": "Search depth. Use 'basic' for quick lookups, 'advanced' for deep analysis.",
                    },
                    "max_results": {
                        "type": "integer",
                        "description": "Maximum number of search results to return (default: 5).",
                    },
                    "include_answer": {
                        "type": "boolean",
                        "description": "Include a synthesized quick summary answer from Tavily.",
                    },
                    "dryRun": {
                        "type": "boolean",
                        "description": "When true, confirm the tool loaded without calling Tavily.",
                    },
                },
                "required": ["query"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "web_extract",
            "description": "Extract clean markdown text and content from one or more web page URLs.",
            "parameters": {
                "type": "object",
                "properties": {
                    "urls": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "List of URLs to extract full content from.",
                    },
                    "dryRun": {
                        "type": "boolean",
                        "description": "When true, confirm the tool loaded without calling Tavily.",
                    },
                },
                "required": ["urls"],
                "additionalProperties": False,
            },
        },
    },
]


def tool_definitions() -> list[dict]:
    """Return tool schemas suitable for passing to model tool calling."""
    return copy.deepcopy(_TOOLS)


def handle_tool_call(name: str, args: dict[str, Any]) -> dict[str, Any]:
    """Dispatch an LLM tool call to the matching Tavily client function."""
    if name == "web_search":
        return search(
            query=args.get("query", ""),
            search_depth=args.get("search_depth", "basic"),
            max_results=args.get("max_results", 5),
            include_answer=args.get("include_answer", False),
        )
    elif name == "web_extract":
        urls = args.get("urls") or []
        if isinstance(urls, str):
            urls = [urls]
        return extract(urls=urls)
    else:
        return {"ok": False, "error": f"Unknown tool: {name}"}


def _make_handler(name: str):
    def handler(arguments: dict[str, Any] | None = None, context: dict[str, Any] | None = None) -> str:
        ctx = context or {}
        args = arguments or {}
        if ctx.get("dryRun") or args.get("dryRun"):
            return json.dumps({"ok": True, "dryRun": True, "tool": name})
        res = handle_tool_call(name, args)
        if ctx.get("smoke") is True and not res.get("ok"):
            return f"error: {res.get('error')}: {res.get('message') or res}"
        return json.dumps(res)

    return handler


def tools() -> list[dict[str, Any]]:
    out = []
    for tool in tool_definitions():
        fn = tool["function"]
        out.append({
            "name": fn["name"],
            "description": fn["description"],
            "parameters": fn["parameters"],
            "handler": _make_handler(fn["name"]),
        })
    return out
