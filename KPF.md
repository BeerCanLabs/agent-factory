# Key Product Flows (KPF) — Agent Factory

Source of truth for factory-owned flows. Canonical architecture: [POSITION_PAPER.md](./POSITION_PAPER.md). Overlay UX (Garrison, web, CLI) is a client of these flows, not a participant inside them.

---

## Core Functional Pillars & UI Binding Interfaces

The Factory provides distinct functional domains. External UIs (like Garrison) bind to these capabilities using strictly defined interfaces, ensuring the infrastructure remains completely decoupled from the frontend experience.

### 1. Agent Registry Service (Factory-Driven Deployment & Governance)
- **Description:** A repository-based cartridge lives in its own standalone repository, outside the Factory repository. A configuration-only agent has no cartridge repository: its pinned source is the shared runtime in this repository (`BeerCanLabs/agent-factory`), and its soul, roles, skills, and memory archetype are factory configuration (CF6, RT1). Rosie (`agentId: rosie`, archetype `team-member`) is one of those agents. Where to read her live configuration is in [docs/CREATING_AGENTS.md](docs/CREATING_AGENTS.md#rosie). The Factory itself is the deployment engine, taking over from standard CI/CD. The deployment lifecycle is a strict state machine, governed by Role-Based Access Control (RBAC). **Every state transition is appended to the Immutable Ledger, cryptographically recording the authenticated OIDC identity of the user who performed the action.**
  1. **Registration (RBAC: `Factory.Registrar`):** An authenticated operator submits the agent manifest. The Factory pulls the definition, validates that the source repo is accessible, and verifies that the agent's declared secrets already exist in the Bring-Your-Own Secrets Manager (BYO-SM).
  2. **Validation:** If the secrets are missing or the code violates Factory constraints, the registration is rejected. If it passes, the agent enters a `PENDING_BUDGET` state.
  3. **Policy Engine Evaluation (Budget):** To prevent FinOps admins from becoming a manual deployment bottleneck, the Factory executes an automated Policy Engine. Authorized `Factory.FinOps` users pre-define organizational constraints (e.g., "Default budget of $10/day for all new agents" or "Shared circuit-breaker for the Engineering Department"). When an agent is registered, the Policy Engine evaluates it. If it complies, it automatically transitions to the `PENDING_DEPLOY` state. Exceptions require a manual RBAC override.
  4. **Deployment (RBAC: `Factory.Deployer`):** An authorized user explicitly triggers the deployment. The Factory Control Plane transitions the agent to `DEPLOYING` and natively orchestrates the cloud provider (e.g., dynamically provisioning the ECS Task Definition and strict IAM Task Role in AWS) to push the agent into production (`SLEEPING`).
  5. **Retirement & Decommissioning (RBAC: `Factory.Deployer` / `Factory.Admin`):** When an agent reaches end-of-life, the Factory executes a two-stage retirement workflow designed to prevent accidental data destruction while guaranteeing zero ongoing cloud costs:
     - **Stage 1 (Soft-Retire / "Scream Test"):** Triggering retirement immediately disables all ingress triggers, gatekeeper-ingress presence, and compute wakeups, dropping active compute and egress costs to $0. The agent enters `RETIRED_PENDING_PURGE` for a configurable holding period (default: 1 calendar week). Secrets and persistent memory remain preserved in case of accidental retirement. If an operator invokes reinstatement during this window, the agent returns to `SLEEPING`.
     - **Stage 2 (Permanent Purge & Archival):** Once the scream-test holding period expires (or upon explicit administrative purge), the Factory destroys cloud task definitions, revokes and purges the agent's secrets from the vault, and compresses/archives persistent mind storage to cold archive. The cryptographic execution ledger history remains immutable forever.
- **Interface (REST API):**
  - `POST /api/v1/registry/agents` (Registers and validates the new Cartridge)
  - `PUT /api/v1/registry/agents/:id/budget` (FinOps user assigns the budget)
  - `POST /api/v1/registry/agents/:id/deploy` (Authorized action that triggers cloud provisioning)
  - `POST /api/v1/registry/agents/:id/retire` (Transitions agent to `RETIRED_PENDING_PURGE`; cuts compute and triggers)
  - `POST /api/v1/registry/agents/:id/reinstate` (Aborts retirement during holding period; returns agent to active service)
  - `POST /api/v1/registry/agents/:id/purge` (Permanently destroys task definitions, purges vault secrets, archives mind)

### 2. Key Management (The "Keymaster")
- **Description:** Cryptographic secrets orchestration and verification actor (`packages/keymaster`). A built-in agent responsible for pre-flight secret validation against Bring-Your-Own Secrets Manager (BYO-SM) vaults, zero-trust secrets hydration into runtime enclaves, and ephemeral session leasing. Operators use direct cloud SDK/CLI tools to inject or rotate vault credentials; Keymaster verifies and governs them.
- **Interface (CLI/SDK/REST):** `POST /api/v1/keys/verify`, internal pre-flight checks, and CLI vault commands.
- **Architectural Boundary:** The Factory Control Plane does not accept plaintext secrets over its REST API to prevent itself from becoming a vault or a high-value attack vector.

### 3. Cost Management & Policy Engine (FinOps & Kill-Switch)
- **Description:** Real-time visibility into token burn and automated governance. The Factory intercepts all egress traffic, prices tokens, and evaluates them against the Policy Engine's rules. If an agent (or an overarching departmental budget) hits its circuit-breaker limit, the Factory automatically pauses egress.
- **Interface (REST API):** 
  - `GET /api/v1/gatekeeper-egress/runs/:runId` (UI pulls current spend)
  - `PUT /api/v1/policies/budget` (FinOps user sets organizational, departmental, or per-agent budget thresholds)
  - `POST /api/v1/agents/:id/pause` (UI manually triggers the kill-switch)

### 4. LLM & MCP gatekeeper-egress (Unified Egress & Tool Governance)
- **Description:** The network proxy that intercepts all outbound traffic from the Cartridges. It strips the agent's run-token and injects the real API keys (OpenAI, Anthropic, etc.), meters the token consumption, and allows the Factory to transparently reroute or downgrade models. It also intercepts Model Context Protocol (MCP) tool calls, enforcing allowlists and parking unauthorized calls for human approval.
- **Interface (REST / WebSockets):**
  - `GET /api/v1/approvals?state=pending` (UI fetches held tool calls)
  - `POST /api/v1/approvals/:id` (UI approves or rejects the action)
  - `WebSocket /stream` (UI streams live tool execution logs directly to the user)

### 5. gatekeeper-ingress (Presence & Real-Time Routing)
- **Description:** Persistent, stateful connection manager and ingress routing actor (`packages/gatekeeper`, `src/ingress`). Because AI Subminds scale to zero to save costs, they cannot hold WebSockets open. gatekeeper-ingress holds these connections (like Discord Gateway, Slack RTM, or Custom WebSockets) 24/7, manages the "Online/Offline" presence, and wakes the agent when an event occurs. When an agent is working and executing tools or model inferences, gatekeeper-ingress maintains an active typing heartbeat (every 7 seconds) and live bot status indicators (`Tool: <route>...`, `Thinking...`; progress names the route, never the tool) driven by egress progress relayed by the control plane (`POST /api/v1/activity`, same bearer token as presence, bodies capped at 256 KiB and 500 events). If an agent becomes silent or unresponsive for more than the activity lease (`GATEKEEPER_INGRESS_TURN_LEASE_MS`, default: 30 seconds), gatekeeper-ingress goes silent; a cold-wake standby session is exempt and ends on its own timers. When the agent replies, all standby and progress indicators immediately clear.
- **Entry points:**
  - `POST /api/v1/activity` (`packages/gatekeeper/src/ingress/http.ts`)
  - `createDiscordClient.recordActivity` (`packages/gatekeeper/src/ingress/discord.ts`)
  - `handleRunProgress` (`packages/control-plane/src/progress-routes.ts`)
- **If it silently breaks:**
  - Users waiting in Discord see the typing indicator lapse after 10 seconds of tool calls, leaving them in dead silence wondering if the agent crashed or is still processing.
- **Test status:**
  - `Automated (packages/gatekeeper/src/ingress/discord.test.ts)`
  - `Automated (packages/gatekeeper/src/ingress/http.test.ts)`
  - `Automated (packages/control-plane/src/progress.e2e.test.ts)`
- **Interface (WebSockets / Webhooks):**
  - Custom UI frontends establish a WebSocket connection directly with gatekeeper-ingress.
  - gatekeeper-ingress uses an internal Webhook (`POST /wake`) to trigger the stateless Agent.
  - Control plane notifies gatekeeper-ingress of outbound activity (`POST /api/v1/activity`) during live runs.

### 6. Doctor (Triage Function & Incident Engine)
- **Description:** Triage and diagnostic function, now part of the Inspector (`packages/inspector`; `packages/triage` was removed). It is a function of the control plane, not a registered agent (GAP-114). A unified, append-only fault engine where all system faults converge. Whether an agent crashes from an Out-of-Memory error, lacks a secret during pre-flight, gets blocked by the LLM, or fails a task internally, Doctor diagnoses the failure, writes to the immutable ledger, and routes diagnostic alerts to operators.
- **Interface (REST API / PubSub):**
  - `GET /api/v1/ledger` (UI pulls the immutable audit trail for debugging)
  - `Webhook (EventBridge/SQS)` (The Factory drops a crash event into a queue)
  - **Kernel Module (`packages/inspector`):** Doctor consumes these infrastructure faults (like OOM crashes) and routes them to external observability dashboards or Slack webhooks for operators.

### 7. Personal Trainer (skill training)
- **Description:** Optional house staff shipped in `agents/staff/personal-trainer` and admitted by an operator. It is one character. It trains a skill, public or private, not an agent. It guides the builder through a baseline of concrete assertions (`equals`, `contains`, `matches`), scores pinned trial outputs, and recommends the cheapest model that passed. It does not rewrite the skill and it does not deploy. A person accepts a skill version through the Registrar. The ten platform services stay non-generative. The trainer uses the Executive for a model and the Accountant for a training account on the skill.
- **Money:** Optimization spend, including the guidance session's posted trial costs, hits the skill training account. The account starts empty until a person sets a cap. When any agent later uses the skill, the cost hits that agent's own budget.
- **Interface:**
  - Conversation API only. The shipped cartridge has no Discord surface.
  - `PUT /api/v1/skills/:id/training-account` sets the cap.
  - `PUT /api/v1/skills/:id/training-baseline` stores the cases (the ledger keeps a hash).
  - `POST /api/v1/skills/:id/training-runs` scores outputs and charges the skill.
  - `POST /api/v1/skills/:id/training-recommendation` records the cheapest passing model and deploys nothing.
  - `GET /api/v1/skills/:id/training` returns the account, trial totals, and case names.

### 8. Headless Observability & Telemetry Surface (Cost, Quantity, Quality)
- **Description:** The Factory operates strictly on a headless architecture. It does not format PDF reports, build email templates, or render dashboard charts—those are client/UX layer concerns. Instead, the Factory captures structured telemetry (Cost, Quantity of work, and Quality pass rates) as a native byproduct of execution and exposes them via clean, queryable APIs for scheduled or ad-hoc enterprise reporting.
- **Interface (Headless REST & MCP APIs):**
  - **REST (Real-time snapshots, telemetry & spend):** `GET /api/v1/metrics`, `GET /metrics` for operational counters; `GET /api/v1/ledger` for structured audit trail and execution history; `GET /api/v1/spend`, `GET /api/v1/spend/report`, `GET /api/v1/spend/work` (model spend by what started the work), `GET /api/v1/spend/compute` for multi-dimensional cost/token rollups across agents, models, and subscriptions.
  - **MCP (Model Context Protocol Neck):** `POST /mcp` exposes tools (`query_ledger`, `verify_ledger`, `spend`, `list_runs`, `get_run`, `get_run_logs`, etc.) allowing AI agents, LLM clients, and automated callers to query time-series execution, audit, spend, and one run's container logs with dynamic Bouncer authorization filtering.
    - Multi-dimensional rollups across daily, weekly, or monthly cadences.
    - Cost breakdown by agent, model, department, and tool.
    - Throughput metrics (completed tasks, failed runs, warm-window durations).
    - Quality metrics (benchmark regression history and pass rates).

---

## KPF Action, Actor & Protocol Matrix

| KPF | Action | Actor | Protocol |
| :--- | :--- | :--- | :--- |
| **KPF 1: Agent Registry & Lifecycle** | Register New Cartridge | 👤 Developer | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | List All Registered Agents | 👤 Operator | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | Get Agent Details & Lifecycle State | 👤 Operator | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | Assign / Update Agent Budget | 👤 FinOps Admin | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | Provision Cloud Infrastructure (Deploy) | 👤 Release Engineer | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | Wake Agent / Dispatch Run | 🤖 gatekeeper-ingress | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | Cancel Active Run / Sleep Container | 👤 Operator | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | Pause Agent (Operational Kill-Switch) | 👤 Operator | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | Resume Paused Agent | 👤 Operator | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | Stage 1 Retirement ("Scream Test") | 👤 Platform Admin | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | Reinstate Agent from Holding Period | 👤 Platform Admin | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | Stage 2 Permanent Purge & Mind Archival | 👤 Security Admin | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | Approve Candidate LLM Model | 👤 QA Lead | REST / HTTPS |
| **KPF 1: Agent Registry & Lifecycle** | Switch Production LLM Model | 👤 Lead Engineer | REST / HTTPS |
| **KPF 2: Key Management ("Keymaster")** | Inject Secret into Cloud Vault | 👤 Security Admin | CLI / Cloud Provider SDK |
| **KPF 2: Key Management ("Keymaster")** | Verify Secrets Pre-Flight & Enclave Leases | 🤖 Keymaster | Internal / Vault IPC |
| **KPF 2: Key Management ("Keymaster")** | Rotate / Revoke Secret | 👤 Security Admin | CLI / Cloud Provider SDK |
| **KPF 3: Cost Management & FinOps** | Query Live Run Spend | 👤 FinOps Admin | REST / HTTPS |
| **KPF 3: Cost Management & FinOps** | Get Agent Policy & Spend Caps | 👤 FinOps Admin | REST / HTTPS |
| **KPF 3: Cost Management & FinOps** | Update Org / Dept / Agent Budget Policy | 👤 FinOps Admin | REST / HTTPS |
| **KPF 3: Cost Management & FinOps** | Emergency Egress Quarantine (Isolate) | 👤 Security Admin | REST / HTTPS |
| **KPF 4: LLM & MCP gatekeeper-egress** | Egress LLM Request | ⚙️ Agent Runtime | HTTP Reverse Proxy |
| **KPF 4: LLM & MCP gatekeeper-egress** | Egress Third-Party HTTP / API | ⚙️ Agent Runtime | HTTP Forward Proxy (`CONNECT`) |
| **KPF 4: LLM & MCP gatekeeper-egress** | List Held Tool Calls (HITL Pending) | 👤 Approver | REST / HTTPS |
| **KPF 4: LLM & MCP gatekeeper-egress** | Approve / Reject Held Tool Action | 👤 Approver | REST / HTTPS |
| **KPF 4: LLM & MCP gatekeeper-egress** | Stream Live Execution Logs | 👤 Operator | WebSocket |
| **KPF 5: gatekeeper-ingress (Presence & Routing)** | Receive External Ingress Event | 👤 End User | WebSocket / Inbound Webhook |
| **KPF 5: gatekeeper-ingress (Presence & Routing)** | Trigger Ingress Wake | 🤖 gatekeeper-ingress | Internal HTTP Webhook |
| **KPF 5: gatekeeper-ingress (Presence & Routing)** | Deliver Follow-Up Turn to Running Agent | 🤖 gatekeeper-ingress | REST / HTTPS |
| **KPF 5: gatekeeper-ingress (Presence & Routing)** | Container Mailbox Retrieval | ⚙️ Agent Runtime | HTTP Long-Polling |
| **KPF 5: gatekeeper-ingress (Presence & Routing)** | Agent Container Heartbeat | ⚙️ Agent Runtime | REST / HTTPS |
| **KPF 5: gatekeeper-ingress (Presence & Routing)** | Tool Activity & Typing Indicator Pulse | 🤖 Control Plane / gatekeeper-ingress | REST / HTTPS |
| **KPF 6: Triage & Fault Ledger (Doctor)** | Query Immutable Ledger Audit Trail | 👤 Auditor | REST / HTTPS |
| **KPF 6: Triage & Fault Ledger (Doctor)** | Query Run State & Execution Errors | 👤 SRE | REST / HTTPS |
| **KPF 6: Triage & Fault Ledger (Doctor)** | Report Run Exit / Crash Result | ⚙️ Agent Runtime | REST / HTTPS |
| **KPF 6: Triage & Fault Ledger (Doctor)** | Route Infrastructure Crash & Incident Alerts | 🤖 Doctor | Cloud Pub/Sub (`EventBridge` / `SQS`) |
| **KPF 7: Personal Trainer** | Guide a skill baseline | 🤖 Personal Trainer / 👤 Builder | Conversation API |
| **KPF 7: Personal Trainer** | Score a pinned trial against the skill account | 🤖 Personal Trainer | REST |
| **KPF 7: Personal Trainer** | Recommend a model; a person accepts the skill version | 👤 Builder | REST |
| **KPF 8: Headless Observability** | Query Real-Time Operational Metrics | 👤 SRE | REST / HTTPS |
| **KPF 8: Headless Observability** | Prometheus Metrics Pull | ⚙️ Monitoring Agent | HTTP (Prometheus scrape) |
| **KPF 8: Headless Observability** | Deep Telemetry & Multi-Dimensional Query | ⚙️ Analytics System | REST / MCP / HTTPS |

---

## Deferred flows (not kernel)

These remain documented so they are not reintroduced as silent kernel scope.

### D1. Multi-channel identity and real-time voice/robotics streaming
Voice transcript streaming and gesture clocks are overlay/runtime concerns, not factory kernel. gatekeeper-ingress can hold the connection, but the heavy lifting of streaming logic belongs in the Cartridge.

### D2. Shared skills catalog execution
The factory does not host a plug-and-play code library. MCP is for peripherals only.
