"""
Type 2: Episodic Memory Engine for Personal / Principal Agents.
BeerCanLabs Agent Factory — Cartridge Memory Standard.

Provides:
- User-partitioned conversation sessions (continuous across wakes and sleeps)
- Pre-LLM fast-path intent handling (/new, /name, /resume, /sessions, /export)
- Working memory (Whiteboard) sliding-window budgeting
- Context awareness banners when older turns exist
- On-demand episodic recall via SQLite FTS5 (Full-Text Search) with LIKE fallback
- Non-destructive notebook rotation per AM3 (zero turn deletion)
"""

import hashlib
import json
import re
import sqlite3
import uuid
from datetime import datetime, timezone, timedelta
from typing import Any

from .window import fetch_limit, first_shown

try:
    from .ephemeral import format_turn_content
except ImportError:
    from memory.ephemeral import format_turn_content

# Default configuration limits
DEFAULT_MAX_MESSAGES = 20
DEFAULT_MAX_CHARS = 24000
DEFAULT_RETENTION_DAYS = 30

# Canonical sentinel stored when a turn intentionally produces no reply (#345).
NO_REPLY_SENTINEL = "[no reply]"
SILENT_REPLY_TOKENS = frozenset({"no_reply", "[no_reply]", "[no reply]", "(no reply)"})


def is_silent_reply(text: str | None) -> bool:
    """Return True when an assistant reply represents an intentional no-reply / silent completion."""
    if text is None:
        return True
    stripped = str(text).strip()
    if not stripped:
        return True
    return stripped.lower() in SILENT_REPLY_TOKENS

# Fast-path regex patterns
NEW_SESSION_RE = re.compile(
    r"^\s*(?:please\s+)?(?:/new|(?:start|begin|open)\s+(?:a\s+)?new\s+session|new\s+session|"
    r"reset\s+(?:the\s+|our\s+|this\s+)?(?:session|conversation)|start\s+fresh|"
    r"forget\s+(?:this|our)\s+(?:session|conversation))"
    r"(?:\s+(?:named\s+)?[\"']?([^\"'\n]+)[\"']?)?\s*[.!]?\s*$",
    re.IGNORECASE,
)

NAME_SESSION_RE = re.compile(
    r"^\s*(?:/name|name\s+(?:this\s+)?(?:conversation|session)|call\s+(?:this\s+)?(?:conversation|session))\s+[\"']?([^\"'\n]+)[\"']?\s*[.!]?\s*$",
    re.IGNORECASE,
)

RESUME_SESSION_RE = re.compile(
    r"^\s*(?:/resume|resume|switch\s+to\s+(?:conversation|session)?|go\s+back\s+to)\s+[\"']?([^\"'\n]+)[\"']?\s*[.!]?\s*$",
    re.IGNORECASE,
)

LIST_SESSIONS_RE = re.compile(
    r"^\s*(?:/sessions|/conversations|list\s+(?:my\s+)?(?:sessions|conversations)|show\s+(?:my\s+)?(?:sessions|conversations))\s*[.!]?\s*$",
    re.IGNORECASE,
)

EXPORT_RE = re.compile(
    r"^\s*(?:/export|export\s+(?:my\s+)?(?:conversations|conversation|session|chat))\s*[.!]?\s*$",
    re.IGNORECASE,
)

RECALL_TOOL_SPEC = {
    "type": "function",
    "function": {
        "name": "recall_conversation",
        "description": (
            "Search earlier messages in this conversation or past named conversations "
            "when the user refers to past discussions, outlines, decisions, or ideas not shown in the current context."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Keywords or search phrase to find relevant historical turns in memory.",
                },
                "session_name": {
                    "type": "string",
                    "description": "Optional: search a specific session by name. If omitted, searches all sessions for this user.",
                },
            },
            "required": ["query"],
        },
    },
}


