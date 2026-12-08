"""Runtime built-in privacy governance tools (#784 AC8, #785 AC2-AC6, #787 AC2/AC7).

Reads privacy settings (`list_privacy_settings`), submits source-level unprotect proposals
(`propose_unprotect_source`) or immediate re-protection (`protect_source`), and submits
privileged-role category sharing proposals (`propose_privileged_sharing`) or immediate
revocations (`revoke_privileged_sharing`). Available only when the verified caller on a
live personal-assistant turn is an owner.
"""
from __future__ import annotations

import re
from typing import Any

from runtime.factory import Factory, FactoryError
from runtime.skills import DATA_CATEGORIES, Tool

LIST_PRIVACY_TOOL_NAME = "list_privacy_settings"
PROPOSE_UNPROTECT_TOOL_NAME = "propose_unprotect_source"
PROTECT_SOURCE_TOOL_NAME = "protect_source"
PROPOSE_SHARE_TOOL_NAME = "propose_privileged_sharing"
REVOKE_SHARE_TOOL_NAME = "revoke_privileged_sharing"
PRIVACY_TOOL_NAMES = frozenset({
    LIST_PRIVACY_TOOL_NAME,
    PROPOSE_UNPROTECT_TOOL_NAME,
    PROTECT_SOURCE_TOOL_NAME,
    PROPOSE_SHARE_TOOL_NAME,
    REVOKE_SHARE_TOOL_NAME,
})

_SOURCE_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@/+=-]{0,199}$")
_VAGUE_WORDS = frozenset({
    "all",
    "everything",
    "anything",
    "everywhere",
    "any",
    "none",
    "*",
    "inbox",
    "mail",
    "email",
    "calendar",
    "files",
    "health",
    "finance",
    "contacts",
    "conversations",
    "memory",
    "tools",
})
_MEMORY_SOURCES = frozenset({"memory:conversations", "memory:facts"})


def is_owner_caller(context: object) -> bool:
    caller = context.get("caller") if isinstance(context, dict) else None
    if not isinstance(caller, dict):
        return False
    if caller.get("isOwner") is True:
        return True
    roles = caller.get("agentRoles")
    return isinstance(roles, list) and any(isinstance(r, str) and r.strip().lower() == "owner" for r in roles)


def _owner_turn_error(context: object) -> str | None:
    if isinstance(context, dict):
        if context.get("is_scheduled") or context.get("is_helper") or context.get("smoke"):
            return "error: requester_not_owner (privacy settings require a live owner conversation)"
    if not is_owner_caller(context):
        return "error: requester_not_owner (only the agent owner may view or change privacy settings)"
    return None


def _sync_privacy_settings_from_response(factory: Factory, resp: object) -> None:
    """Update in-memory `factory.privacy_settings` immediately when tightening succeeds (#785 AC6)."""
    if not isinstance(resp, dict):
        return
    raw = resp.get("settings")
    if not isinstance(raw, dict):
        return
    unprotected = frozenset(
        str(s).strip()
        for s in (raw.get("unprotectedSources") or [])
        if isinstance(s, str) and s.strip()
    )
    sharing: list[tuple[str, frozenset[str]]] = []
    for entry in raw.get("privilegedSharing") or []:
        if not isinstance(entry, dict):
            continue
        role = entry.get("role")
        if not isinstance(role, str) or not role.strip() or role.strip().lower() == "owner":
            continue
        cats = frozenset(
            c.strip().lower()
            for c in (entry.get("categories") or [])
            if isinstance(c, str) and c.strip().lower() in DATA_CATEGORIES
        )
        if cats:
            sharing.append((role.strip(), cats))
    factory_ps = getattr(factory, "privacy_settings", None)
    if callable(factory_ps):
        return
    factory.privacy_settings = {
        "unprotected_sources": unprotected,
        "privileged_sharing": tuple(sharing),
    }


