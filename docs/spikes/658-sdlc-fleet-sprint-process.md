# Spike #658: Ship the sprint process as adopter-configurable rules with the SDLC fleet

- **Issue:** [BeerCanLabs/agent-factory#658](https://github.com/BeerCanLabs/agent-factory/issues/658). Deliverables 7–9 (DoR, DoD, ceremonies, the dalesackrider.com reference adopter, fleet-generated adopter answers) are [#659](https://github.com/BeerCanLabs/agent-factory/issues/659).
- **Author:** Grok-Cody. **Status:** research only. This pull request adds this note and `docs/spikes/658-sprint-process.schema.json`. It does not change runtime code, Terraform, `DESIGN_AUTHORITY.md`, or production. No GAP or TSK ids are reserved.
- **Config contract for #659:** [`658-sprint-process.schema.json`](658-sprint-process.schema.json). The `examples` array is the BeerCanLabs default (4-hour bells, Board 4 names, 3 jurors, no human merge gate).

## Design-authority boundary

Cited before any recommendation. No new §6 invariant. The Donna Test already places this work outside the kernel.

- **Donna Test (§6.7, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`).** Sprint membership, retros, review pairing, and who gets reassigned are how the SDLC employees work. They are not compute lifecycle, the network perimeter, secrets binding, or mind storage. The fix belongs in the fleet pattern, not in `packages/*`.
- **GAP-278 / TSK-359 (recorded 2026-11-27).** Board 4 automation is explicitly not a new invariant. Columns and the 4-hour boundary are recorded there as BeerCanLabs facts. A later change that makes the job read config updates that gap text. It does not add a rule.
- **L2.** House staff under `agents/staff` ship in this repo and are skipped by the baked catalog (`packages/registrar/src/catalog.ts`, `walk` skips `staff`). They are not the SDLC fleet.
- **E1–E6 and S1.** Fleet agents still reach GitHub and models only through the gatekeeper-egress. The sprint config is deployment settings, not a secret. Policy env names must start with `SDLC_` (`packages/gatekeeper/src/policy/index.ts`, `POLICY_ENV_PREFIXES`).
- **PROCESS.md "no scheduled tick"** ([agentic-sdlc `docs/PROCESS.md` section 5](https://github.com/BeerCanLabs/agentic-sdlc/blob/main/docs/PROCESS.md), issue agentic-sdlc#101). The delivery loop stays event-driven. The sprint bell is a second clock: how a company batches Ready work, reviews the sprint, and ships non-disruptive changes. It does not replace `sdlc-on-event`.
- **Two uses of "labels", kept separate.** GAP-278 moves a card when a claim, an assignee, or an open pull request says work has started or finished. Dale's sprint rule (captured on #658) says a label does not choose sprint membership: Ready on the board is what makes a candidate. The schema records both. A label does not pull a Backlog card into a sprint. Claim, pull-request, and merge moves stay.

## 1. What installs the SDLC fleet for an adopter today

The fleet is not in this repository. This repo is the office. The employees are [BeerCanLabs/agentic-sdlc](https://github.com/BeerCanLabs/agentic-sdlc) (private). Adopting `agent-factory` and landing a factory (`docs/adopting/getting-started.md`, `landing-zones/`) does not register Flow, Cody, Rev, jurors, or the ops leader.

`agentic-sdlc/docs/ARCHITECTURE.md` splits the fleet into three layers. An adopter binds layer 2 to their factory:

| Layer | Where | What an adopter gets |
|---|---|---|
| Skills | `agentic-sdlc/skills/sdlc-*` | How to plan, triage, break stories, check DoR, code, review, merge, deploy, estimate, and talk to a backlog |
| Fleet pattern | `docs/PROCESS.md`, `docs/FLEET.md`, `docs/INTAKE.md`, `docs/AGENTS.md`, `engine/`, `sdlc.yaml` | Roles, hand-offs, gates, and per-repo input |
| Factory binding | `scripts/setup-fleet.mjs`, `scripts/fleet-registration.mjs`, `scripts/fleet-credentials.mjs` | Agent records, skills to adopt, policy fields, `SDLC_*` env |

There is no `deploy-fleet.sh` in the tree. The README lists it under "Repository Layout (Planned)". The commands that exist are:

1. `node scripts/setup-fleet.mjs <sdlc.yaml> [outDir=dist/fleet]` — renders a local bundle. It validates `sdlc.yaml` against `shared/schemas/sdlc.schema.json`.
2. `node scripts/fleet-registration.mjs <company> [chiefEngineerAgentId] [sdlc.yaml] [deploy.json]` — prints the registration JSON. It calls nothing and reads no secret.
3. The comment at the top of `scripts/fleet-registration.mjs` says the deployment posts that JSON with `submind-aws` `scripts/agent-deploy.sh --fleet`. That script is not in this repo. `GEMINI.md` keeps production deploy scripts in `BeerCanLabs/submind-aws`.

`fleet/README.md` describes the live shape as config-only agents on the shared runtime (`POST /api/v1/agents`, then adopt a skill). `registration()` still emits repository cartridges for `pr-reviewer` and `coder` (`scripts/fleet-entry.mjs` `ROLES`) and lists them in `repositoryAgentIds`. An adopter following `fleet/README.md` does not build an image from this fleet repo. An adopter posting the registration JSON still has those two ids marked as repository agents. Ops leader, FinOps, and the conductor are config-only in both write-ups. The juror is a helper (`POST /api/v1/registry/subagents`, `agents/juror/subagent.yaml`).

### What the installer copies

`setupFleet` in `scripts/setup-fleet.mjs` copies four directories and writes four generated files:

| Copied or written | Source | Notes |
|---|---|---|
| `agents/conductor`, `agents/coder`, `agents/pr-reviewer` | cartridge tree | Display name written into `cartridge.yaml` and the `soul.md` heading. A company slug rewrites `id` and the memory prefix. |
| `agents/juror` | `subagent.yaml` | Helper id rewritten when `fleet.company` is set. Not a cartridge. |
| `fleet.json` | generated | Company slug and agent ids, so the conductor wakes its own reviewer and the reviewer its own juror. |
| `names.json`, `credentials.json`, `backlog.json` | generated | Display names, a GitHub App credential plan, and the backlog skill id. |
| `chief-architect-soul.md` | generated | Only when the conductor has its own name and the architect has a persona. |

Conductor, ops-leader, and FinOps prompt text is not copied from a doc. `conductorSoul`, `opsLeaderSoul`, and `finopsSoul` in `scripts/fleet-registration.mjs` are string templates. They describe the delivery loop. They do not mention sprints, bells, stretch, or retros.

Skills are a separate pack step. `node scripts/pack-skill.mjs <skill>` writes a `.tar.gz`. `docs/ARCHITECTURE.md` says to register that archive with `factory skill register`, not the skill folder. `setup-fleet.mjs` does not pack or register skills. `phase4SkillExamples()` prints example text for the story-breaker and the DoR checker and is not part of `registration()`, so a fleet deploy does not register them.

GitHub Apps are not created by the script. `fleet/README.md` says each named agent gets its app from the factory console (credentials chip, GitHub App, Start). The factory route is `POST /api/v1/keymaster/agents/:id/github-app/start` (`docs/CREATING_AGENTS.md`). An agent that adopted `sdlc-conductor` also receives the issue, pull request, and check events on `/hooks/:agentId` (`packages/control-plane/src/github-webhooks.ts`).

The board is not created. `sdlc.yaml` `board` names an existing project (`org`, `project` number, `title`, coder login, reviewer login). `shared/schemas/sdlc.schema.json` has no status-column names and no sprint fields. `additionalProperties` is false, so a `sprint` key is invalid today.

`SDLC_FLEET_CONFIG` is built in `deploymentEnv`. Per repo it stores the parsed `sdlc.yaml` with the `fleet` display-name block removed. A future `sprint` object would ride along inside that JSON. Two budgets cap how large it can be: `policyEnvError` in `scripts/fleet-registration.mjs` refuses an agent env over 6,000 bytes, and `validateEnv` in `packages/gatekeeper/src/policy/index.ts` refuses a value that blows the ECS RunTask override budget (`evaluatePolicyEnvBudget`, `packages/contract/src/ecs-env-budget.ts`). The sprint object has to stay small. The narrative stays in a doc, not in the env. `docs/operations/sdlc-trigger-path.md` records that growing this JSON already crash-looped Flow.

### Who the registration creates

From `engine/fleet-ids.mjs` `PLAIN_IDS` and `companyIds`. A company slug `acme` yields `acme-conductor`, `acme-coder`, `acme-pr-reviewer`, `acme-ops-leader`, `acme-finops`, `acme-juror`.

| Role | Id shape | Skill | In `setup-fleet` bundle |
|---|---|---|---|
| Conductor (Flow) | `<company>-conductor` | `sdlc-conductor`, `sdlc-merge`, backlog skill | cartridge copied |
| Coder (Cody) | `<company>-coder` | backlog skill on the cartridge; `skills/sdlc-coder` is the reference skill | cartridge copied |
| Reviewer (Rev) | `<company>-pr-reviewer` | `skills/sdlc-reviewer` | cartridge copied |
| Juror | `<company>-juror` | helper prompt `agents/juror` | subagent copied |
| Ops leader | `<company>-ops-leader` | `sdlc-ops` | not copied; registration only |
| FinOps | `<company>-finops` | `sdlc-finops` | not copied; registration only |
| Chief architect | existing agent id, default `archie` | `sdlc-submit-plan`, `sdlc-triage` | soul file only when a persona is set |

`deploy.json` `existing_agents` can bind conductor, ops-leader, or finops to an agent that already exists (`fleet/README.md`, `#126`). Coder and reviewer cannot be bound. BeerCanLabs' live ids in `docs/operations/sdlc-trigger-path.md` are `beercanlabs-conductor`, `beercanlabs-coder`, `beercanlabs-pr-reviewer`, `beercanlabs-ops-leader`, plus `archie` and `finley`.

The name Thanos appears in one sentence of `docs/operations/sdlc-trigger-path.md` ("Nobody should have to wake Cody, Rev or Thanos by hand"). It is not a `PLAIN_IDS` entry and not a string in `agentic-sdlc` registration. The retro rule can store the name. Binding it to an agent id is separate work.

## 2. Where the process rules live today

Two different documents are easy to mix up.

**The delivery loop is in git and does ship with the fleet repo.** [agentic-sdlc `docs/PROCESS.md`](https://github.com/BeerCanLabs/agentic-sdlc/blob/main/docs/PROCESS.md) (approved 31 Oct 2026) is plan, plan gate, budget hold, stories, Definition of Ready, coding PR, review, 3-juror tally, merge, deploy, rollback. `docs/DEFINITION_OF_READY.md`, `docs/DEFINITION_OF_DONE.md`, and `shared/rules/dor.yaml` / `dod.yaml` sit beside it. `docs/FLEET.md` names the six roles. An adopter who clones `agentic-sdlc` can read these. `setup-fleet.mjs` does not copy `docs/` into the bundle, and the generated souls do not point at `PROCESS.md`. A config-only agent on the shared runtime gets the soul string from registration, not the markdown file. So the loop is in the fleet repo, and it is not installed into the agent's prompt or the adopter's product repo.

**The sprint rules are not in that installer.** They are not in `PROCESS.md` (that doc forbids a scheduled tick). They are not in `agents/staff/factory-manager/soul.md` (the Factory Manager answers cost, state, budgets, and approvals for one signed-in person). They are not in this repo's `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`.

They live in:

- Factory Manager's operating practice. `board-sync` calls this "the 4-hour orchestrator" and treats itself as the backstop (`.github/scripts/board-sync.mjs`, the comment on `decideBoundaryActions`). There is no orchestrator script in this repo or in `agentic-sdlc`.
- [Issue #583](https://github.com/BeerCanLabs/agent-factory/issues/583), the planning issue. The body still says "Every 4-Hour Cycle" and lists windows through 29 Nov 2026. Later comments record the rules #658 asks to capture: the sprint issue lifecycle, the stretch list, the retro, cross-vendor review, reassignment with a live check, and Design Authority reservations. Those comments are visible to someone who opens #583. They are not visible to an adopter's agents, a cloud agent in another repo, or a vendor that was not on that thread.

The stall check is the same practice, not a script. On 28 Nov 2026 Grok-Flow reassigned AGY's Sprint 4 work after AGY did not respond during the 4-hour window, and logged the move on #583. Later the same day Dale's Rule 1 on that issue required a live check of comments, reviews, and commits before a silence window is treated as "offline". No minute count is written down. The factory's nearby timers are a different clock: Flow's schedule `sched-95164105-cdeb-479a-82de-13c5a6ed70b0` runs `5 * * * *` America/Phoenix and sends `fleet-resumed` (`docs/operations/sdlc-trigger-path.md`), and the Timekeeper fires agent crons once a minute (`packages/control-plane/src/schedules.ts`, the loop in `packages/control-plane/src/index.ts`). Neither reads a sprint length.

## 3. Recommended home

Put the rules in the fleet repo, on layer 2, in two artifacts that already have a slot:

1. **Narrative:** `agentic-sdlc/docs/SPRINT.md`, next to `PROCESS.md`. `PROCESS.md` stays the delivery loop. `SPRINT.md` is the sprint clock. `docs/AGENTS.md` in that repo links both. `setup-fleet.mjs` copies `docs/SPRINT.md` into the bundle so a bundle deploy carries the prose, and the conductor soul links to it in one line. The prose is the explanation. The config is what jobs read.
2. **Adopter-editable config:** a `sprint` object on the adopter's `sdlc.yaml`, validated by a new `agentic-sdlc/shared/schemas/sprint.schema.json` that `$ref`s the schema in this spike (or copies it once #659 lands). `shared/schemas/sdlc.schema.json` gains `"sprint": { "$ref": "sprint.schema.json" }` and stays `additionalProperties: false`. One file per target repo is already the adopter's edit surface (`examples/agent-factory.sdlc.yaml` is the BeerCanLabs example). The company-wide default can also sit once on `deploy.json`. Registration puts **one** sprint object on `SDLC_FLEET_CONFIG` (the deploy default, with a per-repo override only when that repo differs), so six repos do not repeat the same object inside the 6,000-byte env.

This ships with the fleet install because the adopter already clones `agentic-sdlc` and already edits `sdlc.yaml`. It does not ship by editing `packages/*`. An adopter changes the length, the zone, the column names, the pairs, and the juror count in their own `sdlc.yaml`. They do not fork the factory kernel.

### Pointers in this repo

`AGENTS.md`, `CLAUDE.md`, and `GEMINI.md` are what cloud agents and vendor agents read when they work **this** repository. They should point at the fleet doc and at the target repo's `sprint` block. Proposed paragraph, to be added by the follow-up in section 6 (not in this pull request):

> Sprint process for a fleet repo lives in the agentic-sdlc fleet pattern: `docs/SPRINT.md` plus the `sprint` object on that repo's `sdlc.yaml` (schema `shared/schemas/sprint.schema.json`). Board status is the source of truth. The BeerCanLabs default is 4-hour bells at 00:00, 04:00, 08:00, 12:00, 16:00, and 20:00 America/Phoenix. Change the `sprint` object to use another length. Do not hardcode the bells, and do not treat a label as a sprint assignment.

Until `SPRINT.md` exists, the pointer can name this spike and the schema file. Agents working some other product repo will not see this repo's `AGENTS.md`. The copy that reaches them is the one in `agentic-sdlc`, which is why the home is there and the three files here are only a pointer.

### Why not the other slots

| Slot | Why it is the wrong home |
|---|---|
| `packages/*` or a new factory API | Donna Test. The office does not store a company's sprint rules. |
| `agents/staff/factory-manager` | Optional house staff for the `factory` CLI. Not loaded by `loadCatalog`. Not deployed with the fleet. Its soul has no sprint text. |
| `DESIGN_AUTHORITY.md` | GAP-278 already records Board 4 and says not to add an invariant. Adopter edits do not belong in the kernel SSOT. |
| Issue #583 | One company's planning thread. Invisible to adopters and to agents that are not watching it. |
| `.github/workflows/board-sync.yml` alone | This repo's Board 4 job. An adopter's product repo does not contain it. The job should read the config. It should not be the config. |

## 4. Proposed config schema

The schema is [`658-sprint-process.schema.json`](658-sprint-process.schema.json) (JSON Schema draft 2020-12). It describes the `sprint` object only. #659 should treat that file as the contract and copy it into `agentic-sdlc/shared/schemas/sprint.schema.json` when the fleet change is groomed. The `examples[0]` value is the BeerCanLabs default below.

```yaml
sprint:
  cadence:
    length: { unit: hours, count: 4 }          # or { unit: days, count: 14 }
    timezone: America/Phoenix
    start: { time: "00:00" }                   # weekday or date when length is in days
    boundaries: ["00:00", "04:00", "08:00", "12:00", "16:00", "20:00"]
  board:
    sourceOfTruth: status
    labelsNeverOverride: true
    readyAreSprintCandidates: true
    columns:
      backlog: Backlog
      ready: Ready
      currentSprint: Current Sprint
      nextSprint: Next Sprint
      inProgress: In Progress
      inReview: In Review
      done: Done
  issue:
    onePerSprint: true
    holdsAssignments: true
    planningIssueHoldsAssignments: false
    planningIssuePointsAtActive: true
    untilWorkComplete: currentSprint           # keys into columns
    then: inReview
    afterRetro: done
    retroCommentRequired: true
  stretch:
    enabled: true
    livesOn: sprint-issue                      # the list is issue content, not ticket numbers here
    claim: top-unclaimed
  retro:
    contributors:
      - { provider: AGY,  roles: [flow, cody, rev], when: took-part }
      - { provider: Grok, roles: [flow, cody, rev], when: took-part }
      - { provider: BCL,  roles: [flow, cody, rev], when: took-part }
    later:
      - { name: Thanos, when: later }
  review:
    pairing:
      - { author: grok-cody, reviewer: agy-rev }
      - { author: agy-cody, reviewer: grok-rev }
    sameVendorFallback: call-out
  mergeGate:
    ci: green                                  # check names stay in sdlc.yaml required_checks
    jurors: 3
    humanGate: false
    jury:                                      # from PROCESS.md section 3, so the other "3" is explicit
      blockerOrBugKeep: { atLeast: 2 }         # out of mergeGate.jurors
      nitKeep: all
      maxSendBacks: 3                          # matches limits.max_sendbacks const 3
  deploy:
    nonDisruptive: at-bell
    disruptive: owner-sets-time                # not sdlc.yaml deploy.requires_approval
  reassignment:
    silence: { unit: sprint, count: 1 }        # no minute count is written down; this scales with cadence
    liveCheck: true
    logOn: planning-issue
  reservations:
    where: planning-issue
    series: [GAP, TSK]                         # empty array if the adopter has no design-authority ledger
```

Field notes #659 needs:

- **`cadence.length`.** `hours` with a count that divides 24 (1, 2, 3, 4, 6, 8, 12, 24) tiles the day from `start.time`. Any other hour count requires `boundaries`. A day length splits three ways. `count: 1` is daily at `start.time` and needs no date or weekday. `count: 7` requires `start.weekday`. Any day count above 1 other than 7, including 14, requires `start.date` as the first boundary, because a weekday does not say which week a two-week sprint starts on.
- **`board.columns`.** Keys are stable. Values are the project’s Status option names. BeerCanLabs Board 4 uses the names in the example (GAP-278, `.github/scripts/board-sync.mjs` `STATUS`).
- **`issue`.** One sprint issue holds assignments. The planning issue only points at the active sprint issue. The sprint issue stays in Current Sprint until the work is done, moves to In Review for the review and the retro comment, then moves to Done.
- **`stretch`.** Enabled, and the list lives on the sprint issue. Claiming takes the top unclaimed item. Ticket numbers are not config.
- **`retro.contributors`.** Every provider that took part, for Flow, Cody, and Rev. `later` records Thanos without requiring that feedback yet, and without inventing an agent id.
- **`review`.** The pairs are the cross-vendor rule. `sameVendorFallback: call-out` means a same-vendor review is allowed only when the review says it is a fallback.
- **`mergeGate.jurors`.** The number of juror verdicts on the approving review. `humanGate: false` is "no human gate". `jury` copies the survival rule from PROCESS.md section 3 (blocker or bug kept at 2 of 3, nit kept only at 3 of 3, three send-backs) so that rule is not a second hidden 3. #659 owns ceremonies and may change `jury`.
- **`deploy`.** Non-disruptive changes ship at the bell. A disruptive change waits until the owner sets a time. `sdlc.yaml` `deploy.requires_approval` stays the pin-PR switch (`docs/FLEET.md`). The plan-budget hold in PROCESS.md section 1 stays a human hold on the plan. Those three gates are different.
- **`reassignment`.** Silence defaults to one sprint, then `liveCheck` (Dale, 28 Nov 2026, on #583), and the move is logged on the planning issue.
- **`reservations`.** GAP and TSK pairs are reserved by a comment on the planning issue. An adopter who does not use Design Authority ids sets `series` to `[]`.

An 8-hour adopter changes `length.count` to 8 and lists `00:00`, `08:00`, `16:00` (or omits `boundaries` and keeps `start.time` `00:00`). A two-week adopter sets `length` to `{ unit: days, count: 14 }`, `start.time`, and `start.date`.

## 5. Places that hardcode today's cadence

These readers should take the schema instead of a literal. None of them read it today.

| Place | What is hardcoded | What it should read |
|---|---|---|
| `.github/workflows/board-sync.yml` | Cron `0 3,7,11,15,19,23 * * *`, comment naming 00/04/08/12/16/20 America/Phoenix. Project id `PVT_kwDOEz3Oo84BthuH` and status field id are BeerCanLabs Board 4. Latch issue `628`. | A frequent cron that no-ops unless `cadence` says this instant is a bell. GitHub cron cannot be generated from YAML at runtime, so the schedule stays "often enough" and the decision moves into the script. Column names and the project come from `board`. |
| `.github/scripts/board-sync.mjs` | `SPRINT_HOURS = [0, 4, 8, 12, 16, 20]`, `PHOENIX_OFFSET_MS`, `4 * 60` inside `sprintWindow`, `boundaryKey`, and `isNearBoundary`. `STATUS` names. `decideBoundaryActions` flushes Current Sprint to In Progress, then Next Sprint to Current Sprint. The comment on that function calls the 4-hour orchestrator the backstop. | `cadence` for the window math. `board.columns` for names. The flush order stays: current sprint column, then next sprint column. `labelsNeverOverride` means a label does not change sprint membership. GAP-278 claim / PR / merge moves stay. |
| `.github/scripts/board-sync.test.mjs` | Fixtures at those hours, those names, and a 16:26 MST mid-window no-op. | Same cases as the default example, plus an 8-hour case and a mid-window no-op under that cadence. |
| `DESIGN_AUTHORITY.md` GAP-278 and TSK-359 | Prose that the boundary is 4 hours and the columns are fixed. | Updated when the job reads config. Not a new invariant. Out of scope for this spike. |
| `scripts/check-juror-tally.mjs` | Juror index regex `[123]`. A valid tally is exactly three jurors (`Object.keys(jurors).length !== 3`). | `mergeGate.jurors`. |
| `.github/workflows/juror-tally-check.yml` and `juror-tally-fork-review.yml` | Job name and step title say "3-juror". The script is the real constant. | The workflow can stay. The script reads the count. |
| `agentic-sdlc/skills/sdlc-backlog-github/sdlc_backlog_github/__init__.py` | `BOARD_STATUSES = ("Backlog", "Ready", "In progress", "In review", "Merged", "Deployed", "Done")`. `OPTIONAL_STATUSES` skips a missing Merged or Deployed column (0.2.2, agentic-sdlc#155). Matching is case-insensitive, which is why Board 4's `In Progress` works and `In progress` works. **Current Sprint and Next Sprint are not in the tuple**, so the skill cannot name the sprint columns. | When `sprint` is present, accept `board.columns` values. Keep Merged and Deployed optional for boards that still have them. |
| `agentic-sdlc/shared/schemas/sdlc.schema.json` | `limits.max_sendbacks` is `const: 3`. `board` has no column names. No `sprint` property, and `additionalProperties: false`. | `$ref` the sprint schema. Keep `max_sendbacks` aligned with `mergeGate.jury.maxSendBacks`. |
| `agentic-sdlc/engine/tally.mjs` and PROCESS.md section 3 | Blocker or bug survives at 2 of 3. Nit survives at 3 of 3. Three jurors, three models. | `mergeGate.jurors` and `mergeGate.jury`. |
| `agentic-sdlc/scripts/fleet-registration.mjs` `deploymentEnv` | `SDLC_FLEET_CONFIG.repos` drops `fleet` and keeps every other key, so a sprint block would be copied once the schema allows it. It is not called out, and nothing bounds it separately from the 6,000-byte cap. | Put one sprint object on the fleet config. Per-repo override only when the repo differs. |
| `agentic-sdlc/scripts/setup-fleet.mjs` | Copies agents and generated JSON. Does not copy docs or a sprint file. | Copy `docs/SPRINT.md` and the resolved sprint JSON into the bundle. |
| `docs/operations/sdlc-trigger-path.md` | Documents the hourly `fleet-resumed` schedule and the column-name mismatch (`In progress` versus `In Progress`). | Say that this schedule is the delivery-loop catch-up, not the sprint bell, and point at `sprint`. |
| Grok-Flow orchestrator and stall check | Not in git. Practice on #583: at each bell, create the next sprint issue, point the planning issue at it, move cards, reassign after silence plus a live check, reserve GAP/TSK ids on the planning issue. `board-sync` is the card-move backstop when that routine does not run (the 28 Nov check-ins say the Action did not fire and the moves were done by hand). | A conductor skill, or a documented Flow routine, that reads `sprint` from `SDLC_FLEET_CONFIG`. Reassignment uses `reassignment`. Reservations use `reservations`. Card moves stay in board-sync so a missed routine still has the backstop. |
| Issue #583 body | The check-in template and the window table hardcode 4 hours and America/Phoenix. | The planning issue points at the active sprint issue and at `sdlc.yaml`. It stops being the spec. |

Leave these alone. They are the other clock:

- `packages/control-plane/src/github-webhooks.ts` `conductorEventFor` maps GitHub deliveries to `sdlc-on-event`. No sprint length.
- Flow's `5 * * * *` America/Phoenix `fleet-resumed` schedule. Catch-up for events missed while paused.
- `sdlc.yaml` `deploy.requires_approval` and the plan-budget hold.

## 6. Follow-up stories

Draft text only. No issues were opened. Sizes match the note on spike #626: S is under half a sprint slot, M is about one, L is two or three. Owners are left to grooming. Suggested order is the order below. Stories 1–3 can land before any job reads the file.

1. **Publish the schema and `docs/SPRINT.md` in agentic-sdlc.** Copy `658-sprint-process.schema.json` to `shared/schemas/sprint.schema.json`. Reference it from `sdlc.schema.json`. Add the BeerCanLabs example to `examples/agent-factory.sdlc.yaml`. Write `docs/SPRINT.md` from section 3 and section 4 of this spike, and link it from that repo's `docs/AGENTS.md` and `docs/PROCESS.md` (one line: the sprint clock is a different document). Tests: the existing schema suite accepts the example and rejects a 5-hour length with no `boundaries`, a 14-day length with no `start.date`, and an unknown property. **Size S. Repo: agentic-sdlc.**
2. **Carry the config through install.** `setup-fleet.mjs` copies `docs/SPRINT.md` and writes `sprint.json` (the resolved object) into the bundle. `deploymentEnv` puts one `sprint` object on `SDLC_FLEET_CONFIG`, plus a per-repo override only when it differs, and the existing env-size check still fails the registration when the JSON is too big. Conductor, ops, and FinOps souls gain one sentence pointing at the sprint rules. **Size S. Repo: agentic-sdlc.** Depends on 1.
3. **Point this repo's agent instructions at the rules.** Add the paragraph in section 3 to `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md`. Until story 1 merges, the paragraph names this spike and the schema file. **Size S. Repo: agent-factory. Docs only.**
4. **board-sync reads `sprint`.** Replace `SPRINT_HOURS`, the Phoenix offset, and the `4 * 60` window with `cadence`. Read column names from `board.columns`. Keep a fixed frequent cron. Mid-window runs still no-op. Default to the BeerCanLabs example when the file is absent, so today's tests keep passing. Add an 8-hour fixture. Do not create or rename Status options. **Size M. Repo: agent-factory.** Depends on 1 for the file format. Can start against the example in this spike.
5. **Juror tally reads `mergeGate.jurors`.** `scripts/check-juror-tally.mjs` stops assuming three. Tests cover 3 (default) and one other count. The workflow titles can stay. **Size M. Repo: agent-factory.** The matching change in `engine/tally.mjs` (survival counts) is the same story in agentic-sdlc, or the story next to it if the jury math needs its own review.
6. **Backlog skill accepts the sprint columns.** `BOARD_STATUSES` grows by the configured column names when `sprint` is present. Current Sprint and Next Sprint work on Board 4. Merged and Deployed stay optional. Case-insensitive match stays. **Size M. Repo: agentic-sdlc.** Depends on 1 and 2.
7. **Orchestrator routine and stall check read the config.** A conductor skill (or a Flow routine documented in `docs/SPRINT.md` and implemented beside `sdlc-on-event`) does the work that today lives only on #583: at a bell, open the sprint issue, point the planning issue at it, and leave card moves to board-sync. Reassign after `reassignment.silence` only after `liveCheck`, and log the move on the planning issue. Reserve `reservations.series` ids only on that planning issue. This is fleet behavior, not a kernel timer, and it does not add a tick to the delivery loop. **Size L. Repo: agentic-sdlc.** Depends on 2. board-sync (story 4) remains the backstop.
8. **Rewrite the GAP-278 / TSK-359 wording** once story 4 has landed, so the gap describes a config-driven boundary and the recorded column names as the BeerCanLabs default. No new invariant. **Size S. Repo: agent-factory.** Needs a Design Authority lock when it is implemented. Not part of this spike.

#659 builds on the schema file. It should not invent a second shape for length, columns, pairing, juror count, deploy, stretch, retro, reassignment, or reservations.