def init_episodic_tables(conn: sqlite3.Connection):
    """Create conversation sessions, turns, and FTS5 tables with WAL pragma."""
    conn.execute("""
        CREATE TABLE IF NOT EXISTS conversation_sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            name TEXT,
            channel_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            is_active INTEGER DEFAULT 1
        )
    """)
    conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_user_active ON conversation_sessions (user_id, is_active, updated_at);")

    conn.execute("""
        CREATE TABLE IF NOT EXISTS conversation_turns (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            surface TEXT NOT NULL DEFAULT 'discord',
            channel_id TEXT,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            timestamp TEXT NOT NULL,
            FOREIGN KEY (session_id) REFERENCES conversation_sessions(id)
        )
    """)
    conn.execute("CREATE INDEX IF NOT EXISTS idx_turns_session_id ON conversation_turns (session_id, id);")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_turns_user_time ON conversation_turns (user_id, timestamp);")

    # FTS5 full-text search table
    conn.execute("""
        CREATE VIRTUAL TABLE IF NOT EXISTS conversation_fts USING fts5(
            content,
            turn_id UNINDEXED,
            session_id UNINDEXED,
            user_id UNINDEXED
        )
    """)
    conn.commit()


def get_or_create_active_session(conn: sqlite3.Connection, user_id: str, channel_id: str | None = None) -> tuple[str, str | None]:
    """Retrieve the currently active interactive session for this user, or create one if none exists."""
    row = conn.execute(
        "SELECT id, name FROM conversation_sessions WHERE user_id = ? AND is_active = 1 AND id NOT LIKE 's_sched_%' ORDER BY updated_at DESC LIMIT 1",
        (user_id,),
    ).fetchone()
    if row:
        return row[0], row[1]

    # Create fresh session
    session_id = f"s_{uuid.uuid4().hex[:12]}"
    now = datetime.now(timezone.utc).isoformat()
    conn.execute(
        "INSERT INTO conversation_sessions (id, user_id, name, channel_id, created_at, updated_at, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)",
        (session_id, user_id, None, channel_id, now, now),
    )
    conn.commit()
    return session_id, None


def _get_or_create_isolated_session(
    conn: sqlite3.Connection,
    *,
    user_id: str,
    prefix: str,
    key: str,
    clean_name: str,
    channel_id: str | None,
) -> tuple[str, str]:
    """Retrieve or create a deterministic non-active (`is_active = 0`) session partitioned by `user_id`."""
    digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:12]
    session_id = f"{prefix}{digest}"
    existing = conn.execute(
        "SELECT id, user_id, name FROM conversation_sessions WHERE id = ? LIMIT 1",
        (session_id,),
    ).fetchone()
    if existing:
        if existing[1] == user_id:
            return existing[0], existing[2] or clean_name
        alt_digest = hashlib.sha256(f"{user_id}::{session_id}".encode("utf-8")).hexdigest()[:12]
        session_id = f"{prefix}{alt_digest}"
        row = conn.execute(
            "SELECT id, name FROM conversation_sessions WHERE id = ? AND user_id = ? LIMIT 1",
            (session_id, user_id),
        ).fetchone()
        if row:
            return row[0], row[1] or clean_name

    now = datetime.now(timezone.utc).isoformat()
    conn.execute(
        "INSERT INTO conversation_sessions (id, user_id, name, channel_id, created_at, updated_at, is_active) VALUES (?, ?, ?, ?, ?, ?, 0)",
        (session_id, user_id, clean_name, channel_id, now, now),
    )
    conn.commit()
    return session_id, clean_name


def get_or_create_scheduled_session(
    conn: sqlite3.Connection,
    user_id: str,
    schedule_id: str | None = None,
    schedule_name: str | None = None,
    channel_id: str | None = None,
) -> tuple[str, str]:
    """Retrieve or create an isolated non-active session (`is_active = 0`) for background scheduled/cron runs.

    Scheduled checks never enter `is_active = 1` interactive sessions (#345), while remaining persisted and
    searchable via `recall_conversation` for the user.
    """
    key = f"{user_id}:{schedule_id or schedule_name or 'scheduled'}"
    clean_name = (
        f"Schedule: {schedule_name.strip()}"
        if isinstance(schedule_name, str) and schedule_name.strip()
        else (f"Schedule: {schedule_id.strip()}" if isinstance(schedule_id, str) and schedule_id.strip() else "Scheduled runs")
    )
    return _get_or_create_isolated_session(
        conn, user_id=user_id, prefix="s_sched_", key=key, clean_name=clean_name, channel_id=channel_id
    )


