# BeerCanLabs Agent Factory

Turnkey hosting for autonomous agent fleets. **The factory is the console; the agent is the portable cartridge.**

If you are an AI asked to “build that” from this repo, read **[AGENTS.md](./AGENTS.md)** first.

Canonical architecture: [POSITION_PAPER.md](./POSITION_PAPER.md).

**Adopting the factory without IT staff?** (churches, preschools, volunteer nonprofits): start with **[docs/adopting/](docs/adopting/README.md)**: plain-language guides, two organization playbooks, and a prioritized list of [adoption gaps](docs/adopting/GAPS.md).

---

## What this is

A **harness**: wake from zero, bind secrets (names only), hydrate mind from object storage, intercept LLM/MCP egress, append-only ledger, MCP/HTTP console. Discord is an **optional mailbox** (gatekeeper-ingress). You do not need a Discord app to deploy the factory. You do not install Hermes or OpenClaw.

Landing zone is a **Draftsman interview**: pick a baseline pattern in `.draft/sdp.yaml`, then bind Azure, AWS, GCP, or Compose. See `landing-zones/PATTERNS.md`. `landing-zones/aws` is one bind (orchestrated-tasks × AWS), not the factory.

---

## Kernel vs Optional

| Always | Optional |
|---|---|
| Control plane REST + MCP | Discord (gatekeeper-ingress holds gatekeeper-egress when a cartridge has a `discord` surface **and** a bot token is bound) |
| gatekeeper-egress intercept + kill-switch | Garrison or any other UI |
| Secret binding, S3/volume hydrate, ledger | Prompt traces in mind (`FACTORY_TRACE_PROMPTS`) |
| Auth: JWKS-verified OIDC (Entra / Cloudflare / Google) + named service tokens, RBAC | |

---

## Headless Neck & Hot-Swappable Heads Architecture

The Agent Factory is organized into three distinct tiers:

1. **Hot-Swappable Heads (Clients & Frontends):** Zero-authority presentation and orchestration overlays. Any head can be swapped, redesigned, or replaced without altering kernel services:
   - **Factory Console**: Stateless, pass-through web SPA forwarding caller identity and session tokens.
   - **Factory CLI (`factory`)**: Terminal client for operators, scripts, and the Factory Manager.
   - **Agent Garrison**: 3D municipal and spatial overlay storing world state, delegating all factory operations to the neck.
   - **External AI & MCP Clients**: Cursor, Claude Desktop, VS Code Copilot, ChatGPT, and autonomous subagents connecting via Model Context Protocol (MCP).
2. **The Headless Neck (Typed REST & MCP Surface):** Single, typed contract generated from `@beercanlabs/factory-contract`:
   - **Canonical REST API**: `/api/v1/*`
   - **OpenAPI 3.1 Specification**: `GET /api/v1/openapi.json`
   - **MCP Tool Schema**: `GET /api/v1/mcp/schema.json`
   - **Principal MCP**: `POST /mcp` (curated `core` toolset ≤40), `/mcp/x/{toolsets}`, `/mcp/readonly`, and `/mcp/x/all`
   - **Conversational Agent MCP**: `POST /mcp/agents/:id` and `agents_converse` tool
   - **Run MCP**: `POST /mcp/run` for container run-token callers (`FACTORY_RUN_TOKEN`)
   - **OAuth 2.1 AS**: `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` (RFC 9728 PRM), `/authorize`, `/token`, `/revoke`, and `/register` with PKCE, mandatory consent screens, and multi-client `mcp:<client_id>` token families (`fk_at_` access tokens, `fk_rt_` refresh tokens).
3. **The Factory Body (Deterministic Kernel Services & Storage):** The 10 Cast members (Registrar, Accountant, Executive, Gatekeeper, Keymaster, Bouncer, Property Manager, Inspector, Doctor, Auditor). Holds state, meters spend, enforces invariant policies, and manages container runtimes.

---

## The Cast: Factory Services & First-Class Contracts

