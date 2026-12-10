# House staff as configuration agents

Dale, 2026-12-09 9:53 PM EST: "I like the staff agents but they need to be config-only... OR if possible, I would like to
have one staff config-only agent from an infrastructure perspective but 3 'surface areas', one for each of the staff
members (no personal trainer)."

So: Factory Manager, Agent Builder and Skill Builder stay; Personal Trainer goes; none of them may carry per-agent code.
This note is research and design only. No code changes ride with it.

## Decisions (Dale, 2026-12-09 9:20 PM MST)

- **Three configuration agents in one staff pack**, not personas. Slice 9 (personas) is not planned.
- **Seed the pack by default at install**, deployed once a model route is healthy.
- **Model spend for Agent Builder is fine.**
- **Keep the skill training-account API** (`PUT /api/v1/skills/:id/training-account`). Only the Personal Trainer agent
  and its wiring go.
- Slice 7 (prod migration) runs only on Dale's separate go, never between 3:30 and 4:30 AM EST. Slice 8 must not break
  prod rows still running old staff images; if it would, it merges only after slice 7.

## Interaction design (Dale, 2026-12-09 9:43 PM MST, final)

1. **One chat popup** in the web console, on every page and aware of the current page. Factory Manager answers there,
   and the CLI (`factory`) is the second surface. When the person wants to build an agent or a skill, Factory Manager
   **hands the conversation off** to Agent Builder or Skill Builder inside the same popup (and the same CLI session), so
   the person never has to know there are three agents. The builder hands back when it is done.
2. **Confirmation by risk.** Reads and ordinary changes run without asking. Only **risky** changes show a confirm card
   in the chat first: publish; delete, purge or retire; anything that adds spend or raises a budget; anything that grants
   access (skills, routes, secrets, roles, sign-in providers). Changes that loosen access still go to **Approvals**.
   Every action runs with the person's own privileges and is ledgered as the agent on behalf of the person. Which
   operations are risky is an **admin-editable policy** (`riskyOps`), not a hard-coded list.

Behaviors:

- **Factory Manager:** how-to help from the factory docs, and performs factory actions for the person.
- **Agent Builder:** a natural-language interview, then draft, test-chat and publish a configuration agent.
- **Skill Builder:** takes a plain description, searches the catalog first, then builds and tests the skill, registers
  it, and grants it to the person's agent.

This is generic: every adopter's factory gets the same staff. Nothing here names one company, domain or install.

## Recommendation

1. **All three can be configuration agents.** Each is a soul plus things the shared runtime can be taught generically.
   None needs a skill package or its own image, so all three run on the pinned shared runtime image.
2. **Four generic factory capabilities close every gap** (section 2): caller-executed tools, delegated operations,
   per-agent config pass-through, and file-map skill packages. None names a staff agent.
3. **Ship them as three configuration agents in one "staff pack", not as one agent with three personas.** Today an
   agent has one soul, one memory and one address; "several surfaces" would be a new concept in about eight places
   (section 4). Three configuration agents already cost nothing while idle (per-agent cloud objects are an identity, a task
   definition and a log group; nothing runs). Dale gets three named staff, one install action and one upgrade path.
   If he still wants one agent, the smallest generic form is a "personas" feature (L, section 4.2); it can follow later
   without redoing anything here.
4. **Migration is in place for two rows and a purge for one** (section 5). GCP gets staff for free: #950 becomes obsolete.
5. **Eight slices (plus an optional ninth), about 8 to 10 working days of agent time** (section 6). Slices 1 to 4 can run in parallel.

## 1. What exists today

| Staff | Code | Model | What the code really does |
| --- | --- | --- | --- |
| factory-manager | `agent.py` 181 lines, `session.py` 243 | factory model API | A conversation loop that talks the CLI's tool protocol (below), plus its own mailbox long-poll to stay warm (`warmDownSeconds` 900). |
| agent-builder | `agent.py` 50, `session.py` 415 | `deterministic` (no model) | A command interpreter (`set id`, `add skill`, `validate`, `publish`) that holds a draft in `$MEMORY_DIR` and calls `POST /api/v1/runs/:id/builder`. |
| skill-builder | `agent.py` 65, `session.py` 328, `bundle.py` 311, `client.py` 120 | factory model API | A model interview that drafts a `spec: 1` skill package, packs the tarball itself, then calls `POST /api/v1/runs/:id/skill-builder` (search, validate, register, attach, discover). |
| personal-trainer | `agent.py` 48, `session.py` 229 | `deterministic` | A command interpreter over `POST /api/v1/runs/:id/training`. Dropped. |

