# Agent Factory — Architectural Specification

Canonical architecture: [POSITION_PAPER.md](./POSITION_PAPER.md). This file is the implementation spec. On conflict, the paper wins.

---

## 1. Separation of concerns

The **Agent Factory** is hosting, plumbing, governance, and lifecycle. **Agent Garrison** (and any other UI) is a privileged client of the factory control plane. Garrison is not a structural dependency.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│  PRIVILEGED CLIENTS (optional overlays)                                     │
│  Garrison C2, CLIs (claude code, codex, agy), Web UIs                       │
└──────────────────────────────────────▲──────────────────────────────────────┘
                                       │ REST / WebSocket / MCP
┌──────────────────────────────────────┴──────────────────────────────────────┐
│  AGENT FACTORY KERNEL                                                       │
│  ├── Cartridge registry (soul.md, surface.yaml, secrets.manifest.yaml)      │
│  ├── Scale-to-zero compute + wake routing                                   │
│  ├── Secret binding (BYO Vault / AWS SM / GCP SM)                           │
│  ├── Persistent mind (object-storage hydrate / replicate)                   │
│  ├── Egress gatekeeper-egress (only route out: meter, budget, tools, credentials)     │
│  └── Immutable execution ledger                                             │
└──────────────────────────────────────▲──────────────────────────────────────┘
                                       │ hosts, does not author
┌──────────────────────────────────────┴──────────────────────────────────────┐
│  PORTABLE CARTRIDGES (example set in agents/)                               │
│  FinOps Officer, Librarian, MedDoc, Factory Mechanic, Compliance Officer    │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Cartridge contract

Adopters define an agent cartridge using either the primary unified contract or the legacy multi-file manifest:

### Primary: Unified Cartridge Manifest
```
my-agent/
├── soul.md                  # job description, persona, tone, mission, boundaries
├── cartridge.yaml           # employment contract: schemaVersion, triggers, secrets.requires, persistence, compute, skills
├── bench.yaml               # optional performance rubric: deterministic test cases
├── agent.py / worker.mjs    # hands & eyes: task reasoning and tool execution
└── Dockerfile               # container packaging
```

### Legacy: Multi-file Manifest
```
my-agent/
├── soul.md                  # identity, persona, tone, purpose, boundaries
├── surface.yaml             # ingress: cron, webhook, queue, http, discord
├── secrets.manifest.yaml    # requires: [NAME, ...] — never values
├── skills.yaml              # optional MCP peripheral allowlist
├── identity.yaml            # optional: daemon | on_behalf_of
└── artifact.yaml            # portable compute pointer (OCI / serverless / managed engine)
```

`skills.yaml` (or `skills` in `cartridge.yaml`) is **not** a factory-hosted code library. Ordinary skills ship inside the artifact. MCP entries are environmental peripherals, bloated tools, or centralized stateful security.

The factory does not import agent logic. Example cartridges under `agents/` are fixtures, not kernel modules.

---

## 3. Kernel capabilities

### 3.1 Always available, not always on

Agents consume zero active compute when idle. A `surface.yaml` trigger or control-plane `wake` request scales the instance from zero, runs the work, persists mind, and scales back to zero.

### 3.2 Ephemeral compute, persistent mind

Local disk is disposable. On cold start the factory hydrates memory from object storage and continuously replicates out.

### 3.3 Secret binding, not secret storage

The cartridge declares names. The factory fetches values from the adopter’s secrets manager and injects them at boot. The factory is not a vault. An MCP gatekeeper-egress must not store API credentials.

### 3.4 Agent shim and health

There is no sidecar container. Every agent image runs under the factory shim (`packages/hydrate/dist/shim.js`, the entrypoint of `runtimes/generic`), which has no security role:

- hydrates mind from object storage, replicates it every `FACTORY_MIND_SYNC_SECONDS` and on exit;
- points stock SDKs at the gatekeeper-egress (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `DISCORD_BASE_URL`) with the run token as their API key;
- heartbeats `POST /api/v1/runs/:id/heartbeat` with worker RSS every `FACTORY_HEARTBEAT_SECONDS`;
- reports `failed` if the worker exits non-zero without reporting.

A run that has sent a heartbeat and then goes silent for `FACTORY_HEARTBEAT_TIMEOUT_MS`, or reports RSS over `FACTORY_MAX_RSS_MB`, has its compute halted and is parked in `BLOCKED_UNHEALTHY`, with a `crash` event routed to MedDoc. `FACTORY_CRASH_LOOP_THRESHOLD` consecutive failed runs within 10 minutes pause the agent until an operator resumes it.

