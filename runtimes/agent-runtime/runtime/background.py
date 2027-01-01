"""Background work (Dale, 2026-12-09): an agent hands substantive work to a background task so the chat stays natural.

The model gets `start_background_task` on an ordinary conversational turn. It answers the person at once ("on it"), and
the task runs on a worker thread in the same run: the same run token, so the same policy, roles, gatekeeper egress and
budget (every model call is still the run's, ledgered and budget-checked by the factory); the same payload (caller,
room, replyTo), so the same privacy gate, and a personal assistant's protected data still never goes to a group. When
it finishes, its answer is posted to the conversation the request came from.

New messages never interrupt or cancel running work: the run keeps reading its mailbox while tasks run, so the agent can
say it is still working on X, take another request (another task, or queued when the cap is reached), or answer a quick
question. A task cannot start tasks. At most `maxConcurrent` run at once and `maxQueued` wait; beyond that the tool
refuses and the agent says so.

Configuration (`backgroundTasks` in the agent configuration): `{"enabled": false}` turns it off; `maxConcurrent` 1-4
(default 2); `maxQueued` 0-8 (default 3).
"""
from __future__ import annotations

import json
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Callable

START_TOOL_NAME = "start_background_task"
STATUS_TOOL_NAME = "background_tasks"
TOOL_NAMES = frozenset({START_TOOL_NAME, STATUS_TOOL_NAME})

DEFAULT_MAX_CONCURRENT = 2
DEFAULT_MAX_QUEUED = 3
# A background task gets more model rounds than a chat turn (the loop's MAX_ROUNDS), its own budget of steps. A run that is
# itself a job has JOB_MAX_ROUNDS.
BACKGROUND_MAX_ROUNDS = 12
MAX_TASK_CHARS = 8000
MAX_SUMMARY_CHARS = 120
# How long the run waits at its end for tasks still running before it reports (the threads die with the process).
FINAL_WAIT_SECONDS = 15 * 60

GUIDANCE = (
    "Background work: if answering needs more than a quick reply (several tool calls, searching or listing many "
    "records, building a list or document, research, anything likely to take more than a few seconds), call "
    f"{START_TOOL_NAME} with the full task and a short summary, then reply in one or two sentences that you are on it. "
    "Its result is posted to this conversation when it is done, so do not do the work in this turn and do not promise "
    "a time. Answer quick questions and small talk directly. New messages never stop running work: if asked about "
    f"work in progress, call {STATUS_TOOL_NAME} and say what is still running."
)

# A task's message is the task itself, marked, so the conversation's history reads naturally; the guidance is system text.
TASK_PREFIX = "[background task] "
TASK_GUIDANCE = (
    "You are doing background work the person asked for earlier in this conversation; they were told you are on it. "
    "Do the work now with your tools and finish with the complete answer for them: it is posted to the conversation "
    "as your reply. Do not say you will do it later."
)

START_TOOL_SPEC = {
    "name": START_TOOL_NAME,
    "description": (
        "Start substantive work in the background so the conversation stays responsive. The task runs with your same "
        "tools and permissions, and its answer is posted to this conversation when it finishes. Use it for anything "
        "beyond a quick answer. Reply briefly that you are on it after calling it."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "task": {"type": "string", "description": "The complete task: what to do and what to answer, with every detail from the request that the work needs."},
            "summary": {"type": "string", "description": "A few words naming the work, for status (e.g. 'Top 50 list swap')."},
        },
        "required": ["task"],
    },
}

STATUS_TOOL_SPEC = {
    "name": STATUS_TOOL_NAME,
    "description": "List the background work you are doing for this person in this conversation: what is running, waiting, or done recently.",
    "parameters": {"type": "object", "properties": {}},
}


