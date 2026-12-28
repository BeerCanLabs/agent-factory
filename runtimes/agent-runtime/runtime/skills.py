"""Adopted skills (SK3, SK4). Python only: that is the current implementation (docs/SKILLS.md), not a design limit.

The factory's image build (SK4) places each adopted skill's folder at `/opt/factory/skills/<id>/`, pinned to the version
the factory recorded, and lists them in `/opt/factory/skills.json`. The runtime loads only the skills the agent's
configuration lists, never whatever else is in the folder. A skill's `skill.yaml` names its `entry` module; the module defines `tools()`, a list of
`{"name", "description", "parameters", "handler"}` where `handler(arguments: dict, context: dict) -> str`. The entry is a
file, a module or a package inside the skill folder; the folder is importable, nothing else is installed (standard library only).
A skill reaches only the routes the agent's policy grants: the gatekeeper-egress decides, not this loader.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import re
import sys
import traceback
from pathlib import Path

from memory import ARCHETYPE_PERSONAL_ASSISTANT, canonical_archetype

ENTRY = re.compile(r"^entry:\s*([^\s#]+)", re.MULTILINE)
SAFE_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
DATA_CLASSES = frozenset({"protected", "public"})
DATA_CATEGORIES = frozenset({"mail", "calendar", "files", "health", "finance", "contacts", "conversations"})
MAX_ARGUMENT_CHARS = 20000
MAX_RESULT_CHARS = 20000


class Tool:
    def __init__(
        self,
        skill: str,
        name: str,
        description: str,
        parameters: dict,
        handler,
        data_class: str = "protected",
        data_category: str | None = None,
        connection: str | None = None,
        parallel: bool = False,
    ):
        self.parallel = parallel is True  # RT8: read-only and safe to run beside others; off unless the manifest says so
        self.skill, self.name, self.description, self.parameters, self.handler = skill, name, description, parameters, handler
        self.data_class = data_class if data_class in DATA_CLASSES else "protected"
        self.data_category = data_category if data_category in DATA_CATEGORIES else None
        self.connection = connection.strip() if isinstance(connection, str) and connection.strip() else None

    def spec(self) -> dict:
        return {"type": "function", "function": {"name": self.name, "description": self.description, "parameters": self.parameters}}


def _resolve_factory_classification(item: dict, archetype: str | None) -> tuple[str, str | None, str | None]:
    """#770 AC2/AC5: tool data classification comes only from the factory item, defaulting safely to protected on PA."""
    raw_category = item.get("dataCategory")
    data_category = raw_category if isinstance(raw_category, str) and raw_category in DATA_CATEGORIES else None
    raw_class = item.get("dataClass")
    if data_category is not None:
        data_class = "protected"
    elif isinstance(raw_class, str) and raw_class in DATA_CLASSES:
        data_class = raw_class
    else:
        canon = canonical_archetype(archetype) if isinstance(archetype, str) and archetype else None
        data_class = "protected" if (canon is None or canon == ARCHETYPE_PERSONAL_ASSISTANT) else "public"
    raw_conn = item.get("connection") or item.get("account")
    connection = " ".join(raw_conn.split())[:128] if isinstance(raw_conn, str) and raw_conn.strip() else None
    return data_class, data_category, connection


