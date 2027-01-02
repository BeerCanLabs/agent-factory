"""The runtime's only way out: the factory's own API and the gatekeeper-egress. Standard library only (no provider SDK, S1)."""
from __future__ import annotations

import http.client
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from typing import Any, Callable

# One model reply in a runtime turn. 2048 cut off tool calls whose arguments are a few KB (an SDLC hand-off re-emits the
# story and the review findings), so the call never ran.
MAX_OUTPUT_TOKENS = 8192


# The factory, the factory model API and the Discord route are the agent network's own services, reached directly. The
# container's HTTP(S)_PROXY points at the gatekeeper-egress for third-party hosts, which would refuse these.
_DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))


# RT3: how long a read from the factory is tried again while the control plane restarts, and the waits between tries.
RETRY_SECONDS = 300.0
RETRY_FIRST_WAIT = 0.5
RETRY_MAX_WAIT = 15.0
_RESTARTING = frozenset({502, 503, 504})
# RT3: set by the gatekeeper-egress on a refusal when nothing of the request was sent on.
NOT_SENT_HEADER = "x-factory-not-sent"
# What the gatekeeper-egress answers when a channel, or the factory behind it, was not there. Any other named refusal stands.
_CHANNEL_AWAY = frozenset({
    "upstream_unreachable", "upstream_timeout", "upstream_broken", "relay_unreachable", "relay_timeout", "buzz_exchange_error", "buzz_sign_failed",
})
# Discord remembers a nonce for "the past few minutes": a reply that may have arrived is not sent again after this.
DISCORD_NONCE_SECONDS = 120.0


class FactoryError(Exception):
    """`status` is the factory's answer, or 0 when there was none (`lost`: the connection failed). `not_sent`: the call went
    nowhere, because the connection was refused or the gatekeeper-egress says so."""

    def __init__(self, status: int, body: Any, lost: bool = False, not_sent: bool = False):
        super().__init__(f"factory answered {status}: {body}")
        self.status = status
        self.body = body
        self.lost = lost
        self.not_sent = not_sent

    @property
    def restarting(self) -> bool:
        """The factory was not there to answer, so asking again later may work."""
        return self.lost or self.status in _RESTARTING

    @property
    def channel_away(self) -> bool:
        """A post to a channel got no answer, so sending the same one again under its key may work."""
        named = self.body.get("error") if isinstance(self.body, dict) else None
        return self.not_sent or self.lost or (self.status in _RESTARTING and (named is None or named in _CHANNEL_AWAY))


def ride_through(call: Callable[[], Any], what: str, again: Callable[[FactoryError], bool] = lambda err: err.restarting) -> Any:
    """RT3: make a call that is safe to repeat, and repeat it while the factory is away, for `RETRY_SECONDS` at most.

    `again` says which failures may be repeated. A call that could post or bill twice is repeated only when nothing was sent,
    or when it carries a key that prevents that.
    """
    end = time.monotonic() + RETRY_SECONDS
    wait = RETRY_FIRST_WAIT
    said = False
    while True:
        try:
            return call()
        except FactoryError as err:
            pause = wait * random.uniform(0.5, 1.0)
            if not again(err) or time.monotonic() + pause > end:
                raise
            if not said:
                print(f"[runtime] the factory is not answering ({what}); trying again", file=sys.stderr)
                said = True
            time.sleep(pause)
            wait = min(wait * 2, RETRY_MAX_WAIT)


JOB_KEY = "factoryJob"


def with_job(payload: dict, said: object) -> dict:
    """The payload with the factory's word on whether it is a job. That word comes beside the payload, never in it: whoever
    wrote the payload may have put anything there."""
    own = {k: v for k, v in payload.items() if k != JOB_KEY}
    return {**own, JOB_KEY: True} if isinstance(said, dict) and said.get("job") is True else own


