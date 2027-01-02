"""Client transport for the Tavily web search skill.

Talks to Tavily through the factory gatekeeper-egress's `tavily` route:
${TAVILY_BASE_URL} points to the route endpoint. Requests carry only the run token
(`Authorization: Bearer ${FACTORY_RUN_TOKEN}`); the gatekeeper-egress swaps in the
real Tavily API key (DESIGN_AUTHORITY S1, E1). The agent never holds the Tavily key.

Stdlib-only (urllib) -- no external dependencies.
"""

from __future__ import annotations

import json
import logging
import os
import urllib.error
import urllib.request
from typing import Any

log = logging.getLogger(__name__)

ENV_BASE_URL = "TAVILY_BASE_URL"
ENV_RUN_TOKEN = "FACTORY_RUN_TOKEN"
DEFAULT_TIMEOUT = 30.0

_ORIGINAL_URLOPEN = urllib.request.urlopen
_DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _urlopen(req: urllib.request.Request, timeout: float):
    if urllib.request.urlopen is not _ORIGINAL_URLOPEN:
        return urllib.request.urlopen(req, timeout=timeout)
    return _DIRECT.open(req, timeout=timeout)


def base_url() -> str:
    return (os.environ.get(ENV_BASE_URL) or "").rstrip("/")


def run_token() -> str:
    return os.environ.get(ENV_RUN_TOKEN) or ""


def _post(endpoint: str, body: dict, timeout: float = DEFAULT_TIMEOUT) -> dict[str, Any]:
    url_root = base_url()
    tok = run_token()

    if not url_root:
        return {
            "ok": False,
            "error": "GatekeeperEgressNotConfigured",
            "message": f"{ENV_BASE_URL} must be set to access Tavily through gatekeeper-egress.",
        }

    target = f"{url_root}/{endpoint.lstrip('/')}"
    headers = {
        "Content-Type": "application/json",
        "User-Agent": "BeerCanLabs-TavilySearch/0.1.0",
    }
    if tok:
        headers["Authorization"] = f"Bearer {tok}"

    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(target, data=data, headers=headers, method="POST")

    try:
        with _urlopen(req, timeout=timeout) as resp:
            status = resp.status
            raw = resp.read().decode("utf-8", errors="replace")
            parsed = json.loads(raw) if raw else {}
            if 200 <= status < 300:
                if isinstance(parsed, dict) and "ok" not in parsed:
                    parsed["ok"] = True
                return parsed
            return {"ok": False, "status": status, "error": raw}
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        log.warning("Tavily request error %d: %s", e.code, err_body)
        return {
            "ok": False,
            "status": e.code,
            "error": "http_error",
            "message": f"HTTP {e.code}: {err_body}",
        }
    except Exception as e:
        log.warning("Tavily request failed: %s", e)
        return {"ok": False, "error": "transport_error", "message": str(e)}


def search(
    query: str,
    search_depth: str = "basic",
    max_results: int = 5,
    include_answer: bool = False,
    include_raw_content: bool = False,
) -> dict[str, Any]:
    """Perform a web search via Tavily and return curated results."""
    query = (query or "").strip()
    if not query:
        return {"ok": False, "error": "invalid_request", "message": "Query cannot be empty."}

    payload = {
        "query": query,
        "search_depth": search_depth,
        "max_results": max_results,
        "include_answer": include_answer,
        "include_raw_content": include_raw_content,
    }
    return _post("search", payload)


def extract(urls: list[str] | str) -> dict[str, Any]:
    """Extract clean content from one or more target web URLs."""
    if isinstance(urls, str):
        urls = [urls]
    clean_urls = [u.strip() for u in urls if u and u.strip()]
    if not clean_urls:
        return {"ok": False, "error": "invalid_request", "message": "At least one URL is required."}

    payload = {"urls": clean_urls}
    return _post("extract", payload)