def _explicit_sources_for_skill(skill_id: str, item: dict) -> list[str]:
    out: list[str] = []
    for key in ("sources", "accounts", "inboxes"):
        vals = item.get(key)
        if not isinstance(vals, list):
            continue
        for val in vals:
            if not isinstance(val, str) or not val.strip():
                continue
            s = val.strip()
            out.append(s if ":" in s else f"{skill_id}:{s}")
    return out


def _validate_privacy_source(
    factory: Factory,
    raw_source: object,
    *,
    is_tighten: bool,
    is_group: bool,
) -> tuple[str | None, str | None]:
    """Validate that `raw_source` is non-vague, source-level (`skill:qualifier`), and accessible to this agent."""
    if not isinstance(raw_source, str) or not raw_source.strip():
        return None, "refused: vague_or_missing_source — Which source did you mean? Please name the specific skill and account (for example gmail:church@example.org)."
    source = raw_source.strip()
    lower = source.lower()
    if lower in _VAGUE_WORDS or not _SOURCE_PATTERN.match(source) or ":" not in source:
        return None, f"refused: vague_or_skill_level_source ({source!r}) — Which source did you mean? Name a specific source or account like skill:account (not a whole category or skill)."
    skill_part, qual_part = source.split(":", 1)
    skill_lower = skill_part.strip().lower()
    qual = qual_part.strip()
    if not skill_lower or not qual or qual.lower() in _VAGUE_WORDS:
        return None, f"refused: vague_source ({source!r}) — Which source did you mean? Name the specific account or connection."

    raw_ps = getattr(factory, "privacy_settings", None)
    ps_dict = raw_ps if isinstance(raw_ps, dict) else {}
    current_unprotected = ps_dict.get("unprotected_sources") or frozenset()
    unprotected_by_lower = {str(s).lower(): str(s) for s in current_unprotected if isinstance(s, str)}
    if is_tighten and lower in unprotected_by_lower:
        return unprotected_by_lower[lower], None

    if skill_lower == "memory":
        canon = f"memory:{qual.lower()}"
        if canon in _MEMORY_SOURCES:
            return canon, None
        return None, f"refused: unknown_source ({source!r}) — Which source did you mean?"

    skills_cfg = getattr(factory, "skills_config", None) or []
    skills_by_lower = {
        str(item["id"]).strip().lower(): item
        for item in skills_cfg
        if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"].strip()
    }
    if skill_lower not in skills_by_lower:
        hint = ""
        if not is_group and skills_by_lower:
            hint = f" Available skills: {', '.join(sorted(str(v['id']).strip() for v in skills_by_lower.values()))}."
        return None, f"refused: unknown_source ({source!r}) — This assistant does not have access to that source. Which source did you mean?{hint}"

    item = skills_by_lower[skill_lower]
    canon_skill = str(item["id"]).strip()
    if not is_tighten and item.get("dataClass") == "public":
        return None, f"already_public: {canon_skill} is already a public skill and does not need to be unprotected."

    explicit = _explicit_sources_for_skill(canon_skill, item)
    if explicit:
        explicit_by_lower = {s.lower(): s for s in explicit}
        if f"{canon_skill}:{qual}".lower() not in explicit_by_lower:
            hint = "" if is_group else f" Known sources for {canon_skill}: {', '.join(explicit)}."
            return None, f"refused: unknown_source ({source!r}) — This assistant does not have access to that account/source. Which source did you mean?{hint}"
        return explicit_by_lower[f"{canon_skill}:{qual}".lower()], None

    return f"{canon_skill}:{qual}", None


def _defined_non_owner_roles(factory: Factory) -> dict[str, str]:
    """Map lowercased non-Owner role names defined on this agent to canonical role names."""
    raw = getattr(factory, "roles", None)
    if not isinstance(raw, list):
        return {}
    out: dict[str, str] = {}
    for entry in raw:
        name = entry.get("name") if isinstance(entry, dict) else (entry if isinstance(entry, str) else None)
        if not isinstance(name, str):
            continue
        clean = name.strip()
        if clean and clean.lower() != "owner":
            out.setdefault(clean.lower(), clean)
    return out