def get_or_create_group_session(
    conn: sqlite3.Connection,
    channel: str,
    room_id: str,
) -> tuple[str, str, str]:
    """Retrieve or create a room-scoped non-active session for a group turn (#771 AM2).

    Keyed by `(channel, room_id)` under synthetic partition `group:<channel>:<room_id>`
    (`is_active = 0`) so group history stays separate from every participant's private
    conversations while remaining coherent across turns in the same room.
    Returns `(scope_user_id, session_id, session_name)`.
    """
    clean_channel = str(channel or "unknown").strip() or "unknown"
    clean_room = str(room_id or "unknown").strip() or "unknown"
    scope_user_id = f"group:{clean_channel}:{clean_room}"
    clean_name = f"Group: {clean_channel} / {clean_room}"
    session_id, resolved_name = _get_or_create_isolated_session(
        conn, user_id=scope_user_id, prefix="s_group_", key=scope_user_id, clean_name=clean_name, channel_id=clean_room
    )
    return scope_user_id, session_id, resolved_name


def adopt_legacy_actor_aliases(
    conn: sqlite3.Connection,
    canonical_user_id: str,
    aliases: list[str] | tuple[str, ...],
) -> int:
    """Non-destructively re-key verified legacy actor sessions/turns into canonical `user:<id>` (GAP-307).

    Never deletes turns (AM3). Re-keys `conversation_sessions`, `conversation_turns`, and
    `conversation_fts` for each legacy alias (`cloudflare:...`, `oidc:...`, or alt `user:...`),
    migrates scheduled turns into canonical `s_sched_*` sessions without colliding if the legacy
    alias fires again, and consolidates multiple `is_active = 1` interactive sessions cleanly.
    """
    if not isinstance(canonical_user_id, str) or not canonical_user_id.startswith("user:"):
        return 0
    clean_aliases = []
    seen = set()
    for raw in aliases or ():
        if not isinstance(raw, str):
            continue
        alias = raw.strip()
        if (
            not alias
            or alias == canonical_user_id
            or alias in seen
            or not alias.startswith(("cloudflare:", "oidc:", "user:"))
        ):
            continue
        seen.add(alias)
        clean_aliases.append(alias)
    if not clean_aliases:
        return 0

    adopted_turns = 0
    changed_sessions = 0
    with conn:
        for alias in clean_aliases:
            sched_moved = 0
            sched_rows = conn.execute(
                "SELECT id, name, channel_id, created_at, updated_at FROM conversation_sessions WHERE user_id = ? AND id LIKE 's_sched_%'",
                (alias,),
            ).fetchall()
            for old_sched_id, sched_name, ch_id, created_at, updated_at in sched_rows:
                has_turns = conn.execute(
                    "SELECT 1 FROM conversation_turns WHERE session_id = ? AND user_id = ? LIMIT 1",
                    (old_sched_id, alias),
                ).fetchone()
                if not has_turns:
                    continue
                canon_digest = hashlib.sha256(f"{canonical_user_id}:adopted:{old_sched_id}".encode("utf-8")).hexdigest()[:12]
                canon_sched_id = f"s_sched_{canon_digest}"
                conn.execute(
                    "INSERT OR IGNORE INTO conversation_sessions (id, user_id, name, channel_id, created_at, updated_at, is_active) VALUES (?, ?, ?, ?, ?, ?, 0)",
                    (canon_sched_id, canonical_user_id, sched_name, ch_id, created_at, updated_at),
                )
                conn.execute(
                    "UPDATE conversation_sessions SET updated_at = MAX(updated_at, ?) WHERE id = ? AND user_id = ?",
                    (updated_at, canon_sched_id, canonical_user_id),
                )
                cur_st = conn.execute(
                    "UPDATE conversation_turns SET session_id = ?, user_id = ? WHERE session_id = ? AND user_id = ?",
                    (canon_sched_id, canonical_user_id, old_sched_id, alias),
                )
                conn.execute(
                    "UPDATE conversation_fts SET session_id = ?, user_id = ? WHERE session_id = ? AND user_id = ?",
                    (canon_sched_id, canonical_user_id, old_sched_id, alias),
                )
                sched_moved += max(cur_st.rowcount, 0)

            cur_s = conn.execute(
                "UPDATE conversation_sessions SET user_id = ? WHERE user_id = ? AND id NOT LIKE 's_sched_%'",
                (canonical_user_id, alias),
            )
            cur_t = conn.execute(
                "UPDATE conversation_turns SET user_id = ? WHERE user_id = ?",
                (canonical_user_id, alias),
            )
            s_count = max(cur_s.rowcount, 0)
            t_count = max(cur_t.rowcount, 0)
            if s_count > 0 or t_count > 0:
                conn.execute(
                    "UPDATE conversation_fts SET user_id = ? WHERE user_id = ?",
                    (canonical_user_id, alias),
                )
            changed_sessions += s_count
            adopted_turns += t_count + sched_moved

        active_rows = conn.execute(
            """
            SELECT s.id, s.name, s.updated_at,
                   (SELECT COUNT(*) FROM conversation_turns t WHERE t.session_id = s.id) AS turn_count
            FROM conversation_sessions s
            WHERE s.user_id = ? AND s.is_active = 1 AND s.id NOT LIKE 's_sched_%'
            ORDER BY turn_count DESC, s.created_at ASC, s.id ASC
            """,
            (canonical_user_id,),
        ).fetchall()
        if len(active_rows) > 1:
            primary_id, primary_name, _, _ = active_rows[0]
            merged_name = primary_name if isinstance(primary_name, str) and primary_name.strip() else None
            if not merged_name:
                for row in active_rows[1:]:
                    if isinstance(row[1], str) and row[1].strip():
                        merged_name = row[1].strip()
                        break
            max_updated_at = max(str(r[2] or "") for r in active_rows)
            for row in active_rows[1:]:
                sec_id = row[0]
                conn.execute(
                    "UPDATE conversation_turns SET session_id = ? WHERE session_id = ? AND user_id = ?",
                    (primary_id, sec_id, canonical_user_id),
                )
                conn.execute(
                    "UPDATE conversation_fts SET session_id = ? WHERE session_id = ? AND user_id = ?",
                    (primary_id, sec_id, canonical_user_id),
                )
                conn.execute(
                    "UPDATE conversation_sessions SET is_active = 0, name = NULL WHERE id = ? AND user_id = ?",
                    (sec_id, canonical_user_id),
                )
            conn.execute(
                "UPDATE conversation_sessions SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?",
                (merged_name, max_updated_at, primary_id, canonical_user_id),
            )

    if adopted_turns or changed_sessions or len(active_rows) > 1:
        return adopted_turns
    return 0