def _int_in(value: object, lo: int, hi: int, default: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        return default
    return max(lo, min(hi, value))


def settings_of(config: object) -> dict:
    raw = config.get("backgroundTasks") if isinstance(config, dict) else None
    raw = raw if isinstance(raw, dict) else {}
    return {
        "enabled": raw.get("enabled") is not False,
        "maxConcurrent": _int_in(raw.get("maxConcurrent"), 1, 4, DEFAULT_MAX_CONCURRENT),
        "maxQueued": _int_in(raw.get("maxQueued"), 0, 8, DEFAULT_MAX_QUEUED),
    }


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _conversation_key(payload: dict) -> tuple[str, str, str]:
    caller = payload.get("caller") if isinstance(payload.get("caller"), dict) else {}
    to = payload.get("replyTo") if isinstance(payload.get("replyTo"), dict) else {}
    return (str(caller.get("actor") or ""), str(to.get("channel") or ""), str(to.get("channelId") or payload.get("turnId") or ""))


class BackgroundTasks:
    """The run's background tasks. `run_task(payload)` does the work and returns the reply; `deliver(payload, reply)`
    posts it where the request came from."""

    def __init__(
        self,
        run_task: Callable[[dict], str],
        deliver: Callable[[dict, str], Any],
        max_concurrent: int = DEFAULT_MAX_CONCURRENT,
        max_queued: int = DEFAULT_MAX_QUEUED,
        log: Callable[[str], None] = lambda m: None,
    ):
        self._run_task = run_task
        self._deliver = deliver
        self.max_concurrent = max_concurrent
        self.max_queued = max_queued
        self._log = log
        self._lock = threading.Lock()
        self._idle = threading.Condition(self._lock)
        self._tasks: dict[str, dict] = {}
        self._waiting: list[str] = []
        self._held: list[str] = []  # started on the turn still being answered: launched once its reply is out
        self._running = 0

    # -- what the model may do ------------------------------------------------------------------------------------
    @staticmethod
    def offered_for(payload: dict) -> bool:
        """Only an ordinary conversational turn a person sent, with somewhere to post the result, may start one. A task
        never starts tasks; helper, smoke, scheduled and factory-built turns, and voice calls, do not."""
        if not isinstance(payload, dict) or payload.get("backgroundTask"):
            return False
        if payload.get("factoryKind") or payload.get("subagent"):
            return False
        if payload.get("source") in ("schedule", "cron", "queue", "event") or payload.get("scheduleId"):
            return False
        caller = payload.get("caller") if isinstance(payload.get("caller"), dict) else {}
        if not caller.get("actor"):
            return False
        if str(caller.get("channel") or "").lower() == "voice":
            return False
        to = payload.get("replyTo") if isinstance(payload.get("replyTo"), dict) else {}
        if to.get("dm") is True:
            return True
        ch = to.get("channel")
        if ch == "console":
            return bool(payload.get("turnId"))
        return ch in ("discord", "buzz") and bool(to.get("channelId"))

    def call(self, name: str, raw_args: str, payload: dict) -> str:
        try:
            args = json.loads(raw_args) if raw_args else {}
        except ValueError:
            args = None
        if not isinstance(args, dict):
            return json.dumps({"error": "arguments must be an object"})
        if name == STATUS_TOOL_NAME:
            return json.dumps({"tasks": self.list_for(payload)})
        task = args.get("task")
        if not isinstance(task, str) or not task.strip():
            return json.dumps({"error": "task is required"})
        if len(task.strip()) > MAX_TASK_CHARS:
            return json.dumps({"error": f"task_too_long: the task is {len(task.strip())} characters; the limit is {MAX_TASK_CHARS}. Nothing was started."})
        summary = args.get("summary")
        summary = summary.strip()[:MAX_SUMMARY_CHARS] if isinstance(summary, str) and summary.strip() else task.strip()[:MAX_SUMMARY_CHARS]
        return json.dumps(self.start(payload, task.strip(), summary))

    # -- the work -------------------------------------------------------------------------------------------------
    def start(self, payload: dict, task: str, summary: str) -> dict:
        with self._lock:
            if self._running + len(self._waiting) + len(self._held) >= self.max_concurrent + self.max_queued:
                return {
                    "error": "busy",
                    "message": f"{self._running} background tasks are running and {len(self._waiting)} are waiting; tell the person you will take this one when one finishes, and ask them to send it again then.",
                }
            tid = f"bg-{uuid.uuid4().hex[:8]}"
            child = {**payload, "message": f"{TASK_PREFIX}{task}", "backgroundTask": {"id": tid, "summary": summary}}
            for k in ("content", "text", "raw_input"):
                child.pop(k, None)
            rec = {"id": tid, "summary": summary, "state": "waiting", "queuedAt": _now(), "_t0": time.time(), "_payload": child, "_key": _conversation_key(payload)}
            self._tasks[tid] = rec
            self._held.append(tid)
            queued = self._running + len(self._waiting) + len(self._held) > self.max_concurrent
            return {"ok": True, "taskId": tid, "state": "waiting" if queued else "starting", "summary": summary}

    def release(self) -> None:
        """Called once the turn that started tasks has delivered its reply, so the person hears "on it" before the result."""
        with self._lock:
            held, self._held = self._held, []
            for tid in held:
                rec = self._tasks.get(tid)
                if not rec:
                    continue
                if self._running < self.max_concurrent:
                    self._launch(rec)
                else:
                    self._waiting.append(tid)
                self._log(f"background task {tid} {rec['state']}")

    def _launch(self, rec: dict) -> None:  # with self._lock held
        rec["state"] = "running"
        rec["startedAt"] = _now()
        self._running += 1
        threading.Thread(target=self._work, args=(rec,), name=f"background-{rec['id']}", daemon=True).start()

    def _work(self, rec: dict) -> None:
        payload = rec["_payload"]
        outcome = "succeeded"
        try:
            reply = self._run_task(payload)
        except Exception as err:  # the person is told; the run goes on
            outcome = "failed"
            rec["error"] = type(err).__name__
            reply = f"I couldn't finish the background work on \"{rec['summary']}\". Please ask me again."
        try:
            delivered = bool(self._deliver(payload, reply))
        except Exception as err:
            delivered = False
            rec["deliveryError"] = type(err).__name__
        with self._lock:
            rec["state"] = outcome
            rec["delivered"] = delivered
            rec["endedAt"] = _now()
            rec["seconds"] = round(time.time() - rec["_t0"], 1)
            self._running -= 1
            while self._waiting and self._running < self.max_concurrent:
                nxt = self._tasks.get(self._waiting.pop(0))
                if nxt:
                    self._launch(nxt)
            self._idle.notify_all()
        self._log(f"background task {rec['id']} {outcome}")

    # -- status ---------------------------------------------------------------------------------------------------
    def busy(self) -> bool:
        with self._lock:
            return self._running > 0 or bool(self._waiting) or bool(self._held)

    def list_for(self, payload: dict) -> list[dict]:
        """Only this person's tasks in this conversation: another person's work is not theirs to see."""
        key = _conversation_key(payload)
        with self._lock:
            return [self._public(r) for r in self._tasks.values() if r["_key"] == key][-10:]

    def wait(self, timeout: float) -> bool:
        """Waits until nothing runs or waits (True) or the timeout passes (False)."""
        end = time.time() + timeout
        with self._lock:
            while self._running > 0 or self._waiting or self._held:
                left = end - time.time()
                if left <= 0:
                    return False
                self._idle.wait(left)
            return True

    def report(self) -> list[dict]:
        """For the run result: what each task was and how it ended, never its content."""
        with self._lock:
            return [{k: v for k, v in self._public(r).items() if k != "elapsedSeconds"} for r in self._tasks.values()][:50]

    @staticmethod
    def _public(rec: dict) -> dict:
        out = {k: v for k, v in rec.items() if not k.startswith("_")}
        if rec["state"] in ("running", "waiting"):
            out["elapsedSeconds"] = round(time.time() - rec["_t0"], 1)
        return out


class SerializedMind:
    """The run's memory, shared by the conversation and its background tasks: one call at a time. Model and skill calls
    still run in parallel; only memory reads and writes take turns. `isinstance` sees the wrapped archetype."""

    def __init__(self, inner: Any, lock: threading.RLock | None = None):
        object.__setattr__(self, "_inner", inner)
        object.__setattr__(self, "_mind_lock", lock or threading.RLock())

    @property  # type: ignore[misc]
    def __class__(self):  # noqa: D401 - isinstance(mind, PersonalAssistant) keeps working
        return type(object.__getattribute__(self, "_inner"))

    def _locked(self, fn):
        lock = object.__getattribute__(self, "_mind_lock")

        def call(*a, **k):
            with lock:
                return fn(*a, **k)

        return call

    def __getattr__(self, name: str):
        inner = object.__getattribute__(self, "_inner")
        attr = getattr(inner, name)
        if name == "tools" and callable(attr):
            locked_tools = self._locked(attr)
            return lambda *a, **k: [(spec, self._locked(fn)) for spec, fn in locked_tools(*a, **k)]
        return self._locked(attr) if callable(attr) else attr

    def __setattr__(self, name: str, value: Any) -> None:
        setattr(object.__getattribute__(self, "_inner"), name, value)