def _clean_source_qualifier(skill: str, raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    text = " ".join(raw.split()).strip()
    if not text:
        return None
    prefix = f"{skill}:"
    if text.startswith(prefix):
        text = text[len(prefix) :].strip()
    return text[:128] if text else None


def source_id_for_tool(tool: Tool, args: dict | None = None, result_text: str | None = None) -> str:
    """#770 AC6 / #785 AC1: tag a protected tool result with `<skill>:<connection_or_account>`."""
    if tool.data_class == "public":
        return f"{tool.skill}:public"
    qualifier: str | None = None
    if isinstance(result_text, str) and result_text.lstrip().startswith("{"):
        try:
            parsed = json.loads(result_text)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            for key in ("source", "account", "connection", "inbox", "mailbox"):
                qualifier = _clean_source_qualifier(tool.skill, parsed.get(key))
                if qualifier:
                    break
    if qualifier is None and isinstance(args, dict):
        for key in ("source", "account", "connection", "inbox", "mailbox"):
            qualifier = _clean_source_qualifier(tool.skill, args.get(key))
            if qualifier:
                break
    if qualifier is None:
        qualifier = _clean_source_qualifier(tool.skill, tool.connection)
    return f"{tool.skill}:{qualifier or 'default'}"


def classify_tool_result(tool: Tool, args: dict | None = None, result_text: str | None = None) -> dict:
    """#770 AC6: classification metadata attached to a tool result (dataClass, source, category)."""
    out = {
        "skill": tool.skill,
        "tool": tool.name,
        "dataClass": tool.data_class,
        "source": source_id_for_tool(tool, args, result_text),
    }
    if tool.data_category:
        out["category"] = tool.data_category
    return out


def _tree_digest(item: Path) -> str:
    """sha256 over a vendored file, or a folder's relative paths and bytes (caches skipped), for the A2 collision check."""
    h = hashlib.sha256()
    if item.is_file():
        h.update(item.read_bytes())
        return h.hexdigest()
    for f in sorted(p for p in item.rglob("*") if p.is_file() and "__pycache__" not in p.parts):  # bounded-loop: one vendored tree
        h.update(f.relative_to(item).as_posix().encode() + b"\0" + f.read_bytes() + b"\0")
    return h.hexdigest()


def load_skills(
    adopted: list[dict],
    skills_dir: str | None = None,
    reserved: set[str] | None = None,
    archetype: str | None = None,
) -> tuple[list[Tool], list[str]]:
    """The tools of the skills the factory says this agent has adopted, and what could not be loaded (never fatal)."""
    root = Path(skills_dir or os.environ.get("SKILLS_DIR", "/opt/factory/skills"))
    tools: list[Tool] = []
    problems: list[str] = []
    seen: set[str] = set(reserved or ())  # a skill cannot shadow the archetype's own tools
    loaded_vendored: dict[str, tuple[str, str]] = {}  # top-level vendored module -> (skill id, content digest) (A2)
    for item in adopted or []:
        sid = str(item.get("id", ""))
        if not SAFE_ID.match(sid):
            problems.append(f"skill id {sid!r} is not valid")
            continue
        folder = root / sid
        manifest = folder / "skill.yaml"
        try:
            entry = ENTRY.search(manifest.read_text("utf-8"))
            if not entry:
                raise ValueError("no entry in skill.yaml")
            named = entry.group(1)
            # `entry` is a path inside the skill folder or a dotted module (docs/SKILLS.md section 1).
            relative = named if named.endswith(".py") else named.replace(".", "/") + ".py"
            target = (folder / relative).resolve()
            # A dotted entry may name a package (`entry: tavily_search` with `tavily_search/__init__.py`), which SK1 accepts.
            if not named.endswith(".py") and not target.exists():
                target = (folder / named.replace(".", "/") / "__init__.py").resolve()
            if folder.resolve() not in target.parents:
                raise ValueError("entry leaves the skill folder")
            # The skill's own folder is importable while it loads, so its modules can import each other at the top of the
            # entry. It is last on the path (it never shadows the standard library or the runtime) and is taken off again, with
            # the modules it brought, so two skills never share a module and one cannot replace another's. Standard library
            # only otherwise: nothing is installed for a skill (docs/SKILLS.md).
            root_folder = folder.resolve()
            vendor_folder = root_folder / "vendor"

            # Check A2 collision for vendored top-level modules
            current_vendored: list[tuple[str, str]] = []
            if vendor_folder.is_dir():
                for v_item in sorted(vendor_folder.iterdir()):
                    if v_item.name.startswith(".") or v_item.name == "__pycache__":
                        continue
                    mod_name = None
                    if v_item.is_file() and v_item.suffix == ".py":
                        mod_name = v_item.stem
                    elif v_item.is_dir():
                        mod_name = v_item.name
                    if mod_name:
                        digest = _tree_digest(v_item)
                        # Two skills that vendor the very same files (a shared sibling skill or the same repo data at one
                        # version) do not collide: either copy answers alike. Different contents under one name still do.
                        if mod_name in loaded_vendored and loaded_vendored[mod_name][1] != digest:
                            raise ValueError(
                                f"vendored module {mod_name!r} collides with module from skill {loaded_vendored[mod_name][0]!r}"
                            )
                        current_vendored.append((mod_name, digest))

            name = f"skill_{sid.replace('-', '_')}"
            spec = importlib.util.spec_from_file_location(name, target, submodule_search_locations=[str(target.parent)] if target.name == "__init__.py" else None)
            if spec is None or spec.loader is None:
                raise ValueError("cannot load entry")
            module = importlib.util.module_from_spec(spec)
            sys.modules[spec.name] = module
            known = set(sys.modules)
            path_list, path_before = sys.path, list(sys.path)

            # A2 path precedence: skill root before vendor
            sys.path.append(str(root_folder))
            if vendor_folder.is_dir():
                sys.path.append(str(vendor_folder))
            try:
                spec.loader.exec_module(module)
            except BaseException:
                # A failed load leaves nothing of the skill: not the entry, and not its submodules.
                for gone in [m for m in sys.modules if m == spec.name or m.startswith(spec.name + ".")]:
                    sys.modules.pop(gone, None)
                raise  # policy: only Exception and SystemExit are a broken skill (below); KeyboardInterrupt still stops the runtime
            finally:
                # Its modules are judged while its folder is still on the path; then the path is put back as it was, whatever the
                # skill did to it (added its own folder again, inserted another).
                for added in set(sys.modules) - known:
                    if added == spec.name or added.startswith(spec.name + "."):
                        continue
                    mod = sys.modules[added]
                    origin = getattr(mod, "__file__", None)
                    # A namespace package has no file: it is the skill's own when every place it is found is in the folder.
                    places = [str(x) for x in getattr(mod, "__path__", [])] if origin is None else []
                    if (origin and root_folder in Path(origin).resolve().parents) or (places and all(root_folder in [Path(x).resolve(), *Path(x).resolve().parents] for x in places)):
                        del sys.modules[added]
                sys.path = path_list
                path_list[:] = path_before
                importlib.invalidate_caches()
                for place in [k for k in sys.path_importer_cache if k == str(root_folder) or k.startswith(str(root_folder) + os.sep) or k == str(vendor_folder) or k.startswith(str(vendor_folder) + os.sep)]:
                    del sys.path_importer_cache[place]
            data_class, data_category, connection = _resolve_factory_classification(item, archetype)
            # RT8: only the skill's manifest, as the factory reports it, says which tools may run together, never its code.
            # It counts only when every action the skill declares is a read, checked here again.
            together, methods = item.get("parallelTools"), item.get("actionMethods")
            reads = isinstance(methods, list) and bool(methods) and all(m in ("GET", "HEAD") for m in methods)
            together = {n for n in together if isinstance(n, str)} if reads and isinstance(together, list) else set()
            for t in module.tools():
                name = str(t["name"])
                if name in seen or not re.match(r"^[A-Za-z0-9_-]{1,64}$", name):
                    problems.append(f"skill {sid}: tool name {name!r} is duplicated or invalid")
                    continue
                seen.add(name)
                # #770 AC5: ignore any dataClass/dataCategory declared by the skill's own Python code; use factory metadata only.
                tools.append(
                    Tool(
                        sid,
                        name,
                        str(t.get("description", "")),
                        t.get("parameters") or {"type": "object", "properties": {}},
                        t["handler"],
                        data_class=data_class,
                        data_category=data_category,
                        connection=connection,
                        parallel=name in together,
                    )
                )

            for mod_name, digest in current_vendored:
                loaded_vendored.setdefault(mod_name, (sid, digest))
        except (Exception, SystemExit) as err:  # a broken skill (even one that exits at import) must not stop the agent answering
            problems.append(f"skill {sid}: {err}")
    return tools, problems


# GAP-254: a tool that fails is logged (the container's stderr), not only told to the model. The line (the label too) is
# cut to MASK_WINDOW characters, masked whole, then cut to MAX_LOG_CHARS: the run token by value, including a cut-off end
# of it, and anything shaped like a credential. Every pattern is bounded, so masking is linear in the (bounded) input.
# Arguments and results are never logged whole. (RT2: the runtime reads named variables only, so a bound secret is masked
# by its shape, not by its value.)
CREDENTIAL_SHAPES = re.compile(
    r"-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)"  # a PEM private key, even cut off
    r"|(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*"  # a JWT
    r"|(?i:bearer|token|basic)\s{1,8}[A-Za-z0-9._~+/=-]{8,}"
    # Provider tokens, case-sensitive and starting a word, so `task-scheduler` or `risk-analysis` are left alone.
    r"|(?<![A-Za-z0-9])(?:github_pat_\w{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|sk-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,})",
    re.DOTALL,
)
# `password: x`, `?access_token=x`, `"token": "x"`, `aws_secret_access_key=x`, `Authorization: Basic x`, `Cookie: x`:
# the name stays.
CREDENTIAL_SETTING = re.compile(
    r"""(?i)([A-Za-z0-9_.-]{0,64}(?:token|secret|password|passwd|api[_-]?key|authorization|private[_-]?key|access[_-]?key|credential|cookie|session)[A-Za-z0-9_.-]{0,64}["']?\s{0,8}[:=]\s{0,8}["']?)"""
    r"""(?:(?:bearer|basic|token)\s{1,8})?[^\s"'&,;}\]]+"""
)
URL_USERINFO = re.compile(r"(?i)(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,30}://)[^/\s@]{1,256}@")
MAX_LOG_CHARS = 1000
MASK_WINDOW = 4 * MAX_LOG_CHARS


def _mask(text: str) -> str:
    token = os.environ.get("FACTORY_RUN_TOKEN") or ""
    if len(token) >= 8:
        text = text.replace(token, "***")
        # Text cut short (here or before it reached the runtime) can end in the start of the token.
        for n in range(len(token) - 1, 7, -1):
            if text.endswith(token[:n]):
                text = text[:-n] + "***"
                break
    text = CREDENTIAL_SHAPES.sub("***", text)
    text = CREDENTIAL_SETTING.sub(lambda m: m.group(1) + "***", text)
    return URL_USERINFO.sub(lambda m: m.group(1) + "***@", text)


def log_tool_error(label: str, what: str) -> None:
    head = f"[runtime] tool {label} failed: {what}"[: MASK_WINDOW * 2]
    line = " ".join(head.split())[:MASK_WINDOW]
    print(_mask(line)[:MAX_LOG_CHARS], file=sys.stderr, flush=True)


def _where(err: BaseException) -> str:
    frames = traceback.extract_tb(err.__traceback__)
    if not frames:
        return ""
    last = frames[-1]
    return f" at {Path(last.filename).name}:{last.lineno} in {last.name}"


def _reported_error(out: str) -> str | None:
    """A result in which the tool itself reports failure: `error: ...` text, or a JSON object with `error` or `action: error`."""
    head = out.lstrip()
    if head.lower().startswith("error:"):
        return head  # masked whole, then cut short, by log_tool_error
    if head.startswith("{"):
        try:
            obj = json.loads(out)
        except ValueError:
            return None
        if isinstance(obj, dict) and (obj.get("action") == "error" or obj.get("error")):
            return str(obj.get("reason") or obj.get("error") or "error")
    return None


# Ask/call another factory agent. A child speaker must not trigger these, even if the model names a different speaker.
_AGENT_TO_AGENT_TOOLS = frozenset({"ask_agent", "call_agent", "wake_agent", "handoff_conversation", "handback_conversation"})


def _child_speaker(context: dict) -> bool:
    caller = context.get("caller") if isinstance(context, dict) else None
    return isinstance(caller, dict) and caller.get("relationship") == "child"


TEAM_MEMBER_ROLE = "TeamMember"


def _role_rules(roles: list, held: list[str], skill: str) -> list[dict]:
    by_name = {r.get("name"): r for r in roles if isinstance(r, dict) and isinstance(r.get("name"), str)}
    rules: list[dict] = []
    for name in held:
        role = by_name.get(name)
        if not role:
            continue
        skills = role.get("skills") if isinstance(role.get("skills"), dict) else {}
        for key in (skill, "*"):
            rule = skills.get(key)
            if isinstance(rule, dict):
                rules.append(rule)
    return rules


def skill_action_refusal(roles: object, caller: object, skill: str, action: str) -> str | None:
    """Refuse a skill action the caller's config roles do not allow.

    Applies only when the configuration declares `TeamMember` (a team agent). Personal agents, and a team
    agent that has not declared that role, keep today's behavior: the gatekeeper-egress judges routes.
    `None` means the call may proceed. A string is the tool result to return instead.
    """
    if not isinstance(roles, list) or not any(isinstance(r, dict) and r.get("name") == TEAM_MEMBER_ROLE for r in roles):
        return None
    if not isinstance(caller, dict):
        return None
    factory_roles = caller.get("roles")
    if isinstance(factory_roles, list) and any(r in ("admin", "operator") for r in factory_roles):
        return None
    actor = caller.get("actor")
    if not isinstance(actor, str) or not actor or actor == "system":
        return None
    held: list[str] = []
    if caller.get("isOwner") is True:
        held.append("Owner")
    named = caller.get("agentRoles")
    if isinstance(named, list):
        for role in named:
            if isinstance(role, str) and role not in held:
                held.append(role)
    rules = _role_rules(roles, held, skill)
    if not rules:
        return "error: access denied: this caller does not hold a role that allows this action"
    allow: set[str] = set()
    deny: set[str] = set()
    for rule in rules:
        for item in rule.get("allow") or []:
            if isinstance(item, str):
                allow.add(item)
        for item in rule.get("deny") or []:
            if isinstance(item, str):
                deny.add(item)
    if "*" in deny or action in deny:
        return "error: access denied: this caller's role denies this action"
    if "*" in allow or action in allow:
        return None
    return "error: access denied: this caller's role does not allow this action"


def protected_group_refusal(detail: str | None = None) -> str:
    """#771 AC2: deterministic refusal payload when a protected tool/source is called on a group turn."""
    msg = detail or "Protected data cannot be accessed or shared in a group conversation; answer in a 1:1 DM instead."
    return json.dumps({"ok": False, "error": "protected_in_group", "message": msg})


def tool_offered_in_group(tool: Tool, gate: dict | None) -> bool:
    """#771 AC2/AC7: whether `tool` may be offered to the model on a personal-assistant group turn."""
    if not isinstance(gate, dict) or tool.data_class != "protected":
        return True
    allowed_cats = gate.get("allowed_categories") or ()
    if tool.data_category and tool.data_category in allowed_cats:
        return True
    unprotected_lower = {s.lower() for s in (gate.get("unprotected_sources") or ()) if isinstance(s, str)}
    if source_id_for_tool(tool, None, None).lower() in unprotected_lower:
        return True
    prefix = f"{tool.skill.lower()}:"
    return any(s.startswith(prefix) for s in unprotected_lower)


def _group_source_allowed(tool: Tool, args: dict | None, out: str | None, gate: dict) -> bool:
    allowed_cats = gate.get("allowed_categories") or ()
    if tool.data_category and tool.data_category in allowed_cats:
        return True
    unprotected_lower = {s.lower() for s in (gate.get("unprotected_sources") or ()) if isinstance(s, str)}
    return source_id_for_tool(tool, args, out).lower() in unprotected_lower


def run_tool(tool: Tool, raw_arguments: str, context: dict) -> str:
    label = f"{tool.skill}/{tool.name}"
    # Built-in runtime tools (relay_message_to_owner, wake_agent) are not adopted skills. A role cannot name "runtime"
    # (the settings route rejects it), so the skill gate must not apply to them.
    if not context.get("smoke") and tool.skill != "runtime":
        refused = skill_action_refusal(context.get("roles"), context.get("caller"), tool.skill, tool.name)
        if refused is not None:
            log_tool_error(label, "reported: role_denied")
            return refused
    if tool.name in _AGENT_TO_AGENT_TOOLS and _child_speaker(context):
        log_tool_error(label, "reported: child_restricted")
        return json.dumps({
            "error": "child_restricted",
            "message": "a child speaker cannot start an agent-to-agent call or errand",
        })
    if len(raw_arguments or "") > MAX_ARGUMENT_CHARS:
        log_tool_error(label, f"arguments too large ({len(raw_arguments)} characters)")
        return "error: arguments too large"
    try:
        args = json.loads(raw_arguments) if raw_arguments else {}
        if not isinstance(args, dict):
            log_tool_error(label, "arguments must be an object")
            return "error: arguments must be an object"
    except Exception as err:
        log_tool_error(label, f"{type(err).__name__}: {err}{_where(err)}")
        return f"error: {err}"[:2000]

    group_gate = context.get("group_privacy") if isinstance(context, dict) else None
    if not context.get("smoke") and isinstance(group_gate, dict) and tool.data_class == "protected":
        if not _group_source_allowed(tool, args, None, group_gate):
            log_tool_error(label, "reported: protected_in_group")
            return protected_group_refusal()

    try:
        out = str(tool.handler(args, context))[:MAX_RESULT_CHARS]
    except Exception as err:
        log_tool_error(label, f"{type(err).__name__}: {err}{_where(err)}")
        return f"error: {err}"[:2000]

    if not context.get("smoke") and isinstance(group_gate, dict) and tool.data_class == "protected":
        if not _group_source_allowed(tool, args, out, group_gate):
            log_tool_error(label, "reported: protected_in_group")
            return protected_group_refusal()

    if isinstance(context, dict) and isinstance(context.get("result_classifications"), list):
        context["result_classifications"].append(classify_tool_result(tool, args, out))
    reported = _reported_error(out)
    if reported is not None:
        log_tool_error(label, f"reported: {reported}")
    return out
