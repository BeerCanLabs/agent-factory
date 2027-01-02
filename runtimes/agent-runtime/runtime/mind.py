"""Memory by archetype (AM1 to AM5), opened only here, inside the agent's own container. The factory never opens a notebook."""
from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path
from typing import Any

from memory import (
    ARCHETYPE_PERSONAL_ASSISTANT,
    ARCHETYPE_PURPOSE_BUILT,
    ARCHETYPE_TEAM_MEMBER,
    DEFAULT_MAX_CHARS,
    DEFAULT_MAX_MESSAGES,
    DEFAULT_RETENTION_DAYS,
    canonical_archetype,
)
from memory import ephemeral, episodic, legacy_import, merge, workspace, notebook



def is_scheduled_payload(payload: dict) -> bool:
    """Return True when the turn payload represents a background schedule or cron invocation (#345)."""
    if not isinstance(payload, dict):
        return False
    if payload.get("source") in ("schedule", "cron"):
        return True
    caller = payload.get("caller")
    return isinstance(caller, dict) and caller.get("source") in ("schedule", "cron")


def is_group_turn(payload: dict) -> bool:
    """#769/#771: True when the factory-set audience marks this turn as a group (fail closed if non-direct audience)."""
    if not isinstance(payload, dict) or "audience" not in payload:
        return False
    aud = payload.get("audience")
    if aud is None:
        return False
    if isinstance(aud, dict):
        return aud.get("kind") != "direct" if aud else True
    return True


def group_room_key(payload: dict) -> tuple[str, str]:
    """Extract `(channel, room_id)` for a group turn from factory-set `audience` and `replyTo`."""
    if not isinstance(payload, dict):
        return "unknown", "unknown"
    aud = payload.get("audience") if isinstance(payload.get("audience"), dict) else {}
    reply_to = payload.get("replyTo") if isinstance(payload.get("replyTo"), dict) else {}
    channel = str(aud.get("channel") or reply_to.get("channel") or "unknown").strip() or "unknown"
    room_id = str(reply_to.get("channelId") or "unknown").strip() or "unknown"
    return channel, room_id


def _schedule_meta(payload: dict) -> tuple[str | None, str | None, str | None]:
    if not isinstance(payload, dict):
        return None, None, None
    schedule_id = payload.get("scheduleId") if isinstance(payload.get("scheduleId"), str) else None
    caller = payload.get("caller") if isinstance(payload.get("caller"), dict) else {}
    schedule_name = (
        payload.get("scheduleName")
        if isinstance(payload.get("scheduleName"), str)
        else (caller.get("scheduleName") if isinstance(caller.get("scheduleName"), str) else None)
    )
    reply_to = payload.get("replyTo") if isinstance(payload.get("replyTo"), dict) else {}
    channel_id = str(reply_to["channelId"]) if reply_to.get("channelId") else None
    return schedule_id, schedule_name, channel_id


def _connect(path: Path) -> sqlite3.Connection:
    # The conversation and its background tasks (runtime.background) use the notebook from different threads; the
    # loop's SerializedMind makes them take turns, so the connection may be shared.
    db = sqlite3.connect(str(path), check_same_thread=False)
    db.execute("PRAGMA journal_mode = WAL;")
    db.execute("PRAGMA synchronous = NORMAL;")
    db.execute("PRAGMA busy_timeout = 5000;")
    return db


# One line for the person when a turn in their recent history was blocked and the runtime started them afresh.
SET_ASIDE_NOTE = "I set our earlier conversation aside because the model provider's safety filter blocked it."


class Mind:
    """What the loop needs of memory: the history for this turn, a place to remember it, and the AM5 answers."""

    archetype = ""
    data_class = "public"
    data_category: str | None = None
    # #552: what happened to a legacy notebook on this boot (`none`, `done`, `failed` or `not_imported`), for the result.
    legacy: dict = {"status": "none"}

    def classify_tool(self, name: str) -> dict | None:
        return None

    def fast_path(self, who: str, text: str) -> str | None:
        return None

    def history(self, who: str, payload: dict) -> tuple[list[dict], str | None]:
        return [], None

    def remember(self, who: str, payload: dict, user_text: str, reply: str, surface: str, channel_id: str | None) -> None:
        pass

    def tools(self) -> list[tuple[dict, Any]]:
        return []

    def set_aside(self, who: str, payload: dict) -> str | None:
        """Stop resending this person's recent history on later turns (the provider blocked a turn in it).

        Returns a short line telling the person where that history went, or None when this mind cannot set it aside.
        """
        return None

    def conversations(self, who: str, op: str, conversation: str | None, limit: int) -> dict:
        return {"conversations": []} if op == "list" else {"conversation": None, "turns": []}

    def adopt_aliases(self, who: str, aliases: list[str] | tuple[str, ...]) -> None:
        pass

    def close(self) -> None:
        pass


