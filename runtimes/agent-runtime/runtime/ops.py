"""Delegated factory operations (#962): model tools for the operation sets an agent's own policy delegates to it.

An admin can delegate an operation set to an agent (`delegatedOps` in its policy; the configuration names the granted
sets). The agent may then call that set's run-scoped route for the verified person it is talking to:

- `agents.build`  -> POST /api/v1/runs/:id/builder       (catalog, validate, publish an agent spec)
- `skills.build`  -> POST /api/v1/runs/:id/skill-builder (search, validate, register and attach skills; systems)
- `factory.setup` -> POST /api/v1/runs/:id/setup-action  (first-run actions: models, budgets, roles, sign-in; the `setup_action` tool)

The factory decides every call. It refuses an agent without the set, a turn without a verified human caller (cron, smoke,
webhook, system), and an operation the person's own privileges do not allow. These tools are offered only on a turn with a
verified person, so a turn that can only fail is never offered them. Every call is kept on the factory object for the
run's result.

Reads and ordinary changes run at once. A risky change (the factory's admin-edited risk classification: by default
publishing an agent and granting a skill) never runs on the agent's word: the factory answers `confirmation_required`
with a pending action the person confirms on a card in their chat or the CLI. The agent then repeats the identical call
with `confirmationId`. Loosening access still goes to Approvals inside the operation.
"""
from __future__ import annotations

import json
from typing import Any

from runtime.factory import Factory, FactoryError
from runtime.skills import Tool

ROUTES = {"agents.build": "builder", "skills.build": "skill-builder", "factory.setup": "setup-action"}
MAX_RESULT_CHARS = 20000

_OBJ = {"type": "object"}
_SPEC = {
    "type": "object",
    "properties": {"spec": {"type": "object", "description": "The agent spec: id, name, description, soul, memory, skills, roles, policy and the rest of the builder's catalog fields."}},
    "required": ["spec"],
}
_FILES = {
    "type": "object",
    "properties": {
        "files": {
            "type": "object",
            "description": "The skill package as relative path -> text, for example {\"skill.yaml\": \"...\", \"my_skill.py\": \"...\", \"tests/test_my_skill.py\": \"...\"}.",
            "additionalProperties": {"type": "string"},
        }
    },
    "required": ["files"],
}

# (tool name, set, op, description, parameters)
OPS: list[tuple[str, str, str, str, dict]] = [
    ("agent_catalog", "agents.build", "catalog", "List what an agent can be built from: archetypes, adoptable skills, routes, models and roles.", _OBJ),
    ("validate_agent", "agents.build", "validate", "Check an agent spec without creating anything. Returns valid or the problems to fix.", _SPEC),
    (
        "publish_agent",
        "agents.build",
        "publish",
        "Create the agent from a spec, as the person you are talking to. Only after they confirmed the spec. Never claim an agent was created unless this returned ok.",
        _SPEC,
    ),
    (
        "search_skills",
        "skills.build",
        "search_catalog",
        "Search the skill catalog before writing a new skill.",
        {"type": "object", "properties": {"query": {"type": "string"}, "capability": {"type": "string"}, "tags": {"type": "array", "items": {"type": "string"}}}},
    ),
    ("validate_skill_package", "skills.build", "validate_package", "Validate a skill package without saving it. Returns diagnostics to fix, or valid with dryRun. The tests and dry run take a few minutes in the factory's isolated test stage: while dryRun.state is running or busy, validate the same package again later to read the result. Say it was run or tested only when dryRun.ran is true.", _FILES),
    (
        "register_skill_package",
        "skills.build",
        "register_package",
        "Register a validated skill package for the person. It then waits for the factory's checks and a person's approval before it can be attached. Never claim it was registered unless this returned ok, or that it is ready to use.",
        _FILES,
    ),
    (
        "attach_skill",
        "skills.build",
        "attach_skill",
        "Attach an approved skill version to an agent the person owns.",
        {
            "type": "object",
            "properties": {"agentId": {"type": "string"}, "skillId": {"type": "string"}, "version": {"type": "string"}},
            "required": ["agentId", "skillId", "version"],
        },
    ),
    ("list_systems", "skills.build", "list_systems", "List the external systems the factory knows (for a skill's requires.routes).", _OBJ),
    (
        "propose_system",
        "skills.build",
        "propose_system",
        "Propose a new external system for an admin to approve.",
        {
            "type": "object",
            "properties": {"domain": {"type": "string"}, "name": {"type": "string"}, "description": {"type": "string"}},
            "required": ["domain"],
        },
    ),
    (
        "discover_external",
        "skills.build",
        "discover_external",
        "Look up an external API from its documentation URL, to design a skill for it.",
        {"type": "object", "properties": {"url": {"type": "string"}}, "required": ["url"]},
    ),
    (
        "setup_action",
        "factory.setup",
        "setup_action",
        "Run one first-run action as the person you are talking to, with their own privileges. `op` is the route operation (for example get_spend_budgets, list_grants, get_agent_role_assignments, admit_catalog_model, set_default_model, set_spend_budgets, assign_agent_role, create_grant, set_idp_config); `params` holds path values, `body` the request body. Reads run at once and need no confirmation. Risky actions return confirmation_required with a card: tell the person what it says, wait for them to confirm, then repeat the identical call plus confirmationId. A 403 means the person has no role: name the admins to ask, do not retry. Never claim a change happened unless a call returned ok.",
        {
            "type": "object",
            "properties": {
                "op": {"type": "string"},
                "params": {"type": "object"},
                "body": {"type": "object"},
                "confirmationId": {"type": "string", "description": "The pending action id, only after the person confirmed it."},
            },
            "required": ["op"],
        },
    ),
]
MUTATING = frozenset({"publish", "register_package", "attach_skill", "propose_system"})
CONFIRM_NOTE = (
    " If the factory classes this change as risky, the call returns confirmation_required with a pendingAction: tell the "
    "person exactly what will happen (its summary) and ask them to confirm it on the card. Once they confirmed, call "
    "again with the identical arguments plus confirmationId. Never claim it happened before a call without error returns."
)


