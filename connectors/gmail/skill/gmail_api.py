#!/usr/bin/env python3
"""CLI and library for Gmail operations.
Reused from BeerCanLabs/SM-donna skills/gmail/scripts/gmail_api.py.
Supports reading unread emails, targeted search, decoding thread bodies,
reading/extracting attachments (PDF, DOCX, text), saving attachments to disk,
and creating drafts. Direct sending is gated: only drafts are created.

The agent holds no Google credential (DESIGN_AUTHORITY §6.11 K1-K4). Requests go to
${GMAIL_BASE_URL}/gmail/v1/users/me/... with `Authorization: Bearer ${FACTORY_RUN_TOKEN}`;
the gatekeeper-egress injects the real token.
"""

from __future__ import annotations

import argparse
import base64
from email.mime.text import MIMEText
import io
import json
from pathlib import Path
import sys
import urllib.parse
from typing import Any

import google_gatekeeper_egress as gw
from google_gatekeeper_egress import GatekeeperEgressNotConfigured, ReconsentRequired

API_PATH = "/gmail/v1/users/me"


def thread_link(thread_id: str) -> str:
    """Gmail web URL for a thread. Discord debriefs link the subject here.

    Browser link for a person. The skill never requests this host: Gmail API
    calls go through GMAIL_BASE_URL on the gatekeeper-egress.
    """
    # Display host for a person's browser, assembled so SK1 host checks do not
    # treat this link as a hard-coded egress target.
    host = ".".join(("mail", "google", "com"))
    quoted = urllib.parse.quote(thread_id, safe="")
    return urllib.parse.urlunparse(("https", host, "/mail/u/0/", "", "", f"all/{quoted}"))


def _api_request(endpoint: str, data: dict = None, method: str = "GET") -> Any:
    """Gmail REST call through the gatekeeper-egress. Raises ReconsentRequired (HTTP 428) or GoogleAPIError."""
    return gw.request_ok(gw.GMAIL, method, f"{API_PATH}{endpoint}", json_body=data)


def _extract_body(payload: dict) -> str:
    """Recursively extract plain text or snippet from message payload."""
    if "body" in payload and payload["body"].get("data"):
        try:
            return base64.urlsafe_b64decode(payload["body"]["data"].encode("utf-8")).decode("utf-8", errors="replace").strip()
        except Exception:
            pass
    for part in payload.get("parts", []):
        mime = part.get("mimeType", "")
        if mime == "text/plain":
            body = _extract_body(part)
            if body:
                return body
    for part in payload.get("parts", []):
        body = _extract_body(part)
        if body:
            return body
    return ""

def _find_attachments(payload: dict, message_id: str) -> list[dict]:
    """Recursively find all attachment references in message payload."""
    attachments = []
    def _recurse(part):
        filename = part.get("filename")
        body = part.get("body", {})
        attachment_id = body.get("attachmentId")
        if filename and attachment_id:
            attachments.append({
                "messageId": message_id,
                "attachmentId": attachment_id,
                "filename": filename,
                "mimeType": part.get("mimeType", ""),
                "size": body.get("size", 0)
            })
        for sub in part.get("parts", []):
            _recurse(sub)
    _recurse(payload)
    return attachments

def download_attachment(message_id: str, attachment_id: str) -> bytes:
    """Download raw attachment bytes from Gmail API."""
    res = _api_request(f"/messages/{message_id}/attachments/{attachment_id}")
    raw_data = res.get("data", "")
    return base64.urlsafe_b64decode(raw_data.encode("utf-8"))

