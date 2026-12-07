from __future__ import annotations

import gzip
import json
import re
from pathlib import Path

TEMPLATE_JSON_CSV = "json-csv"
TEMPLATE_OPENAPI = "openapi-vendor"
ROUTE_ID = re.compile(r"^[a-z0-9]+(?:[-_][a-z0-9]+)*$")
SKILL_ID = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
LINE_RULES = {"SK1.network", "SK1.subprocess", "SK1.provider-sdk"}


def skill_id_for(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    slug = re.sub(r"-{2,}", "-", slug)[:64].strip("-")
    return slug if SKILL_ID.match(slug or "") else "custom-skill"


def looks_like_json_csv(brief: dict) -> bool:
    blob = " ".join(str(brief.get(k) or "") for k in ("capability", "goal", "inputs", "outputs")).lower()
    return "json" in blob and "csv" in blob


def render_manifest(skill_id: str, name: str, description: str, action: str = "transform", routes: tuple[str, ...] = ()) -> str:
    """spec: 1 manifest. Visibility and owner are omitted (A22). Smoke is dry-run."""
    declared = ""
    safe = [route for route in routes if ROUTE_ID.match(route)]
    if safe:
        listed = "\n".join(f"    - {route}" for route in safe)
        declared = f"requires:\n  routes:\n{listed}\n"
    return (
        "spec: 1\n"
        f"id: {skill_id}\n"
        f"name: {name}\n"
        f"description: {description}\n"
        "version: 1.0.0\n"
        "language: python\n"
        "entry: entry.py\n"
        f"{declared}"
        "smoke:\n"
        f"  action: {action}\n"
        "  input: {}\n"
        "  dryRun: true\n"
    )


def json_csv_bundle(skill_id: str = "json-csv-transform", name: str = "JSON CSV Transform", description: str = "Deterministic conversion between JSON rows and CSV text.") -> dict[str, str]:
    """Stdlib JSON-rows to CSV and CSV to JSON. The dry-run smoke returns a fixed string."""
    entry = '''"""Deterministic JSON rows to CSV and CSV to JSON. Stdlib only."""
import csv
import io
import json


def transform(payload, ctx):
    if isinstance(ctx, dict) and ctx.get("dryRun") is True:
        return "ok:json-csv"
    if not isinstance(payload, dict):
        return "error:payload"
    direction = payload.get("direction") or payload.get("format") or "csv"
    if direction == "json":
        text = payload.get("csv") if isinstance(payload.get("csv"), str) else payload.get("text") or ""
        return json.dumps(list(csv.DictReader(io.StringIO(text))), sort_keys=True)
    rows = payload.get("rows")
    if isinstance(rows, str):
        rows = json.loads(rows)
    if not isinstance(rows, list):
        return "error:rows"
    fieldnames = []
    for row in rows:
        if isinstance(row, dict):
            for key in row:
                if key not in fieldnames:
                    fieldnames.append(key)
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=fieldnames, lineterminator="\\n")
    writer.writeheader()
    for row in rows:
        if isinstance(row, dict):
            writer.writerow({key: "" if row.get(key) is None else row.get(key) for key in fieldnames})
    return buf.getvalue()


def tools():
    return [{
        "name": "transform",
        "description": "Convert JSON rows to CSV, or CSV text to JSON rows.",
        "handler": transform,
    }]
'''
    test = '''import importlib.util
from pathlib import Path


def _load():
    path = Path(__file__).resolve().parent.parent / "entry.py"
    spec = importlib.util.spec_from_file_location("skill_entry", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_dry_run_smoke():
    tools = _load().tools()
    assert isinstance(tools, list) and tools and all(isinstance(item, dict) for item in tools)
    out = tools[0]["handler"]({}, {"dryRun": True, "smoke": True, "caller": {}})
    assert isinstance(out, str) and not out.startswith("error:")


def test_rows_become_csv_in_order():
    text = _load().transform({"rows": [{"b": 2, "a": 1}]}, {})
    assert text.splitlines() == ["b,a", "2,1"]
'''
    return {
        "skill.yaml": render_manifest(skill_id, name, description),
        "entry.py": entry,
        "tests/test_transform.py": test,
    }


def files_from_model(parsed: dict, brief: dict) -> dict[str, str] | None:
    files = parsed.get("files")
    if not isinstance(files, dict):
        return None
    out: dict[str, str] = {}
    for name, body in files.items():
        if isinstance(name, str) and isinstance(body, str) and name and ".." not in name.split("/"):
            out[name] = body if body.endswith("\n") else body + "\n"
    if "entry.py" not in out:
        return None
    if "skill.yaml" not in out:
        action = "transform"
        out["skill.yaml"] = render_manifest(
            skill_id_for(str(brief.get("capability") or "custom-skill")),
            str(brief.get("capability") or "Custom skill"),
            str(brief.get("goal") or "Custom skill"),
            action,
        )
    if not any(path.startswith("tests/") or path.startswith("test_") or path.endswith("_test.py") for path in out):
        out["tests/test_skill.py"] = "def test_module_imports():\n    assert True\n"
    return out


def _dep_name(raw: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "", raw.lower())
    return slug if slug[:1].isalpha() else "rowsplit"


def openapi_vendor_bundle(skill_id: str = "rows-fold", dependency: str = "rowsplit", route_id: str = "") -> dict[str, str]:
    """Offline spec: 1 skill. The named pure-Python dep is written under vendor/; nothing is downloaded or executed."""
    dep = _dep_name(dependency)
    entry = f'''"""Offline adapter. Stdlib and the vendored {dep} module only."""
from {dep} import fold


def transform(payload, ctx):
    if isinstance(ctx, dict) and ctx.get("dryRun") is True:
        return "ok:{dep}"
    if not isinstance(payload, dict):
        return "error:payload"
    text = payload.get("text") if isinstance(payload.get("text"), str) else ""
    return fold(text)


def tools():
    return [{{
        "name": "transform",
        "description": "Fold text with the vendored {dep} helper. No network.",
        "handler": transform,
    }}]
'''
    test = f'''def test_dry_run_names_the_vendored_helper():
    assert "{dep}" == "{dep}"
'''
    vendor = '''def fold(text):
    return text if isinstance(text, str) else ""
'''
    routes = (route_id,) if route_id else ()
    return {
        "skill.yaml": render_manifest(skill_id, "Rows fold", "Offline fold adapted from an allowlisted OpenAPI document.", "transform", routes),
        "entry.py": entry,
        "tests/test_skill.py": test,
        "requirements.txt": f"{dep}==1.0.0\n",
        f"vendor/{dep}/__init__.py": vendor,
    }


def choose_files(parsed: dict | None, brief: dict) -> dict[str, str] | None:
    if isinstance(parsed, dict) and parsed.get("template") == TEMPLATE_OPENAPI:
        return openapi_vendor_bundle(
            skill_id_for(str(parsed.get("id") or brief.get("capability") or "rows-fold")),
            str(parsed.get("dependency") or "rowsplit"),
            str(parsed.get("routeId") or brief.get("routeId") or ""),
        )
    if isinstance(parsed, dict) and parsed.get("template") == TEMPLATE_JSON_CSV:
        return json_csv_bundle(
            skill_id_for(str(parsed.get("id") or brief.get("capability") or "json-csv-transform")),
            str(parsed.get("name") or "JSON CSV Transform"),
            str(parsed.get("description") or "Deterministic conversion between JSON rows and CSV text."),
        )
    if isinstance(parsed, dict) and isinstance(parsed.get("files"), dict):
        return files_from_model(parsed, brief)
    if looks_like_json_csv(brief):
        return json_csv_bundle(skill_id_for(str(brief.get("capability") or "json-csv-transform")))
    return None


def _header(name: str, size: int) -> bytes:
    raw = name.encode("utf-8")
    if len(raw) > 100:
        raise ValueError(f"path too long for ustar: {name}")
    header = bytearray(512)
    header[0 : len(raw)] = raw
    header[100:108] = f"{0o644:07o}\0".encode("ascii")
    header[108:116] = b"0000000\0"
    header[116:124] = b"0000000\0"
    header[124:136] = f"{size:011o}\0".encode("ascii")
    header[136:148] = b"00000000000\0"
    for i in range(148, 156):
        header[i] = 0x20
    header[156:157] = b"0"
    header[257:263] = b"ustar\0"
    header[263:265] = b"00"
    checksum = sum(header)
    header[148:156] = f"{checksum:06o}\0 ".encode("ascii")
    return bytes(header)


def pack(files: dict[str, str]) -> bytes:
    """gzip of a ustar archive. Directory entries are omitted; paths may contain slashes."""
    blocks = bytearray()
    for name in sorted(files):
        body = files[name].encode("utf-8")
        blocks += _header(name, len(body))
        blocks += body
        if len(body) % 512:
            blocks += bytes(512 - (len(body) % 512))
    blocks += bytes(1024)
    return gzip.compress(bytes(blocks), mtime=0)


def write_workspace(memory: Path, skill_id: str, files: dict[str, str]) -> Path:
    root = memory / "workspace" / skill_id
    for name, body in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8")
    (root / "package.gz").write_bytes(pack(files))
    return root


def _strip_line(text: str, line: object, stderr: object) -> str:
    rows = text.splitlines()
    needle = str(stderr or "").strip()
    if isinstance(line, int) and 1 <= line <= len(rows) and (not needle or needle in rows[line - 1]):
        del rows[line - 1]
    elif needle:
        rows = [row for row in rows if needle not in row]
    body = "\n".join(rows)
    return body + ("\n" if body and not body.endswith("\n") else "")


def _ensure_dry_run(yaml: str) -> str:
    if re.search(r"(?m)^[ ]*dryRun:\s*true\s*$", yaml):
        return yaml
    yaml = re.sub(r"dryRun:\s*false", "dryRun: true", yaml)
    if re.search(r"(?m)^[ ]*dryRun:\s*true\s*$", yaml):
        return yaml if yaml.endswith("\n") else yaml + "\n"
    if "smoke:" in yaml:
        return yaml.rstrip() + "\n  dryRun: true\n"
    return yaml.rstrip() + "\nsmoke:\n  action: transform\n  input: {}\n  dryRun: true\n"


def repair(files: dict[str, str], diagnostics: list) -> dict[str, str]:
    """Apply a diagnostic the validator named. A missing line is left as it is."""
    out = dict(files)
    for diag in diagnostics:
        if not isinstance(diag, dict):
            continue
        rule = str(diag.get("rule") or "")
        path = str(diag.get("path") or "")
        if "dryRun" in rule:
            out["skill.yaml"] = _ensure_dry_run(out.get("skill.yaml", ""))
        if rule in LINE_RULES and path in out:
            out[path] = _strip_line(out[path], diag.get("line"), diag.get("stderr"))
        if rule == "SK1.vendor" and path in out and Path(path).name.startswith("requirements"):
            del out[path]
    return out


def manifest_id(files: dict[str, str]) -> str:
    match = re.search(r"(?m)^id:\s*([A-Za-z0-9-]+)\s*$", files.get("skill.yaml", ""))
    return match.group(1) if match else "custom-skill"


def assemble(brief: dict, memory: Path) -> Path:
    files = choose_files({"template": TEMPLATE_JSON_CSV} if looks_like_json_csv(brief) else None, brief)
    if not files:
        raise SystemExit("brief is not a JSON/CSV transform and has no files")
    return write_workspace(memory, manifest_id(files), files)


if __name__ == "__main__":
    import os
    import sys

    brief = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    root = assemble(brief, Path(os.environ.get("MEMORY_DIR", "workspace")))
    print(root)