def start_new_session(conn: sqlite3.Connection, user_id: str, name: str | None = None, channel_id: str | None = None) -> tuple[str, str]:
    """Deactivate existing sessions for this user and activate a fresh session."""
    conn.execute("UPDATE conversation_sessions SET is_active = 0 WHERE user_id = ?", (user_id,))
    session_id = f"s_{uuid.uuid4().hex[:12]}"
    now = datetime.now(timezone.utc).isoformat()
    clean_name = name.strip() if name else None
    conn.execute(
        "INSERT INTO conversation_sessions (id, user_id, name, channel_id, created_at, updated_at, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)",
        (session_id, user_id, clean_name, channel_id, now, now),
    )
    conn.commit()
    return session_id, clean_name or "new session"


def rename_active_session(conn: sqlite3.Connection, user_id: str, new_name: str) -> bool:
    """Give the current active session a human-readable name."""
    clean_name = new_name.strip()
    session_id, _ = get_or_create_active_session(conn, user_id)
    now = datetime.now(timezone.utc).isoformat()
    cur = conn.execute(
        "UPDATE conversation_sessions SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?",
        (clean_name, now, session_id, user_id),
    )
    conn.commit()
    return cur.rowcount > 0


def resume_session(conn: sqlite3.Connection, user_id: str, name_or_id: str) -> tuple[bool, str | None, int]:
    """Resume an existing interactive session by name or ID. Sets it as active. Returns (found, name, turn_count)."""
    target = name_or_id.strip()
    # Try exact match on name or ID, case-insensitive (never activate background scheduled sessions)
    row = conn.execute(
        "SELECT id, name FROM conversation_sessions WHERE user_id = ? AND id NOT LIKE 's_sched_%' AND (LOWER(name) = LOWER(?) OR id = ?) ORDER BY updated_at DESC LIMIT 1",
        (user_id, target, target),
    ).fetchone()

    # Try partial name match if not found
    if not row:
        row = conn.execute(
            "SELECT id, name FROM conversation_sessions WHERE user_id = ? AND id NOT LIKE 's_sched_%' AND LOWER(name) LIKE LOWER(?) ORDER BY updated_at DESC LIMIT 1",
            (user_id, f"%{target}%"),
        ).fetchone()

    if not row:
        return False, None, 0

    session_id, session_name = row[0], row[1]
    now = datetime.now(timezone.utc).isoformat()
    conn.execute("UPDATE conversation_sessions SET is_active = 0 WHERE user_id = ?", (user_id,))
    conn.execute("UPDATE conversation_sessions SET is_active = 1, updated_at = ? WHERE id = ?", (now, session_id))
    conn.commit()

    turn_count = conn.execute(
        "SELECT COUNT(*) FROM conversation_turns WHERE session_id = ?", (session_id,)
    ).fetchone()[0]

    return True, session_name or session_id, turn_count