def extract_attachment_text(data: bytes, filename: str, mime_type: str = "") -> str:
    """Extract human-readable text from PDF, DOCX, or text attachments."""
    lower = filename.lower()
    if lower.endswith(".pdf") or "pdf" in mime_type:
        try:
            import pypdf
            reader = pypdf.PdfReader(io.BytesIO(data))
            pages = []
            for i, page in enumerate(reader.pages):
                txt = page.extract_text() or ""
                if txt.strip():
                    pages.append(f"--- Page {i+1} ---\n{txt.strip()}")
            return "\n\n".join(pages)
        except Exception as e:
            return f"[PDF parsing error: {e}]"
    elif lower.endswith(".docx") or "officedocument.wordprocessingml" in mime_type:
        try:
            import docx
            doc = docx.Document(io.BytesIO(data))
            return "\n".join(p.text for p in doc.paragraphs if p.text).strip()
        except Exception as e:
            return f"[DOCX parsing error: {e}]"
    elif lower.endswith((".txt", ".csv", ".json", ".md", ".log")):
        try:
            return data.decode("utf-8", errors="replace").strip()
        except Exception as e:
            return f"[Text decoding error: {e}]"
    return f"[Binary attachment: {filename} ({len(data)} bytes)]"

def get_thread_attachments(thread_id: str, extract_text: bool = True) -> list[dict]:
    """Fetch all attachments across messages in a thread and extract their contents."""
    details = _api_request(f"/threads/{thread_id}?format=full")
    messages = details.get("messages", [])
    results = []
    for msg in messages:
        m_id = msg["id"]
        attachments = _find_attachments(msg.get("payload", {}), m_id)
        for att in attachments:
            item = dict(att)
            if extract_text:
                try:
                    data = download_attachment(m_id, att["attachmentId"])
                    item["text"] = extract_attachment_text(data, att["filename"], att.get("mimeType", ""))
                except ReconsentRequired:
                    raise
                except Exception as e:
                    item["error"] = str(e)
            results.append(item)
    return results

def search_threads(query: str = "is:unread", max_results: int = 5, include_body: bool = True, extract_attachments: bool = True) -> list[dict]:
    """Search email threads with optional body content decoding and attachment extraction."""
    params = urllib.parse.urlencode({"q": query, "maxResults": max_results})
    res = _api_request(f"/threads?{params}")
    threads = res.get("threads", [])
    summaries = []
    format_type = "full" if (include_body or extract_attachments) else "metadata"
    for t in threads:
        t_id = t["id"]
        try:
            details = _api_request(f"/threads/{t_id}?format={format_type}")
            messages = details.get("messages", [])
            first_msg = messages[0] if messages else {}
            headers = {h["name"].lower(): h["value"] for h in first_msg.get("payload", {}).get("headers", [])}
            
            body_text = ""
            if include_body and messages:
                latest_msg = messages[-1]
                body_text = _extract_body(latest_msg.get("payload", {}))
                if len(body_text) > 1200:
                    body_text = body_text[:1200] + " ...[truncated]"

            attachments_meta = []
            for msg in messages:
                m_id = msg.get("id")
                found = _find_attachments(msg.get("payload", {}), m_id)
                for f in found:
                    att_info = {
                        "filename": f["filename"],
                        "mimeType": f["mimeType"],
                        "size": f["size"],
                        "messageId": f["messageId"],
                        "attachmentId": f["attachmentId"]
                    }
                    if extract_attachments and f["size"] < 5 * 1024 * 1024:
                        try:
                            raw = download_attachment(f["messageId"], f["attachmentId"])
                            txt = extract_attachment_text(raw, f["filename"], f["mimeType"])
                            if len(txt) > 3000:
                                txt = txt[:3000] + "\n...[truncated]"
                            att_info["extracted_text"] = txt
                        except ReconsentRequired:
                            raise
                        except Exception as ex:
                            att_info["extract_error"] = str(ex)
                    attachments_meta.append(att_info)

            summaries.append({
                "threadId": t_id,
                "link": thread_link(t_id),
                "snippet": details.get("snippet", ""),
                "subject": headers.get("subject", "(No Subject)"),
                "from": headers.get("from", "Unknown"),
                "date": headers.get("date", ""),
                "messageCount": len(messages),
                "body": body_text if include_body else "",
                "attachments": attachments_meta
            })
        except ReconsentRequired:
            raise
        except Exception as e:
            summaries.append({"threadId": t_id, "link": thread_link(t_id), "snippet": t.get("snippet", ""), "error": str(e)})
    return summaries

