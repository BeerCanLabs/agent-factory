# Creating and Managing Agents: Dual-Mode Hosting Guide

BeerCanLabs Agent Factory supports **dual-mode agent hosting** ([`DESIGN_AUTHORITY.md` §6.18](../DESIGN_AUTHORITY.md), `CF6`, `RT1`):
1. **Configuration-Only Agents (Shared Runtime):** Declarative agents defined by a persona (`soul.md`), memory archetype (`AM1`), roles (`E12`), and composed Python standard library skill packages (`SK1`–`SK5`) running on the shared `factory-agent-runtime` (`RT1`).
2. **Repository-Based Cartridges (Custom Container):** Self-contained git repositories (`cartridge.yaml`, `soul.md`, `Dockerfile`, custom code, and unit tests) built at a pinned 40-character commit SHA into a dedicated OCI container image (`L3`, `L4`).

Both models are first-class citizens of the Agent Factory perimeter (`Gatekeeper`, `Keymaster`, `Executive`, `Property Manager`, `Auditor`, `Accountant`, `Bouncer`, `Timekeeper`, `Registrar`, `Inspector`), and both pass the **Universal Activation Smoke Gate** (`L4`) before taking live traffic.

This guide provides the architectural decision rubric for choosing between the two models, step-by-step build workflows for both tracks, shared runtime rollout operations, an in-place conversion runbook (`POST /api/v1/agents/:id/convert`), and an FAQ covering common operational pitfalls.

---

## 1. Architectural Decision Rubric: Configuration-Only Agents vs. Repository-Based Cartridges (`CF6`, `RT1`)

### Side-by-Side Comparison

| Dimension | Configuration-Only Agent (Shared Runtime) | Repository-Based Cartridge (Custom Container) |
| :--- | :--- | :--- |
| **Core Concept** | Declarative persona (`soul.md`), memory archetype (`AM1`), caller roles (`E12`), and composed Python stdlib skill packages running on the digest-pinned `factory-agent-runtime` (`RT1`). | Self-contained git repository (`cartridge.yaml`, `soul.md`, `Dockerfile`, custom code & unit test suite) built into a dedicated OCI container image (`L3`, `L4`). |
| **Best Suited For** | Personal assistants, domain analysts, operations dispatchers, knowledge oracles, and workflow automatons whose tools are HTTP/API integrations. | Custom execution loops, non-Python languages (TypeScript/Go/Rust), compiled native libraries/C-extensions, custom local binaries, specialized SQLite schemas, and Factory House Staff (`agents/staff/*`). |
| **Creation & Iteration Speed** | **Instant:** Create via `POST /api/v1/agents` or conversationally via `agent-builder`. Soul, role, and memory updates version in place (`PUT /api/v1/agents/:id/settings`) with zero git PR or image rebuild. | **Full SDLC:** Clone template, write code & unit tests, push a 40-char commit SHA, and run the isolated `L3`/`L4` container admission build. |
| **Runtime Maintenance** | **Fleet-Managed:** One admin-approved `PUT /api/v1/runtime` upgrades and smoke-tests all configuration agents automatically with per-agent rollback protection. | **Owner-Managed:** Each repository owns its base image, OS packages, turn loop, and `AM3` notebook rotation updates. |
| **Tooling & Dependencies** | Modular `spec: 1` Python skill packages (stdlib + vendored pure-Python under `vendor/`) reusable across any agent in the fleet. | Any language, runtime, or local binary tool (excluding prohibited cloud/LLM provider SDKs per `E5`/`S1`). |
| **Portability & Export (`CF3`)** | **Full Bundle Portability:** Exports (`GET /api/v1/agents/:id/bundle`) as a self-contained configuration bundle importable (`POST /api/v1/agents/import`) into any factory instance. | **Git + OCI Portability:** Portable via git repository and container registry; configuration bundle export is read-only metadata (`origin: repository`). |
| **Governance & Registration (`CF6`)** | Open to any `operator` or `admin` holding the `agents.create` privilege. | Governed by the `FACTORY_REPOSITORY_AGENT_IDS` allowlist when `FACTORY_NEW_AGENTS_FROM_CONFIGURATION_ONLY` is active (`CF6`). |

### 1.1 When to Choose a Configuration-Only Agent (Default for User, Team & Business Agents)

For most user, team, and business workloads, **Configuration-Only** is the recommended default:
- **Zero Boilerplate:** You do not maintain a git repository, `Dockerfile`, turn loop, or container build pipeline for the agent.
- **Shared Agent Runtime (`RT1`, `RT2`):** The agent executes on the official, digest-pinned `runtimes/agent-runtime` image—a verified Python program that opens memory by archetype (`AM1`–`AM5`), constructs prompts from the soul and conversation history, calls models through the Factory Model API (`M1`), dispatches tool calls to adopted skills, replies on the originating channel (`AM2`), and handles `/mailbox` warm-down polling.
- **Reusable Skill Composition (`SK1`–`SK5`):** When the agent adopts skills, the deployment provider (`factory-skills-builder` on AWS or Docker on Compose) layers those verified skill packages onto the shared runtime base image.
- **Zero-Touch Fleet Upgrades:** When the shared runtime is improved, a single admin rollout (`PUT /api/v1/runtime`) rebuilds and smoke-tests every configuration agent across the fleet.

### 1.2 When to Choose a Repository-Based Cartridge (Custom Container & Specialized Workloads)

A **Repository-Based Cartridge** is the right architectural choice when an agent's requirements intentionally exceed the fixed loop (`RT2`) or pure-Python skill model of the shared runtime:
1. **Custom Turn or Execution Loops:** The agent implements specialized multi-stage state machines, custom context assembly, deterministic pre-/post-processing pipelines, or non-standard execution flows beyond the fixed `RT1` prompt-tool-reply loop.
2. **Non-Python Runtimes or Compiled Native Dependencies:** The agent is written in TypeScript/Node.js, Go, or Rust, or relies on compiled C-extensions, native shared libraries, or system CLI binaries outside the Python standard library.
3. **Bespoke Local Storage Schemas or Sidecar Tooling:** The agent manages custom SQLite domain tables, specialized FTS5 indexing pipelines, or local file processing in `$MEMORY_DIR` beyond the standard `AM1` archetype schemas.
4. **Factory House Staff (`agents/staff/*`):** Platform staff cartridges (`factory-manager`, `agent-builder`, `personal-trainer`) that invoke privileged run-scoped factory endpoints (`/api/v1/runs/:runId/builder`, `/api/v1/runs/:runId/training`).