def list_sessions(conn: sqlite3.Connection, user_id: str, limit: int = 10) -> list[dict]:
    """List recent sessions for this user with turn counts and active status."""
    rows = conn.execute(
        """
        SELECT s.id, s.name, s.is_active, s.updated_at, COUNT(t.id) as turn_count
        FROM conversation_sessions s
        LEFT JOIN conversation_turns t ON s.id = t.session_id
        WHERE s.user_id = ?
        GROUP BY s.id
        HAVING COUNT(t.id) > 0 OR s.is_active = 1
        ORDER BY s.is_active DESC, s.updated_at DESC
        LIMIT ?
        """,
        (user_id, limit),
    ).fetchall()
    return [
        {
            "id": r[0],
            "name": r[1] or "Unnamed",
            "is_active": bool(r[2]),
            "updated_at": r[3],
            "turn_count": r[4],
        }
        for r in rows
    ]


def export_conversations(conn: sqlite3.Connection, user_id: str, agent_name: str = "Agent", user_name: str = "User") -> str:
    """Generate Markdown transcript of all sessions for this user."""
    sessions = list_sessions(conn, user_id, limit=50)
    if not sessions:
        return "No conversation history found to export."

    lines = [f"# Conversation Export for User: {user_id}\n*Generated: {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M:%S UTC')}*\n"]
    for s in sessions:
        status = " (Active)" if s["is_active"] else ""
        lines.append(f"## Session: {s['name']}{status} [ID: `{s['id']}`]")
        lines.append(f"*Last updated: {s['updated_at']} | {s['turn_count']} turns*\n")

        turns = conn.execute(
            "SELECT role, content, timestamp, surface FROM conversation_turns WHERE session_id = ? ORDER BY id ASC",
            (s["id"],),
        ).fetchall()
        for role, content, ts, surface in turns:
            author = user_name if role == "user" else agent_name
            lines.append(f"**{author}** ({surface} at {ts}):\n{content}\n")
        lines.append("---\n")

    return "\n".join(lines).strip()


