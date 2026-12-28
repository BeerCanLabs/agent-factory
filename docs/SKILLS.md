# Skills: A Guide for Skill Authors and Operators

A **skill** is a reusable, self-contained package of agent capabilities (such as tools, API integrations, and helper logic) that agents in the BeerCanLabs Agent Factory can adopt.

In the factory's dual-mode hosting model ([`docs/CREATING_AGENTS.md`](./CREATING_AGENTS.md), `CF6`, `RT1`), skill packages are the primary way to equip **Configuration-Only Agents** on the shared runtime (`runtimes/agent-runtime`) with custom external tools, and they can also be adopted by **Repository-Based Cartridges** ([`docs/CARTRIDGE_DEVELOPER_GUIDE.md`](./CARTRIDGE_DEVELOPER_GUIDE.md), `SK4`).

Skills are distributed and registered as immutable, content-addressed archives (`.tar.gz`) stored by SHA-256 hash. The factory operates completely offline during checks and builds: dependencies are vendored, no network access is permitted during admission or container composition, and packages never include committed secrets or cloud provider SDKs.

---

## 1. Skill Packages & The Manifest (`skill.yaml`)

Every skill package is a gzip tar archive (`.tar.gz`) containing at its root a `skill.yaml` manifest specifying `spec: 1`, Python code, vendored dependencies, and tests.