class Factory:
    def __init__(self, env: dict[str, str] | None = None):
        env = dict(os.environ if env is None else env)
        self.url = (env.get("FACTORY_URL") or "").rstrip("/")
        self.run_id = env.get("FACTORY_RUN_ID") or ""
        self.token = env.get("FACTORY_RUN_TOKEN") or ""
        self.model_base = (env.get("FACTORY_MODEL_BASE_URL") or "").rstrip("/")
        self.discord_base = (env.get("DISCORD_BASE_URL") or "").rstrip("/")
        self.buzz_base = (env.get("BUZZ_BASE_URL") or "").rstrip("/")
        self.model = env.get("FACTORY_MODEL") or ""
        self._stages: dict[str, str] = {}  # RT4: what the factory has not been told yet
        self._called_model = False

    def _origins(self) -> set[str]:
        out = set()
        for base in (self.url, self.model_base, self.discord_base, self.buzz_base):
            if base:
                parts = urllib.parse.urlsplit(base)
                out.add(f"{parts.scheme}://{parts.netloc}")
        return out

    def _call(self, method: str, url: str, body: Any = None, timeout: float = 300, key: str | None = None, work: str | None = None) -> Any:
        # The run token goes only to the factory, the factory model API and the gatekeeper-egress's Discord route, never to
        # any other host (a third party must not be able to act as this run).
        parts = urllib.parse.urlsplit(url)
        if f"{parts.scheme}://{parts.netloc}" not in self._origins():
            raise FactoryError(0, f"refusing to send the run token to {parts.netloc or url}")
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=data,
            method=method,
            headers={
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
                "User-Agent": "DiscordBot (https://github.com/BeerCanLabs/agent-factory, 1.0)",
                **({"Idempotency-Key": key} if key else {}),
                **({"X-Factory-Work": work} if work else {}),
            },
        )
        try:
            with _DIRECT.open(req, timeout=timeout) as resp:
                text = resp.read().decode("utf-8")
                return json.loads(text) if text else None
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", "replace")
            try:
                parsed: Any = json.loads(raw)
            except ValueError:
                parsed = raw
            raise FactoryError(err.code, parsed, not_sent=err.headers.get(NOT_SENT_HEADER) == "1") from None
        except (OSError, http.client.HTTPException) as err:  # refused, reset, timed out or cut short (URLError is an OSError)
            cause = getattr(err, "reason", None) or err
            # Refused before anything was written; every other failure may have come after the request arrived.
            raise FactoryError(0, f"no answer: {type(cause).__name__}", lost=True, not_sent=isinstance(cause, ConnectionRefusedError)) from None

    def config(self) -> dict:
        """The agent's configuration as the factory holds it now (soul, memory settings, adopted skills)."""
        return ride_through(lambda: self._call("GET", f"{self.url}/api/v1/runs/{self.run_id}/agent-config", timeout=30), "configuration")

    def input(self) -> dict:
        got = ride_through(lambda: self._call("GET", f"{self.url}/api/v1/runs/{self.run_id}/input", timeout=30), "input")
        payload = (got or {}).get("input")
        return with_job(payload if isinstance(payload, dict) else {"message": payload} if payload else {}, got)

    def complete(self, messages: list[dict], tools: list[dict] | None = None, background: bool = False) -> dict:
        """One model call through the factory model API (M1). The factory decides which model answers (M2); a call for a
        background task says so, because only the runtime knows it (the owner may have chosen a model for that work)."""
        body: dict[str, Any] = {"messages": messages, "max_tokens": MAX_OUTPUT_TOKENS}
        if self.model:
            body["model"] = self.model
        if tools:
            body["tools"] = tools
        if not self._called_model:
            self._called_model = True
            self._stages["firstModelCall"] = datetime.now(timezone.utc).isoformat()
        # RT3: only a call that went nowhere is made again. One that was cut off may be billed, so it is reported instead.
        work = "background" if background else None
        out = ride_through(lambda: self._call("POST", f"{self.model_base}/chat/completions", body, work=work), "model call", lambda err: err.not_sent)
        choice = out["choices"][0]
        message = dict(choice["message"])
        # Why the model stopped (stop | length | tool_calls | content_filter). The loop never resends this message dict
        # as-is, so the extra key stays on our side of the wire.
        reason = choice.get("finish_reason")
        if isinstance(reason, str) and reason:
            message["finish_reason"] = reason
        return message

    def reply_console(self, turn_id: str, content: str) -> None:
        # RT3: the key makes a repeat safe: the factory posts a reply once per key.
        key = uuid.uuid4().hex
        ride_through(lambda: self._call("POST", f"{self.url}/api/v1/runs/{self.run_id}/reply", {"turnId": turn_id, "content": content}, timeout=30, key=key), "reply")

    def reply_discord(self, channel_id: str, content: str) -> None:
        # Only through the gatekeeper-egress's Discord route (DISCORD_BASE_URL), never straight to discord.com.
        if not self.discord_base:
            raise FactoryError(0, "DISCORD_BASE_URL is not set: no Discord reply")
        if not channel_id.isdigit() or len(channel_id) > 32:
            raise FactoryError(0, "channel id is not a Discord id")
        # RT3: Discord posts one message per nonce, for as long as it remembers the nonce.
        body = {"content": content[:1900], "nonce": uuid.uuid4().hex[:25], "enforce_nonce": True}
        maybe_posted: float | None = None

        def again(err: FactoryError) -> bool:
            nonlocal maybe_posted
            if not err.channel_away:
                return False
            if not err.not_sent and maybe_posted is None:
                maybe_posted = time.monotonic()
            return maybe_posted is None or time.monotonic() - maybe_posted < DISCORD_NONCE_SECONDS

        ride_through(lambda: self._call("POST", f"{self.discord_base}/channels/{channel_id}/messages", body, timeout=30), "Discord reply", again)

    def reply_buzz(
        self,
        group_id: str,
        content: str,
        *,
        thread_id: str | None = None,
        reply_to: str | None = None,
        hop: int = 1,
        mentions: list[str] | None = None,
    ) -> None:
        # Only through the gatekeeper-egress's Buzz route (BUZZ_BASE_URL), never straight to the relay.
        if not self.buzz_base:
            raise FactoryError(0, "BUZZ_BASE_URL is not set: no Buzz reply")
        if not isinstance(group_id, str) or not re.fullmatch(r"[\w.'-]{1,128}", group_id):
            raise FactoryError(0, "channel id is not a Buzz group id")
        body: dict[str, Any] = {"groupId": group_id, "content": content[:16000], "hop": hop}
        if thread_id:
            body["threadId"] = thread_id
        if reply_to:
            body["replyTo"] = reply_to
        if mentions:
            body["mentions"] = mentions[:32]
        # RT3: with its time fixed, the same post is the same event with the same id each time, which the relay keeps once.
        body["createdAt"] = int(time.time())
        ride_through(lambda: self._call("POST", f"{self.buzz_base}/publish", body, timeout=30), "Buzz reply", lambda err: err.channel_away)

    def wake(self, agent: str, message: str, project: str | None = None) -> dict:
        """Start another agent on the run-token wake route. The factory refuses a target outside this agent's `wakeAgents`."""
        quote = urllib.parse.quote
        out = self._call(
            "POST",
            f"{self.url}/api/v1/runs/{quote(self.run_id, safe='')}/wake/{quote(agent, safe='')}",
            {"input": {"message": message}, **({"project_id": project} if project else {})},
            timeout=60,
        )
        return out if isinstance(out, dict) else {}

    def cancel_helper(self, helper_run_id: str) -> dict:
        """Stop a helper run this run started. The factory refuses any other run, and repeating it changes nothing."""
        quote = urllib.parse.quote
        url = f"{self.url}/api/v1/runs/{quote(self.run_id, safe='')}/subagents/runs/{quote(helper_run_id, safe='')}/cancel"
        out = ride_through(lambda: self._call("POST", url, {}, timeout=60), "cancelling a helper run")
        return out if isinstance(out, dict) else {}

    def handoff(self, to: str, summary: str) -> dict:
        """Ask the factory to hand this person's conversation to `to`. The factory enforces this agent's `handoffAgents` and ledgers it."""
        out = self._call("POST", f"{self.url}/api/v1/runs/{urllib.parse.quote(self.run_id, safe='')}/handoff", {"to": to, "summary": summary}, timeout=60)
        return out if isinstance(out, dict) else {}

    def handback(self) -> dict:
        """Ask the factory to return the conversation to the agent that handed it over. Only the current holder may."""
        out = self._call("POST", f"{self.url}/api/v1/runs/{urllib.parse.quote(self.run_id, safe='')}/handback", {}, timeout=60)
        return out if isinstance(out, dict) else {}

    def delegated(self, route: str, body: dict) -> dict:
        """#962: call a delegated operation route (`builder`, `skill-builder`) for this run's verified caller."""
        out = self._call("POST", f"{self.url}/api/v1/runs/{urllib.parse.quote(self.run_id, safe='')}/{route}", body, timeout=300)
        return out if isinstance(out, dict) else {"result": out}

    def next_message(self, wait_ms: int) -> dict | None:
        got = ride_through(lambda: self._call("GET", f"{self.url}/api/v1/runs/{self.run_id}/mailbox?timeout={wait_ms}", timeout=wait_ms / 1000 + 15), "messages")
        message = (got or {}).get("message")
        if isinstance(message, dict) and isinstance(message.get("payload"), dict):
            message = {**message, "payload": with_job(message["payload"], message)}
        return message

    def heartbeat(self, busy: bool = False) -> None:
        """`busy`: background work is running, so the factory keeps the run open past its idle window (bounded by the
        operator's run cap)."""
        stages = dict(self._stages)
        body: dict[str, Any] = {**({"busy": True} if busy else {}), **({"stages": stages} if stages else {})}
        try:
            self._call("POST", f"{self.url}/api/v1/runs/{self.run_id}/heartbeat", body, timeout=10)
            for k in stages:
                self._stages.pop(k, None)
        except Exception:
            pass

    def open_discord_dm(self, user_id: str) -> str:
        """Open (or reuse) a DM channel with this Discord user, only through gatekeeper-egress."""
        if not self.discord_base:
            raise FactoryError(0, "DISCORD_BASE_URL is not set: no Discord DM")
        if not user_id.isdigit() or not (15 <= len(user_id) <= 32):
            raise FactoryError(0, "user id is not a Discord id")
        out = self._call("POST", f"{self.discord_base}/users/@me/channels", {"recipient_id": user_id}, timeout=30)
        channel_id = str((out or {}).get("id") or "")
        if not channel_id.isdigit():
            raise FactoryError(0, "discord did not return a DM channel id")
        return channel_id

    def send_discord_dm(self, user_id: str, content: str) -> dict:
        """Send a proactive DM to a Discord user through gatekeeper-egress. Returns channel and message ids."""
        channel_id = self.open_discord_dm(user_id)
        body = self._call("POST", f"{self.discord_base}/channels/{channel_id}/messages", {"content": content[:1900]}, timeout=30)
        return {"channelId": channel_id, "messageId": str((body or {}).get("id") or "")}

    def send_console_dm(self, content: str, to: str | None = None) -> dict:
        """Send an unprompted DM to the verified caller (or the agent's owner) in their console conversation (#781)."""
        body: dict[str, Any] = {"content": content}
        if to:
            body["to"] = to
        out = self._call(
            "POST",
            f"{self.url}/api/v1/runs/{urllib.parse.quote(self.run_id, safe='')}/console-dm",
            body,
            timeout=60,
        )
        return out if isinstance(out, dict) else {}

    def send_buzz_dm(self, content: str, to: str | None = None, *, hop: int = 1) -> dict:
        """Send a 1:1 Buzz DM to the verified caller (or the agent's owner) through gatekeeper-egress (#777)."""
        if not self.buzz_base:
            raise FactoryError(0, "BUZZ_BASE_URL is not set: no Buzz DM")
        body: dict[str, Any] = {"content": content, "hop": hop}
        if to is not None:
            body["to"] = to
        out = self._call("POST", f"{self.buzz_base}/dm", body, timeout=30)
        return out if isinstance(out, dict) else {}

    def send_dm(self, content: str, surface: str | None = None, to: str | None = None, handoff_retry: bool = False) -> dict:
        """DM the run's verified caller (or the agent's owner) through the factory (#783). The factory picks the surface when none
        is named (the person's preferred DM), refuses any surface that does not declare `private_dm`, and records DM_SENT."""
        body: dict[str, Any] = {"content": content}
        if surface:
            body["surface"] = surface
        if to:
            body["to"] = to
        if handoff_retry:
            body["handoffRetry"] = True
        out = self._call("POST", f"{self.url}/api/v1/runs/{urllib.parse.quote(self.run_id, safe='')}/dm", body, timeout=60)
        return out if isinstance(out, dict) else {}

    def dm_surfaces(self, to: str | None = None) -> list[str]:
        """The surfaces this person can be DMed on right now (declared `private_dm` and reachable)."""
        suffix = f"?to={urllib.parse.quote(to, safe='')}" if to else ""
        out = self._call("GET", f"{self.url}/api/v1/runs/{urllib.parse.quote(self.run_id, safe='')}/dm-surfaces{suffix}", timeout=30)
        return [str(s.get("surface")) for s in (out or {}).get("surfaces", []) if isinstance(s, dict)]

    def get_preferred_dm(self, to: str | None = None) -> dict:
        """Read the person's saved preferred DM surface, factory default, and available DM options (#778)."""
        suffix = f"?to={urllib.parse.quote(to, safe='')}" if to else ""
        out = self._call("GET", f"{self.url}/api/v1/runs/{urllib.parse.quote(self.run_id, safe='')}/preferred-dm{suffix}", timeout=30)
        return out if isinstance(out, dict) else {}

    def set_preferred_dm(self, surface: str) -> dict:
        """Save the verified caller's preferred private DM surface on their principal record (#778)."""
        out = self._call(
            "PUT",
            f"{self.url}/api/v1/runs/{urllib.parse.quote(self.run_id, safe='')}/preferred-dm",
            {"surface": surface},
            timeout=30,
        )
        return out if isinstance(out, dict) else {}

    def privacy_settings(self) -> dict:
        """Read applied privacy settings and pending requests for this personal assistant (owner only, #784)."""
        out = self._call("GET", f"{self.url}/api/v1/runs/{urllib.parse.quote(self.run_id, safe='')}/privacy-settings", timeout=30)
        return out if isinstance(out, dict) else {}

    def privacy_request(self, action: str, **fields: Any) -> dict:
        """Submit a privacy loosening request (waiting in Approvals) or immediate tightening change (owner only, #784/#785/#787)."""
        body: dict[str, Any] = {"action": action, **{k: v for k, v in fields.items() if v is not None}}
        out = self._call(
            "POST",
            f"{self.url}/api/v1/runs/{urllib.parse.quote(self.run_id, safe='')}/privacy-requests",
            body,
            timeout=30,
        )
        return out if isinstance(out, dict) else {}