def _validate_share_role(
    factory: Factory,
    raw_role: object,
    *,
    is_tighten: bool,
    is_group: bool,
) -> tuple[str | None, str | None]:
    """Validate that `raw_role` names a defined non-Owner agent role (or existing grant on revoke)."""
    if not isinstance(raw_role, str) or not raw_role.strip():
        return None, "refused: invalid_role — Which role should receive this change? Name a defined role such as Family."
    clean = raw_role.strip()
    lower = clean.lower()
    if lower == "owner":
        return None, "refused: invalid_role — Owner already has full access; name a defined non-Owner role such as Family."
    defined = _defined_non_owner_roles(factory)
    if lower in defined:
        return defined[lower], None
    if is_tighten:
        raw_ps = getattr(factory, "privacy_settings", None)
        ps_dict = raw_ps if isinstance(raw_ps, dict) else {}
        for existing_role, _cats in ps_dict.get("privileged_sharing") or ():
            if isinstance(existing_role, str) and existing_role.strip().lower() == lower:
                return existing_role.strip(), None
    hint = ""
    if not is_group and defined:
        hint = f" Defined non-Owner roles: {', '.join(sorted(defined.values()))}."
    return None, f"refused: unknown_agent_role ({clean!r}) — That role is not defined on this agent.{hint}"


def _validate_share_categories(raw_categories: object, *, optional: bool) -> tuple[list[str] | None, str | None]:
    """Validate sharing categories against `DATA_CATEGORIES` (`mail, calendar, files, health, finance, contacts, conversations`)."""
    valid_list = ", ".join(sorted(DATA_CATEGORIES))
    if optional and (raw_categories is None or (isinstance(raw_categories, list) and not raw_categories)):
        return None, None
    if isinstance(raw_categories, str):
        items: list[object] = [part.strip() for part in raw_categories.split(",") if part.strip()]
    elif isinstance(raw_categories, (list, tuple)):
        items = list(raw_categories)
    else:
        return None, f"refused: invalid_category — Name categories from: {valid_list}."
    if not items:
        if optional:
            return None, None
        return None, f"refused: invalid_category — Name at least one category from: {valid_list}."
    normalized: set[str] = set()
    for item in items:
        if not isinstance(item, str) or not item.strip():
            return None, f"refused: invalid_category — Valid categories are: {valid_list}."
        cat = item.strip().lower()
        if cat not in DATA_CATEGORIES:
            return None, f"refused: invalid_category ({item!r}) — Valid categories are: {valid_list}."
        normalized.add(cat)
    return sorted(normalized), None


def _factory_error_text(err: FactoryError) -> str:
    body = err.body if isinstance(err.body, dict) else {}
    code = str(body.get("error") or f"http_{err.status}")
    msg = str(body.get("message") or code)
    return f"error: {code} ({msg})"


def format_privacy_settings_plain_words(data: object) -> str:
    """Render applied privacy settings and pending requests in plain words."""
    if not isinstance(data, dict):
        return "Privacy settings could not be read."
    unprotected = [str(s) for s in (data.get("unprotectedSources") or []) if isinstance(s, str) and s.strip()]
    sharing_raw = data.get("privilegedSharing") or []
    sharing_lines: list[str] = []
    for entry in sharing_raw:
        if not isinstance(entry, dict):
            continue
        role = entry.get("role")
        cats = [str(c) for c in (entry.get("categories") or []) if isinstance(c, str) and c.strip()]
        if isinstance(role, str) and role.strip() and cats:
            sharing_lines.append(f"{role.strip()}: {', '.join(cats)}")

    pending_lines: list[str] = []
    for item in data.get("pending") or []:
        if not isinstance(item, dict):
            continue
        chg = item.get("change")
        if not isinstance(chg, dict):
            continue
        ctype = chg.get("type")
        exp = item.get("expiresAt")
        exp_note = f" (expires {exp})" if isinstance(exp, str) and exp else ""
        if ctype == "privacy-unprotect" and isinstance(chg.get("source"), str):
            pending_lines.append(f"unprotect source {chg['source']}{exp_note}")
        elif ctype == "privacy-share" and isinstance(chg.get("role"), str):
            cats = [str(c) for c in (chg.get("categories") or []) if isinstance(c, str)]
            pending_lines.append(f"share {', '.join(cats)} with {chg['role']}{exp_note}")

    lines = [
        f"Unprotected sources (allowed in groups without redaction): {', '.join(unprotected) if unprotected else 'none (default: protected sources stay private in groups)'}.",
        f"Privileged role sharing in complete verified rooms: {'; '.join(sharing_lines) if sharing_lines else 'none'}.",
    ]
    if pending_lines:
        lines.append(f"Pending changes waiting for approval in Approvals: {'; '.join(pending_lines)}.")
    else:
        lines.append("Pending privacy change requests: none.")
    return "\n".join(lines)