### Package Limits & Validation (A1, A19)
- **Archive size**: At most 5 MiB compressed.
- **Extracted size**: At most 20 MiB expanded.
- **File limits**: At most 500 entries, at most 2 MiB per entry.
- **Path limits**: At most 255 characters per path; paths must be relative and POSIX-compliant (no `..`, no leading `/`, no backslashes).
- **Prohibited entries**: No compiled binaries (`.pyc`, `.so`, `.pyd`, `.dll`, `.dylib`, `.exe`), no `.git/` directories, and no `__pycache__/`.
- **Pure-stream**: Single gzip stream with standard tar headers; pax and GNU long-name headers are refused.
- **Mandatory Smoke Gate (`smoke`) (TSK-281)**: The manifest must declare a `smoke` block (`action`, `input`, and optional `dryRun`). Mutating actions (`POST`/`PUT`/`PATCH`/`DELETE` in `actions:`) and actions requiring approval (`hold: true`) require `dryRun: true`; otherwise admission is refused.
- **Activation smoke is always a dry run (#342)**: when an agent is activated or moved to a new runtime, the factory runs every skill smoke with `dryRun: true` whatever the manifest says. A skill's dry run must confirm it loaded and its route is configured without calling the outside service, so an update never prints, sends, or books anything. If the call does reach a dependency that is down (5xx or unreachable), the factory ledgers `AGENT_SMOKE_DEPENDENCY_DOWN` (route + upstream status) and the activation continues; a route a dry run did not call is ledgered as `AGENT_SMOKE_ROUTE_NOT_EXERCISED`. The hello-world check and runtime failures (action not loaded, crash, timeout, budget) still block and roll back.

### The Manifest Specification (`spec: 1`)

```yaml
spec: 1                             # Contract specification version (required, must be 1)
id: tavily-search                   # Kebab-case identifier (lowercase letters, digits, single hyphens, max 64 chars)
version: 1.0.0                      # Semantic version (immutable once registered)
name: Tavily Search                 # Human-readable display name
description: Real-time search tools for web discovery.
language: python                    # Python 3.11+
entry: tavily_search                # Python module name or relative file path to load tools()

requires:                           # Declarations of required resources (grants nothing by itself)
  routes: [tavily]                  # Gatekeeper egress route IDs
  credentials:
    - name: TAVILY_API_KEY
      description: Platform credential for Tavily search API
  models: [claude-haiku-4-5]       # Model catalog IDs if model completions are used

actions:                            # Declarative description of external HTTP actions
  - id: execute-search
    route: tavily
    method: POST
    path: /search
    hold: false                     # false = autonomous; true = human approval required

smoke:                              # Mandatory smoke test specification (TSK-281, L4)
  action: execute-search            # Action ID from actions: or declared tool name
  input:                            # Argument dictionary passed to tool handler
    query: ping
  dryRun: true                      # Required true if action is mutating (POST/PUT/PATCH/DELETE) or has hold: true

# parallelTools: [find_event]       # Optional: tool names that may run at the same time (read-only skills only, see below)

source:                             # Optional provenance metadata (untrusted informational record)
  repo: https://github.com/BeerCanLabs/skills
  commit: 0123456789abcdef0123456789abcdef01234567
```

> [!NOTE]
> Under `spec: 1`, the manifest **drops** `visibility` and `owner` (A22). Ownership is bound at upload time to the authenticated user, and visibility is determined by publishing status and group assignment.

### What declaring an action does (E11)

An agent may take only the actions a policy owner approved for it, and only a declared action can be approved. List every
action the skill takes at a system, reads included, with the narrowest path that covers it.

- **Approval.** Approving a skill for an agent also approves the actions it lists, at the systems the agent's policy
  already allows. Allowing a system later approves what is listed there at that time. An action added in a new version is
  approved with that version. An agent's own code lists its actions under `egress.actions` in `cartridge.yaml`.
- **Everything else is refused** with `403 action_not_declared` or `403 action_not_granted`, and is recorded.
  `GET /api/v1/egress/undeclared-actions` and the console's Security screen list the last 7 days.
- **Hold.** `hold: true` makes a person approve each such request (E9). An admin can add a hold to one action for one
  agent, or take an approved action away, on the agent's Rules tab or with `PUT /api/v1/agents/:id/action-grants`. The
  change applies to the next request, without a redeploy. A hold the skill declares cannot be taken off.
- **Not covered here:** model calls (E5), MCP tools (the policy's `tools`), chat posts through a `buzz` route, and add-on
  services (AS6) have their own rules, and so do the factory's own agents.

On the first start with this version, an agent that already existed keeps the declared actions at the systems its policy
allows. Anything it does that nothing declares is refused from then on.

### Tools that may run at the same time (`parallelTools`, RT8)

When a model asks for several lookups in one turn, the runtime runs them one after another. A skill that only reads can opt in to running them together: name the tools in `parallelTools`, by the `name` that `tools()` gives them.

- Every action the skill declares must be `GET` or `HEAD`, and it must declare at least one. Otherwise the version is refused.
- Every named tool must exist. The factory's checks load the skill and refuse a name that `tools()` does not return.
- The person who approves the version sees the list, in the console and in the version record (`manifest.parallelTools`).
- Results come back in the order the model asked. A tool that is not named still runs alone.
- Each named handler runs in its own thread, so it must not change shared state.

Without the field, nothing runs together.

---

## 2. Directory Layout & Vendoring (A2)

Packages are self-contained and run offline. Any external pure-Python dependencies must be vendored under a `vendor/` subdirectory:

```
my-skill/
├── skill.yaml
├── my_skill/
│   ├── __init__.py                 # Exposes tools() -> list[dict]
│   └── search.py
├── vendor/                         # Pure-Python third-party packages (no native extensions)
│   └── requests/
└── tests/
    ├── __init__.py
    └── test_search.py              # unittest or pytest test cases
```

### Tool Definition (`entry`)
The Python entry module must define a `tools()` function returning a list of tool definitions:
```python
def tools():
    return [
        {
            "name": "search_web",
            "description": "Searches the web for given query terms",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "The search query"}
                },
                "required": ["query"],
            },
            "handler": handle_search,
        }
    ]

def handle_search(arguments: dict, context: dict) -> str:
    query = arguments.get("query", "")
    # Outbound requests must use gatekeeper egress routes (e.g. TAVILY_BASE_URL)
    return f"Results for {query}"
```

---

## 3. Packaging & Registration (A5, A6)

### Using the Factory CLI

The Factory CLI (`@beercanlabs/factory-cli`) provides commands to inspect, package, and upload skills:

```bash
# Package a skill directory into a conforming .tar.gz archive:
factory skill pack ./skills/my-skill

# Package and immediately upload/register to the factory:
factory skill register ./skills/my-skill
```

### Using the REST API

Users with the `skills.register` privilege (admins and agent owners) register skills by streaming the `.tar.gz` archive directly as `application/gzip`:

```bash
curl -X POST "https://<factory-host>/api/v1/registry/skills" \
  -H "Authorization: Bearer $FACTORY_TOKEN" \
  -H "Content-Type: application/gzip" \
  --data-binary @my-skill-1.0.0.tar.gz
```

On success, the factory responds with `HTTP 201 Created` and the skill version record. The package is verified defensively in memory, written to the content-addressed `SkillPackageStore`, and queued for offline checks.

---

## 4. Isolated Offline Checks (A7, A14, A20)

Once uploaded, the factory checks the package in an isolated build environment (AWS CodeBuild, GCP Cloud Build, or local container runner) completely isolated from the network:

1. **Manifest Integrity**: Validates `spec: 1` structure, semver, kebab-case id, and design rules.
2. **Secret Scan (S1)**: Refuses packages containing hard-coded credentials, private keys, or API tokens. Scans all files including `vendor/`.
3. **Provider SDK Gate (E5)**: Prohibits direct imports or dependencies on cloud/AI vendor SDKs (`boto3`, `anthropic`, `openai`, `google.genai`, etc.). All model access must go through the Gatekeeper Egress.
4. **Network Perimeter (E1)**: Code may not hard-code external hostnames or IPs. All outbound traffic routes through designated `*_BASE_URL` Gatekeeper endpoints.
5. **Syntax & Entry Verification**: Confirms that all Python files parse cleanly and the `entry` module exists.
6. **Automated Test Execution**: Tests in `tests/` run offline using `unittest` or `pytest`. Both the skill root and `vendor/` are placed on `sys.path`.
7. **Smoke Handler Execution (TSK-281)**: `SKILL_CHECK_SCRIPT` executes the handler for `smoke.action` in an isolated subprocess with `smoke.input` and `context={"smoke": True, "dryRun": smoke.dryRun}`. The check confirms that the handler runs without unhandled exceptions, honors `dryRun`, and returns a bounded, valid string result.

---

## 5. Governance: Ownership, Groups, and Publishing

### Content Ownership (H4)
Whoever uploads a package is recorded as its **owner**. Ownership grants full management of that skill:
- Uploading subsequent versions (`skills.version.add`).
- Assigning the skill to groups (`skills.assign`).
- Requesting public publication (`skills.publish.request`).
- Retiring the skill (`skills.retire`).
- Transferring ownership (`skills.transfer`) to another user, requiring recipient acceptance (A24).

### Groups (H5, H6, A10, A18)
Admins can create groups and assign roles to them. When an owner assigns a skill to a group, members of that group gain the privileges carried by the group's roles over that skill.
For example, members of a group with the built-in `skill-owner` role can add versions, retire, and manage assignments for any skill assigned to that group.

### Guardrails Gate & Own-Use Adoption (H7, A7)
A skill version can be given to an agent once the factory's automated checks have passed **and a person with the right to approve skills has approved it** (`POST /api/v1/registry/skills/:id/versions/:version/approve`). This holds for the skill owner's own agents too. An approved version can be adopted by any agent owned by the skill's owner or members of assigned groups. An agent keeps a version it already has. This is in force until the factory's isolated dry run is in place (DESIGN_AUTHORITY.md §6.14 SK1).

### Publishing Workflow (H8, H9)
To make a skill available to the entire fleet (all agent owners):
1. The skill owner or a group member requests publication (`POST /api/v1/skills/:id/publish`).
2. A factory admin reviews the skill status (`GET /api/v1/skills/:id`) and code (using read-only inspection `GET /api/v1/skills/:id/versions/:version/package/files`) and approves publication (`POST /api/v1/skills/:id/publish/decide` with `{ "decision": "approve" }`).
3. Once published, the skill is visible in the public catalog, and any agent owner can adopt it.
4. New versions uploaded by the owner for a published skill are published automatically, but each one waits for a person's approval before it is offered to agents (SK1). Publishing a skill does not approve its versions.

---

## 6. Adoption & Container Composition (SK4, A14)

Agents adopt skills via deployment configuration (`POST /api/v1/agents/:id/skills`).

When an agent configuration with adopted skills is deployed:
1. The provider admission builder (`landing-zones/aws/compose-skills.sh`) fetches each pinned skill by its immutable `packageHash` from the `SkillPackageStore`.
2. The package archive is verified against its SHA-256 hash and unpacked into `/opt/factory/skills/<id>/`.
3. A consolidated manifest is generated at `/opt/factory/skills.json`.
4. A container layer is built and pushed as `<agent>-<commit>-<skills-hash>`.
5. At runtime, the agent runtime loads `/opt/factory/skills.json`, adds each skill's root and `vendor/` to `sys.path`, and registers tool handlers with the model turn loop.

### The Activation Smoke Gate (TSK-281, L4)
Before any candidate image layer containing adopted skills is activated for an agent, the factory executes the candidate container in smoke mode (`runActivationSmoke`):
- **Turn 1**: Executes baseline hello-world agent turn verifying model completion through Gatekeeper Egress (`E5`).
- **Turns 2..N**: Executes each adopted skill's declared `smoke:` action against the live container, always with `dryRun: true` (#342).
- **Verification**: The candidate container must dispatch the tool, inject smoke context, and complete without errors. A required route the dry run did not call is ledgered as `AGENT_SMOKE_ROUTE_NOT_EXERCISED`; an outside dependency that is down (5xx/unreachable) is ledgered as `AGENT_SMOKE_DEPENDENCY_DOWN` and does not fail the activation.
- **Rollback on Failure**: If the hello-world turn fails, or an adopted skill fails its smoke turn for a runtime reason, the deployment aborts, the failure is ledgered (`AGENT_SMOKE_FAILED`), and the agent rolls back to its prior healthy image without downtime.

---

## 7. Admin-Managed Default Skills (`GAP-216`, `SK3`, `CF6`)

Administrators can configure a baseline catalog of **Default Skills** (`GET /api/v1/skills/defaults`, `PUT /api/v1/skills/defaults`) that newly created or converted configuration agents automatically inherit:

### Configuration & Eligibility
- **Privileges**: Reading default skills requires `skills.read` (all roles); configuring defaults requires `skills.defaults.set` (`admin` only).
- **Public & Approved Only**: Every configured default skill version `{ id, version }` must be public, approved, and unretired (`canAdopt(registry, '__default__', id, version).ok`). Unapproved, private, retired, or missing skills are rejected with `HTTP 409` or `HTTP 404`.
- **Atomic Persistence (`R1`, `GAP-056`)**: Persisted atomically to `skill-defaults.json` in the registry directory and served from memory.
- **Audit Ledger**: Setting default skills appends a cryptographic action `'DEFAULT_SKILLS_SET'` to the factory ledger.

### Automatic Seeding Workflow
1. **Agent Creation (`POST /api/v1/agents` and `agent-builder` `publish`)**: Configured default skills are automatically seeded into initial agent configuration with provenance recorded as `approvedBy: "factory:defaults"`.
2. **Repository Conversion (`POST /api/v1/agents/:id/convert`)**: Converted repository agents automatically adopt default skills unless overridden or opted out.
3. **Custom Version Wins**: If the creation or conversion payload explicitly specifies a version for a default skill, the explicitly requested version is used instead.
4. **Opting Out**: Callers can opt out of individual default skills via `"excludeDefaultSkills": ["id"]` or opt out entirely via `"includeDefaultSkills": false`. (Bundle imports `POST /api/v1/agents/import` automatically pass `includeDefaultSkills: false` to ensure exact reproduction).
5. **Post-Creation Lifecycle**: Once seeded, default skills become regular agent adoptions. Skill upgrades (`SK5`) and removals (`SK6`) remain strictly owner-controlled: default skills are never forced back onto existing agents if upgraded or removed from fleet defaults.
6. **Automatic Catalog Pruning**: If a skill version is retired (`POST /api/v1/registry/skills/:id/retire`), revoked/rejected, or unpublished, any matching default skill entries are automatically pruned from defaults.

### Console UI
- In the Console **Skills** catalog view, default skills display a `Default · <version>` badge.
- Administrators can toggle default status or select the default version for any public, approved skill directly from the expanded skill card.

---

## 8. Language Support (RT2)

**Skills are Python only. That is the current implementation, not a design limit:** the factory's skill checks and runtime run Python 3.11+. Other languages may be supported in future updates to the checks and runtime.

