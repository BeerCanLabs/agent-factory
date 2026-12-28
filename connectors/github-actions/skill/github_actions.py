"""GitHub Actions skill: start an approved CI job and read its result, log and output files.

Every call goes through the factory gatekeeper-egress's `github` route with the run token only; the agent never holds the
GitHub token. An admin approves the jobs (repository, workflow file, ref) and the gatekeeper-egress refuses the rest.
"""

from __future__ import annotations

import io
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
import zlib

TIMEOUT = 130
MAX_ANSWER_BYTES = 9 * 1024 * 1024
MAX_TEXT_CHARS = 12_000
MAX_FILES = 200
MAX_WAIT_SECONDS = 60
POLL_SECONDS = 10

_REPOSITORY = re.compile(r"^[A-Za-z0-9-]+/(?!\.{1,2}$)[A-Za-z0-9._-]+$")
_WORKFLOW = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9._-]*\.ya?ml$")
_TIME = re.compile(r"^\ufeff?\d{4}-\d\d-\d\dT[\d:.]+Z ?")
_DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))

_REFUSALS = {
    "ci_job_not_approved": "An admin has not approved this repository, workflow and ref for this agent. Ask an admin; do not try another way.",
    "route_not_allowed": "This agent is not granted the github route.",
    "action_not_declared": "This call is not one of this agent's approved actions.",
    "download_too_large": "The file is larger than the factory lets an agent download.",
}


class CallFailed(Exception):
    def __init__(self, error: str, message: str = "", status: int | None = None):
        super().__init__(message or error)
        self.error, self.message, self.status = error, message, status


def _call(path: str, method: str = "GET", body: dict | None = None) -> tuple[int, bytes, dict]:
    base = (os.environ.get("GITHUB_BASE_URL") or "").rstrip("/")
    token = (os.environ.get("FACTORY_RUN_TOKEN") or "").strip()
    if not base or not token:
        raise CallFailed("github_not_configured", "GITHUB_BASE_URL and FACTORY_RUN_TOKEN must be set.")
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "User-Agent": "factory-github-actions"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode(), headers=headers, method=method)
    try:
        with _DIRECT.open(req, timeout=TIMEOUT) as resp:
            data = resp.read(MAX_ANSWER_BYTES + 1)
            if len(data) > MAX_ANSWER_BYTES:
                raise CallFailed("download_too_large", _REFUSALS["download_too_large"])
            return resp.status, data, {k.lower(): v for k, v in resp.headers.items()}
    except urllib.error.HTTPError as err:
        try:
            said = json.loads(err.read(20_000).decode("utf-8", "replace"))
        except ValueError:
            said = {}
        said = said if isinstance(said, dict) else {}
        error = str(said.get("error") or f"http_{err.code}")
        raise CallFailed(error, _REFUSALS.get(error) or str(said.get("message") or "")[:500], err.code) from None
    except (urllib.error.URLError, OSError) as err:
        raise CallFailed("github_unreachable", str(err)[:200]) from None


def _json(path: str) -> dict:
    data = _call(path)[1]
    try:
        value = json.loads(data)
    except ValueError:
        value = None
    if not isinstance(value, dict):
        raise CallFailed("unreadable_answer")
    return value


def _repo(args: dict) -> str:
    repository = str(args.get("repository") or "")
    if not _REPOSITORY.match(repository):
        raise CallFailed("bad_repository", "Give the repository as owner/name.")
    return f"/repos/{repository}/actions"


def _id(args: dict, name: str) -> int:
    value = str(args.get(name) or "")
    if not re.fullmatch(r"\d{1,20}", value):
        raise CallFailed(f"bad_{name}", f"{name} must be a number from an earlier answer.")
    return int(value)


def _summary(run: dict) -> dict:
    """`passed` is true only for a finished job GitHub calls a success; every other ending is named as it is."""
    done = run.get("status") == "completed"
    result = str(run.get("conclusion") or "unknown") if done else "not_finished"
    return {
        "runId": run.get("id"), "workflow": run.get("name"), "branch": run.get("head_branch"), "commit": run.get("head_sha"), "event": run.get("event"),
        "status": run.get("status"), "result": result, "finished": done, "passed": done and result == "success", "url": run.get("html_url"),
    }


def start_ci_job(args: dict) -> dict:
    root = _repo(args)
    workflow, ref, inputs = str(args.get("workflow") or ""), args.get("ref"), args.get("inputs") or {}
    if not _WORKFLOW.match(workflow):
        raise CallFailed("bad_workflow", "Give the workflow's file name, such as test.yml.")
    if not isinstance(ref, str) or not ref or not isinstance(inputs, dict):
        raise CallFailed("bad_request", "Give the approved ref, and inputs as names and values.")
    data = _call(f"{root}/workflows/{workflow}/dispatches", "POST", {"ref": ref, "inputs": inputs})[1]
    try:
        run_id = json.loads(data).get("workflow_run_id") if data else None
    except (ValueError, AttributeError):
        run_id = None
    if not isinstance(run_id, int):
        # Never a guess from the list: another run could have started in the same moment.
        return {"ok": True, "started": True, "runId": None, "message": "The job was started, but GitHub did not name its run, so its result cannot be told apart from others. Do not start it again; say so in your answer."}
    return {"ok": True, "started": True, "runId": run_id, "message": "Started, not finished. Read the result with get_ci_job."}


def list_ci_jobs(args: dict) -> dict:
    query = {"per_page": "20"}
    if args.get("branch"):
        query["branch"] = str(args["branch"])
    runs = _json(f"{_repo(args)}/runs?{urllib.parse.urlencode(query)}").get("workflow_runs") or []
    return {"ok": True, "runs": [_summary(r) for r in runs[:20]]}