A run doing background work beside its chat (docs/design/background-work.md) heartbeats with `{"busy": true}`: while it is `WORKING` and younger than 4 hours, that starts its idle window again (still bounded by the operator's run cap), so the work is not timed out between messages. A console turn takes up to 4 answers (the reply, then background results); after that its turn id is spent.

Health and throughput are OpenTelemetry metrics (`factory.runs.*`, `factory.run.duration`, `factory.health.events`, `factory.gatekeeper-egress.*`) exported over OTLP when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. They are never written to the ledger. Overlays such as Garrison poll the REST surface; the factory does not push to them.

### 3.5 Tamper-evident execution ledger

Append-only store of tokens, costs, MCP invocations, and system actions, with actor/authorization. Answers "what did the agent do, and who authorized it?" Garrison and FinOps *read* this API; they do not own it.

**Zero-knowledge flush:** the write path is a closed schema (metadata + `payloadSha256`). Prompt text, MCP params, and Discord bodies are hashed, never stored. Bound secret *values* are masked before a row is hashed or written.

**Hash chain:** every row carries `seq`, `prevHash` and `hash = sha256(prevHash + "\n" + canonical(row))`. Editing, deleting or reordering any row breaks the chain from that `seq` on. `GET /api/v1/ledger/verify` recomputes the chain from disk (409 on failure), and the control plane refuses to start on a chain that does not verify rather than append on top of it. The control plane is the single writer.

**Write-once anchor:** every `FACTORY_LEDGER_CHECKPOINT_SECONDS` (and on shutdown) the rows since the last checkpoint are shipped to `FACTORY_LEDGER_WORM_URI`. On AWS this is an S3 bucket with Object Lock in COMPLIANCE mode (`ledger_retention_days`), so the checkpoint — rows included — cannot be deleted or overwritten by anyone before retention ends. `verify` checks that the local chain lands on every checkpoint hash, which catches truncation and a history rewritten from genesis. Tamper-*evident* locally, tamper-*proof* for everything already checkpointed.

**Segments:** the live file is sealed at `FACTORY_LEDGER_SEGMENT_ROWS` rows (default 100,000) or when its month is over, once every row is checkpointed. The sealed file is kept unchanged beside the ledger, and the next segment's first row chains to its last. A ledger that fails verification is archived the same way, and spend, token caps and one-time facts are rebuilt from every segment (DESIGN_AUTHORITY.md LG2, LG3). `GET /api/v1/ledger` without a time range answers with the rows held in memory (this month, and at least a week) after the latest older row of each action per agent; give `from` or `to` for older rows.

**Single writer:** the control plane holds a lease before it serves, writes or relies on any state: a file beside the ledger, or, where instances share no disk, the object `FACTORY_LEDGER_LEASE_URI` names (`gcs://<bucket>/<object>`, in a bucket without a retention policy). A starting instance first reads what it can from the buckets while the holder still serves, then asks the holder of a shared lease to hand over, and after that reads again only what changed (`FACTORY_DATA_STORE_URI` names the bucket mounted at `FACTORY_DATA_DIR`; unset, the state files are read after the handover). `FACTORY_DATA_DIR` keeps the factory's other state apart from the ledger's directory.

### 3.6 API / MCP surface

The control plane is the only ingress point to the factory kernel. Routes expect an `Authorization: Bearer <token>` signed by the `FACTORY_AUTH` IdP and validated against `FACTORY_OIDC_*`.

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/healthz`, `/api/v1/health` | none | liveness |
| POST | `/api/v1/registry/agents` | admin | Register a new agent Cartridge. Validates source and secrets. Enters `PENDING_BUDGET` or `PENDING_DEPLOY` (if auto-approved by Policy Engine). |
| POST | `/api/v1/registry/agents/:id/deploy` | admin | Cloud provision the agent (e.g. create ECS Task Definition) and launch to production. |
| POST | `/api/v1/registry/agents/:id/retire` | admin | Begin retirement holding period ("scream test"). Triggers/compute disabled ($0 cost); state preserved. |
| POST | `/api/v1/registry/agents/:id/reinstate` | admin | Abort retirement during holding window; restore agent to active state. |
| POST | `/api/v1/registry/agents/:id/purge` | admin | Permanent teardown: destroy task definitions, purge vault secrets, archive mind to cold storage. |
| GET | `/api/v1/registry/agents` | viewer | View all registered agents and their deployment state. |
| GET | `/api/v1/agents` | viewer | cartridge catalog |
| POST | `/api/v1/agents/:id/runs` (alias `/wake`) | operator | start a run: **202** + run; body `{input?, callbackUrl?}`; 412 on missing secrets; 409 if paused/isolated |
| POST | `/api/v1/agents/:id/pause\|resume\|isolate` | operator | kill-switch |
| GET | `/api/v1/runs`, `/api/v1/runs/:runId` | viewer | run status |
| GET | `/api/v1/runs/:runId/logs` | viewer | container log lines for one run (`limit` default 200, cap 1000, `cursor`). 404 `no_logs` when the run never started. 501 `logs_unsupported` when the provider cannot read logs. 502 `logs_unavailable` when the cloud read is denied, with no ARN in the body. MCP `get_run_logs`. |
| POST | `/api/v1/runs/:runId/cancel` | operator | stop a run |
| GET | `/api/v1/runs/:runId/input` | run token | agent fetches its input. `job: true` beside `input` says that the run is not a chat turn with a person: the factory decides it from how the run was started, never from the input |
| GET | `/api/v1/runs/:runId/agent-config` | run token | the run's own configuration (soul, memory, skills). A helper/subagent run (`<template>.helper.<hash>`) is served its helper template's configuration. |
| GET | `/api/v1/runs/:runId/mailbox` | run token | long-poll follow-up messages during warm window (`?timeout=ms`); `job: true` on a message that is the factory's own news |
| POST | `/api/v1/runs/:runId/result` | run token | agent reports `{status: succeeded\|failed, output?, error?}`. A succeeded helper/subagent run includes `output.reply`: the model's final assistant text, capped, which a parent (for example sdlc-reviewer) reads from the run result. Smoke runs already include `reply`. A succeeded run that a caller woke through the API with `input.keepReply` set to `true`, and that has no reply address, includes `output.reply` too: the final answer, at most 100,000 characters, with its end kept when it is longer. A run that is not a chat turn (an API wake, webhook, schedule, another agent or a helper) and used all its model steps before it was finished still succeeds, with `output.stopped` set to `step_limit` and no `output.reply`. Other ordinary runs store no reply; they deliver on the channel. |
| POST | `/api/v1/hooks/:id` | cartridge secret | webhook trigger, creates a run |
| GET | `/api/v1/ledger` | viewer | audit query |
| POST | `/api/v1/ledger` | ingest | metadata-only event write |
| GET | `/api/v1/metrics`, `/metrics` | viewer | runtime and ledger telemetry (active runs, agent states, spend) |
| POST | `/mcp` | viewer; or a live run token (temporary shim, #510; remove when [agentic-sdlc #132](https://github.com/BeerCanLabs/agentic-sdlc/issues/132) lands) | Principal MCP telemetry and operational query surface (tools: `query_ledger`, `verify_ledger`, `spend`, `list_runs`, etc.). A live run token on exactly this path, with no read-only or toolset headers, is served like `POST /mcp/run`. `/mcp/readonly` and `/mcp/x/*` still refuse run tokens. |
| POST | `/mcp/run` | run token | container run-token MCP surface for in-flight subagents and model slot inspection |
| GET/PUT | `/api/v1/policies/budget` | admin | Read (`policy.budget.read`) and set (`policy.budget.set`) the system budget policy. |
| GET/PUT | `/api/v1/agents/:id/policy` | viewer / admin | egress policy (routes, models, tools, per-agent budget, TPM). GET sends the revision as `ETag` (body with `?include=revision`); PUT with `revision` or `If-Match` is refused with 409 `policy_revision_conflict` when stale |
| GET | `/api/v1/approvals?state=pending` | viewer | held tool calls |
| POST | `/api/v1/approvals/:id` | approver, the run's requesting user, or an owner of the agent (see Roles) | `{decision: approve\|reject}` |
| PUT | `/api/v1/agents/:id/owners` | admin | `{owners: ["cloudflare:alice@example.com", ...]}` the agent's owners, a new configuration version |
| GET | `/api/v1/config/export[?agent=:id]` | admin; an owner for its own agent | configuration snapshot, all agents or one |
| GET | `/api/v1/identity-links` | admin | Discord ids linked to people |
| PUT/DELETE | `/api/v1/identity-links/:provider/:id` | admin | `{actor}` link or unlink a Discord id to a principal (ledgered) |
| GET/POST | `/api/v1/me/identities` | viewer (`identity.self`) | the caller's own channel links; add `{provider, id}` goes through the channel proof registry and is refused with 403 `channel_proof_unavailable` (ledgered) for a channel with no proof flow |
| DELETE | `/api/v1/me/identities/:provider/:id` | viewer (`identity.self`) | unlink one of the caller's own links (ledgered); another person's or unknown id is 404 and the attempt is ledgered |
| GET | `/api/v1/gatekeeper-egress/runs/:runId` | gatekeeper-egress | run state, agent kill-switch state, policy, spend |
| POST | `/api/v1/gatekeeper-egress/approvals`, `.../:id/consume` | gatekeeper-egress | open / use a one-shot approval |

**Policy Payload Schema:**
The `PUT /api/v1/policies/budget` and `PUT /api/v1/agents/:id/policy` endpoints expect a JSON object:
```json
{
  "routes": ["openai", "anthropic"],
  "models": ["gpt-4o", "claude-3-5-sonnet"],
  "budgetUsd": {
    "perRun": 0.50,
    "perDay": 10.00,
    "perMonth": 300.00
  },
  "tokensPerMinute": 50000
}
```

**Runs.** Every wake (manual, webhook, cron, event route, gatekeeper-ingress) creates a run: `QUEUED → STARTING → WORKING →` one of `DONE`, `FAILED`, `TIMED_OUT`, `CANCELLED`, or `PRE_FLIGHT_MISSING_SECRET`. One run per agent executes at a time; others queue. Runs persist on disk (`FACTORY_RUNS_DIR`) and are reconciled on restart: remote tasks (ECS) are re-adopted or finished from DescribeTasks, in-process tasks are marked `FAILED`. The agent receives `FACTORY_RUN_ID`, `FACTORY_URL` and a short-lived `FACTORY_RUN_TOKEN` valid only while its run is live. The default is HS256 (`FACTORY_RUN_TOKEN_KEY`). `FACTORY_RUN_TOKEN_ALG=ES256` (off unless set) mints an AS-signed JWT (`kid`, `iss`, `aud: agent-factory:run`, `sub` = run id, 6 h) that the control plane verifies via the public JWKS, and still accepts HS256 until those tokens expire. Leave the flag off until gatekeeper-egress verifies the same tokens (#764). On a terminal state the factory POSTs to `callbackUrl` (https, public addresses only) with `x-factory-signature: t=<unix>,v1=hex(HMAC-SHA256(FACTORY_CALLBACK_SIGNING_KEY, "<t>.<body>"))`. On ECS, cartridge secrets come from the task definition's Secrets Manager `secrets` block under `factory/<env>/<NAME>`, the same names pre-flight checks via `FACTORY_SECRETS_AWS_PREFIX`; RunTask overrides carry only run metadata. A `helper-run-ended` run whose helper's end was read by a job that then ended `DONE` with a result and its work finished ends as `CANCELLED` from `QUEUED`, with `result.skipped` `not_needed`, and never starts.

The same surface is exposed as MCP tools. Per-container fake `/v1/mcp/agents` JSON is not MCP and is not the factory catalog.

**Auth and roles.** The control plane refuses to start without auth configured (`FACTORY_AUTH=none` works only with `FACTORY_INSECURE_NO_AUTH=1`). Humans use OIDC: the JWT signature is verified against the IdP's JWKS, plus iss, aud and exp; roles come from `FACTORY_OIDC_ROLES_CLAIM` (default `roles`), optionally mapped through `FACTORY_OIDC_ROLE_MAP`. Services use `service:<name>` factory API keys (`fk_`), whose roles come from grants; after cutover (S11) `FACTORY_TOKENS` and `FACTORY_ADMIN_EMAILS` are not used (a deployment that still sets `FACTORY_ADMIN_EMAILS` gets one startup log line saying it is ignored), and every person's or service's roles come from factory grants (including `domain:<domain>` grants). `FACTORY_TOKEN` is a legacy admin token. An internal service on a private host can exchange a signed STS `GetCallerIdentity` at `/token` for a 10-minute `service:<name>` access token (`FACTORY_WORKLOAD_IDENTITIES`); that grant is not listed in public discovery.

The factory authorization server consents coarse scopes (`openid`, `profile`, `email`, `mcp`, `api`, `agents:read`, `agents:converse`, `agents:manage`, `skills:manage`, `grants:manage`, `keys:manage`, `admin`, `offline_access`). A third-party client is never offered `admin`, `grants:manage`, or `keys:manage` (D-2). First-party heads on `factory.<domain>` (Console, Garrison, Web Chat, Connect) carry a first-party flag and skip the consent screen. Scopes only narrow the person's live grants. Legacy `fk_` and `fk_at_` keys keep working. `mcp:full` is no longer advertised.

| Role | Can |
|---|---|
| `viewer` | list agents, read ledger, MCP read tools |
| `operator` | viewer + wake/pause/resume/isolate, conversation handoff |
| `approver` | viewer + approve held actions |
| `ingest` | `POST /api/v1/ledger` only (actor forced to the token's name, server timestamp) |
| `admin` | everything except the two gatekeeper-egress-only privileges |
| `agent-owner` | on its own agents only: wake, pause and resume; read and export the configuration; supply credentials and start or import connections; decide held actions when the run has no requesting user. Derived from the agent's `owners`, never read from a token or a claim |
| `requester` | decide held actions and tool approvals of the run it started (the Discord author the ingress reported, linked to a person by an admin). Derived, never read from a credential |

Roles map to privileges, never a user to a privilege. The table is built into `packages/bouncer`, which every control-plane route asks through one named privilege; the Gatekeeper authenticates and the Bouncer authorizes. The global `admin` and `approver` roles decide any agent's held action; the requester and the owners are added on top.

Every ledger action row records the authenticated principal as `actor` (`oidc:<email>`, `token:<name>`, `webhook:<agent>`, or `factory:<subsystem>` for self-initiated actions). Webhooks authenticate with the cartridge's `secretRef` (header `x-factory-secret`), not a factory bearer. gatekeeper-ingress's presence API requires `GATEKEEPER_INGRESS_TOKEN`; the gatekeeper-egress command API requires `GATEKEEPER_EGRESS_TOKEN`, and both fail closed.

Discovery payload (control plane):

```json
{
  "id": "agent-id",
  "name": "Human-Readable Agent Name",
  "role": "Functional role",
  "state": "IDLE | WORKING | PAUSED | ISOLATED | BLOCKED_FOR_HUMAN | ERROR | RETIRED_PENDING_PURGE | RETIRED",
  "model": "optional",
  "provider": "gcp-cloud-run | aws-ecs | local",
  "artifact": "oci://..."
}
```

`sectorId` and other overlay geometry belong to Garrison, not the factory schema.

### 3.7 Policy lives in the kernel

Budgets, model and route allowlists, tool allowlists and approval requirements are admin-set per agent (`PUT /api/v1/agents/:id/policy`) and enforced by the factory. Policy is deny-by-default: an agent with no policy has no egress. A `budget.alert` is raised when recorded spend reaches a limit, and otherwise the first time an agent is refused in a budget period (the run, the UTC day or the UTC month). Cartridges such as FinOps and MedDoc *consume* factory events (`budget.alert`, `crash`) to recommend and diagnose; they are not the enforcement point.

### 3.8 Egress gatekeeper-egress and network isolation

For complete specification of the zero-trust perimeter, dual reverse/forward proxy, and egress schema, see [docs/NETWORK_ISOLATION_AND_EGRESS.md](./docs/NETWORK_ISOLATION_AND_EGRESS.md).

One fleet-wide gatekeeper-egress (`packages/gatekeeper`) is the only route out of the agent network. The gatekeeper-egress operates as both a **reverse proxy** (via Base URL rewrites for LLMs and Discord) and a **forward proxy** (via `HTTP_PROXY`/`HTTPS_PROXY` with HTTP `CONNECT` tunneling for arbitrary external APIs like GitHub, Notion, etc.). Agents authenticate using their run token (`x-api-key`, `Authorization: Bearer`, `x-factory-run-token`, or `Proxy-Authorization`).

The gatekeeper-egress:

- verifies the run token (HS256, shared `FACTORY_RUN_TOKEN_KEY`) and asks the control plane whether the run is live, the agent is paused/isolated, and what its policy and spend are (cached ≤1s). Egress does not yet verify AS-signed run tokens; that is #764 and must land before `FACTORY_RUN_TOKEN_ALG=ES256` is turned on;
- strips the run token and injects the real credential for the route from the adopter's secret manager — **agents never hold provider keys**; for HTTP routes (such as Discord), the gatekeeper-egress dynamically resolves agent-specific tokens (e.g., `{agent}_DISCORD_BOT_TOKEN`) with fallback to global secrets; `fallback: false` means the per-agent secret is the only candidate. Encodings `aws-sigv4` and `gcp-sa-jwt` do not inject a header from the raw secret: the gatekeeper-egress mints a short-lived session or access token and uses it only on the allowlisted read-only billing APIs (S1). An upstream 401 purges the cached credential and records `RUNTIME_AUTH_FAILURE`;
- proxies arbitrary HTTP routes (`type: "http"`, e.g. `/discord/*` to `https://discord.com/api/v10/*`), injecting configured headers (`Authorization: Bot <token>`) so agents in zero-egress VPC subnets communicate outbound without public IPs or IGW routes;
- handles HTTP `CONNECT` requests for HTTPS tunneling, matching the destination authority against the agent's policy `hosts` allowlist (supporting wildcards, e.g. `*.github.com`), establishing raw TCP tunnels, and recording `EGRESS_TUNNEL` events in the audit ledger;
- meters LLM usage from JSON and SSE (Anthropic Messages, OpenAI Chat and Responses; forces `stream_options.include_usage`), prices it from the operator's price table (unpriced models are refused), and writes `llm` ledger rows with `costUsd` attested as `run:<agent>`. A response with no usage is charged at its `max_tokens` and marked `METERING_GAP`;
- on the factory model API, gives every tool call a result when it answers a factory tool (`factory_get_models`, `factory_set_models`) itself: an agent's own tool called in the same answer is reported as not run, and a tool that is not offered as not available. A caller that offered no tools never gets a tool call: it gets the model's text, or 502 `empty_model_answer` when there is none after the last round (three, or one for a built-in agent or one in training, which get no factory tool). The ledger row of a request a provider refused with 400 names why in `reason`, from a fixed list, never in the provider's words;
- on the factory model API, never passes on an empty answer as a success unless the model meant to stop: it asks again at most twice (`MODEL_EMPTY_RETRY`), then asks the next approved model for this call only, then fails with 502 `empty_model_answer`. An answer or request that a provider's safety filter, guardrail or Model Armor blocked is never sent to another model, in a job or a conversation: a conversation gets `content_filter`, a job fails with the same 502 unless it can ask again without its earlier turns. A block is recognised by the finish or block reason of an answer, by the code of an error (`content_filter`, `content_policy_violation`, `ResponsibleAIPolicyViolation`, `invalid_prompt`, `safety`, `prohibited_content`, `model_armor`, `cyber_policy`, `moderation_blocked`, in any spelling), by an error message that is exactly "Output blocked by content filtering policy", alone or after Bedrock's "The model returned the following errors: ", or by a 403 whose `error` is, whole, xAI's "Content violates usage guidelines. ... Failed check: SAFETY_CHECK_..."; any other error is an ordinary failure. Ledger rows name how the answer ended in `finishReason`;
- enforces budgets **before** each call using control-plane spend plus spend not yet acknowledged; the control plane moves the run to `BLOCKED_BUDGET_EXCEEDED` when a settled call crosses a limit. Overshoot is therefore bounded by one in-flight request per replica;
- governs MCP `tools/call`: tools outside the route's allowlist are refused without contacting the server; `requireApproval` tools return JSON-RPC error `-32003` with an `approvalId`, park the run in `BLOCKED_FOR_HUMAN`, and are released exactly once — for the same arguments — after an `approver` decides.

Route and price configuration: `FACTORY_GATEKEEPER_EGRESS_CONFIG` (JSON `{routes, prices}`) or `FACTORY_GATEKEEPER_EGRESS_ROUTES` + `FACTORY_PRICES`. Prices are USD per million tokens and are the operator's responsibility; the factory ships none.

---

### 3.9 Benchmark harness (cost vs quality)

Every cartridge ships `bench.yaml`: cases with an `input` and deterministic expectations (`status`, `equals`, `contains`, `matches`). Running it is optional. `factory-bench --cartridge <dir> --models a,b` runs each case as a real run through the factory with the run **pinned** to the model (`POST /runs {model}`; the gatekeeper-egress refuses any other model for that run), reads each run's cost from the ledger, and prints the Cost vs Quality Matrix projected to `--runs-per-month`. It recommends the cheapest model meeting `--min-pass` with a per-run budget of 2× the most expensive observed case; `--apply` writes that into the agent's policy (admin). No LLM judge: grading is reproducible.

Skill training is a separate meter. The optional Personal Trainer (`agents/staff/personal-trainer`) stores a baseline on a skill and posts trial outputs to `POST /api/v1/skills/:id/training-runs`. Cost lands on that skill's training account, never on an adopter's agent budget. The recommendation does not change the live skill.

### 3.10 Action Provenance & Anti-Hallucination Invariant (Multi-Surface Defense)

The platform guarantees action provenance across all external interaction surfaces:
1. **Primary Source / Egress Detection (`gatekeeper-egress` / Executive):** Supports native model tool schemas (`tools` and `tool_choice`) across all supported model providers (AWS Bedrock Converse, OpenAI, xAI, Anthropic Claude, and Google Vertex Gemini). If `tools` are declared in the inference request, any raw text pseudo-tool output (e.g. ````publish_to_x: {...}````) without structured `tool_calls` is rejected with HTTP 422 `malformed_tool_syntax`, forcing runtime retry with strict tool calling.
2. **Turn Boundary Verification (`control-plane` / Property Manager):** Before committing a turn result or delivering output to any communication surface (Discord, Slack, Web Console, Gaming Chat), the platform scans for external side-effect claims (social posts, git commits/PRs, webhooks). Any unverified claim lacking an attested `EGRESS` or `HELD_REQUEST_RELEASED` receipt in the current run's immutable ledger is replaced with the standardized safety banner:
`⚠️ Action unverified: Agent claimed to complete an action, but no upstream receipt was found in the audit trail. Nothing was executed.`
and an `UNVERIFIED_ACTION_CLAIM` security event is written to the ledger.

## 4. Foundational example cartridges

Shipped under `agents/` as portable examples. Factory code must not import them.

| Identifier | Mandate |
|---|---|
| `finops-officer` | Read the factory ledger; recommend or trigger kill-switch via factory API |
| `librarian` | Index *peripheral* MCP endpoints and docs; not a factory skill runtime |
| `med-doc` | Consume crash/OOM events routed by the factory; produce post-mortems |
| `factory-mechanic` | IaC and pipeline triage as an agent, not as factory code |
| `compliance-officer` | DLP / audit consumption of ledger + logs |

---

## 5. Deferred — not factory kernel

These appear in earlier drafts. They are **not** required to satisfy the position paper and must not be implemented as kernel:

1. **gatekeeper-ingress (module, not a deploy-time Discord app).** Always installed, idle until a cartridge declares `type: discord` and `DISCORD_BOT_TOKEN` (or `secretRef`) binds. gatekeeper-egress stays up; presence is offline while the agent sleeps and available after conversation handoff. Slack RTM and true TCP socket transfer remain deferred.
2. **Cloud OAuth broker** — factory-stored OBO refresh tokens.
3. **LiteLLM-as-product** — a model-router SKU. A network-enforced gatekeeper-egress *is* kernel; a routing marketplace is not.
4. **Shared skills catalog / capability triage bot** — contradicts “skills live in the artifact.”
5. **Voice / robotics streaming gatekeeper-egress.**
6. **MCP tool gatekeeper-egress as credential vault** — contradicts secret binding.

Daemon vs on-behalf-of identity (`identity.yaml`) may land later as optional cartridge metadata. It is not required for the kernel contract.

---

## 6. Where each kernel piece lives

| Kernel piece | In tree |
|---|---|
| Cartridge schema + validator | `packages/contract` + `npm run validate` |
| Auth + RBAC | `packages/auth` — JWKS-verified OIDC, named service tokens, run tokens |
| Control plane REST + MCP, runs, policy, approvals, health | `packages/control-plane` |
| Egress gatekeeper-egress | `packages/gatekeeper` |
| Ledger (hash chain + WORM checkpoints) | `packages/ledger` |
| Secret binding | `packages/secrets-bind` (env, file, HTTP vault, AWS Secrets Manager) |
| Mind hydration + agent shim | `packages/hydrate` + `runtimes/generic` |
| Metrics | `packages/telemetry` (OTLP) |
| gatekeeper-ingress | `packages/gatekeeper` (`src/ingress`) — idle without a bot token |
| Landing zones | Compose and AWS (ECS) binds; Azure/GCP slot notes |
