"""Bring together what jobs of one team saved at the same time (Agent Factory RT9, AM6).

Two jobs that end together cannot both replace the saved notebook. The factory keeps both copies and never opens either
(AM5). At the next start it puts each copy that was not yet brought together in `$MEMORY_DIR/.mind-merge/<name>/`; the
agent, whose notebook it is, adds what its own notebook lacks and then removes the folder. That removal is how the
factory knows, and only once a notebook that holds the result is saved is the copy not offered again.

- Conversation and task turns, and rows of a skill's own tables, are added when no equal one is there.
- A record with a key that both changed (a task, a setting, a conversation's name) keeps the newer one.
- Any other file is added; one that differs is kept beside the current one, in `kept-copies/<name>/`.

Adding a copy twice changes nothing. A copy that cannot be read stays where it is and is reported.
"""
from __future__ import annotations

import shutil
import sqlite3
import sys
from pathlib import Path

from . import episodic, notebook, workspace
from .legacy_import import _columns, _has_table, _import_conversations, _q

MERGE_DIR = ".mind-merge"
KEPT_DIR = "kept-copies"
# The notebook's own bookkeeping, and what `_conversations` and `_task_turns` bring together with the full-text index.
_OWN = frozenset({"conversation_turns", "workspace_turns", "notebook_meta"})


def _tables(conn: sqlite3.Connection) -> list[tuple[str, str]]:
    """The ordinary tables: not SQLite's, not a full-text table, not one that stores a full-text table's data."""
    rows = conn.execute("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL").fetchall()
    virtual = [n for n, sql in rows if sql.upper().startswith("CREATE VIRTUAL TABLE")]
    return [(n, sql) for n, sql in rows if n not in virtual and not any(n.startswith(v + "_") for v in virtual)]


def _conversations(src: sqlite3.Connection, dst: sqlite3.Connection) -> int:
    return _import_conversations(src, dst)[1]


def _task_turns(src: sqlite3.Connection, dst: sqlite3.Connection) -> int:
    if not _has_table(src, "workspace_turns"):
        return 0
    added = 0
    for row in src.execute("SELECT project_id, task_id, role, content, metadata, timestamp FROM workspace_turns ORDER BY id").fetchall():
        project, task, role, content, _, at = row
        if dst.execute(
            "SELECT 1 FROM workspace_turns WHERE project_id = ? AND task_id = ? AND role = ? AND timestamp = ? AND content = ? LIMIT 1",
            (project, task, role, at, content),
        ).fetchone():
            continue
        cur = dst.execute("INSERT INTO workspace_turns (project_id, task_id, role, content, metadata, timestamp) VALUES (?, ?, ?, ?, ?, ?)", row)
        dst.execute("INSERT INTO workspace_fts (content, turn_id, project_id, task_id) VALUES (?, ?, ?, ?)", (content, str(cur.lastrowid), project, task))
        added += 1
    return added


def _rows(src: sqlite3.Connection, dst: sqlite3.Connection, table: str, sql: str) -> int:
    if not _has_table(dst, table):
        dst.execute(sql)
    info = src.execute(f"PRAGMA table_info({_q(table)})").fetchall()
    here = set(_columns(dst, table))
    cols = [c[1] for c in info if c[1] in here]
    keys = [c[1] for c in sorted(info, key=lambda c: c[5]) if c[5]]
    # A row number SQLite gave is no key: two copies give the same number to different rows.
    if len(keys) == 1 and next(c[2] for c in info if c[1] == keys[0]).upper() == "INTEGER":
        cols = [c for c in cols if c != keys[0]]
        keys = []
    if not cols:
        return 0
    names = ", ".join(_q(c) for c in cols)
    insert = f"INSERT INTO {_q(table)} ({names}) VALUES ({', '.join('?' for _ in cols)})"
    same = " AND ".join(f"{_q(c)} IS ?" for c in (keys or cols))
    changed = 0
    for row in src.execute(f"SELECT {names} FROM {_q(table)}").fetchall():
        value = dict(zip(cols, row))
        where = [value[k] for k in (keys or cols)]
        there = dst.execute(f"SELECT {names} FROM {_q(table)} WHERE {same}", where).fetchone()
        if there is None:
            dst.execute(insert, row)
            changed += 1
        elif keys and "updated_at" in value and (value["updated_at"] or "") > (dict(zip(cols, there))["updated_at"] or ""):
            dst.execute(f"UPDATE {_q(table)} SET {', '.join(f'{_q(c)} = ?' for c in cols)} WHERE {same}", [*row, *where])
            changed += 1
    return changed


def _merge_database(copy: Path, into: Path, init) -> int:
    src = sqlite3.connect(f"{copy.resolve().as_uri()}?mode=ro", uri=True)
    dst = sqlite3.connect(str(into))
    try:
        dst.execute("PRAGMA busy_timeout = 5000;")
        init(dst)
        dst.commit()
        try:
            # Rows first: turns name the conversation or task they belong to.
            added = sum(_rows(src, dst, name, sql) for name, sql in _tables(src) if name not in _OWN)
            added += _conversations(src, dst) + _task_turns(src, dst)
            dst.commit()
        except Exception:
            dst.rollback()
            raise
        return added
    finally:
        src.close()
        dst.close()


def _init_notebook(conn: sqlite3.Connection) -> None:
    episodic.init_episodic_tables(conn)
    notebook.init_notebook_tables(conn)


def _merge_copy(memory_dir: Path, copy: Path) -> int:
    added = 0
    for path in sorted(p for p in copy.rglob("*") if p.is_file()):
        rel = path.relative_to(copy)
        into = memory_dir / rel
        if str(rel) == notebook.NOTEBOOK_FILE:
            added += _merge_database(path, into, _init_notebook)
        elif len(rel.parts) == 1 and rel.name.startswith("workspace_") and rel.suffix == ".db":
            added += _merge_database(path, into, workspace.init_workspace_tables)
        elif rel.name.endswith(("-wal", "-shm", "-journal")):
            continue
        else:
            if into.exists():
                if into.is_file() and into.read_bytes() == path.read_bytes():
                    continue
                into = memory_dir / KEPT_DIR / copy.name / rel
            into.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, into)
            added += 1
    return added


def merge_pending(memory_dir: Path) -> int:
    """Merge every copy waiting to be. Returns how many were."""
    waiting = memory_dir / MERGE_DIR
    done = 0
    for copy in sorted(p for p in waiting.iterdir() if p.is_dir()) if waiting.is_dir() else []:
        try:
            added = _merge_copy(memory_dir, copy)
        except Exception as err:  # loud, and offered again at the next start: the copy in the store is untouched
            print(f"[mind] ERROR: a copy of this memory could not be brought together ({type(err).__name__}: {err}); it is kept", file=sys.stderr, flush=True)
            continue
        shutil.rmtree(copy)
        done += 1
        print(f"[mind] brought together a copy saved at the same time as another: {added} change(s).", flush=True)
    return done
