"""Read-only Google Calendar operations through the factory gatekeeper-egress.

Reused from BeerCanLabs/SM-donna skills/google-calendar/scripts/gcal_api.py.
The agent holds no Google credential (DESIGN_AUTHORITY §6.11 K1-K4). Requests go to
${GOOGLE_CALENDAR_BASE_URL}/... with `Authorization: Bearer ${FACTORY_RUN_TOKEN}`;
the gatekeeper-egress injects the real token. This module lists calendars and events.
It does not create, update, or delete events.
"""

from __future__ import annotations

import os
import urllib.parse
from datetime import datetime, timezone
from typing import Any

import google_gatekeeper_egress as gw
from google_gatekeeper_egress import GatekeeperEgressNotConfigured, ReconsentRequired


def _resolve_cal_id(calendar_arg: str | None) -> str:
    if calendar_arg and calendar_arg != "primary":
        return calendar_arg
    env_cal = os.environ.get("GOOGLE_CALENDAR_ID") or os.environ.get("TARGET_CALENDAR_ID")
    if env_cal:
        return env_cal
    return "primary"


def _trim_event(event: dict) -> dict:
    start = event.get("start") or {}
    end = event.get("end") or {}
    return {
        "id": event.get("id"),
        "summary": event.get("summary", "(No Title)"),
        "status": event.get("status"),
        "description": event.get("description"),
        "location": event.get("location"),
        "start": start.get("dateTime") or start.get("date"),
        "end": end.get("dateTime") or end.get("date"),
        "created": event.get("created"),
        "updated": event.get("updated"),
        "organizer": (event.get("organizer") or {}).get("email"),
        "attendees": [a.get("email") for a in (event.get("attendees") or []) if isinstance(a, dict)],
    }


def list_calendars() -> list[dict]:
    """List calendars the connected Google account can read."""
    body = gw.request_ok(gw.CALENDAR, "GET", "/users/me/calendarList")
    items = body.get("items") or []
    return [
        {
            "id": c.get("id"),
            "summary": c.get("summary"),
            "primary": c.get("primary", False),
            "accessRole": c.get("accessRole"),
            "timeZone": c.get("timeZone"),
        }
        for c in items
    ]


def list_events(
    calendar: str | None = None,
    date: str | None = None,
    time_min: str | None = None,
    time_max: str | None = None,
    query: str | None = None,
    max_results: int = 50,
) -> dict[str, Any]:
    """List events on one calendar. Defaults to upcoming events on the primary calendar."""
    cal_target = _resolve_cal_id(calendar)
    cal_id = urllib.parse.quote(cal_target)
    params: dict[str, Any] = {
        "singleEvents": "true",
        "orderBy": "startTime",
        "maxResults": max_results or 50,
    }
    if query:
        params["q"] = query
    if time_min:
        params["timeMin"] = time_min
    elif date:
        params["timeMin"] = f"{date}T00:00:00Z"
        params["timeMax"] = f"{date}T23:59:59Z"
    else:
        params["timeMin"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00Z")
    if time_max and not date:
        params["timeMax"] = time_max
    body = gw.request_ok(gw.CALENDAR, "GET", f"/calendars/{cal_id}/events", params=params)
    items = body.get("items") or []
    return {
        "calendarId": cal_target,
        "count": len(items),
        "events": [_trim_event(e) for e in items],
    }


__all__ = [
    "GatekeeperEgressNotConfigured",
    "ReconsentRequired",
    "list_calendars",
    "list_events",
]