class PurposeBuilt(Mind):
    archetype = ARCHETYPE_PURPOSE_BUILT

    def __init__(self, bounds: dict):
        self.bounds = bounds
        # One board per person: people who join one warm run never see each other's turns (AM2).
        self.boards: dict[str, ephemeral.EphemeralWhiteboard] = {}

    def _board(self, who: str, payload: dict) -> ephemeral.EphemeralWhiteboard:
        if is_scheduled_payload(payload):
            sched_id, sched_name, _ = _schedule_meta(payload)
            key = f"{who}#schedule:{sched_id or sched_name or 'default'}"
        else:
            key = who
        if key not in self.boards:
            self.boards[key] = ephemeral.EphemeralWhiteboard(max_messages=self.bounds["max_messages"], max_chars=self.bounds["max_chars"])
        return self.boards[key]

    def history(self, who, payload):
        return self._board(who, payload).load_whiteboard()

    def adopt_aliases(self, who, aliases):
        if not isinstance(who, str) or not who.startswith("user:") or not aliases:
            return
        legacy_turns = []
        seen = set()
        for raw in aliases:
            if not isinstance(raw, str):
                continue
            alias = raw.strip()
            if (
                not alias
                or alias == who
                or alias in seen
                or not alias.startswith(("cloudflare:", "oidc:", "user:"))
            ):
                continue
            seen.add(alias)
            prior = self.boards.pop(alias, None)
            if prior and getattr(prior, "_turns", None):
                legacy_turns.extend(prior._turns)
        if not legacy_turns:
            return
        target = self._board(who, {})
        target._turns = legacy_turns + list(target._turns)
        if len(target._turns) > target.max_messages:
            target._turns = target._turns[-target.max_messages :]

    def remember(self, who, payload, user_text, reply, surface, channel_id):
        self._board(who, payload).remember_turn(user_text, reply)

    def set_aside(self, who, payload):
        # Only a person's own conversation, never their window in a group room or a schedule's.
        if is_group_turn(payload) or is_scheduled_payload(payload):
            return None
        board = self._board(who, payload)
        self.boards = {k: v for k, v in self.boards.items() if v is not board}
        return SET_ASIDE_NOTE


