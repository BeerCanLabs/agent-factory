from __future__ import annotations

import json
import os
import urllib.error
import urllib.request


_ORIGINAL_URLOPEN = urllib.request.urlopen
_DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _urlopen(req: urllib.request.Request, timeout: float):
    if urllib.request.urlopen is not _ORIGINAL_URLOPEN:
        return urllib.request.urlopen(req, timeout=timeout)
    return _DIRECT.open(req, timeout=timeout)


class SkillBuilderClient:
    """POST /api/v1/runs/:id/skill-builder. The caller on the run is the authority."""

    def __init__(self, base_url: str | None = None, run_id: str | None = None, token: str | None = None):
        self.base_url = (base_url if base_url is not None else os.environ.get("FACTORY_URL", "")).rstrip("/")
        self.run_id = run_id if run_id is not None else os.environ.get("FACTORY_RUN_ID", "")
        self.token = token if token is not None else os.environ.get("FACTORY_RUN_TOKEN", "")

    def call(self, body: dict) -> dict:
        if not self.base_url or not self.run_id or not self.token:
            return {"ok": False, "error": "factory_unconfigured", "message": "FACTORY_URL, FACTORY_RUN_ID, or FACTORY_RUN_TOKEN is unset"}
        url = f"{self.base_url}/api/v1/runs/{self.run_id}/skill-builder"
        req = urllib.request.Request(
            url,
            data=json.dumps(body).encode("utf-8"),
            method="POST",
            headers={"content-type": "application/json", "authorization": f"Bearer {self.token}"},
        )
        try:
            with _urlopen(req, timeout=60) as res:
                raw = res.read().decode("utf-8")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8")
            try:
                parsed = json.loads(raw) if raw else {}
            except json.JSONDecodeError:
                parsed = {}
            if "error" not in parsed:
                parsed["error"] = f"http_{err.code}"
            parsed["status"] = err.code
            parsed.setdefault("ok", False)
            return parsed
        except urllib.error.URLError as err:
            return {"ok": False, "error": "network_error", "message": str(err.reason)}

    def search_catalog(self, query: str, capability: str | None = None) -> dict:
        body: dict = {"op": "search_catalog", "query": query}
        if capability:
            body["capability"] = capability
        return self.call(body)

    def validate_package(self, package: bytes) -> dict:
        import base64

        return self.call({"op": "validate_package", "packageBase64": base64.b64encode(package).decode("ascii")})

    def register_package(self, package: bytes) -> dict:
        import base64

        return self.call({"op": "register_package", "packageBase64": base64.b64encode(package).decode("ascii")})

    def attach_skill(self, agent_id: str, skill_id: str, version: str) -> dict:
        return self.call({"op": "attach_skill", "agentId": agent_id, "skillId": skill_id, "version": version})

    def list_systems(self) -> dict:
        return self.call({"op": "list_systems"})

    def discover_external(self, url: str) -> dict:
        return self.call({"op": "discover_external", "url": url})

    def propose_system(self, domain: str) -> dict:
        return self.call({
            "op": "propose_system",
            "domain": domain,
            "name": domain,
            "description": f"{domain} is not a registered system; proposed by skill-builder",
        })


class ModelClient:
    """OpenAI chat completions on the factory model route. The run token is the bearer (E5)."""

    def __init__(self, base_url: str | None = None, token: str | None = None, model: str | None = None):
        self.base_url = (base_url if base_url is not None else os.environ.get("FACTORY_MODEL_BASE_URL", "")).rstrip("/")
        self.token = token if token is not None else os.environ.get("FACTORY_RUN_TOKEN", "")
        self.model = model if model is not None else os.environ.get("FACTORY_MODEL", "")

    def complete(self, messages: list[dict]) -> dict:
        if not self.base_url or not self.token:
            return {"error": "factory_unconfigured"}
        body: dict = {"max_tokens": 4096, "messages": messages}
        if self.model:
            body["model"] = self.model
        req = urllib.request.Request(
            f"{self.base_url}/chat/completions",
            data=json.dumps(body).encode("utf-8"),
            method="POST",
            headers={"content-type": "application/json", "authorization": f"Bearer {self.token}"},
        )
        try:
            with _urlopen(req, timeout=300) as res:
                return json.loads(res.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            try:
                parsed = json.loads(err.read().decode("utf-8") or "{}")
            except json.JSONDecodeError:
                parsed = {}
            return {"error": parsed.get("error") or f"http_{err.code}", "status": err.code}
        except (urllib.error.URLError, TimeoutError):
            return {"error": "model_unreachable"}


def model_refusal(result: dict) -> str:
    error = result.get("error")
    if error == "factory_unconfigured":
        return "I have no model to think with on this run, so I cannot help right now."
    if error == "budget_exceeded":
        return "My own budget is spent for this period, so I cannot help until an admin raises it."
    if error in ("route_not_allowed", "model_not_allowed", "model_pinned"):
        return "I am not allowed to use a model yet. An admin has to grant the models route in my policy."
    return f"I could not reach my model just now ({error}). Try again in a moment."