#### Trade-offs & Governance (`CF6`):
- **Owner-Managed Lifecycle:** Repository owners are responsible for keeping their base image, OS packages, turn loop, and `AM3` volume rotation logic current, and must register a new 40-character commit SHA for code or prompt updates.
- **Allowlist Governance:** When `FACTORY_NEW_AGENTS_FROM_CONFIGURATION_ONLY` is enabled (the default in production), registering a **new** agent ID from a repository (`POST /api/v1/registry/agents`) requires the ID to be listed in `FACTORY_REPOSITORY_AGENT_IDS` (or be a built-in/staff agent); otherwise registration is refused with `HTTP 422 new_agents_use_configuration`. Existing registered repository agents continue to admit new commits and deploy normally, or can be converted in place to Configuration-Only agents at any time ([Section 5](#5-migration-runbook--converting-a-repository-agent-in-place-post-apiv1agentsidconvert-tsk-283)).

---

## 2. Step-by-Step Guide: Building a Configuration-Only Agent

### Step 1: Design the Persona (`soul.md`) & Choose a Memory Archetype (`AM1`)

1. **Draft the Persona (`soul`):** Define the agent's identity, mission, tone, and operational boundaries (up to 64 KiB). Ensure the text is clean of cloud account IDs, ARNs, VPC IDs, or internal infrastructure addresses (`S4`).
2. **Select the Memory Archetype (`memory.archetype` under `AM1`):**
   - `purpose-built`: Stateless, task-focused worker (e.g., webhook triage, one-shot classifier). The runtime shim (`packages/hydrate`) skips object-storage hydration on wake and replication on sleep for zero cold-start storage overhead.
   - `personal-assistant`: Per-user isolated episodic memory (`notebook.db`) keyed by verified `caller.actor` (`AM2`).
   - `team-member`: Shared project- and task-partitioned SQLite workspace memory.

### Step 2: Package & Register Reusable Skills (Optional — When Custom Tools Are Needed)

If your agent needs external API tools beyond baseline conversation, package each capability as a `spec: 1` Python skill (see [`docs/SKILLS.md`](./SKILLS.md)):

1. **Author `skill.yaml` with a mandatory `smoke:` block (`TSK-281`, `L4`):**
   ```yaml
   spec: 1
   id: tavily-search
   version: 1.0.0
   name: Tavily Search
   description: Real-time web search tool.
   language: python
   entry: tavily_search
   requires:
     routes: [tavily]
     credentials:
       - name: TAVILY_API_KEY
         description: API key for Tavily search
   actions:
     - id: execute-search
       route: tavily
       method: POST
       path: /search
       hold: false
   smoke:
     action: execute-search
     input:
       query: ping
     dryRun: true # Required true when action method is POST/PUT/PATCH/DELETE or hold: true
   ```
2. **Pack and Register the Skill Archive:**
   ```bash
   # Validate and create my-skill-1.0.0.tar.gz locally
   factory skill pack ./skills/tavily-search

   # Upload to POST /api/v1/registry/skills (requires skills.register privilege)
   factory skill register ./skills/tavily-search
   ```
3. **Own-Use vs. Fleet Publication (`H7`, `H8`, `A7`):**
   - **Immediate Own-Use:** As soon as the isolated offline checker (`factory-skill-checker`) passes (`tests: "passed"` on `GET /api/v1/skills/:id`), the skill version is **immediately adoptable** by any agent owned by the skill uploader or members of assigned groups—no admin approval required.
   - **Fleet-Wide Sharing:** To publish the skill in the public catalog for all agent owners, request publication (`POST /api/v1/skills/:id/publish`) and have a factory admin approve it (`POST /api/v1/skills/:id/publish/decide` with `{ "decision": "approve" }`).

### Step 3: Create the Agent & Adopt Skills (`POST /api/v1/agents` or `agent-builder`)

#### Method A: Direct Creation via REST API (`POST /api/v1/agents`)

Any user holding the `agents.create` privilege (`operator` or `admin` roles, decision 7) can create a configuration agent:

```http
POST /api/v1/agents
Authorization: Bearer <token>
Content-Type: application/json

{
  "id": "research-assistant",
  "name": "Research Assistant",
  "soul": "You are a research assistant. You search the web and synthesize technical reports...",
  "memory": {
    "archetype": "personal-assistant"
  },
  "roles": [
    {
      "name": "Team",
      "skills": {
        "*": { "allow": ["*"] }
      }
    }
  ]
}
```

- **Creator Becomes Owner:** The authenticated caller is recorded as `owners: [principal.actor]`.
- **Initial State (`PENDING_BUDGET`):** The agent starts with no egress access or budget until an admin sets its policy (`E7`).
- **Admin-Managed Default Skills & Automatic Seeding (`GAP-216`, `SK3`, `CF6`):** Any default skills configured by administrators (`GET/PUT /api/v1/skills/defaults`) are automatically seeded into the agent's initial skills configuration upon creation (with provenance recorded as `approvedBy: "factory:defaults"`).
  - **Explicit Initial Skills (`skills`):** Callers can pass initial skills directly in the creation payload:
    ```json
    "skills": [{ "id": "tavily-search", "version": "1.0.0" }]
    ```
    If an explicit version is specified for a skill that is also a default skill, the explicit version takes precedence ("custom version wins").
  - **Opting Out:** Callers can exclude specific default skills via `"excludeDefaultSkills": ["skill-id"]` or opt out of all defaults via `"includeDefaultSkills": false`. (Bundle imports `POST /api/v1/agents/import` automatically pass `includeDefaultSkills: false` to ensure exact reproduction).
- **Runtime Settings (`runtime`, #961):** `POST /api/v1/agents`, `PUT /api/v1/agents/:id/settings` and bundles accept an optional `runtime` section that only narrows what the shared runtime offers: `backgroundTasks` (`enabled`, `maxConcurrent` 1–4, `maxQueued` 0–8) and `excludeTools` (runtime tool names the agent must not offer, for example `get_preferred_dm`). It grants nothing. `null` removes it.
- **Always Warm (`alwaysWarm`, `RT7`):** `PUT /api/v1/agents/:id/settings {"alwaysWarm": true}` (the agent's owner or an admin; also the **Always ready** switch on the agent's Status tab) keeps one container waiting for the agent, so its next run skips the cold start. Off by default, and it works for agents built from their own code too. `GET .../settings` shows `warm.estMonthlyUsd`, the estimated monthly cost of that container (list prices, not counted against `budgetUsd`), and `warm.secondsToFirstModelCall` for recent runs of both kinds. While it waits, the container has no run token and no memory and makes no model call; it loads the agent's memory when it is given a run. It serves one run, and the next one starts at once. It is replaced every 5 hours and whenever the agent's image or credentials change. It stops while the agent is paused, isolated, out of budget, deploying or retired, starts again by itself afterwards, and waits longer after each crash. The agent's image must contain a factory start-up program (shim) of this version or later. Ledger: `ALWAYS_WARM_ON`/`OFF`, `READY_CONTAINER_STARTED`/`TAKEN`/`STOPPED:<why>`/`FAILED`.
- **Ready pool (`SK4`):** `PUT /api/v1/ready-pool {"enabled": true, "size": 2}` (a factory admin; also **Keep places ready for agents** on the console's agents page) keeps containers of the shared runtime ready for any agent that runs on it. Off by default. An agent built from its own code uses Always Warm instead. How it works and what it may reach: [docs/design/ready-pool.md](design/ready-pool.md).
- **Role Skill Ceiling (`CF2`):** On initial creation via `POST /api/v1/agents`, `roles` may reference any adopted skills (both explicitly supplied skills and automatically seeded default skills). Any role referencing an unadopted skill is rejected with `HTTP 422 unknown_skill`. Additional skills can be adopted post-creation via `POST /api/v1/agents/:id/skills`, and role mappings updated via `PUT /api/v1/agents/:id/settings`:
  ```http
  POST /api/v1/agents/research-assistant/skills
  Authorization: Bearer <owner-or-admin-token>
  Content-Type: application/json

  {
    "skillId": "tavily-search",
    "version": "1.0.0"
  }
  ```

#### Method B: Conversational Creation via `agent-builder` (`POST /api/v1/runs/:runId/builder`)

Operators and admins can also converse with the headless **`agent-builder`** house staff agent (`agents/staff/agent-builder`, `TSK-282`) to design, validate, and publish configuration agents. `agent-builder` calls its run-scoped endpoint `POST /api/v1/runs/:runId/builder`:

1. **`op: "catalog"`:** Lists available approved/accessible skills, model catalog offerings, and valid memory archetypes (`purpose-built`, `personal-assistant`, `team-member`).
2. **`op: "validate"`:** Validates a candidate specification (soul size, archetype, skill version existence, role ceilings) without creating the agent.
3. **`op: "publish"`:**
   ```json
   {
     "op": "publish",
     "spec": {
       "id": "market-analyst",
       "name": "Market Analyst",
       "soul": "You analyze market trends and summarize competitive intelligence...",
       "memory": { "archetype": "team-member" },
       "skills": [{ "id": "tavily-search", "version": "1.0.0" }]
     }
   }
   ```
   - Verifies that the run was initiated by a human caller holding `agents.create` (refuses `SYSTEM` actors).
   - Creates the agent in `PENDING_BUDGET` with the requesting human user as owner.

### Step 4: Admin Policy & Budget Assignment (`PUT /api/v1/agents/:id/policy`)

Before the agent can be deployed or woken, a factory admin grants its allowed models, egress routes, and spend ceilings (`E7`):

```http
PUT /api/v1/agents/research-assistant/policy
Authorization: Bearer <admin-token>
Content-Type: application/json

{
  "models": ["claude-sonnet-4-5", "claude-haiku-4-5"],
  "routes": ["models", "tavily"],
  "hosts": [],
  "budgetUsd": {
    "perDay": 5.00,
    "perMonth": 50.00
  }
}
```

**A model for each kind of work (`modelsByWork`, `M2`, GAP-552).** An agent's scheduled, background and helper work can
run on another of its approved models, for example a cheaper one. Set it in the console's **Models** tab, or:

```http
PUT /api/v1/agents/research-assistant/models
Authorization: Bearer <token of someone who may set this agent's models>
Content-Type: application/json

{ "modelsByWork": { "schedule": "claude-haiku-4-5", "background": "claude-haiku-4-5" } }
```

- `schedule` is a run a schedule started. `background` is a background task the agent runs beside a chat. `helper` is a
  helper this agent starts; it is used, in place of the model the agent names, only when the helper's own approved models
  include it. Anything not named runs on the current model, and so does everything else the agent does.
- Each choice must be in the agent's `models`. A kind left out of the request keeps its choice; `null` clears it.
  Unapproving or retiring a model clears the choices that name it.
- A run started with a model of its own keeps that model. If the chosen model does not answer, the current model is tried
  next, then the primary and the secondary. The agent's current model changes only if it fails too.
- What a run is comes from the factory's run record. A background task runs inside the chat's own run, so there the
  agent's runtime says which calls are background work. All that can do is pick between models the agent is approved for.
- See what each kind of work costs with `GET /api/v1/spend/work`, and check a cheaper model before choosing it:
  `factory-bench --cartridge <dir> --agent <id> --models <current>,<cheaper> --repeat 5` runs the agent's `bench.yaml` five
  times on each and prints the pass rate and the cost per finished task side by side. The cost of failed tries is included.

**Delegated operations (`delegatedOps`, #962).** An admin can let a configuration agent build agents or skills for the
person it is talking to: `"delegatedOps": ["agents.build"]` opens `POST /api/v1/runs/:id/builder` (catalog, validate,
publish) and `"skills.build"` opens `POST /api/v1/runs/:id/skill-builder` (search, validate, register, attach, systems)
to that agent's runs. The shared runtime offers matching tools (`agent_catalog`, `publish_agent`, `search_skills`,
`register_skill_package`, ...) only on a turn with a verified person; cron, smoke, webhook and system turns are refused.

- Every operation runs with the **person's** privileges (`agents.create`, `skills.register`, `skills.adopt.request`, ...).
- Reads and ordinary changes run at once. A **risky** operation waits for the person: the first call answers
  `202 confirmation_required` with a `pendingAction` card (id, summary, expiry). Risk is a policy, not code: the global
  policy's `riskyOps` (edited by an admin on `PUT /api/v1/policies/budget`; until then the default list: publish,
  delete/purge/retire, spend and budget raises, and grants of skills, routes, secrets, roles and sign-in providers) plus
  any keys an agent's own `riskyOps` adds (an agent can only add). Keys are `<set>:<op>` (`agents.build:publish`) or a
  route operationId (`purge_agent`). The person confirms or declines it with their own session on
  `POST /api/v1/agents/:id/pending-actions/:actionId` `{"decision":"confirm"|"decline"}` (list them with
  `GET /api/v1/agents/:id/pending-actions`); an agent cannot. The agent then repeats the identical call with
  `confirmationId` and it runs once. Pending actions expire after 30 minutes.
- Loosening access still goes to Approvals inside the operation (skill adoption requests on publish, system proposals).
- The ledger records `DELEGATED_ACTION_RUN` (an ordinary change), `DELEGATED_ACTION_PENDING`, `_CONFIRMED`, `_DECLINED`, `_EXECUTED` and `_REFUSED` with the agent as
  actor (`agent:<id>`) on behalf of the person (`onBehalfOf`), plus each operation's own row.
- `"factory.setup"` opens `POST /api/v1/runs/:id/setup-action` `{op, params?, body?, confirmationId?}` (runtime tool
  `setup_action`) for first-run configuration: reading which steps are done (`get_first_run_steps`), models (`admit_catalog_model`, `set_default_model`, `probe_model`), spend
  budgets (`set_spend_budgets`, `allocate_agent_budget`, `allocate_submission_budget`, `set_registry_agent_budget`), people and
  access (`create_principal`, `assign_agent_role`, `create_grant`) sign-in (`set_idp_config`, `set_idp_group_mappings`) and house-staff admission (`admit_factory_manager`, `admit_agent_builder`).
  The risky ones (budgets, roles, grants, sign-in, admission) show a card first that states the amounts, subjects and roles; the call
  is validated before a card is drawn. A person with no role is refused with `403` and the names of the admins to ask, before
  any card. After house staff is set up, Chuck Finley (`finley`) is also delegated `factory.setup`. He may read current budgets, budget approvers, and roles (`get_spend_budgets`, `get_agent_policy`, `list_grants`, `list_principals`, `list_agents`, `get_agent_roles`, `get_agent_role_assignments`) and may run only the budget, role, and grant write operations on that same route; models, sign-in, and house-staff admission stay with the Factory Manager. A read runs at once and needs no confirmation.
- `delegatedOps` is per agent only; the global policy refuses it.

### Admitting the Factory Manager in one action (`POST /api/v1/factory-manager/admit`, E5-S9)

An admin admits the house-staff Factory Manager with one call. It uses the same configuration admission as `POST /api/v1/agents` (id `factory-manager`, `personal-assistant` memory) and sets **no budget**: house staff carry no per-agent budget, are never held in `PENDING_BUDGET` and are never blocked as `BLOCKED_BUDGET_EXCEEDED`. Their spend is still recorded, shown as a separate house-staff line in `GET /api/v1/spend` (`houseStaffUsd`) and counted in the factory-wide total and its alerts; the factory-wide cap alerts and an admin decides, it does not stop them. Each house-staff agent does only its own job: one declared privilege set that no role grant, group, skill or configuration change widens; a call outside it is `403 outside_house_staff_job` and ledgered `AUTHZ_DENIED`.

- Admin only (`registry.register`); anyone else gets `403`.
- Idempotent: if the Factory Manager is already admitted the answer is `200` with `alreadyAdmitted: true`. Nothing new is created, a repeat call never writes a second ledger row (a first row that a failed call left missing is written once). The call does re-save the agent's registry record and re-record its configuration version (both unchanged content, so no new version), which repairs an earlier call that failed part way; if an earlier version left the agent held for a budget, the repeat releases it to `PENDING_DEPLOY`.
- Ledgered: the first admission writes `FACTORY_MANAGER_ADMITTED`.
- Needs a healthy model route: the default model's last probe (`POST /api/v1/models/probe`) must have succeeded, or the answer is `409 model_route_not_ready` with a `cause` of `no_default_model`, `model_not_probed` or `model_probe_failed`.

### Step 5: Deploy & The Activation Smoke Gate (`POST /api/v1/registry/agents/:id/deploy`, `L4`)

Once policy and budget are configured, the agent owner or an admin triggers deployment:

```http
POST /api/v1/registry/agents/research-assistant/deploy
Authorization: Bearer <owner-or-admin-token>
```

#### Synchronous vs. Asynchronous Deployment Behavior:
- **Zero Adopted Skills (Synchronous `200 OK`):**
  If the configuration agent has **no adopted skills**, no image layering is needed. The control plane binds the agent directly to the pinned shared runtime image (`FACTORY_RUNTIME_IMAGE`), provisions compute identity, and executes `runActivationSmoke` **synchronously** during the request:
  - On smoke pass: transitions the agent to `SLEEPING`, records `AGENT_DEPLOYED`, and returns `HTTP 200 OK` (`{ ...agent, smoke }`).
  - On smoke failure: rolls back to the previous working image (or marks `ERROR` on first deploy), records `AGENT_SMOKE_FAILED`, and returns `HTTP 502 { "error": "smoke_failed", "message": "..." }`.
- **One or More Adopted Skills (Asynchronous `202 Accepted`):**
  If the configuration agent **adopts one or more skills**, the control plane sets `state: "DEPLOYING"`, returns `HTTP 202 Accepted` immediately, and executes `runDeploy` asynchronously in the background:
  - The deployment provider (`factory-skills-builder` on AWS or Docker on Compose) layers the approved skill packages from `SkillPackageStore` onto the shared runtime base image and pushes `<agentId>-<runtimeCommit12>-<skillsHash12>`.
  - Once built, it runs `runActivationSmoke` before activating the new compute definition.

#### What the Universal Activation Smoke Gate Verifies (`runActivationSmoke`, `TSK-281`):
1. **Isolated Smoke Run:** Boots the candidate container with `trigger: "smoke"` and `factoryKind: "smoke"`.
2. **Temporary Factory Policy & Budget:** Grants temporary model access and a factory-paid smoke budget cap ($0.25/run, $1.00/activation) so smoke verification never consumes the agent's own budget.
3. **Turn 1 — Soul / Model Completion (`smoke: "hello-world"`):** Verifies that the container starts, loads its soul, makes at least one metered model call through `gatekeeper-egress` (`E5`), and finishes with a non-empty `DONE` response.
4. **Turns 2..N — Adopted Skill Verification (`smoke: "skill"`):** Executes each adopted skill's declared `smoke:` block with `context: { smoke: true, dryRun: boolean }` and verifies tool dispatch and egress route audit rows.
5. **Pass or Automatic Rollback:** Passing activates the image (`SLEEPING`, `AGENT_DEPLOYED`). Failing rejects the candidate image, restores the prior working image if one existed, and records `AGENT_SMOKE_FAILED` with container diagnostics.

### Step 6 (Optional): Let Another System Start the Agent (`triggers`, `CF1`, `S1`, `K5`)

A webhook trigger lets a system such as a CI job start the agent with a signed call. The field has the shape a cartridge uses:

```json
"triggers": [{ "type": "webhook", "secretRef": "CI_HOOK" }]
```

- `type` is `webhook`, and an agent has at most one. (Add a schedule or a chat channel in its own place, not here.)
- `secretRef` is a name you choose for the signing secret: capitals, digits and `_`, at most 64. It is never the secret.
- `path` is optional and only a note. The address is always `POST /api/v1/hooks/<agent id>`.

**1. Add the trigger.** Send it in `POST /api/v1/agents`, a bundle, a configuration import, or later:

```http
PUT /api/v1/agents/research-assistant/settings
Authorization: Bearer <admin-token>
Content-Type: application/json

{ "triggers": [{ "type": "webhook", "secretRef": "CI_HOOK" }] }
```

Adding or changing a trigger needs `policy.set`, because it widens who can start the agent. The agent's owner can remove it.

**2. Set the signing secret.** Make one with `openssl rand -hex 32`. The agent's credentials page in the console now asks for it. With the API, `GET /api/v1/keymaster/agents/research-assistant/credentials` lists it, and you send the value to that entry's `action.path`:

```http
POST <action.path>
Authorization: Bearer <owner-or-admin-token>
Content-Type: application/json

{ "value": "<the signing secret>" }
```

The value is write-only. The factory checks calls with it and never gives it to the agent, shows it again, or exports it. Until it is set, every call is refused. Send a new value to rotate it; the old one stops working. Each agent has its own secret, so one secret starts one agent.

**3. Sign each call.** `X-Factory-Signature` is `sha256=` and the hex HMAC-SHA256 of the exact body, keyed with the secret. For GitHub Actions, store the same value as the repository secret `AGENT_HOOK_SECRET`:

```yaml
- name: Start the agent
  env:
    HOOK_SECRET: ${{ secrets.AGENT_HOOK_SECRET }}
    HOOK_URL: https://<your factory>/api/v1/hooks/research-assistant
  run: |
    body=$(jq -nc --arg repo "$GITHUB_REPOSITORY" --arg sha "$GITHUB_SHA" --arg run "$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" \
      '{repo: $repo, sha: $sha, run: $run}')
    sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$HOOK_SECRET" | sed 's/^.* //')
    curl --fail-with-body -sS "$HOOK_URL" \
      -H 'Content-Type: application/json' -H "X-Factory-Signature: sha256=$sig" --data-raw "$body"
```

The body becomes the run's input, up to 256 KB. A started run answers `202` with its `runId`. A missing or wrong signature is `401`. The same body sent again within 10 minutes starts nothing and answers `200` with `"duplicate": true`, so put something in the body that differs for each job, as `run` does above.

**Removing it.** Send `{ "triggers": [] }`. Calls are refused at once. The stored secret stays in the secret manager, so adding the same `secretRef` again uses it until you set a new one.

An export or a bundle carries the trigger and not the secret. An agent copied under a new id needs a secret of its own. A repository agent keeps its triggers in `cartridge.yaml` and is refused here (`422 triggers_from_repository`).

---

## 3. Step-by-Step Guide: Building a Repository-Based Cartridge

When your workload requires custom execution loops, non-Python languages, compiled binaries, custom SQLite schemas, or House Staff privileges, build a Repository-Based Cartridge. For deep implementation patterns and case studies, see the **[Cartridge Developer Guide](./CARTRIDGE_DEVELOPER_GUIDE.md)**.

### Step 1: Verify Eligibility & Allowlisting (`CF6`)

When `FACTORY_NEW_AGENTS_FROM_CONFIGURATION_ONLY=true` is active on the factory:
- Ensure your new agent ID is added to the `FACTORY_REPOSITORY_AGENT_IDS` environment variable on the control plane (or is a built-in/staff cartridge under `agents/staff/*`).
- If an un-allowlisted new ID is submitted to `POST /api/v1/registry/agents`, the factory refuses registration with `HTTP 422 new_agents_use_configuration`.

### Step 2: Scaffold the Repository (`soul.md`, `cartridge.yaml`, Code, `Dockerfile`, Tests)

Create a self-contained repository with the following layout (you can start from `agents/examples/starter-python`):

```text
my-cartridge/
├── soul.md                  # Persona and operational constraints (<64 KiB, S4-clean)
├── cartridge.yaml           # Machine-enforced contract (archetype, triggers, secrets, egress, roles)
├── agent.py                 # Turn loop and custom domain logic
├── requirements.txt         # Dependencies (no cloud or LLM vendor SDKs)
├── Dockerfile               # Container build definition
└── tests/
    └── test_agent.py        # Unit test suite (mandatory for L3/L4 admission)
```

Example `cartridge.yaml`:
```yaml
schemaVersion: "1.0"
id: ops-triage
name: "Operations Triage"
role: "Incident Diagnostics"
prompt: "./soul.md"

memory:
  archetype: team-member     # Required (AM1): purpose-built | personal-assistant | team-member

triggers:
  - type: webhook
    path: /hooks/ops-triage
    secretRef: OPS_WEBHOOK_SECRET
  - type: discord
    secretRef: DISCORD_BOT_TOKEN

secrets:
  requires:
    - name: OPS_WEBHOOK_SECRET
      description: "HMAC signing secret for inbound alert webhooks"

persistence:
  enabled: true
  prefix: "ops-triage"

compute:
  kind: oci
  ref: "ops-triage:latest"
  localCommand: ["python3", "agent.py"]

runtime:
  warmDownSeconds: 300

egress:
  routes:
    - models
    - discord

skills:
  - id: pagerduty-ops
    routes: [pagerduty]

roles:
  Owner:
    skills:
      "*": { allow: ["*"] }
  OnCall:
    skills:
      pagerduty-ops: { allow: ["*"] }
```

### Step 3: Implement the Turn Loop (`M1`, `M2`, `AM1`–`AM5`, `E1`–`E6`)

Your cartridge code must obey the factory perimeter invariants:
- **Input:** Read the initial wake payload from `FACTORY_INPUT` or `/tmp/factory-input.json`.
- **Model Calls (`M1`, `M2`, `E5`):** Call `POST ${FACTORY_MODEL_BASE_URL}/chat/completions` with `Authorization: Bearer ${FACTORY_RUN_TOKEN}` and `"model": os.environ.get("FACTORY_MODEL", "claude-sonnet-4-5")`. Never import `anthropic`, `boto3`, or `google.genai`, and never hardcode a model choice.
- **Notebook & Safe (`AM1`–`AM5`, `E6`):** Store SQLite databases under `os.environ["MEMORY_DIR"]` using `PRAGMA journal_mode=WAL;`, `PRAGMA busy_timeout=5000;`, and `PRAGMA wal_checkpoint(TRUNCATE);` on exit. Rotate notebooks into `$MEMORY_DIR/volumes/<name>/` at `FACTORY_NOTEBOOK_MAX_BYTES` (10 MB) or `FACTORY_NOTEBOOK_MAX_DAYS` (90 days) rather than deleting history (`AM3`).
- **Replies & Mailbox (`AM2`):** Deliver replies according to `replyTo` (`POST /api/v1/runs/${FACTORY_RUN_ID}/reply` for console turns or `${DISCORD_BASE_URL}` for Discord turns), poll `GET /api/v1/runs/${FACTORY_RUN_ID}/mailbox` while warm, and write the final status to `/tmp/factory-result.json`.

### Step 4: Validate Locally

Run contract validation and your unit test suite before pushing:

```bash
npx @beercanlabs/contract validate ./my-cartridge
python3 -m pytest -q
```

### Step 5: Register & Admit a Pinned Commit (`POST /api/v1/registry/agents`, `L3`, `L4`)

Push your commit to git and register the full **40-character commit SHA** (branches and tags are refused):

```http
POST /api/v1/registry/agents
Authorization: Bearer <admin-token>
Content-Type: application/json

{
  "id": "ops-triage",
  "repo": "https://github.com/myorg/ops-triage",
  "commit": "0123456789abcdef0123456789abcdef01234567"
}
```

The Registrar and Property Manager run the isolated admission pipeline (`L3`, `L4`):
1. **Commit Pin Verification:** Clones the exact 40-character SHA (`source_unavailable` if unreachable).
2. **Secret Scan (`S1`):** Scans every tracked file for hardcoded tokens or private keys (`hardcoded_secret` on hit).
3. **Automated Unit Tests:** Executes `python -m pytest -q` or `npm ci && npm test` (`no_tests` if zero tests are collected, `tests_failed` on failure).
4. **OCI Image Build & Push:** Builds the `Dockerfile` and pushes `<agentId>-<commit12>` (`build_failed` / `push_failed` on error).

### Step 6: Assign Policy & Deploy (`PUT /api/v1/agents/:id/policy` & `POST /api/v1/registry/agents/:id/deploy`)

1. Set the agent's model, route, and budget policy via `PUT /api/v1/agents/ops-triage/policy`.
2. Trigger deployment via `POST /api/v1/registry/agents/ops-triage/deploy` (returns `202 Accepted`).
3. If the repository agent has also adopted skill packages, `compose-skills.sh` layers them onto the agent's admitted image (`<agentId>-<commit12>-<skillsHash12>`).
4. The candidate image runs the **Universal Activation Smoke Gate** (`runActivationSmoke`, `L4`). On pass, the agent transitions to `SLEEPING` and records `AGENT_DEPLOYED`.

---

## 4. Admin-Approved Shared Runtime Rollout (`GET /api/v1/runtime`, `PUT /api/v1/runtime`, `TSK-280`, `RT1`)

The shared runtime version is managed as **Factory Data** (`M3`-style, `R1`), persisted in `<registryDir>/_runtime.json`.

### Inspecting Runtime Status (`GET /api/v1/runtime`)

Any authenticated viewer (`agents.read`) can inspect the active runtime version and per-agent rollout status:

```http
GET /api/v1/runtime
Authorization: Bearer <token>
```

Response:
```json
{
  "ok": true,
  "runtime": {
    "repo": "https://github.com/BeerCanLabs/agent-factory",
    "commit": "a28f963ede817225d6cab406e789138291d1d4fd",
    "image": "123456789012.dkr.ecr.us-east-1.amazonaws.com/factory-agent-runtime@sha256:7b92f7e4a1b2c3d4..."
  },
  "agents": [
    {
      "id": "market-analyst",
      "name": "Market Analyst",
      "state": "SLEEPING",
      "deployedRuntime": {
        "repo": "https://github.com/BeerCanLabs/agent-factory",
        "commit": "a28f963ede817225d6cab406e789138291d1d4fd",
        "image": "123456789012.dkr.ecr.us-east-1.amazonaws.com/factory-agent-runtime@sha256:7b92f7e4a1b2c3d4..."
      },
      "upToDate": true
    }
  ]
}
```

### Upgrading the Fleet Runtime (`PUT /api/v1/runtime`)

Upgrading the runtime requires the `runtime.set` privilege (`admin` role):

```http
PUT /api/v1/runtime
Authorization: Bearer <admin-token>
Content-Type: application/json

{
  "repo": "BeerCanLabs/agent-factory",
  "commit": "a28f963ede817225d6cab406e789138291d1d4fd",
  "image": "123456789012.dkr.ecr.us-east-1.amazonaws.com/factory-agent-runtime@sha256:7b92f7e4a1b2c3d4..."
}
```

#### Rollout Guarantees:
- **Digest Pinning Required (`L4`):** The `image` must be pinned by `@sha256:<64-hex>` digest and `commit` must be a 40-character hex SHA. Mutable tags (e.g., `:latest`) are rejected with `HTTP 400 invalid_runtime`.
- **Audit Ledger:** Appends `RUNTIME_VERSION_SET` and `SHARED_RUNTIME_UPDATED` with the admin actor, commit, and payload hash.
- **Automated Fleet Rebuild & Smoke:** Triggers `applyConfig` across all non-retired configuration-hosted agents (skipping any agent currently in `DEPLOYING`):
  - Agents without skills adopt the new base image directly.
  - Agents with skills are rebuilt by `factory-skills-builder` layering their adopted skills onto the new base image.
  - Every candidate image must pass the **Activation Smoke Gate** (`TSK-281`) before compute is switched.
  - On smoke pass: updates `deployedRuntime` and activates the new task definition (`status: "updated"`).
  - On smoke failure: rolls back that specific agent to its previous working image, records `AGENT_SMOKE_FAILED` and `AGENT_DEPLOY_FAILED`, and leaves the agent running its prior runtime (`status: "smoke_failed"`).
- **In the Background, a Few at Once (#336):** The call answers `202` at once and the rollout runs in the background. Google Cloud deploys 4 agents at a time, AWS 2 (more were throttled there), any other provider 1. `agents: ["id", …]` limits the rollout to those agents (a canary): only they get the new runtime, and every other agent stays on the one it has until it is deployed again. While one runs, a `PUT` of the same runtime is refused with `409 rollout_in_progress`.
- **Leaving a Bad Runtime:** A `PUT` of a different runtime supersedes the rollout that runs (`RUNTIME_ROLLOUT_SUPERSEDED`): the old one starts no more agents, its running deploys end, and the new runtime then goes to every agent, those already on the bad one included. With `agents`, only the named ones get it, so leave the list out to take the bad one off all of them. A deploy that never ends holds this up for 5 minutes at most.
- **One More Try:** An agent whose deploy failed is tried once more at the end, alone. One that fails again keeps the runtime it had. When three or more failed, and more than half of all, none is tried again: then it is the runtime.
- **An Agent That Is Being Deployed Already:** It keeps its place in the rollout until that deploy and the one onto the new runtime have ended.
- **A Deploy That Does Not End:** The rollout goes on without that agent after 30 minutes. It stays in `remaining` even when `done` is true, and the next start of the control plane tries it again.
- **Progress:** `GET /api/v1/runtime` shows it as `rollout`: `remaining` are the agents not finished yet, `retry` those of them waiting for their second try, and `done`.
- **Restarts:** The rollout is stored in `<registryDir>/_rollout.json`. A control plane that restarts goes on with the agents that remain (`RUNTIME_ROLLOUT_RESUMED`), as long as the pinned runtime is still the same. An agent that was paused stays paused. One whose deploy was cut off is always deployed again, and is not `upToDate` until then. So is one whose old version could not be put back after a failed deploy. An agent with its own repository goes back to the commit it ran before; a commit whose deploy failed is deployed only when someone asks for it again. If the file cannot be read, the factory starts without it and says so in its log.
- **Helper Runs:** A helper (subagent) run is not an agent. The rollout leaves it alone, and the next one starts on the new runtime.
- **Waiting for the Result:** With `wait: true` the call answers when the rollout is over, with `{ ok: true, runtime, pin, agents, results: [{ id, status: "updated" | "smoke_failed" }] }`.

---

## 5. Migration Runbook — Converting a Repository Agent in Place (`POST /api/v1/agents/:id/convert`, `TSK-283`)

Existing repository agents can be converted one-way in place to configuration agents without losing identity, ledger history, or mind state.

### What In-Place Conversion Preserves:
- **Agent Identity:** Retains the exact same `id` and display name.
- **Ledger Audit Trail:** Preserves all historical ledger rows and hash chains.
- **Ownership & Access:** Preserves `owners`, identity links, and role assignments.
- **Policy & Budgets:** Preserves model grants, route grants (unless uncovered routes are explicitly dropped), budgets, and spend counters.
- **Memory Prefix:** Retains `memoryPrefix` so existing notebooks in object storage remain attached.
- **Connected Channels & Schedules:** Preserves Discord channel bindings and Timekeeper cron schedules.

### Step-by-Step Migration Runbook

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│                       IN-PLACE CONVERSION RUNBOOK                           │
│                                                                             │
│  Step 1: S4 Scrub of soul.md                                                │
│         Remove cloud account IDs, ARNs, VPC IDs, or internal URLs           │
│                                                                             │
│  Step 2: Extract Tools to Python stdlib Skill Packages                      │
│         Vendor pure Python dependencies, declare mandatory smoke: block     │
│                                                                             │
│  Step 3: Upload and Verify Skill Packages                                   │
│         factory skill register -> offline checks (immediately own-use)      │
│                                                                             │
│  Step 4: Pre-flight Coverage & Policy Check                                 │
│         Verify routes, models, and triggers are covered by skills/channels  │
│                                                                             │
│  Step 5: Execute Conversion (POST /api/v1/agents/:id/convert)               │
│         Builds layered image, runs activation smoke gate, commits or rolls  │
│                                                                             │
│  Step 6: Post-Conversion Verification                                       │
│         Send live turn, verify AM1 mind hydration/replication behavior      │
└─────────────────────────────────────────────────────────────────────────────┘
```

#### Step 1: S4 Scrub of `soul.md`
Inspect the repository's `soul.md` and remove any cloud account numbers, ARNs, VPC IDs, or internal DNS hostnames (`S4`).

#### Step 2: Extract Tools into Pure stdlib Python Skill Packages
Package each custom tool from `agent.py` into a `spec: 1` skill directory (see [`docs/SKILLS.md`](./SKILLS.md)) with a mandatory `smoke:` block (`dryRun: true` for mutating `POST`/`PUT`/`PATCH`/`DELETE` or `hold: true` actions) and validate locally via `factory skill pack`.

#### Step 3: Upload and Verify Skill Packages
Upload via `factory skill register ./skills/my-skill-1.0.0.tar.gz` (`POST /api/v1/registry/skills`) and confirm `factory-skill-checker` passes (`GET /api/v1/skills/:id` shows `status: "approved"`). For agents owned by the uploader or assigned group, the skill is immediately eligible for adoption (`H7`, `A7`); for fleet-wide use, request publication (`POST /api/v1/skills/:id/publish`) and have an admin approve it (`POST /api/v1/skills/:id/publish/decide` with `{ "decision": "approve" }`).

#### Step 4: Pre-flight Route Coverage Check
Compare the repository agent's declared routes (`agent.egress.routes`, `agent.skillRoutes`, and `policy.routes`) against the `requires.routes` of the skills you are adopting (plus built-in `models` and `discord`):
- Every route must be covered by an adopted skill, **or** you must pass `"dropUncoveredRoutes": true` in the conversion payload to remove obsolete routes from the agent's policy. Otherwise conversion refuses with `HTTP 422 uncovered_routes`.

#### Step 5: Execute In-Place Conversion (`POST /api/v1/agents/:id/convert`)
Invoke the conversion endpoint (`agents.settings.set` privilege — agent owner or admin, `CF4`):

```http
POST /api/v1/agents/skippy/convert
Authorization: Bearer <owner-or-admin-token>
Content-Type: application/json

{
  "soul": "You are Skippy, a helpful assistant with retrieval tools...",
  "memory": {
    "archetype": "personal-assistant"
  },
  "skills": [
    {
      "id": "knowledge-retrieval",
      "version": "1.0.0"
    }
  ],
  "roles": [
    {
      "name": "Team",
      "skills": {
        "knowledge-retrieval": { "allow": ["*"] }
      }
    }
  ],
  "dropUncoveredRoutes": true
}
```

#### What Happens Internally:
1. Validates that the agent exists, is not a built-in agent, is not retired/purged, has an active policy with at least one route, and is not already a configuration agent (`createdFrom !== 'configuration'`).
2. Validates `soul`, `memory.archetype` (`AM1`), `roles` skill references (`CF2`), and each adopted skill version's approval/visibility status.
3. Automatically seeds admin-managed default skills (`GAP-216`, `SK3`, `CF6`) into the candidate skills list unless an explicit version for that skill ID is present in `skills` or opted out via `"includeDefaultSkills": false` or `"excludeDefaultSkills": ["..."]`.
4. Verifies route coverage against the unified set of candidate skills (`422 uncovered_routes` if uncovered routes exist and `dropUncoveredRoutes !== true`).
5. Snapshots the pre-conversion agent record and policy, sets `createdFrom: 'configuration'`, pins `agent.repo = pin.repo` and `agent.commit = pin.commit` to the shared runtime, and stages `pendingConfig` so the smoke container reads the candidate configuration.
6. **Zero Skills vs. Adopted Skills Build & Smoke:**
   - With zero skills: registers compute on `pin.image` and runs `runActivationSmoke`.
   - With adopted skills: invokes `runDeploy` (`factory-skills-builder` layered image build + `runActivationSmoke`).
7. **On Smoke Pass:**
   - Commits the new versioned configuration record to `config.json` with `source: { repo: pin.repo, commit: pin.commit }`, `skills`, and `agent` settings.
   - Keeps `createdFrom: 'configuration'` and keeps `agent.repo` and `agent.commit` pinned to the shared runtime (`pin.repo`, `pin.commit`).
   - Deletes legacy cartridge-specific fields from the agent record (`skillIds`, `skillRoutes`, `roles`, `admission`, `pendingConfig`, and cartridge release metadata: `installedVersion`, `updateAvailable`, `offeredVersion`, `offeredCommit`, `releaseNotes`, `publishedAt`, `lastCheckedAt`, `stagedVersion`, `stagedCommit`, `pendingDrain`). `repo`, `commit`, and `deployedRuntime` stay pinned to the shared runtime. A failed smoke or build restores the previous release fields with the rest of the repository record.
   - Transitions `state` to `'SLEEPING'`, saves the agent record, and records `CONFIG_VERSIONED`, `AGENT_DEPLOYED`, and `AGENT_CONVERTED` in the ledger.
   - Returns `HTTP 200 OK` with `{ ok: true, id, createdFrom: "configuration", state: "SLEEPING", artifact, deployedRuntime, configurationVersion, smoke: { ok: true } }`.
8. **On Smoke or Build Failure:**
   - Restores the pre-conversion snapshot (previous `createdFrom`, `repo`, `commit`, `artifact`, `state`, `roles`, `skillIds`, `skillRoutes`, `admission`, and `policy`) and re-registers the previous compute definition.
   - Records `AGENT_SMOKE_FAILED` in the ledger and returns `HTTP 502` (`smoke_failed` or `convert_deploy_failed`). The repository agent remains online and operational on its previous image.

#### Conversion Error Reference:
| HTTP Status | `error` Code | Cause & Resolution |
| :--- | :--- | :--- |
| `400` | `builtin_agent` / `invalid_settings` / `invalid_skills` | Built-in agents cannot be converted, or `soul`/`roles`/`skills` schema is malformed. |
| `403` | `skill_private` | A requested skill is private to another owner/group. |
| `404` | `agent_not_found` | No agent with `:id` exists in the registry. |
| `409` | `already_configuration_agent` | Agent already has `createdFrom: "configuration"`. Use `PUT /api/v1/agents/:id/settings` instead. |
| `409` | `policy_required` | Agent has no policy or zero granted routes. Set policy via `PUT /api/v1/agents/:id/policy` first. |
| `409` | `skill_unavailable` | A requested `id@version` is not registered, not `approved`, or is `retired`. |
| `422` | `archetype_required` | `memory.archetype` is missing (`purpose-built`, `personal-assistant`, or `team-member`). |
| `422` | `unknown_skill` | A role in `roles` names a skill ID not included in the conversion `skills` array (`CF2`). |
| `422` | `uncovered_routes` | Existing repository/policy routes are not covered by adopted skills. Adopt the matching skill or pass `"dropUncoveredRoutes": true`. |
| `502` | `smoke_failed` / `convert_deploy_failed` | Candidate image build or activation smoke gate failed; agent was automatically rolled back to its repository image. |

#### Step 6: Post-Conversion Verification
1. **Send a Live Turn:** Send a test turn via Discord or `POST /api/v1/agents/:id/conversation` and confirm normal responses and skill invocations.
2. **Verify Memory Storage Gate (`AM1`):**
   - If `purpose-built`: verify that the runtime shim performs no object-storage mind pull on wake or push on sleep.
   - If `personal-assistant` or `team-member`: verify that `notebook.db` hydrates and replicates cleanly.

### Leftover cartridge release metadata (Chuck / `finley`, #456)

Conversion used to rewrite `repo` and `commit` onto the shared runtime and leave the old cartridge's SemVer fields in place. Chuck (`id: finley`) is the live case: `createdFrom` is already `"configuration"` and `repo` is already `https://github.com/BeerCanLabs/agent-factory`, but the record can still carry SM-finley 1.1.0 (`installedVersion`, `offeredVersion`, `offeredCommit`, `updateAvailable`, `releaseNotes` citing `BeerCanLabs/SM-finley`, `publishedAt`, `lastCheckedAt`). There is no settings API that clears those fields, and this change does not edit a live registry.

**What the factory does on the next control-plane start.** For every agent with `createdFrom: "configuration"` that is not an in-memory helper run, startup deletes the cartridge release keys listed above when any of them is set, then rewrites that agent's registry file (`registryOf().update`, so a built-in with no file is not created). It does not change the runtime pin, model, budget, skills, or mind prefix, and it does not call GitHub. A repository agent is left alone. The same delete runs at the end of a successful `POST /api/v1/agents/:id/convert`. `checkAgentUpdate` returns before `GET /repos/{owner}/{repo}/releases/latest` when `createdFrom` is `"configuration"`, even if `repo` is still an archived cartridge URL such as `https://github.com/BeerCanLabs/SM-finley`.

**Operator check after deploy (no secrets).** Read agent `finley` (`GET /api/v1/agents/finley` or the registry file `<FACTORY_REGISTRY_DIR>/finley.json`). Those release keys are absent. `releaseNotes` does not mention SM-finley. `POST /api/v1/agents/finley/updates/check` stays `409 configuration_agent` and does not request `BeerCanLabs/SM-finley/releases/latest`. The console Updates drawer lists Chuck under **Shared runtime** as configuration-hosted, not as cartridge `v1.1.0`. The fleet row says `shared runtime` and does not offer a GitHub check.

**Clearing the record before that restart.** On the host that holds `FACTORY_REGISTRY_DIR`, delete only these keys from `finley.json` if they are present: `installedVersion`, `updateAvailable`, `offeredVersion`, `offeredCommit`, `releaseNotes`, `publishedAt`, `lastCheckedAt`, `stagedVersion`, `stagedCommit`, `pendingDrain`. Leave `repo`, `commit`, `deployedRuntime`, `createdFrom`, policy, and skills as they are. Do not un-archive [BeerCanLabs/SM-finley](https://github.com/BeerCanLabs/SM-finley) and do not change Chuck's runtime pin. Restart is optional after a hand edit; the next start applies the same delete if any key remains.

**Knowledge profile (separate repository).** `knowledge/agents/finley.md` is in [BeerCanLabs/knowledge](https://github.com/BeerCanLabs/knowledge), not this repo. `resource:` must not present the archived SM-finley repository as Chuck's live home. [BeerCanLabs/knowledge#13](https://github.com/BeerCanLabs/knowledge/pull/13) already retargets `resource:` at `BeerCanLabs/agent-factory` and labels the old cartridge as history. Merge that pull request; do not copy the profile into agent-factory.

### Rosie

Rosie (`agentId: rosie`) is a configuration-only agent on the shared runtime (`CF6`, `RT1`). In the live registry her source is `BeerCanLabs/agent-factory` (the pinned shared runtime) and her memory archetype is `team-member`. Her soul, roles, and skills are factory data in the configuration store. Read them here:

| What | Where |
| :--- | :--- |
| Registry record (`createdFrom`, runtime pin, state) | `GET /api/v1/agents/rosie`, or the registry file `<FACTORY_REGISTRY_DIR>/rosie.json` |
| Soul, roles, and memory archetype | `GET /api/v1/agents/rosie/settings` |
| Adopted skills | `GET /api/v1/agents/rosie/skills` |
| Versioned configuration (pinned source, skills, policy) | Registrar configuration store `<configDir>/rosie/current.json` (`packages/registrar/src/config-store.ts`) |

Changes to her persona and roles go through `PUT /api/v1/agents/rosie/settings`. Skill adoption goes through `POST /api/v1/agents/rosie/skills`. Role work tracked in [#440](https://github.com/BeerCanLabs/agent-factory/issues/440) belongs in that factory config.

`BeerCanLabs/SM-rosie` was archived on 2026-11-27. It is the historical cartridge. Her live configuration is the factory agent config in the table above.

---

## 6. Giving an Agent Its Own GitHub App and Discord Bot (`E5`, #291)

Each named agent gets its own apps, and a company's apps and keys stay in its own factory's secret store. Keys never go in the repository.

**GitHub App (one click on GitHub).** On the agent's credentials page, choose **Create GitHub App** (optionally name the org). The factory sends GitHub a prefilled manifest; approve it on GitHub. GitHub redirects back and the factory stores the app id, private key and webhook secret itself (`GITHUB_APP_<AGENT>_*`). Then `POST /api/v1/keymaster/agents/:id/github-app/installations {"orgs": [...]}` adds the orgs to the chosen list (send `"replace": true` to replace it) and returns an install link per org. The gatekeeper-egress mints one-hour installation keys for chosen orgs only. The manifest asks for contents and pull requests and issues (write) only. An agent that takes app events (it adopted `sdlc-conductor`, or the admin sends `"events": true` to start) also gets checks and commit statuses (read), the `issues`, `issue_comment`, `pull_request`, `check_suite` and `status` events, and an active webhook on its own `/hooks/:agentId`, signed with the app's webhook secret. An agent with a backlog skill (`sdlc-backlog-github`, or `"projects": true`) also gets organization Projects (write) (GAP-257). The PR reviewer (it adopted `sdlc-reviewer`, or `"ci": true`) also gets checks and commit statuses (read), with no webhook or events. **Exact permissions (GAP-431).** A product that knows an agent's minimum permissions can send them to start as `"permissions": {"contents": "read", "pull_requests": "write"}` (permission name to `"read"` or `"write"`, at most 20). The manifest then asks for exactly those plus metadata (read), which GitHub always requires, instead of the set above; events and the webhook are still decided by the agent's skills and the flags. Only these names are accepted: `actions`, `administration`, `checks`, `contents`, `deployments`, `discussions`, `issues`, `metadata`, `packages`, `pages`, `pull_requests`, `repository_projects`, `statuses`, `workflows`, `organization_projects`. Permissions that control the account or its secrets (for example `organization_administration`, `secrets`, `environments`, `members`, `organization_secrets`, webhooks, `security_events`, account permissions) are refused, as is any other name or level, with `400 invalid_permissions` and a message saying why. **Administration (GAP-442).** `"administration": "write"` lets the app create, delete and change the settings of every repo it is installed on, and create new repos in the org; `"read"` lets it read those settings. An agent that creates repos itself needs it. Setting up a product's repo with a person's sign-in (below) does not. It is never added from an agent's skills or the flags: the app gets it only when the admin lists it in `permissions`. GitHub does not let an app's permissions be widened later without an org owner's approval, so ask for it when the app is created. The start's ledger entry records `administration: true` when it is granted (the permission map itself is not stored). The fleet's ops leader (it adopted `sdlc-ops`, or `"workflows": true`) gets an active webhook with only the `workflow_run` event and Actions (read and write, so it can dispatch its deploy and rollback workflows), and the conductor's events only if it is also the conductor: a signed `workflow_run` `completed` of a `workflow_dispatch` run (its own deploy or rollback; push CI, pull request, schedule and Dependabot runs start nothing) from its own app (with its slug stored) wakes it with one `workflow-completed` event for `sdlc-ops-deploy` (repo, run and workflow ids, workflow path, head SHA, triggering event, conclusion, attempt), so it dispatches a deploy or rollback, exits, and is woken by the result instead of polling (#483). `requested`, `in_progress`, a malformed payload and any other event start nothing. **Order:** do not add the Workflow run event to an ops app until the agentic-sdlc `workflow-completed` handler is deployed; until then this is dormant. A newly created ops app subscribes at once, so create it only after that handler is live. **To add this to an existing ops app**, on GitHub open the app's settings, Permissions & events: set Actions to Read and write and tick Workflow run, then save. Each installation's owner must accept the new permission (GitHub emails them, or org settings, GitHub Apps, Review request) before GitHub sends the event. An ops app that already has the factory's webhook keeps its secret, so it needs no re-create; one made before the ops leader took events has no webhook, so create it again with `"replace": true` as below. **To upgrade an app created before this** (or one created without a webhook), create it again: **Create GitHub App** with `"replace": true`. GitHub generates the new app's webhook secret and the factory stores it; install the new app on the org and uninstall the old one. Setting a webhook secret by hand on GitHub's settings page does not work, because the factory checks deliveries against the secret it stored.

**An app that was deleted on GitHub (GAP-579).** When the stored app is gone on GitHub, start creates a new one in its place without `"replace": true`, and its answer has `deletedApp` (the old name) and a `message`. An app that is there is still `409 github_app_exists`, also when GitHub does not answer or does not take the stored key. `GET …/github-app/installations` shows a deleted app with `"deleted": true` and `"error": "app_deleted"`.

**Link a GitHub App that already exists (GAP-432).** If an agent already has its own GitHub App, for example from an earlier system, link it instead of creating a new one: `POST /api/v1/keymaster/agents/:id/github-app/link {"appId": "123456", "privateKey": "<the app's PEM private key>"}`. This needs `credentials.agent.set` on the agent, the same privilege as start. It is a console or CLI call, not an MCP tool, because a private key is never an MCP argument. Before it stores anything, the factory signs an app JWT with the key and asks GitHub `GET /app` which app the key belongs to. The returned id must equal `appId`. The slug comes from GitHub's answer, and a `slug` you send that doesn't match it is refused (`400 app_slug_mismatch`). A key GitHub does not accept for that app is `400 app_key_mismatch`, an id that differs is `400 app_id_mismatch`, and a key that is not an RSA private key in PEM form is `400 invalid_private_key`. An app already stored for the agent (or for the owner) is `409 github_app_exists` unless you send `"replace": true`. The app is stored as the manifest flow stores it: its id, slug and private key under `GITHUB_APP_<AGENT>_*`. No webhook secret is stored, because the factory cannot know an existing app's secret, so `/hooks/:agentId` refuses that app's webhook deliveries. A linked app serves the agent's GitHub calls, but it does not wake the agent on GitHub events. Send `"orgs": [...]` to add the orgs to the chosen list in the same call, as the installations route does. Send `"owner": "<org or user>"` (and optionally `"ownerType"`) to link it as that owner's own app; GitHub must say the app belongs to that account. An owner the first app already serves is refused, and `orgs` cannot be sent with `owner`. The answer is `{ appId, slug, installUrl }`. The key is never returned, logged or ledgered, and the ledger records only `GITHUB_APP_LINKED`, who did it, and for which agent.

**More than one GitHub App: one per owner.** An agent can also hold any number of extra apps, one per owner (an org or a personal account), so it can work in repos owned by orgs where its first app can't be installed (a private app installs only on the account that owns it). Start with `POST /api/v1/keymaster/agents/:id/github-app/start {"owner": "<org or user>", "name": "<34 chars or fewer>"}` (or **Create an additional app** in the console). The factory asks GitHub whether the owner is an org or a user (or send `"ownerType": "org" | "user"`). An org app is created under `/organizations/<org>/settings/apps/new`, and a user app under `/settings/apps/new`, which must be approved while signed in as that user. The callback stores the app under `GITHUB_APP_<AGENT>__OWNER_<OWNER>_*` and records the owner in `github-apps/<agent>.json` (`owners`), leaving the agent's other apps and chosen orgs untouched. Keys are minted from the app of the repo's owner (a user owner's installation is `/users/<login>/installation`), and an owner without its own app keeps using the first app. The callback refuses (stores nothing) when GitHub created the app under a different account or account type than the owner asked for. An owner the first app already serves (in its chosen orgs) is refused with `409 owner_served_by_original_app` unless the start sends `"migrate": true`, which moves that owner off the first app's chosen list; then uninstall the first app from that owner, or each event arrives twice. A GraphQL call with no owner hint uses the first app's only chosen org, never an owner with its own app. A webhook to `/hooks/:agentId` is checked against every one of the agent's app secrets, and every one of the agent's apps counts as its own bot login, so its own labels and comments (through any of its apps) don't wake it again. A GitHub App's id and slug are public, so they're never treated as secret values in env checks.

**Create a repo as the person who asks (GAP-572, GAP-579).** An add-on, such as a product portal, can set up one GitHub repo with one sign-in of the person using it. The factory creates the repo as that person (or takes one that exists), and adds the GitHub App of each named agent to it. GitHub decides what the person may do. No agent runs, and the person's token is used for that one request, revoked and never stored. After that the agents use only their own apps.

People sign in through the **registration app**, a GitHub App of the organization that belongs to no agent. The factory keeps its client id and client secret and throws its private key away, so it can act with this app only through someone who has just signed in. No agent's app needs **Administration** or any other permission for this.

An admin sets it up once:

1. Approve a system with the id `github-sign-in`, `"kind": "http"`, `"upstream": "https://github.com"` and `"oauth": {"kind": "oauth-user", "authUrl": "https://github.com/login/oauth/authorize", "tokenUrl": "https://github.com/login/oauth/access_token", "forAddon": {"name": "<add-on name>", "agents": ["<agent id>", ...]}}`. `agents` lists the add-on's own agents. Only a person signed in through that add-on can use it, only for the apps of those agents, and no agent can be connected to it.
2. Create the registration app. `POST /api/v1/keymaster/github-registration-app/start {"org", "redirectUri", "name"?, "replace"?}` answers `{action, manifest, state}`. `redirectUri` is a page under `https://<factory>/<add-on name>/ui/`. The browser posts `manifest` (as JSON, in a form field of that name) to `action`, and GitHub sends the admin back to `redirectUri` with a code. Then `POST /api/v1/keymaster/github-registration-app/conversions {"code", "state"}` stores the client and answers `{configured, slug, org, installUrl, missingPermissions}`. Both need `credentials.provider.set`, and the admin who started finishes, within ten minutes. The app asks for repository **Administration: write**, **Contents: read**, **Metadata: read** and the organization permission `installation_repositories: write`, and has no webhook. An app that GitHub made under another owner, or with more than that, is refused and not stored.
3. An organization owner opens `installUrl` and installs the app on **All repositories**. If `missingPermissions` is not empty, add those in the app's settings on GitHub first.

`GET /api/v1/keymaster/github-registration-app` says whether the factory has it: `{configured: false}`, or `{configured: true, slug, org, installUrl}`. A client of another app, such as an agent's app used before, does not count. To change the client secret, generate a new one on GitHub and send it to `POST /api/v1/keymaster/providers/github-sign-in/client` with the same client id. To make the app again, send `"replace": true` to the start. Without it, a conversion is `409 registration_app_exists` also when another admin created one since the start.

`GET /api/v1/keymaster/agents/:id/github-app/repo-setup?org=<org>` says what the factory lacks: `registration_app`, or `org` when the app belongs to another organization. It cannot see whether the app is installed, because it has no key to ask with. `POST …/repo-setup/start` takes the repo and the agents and returns GitHub's address for the person. `POST /api/v1/keymaster/github-app/repo-setup/finish {"code", "state"}` does the work and lists what happened, app by app. The agent in the path is the one the caller must be allowed to wake (`agents.wake`); its app is not used for the sign-in. `GET …/repo-setup/apps?repo=<owner>/<name>` says, for the caller who may start and for that repo only, which of the `agents` have their app on it: `{repo, apps: [{agentId, app, installUrl, installed}]}`, where `app` and `installUrl` use the app's name on GitHub now, and `installed` is `null` when GitHub or the key store did not answer or the repo has moved. It changes nothing, may be asked every 5 seconds (the answer is kept for 4 seconds; more than 60 reads a minute by one person are `429`; a kept answer does not count). Each call is for one repo and can be repeated: a repo made by an earlier try is taken up again. While one finish works on a repo, another for the same repo is `409 busy` and can be sent again. GitHub makes a repo from a template only as private or public, so a template with `internal` is refused with `"reason": "template_internal"`.

With the person's token, `finish` also says what is wrong with the registration app, before it changes anything: `registration_app_not_installed` (also when GitHub shows the person nothing in that organization), `registration_app_not_all_repos` or `registration_app_permission` (an owner has to accept its permissions).

**First files of a new repo (GAP-580).** `create.files` is 1 to 10 `{"path", "content"}`, at most 64 KiB each, and `create.filesBy` names the agent, one of `apps`, whose GitHub App commits them. A path is `sdlc.yaml` or `.github/workflows/<name>.yml`. The caller needs `agents.wake` on that agent too, and its app needs **Contents: write**, and **Workflows: write** for workflow files. They are committed to the default branch of a repo the factory has on record as made by this request (its topics alone are not enough: then files and rules are refused), after the apps are added and before the branch rules. A file that is there with the same content is done; one with other content is never overwritten, and then none is written. The answer has `"files": "added"`, `"already"` or `"refused"`. With `"refused"` the code is `files_refused` and the rules are not added. Doing it again, from the start and with the same files, does what is left. Between start and finish the files wait on the factory's disk, in `github-repos/files`. They are removed when the state is used, and otherwise by a later start with files once they are 11 minutes old. Of one person's open starts with files the latest 20 are kept; a finish whose files are gone is `400 state_invalid`.

**Branch rules for a new repo.** `create.ruleset` protects the default branch of a repo this request made: `{"name": "...", "adminBypass": false, "rules": [...]}`. `rules` takes each of `deletion`, `non_fast_forward`, `required_linear_history`, `required_signatures`, `pull_request` and `required_status_checks` at most once, the last two with exactly GitHub's own `parameters`; anything else is refused with `400`. `adminBypass` lets repo admins go around the rules. The rules are added last and hold at once: a later push straight to the default branch is refused by them, so send the first files with the request. The answer has `"ruleset": "added"`, `"already"` or `"refused"`, and a refusal also has the code `ruleset_needs_plan` (the organization's GitHub plan has no rules for private repos) or `ruleset_refused`. The repo and its apps are then there all the same, and doing it again adds the rules. A repo that was there before never gets rules this way.

The request is on disk before the create call, which is not made when it cannot be written (`503`). If GitHub's answer is lost, the same person can do the step again later, and the factory takes the repo up only if it was made within five minutes of that call, has at most the one commit GitHub makes, by that person where GitHub names the author, carries no topic, and no other request for that name was open at that time. For this the person's token reads the repo's commits. Any other repo of that name is left alone (`repo_exists`). `client_secret_refused` means that GitHub does not take the stored client secret any more: store a new one, or create the app again.

The ledger holds `SIGN_IN_TOKEN_ISSUED` before a person's token is used, and `SIGN_IN_TOKEN_REVOKED` or `SIGN_IN_TOKEN_NOT_REVOKED` with the same request id after it. A deploy revokes the tokens in use before the old control plane stops. An `ISSUED` row that nothing closes means that the control plane crashed: that token works until GitHub ends it, or until the person revokes the app under their GitHub settings.

**Discord bot (as automated as Discord allows).** Discord has no API to create an application, so two steps stay manual in the [Developer Portal](https://discord.com/developers/applications): create the application, then reset and copy the bot token. Paste the token on the agent's credentials page (`POST /api/v1/keymaster/agents/:id/discord-app/token`). The factory checks it with Discord, stores it under the agent's declared Discord `secretRef` (else `<AGENT>_DISCORD_BOT_TOKEN`; an agent on the shared `DISCORD_BOT_TOKEN` must declare its own first), and returns an invite link with the declared permissions (`discord.permissions`, default view channels, send messages, read history). `GET /api/v1/keymaster/agents/:id/discord-app` lists the steps and the invite link; it never returns the token.

**Adding another service (`E5.3`).** Each service is an `AppSetupProvider` (`packages/control-plane/src/app-setup-providers.ts`): its steps, whether each is manual, its status and links. A step's action is one of three kinds the console already renders: `secret` (paste once, write-only), `browser-post` (start, then post to the service, as GitHub's manifest does) and `list` (names, such as orgs). Register the provider with `registerAppSetupProvider`; it appears on every agent's credentials page with no console changes. Store values only through the secret store; a provider never returns one. `GET /api/v1/keymaster/agents/:id/app-setup` lists them all.

## 7. FAQ & Common Pitfalls

### 1. Why did registering my repository agent (`POST /api/v1/registry/agents`) fail with `422 new_agents_use_configuration`?
When `FACTORY_NEW_AGENTS_FROM_CONFIGURATION_ONLY` is enabled (`CF6`), the factory only permits new agent IDs to be created as Configuration-Only agents (`POST /api/v1/agents` or via `agent-builder`) unless the ID is explicitly allowlisted.
- **If the agent does not need a custom container:** Create it via `POST /api/v1/agents` (see [Section 2](#2-step-by-step-guide-building-a-configuration-only-agent)).
- **If the agent genuinely requires a Repository-Based Cartridge:** Add the agent ID to `FACTORY_REPOSITORY_AGENT_IDS` in the control plane's environment configuration and retry `POST /api/v1/registry/agents`.

### 2. Why did `POST /api/v1/agents` reject my `roles` definition with `422 unknown_skill`?
Under `CF2`, an agent role may only name skills the agent has **already adopted** (or `"*"`). Because a brand-new agent created via `POST /api/v1/agents` has zero adopted skills at creation time, naming a specific skill ID in `roles` is rejected.
- **Resolution:** Create the agent with `"*"` in `roles` (or omit `roles`), adopt the desired skills via `POST /api/v1/agents/:id/skills`, and then set per-skill role rules via `PUT /api/v1/agents/:id/settings`—or publish the agent via `agent-builder` (`op: "publish"`), which accepts `skills` alongside `roles`.

### 3. Why did my skill package fail offline checks with a `smoke` or `dryRun` error?
Under `TSK-281` (`L4`, `SK1`), every `spec: 1` skill manifest must declare a `smoke:` block (`action`, `input`, and optional `dryRun`), and `factory-skill-checker` executes that handler offline during admission.
- If the smoke action's HTTP method in `actions:` is mutating (`POST`, `PUT`, `PATCH`, `DELETE`) or has `hold: true`, `smoke.dryRun: true` is **mandatory**; omitting it causes admission to refuse the package so activation smoke tests never mutate live external systems.

### 4. Why did `POST /api/v1/agents/:id/convert` fail with `422 uncovered_routes`?
To prevent silent loss of capability during in-place conversion (`CF6`, decision 5), the control plane checks that every route declared in the repository agent's `egress.routes`, `skillRoutes`, and active `policy.routes` is covered by the `requires.routes` of the adopted `skills` (plus `models` and `discord`).
- **Resolution:** Inspect the `uncovered` array in the `422` response. Either include the skill package that declares those routes in `skills`, or pass `"dropUncoveredRoutes": true` to remove the unneeded routes from the agent's policy during conversion.

### 5. Why does my `purpose-built` agent write no files to S3/GCS mind storage?
This is an intentional optimization (`AM1` runtime shim gate, `TSK-283`). When `FACTORY_MEMORY_ARCHETYPE=purpose-built`, `packages/hydrate` skips pulling from and pushing to object storage so stateless task workers start and exit with zero storage latency. If your agent needs persistent episodic memory across wakes, set `memory.archetype` to `personal-assistant` or `team-member`.

### 6. What happens if a shared runtime upgrade (`PUT /api/v1/runtime`) fails smoke for one agent in the fleet?
`PUT /api/v1/runtime` isolates failures per agent (`TSK-280`, `TSK-281`). Every configuration agent whose candidate image passes `runActivationSmoke` upgrades to the new runtime (`status: "updated"`). Any agent whose smoke check fails, and fails again on one more try at the end, is automatically rolled back to its previous working image and runtime commit (`status: "smoke_failed"`, ledgered as `AGENT_SMOKE_FAILED` and `AGENT_DEPLOY_FAILED`) and remains online without blocking the rest of the fleet.

### 7. Why was my agent refused with `409 no_default_model`?
The agent names no model and this factory has no default one (M2). Both ways of adding an agent (`POST /api/v1/agents` and `POST /api/v1/registry/agents`) refuse it and record no agent.
- **Resolution:** An admin sets a default on the console's AI models page, or name a `model` for the agent.

## 8. Raising a Running Agent's Budget

This section is for an agent that is already deployed and in service. For a new agent, set its budget in the policy at Step 4 instead.

**Raise the limit.** There are three ways:
- `PUT /api/v1/budget/agents/:id` with `{ "budgetUsd": { "perDay": 10 } }`. This needs `budget.allocate` and changes only `perDay`/`perMonth`. It rejects `perRun` with a 400.
- The CLI: `/budget <agent> 10 daily`. This uses `PUT /api/v1/registry/agents/:id/budget` and needs `registry.budget.set`.
- `PUT /api/v1/agents/:id/policy` (`policy.set`). It replaces the whole policy, so read it first and send it back with `budgetUsd` raised. This is the only route that sets `perRun`.

Runs that were blocked on the budget continue once the agent is back within its limits.

**When a helper's end wakes its parent.** The factory wakes the parent agent with a `helper-run-ended` run when a helper run ends, at most once per helper. It does not when nobody needs it:
- **The result was read.** A run read the ended helper (`GET /api/v1/runs/:id/subagents/runs/:helperRunId`) or cancelled it, and then itself ended `DONE` with its work finished: it is a job (not a chat turn with a person) and reported a result. The wake is settled as `read`. If its run was already waiting in the queue, that run ends `CANCELLED` with `result.skipped` `not_needed`. It never starts, uses no budget, and is not a failure. The ledger has one `HELPER_RUN_ENDED_WAKE` row that ends in `:read`.
- **The wake stays** when nobody read the result, or when the run that read it failed, was stopped, timed out, reported no result, or ran out of steps (`output.stopped`), and when it is a chat run. An agent runtime from before the 40 steps of a job does not report `output.stopped`, so there a job that ran out of steps counts as finished: put the agent on the current runtime. The run woken then may read all helpers of the same parent run. When it ends `DONE`, the wakes of those it read are settled too.
- **An agent that leaves the work to the wake** must not read or cancel an ended helper and then end `DONE`: for the factory that helper is then handled. Reading one that still runs changes nothing.

**Owed helper wakes.** A wake that is refused because the agent is over its budget (`budget_exceeded`), paused (`agent_paused`) or isolated (`agent_isolated`) stays owed in `helper-wakes.json`. Any other refusal is final. There are no timers.
- **Refused for the budget.** Any write of the agent's budget, through any of the three routes above, delivers these wakes once, if the agent is then back within its limits. If it is still over them, the wake stays owed.
- **Refused because the agent was paused or isolated.** RESUME (`POST /api/v1/agents/:id/resume`, CLI `/resume <agent>`, privilege `agents.resume`) delivers these.
- **When the day or month budget window rolls over,** nothing fires. To deliver the wakes then, write the agent's budget (the same value works), or they go out at the next control-plane start.
- **The fleet `paused` state** (`fleet.state.set`) is separate. An agent's RESUME does not change it, and the ops skill refuses a wake that arrives while the fleet is paused.

**Stopping a helper.** A run stops a helper run it started with its own run token: `POST /api/v1/runs/:id/subagents/runs/:helperRunId/cancel`, the `cancel_subagent_run` tool on `/mcp/run`, or the shared runtime's built-in `cancel_helper` tool, which an agent has when its policy lists `subagents`. A helper that already ended is left as it ended. Any other run is refused with `403 not_your_helper_run`.

**Longest message.** A message to an agent and a helper's task may each be up to 200,000 characters and reach the model whole. Anything longer is refused with `413` and the limit. The factory never shortens it.

> **RESUME only lifts a pause or an isolation.** From any other state it returns `409 agent_not_paused` and changes nothing. To clear `ERROR`, or to restart a built-in agent, use reset (`/reset <agent>`). A valid RESUME also starts the agent's next queued run.

---

## 9. Headless Neck Integration & Fleet Lifecycle (MCP, OpenAPI, Purge Deprovisioning)

### 9.1 The Headless Neck: Unified REST & MCP Projections

Every agent in the fleet is accessible through the **Headless Neck** (`plans/headless-neck.md`):
- **Canonical REST API**: `/api/v1/*` documented by OpenAPI 3.1 at `GET /api/v1/openapi.json`.
- **Principal MCP (`POST /mcp`)**: Connect AI clients (Claude Desktop, Cursor, VS Code) to manage the fleet, inspect spend, or converse with agents via the `agents_converse` tool. Tool schema available at `GET /api/v1/mcp/schema.json`.
- **Conversational Agent MCP (`POST /mcp/agents/:id`)**: Direct MCP server projection for an individual agent.
- **Run MCP (`POST /mcp/run`)**: Container-scoped MCP server answering requests from running agents holding a `FACTORY_RUN_TOKEN`.
- **OAuth 2.1 Authorization Server**: Implements RFC 7591 dynamic client registration, RFC 7636 PKCE, RFC 8707 audience-scoped short-lived access tokens (`fk_at_`), rotating refresh tokens (`fk_rt_`), RFC 9728 Protected Resource Metadata at `/.well-known/oauth-protected-resource`, and multi-client `mcp:<client_id>` device families.

### 9.2 Agent Purge & Cloud Deprovisioning (`POST /api/v1/registry/agents/:id/purge`)

When an agent has reached the end of its lifecycle, `POST /api/v1/registry/agents/:id/purge` completely deprovisions its cloud resources and deletes it from the registry:
1. **Built-in Protection**: Built-in cartridges (those marked `category: builtin`, such as `echo-agent`) refuse purge with `400 builtin_agent`.
2. **Runtime Teardown**: Running compute containers are stopped.
3. **Cloud Infrastructure Teardown**: The property manager executes cloud provider cleanup:
   - **IAM Execution & Task Roles**: Deletes `AgentTaskRole-<agentId>` and `AgentExecutionRole-<agentId>` and detaches attached policies.
   - **ECS Task Definitions**: Deregisters all active revisions in families matching `agent-<agentId>` and `agent-<agentId>-<skillsHash>`.
   - **ECR Container Images**: Batch-deletes all repository tags matching `<agentId>-<commit>` (with optional `<skillsHash>`).
4. **Credential & OAuth Purge**: Revokes and deletes agent-linked user OAuth tokens in Keymaster.
5. **Fail-Closed Safety**: If cloud deprovisioning encounters an unexpected error, the call fails closed with `502 cloud_teardown_failed` before deleting agent state or registry entries.
6. **Result**: On success, the agent is removed from memory and disk configs, returning `200 OK` with `{ ok: true, id: "<agentId>", teardown: { deletedRoles: [...], deregisteredTaskDefinitions: [...], deletedImageTags: [...] } }`.