class PersonalAssistant(Mind):
    archetype = ARCHETYPE_PERSONAL_ASSISTANT
    data_class = "protected"
    data_category = "conversations"

    def classify_tool(self, name: str) -> dict | None:
        return {
            "skill": "memory",
            "tool": name,
            "dataClass": "protected",
            "source": "memory:conversations",
            "category": "conversations",
        }

    def __init__(self, memory_dir: Path, bounds: dict, principal_aliases: dict[str, list[str]] | None = None):
        self.memory_dir = memory_dir
        self.bounds = bounds
        self.principal_aliases: dict[str, list[str]] = {
            k: list(v) for k, v in (principal_aliases or {}).items()
        }
        self.db = _connect(memory_dir / "agent_state.db")
        episodic.init_episodic_tables(self.db)
        notebook.init_notebook_tables(self.db)
        # #552: an agent's pre-shared-runtime notebook comes forward once, loudly if it cannot.
        self.legacy = legacy_import.import_legacy(memory_dir, self.db)
        for who_id, aliases in self.principal_aliases.items():
            episodic.adopt_legacy_actor_aliases(self.db, who_id, aliases)
        if notebook.should_rotate(memory_dir, self.db):
            # Tables a legacy import brought in are carried whole, or rotation would lose them again.
            schemas = legacy_import.table_sql(self.db, legacy_import.carried_tables(memory_dir))

            def init_fn(conn: sqlite3.Connection) -> None:
                episodic.init_episodic_tables(conn)
                for sql in schemas.values():
                    conn.execute(sql)

            try:
                self.db = notebook.rotate(memory_dir, self.db, init_fn=init_fn, carry_tables=tuple(schemas))
            except Exception as e:
                print(f"[mind] Error rotating notebook: {e}", flush=True)
                self.db = _connect(memory_dir / "agent_state.db")

    def fast_path(self, who, text):
        handled, reply = episodic.handle_turn_intent(self.db, user_id=who, text=text)
        return (reply or "") if handled else None

    def adopt_aliases(self, who, aliases):
        if isinstance(who, str) and who.startswith("user:") and aliases:
            self.principal_aliases[who] = [a for a in aliases if isinstance(a, str) and a.strip()]
        episodic.adopt_legacy_actor_aliases(self.db, who, aliases)

    def _session_scope(self, who: str, payload: dict) -> tuple[str, str, str | None]:
        if is_group_turn(payload):
            channel, room_id = group_room_key(payload)
            return episodic.get_or_create_group_session(self.db, channel=channel, room_id=room_id)
        if is_scheduled_payload(payload):
            sched_id, sched_name, channel_id = _schedule_meta(payload)
            session_id, clean_name = episodic.get_or_create_scheduled_session(
                self.db,
                user_id=who,
                schedule_id=sched_id,
                schedule_name=sched_name,
                channel_id=channel_id,
            )
            return who, session_id, clean_name
        session_id, name = episodic.get_or_create_active_session(self.db, user_id=who)
        return who, session_id, name

    def history(self, who, payload):
        session_user, session_id, name = self._session_scope(who, payload)
        return episodic.load_whiteboard(self.db, user_id=session_user, session_id=session_id, session_name=name, max_messages=self.bounds["max_messages"], max_chars=self.bounds["max_chars"])

    def set_aside(self, who, payload):
        # Only a person's own conversation: a group room or a schedule has one session, which /new does not reach either.
        if is_group_turn(payload) or is_scheduled_payload(payload):
            return None
        episodic.start_new_session(self.db, user_id=who)
        return f"{SET_ASIDE_NOTE} Say /sessions to find it again."

    def remember(self, who, payload, user_text, reply, surface, channel_id):
        session_user, session_id, _ = self._session_scope(who, payload)
        episodic.remember_turn(self.db, session_id=session_id, user_id=session_user, user_text=user_text, reply_text=reply, surface=surface, channel_id=channel_id)

    def tools(self):
        def recall(args: dict, who: str) -> str:
            query = str(args.get("query", ""))
            session_name = args.get("session_name")
            rows = episodic.recall_conversation(self.db, who, query, session_name)
            if len(rows) < 5:
                rows += notebook.search_volumes(
                    self.memory_dir,
                    self.db,
                    who,
                    query,
                    session_name=session_name,
                    limit=5 - len(rows),
                    aliases=self.principal_aliases.get(who, ()),
                )
            return json.dumps(rows)[:8000]

        return [(episodic.RECALL_TOOL_SPEC, recall)]

    def conversations(self, who, op, conversation, limit):
        limit = max(1, min(int(limit or 10), 50))
        if op == "list":
            return {"conversations": [{"id": s["id"], "name": s["name"], "is_active": s["is_active"], "turn_count": s["turn_count"]} for s in episodic.list_sessions(self.db, who, limit)]}
        # Only among this person's conversations.
        row = self.db.execute(
            "SELECT id, name FROM conversation_sessions WHERE user_id = ? AND (id = ? OR LOWER(name) = LOWER(?)) ORDER BY is_active DESC, updated_at DESC LIMIT 1",
            (who, conversation or "", conversation or ""),
        ).fetchone()
        if not row:
            return {"conversation": None, "turns": []}
        rows = self.db.execute(
            "SELECT role, content, surface, timestamp FROM conversation_turns WHERE session_id = ? ORDER BY id DESC LIMIT ?",
            (row[0], limit),
        ).fetchall()
        return {"conversation": {"id": row[0], "name": row[1] or "Unnamed"}, "turns": [{"role": r[0], "content": r[1], "channel": r[2], "at": r[3]} for r in reversed(rows)]}

    def close(self):
        try:
            self.db.execute("PRAGMA wal_checkpoint(TRUNCATE);")
        except Exception:
            pass
        self.db.close()