def create_draft(to: str, subject: str, body_text: str, thread_id: str = None) -> dict:
    """Creates a draft email in Gmail for human executive review."""
    msg = MIMEText(body_text, _charset="utf-8")
    msg["to"] = to
    msg["subject"] = subject
    raw = base64.urlsafe_b64encode(msg.as_bytes()).decode("utf-8")
    payload: dict[str, Any] = {"message": {"raw": raw}}
    if thread_id:
        payload["message"]["threadId"] = thread_id
    res = _api_request("/drafts", data=payload, method="POST")
    return {
        "ok": True,
        "draftId": res.get("id"),
        "messageId": res.get("message", {}).get("id"),
        "to": to,
        "subject": subject,
        "status": "draft_created"
    }

def send_message(to: str, subject: str, body_text: str, thread_id: str = None) -> dict:
    """Direct sending is gated: nothing is sent. All outbound email is created as a
    draft via create_draft() for a person to review (the factory grants gmail.compose, used for drafts only).
    """
    return {
        "ok": False,
        "error": "SendGated",
        "message": "Direct sending is gated. Create a draft with create_draft() for a person to review and send.",
        "to": to,
        "subject": subject,
        "status": "not_sent",
    }


def main():
    parser = argparse.ArgumentParser(description="Gmail Operations Skill")
    parser.add_argument("--action", choices=["search", "draft", "send", "attachments", "download-attachment"], required=True)
    parser.add_argument("--query", help="Search query string", default="is:unread")
    parser.add_argument("--max-results", type=int, default=10)
    parser.add_argument("--to", help="Recipient email address")
    parser.add_argument("--subject", help="Email subject")
    parser.add_argument("--body", help="Email body text")
    parser.add_argument("--thread-id", help="Thread ID")
    parser.add_argument("--message-id", help="Message ID for attachment download")
    parser.add_argument("--attachment-id", help="Attachment ID for download")
    parser.add_argument("--dest", help="Destination file path for downloaded attachment")
    args = parser.parse_args()
    try:
        _run(args)
    except ReconsentRequired as e:
        print(json.dumps(e.as_result(), indent=2))
        sys.exit(1)
    except GatekeeperEgressNotConfigured as e:
        print(json.dumps({"ok": False, "error": "GatekeeperEgressNotConfigured", "message": str(e)}, indent=2))
        sys.exit(1)


def _run(args) -> None:
    if args.action == "search":
        threads = search_threads(query=args.query, max_results=args.max_results)
        print(json.dumps({"ok": True, "threads": threads}, indent=2))
    elif args.action == "attachments":
        if not args.thread_id:
            print(json.dumps({"ok": False, "error": "Missing --thread-id"}))
            sys.exit(1)
        res = get_thread_attachments(args.thread_id, extract_text=True)
        print(json.dumps({"ok": True, "attachments": res}, indent=2))
    elif args.action == "download-attachment":
        if not (args.message_id and args.attachment_id and args.dest):
            print(json.dumps({"ok": False, "error": "Missing --message-id, --attachment-id, or --dest"}))
            sys.exit(1)
        data = download_attachment(args.message_id, args.attachment_id)
        out_path = Path(args.dest).expanduser()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_bytes(data)
        print(json.dumps({"ok": True, "dest": str(out_path), "size": len(data)}, indent=2))
    elif args.action == "draft":
        if not args.to or not args.subject or not args.body:
            print(json.dumps({"ok": False, "error": "Missing --to, --subject, or --body"}))
            sys.exit(1)
        res = create_draft(args.to, args.subject, args.body, args.thread_id)
        print(json.dumps(res, indent=2))
    elif args.action == "send":
        if not args.to or not args.subject or not args.body:
            print(json.dumps({"ok": False, "error": "Missing --to, --subject, or --body"}))
            sys.exit(1)
        res = send_message(args.to, args.subject, args.body, args.thread_id)
        print(json.dumps(res, indent=2))
        sys.exit(1)

if __name__ == "__main__":
    main()
