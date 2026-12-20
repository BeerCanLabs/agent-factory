#!/usr/bin/env python3
"""Hotmail / Outlook email operations via Microsoft Graph through the factory gatekeeper-egress.

Reused from BeerCanLabs/SM-higgins skills/email-triage/scripts/email_api.py.
The agent holds no Microsoft credentials (DESIGN_AUTHORITY §6.11 K1-K4, S1).
Requests go to ${MICROSOFT_GRAPH_BASE_URL}/v1.0/me/... with `Authorization: Bearer ${FACTORY_RUN_TOKEN}`;
the gatekeeper-egress injects the real Microsoft OAuth access token held by the Keymaster.
"""

from __future__ import annotations

import html
import json
import re
import urllib.parse
from typing import Any

import microsoft_gatekeeper_egress as gw
from microsoft_gatekeeper_egress import GatekeeperEgressNotConfigured, ReconsentRequired

API_PREFIX = "/v1.0/me"


def _api_request(endpoint: str, data: dict | None = None, method: str = "GET") -> Any:
    path = f"{API_PREFIX}{endpoint}" if not endpoint.startswith("/v1.0") else endpoint
    return gw.request_ok(gw.GRAPH, method, path, json_body=data)


def _strip_html(raw_html: str) -> str:
    if not raw_html:
        return ""
    cleaned = re.sub(r"<(script|style)[^>]*>.*?</\1>", "", raw_html, flags=re.DOTALL | re.IGNORECASE)
    cleaned = re.sub(r"<\s*br\s*/?>", "\n", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"<\s*/p\s*>", "\n\n", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"<[^>]+>", " ", cleaned)
    cleaned = html.unescape(cleaned)
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in cleaned.splitlines()]
    return "\n".join(line for line in lines if line).strip()


def get_email_deeplink(message_id: str | None, web_link: str | None = None) -> str:
    if web_link and isinstance(web_link, str) and web_link.strip():
        return web_link.strip()
    if message_id:
        return f"https://outlook.live.com/mail/0/deeplink/read/{urllib.parse.quote(str(message_id), safe='')}"
    return "https://outlook.live.com/mail/0/inbox"


def search_messages(query: str = "", max_results: int = 5, unread_only: bool = False) -> list[dict]:
    params: dict[str, str] = {
        "$top": str(max_results),
        "$select": "id,subject,from,receivedDateTime,bodyPreview,hasAttachments,isRead,body,webLink",
    }
    lower_q = query.lower().strip()
    is_unread = unread_only or lower_q in ("is:unread", "unread", "isread eq false")
    if is_unread:
        params["$filter"] = "isRead eq false"
        params["$orderby"] = "receivedDateTime desc"
        endpoint = f"/mailFolders/inbox/messages?{urllib.parse.urlencode(params)}"
    elif query:
        params["$search"] = f'"{query.strip(chr(34))}"'
        endpoint = f"/messages?{urllib.parse.urlencode(params)}"
    else:
        params["$orderby"] = "receivedDateTime desc"
        endpoint = f"/mailFolders/inbox/messages?{urllib.parse.urlencode(params)}"

    res = _api_request(endpoint)
    messages = res.get("value", []) if isinstance(res, dict) else []
    summaries = []
    for msg in messages:
        m_id = msg.get("id")
        from_info = msg.get("from", {}).get("emailAddress", {})
        from_str = f"{from_info.get('name', '')} <{from_info.get('address', '')}>".strip()
        body_obj = msg.get("body", {})
        raw_body = body_obj.get("content", "")
        body_type = body_obj.get("contentType", "Text")
        body_text = _strip_html(raw_body) if body_type.lower() == "html" else raw_body.strip()
        if len(body_text) > 1200:
            body_text = body_text[:1200] + " ...[truncated]"
        summaries.append({
            "messageId": m_id,
            "subject": msg.get("subject", "(No Subject)"),
            "from": from_str or from_info.get("address", "Unknown"),
            "date": msg.get("receivedDateTime", ""),
            "bodyPreview": msg.get("bodyPreview", ""),
            "isRead": msg.get("isRead", True),
            "webLink": get_email_deeplink(m_id, msg.get("webLink")),
            "body": body_text,
        })
    return summaries


def create_draft(to: str | list[str], subject: str, body_text: str, cc: str | list[str] | None = None) -> dict:
    to_addrs = [a.strip() for a in to.split(",") if a.strip()] if isinstance(to, str) else list(to)
    payload: dict[str, Any] = {
        "subject": subject,
        "body": {"contentType": "Text", "content": body_text},
        "toRecipients": [{"emailAddress": {"address": a}} for a in to_addrs],
    }
    if cc:
        cc_addrs = [a.strip() for a in cc.split(",") if a.strip()] if isinstance(cc, str) else list(cc)
        payload["ccRecipients"] = [{"emailAddress": {"address": a}} for a in cc_addrs]
    res = _api_request("/messages", data=payload, method="POST")
    draft_id = res.get("id")
    return {
        "ok": True,
        "draftId": draft_id,
        "to": to_addrs,
        "subject": subject,
        "webLink": get_email_deeplink(draft_id, res.get("webLink")),
        "status": "draft_created",
    }


def send_message(to: str | list[str], subject: str, body_text: str, cc: str | list[str] | None = None) -> dict:
    to_addrs = [a.strip() for a in to.split(",") if a.strip()] if isinstance(to, str) else list(to)
    payload: dict[str, Any] = {
        "message": {
            "subject": subject,
            "body": {"contentType": "Text", "content": body_text},
            "toRecipients": [{"emailAddress": {"address": a}} for a in to_addrs],
        },
        "saveToSentItems": True,
    }
    status, data = gw.request(gw.GRAPH, "POST", f"{API_PREFIX}/sendMail", json_body=payload)
    if status == 202 and isinstance(data, dict) and (data.get("status") == "held" or data.get("approvalId")):
        return {
            "ok": True,
            "status": "held",
            "approvalId": data.get("approvalId") or "pending",
            "to": to_addrs,
            "subject": subject,
        }
    if 200 <= status < 300:
        return {"ok": True, "status": "sent", "to": to_addrs, "subject": subject}
    raise gw.MicrosoftAPIError(status, data)