class TeamMember(Mind):
    archetype = ARCHETYPE_TEAM_MEMBER

    def __init__(self, memory_dir: Path, bounds: dict):
        self.memory_dir = memory_dir
        self.bounds = bounds
        self._dbs: dict[str, sqlite3.Connection] = {}
        self._project = "default-project"

    def _db(self, project: str) -> sqlite3.Connection:
        # `project_id` and `task_id` are caller-supplied input, not a verified scope (GAP-116): they separate work, they do not protect it.
        if project not in self._dbs:
            db = _connect(workspace.get_workspace_db_path(self.memory_dir, project))
            workspace.init_workspace_tables(db)
            self._dbs[project] = db
        return self._dbs[project]

    def _ids(self, payload: dict) -> tuple[str, str]:
        # The engine keeps different ids apart (a short hash of the original is part of the file name), so they pass as given,
        # bounded in length; sanitising them here would let `a/b` and `a_b` share a notebook.
        project = str(payload.get("project_id") or "default-project").strip()[:200] or "default-project"
        task = str(payload.get("task_id") or "default-task").strip()[:200] or "default-task"
        return project, task

    def history(self, who, payload):
        project, task = self._ids(payload)
        self._project = project  # the recall tool searches the project this turn is in, no other
        db = self._db(project)
        return workspace.load_task_whiteboard(db, project, task, max_messages=self.bounds["max_messages"], max_chars=self.bounds["max_chars"])

    def remember(self, who, payload, user_text, reply, surface, channel_id):
        project, task = self._ids(payload)
        db = self._db(project)
        workspace.create_or_update_task(db, project_id=project, task_id=task, title=user_text[:200])
        workspace.record_task_turn(db, project_id=project, task_id=task, role="user", content=user_text)
        effective_reply = episodic.NO_REPLY_SENTINEL if (user_text and episodic.is_silent_reply(reply)) else reply
        workspace.record_task_turn(db, project_id=project, task_id=task, role="assistant", content=effective_reply)

    def tools(self):
        def recall(args: dict, who: str) -> str:
            project = self._project
            rows = workspace.recall_task_memory(self._db(project), project, str(args.get("query", "")), args.get("task_id"))
            return json.dumps(rows)[:8000]

        return [(workspace.WORKSPACE_RECALL_TOOL_SPEC, recall)]

    def close(self):
        for db in self._dbs.values():
            try:
                db.execute("PRAGMA wal_checkpoint(TRUNCATE);")
            except Exception:
                pass
            db.close()


def bounds_of(memory: dict) -> dict:
    def bound(key: str, default: int, low: int, high: int) -> int:
        v = memory.get(key)
        return max(low, min(int(v), high)) if isinstance(v, int) and not isinstance(v, bool) else default

    return {
        "retention_days": bound("retentionDays", DEFAULT_RETENTION_DAYS, 1, 3650),
        "max_messages": bound("maxMessages", DEFAULT_MAX_MESSAGES, 1, 500),
        "max_chars": bound("maxChars", DEFAULT_MAX_CHARS, 500, 500000),
    }


def open_mind(
    memory: dict,
    memory_dir: Path,
    principal_aliases: dict[str, list[str]] | None = None,
) -> Mind:
    """Open memory by the archetype the factory's configuration names; an unknown one fails closed (nothing is opened)."""
    memory_dir.mkdir(parents=True, exist_ok=True)
    kind = canonical_archetype(str(memory.get("archetype", "")))
    bounds = bounds_of(memory)
    if kind in (ARCHETYPE_PERSONAL_ASSISTANT, ARCHETYPE_TEAM_MEMBER):
        merge.merge_pending(memory_dir)  # RT9: what jobs of the same team saved at the same time, before anything reads it
    if kind == ARCHETYPE_PERSONAL_ASSISTANT:
        return PersonalAssistant(memory_dir, bounds, principal_aliases=principal_aliases)
    if kind == ARCHETYPE_TEAM_MEMBER:
        mind = TeamMember(memory_dir, bounds)
        # A team member's memory is per-project workspaces, not one notebook, so nothing is imported; say so, loudly.
        legacy = legacy_import.find_legacy(memory_dir)
        if legacy:
            names = [p.name for p in legacy]
            print(f"[mind] ERROR: legacy notebook(s) {names} are not imported for a team-member agent; that memory is not available", file=sys.stderr, flush=True)
            mind.legacy = {"status": "not_imported", "files": [{"file": n, "status": "not_imported"} for n in names]}
        return mind
    if kind == ARCHETYPE_PURPOSE_BUILT:
        return PurposeBuilt(bounds)
    raise ValueError(f"unknown memory archetype {memory.get('archetype')!r}")
