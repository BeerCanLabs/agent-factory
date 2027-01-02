"""Google through the factory gatekeeper-egress (DESIGN_AUTHORITY §6.11 K1-K4, §6.3.2 S1).

Reused from BeerCanLabs/SM-donna skills/google_gatekeeper_egress.py.
Donna never holds a Google credential. The factory injects one base URL per Google API
(GOOGLE_CALENDAR_BASE_URL, GMAIL_BASE_URL, GOOGLE_DRIVE_BASE_URL, GOOGLE_HEALTH_BASE_URL,
GOOGLE_STORAGE_BASE_URL); paths after the base are the provider's own REST paths. Every request
carries only the run token (`Authorization: Bearer ${FACTORY_RUN_TOKEN}`); the gatekeeper-egress swaps in
the real Google token, which the Keymaster owns and refreshes.

HTTP 428 {"error": "needs_reconsent", "connectUrl": ...} means a person has to reconnect Google in
the factory. Donna reports that plainly with the link (K4) and never works around it.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

CALENDAR = "GOOGLE_CALENDAR_BASE_URL"
GMAIL = "GMAIL_BASE_URL"
DRIVE = "GOOGLE_DRIVE_BASE_URL"
HEALTH = "GOOGLE_HEALTH_BASE_URL"
STORAGE = "GOOGLE_STORAGE_BASE_URL"

USER_AGENT = "BeerCanLabs-Donna/2.0"


class GatekeeperEgressNotConfigured(RuntimeError):
    """The factory did not inject the base URL or run token for this API."""


class ReconsentRequired(RuntimeError):
    """The factory's Google connection needs a person to reconnect it (HTTP 428)."""

    def __init__(self, provider: str | None, connect_url: str | None):
        self.provider = provider or "google"
        self.connect_url = connect_url or ""
        super().__init__(reconsent_message(self.connect_url))

    def as_result(self) -> dict:
        return {
            "ok": False,
            "error": "needs_reconsent",
            "provider": self.provider,
            "connectUrl": self.connect_url,
            "message": reconsent_message(self.connect_url),
        }


class GoogleAPIError(RuntimeError):
    def __init__(self, status: int, body: Any):
        self.status = status
        self.body = body
        super().__init__(f"Google API error (HTTP {status}): {_error_text(body)}")


def reconsent_message(connect_url: str | None) -> str:
    """What Donna tells the person when Google needs reconnecting (K4): the link, nothing else to do."""
    if connect_url:
        return (
            "Google access needs to be reconnected before I can do that. "
            f"Please reconnect Google here: {connect_url}"
        )
    return (
        "Google access needs to be reconnected before I can do that. "
        "Please reconnect Google from the factory's connections page."
    )


def _error_text(body: Any) -> str:
    if isinstance(body, dict):
        err = body.get("error")
        if isinstance(err, dict):
            return str(err.get("message") or err.get("status") or err)
        return str(body.get("message") or err or body)[:500]
    if isinstance(body, bytes):
        return body[:500].decode("utf-8", "replace")
    return str(body)[:500]


def base_url(env_name: str) -> str:
    base = (os.environ.get(env_name) or "").strip().rstrip("/")
    if not base:
        raise GatekeeperEgressNotConfigured(
            f"{env_name} is not set: Google access through the factory gatekeeper-egress is not configured for this run."
        )
    return base


def run_token() -> str:
    token = (os.environ.get("FACTORY_RUN_TOKEN") or "").strip()
    if not token:
        raise GatekeeperEgressNotConfigured("FACTORY_RUN_TOKEN is not set: this run has no gatekeeper-egress identity.")
    return token


def build_url(env_name: str, path: str, params: dict | None = None) -> str:
    url = base_url(env_name) + (path if path.startswith("/") else "/" + path)
    if params:
        query = urllib.parse.urlencode(
            [(k, v) for k, v in params.items() if v is not None], doseq=True, quote_via=urllib.parse.quote
        )
        if query:
            url += ("&" if "?" in url else "?") + query
    return url


def _parse(raw: bytes, content_type: str) -> Any:
    if "json" in (content_type or "") or raw[:1] in (b"{", b"["):
        try:
            return json.loads(raw.decode("utf-8") or "{}")
        except ValueError:
            pass
    return raw


def request(
    env_name: str,
    method: str,
    path: str,
    *,
    params: dict | None = None,
    json_body: Any = None,
    data: bytes | None = None,
    content_type: str | None = None,
    raw: bool = False,
    timeout: float = 20.0,
) -> tuple[int, Any]:
    """Call a Google REST path through the gatekeeper-egress. Returns (status, body).

    `body` is parsed JSON (or {} when empty), or bytes when `raw` is set. Raises ReconsentRequired on
    HTTP 428; any other HTTP error is returned as (status, parsed body) for the caller to handle.
    """
    url = build_url(env_name, path, params)
    headers = {"Authorization": f"Bearer {run_token()}", "User-Agent": USER_AGENT}
    if json_body is not None:
        data = json.dumps(json_body).encode("utf-8")
        content_type = "application/json"
    if data is not None:
        headers["Content-Type"] = content_type or "application/octet-stream"
    if not raw:
        headers["Accept"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = resp.read()
            status = getattr(resp, "status", 200)
            if raw:
                return status, payload
            if not payload.strip():
                return status, {}
            return status, _parse(payload, resp.headers.get("Content-Type", "") if resp.headers else "")
    except urllib.error.HTTPError as e:
        try:
            payload = e.read() or b""
        except Exception:
            payload = b""
        body = _parse(payload, e.headers.get("Content-Type", "") if e.headers else "")
        if e.code == 428:
            info = body if isinstance(body, dict) else {}
            raise ReconsentRequired(info.get("provider"), info.get("connectUrl")) from None
        if not isinstance(body, dict):
            body = {"message": payload.decode("utf-8", "replace")[:500] or str(e)}
        return e.code, body


def request_ok(env_name: str, method: str, path: str, **kwargs) -> Any:
    """Like request(), but raises GoogleAPIError on any non-2xx status."""
    status, body = request(env_name, method, path, **kwargs)
    if not 200 <= status < 300:
        raise GoogleAPIError(status, body)
    return body