def get_ci_job(args: dict) -> dict:
    root, run_id = _repo(args), _id(args, "runId")
    try:
        wait = min(max(int(args.get("waitSeconds") or 0), 0), MAX_WAIT_SECONDS)
    except (TypeError, ValueError):
        wait = 0
    until = time.monotonic() + wait
    run = _json(f"{root}/runs/{run_id}")
    while run.get("status") != "completed" and time.monotonic() < until:
        time.sleep(min(POLL_SECONDS, max(until - time.monotonic(), 0)))
        run = _json(f"{root}/runs/{run_id}")
    listed = _json(f"{root}/runs/{run_id}/jobs?per_page=100")
    jobs = [
        {
            "jobId": j.get("id"), "name": j.get("name"), "status": j.get("status"), "result": j.get("conclusion"),
            "failedSteps": [s.get("name") for s in j.get("steps") or [] if s.get("conclusion") in ("failure", "timed_out", "cancelled")],
        }
        for j in listed.get("jobs") or []
    ]
    return {"ok": True, **_summary(run), "jobs": jobs, "jobCount": listed.get("total_count", len(jobs))}


def read_ci_log(args: dict) -> dict:
    data, headers = _call(f"{_repo(args)}/jobs/{_id(args, 'jobId')}/logs")[1:]
    lines = [_TIME.sub("", line) for line in data.decode("utf-8", "replace").splitlines()]
    errors = [line.replace("##[error]", "", 1)[:500] for line in lines if line.startswith("##[error]")][-30:]
    text = "\n".join(lines)
    return {"ok": True, "errors": errors, "end": text[-MAX_TEXT_CHARS:], "shortened": len(text) > MAX_TEXT_CHARS or headers.get("x-factory-truncated") == "1"}


def list_ci_output(args: dict) -> dict:
    found = _json(f"{_repo(args)}/runs/{_id(args, 'runId')}/artifacts?per_page=100").get("artifacts") or []
    return {"ok": True, "outputs": [{"outputId": a.get("id"), "name": a.get("name"), "bytes": a.get("size_in_bytes"), "expired": a.get("expired")} for a in found]}


def read_ci_output(args: dict) -> dict:
    data = _call(f"{_repo(args)}/artifacts/{_id(args, 'outputId')}/zip")[1]
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            files = [i for i in archive.infolist() if not i.is_dir()]
            wanted = args.get("file")
            if not wanted:
                return {"ok": True, "files": [{"file": i.filename, "bytes": i.file_size} for i in files[:MAX_FILES]], "fileCount": len(files)}
            entry = next((i for i in files if i.filename == wanted), None)
            if entry is None:
                raise CallFailed("file_not_found", "Call this without file to list the files.")
            # Only the part that is shown is unpacked, whatever size the file claims.
            with archive.open(entry) as f:
                part = f.read(MAX_TEXT_CHARS * 4 + 1)
    except (zipfile.BadZipFile, zlib.error, RuntimeError, NotImplementedError, EOFError, OSError):
        raise CallFailed("unreadable_output") from None
    if b"\0" in part:
        return {"ok": True, "file": entry.filename, "bytes": entry.file_size, "text": None, "message": "This file is not text."}
    text = part.decode("utf-8", "replace")
    return {"ok": True, "file": entry.filename, "bytes": entry.file_size, "text": text[:MAX_TEXT_CHARS], "shortened": len(text) > MAX_TEXT_CHARS or entry.file_size > len(part)}


def _handler(fn):
    def handler(arguments: dict | None = None, context: dict | None = None) -> str:
        args = arguments or {}
        if (context or {}).get("dryRun") or args.get("dryRun"):
            return json.dumps({"ok": True, "dryRun": True, "tool": fn.__name__})
        try:
            return json.dumps(fn(args), ensure_ascii=False)
        except CallFailed as err:
            return json.dumps({"ok": False, "error": err.error, **({"message": err.message} if err.message else {}), **({"status": err.status} if err.status else {})})

    return handler


_TEXT = {"type": "string"}
_NUMBER = {"type": "integer"}
_REPO = {"type": "string", "description": "owner/name"}


def _tool(fn, description: str, properties: dict, required: list[str]) -> dict:
    return {
        "name": fn.__name__,
        "description": description,
        "parameters": {"type": "object", "properties": {"repository": _REPO, **properties, "dryRun": {"type": "boolean"}}, "required": ["repository", *required]},
        "handler": _handler(fn),
    }


def tools() -> list[dict]:
    return [
        _tool(start_ci_job, "Start a CI job an admin approved. Returns the run's id, not its result.", {"workflow": {"type": "string", "description": "The workflow's file name, such as test.yml"}, "ref": {"type": "string", "description": "The approved branch or tag the workflow is taken from"}, "inputs": {"type": "object", "description": "The workflow's own inputs, such as the branch to test"}}, ["workflow", "ref"]),
        _tool(list_ci_jobs, "List recent CI runs of a repository, or of one branch (a pull request's checks included).", {"branch": _TEXT}, []),
        _tool(get_ci_job, "Read a CI run's result. It passed only when `passed` is true; report any other result as it is.", {"runId": _NUMBER, "waitSeconds": {"type": "integer", "description": f"Wait up to this long for it to finish (at most {MAX_WAIT_SECONDS})"}}, ["runId"]),
        _tool(read_ci_log, "Read the errors and the end of one job's log. Take jobId from get_ci_job.", {"jobId": _NUMBER}, ["jobId"]),
        _tool(list_ci_output, "List the output files a CI run kept.", {"runId": _NUMBER}, ["runId"]),
        _tool(read_ci_output, "List the files in one output, or read one text file from it.", {"outputId": _NUMBER, "file": _TEXT}, ["outputId"]),
    ]