The shared runtime (`runtimes/agent-runtime`) is not a thin wrapper. It already provides: the model loop with tools
(`loop.py`, six rounds), per-person memory by archetype, the verified-caller block, adopted skills, `wake_agent`, and
**the same mailbox stay-warm loop** the manager hand-rolls (`warmDownSeconds` comes from the agent record and is already
passed to the runtime). It also runs background tasks beside the chat by default (#937).

Three facts that shape the design:

- **The privileged endpoints are control-plane code, not agent code.** `handleAgentBuilder` and `handleSkillBuilder` do
  the real work, authorize as the verified human caller (`resolveHumanCaller`, then the Bouncer), and ledger it. The
  Python is a thin client. The only staff-specific part is the line `if (run.agentId !== 'agent-builder')` (and
  `'skill-builder'`).
- **Factory Manager holds no power.** The CLI sends the tools the person's roles allow each turn; the manager asks for
  them; the CLI runs them as the person and asks before any change (CL3, CL4). That protocol is generic in shape
  (`packages/cli/src/protocol.ts`), but only the manager speaks it.
- **Skill Builder is not deployable today.** `runtimes/python-staff/Dockerfile` says the control plane runs it
  in-process, but I found no such runner. The AWS admission build only admits
  `factory-manager|agent-builder|personal-trainer`, and the skill-builder directory lacks `artifact.yaml`,
  `surface.yaml` and `secrets.manifest.yaml`. So the real starting point for it is "never installed", not "installed and
  working". (I could not read prod, so a prod row for it is unconfirmed.)

## 2. Can each one be a configuration agent?

Yes. A configuration agent is a soul, a memory archetype, adopted skills and roles on the shared runtime. The table
shows what each staff member's code does that configuration cannot do today, and the generic capability that closes it.

| Gap | Used by | Why config can't do it today | Generic capability |
| --- | --- | --- | --- |
| **A. Caller-executed tools** | factory-manager | The runtime runs every tool inside the run. The CLI protocol is different: the head offers tools each turn, the model asks for some, the head runs them as the person (and confirms changes), and the results come back as the next turn. The runtime has no way to offer a tool it cannot run, end the turn on a request, or resume with results. | **G1** (below) |
| **B. Privileged, caller-delegated operations** | agent-builder, skill-builder | A skill cannot open sockets (static rule SK1.network), the runtime offers no tool that acts as the verified person on the control plane, and the two endpoints refuse any run whose `agentId` is not exactly `agent-builder` / `skill-builder`. | **G2** |
| **C. Deterministic command interpreter** | agent-builder | The runtime has no "no model" mode. | Not needed: a model-driven builder with tools is simpler, and the factory still validates server-side. Costs model spend (below). |
| **D. Turning off runtime extras** | factory-manager (and all three) | The runtime reads `backgroundTasks` from its config but the control plane never sends it (`agentConfigForRun`), so every agent offers background tasks on console turns. The CLI conversation is synchronous. A personal-assistant archetype may also offer DM-preference, relay and privacy tools these staff do not need. | **G3** |
| **E. Skill package built in code** | skill-builder | `bundle.py` writes the files, packs the gzip tarball and base64-encodes it for `validate_package` / `register_package`. A multi-megabyte blob must not pass through the model, and a skill cannot call the endpoint. | **G4** |
| **F. Warm window arithmetic** | factory-manager | The hand-rolled loop counts the window from the turn's arrival minus 30 s (the #951 fix). The runtime's loop counts `warmDownSeconds` from when it finishes answering and polls up to the deadline, with no safety margin. | A small runtime hardening in slice 2: same arrival-based window and margin. |
| **G. Mind format** | all | Staff keep JSON/`session.json` files; the runtime keeps its own notebook. | Nothing: a fresh notebook is fine. CLI conversations are not precious. |

### G1. Caller-executed tools (runtime)

A turn payload may carry `tools: [{name, description, parameters, mutating}]` offered by the head. The runtime adds them
to the model's tool list as "client tools". When the model calls one, the runtime does not run it: it ends the turn with
the protocol reply the CLI already parses (`{"type":"tool_calls","calls":[...]}`), after saving the pending frame (the
messages so far, including the model's tool calls) in the notebook under the person's session. The next turn arrives
with `toolResults`; the runtime closes the open calls, restores the frame and continues the loop. Rules:

- Only tools offered on that turn can be requested; an unknown name is answered as an error, never run.
- Frames are bounded (count and size) and expire; an unanswered call is closed with `no result` when the person speaks
  again (the manager already does this).
- The protocol reply is machine-read JSON, so the runtime never appends the "[tools used...]" line or an AP3 footnote
  to it. A plain answer stays plain text.
- `connect_to_agent` is just another client tool; the CLI already handles it by name. No special case in the runtime.
- Any head can use it: the CLI today; the console, an IDE or an MCP client later. It is the head-side half of CL4.

### G2. Delegated operations (control plane plus runtime)

An admin-set field on an agent's policy, `delegatedOps: ["agents.build", "skills.build"]`, next to `wakeAgents`, names
operation sets. Each set is the existing run-scoped endpoint, renamed by what it does instead of by who calls it:

- `agents.build`: catalog, validate, publish a configuration agent (today `/runs/:id/builder`, privilege `agents.create`).
- `skills.build`: search the catalog, validate/register/attach a skill package, list/propose systems, discover docs
  (today `/runs/:id/skill-builder`, privileges per operation).

What changes in the control plane: replace the hard-coded `run.agentId !== 'agent-builder'` check with "this agent's
policy grants the set". Everything else stays: the verified human caller is required (cron, smoke, webhook and system
callers are refused), the Bouncer authorizes each operation as that person, every call is ledgered under them, and the
agent holds no standing power. A person without `agents.create` gets the same refusal as in the console.

**Confirmation and risk (built in #971).** An operation runs with the person's privileges. Reads and ordinary changes
run at once and are ledgered `DELEGATED_ACTION_RUN` (actor `agent:<id>`, `onBehalfOf` the person). A risky operation
answers `202 confirmation_required` with a pending-action card `{id, op, summary, expiresAt}`. The person confirms or
declines it with their own session on `POST /api/v1/agents/:id/pending-actions/:actionId` (list:
`GET /api/v1/agents/:id/pending-actions`; console and CLI only, and only that person can decide). The agent then repeats
the identical call with `confirmationId` and it runs once. Risk is policy: the global policy's `riskyOps`, which an admin
edits (the default list until then is publish, delete/purge/retire, spend and budget raises, and grants of skills,
routes, secrets, roles and sign-in providers), plus any keys an agent's own policy adds. An agent can only add. Keys are
`<set>:<op>` or a route operationId, so Factory Manager's API actions use the same list. Loosening stays in Approvals
inside the operation (skill adoption requests on publish, system proposals). Pending actions are in memory (30 minutes);
a restart drops them and the agent asks again.

What changes in the runtime: for each granted set, offer its operations as model tools (the skill helper
`context["ops"]` is deferred; no staff skill needs it). Same pattern as `wake_agent`, which is
offered only when the policy names targets and is refused by the factory otherwise. The legacy agent-id check stays for
one release so a not-yet-converted cartridge keeps working.

### G3. Config pass-through (control plane)

`agentConfigForRun` forwards two settings the runtime can already honor or cheaply learn: `backgroundTasks`
(`{enabled:false}`) and a `tools.exclude` list (names or groups such as the personal-assistant extras). Both are
admin-visible agent settings with defaults that change nothing for existing agents.

### G4. Skill packages from a file map (control plane)

`validate_package` and `register_package` also accept `files: {path: text}`; the control plane packs the archive with
the same limits (5 MiB, 500 entries, no binaries, path rules) that `extractSkillPackage` already enforces, then runs the
same checks. The base64 form stays. Skill authoring then needs no tarball code at all: the soul carries the template
guidance (`json-csv`, `openapi-vendor`), the model produces the files, and the factory packs and validates them.

### What each staff agent becomes

| Staff | Soul | Tools | Skills | Memory | Notes |
| --- | --- | --- | --- | --- | --- |
| Factory Manager | how-to help from the factory docs plus factory actions for the person; page-aware; hands off to the builders | client tools from the CLI and console (G1); factory actions as the person with risk-based confirm cards; conversation handoff (5c) | none | personal-assistant (per-person) | `warmDownSeconds` 900, background off (G3), models route, small budget |
| Agent Builder | interview, then draft, test-chat and publish a configuration agent; hands back when done | `agents.build` ops (G2); handoff | none | personal-assistant | Spends a few model calls per turn (approved). Publish shows a confirm card; the factory's validation is unchanged |
| Skill Builder | plain description, catalog search first, then build, test, register and grant to the person's agent | `skills.build` ops (G2, G4); handoff | none | personal-assistant | Granting the skill (attach) shows a confirm card; needs the `skill-docs` route for discovery, as today |

None adopts a skill, so none needs a per-agent image: all three run directly on the pinned runtime image
(`pin.image`). The structured JSON form agent-builder advertises (`{"op":"validate",...}`) is the same operations
exposed as tools; a direct "call this tool, no model" turn is an optional extra if a head wants it (not in the plan).

## 3. The activation smoke

A configuration agent passes activation smoke with a model call (`runtimes/agent-runtime/runtime/loop.py`, smoke
branch). That needs a working default model when a staff agent deploys. The deterministic builder never needed one.
Seeding must therefore deploy staff only when a model route is healthy (slice 6), the same trap that put Factory
Manager in ERROR on prod.

## 4. One agent with three surfaces?

### 4.1 What exists

- `surface.yaml` is only a trigger list (`http /wake`, cron, webhook, queue, discord), read by the registrar and the
  contract validator. It is not a persona or a front door.
- Everything addresses an agent by its id: the console agent list and fleet views, the CLI (`connect_to_agent`,
  `--manager <id>`), `POST /api/v1/agents/:id/conversation`, `GET /agents/:id/replies`, MCP `agents_converse`, the wake
  route `/runs/:id/wake/:agent`, the console's skill-builder panel, Discord and Buzz bindings.
- A configuration has one soul, one memory section, one skill list, one policy and one budget. Roles (E12) decide which
  *skills* a caller may use, not which persona they are talking to.
- Memory is keyed by person and session (personal assistant) or project and task (team member). The `surface` argument
  to `remember()` is the channel (console, Discord), not a persona.
- Permission to talk is one privilege per agent (`agents.converse`); the extra privileges (`agents.create`, skill
  privileges) are checked per operation on the control plane.

So one agent cannot present three surfaces today.

### 4.2 The smallest generic capability: personas

An agent configuration gains `personas: [{id, name, soul, tools?, requires?}]`. A head addresses `agent` plus an optional
`persona`; the runtime builds the prompt from the persona's soul, offers only its tools, and keeps memory under a key that
includes the persona. The control plane checks `requires` (a privilege) at converse time. This touches, at minimum:

1. contract/config schema and the config store (versioned, bundle export/import);
2. the conversation API, replies cursor and AM5 conversation-requests (a persona is part of the conversation key);
3. the runtime (soul, tool set, memory scope per persona);
4. the console agent list and fleet views (one row, three entries);
5. the CLI (`connect_to_agent` takes a persona; `--manager`);
6. MCP (`agents_converse`) and the wake route;
7. the ledger, budget and spend views (attribute spend to a persona or accept that it is shared);
8. docs, conformance and the Design Authority (a new invariant).

Size L (3 to 5 days) plus a rollout across every head. It would only pay for itself if more agents wanted personas.

### 4.3 Three configuration agents, compared

| | One agent, three personas | Three configuration agents in a staff pack |
| --- | --- | --- |
| Idle infrastructure cost | none | none (identity, task definition, log group per agent; nothing running, no image because no skills) |
| Running cost | one container per active conversation | the same; each agent is its own on-demand task |
| Objects an admin sees | one agent, three personas | three agents, one pack |
| Per-surface permission | needs new `requires` checks | already per agent (`agents.converse`, policy, owners, roles) |
| Per-surface memory and budget | new work | already separate |
| New factory code | personas, about eight places | none beyond G1 to G4, which are needed either way |
| Upgrades | one object | automatic with the fleet runtime rollout, per-agent rollback |

### 4.4 Recommendation

Build the three configuration agents as a staff pack. It meets "config-only" now with no new concept, and Dale's real
goal (nothing running when idle, three named staff, nothing hand-written per agent) is fully met. The honest difference
is object count: three agents instead of one. If that matters to him, personas is slice 9, built on top of the pack
without redoing it; the pack's three souls become the three personas.

## 5. Migration

### Code

Delete `agents/staff/*`, `runtimes/python-staff/`, the staff branches in `landing-zones/aws/codebuild.tf` and the CI
steps, rewrite the conformance check that says the manager is a cartridge under `agents/staff` (CL2), remove the
personal-trainer wiring (`skill-training.ts` handoff and `/runs/:id/training`, `STAFF_TOOLSET_ALIASES`, the console's
"personal-trainer is not admitted yet" note, `site/content/house.json`), and update README, KPF, SPEC, CLI, CREATING_AGENTS
and `agents/README.md`. Amend CL2 and L2 in the Design Authority: house staff are configuration agents seeded from a
pack. The skill training-account API (`PUT /skills/:id/training-account`) is generic and stays until Dale says otherwise.

### Existing installs

- Removing the code touches no registry row. The three rows are repository agents pinned to a commit and image, so they
  keep running as they are until someone converts or purges them. Nothing redeploys them from the new `main`.
- **factory-manager** (prod row, currently ERROR): convert in place (`POST /api/v1/agents/factory-manager/convert`). Same
  id, owners, policy, budget, ledger and memory prefix; the id `factory-manager` stays the CLI default. Its old JSON
  notebooks are not read by the runtime, so CLI chat history starts empty. Fixes the crash by replacing the code that
  crashed.
- **agent-builder** (prod row): convert in place. It had no model and no spend; the policy needs a `models` route and a
  small daily budget first.
- **personal-trainer** (prod row): purge (`POST /api/v1/registry/agents/personal-trainer/purge`), after Dale's yes. That
  removes its identity, task definitions and images. Skill training accounts live on the skills (`skill:<id>`) and are
  unaffected.
- **skill-builder**: create it from the pack; there is nothing to convert.
- Each conversion is a prod change and needs Dale's explicit go, and never between 3:30 and 4:30 AM EST. The rehearsal
  does it first.

### Fresh installs

The installer seeds the pack: three configuration agents from repo-shipped bundles (soul, memory, a policy template with
the `models` route, `delegatedOps` and a small budget), created with the importer's ownership as `POST /api/v1/agents`
does. Bundles are data, not code. Deployment waits until a model route is healthy (section 3); until then the agents sit
undeployed rather than in ERROR. **Decided:** seeded by default (Dale, 2026-12-09); an install setting can turn it off.

**As built (#965):** the control plane seeds, not the installer, because the installer holds no admin credential once
the console's first-admin setup has run, and so AWS, GCP and compose seed the same way. `staff-seed.ts` runs at startup
and every 5 minutes until done: off when `FACTORY_SEED_STAFF=off` (Terraform `seed_staff_pack`, default true; record
`"seed_staff_pack": false`); skipped for good when any pack member's id already exists (every existing factory, prod
included, migrates by the slice 7 runbook); otherwise it waits for the first human admin and the pinned shared runtime,
creates the members as that admin (team agents, the admin their accountable lead) with their policy templates, and
deploys them once the default model answers a probe through gatekeeper-egress. Progress is ledgered by actor
`factory:staff-seed` (STAFF_PACK_SEED_STARTED, STAFF_PACK_MEMBER_CREATED, STAFF_PACK_SEEDED or STAFF_PACK_SEED_SKIPPED),
and the ledger is the marker, so a restart picks up where it stopped. GCP has no shared runtime variables in its landing
zone yet (`FACTORY_RUNTIME_IMAGE` is AWS and compose only), so a GCP factory waits at "waiting for runtime" until GCP
parity adds them.

### GCP (#950)

#950 exists because the GCP admission build has no staff branch for repository-based staff. A configuration agent needs
no admission build. `deployConfigured` registers compute from the pinned runtime image on any provider, and the GCP build
already has the skills-image path if a staff agent ever adopts a skill. So the pack installs on GCP the same way as on
AWS and #950 closes as "no longer needed". It still needs one rehearsal on a GCP install (slice 6); I have not run it.

## 6. Slices

Sizes: S is up to half a day, M is one to two days, L is three to five. They are agent days.

| # | Slice | Size | Depends on |
| --- | --- | --- | --- |
| 1 | **Caller-executed tools (G1).** Runtime offers head-supplied tools, ends a turn on a request, persists and resumes the frame. Tests against a fake model, and the CLI's `ManagerSession` driven end to end against the runtime. CLI protocol documented as generic (AM2/CL4 addendum). Touches every agent, so it ships behind the fleet runtime rollout with per-agent smoke. | M | none |
| 2 | **Config pass-through and warm-window hardening (G3, F).** `backgroundTasks` and `tools.exclude` reach the runtime; the runtime's stay-warm window counts from arrival with a safety margin. | S | none |
| 3 | **Delegated operations (G2).** `delegatedOps` policy field and API; the two run-scoped endpoints check the policy instead of an agent id (legacy id accepted for one release); runtime tools plus `context["ops"]`; ledger and Bouncer tests including refusal for cron, smoke and system callers and for a person without the privilege. | M | none |
| 4 | **File-map skill packages (G4).** `files` accepted by validate and register with the same limits and checks; tests for oversize, bad paths and binaries. | S | none |
| 5 | **Staff pack definitions.** Three bundles (souls for the behaviors above, memory, policy templates with `delegatedOps` and handoff targets), a test that each imports, passes validation and has no code, and an agent-level test per soul against a fake model. No deletions yet. | M | 1, 2, 3, 4 |
| 5b | **Console chat popup.** One popup on every console page. Each turn carries the current page (route and the entity in view) as client context; Factory Manager answers. The popup renders confirm cards from `confirmation_required` replies and the pending-actions API (confirm and decline with the person's session), handoff banners ("Agent Builder is helping"), and the hand-back. The CLI gets the same: handoff in a `factory` session and `factory confirm <id>` or an inline prompt. | M | 3, 5, 5c |
| 5c | **Conversation handoff (generic).** An agent hands the live conversation to another agent and back. It uses an admin-set `handoffAgents` allow-list on the agent's policy (like `wakeAgents`) and a runtime tool `handoff_conversation {agent, summary}`. The control plane records which agent holds the conversation (per person and surface), routes the next turns there with the summary and the page context, and ledgers each handoff. The target can hand back. Refused for scheduled, helper and system turns and for agents off the list. Works for any agents, not only staff. | M | 1 |
| 6 | **Install seeding, AWS and GCP.** The installer creates and (when a model route is healthy) deploys the pack on both clouds behind a setting; rehearsal on the AWS rehearsal and on a GCP install: `factory` answers and runs a read tool, builder publishes a test agent, skill-builder registers a trivial skill. Closes #950 as obsolete. | M | 5 (5b and 5c for the full experience) |
| 7 | **Prod migration (needs Dale's go).** Convert factory-manager and agent-builder in place, purge personal-trainer, verify with a live `factory` session. Runbook in `docs/runbooks`. | S | 6, Dale |
| 8 | **Removal and docs.** Delete `agents/staff`, the python-staff image, AWS staff branch, CI steps and personal-trainer wiring; rewrite the CL2 conformance check; update README, KPF, SPEC, CLI, CREATING_AGENTS, agents/README; Design Authority amendments and gap rows. | M | 7 |
| 9 | ~~Personas~~: not planned (Dale chose the staff pack). | - | - |

Slices 1 to 4 are independent and can run in parallel. 5b and 5c were added for the final interaction design. Total without slice 9: about 8 to 10 agent days; about a week of
calendar time with parallel work. Slice 7 waits on Dale and a clean rehearsal; Dale also signs off on the rehearsal
before any teardown.

## 7. Risks and open questions

- **The runtime is shared by every agent.** G1 and G2 change `loop.py`. Mitigation: the fleet runtime rollout already
  smokes each agent and rolls back per agent; the new behavior is inert unless a turn carries client tools or the policy
  grants operations.
- **A model-driven builder is less exact than a command interpreter.** Every publish still goes through the factory's
  own validation and the person's privileges. It also now spends model money (a few calls per turn).
- **Delegated operations is a confused-deputy surface.** It is safe only because the control plane authorizes each
  operation as the verified person, refuses system callers, and the admin sets the grant. Slice 3 carries negative tests
  for each.
- **Model availability.** A configuration agent cannot pass smoke without a working model; today Anthropic funds and
  Bedrock 5.5 access are the blockers on prod. Seeding deploys staff only when a model route is healthy.
- **Decisions:** settled by Dale on 2026-12-09 (see the top of this note).