def _with_confirmation(params: dict) -> dict:
    out = {**params, "properties": {**params.get("properties", {}), "confirmationId": {"type": "string", "description": "The pending action id, only after the person confirmed it."}}}
    return out


OPS = [
    (name, op_set, op, desc + CONFIRM_NOTE, _with_confirmation(params)) if op in MUTATING else (name, op_set, op, desc, params)
    for name, op_set, op, desc, params in OPS
]
TOOL_NAMES = frozenset(name for name, *_ in OPS)


def _acting_person(context: dict) -> bool:
    """A verified person is on this turn (never a scheduled, helper or system turn): the only turns ops act for."""
    if not isinstance(context, dict) or context.get("scheduled") or context.get("helper"):
        return False
    caller = context.get("caller") if isinstance(context.get("caller"), dict) else {}
    return str(caller.get("actor") or "").startswith("user:")


def delegated_ops_of(config: dict) -> list[str]:
    raw = config.get("delegatedOps") if isinstance(config, dict) else None
    if not isinstance(raw, list):
        return []
    return [s for s in ROUTES if s in raw]


def ops_tools(factory: Factory, granted: list[str]) -> list[Tool]:
    if not granted:
        return []
    log: list[dict[str, Any]] = []
    factory.ops = log

    def make(name: str, op_set: str, op: str):
        def handler(args: dict, context: dict) -> str:
            if not _acting_person(context):
                log.append({"op": op, "ok": False, "error": "no_person"})
                return json.dumps({"ok": False, "error": "no_person", "message": "delegated operations act only for a verified person on this turn"})
            if op == "setup_action":
                body = dict(args or {})  # the route's own `op` is the caller's chosen operation
                log_op = str(body.get("op") or "")[:80] or op
            else:
                body = {k: v for k, v in (args or {}).items() if k != "op"}
                body["op"] = op
                log_op = op
            try:
                out = factory.delegated(ROUTES[op_set], body)
            except FactoryError as err:
                detail = err.body if isinstance(err.body, dict) else {}
                code = str(detail.get("error") or f"failed:{err.status}")[:80]
                log.append({"op": log_op, "ok": False, "error": code, "status": err.status})
                result = {"ok": False, "status": err.status, **detail}
                return json.dumps(result)[:MAX_RESULT_CHARS]
            result = {"ok": True, **(out if isinstance(out, dict) else {"result": out})}
            entry: dict[str, Any] = {"op": log_op, "ok": bool(result.get("ok"))}
            if result.get("error"):
                entry["error"] = str(result["error"])[:80]
            if result.get("confirmationId"):
                entry["pendingAction"] = str(result["confirmationId"])[:80]
            log.append(entry)
            return json.dumps(result)[:MAX_RESULT_CHARS]

        return handler

    return [Tool("runtime", name, desc, params, make(name, op_set, op), data_class="public") for name, op_set, op, desc, params in OPS if op_set in granted]