Agent Factory is architected around **10 canonical services ("The Cast of Characters")** defined in [`DESIGN_AUTHORITY.md` §6.15](DESIGN_AUTHORITY.md#615-factory-service-architecture-the-cast-of-characters--first-class-contracts). Every workspace package belongs to one of these 10 intentional services (SV1) or declared platform tooling.

### The 10 Cast Members

1. **Gatekeeper (Perimeter Security):**
   - **Role:** Owns inbound presence, wakes, webhooks, front-door authentication verification (A1, A2), and zero-trust outbound proxying (E1, E6) with credential injection (S1). It authenticates and never authorizes. Lives in `packages/gatekeeper` (the egress and the ingress, each its own process and image), with `packages/auth` hosted by it.
   - **Contract:** Inbound webhook & presence protocol, token-authenticated egress proxy (`<ROUTE>_BASE_URL`), the per-agent policy store (`@beercanlabs/factory-gatekeeper/policy`) and `verifyRun` (`@beercanlabs/factory-gatekeeper/run-token`: does this token speak for a live run of the agent it names?). Relays wake refusals (such as budget caps) directly to callers.

2. **Keymaster (Credential Facilitation):**
   - **Role:** Owns OAuth connections, consent flows, token refreshes (K1–K4), model subscription grants (`shared/<provider>/subscription/<id>` for factory-shared and `users/<principalKey>/<provider>/subscription/<id>` for Agent Owner BYOM, M5), write-only static secret onboarding (K5), and vault mapping.
   - **Contract:** Zero-knowledge credential evaluation, ephemeral leases, token rotation events, single-connection-per-vendor-account enforcement, and write-only platform secrets onboarding without exposing plaintext credentials to agents.

3. **Executive (Model Service / Inference Provider):**
   - **Role:** Provides a uniform OpenAI-compatible Chat Completions API (M1), translates calls to model providers (Bedrock, API-key providers, and M5 streaming Responses adapters for `xai-subscription` and `openai-subscription`), decides whether an agent may use a model (M2, M5), manages two-tier model authority with persistent failback across slots (`currentModel`, `primaryModel`, `secondaryModel`), skips subscription limit windows and needs-re-consent connections without changing agent selections, transparently supports conversational model switching via run tokens and injected egress tools (GAP-210), and counts tokens (E5).
   - **Contract:** `checkModel`, `offeredModels`, and `failbackCandidates` (may this agent use this model, and what is its failover chain?), `complete` (serve one call and return the result, a refusal, or the provider's failure), model catalog with factory-shared and `$0` Agent Owner BYOM entries, Responses adapters, and model discovery; normalizes token usage (`input`, `output`, `cacheRead`, `cacheWrite`) and reports it to the Accountant for pricing and subscription token metering. Lives in `packages/executive`.

4. **Property Manager (Compute & State Lifecycle, Turn Broker):**
   - **Role:** Property Manager, Compute & State. Manages serverless min=0 compute, wake-from-zero, warm-down windows, operational pause/kill-switches, turn coordination via `/mailbox` long-polling, container runtime state hydration ("The Safe", §6.6), and two-stage retirement (§6.4).
   - **Contract:** `packages/property-manager` exports the run lifecycle (`createRun`, `finishRun`, `applyKillSwitch`, `checkHealth`, `reconcileRuns` and the rest), the run store, the queue pollers, callback delivery, the runtime launchers and the AWS and GCP build, IAM and deploy adapters (`./aws/*`, `./gcp/*`). `packages/hydrate` holds the in-container runtime shim (`shim.ts`, `pullMind`, `pushMind`, `gatekeeperEgressEnv`) that executes inside the agent container as PID 1 to hydrate `$MEMORY_DIR` on wake, sync state on sleep, heartbeat to the control plane, bridge decoupled inputs and outputs, and supervise the worker process. The functions take the part of the control plane's state they use, so the package never imports the control plane. Pre-flight standing verification with the Accountant runs before every wake. The HTTP wake and run handlers stay in `packages/control-plane` (GAP-133).

5. **Auditor (Immutable Ledger):**
   - **Role:** Owns the cryptographic append-only WORM audit trail of runs, spend, credential actions, and perimeter decisions (LG1, LG2).
   - **Contract:** Single-writer leased file ledger with SHA-256 hash chaining, WORM checkpointing (S3 Object Lock / GCS retention), and automated secret and prompt redaction.

6. **Accountant (Spend Governance & FinOps):**
   - **Role:** Spend governance, real-time token pricing, budget circuit-breakers (E5, M3), `$0` BYOM standing across admission, wake, conversation handoff, and egress (D25), per-agent daily subscription token caps (M5(8)), and separate reporting of subscription token usage versus priced USD spend. Resides in `packages/budget`.
   - **Contract:** Exposes `checkStanding({ limits, spend, pendingUsd? })` returning `{ inGoodStanding: true }` or `{ inGoodStanding: false, window }` (with `$0` standing for `$0` BYOM under `{ perDay: 0, perMonth: 0 }` ceilings), per-agent daily token cap enforcement, and FinOps/spend reporting for both priced USD spend and unpriced subscription tokens.

7. **Bouncer (Governance & Approvals):**
   - **Role:** Intercepts and holds sensitive actions (writes in a person's name, sensitive tools) until explicit human sign-off is granted (E4, E9).
   - **Contract:** Role-based authorization and held action lifecycle (`Approval` records with tool argument visibility).

8. **Timekeeper (Scheduling & Timers):**
   - **Role:** Manages agent-scoped cron schedules and one-shot wakeup timers without persistent in-container daemon processes (§6.15).
   - **Contract:** Agent-scoped `ScheduleStore`, cron evaluation, and scheduled wake dispatch.

9. **Registrar (Admissions & Catalog):**
   - **Role:** Decides what is admitted and what is recorded about it: the agent record and registry, commit pinning and admission (L3–L4), the skill registry and its checks (SK1–SK5), and the versioned configuration store. It never builds an image or serves a request; the Property Manager builds, and the control plane's handlers meet the request.
   - **Contract:** `packages/registrar` exports the agent record and registry store, `pinSource` and `admit` (a source and the Property Manager's build callback in, admitted or refused out; it changes no record and cannot deploy), the skill registry, and the configuration store (`VersionedConfigStore`, `configHash`). A new commit alerting an admin, who admits it before it is deployed (L5), is on the roadmap in `docs/registrar-roadmap.md`.

10. **Inspector (Observability, Telemetry & Triage):**
    - **Role:** Watches the factory and says what it sees: emits live run progress and event streams (e.g., `discord-progress`, the WebSocket stream, the enterprise bus), registers the headless run metrics instruments, writes prompt traces, and derives the triage incident list (`/api/v1/triage`). It decides nothing, and the HTTP handlers stay in the control plane. Routing crash diagnostics to an alerting tool is not built (GAP-107).
    - **Contract:** `packages/inspector` exports `createInspector` (publish and subscribe to events, tap the ledger, attach an enterprise bus, report and read run progress), the progress emitter and prompt traces the egress uses, `factoryMetrics`, and `incidentsFromRuns`. `packages/telemetry` (`initTelemetry`) is a separate package it hosts.

House staff are configuration agents in the staff pack (`agents/staff-pack`): a soul, a bundle and a policy template each, on the shared runtime, with no code of their own. They are not an eleventh platform service and they are not loaded into the baked catalog; the control plane seeds them on a fresh factory once the first admin has claimed it and a model route answers (`FACTORY_SEED_STAFF`, default on), and an existing factory migrates by `docs/runbooks/staff-pack-migration.md`. The Factory Manager is the front desk for the console chat and the command-line client: it answers how-to questions from the factory docs and acts with the signed-in person's own roles. It hands the conversation to the Agent Builder (interview, draft, test chat, publish) or the Skill Builder (search the catalog first, build, test, register, grant). Risky actions (publish, delete, added spend, granting access) wait for the person's confirmation, and everything is ledgered as the agent on behalf of that person (delegated operations, #962). Skill training spend still posts to the skill (`PUT /api/v1/skills/:id/training-account`). See `docs/CLI.md`.

### Contracts as Designed: Architectural Invariants

- **First-Class Cross-Service Contracts (SV2):** Services communicate across package boundaries strictly through explicit, typed contracts wired directly into real call sites. Direct backdoor access to another service's private persistence, tables, or internal modules is strictly forbidden.
- **Entry-Point Locking & No Deep Imports (D1-C, D3):** Each service exports its typed contract only from its package root (`exports: { ".": ... }`). Subpath imports into package internals are rejected by machine checks.
- **The Cartridge vs. Factory Boundary ("The Donna Test"):** Never modify Factory kernel code to alter an agent's reasoning, memory, or conversational behavior. Cartridges (the employees) own business logic, prompts, persona, and cognitive reasoning loops; the Factory provides the utilities (compute, memory safe, model service, perimeter).
- **The Console vs. Factory Boundary (Headless Principle):** Web Consoles (Console, Garrison) are headless client overlays (§6.5). They own zero service logic, zero secrets, and zero persistence.

---

## Known Gaps (As Designed)

The architecture is opinionated and accepts certain limits by design:
- **Cloud Providers:** GCP and Azure are notes and examples only; full IaC is currently AWS and Docker Compose.
- **Compose Isolation:** Compose-host is root-equivalent; trust is assumed for the control plane.
- **Queues:** SQS is the only inbound queue provider supported.
- **Event Bus:** EventBridge delivery is at-least-once, meaning subscribers must handle idempotency.
- **Control Plane:** The control plane is a single writer/instance by design to serialize the ledger hash chain.

---

## Documentation & Layout

- **[Creating and Managing Agents](docs/CREATING_AGENTS.md)** — Architectural decision rubric and step-by-step build guides for Dual-Mode Hosting (Configuration-Only Agents on the shared runtime vs. Repository-Based Cartridges), conversational creation via `agent-builder`, the Universal Activation Smoke Gate, shared runtime rollouts, in-place conversion runbook, and FAQ.
- **[Skills Guide](docs/SKILLS.md)** — Guide to authoring, testing, packaging, and publishing stdlib Python skills (`spec: 1`), declaring mandatory `smoke:` blocks, managing own-use vs. fleet publication, and configuring admin-managed fleet default skills (`GET/PUT /api/v1/skills/defaults`).
- **[Agent Memory Models Guide](docs/architecture/agent-memory-models.md)** — Architectural specification for the 3 Agent Archetypes, the Storage Triad (Whiteboard vs. Notebook vs. Safe), FTS5 episodic state, and multi-user isolation.
- **[Cartridge Developer Guide](docs/CARTRIDGE_DEVELOPER_GUIDE.md)** — Deep-dive implementation guide for Repository-Based Cartridges using the "New Hire" model, Factory Model API (`M1`), `AM3` notebook rotation, and E12 role-based route access.
- **[Factory CLI](docs/CLI.md)** — Terminal client for the Factory Manager, agent inspection, runs, approvals, and subscription connections (factory-shared and personal BYOM).
- **[MoneyMan to Chuck bank and card hand-off](docs/operations/moneyman-chuck-bank-card-handoff.md)** — Read-only export contract for Chuck Finley: in-scope accounts, Notion destination, and the request Dale sends to MoneyMan.
- **[Lockout recovery](docs/runbooks/lockout-recovery.md)** — AWS console procedure when front-door sign-in is locked: tell a lockout from an outage, find the landing-zone resources, and restore an admin grant. Docs only.
- **[DESIGN_AUTHORITY.md](DESIGN_AUTHORITY.md)** — The Single Source of Truth (SSOT) for architectural intent, component contracts, and AI governance.
- **[POSITION_PAPER.md](POSITION_PAPER.md)** — The foundational manifesto: Console vs. Cartridge.
- **[AGENTS.md](AGENTS.md)** — Instructions for implementing AIs deploying the Factory.

```
docs/adopting/                    # Adoption guides for non-technical organizations + GAPS.md
docs/CREATING_AGENTS.md           # Dual-mode hosting, activation smoke gate & migration runbook
docs/SKILLS.md                    # Skills authoring, manifest, packaging & publishing guide
docs/CLI.md                       # Factory CLI guide & subscription commands
docs/operations/moneyman-chuck-bank-card-handoff.md # MoneyMan → Chuck read-only bank/card feed
docs/runbooks/lockout-recovery.md  # Front-door lockout recovery through the AWS console
docs/architecture/agent-memory-models.md # Agent memory models & storage triad spec
docs/CARTRIDGE_DEVELOPER_GUIDE.md # Developer tutorial for building cartridges
DESIGN_AUTHORITY.md               # SSOT architecture & AI locking board
AGENTS.md                         # implementing-AI playbook
POSITION_PAPER.md                 # Core manifesto
packages/…                        # kernel (contract, control-plane, gatekeeper-egress, hydrate, etc.)
agents/                           # example cartridges (starter-python, echo-agent, etc.)
landing-zones/                    # PATTERNS.md + aws/azure/gcp/compose binds
.draft/sdp.yaml                   # three baseline patterns + interview slots
runtimes/generic/                 # agent shim + exec
```

---

## License

Apache-2.0 © BeerCanLabs. See [LICENSE](LICENSE).

## Deployment Configuration

When deploying the Agent Factory to a cloud landing zone (e.g. AWS or GCP), configure standard environment variables:
- `AWS_ACCOUNT_ID`: Your 12-digit AWS Account ID (when targeting AWS).
- `AWS_REGION`: The AWS region (defaults to `us-east-1`).
- `FACTORY_ECR_REPO_URI`: ECR repository URI for dynamic agent container images.

See [`landing-zones/PATTERNS.md`](landing-zones/PATTERNS.md) and [`landing-zones/aws`](landing-zones/aws) for infrastructure provisioning details.