def handle_turn_intent(conn: sqlite3.Connection, user_id: str, text: str, channel_id: str | None = None) -> tuple[bool, str | None]:
    """Pre-LLM fast path: check for session administration commands.

    Returns (is_handled, reply_message). If handled, reply immediately with 0 token cost.
    """
    if not text:
        return False, None

    # 1. New Session
    m_new = NEW_SESSION_RE.match(text)
    if m_new:
        named = m_new.group(1)
        _, session_name = start_new_session(conn, user_id, name=named, channel_id=channel_id)
        name_str = f" named '{session_name}'" if named else ""
        return True, f"Started a new session{name_str}. I won't carry anything from before."

    # 2. Name Active Session
    m_name = NAME_SESSION_RE.match(text)
    if m_name:
        new_name = m_name.group(1)
        if rename_active_session(conn, user_id, new_name):
            return True, f"Named this conversation '{new_name}'."
        return True, "Could not name the session; no active session found."

    # 3. Resume Session
    m_resume = RESUME_SESSION_RE.match(text)
    if m_resume:
        target = m_resume.group(1)
        found, session_name, count = resume_session(conn, user_id, target)
        if found:
            return True, f"Resumed conversation '{session_name}' ({count} messages in history)."
        return True, f"Could not find a conversation matching '{target}'. Say 'list conversations' to see your sessions."

    # 4. List Sessions
    if LIST_SESSIONS_RE.match(text):
        sessions = list_sessions(conn, user_id, limit=10)
        if not sessions:
            return True, "No stored conversations found."
        formatted = ["Your conversations:"]
        for s in sessions:
            active_tag = " *(active)*" if s["is_active"] else ""
            formatted.append(f"• **{s['name']}**{active_tag} — {s['turn_count']} turns (ID: `{s['id']}`)")
        formatted.append("\nSay `resume <name>` to jump into any of these, or `start fresh` to begin anew.")
        return True, "\n".join(formatted)

    # 5. Export History
    if EXPORT_RE.match(text):
        export_text = export_conversations(conn, user_id)
        return True, f"Here is your conversation export:\n\n```markdown\n{export_text[:1800]}\n```\n*(Full transcript preserved in your local mind db)*"

    return False, None


def load_whiteboard(
    conn: sqlite3.Connection,
    user_id: str,
    session_id: str,
    session_name: str | None = None,
    max_messages: int = DEFAULT_MAX_MESSAGES,
    max_chars: int = DEFAULT_MAX_CHARS,
) -> tuple[list[dict], str | None]:
    """Assemble the active working memory (Whiteboard) for the LLM.

    Returns (history_messages, optional_awareness_banner).
    """
    # Sessions are per person; still require this user_id so another speaker's turns
    # cannot leak into the prompt if a session id is reused or a row is mis-attributed.
    owned = conn.execute(
        "SELECT 1 FROM conversation_sessions WHERE id = ? AND user_id = ? LIMIT 1",
        (session_id, user_id),
    ).fetchone()
    if not owned:
        return [], None

    total_turns = conn.execute(
        "SELECT COUNT(*) FROM conversation_turns WHERE session_id = ? AND user_id = ?",
        (session_id, user_id),
    ).fetchone()[0]

    rows = conn.execute(
        "SELECT role, content, timestamp FROM conversation_turns WHERE session_id = ? AND user_id = ? ORDER BY id DESC LIMIT ?",
        (session_id, user_id, fetch_limit(max_messages)),
    ).fetchall()

    recent = [{"role": role, "content": format_turn_content(role, content, timestamp)} for role, content, timestamp in rows]  # newest first
    start = first_shown(total_turns, [len(m["content"]) for m in recent], max_messages, max_chars)
    history = list(reversed(recent[: total_turns - start]))
    # Add awareness banner if older turns exist
    banner = None
    shown_count = len(history)
    if total_turns > shown_count:
        name_display = f"'{session_name}'" if session_name else "active session"
        banner = (
            f"[Session Context: {name_display} | Total turns: {total_turns} | Showing recent: {shown_count} turns]\n"
            f"[System Note: Earlier turns from this conversation exist in your notebook. If the user refers to past decisions, "
            f"drafts, outlines, or ideas not shown above, you can recall them using the `recall_conversation` tool.]"
        )

    return history, banner