def privacy_tools(factory: Factory, skills_config: list[dict] | None = None) -> list[Tool]:
    if skills_config is not None:
        factory.skills_config = list(skills_config)
    empty_params = {"type": "object", "properties": {}, "required": []}
    source_params = {
        "type": "object",
        "properties": {
            "source": {
                "type": "string",
                "description": "Specific skill and account/source identifier (for example 'gmail:church@example.org').",
            },
        },
        "required": ["source"],
    }
    share_params = {
        "type": "object",
        "properties": {
            "role": {
                "type": "string",
                "description": "Non-Owner role defined on this assistant (for example 'Family').",
            },
            "categories": {
                "type": "array",
                "items": {"type": "string", "enum": sorted(DATA_CATEGORIES)},
                "description": "Protected data categories to share with this role: mail, calendar, files, health, finance, contacts, conversations.",
            },
        },
        "required": ["role", "categories"],
    }
    revoke_params = {
        "type": "object",
        "properties": {
            "role": {
                "type": "string",
                "description": "Non-Owner role whose sharing grant should be removed or narrowed (for example 'Family').",
            },
            "categories": {
                "type": "array",
                "items": {"type": "string", "enum": sorted(DATA_CATEGORIES)},
                "description": "Optional subset of categories to stop sharing; omit to revoke all shared categories for that role.",
            },
        },
        "required": ["role"],
    }

    def list_handler(args: dict, context: dict) -> str:
        denied = _owner_turn_error(context)
        if denied:
            return denied
        try:
            data = factory.privacy_settings()
        except FactoryError as err:
            return _factory_error_text(err)
        return format_privacy_settings_plain_words(data)

    def propose_unprotect_handler(args: dict, context: dict) -> str:
        denied = _owner_turn_error(context)
        if denied:
            return denied
        is_group = bool(isinstance(context, dict) and context.get("is_group"))
        canon, err_msg = _validate_privacy_source(factory, args.get("source"), is_tighten=False, is_group=is_group)
        if err_msg or not canon:
            return err_msg or "refused: invalid_source — Which source did you mean?"
        try:
            res = factory.privacy_request("unprotect", source=canon)
        except FactoryError as err:
            return _factory_error_text(err)
        app_id = str(res.get("approvalId") or "")
        return (
            f"Submitted request to mark '{canon}' as not protected "
            f"(approvalId: {app_id or 'pending'}). It is waiting for approval in Approvals; nothing has changed yet."
        )

    def protect_source_handler(args: dict, context: dict) -> str:
        denied = _owner_turn_error(context)
        if denied:
            return denied
        is_group = bool(isinstance(context, dict) and context.get("is_group"))
        canon, err_msg = _validate_privacy_source(factory, args.get("source"), is_tighten=True, is_group=is_group)
        if err_msg or not canon:
            return err_msg or "refused: invalid_source — Which source did you mean?"
        try:
            res = factory.privacy_request("protect", source=canon)
        except FactoryError as err:
            return _factory_error_text(err)
        _sync_privacy_settings_from_response(factory, res)
        return f"Protected '{canon}' immediately; group conversations will withhold it."

    def _submit_share_change(
        args: dict,
        context: dict,
        *,
        is_tighten: bool,
    ) -> tuple[str | None, list[str] | None, dict | None, str | None]:
        denied = _owner_turn_error(context)
        if denied:
            return None, None, None, denied
        is_group = bool(isinstance(context, dict) and context.get("is_group"))
        canon_role, role_err = _validate_share_role(factory, args.get("role"), is_tighten=is_tighten, is_group=is_group)
        if role_err or not canon_role:
            return None, None, None, role_err or "refused: invalid_role — Name a defined role."
        canon_cats, cat_err = _validate_share_categories(args.get("categories"), optional=is_tighten)
        if cat_err or (not is_tighten and not canon_cats):
            return None, None, None, cat_err or "refused: invalid_category"
        action = "revoke" if is_tighten else "share"
        try:
            res = factory.privacy_request(action, role=canon_role, categories=canon_cats)
        except FactoryError as err:
            return None, None, None, _factory_error_text(err)
        return canon_role, canon_cats, res, None

    def propose_share_handler(args: dict, context: dict) -> str:
        canon_role, canon_cats, res, err_text = _submit_share_change(args, context, is_tighten=False)
        if err_text or not canon_role or not canon_cats:
            return err_text or "refused: invalid_category"
        app_id = str((res or {}).get("approvalId") or "")
        return (
            f"Submitted request to share {', '.join(canon_cats)} with '{canon_role}' "
            f"(approvalId: {app_id or 'pending'}). It is waiting for approval in Approvals; nothing has changed yet."
        )

    def revoke_share_handler(args: dict, context: dict) -> str:
        canon_role, canon_cats, res, err_text = _submit_share_change(args, context, is_tighten=True)
        if err_text or not canon_role:
            return err_text or "refused: invalid_role — Name a defined role."
        _sync_privacy_settings_from_response(factory, res)
        if canon_cats:
            return f"Stopped sharing {', '.join(canon_cats)} with '{canon_role}' immediately."
        return f"Stopped sharing all protected categories with '{canon_role}' immediately."

    return [
        Tool(
            "runtime",
            LIST_PRIVACY_TOOL_NAME,
            (
                "Show your owner the current applied privacy settings (unprotected sources and role-based sharing grants) "
                "plus any pending privacy change requests waiting in Approvals, rendered in plain words."
            ),
            empty_params,
            list_handler,
            data_class="protected",
        ),
        Tool(
            "runtime",
            PROPOSE_UNPROTECT_TOOL_NAME,
            (
                "Submit an owner request to mark a specific skill/account source (such as 'gmail:church@example.org') "
                "as not protected. Creates a pending request in Approvals without changing protection until approved."
            ),
            source_params,
            propose_unprotect_handler,
            data_class="public",
        ),
        Tool(
            "runtime",
            PROTECT_SOURCE_TOOL_NAME,
            (
                "Immediately re-protect a specific source (such as 'gmail:church@example.org') so group conversations "
                "withhold it again right away."
            ),
            source_params,
            protect_source_handler,
            data_class="public",
        ),
        Tool(
            "runtime",
            PROPOSE_SHARE_TOOL_NAME,
            (
                "Submit an owner request to let a defined non-Owner role (such as 'Family') access specific protected "
                "categories (mail, calendar, files, health, finance, contacts, conversations) in verified complete rooms. "
                "Creates a pending request in Approvals without changing sharing until approved."
            ),
            share_params,
            propose_share_handler,
            data_class="public",
        ),
        Tool(
            "runtime",
            REVOKE_SHARE_TOOL_NAME,
            (
                "Immediately revoke privileged category sharing for a role (all categories, or only named categories) "
                "so group conversations withhold those categories right away."
            ),
            revoke_params,
            revoke_share_handler,
            data_class="public",
        ),
    ]