def remember_turn(
    conn: sqlite3.Connection,
    session_id: str,
    user_id: str,
    user_text: str,
    reply_text: str,
    surface: str = "discord",
    channel_id: str | None = None,
):
    """Record a complete user + assistant conversational turn in SQLite and FTS5.

    When `user_text` is non-empty and `reply_text` is empty or a silent token (`NO_REPLY`),
    records `NO_REPLY_SENTINEL` (`[no reply]`) for the assistant turn so no user prompt is
    ever left dangling/unanswered in conversation history (#345).
    """
    now = datetime.now(timezone.utc).isoformat()
    effective_reply = NO_REPLY_SENTINEL if (user_text and is_silent_reply(reply_text)) else reply_text
    for role, content in (("user", user_text), ("assistant", effective_reply)):
        if not content:
            continue
        cur = conn.execute(
            """
            INSERT INTO conversation_turns (session_id, user_id, surface, channel_id, role, content, timestamp)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (session_id, user_id, surface, channel_id, role, content, now),
        )
        turn_id = cur.lastrowid
        if content != NO_REPLY_SENTINEL:
            # Update FTS5 virtual table (skip bare no-reply sentinels)
            conn.execute(
                "INSERT INTO conversation_fts (content, turn_id, session_id, user_id) VALUES (?, ?, ?, ?)",
                (content, str(turn_id), session_id, user_id),
            )

    # Touch session updated_at
    conn.execute("UPDATE conversation_sessions SET updated_at = ? WHERE id = ?", (now, session_id))
    conn.commit()


def recall_conversation(
    conn: sqlite3.Connection,
    user_id: str,
    query: str,
    session_name: str | None = None,
    limit: int = 5,
) -> list[dict]:
    """Search episodic memory using SQLite FTS5 (BM25) with LIKE fallback."""
    clean_query = query.strip()
    if not clean_query:
        return []

    target_session_id = None
    if session_name:
        row = conn.execute(
            "SELECT id FROM conversation_sessions WHERE user_id = ? AND (LOWER(name) = LOWER(?) OR id = ?) ORDER BY is_active DESC, updated_at DESC LIMIT 1",
            (user_id, session_name.strip(), session_name.strip()),
        ).fetchone()
        if row:
            target_session_id = row[0]

    results = []
    # 1. Try FTS5 MATCH
    try:
        # Sanitize query for FTS5 (quote bare terms)
        terms = [f'"{w}"' for w in re.findall(r"\w+", clean_query) if w]
        fts_query = " OR ".join(terms) if terms else clean_query
        if target_session_id:
            rows = conn.execute(
                """
                SELECT turn_id, session_id, content
                FROM conversation_fts
                WHERE user_id = ? AND session_id = ? AND conversation_fts MATCH ?
                LIMIT ?
                """,
                (user_id, target_session_id, fts_query, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT turn_id, session_id, content
                FROM conversation_fts
                WHERE user_id = ? AND conversation_fts MATCH ?
                LIMIT ?
                """,
                (user_id, fts_query, limit),
            ).fetchall()

        for t_id, s_id, content in rows:
            # Fetch turn metadata
            meta = conn.execute(
                "SELECT role, timestamp, surface FROM conversation_turns WHERE id = ?",
                (int(t_id),),
            ).fetchone()
            results.append({
                "turn_id": int(t_id),
                "session_id": s_id,
                "role": meta[0] if meta else "unknown",
                "timestamp": meta[1] if meta else "",
                "surface": meta[2] if meta else "",
                "content": content,
            })
    except Exception as e:
        print(f"[episodic] FTS5 search error ('{e}'), falling back to LIKE", flush=True)

    # 2. Fallback to LIKE if FTS5 returned nothing or errored
    if not results:
        like_query = f"%{clean_query}%"
        if target_session_id:
            rows = conn.execute(
                """
                SELECT id, session_id, role, content, timestamp, surface
                FROM conversation_turns
                WHERE user_id = ? AND session_id = ? AND content LIKE ?
                ORDER BY id DESC LIMIT ?
                """,
                (user_id, target_session_id, like_query, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT id, session_id, role, content, timestamp, surface
                FROM conversation_turns
                WHERE user_id = ? AND content LIKE ?
                ORDER BY id DESC LIMIT ?
                """,
                (user_id, like_query, limit),
            ).fetchall()

        for r in rows:
            results.append({
                "turn_id": r[0],
                "session_id": r[1],
                "role": r[2],
                "content": r[3],
                "timestamp": r[4],
                "surface": r[5],
            })

    return results
