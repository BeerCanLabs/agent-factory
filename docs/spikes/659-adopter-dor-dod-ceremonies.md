# Spike #659: Adopter DoR, DoD, and sprint ceremonies

- **Issue:** [BeerCanLabs/agent-factory#659](https://github.com/BeerCanLabs/agent-factory/issues/659). Split from [#658](https://github.com/BeerCanLabs/agent-factory/issues/658) (deliverables 7–9). The config contract is [`658-sprint-process.schema.json`](658-sprint-process.schema.json), merged in [PR #736](https://github.com/BeerCanLabs/agent-factory/pull/736).
- **Also used:** [PR #735](https://github.com/BeerCanLabs/agent-factory/pull/735) / [#664](https://github.com/BeerCanLabs/agent-factory/issues/664), the paused-vendor-session spike. A bell does not resume an Antigravity chat. Ceremony assignment below uses that recommendation. #735 was still open when this note was written.
- **Author:** Grok-Cody, reassigned from AGY-Cody at the Sprint 16 bell ([#750](https://github.com/BeerCanLabs/agent-factory/issues/750)). **Status:** research only. This pull request adds this note and [`659-ceremonies.schema.json`](659-ceremonies.schema.json). It does not change runtime code, Terraform, `DESIGN_AUTHORITY.md`, or production. No GAP or TSK ids are reserved.
- **Reference adopter:** dalesackrider.com, this fleet, 4-hour sprints, [Board 4](https://github.com/orgs/BeerCanLabs/projects/4) only. That practice is the worked example and the shipped default in the ceremony schema's `examples[0]`.

## Design-authority boundary

Cited before any recommendation. No new §6 invariant. The Donna Test already places this work outside the kernel. No task lock: the files in this pull request are the spike record, and the follow-up stories name the repos they will edit.

- **Donna Test (§6.7, `AGENTS.md`, `CLAUDE.md`).** DoR, DoD, planning, grooming, and retros are how the SDLC employees decide what is ready and what the sprint contained. They are not compute lifecycle, the network perimeter, secrets binding, or mind storage. The change belongs in the fleet pattern (`BeerCanLabs/agentic-sdlc`), not in `packages/*`.
- **GAP-278 / TSK-359.** Board 4 automation is not a new invariant. Column names and the 4-hour boundary stay BeerCanLabs facts until a job reads `sprint`. Ceremony work does not create, edit, or delete project views, and it does not add a Status option.
- **E1–E6 and S1.** Fleet agents still reach GitHub and models only through the gatekeeper-egress. Ceremony text is deployment settings, not a secret. It rides inside `SDLC_FLEET_CONFIG` only as the short id-and-text list. The prose stays in a doc, under the same 6,000-byte env cap [#658](658-sdlc-fleet-sprint-process.md) already recorded.
- **PROCESS.md section 5** ([agentic-sdlc](https://github.com/BeerCanLabs/agentic-sdlc/blob/main/docs/PROCESS.md), issue agentic-sdlc#101). The delivery loop stays event-driven. Planning runs at the sprint bell, which #658 already separated as a second clock. Grooming runs from a comment on the planning issue. Neither one adds a tick to `sdlc-on-event`.
- **#658 schema.** This spike does not invent a second shape for cadence, columns, pairing, juror count, deploy, stretch, reassignment, or reservations. `mergeGate.jury` stays as #658 copied it from PROCESS.md section 3 (blocker or bug kept at 2 of 3, nit kept only when every juror keeps it, three send-backs). #659 confirms those numbers for dalesackrider.com. It does not revise them.
- **#664.** Engagement heads, the GitHub App webhook, the Timekeeper, and `board-sync` wake factory agents or move cards. None of them resumes a paused Antigravity session. `pull_request` action `review_requested` is still ignored. Ceremony text can name a factory agent. It cannot poke the paused chat.

## Where the new fields sit

[`659-ceremonies.schema.json`](659-ceremonies.schema.json) is the fragment to merge into `sprint`:

| Fragment key | Lands on the sprint object as | What #658 already covers, so this key stays small |
|---|---|---|
| `definitionOfReady` | `sprint.definitionOfReady` | — |
| `definitionOfDone` | `sprint.definitionOfDone` | — |
| `planning` | `sprint.planning` | When the bell is (`cadence`). Ready candidates and "the planning issue only points at the sprint issue" (`board`, `issue`). |
| `grooming` | `sprint.grooming` | Column names (`board.columns`). |
| `retroReport` | `sprint.retro.report` | Who owes feedback (`retro.contributors`, `retro.later`). The sprint issue's In Review → Done move (`issue.then`, `issue.afterRetro`, `issue.retroCommentRequired`). |

`examples/agent-factory.sdlc.yaml` in agentic-sdlc has no `board` and no `sprint`. Its display names (Maestro, Switch, Juris, Geordi, Ledger) are the template defaults. They are not the names this fleet uses. The worked example below is the operating practice. The publish story writes it into that file.

## 1. Definition of Ready

### What ships today

[agentic-sdlc `docs/DEFINITION_OF_READY.md`](https://github.com/BeerCanLabs/agentic-sdlc/blob/main/docs/DEFINITION_OF_READY.md), confirmed by Dale on 31 Oct 2026, lists ten items. [`shared/rules/dor.yaml`](https://github.com/BeerCanLabs/agentic-sdlc/blob/main/shared/rules/dor.yaml) mirrors them (`dor-01` through `dor-10`). [`shared/schemas/story.schema.json`](https://github.com/BeerCanLabs/agentic-sdlc/blob/main/shared/schemas/story.schema.json) requires the same fields, including `out_of_scope` with at least one entry. `skills/sdlc-dor-checker` 0.2.4 content-reviews that list. `setup-fleet.mjs` does not copy the markdown or register the skill. A deployed checker is a packed skill (`node scripts/pack-skill.mjs sdlc-dor-checker`) adopted onto the agent. The package vendors `dor.yaml`.

The ten checks, and what the checker actually rejects (from `skills/sdlc-dor-checker/sdlc_dor_checker/__init__.py`):

| Id | Shipped text | Content check beyond the schema |
|---|---|---|
| dor-01 | Linked to an epic in an approved plan | Plan file on the default branch and a merged approving PR, or a trusted `triage:story` marker whose epic is that issue |
| dor-02 | One-sentence outcome; in-scope and out-of-scope listed | Outcome is one sentence. Both lists are non-empty. The two lists are not copies |
| dor-03 | Testable acceptance criteria (Given / When / Then) | Each criterion has three different, non-placeholder clauses |
| dor-04 | Files or modules expected to change, with links | Concrete repo paths. A path segment that is only `example`, `todo`, or `tbd` fails |
| dor-05 | Dependencies merged, or explicitly stubbed | Empty is allowed. `open` fails once the story is Ready |
| dor-06 | Test plan: unit, integration, and the production check if it ships | Unit names a test. Integration is present (or `n/a:` plus a real reason). A deploy-point needs a production check |
| dor-07 | Security and authorization impact noted | The words privilege, data, or egress, or an explicit `None` |
| dor-08 | Deploy-point flag | A boolean |
| dor-09 | Fits in one PR (about 400 lines) | `estimate_lines` from 1 to 400 |
| dor-10 | Rollback note | Says how to undo the change |

### Dale's list, which is the shipped default

Dale's DoR for this fleet, applied by the Sprint 9 grooming audits on #658 and #659 and recorded for this spike:

1. **dor-ac** — Actionable, verifiable acceptance criteria.
2. **dor-value** — Roadmap value is stated.
3. **dor-sprint** — Fits one sprint.
4. **dor-deps** — Dependencies are called out.
5. **dor-dod** — Definition of Done matches the acceptance criteria.

An out-of-scope list is not required.

The Board 4 label `dor: ready` still says "meets all 6 DoR criteria". The audits name the deliverable, the dependency, the size, and that DoD matches the acceptance criteria. They do not enumerate a sixth line. This spike does not invent one. A later grooming note that names a sixth item edits `definitionOfReady.items` in a PR.

`dale-board` is `examples[0]`. `dor-01-10` stays a selectable profile so an adopter can keep the 31 Oct checklist. `outOfScopeList` is locked to the profile: `not-required` on `dale-board`, `required` on `dor-01-10`. The checker cannot enforce a sentence it has no branch for, so a brand-new item id is a checker change, not a config-only edit. Editing the `text` of a known id, or switching profile, is the config-only edit.

### Where the adopter edits it

On the `sprint` object in the target repo's `sdlc.yaml`, key `definitionOfReady`. The prose that explains the words lives in `agentic-sdlc/docs/SPRINT.md` (the home #658 already picked), in a ceremonies section. `DEFINITION_OF_READY.md` and `dor.yaml` stay the `dor-01-10` profile's source. They stop being the only checklist once the checker reads `sprint`.

### Who reads it

| Agent | What it reads today | What it should read |
|---|---|---|
| `sdlc-dor-checker` | Vendored `dor.yaml`, then the story object | `definitionOfReady.profile`. `dale-board` runs the five items and accepts an empty `out_of_scope`. `dor-01-10` keeps today's ten |
| `sdlc-story-breaker` | `story.schema.json`, including a required out-of-scope list | The same profile, so a plan that does not list out-of-scope can still file a story that passes `dale-board` |
| `sdlc-conductor` | `ready_record()`: the last `sdlc-dor` check passed for this story | Unchanged. It trusts the checker's result |
| Architect (`sdlc-triage`) | On `route: story`, calls the checker with `write_story` | The checker applies the profile. Triage itself does not grow a second list |
| `engine/story.mjs` `checkReady` | The story schema | `out_of_scope` `minItems` is 0 when the profile is `dale-board` |

`dor-dod` passes when the story has no done list besides its acceptance criteria. A second done list that says something else fails. That is how "DoD matches AC" is checked without a prose grader.

### How it is enforced today

On failure the checker labels `dor-failed`, removes `ready`, and comments the failing ids. On pass it labels `ready`, and only after it has seen the plan on the default branch and the merged approving PR (or the trusted triage record). With `board` set on `sdlc.yaml`, a pass moves the card to `Ready` and a fail moves it to `Backlog`, forward-only: an item already in progress, in review, merged, deployed, or done is left alone. The conductor starts work from that Ready column. It does not break plans.

The board vocabulary in the skill is still `Backlog`, `Ready`, `In progress`, `In review`, `Merged`, `Deployed`, `Done`. Current Sprint and Next Sprint are not in it (#658, backlog skill). Grooming in the follow-up moves only between Backlog and Ready.

The checker does not implement `dale-board`. A story with an empty `out_of_scope` fails dor-02 today, including on this fleet, until the follow-up lands.

## 2. Definition of Done

### What ships today

[agentic-sdlc `docs/DEFINITION_OF_DONE.md`](https://github.com/BeerCanLabs/agentic-sdlc/blob/main/docs/DEFINITION_OF_DONE.md), confirmed by Dale on 31 Oct 2026, and [`shared/rules/dod.yaml`](https://github.com/BeerCanLabs/agentic-sdlc/blob/main/shared/rules/dod.yaml) (`dod-01` through `dod-07`). The yaml header says `tests/rules.test.mjs` keeps the mirror in sync with the markdown. There is no `sdlc-dod-checker` skill in the tree. PROCESS.md section 3 says the story closes when the Definition of Done holds. The agents enforce the mechanical half:

| Id | Text | Enforced today by |
|---|---|---|
| dod-01 | Review and jury, no surviving findings | `sdlc-reviewer` and the juror tally. `scripts/check-juror-tally.mjs` in this repo still assumes 3 |
| dod-02 | CI green, or a recorded local equivalent | `sdlc.yaml` `required_checks`, the merge skill |
| dod-03 | PR merged | `sdlc-merge`, after a clean gate |
| dod-04 | Every acceptance criterion has a passing test | The reviewer's reading of the PR. No checker walks the criteria |
| dod-05 | Docs updated | The same review. No checker |
| dod-06 | Deploy-point: deployed, production tests passed, no rollback | The deploy loop in PROCESS.md section 4, when the story is a deploy-point |
| dod-07 | Issue closed with links to the PR and the test results | Flow's closeout in practice. No checker |

Dale's addition is `matchesAcceptanceCriteria: true`. The seven items stay. They are how a code story shows the criteria, not a second outcome. A spike is done when its acceptance criteria hold (the note and the story drafts exist, and no product code changed). dod-06 does not apply when `deploy_point` is false.

### Where the adopter edits it, who reads it, how it is enforced

Edit `sprint.definitionOfDone` in `sdlc.yaml`. The seven texts can be reworded. Dropping an id is a checker change once a DoD checker exists. Until that story, the quality gate, CI, and the merge skill keep enforcing dod-01 through dod-03, and the DoR check enforces `matchesAcceptanceCriteria` as `dor-dod`.

`examples/agent-factory.sdlc.yaml` sets `deploy.requires_approval: true`. That flag is the pin-PR switch (#658). It is not `mergeGate.humanGate`, and it is not dod-01. dalesackrider.com merges story PRs with no human merge gate (`humanGate: false`) and still uses the pin path for a production deploy.

## 3. Sprint planning

### What ships today

No planning skill. Conductor, coder, and reviewer souls generated by `scripts/fleet-registration.mjs` do not mention a sprint. The practice lives on [#583](https://github.com/BeerCanLabs/agent-factory/issues/583) and on the sprint issue for the window. Sprint 16 ([#750](https://github.com/BeerCanLabs/agent-factory/issues/750)) is the current shape: a committed table (ticket, owner, cross-vendor reviewer, notes), carryover reviews, a stretch list, and a pointer at the next window. Grok-Flow wrote it at the 04:00 America/Phoenix bell. `board-sync` moves cards at that bell (Current Sprint → In Progress, then Next Sprint → Current Sprint) and does not write the issue body. When the Action does not fire, Flow moves the cards by hand. That backstop is already #658's orchestrator story.

### The default

```yaml
planning:
  runsAt: bell
  author: conductor
  reviewerFrom: review.pairing
  pausedVendor: assign-factory-agent
  recordBudget: true
```

Combined with the #658 example, dalesackrider.com planning is:

- Bells at 00:00, 04:00, 08:00, 12:00, 16:00, and 20:00 America/Phoenix. One sprint issue holds the assignments. #583 only links the active sprint issue.
- Candidates are the Ready column. A label does not pull a Backlog card into the sprint.
- Reviewers come from `review.pairing`: AGY-Rev reviews Grok-Cody, Grok-Rev reviews AGY-Cody. Same-vendor review is a fallback the review body calls out. `rev-bcl` (`beercanlabs-pr-reviewer`) is the factory reviewer on that same cross-vendor side when the vendor reviewer is the one who is paused.
- `pausedVendor: assign-factory-agent`. Overnight and bell-driven work is owned by a factory agent Flow can already wake (`beercanlabs-coder`, and `beercanlabs-pr-reviewer` for review). AGY-Cody and AGY-Rev take work in a session a person has opened. This is the #664 recommendation. The mapping of `review_requested` is that spike's follow-up, not this one.
- The check-in records remaining model budget (`recordBudget`). The point where Grok stops starting new coding (the 90% weekly note on #583) is Grok's own cap. It is not copied into the schema as a percent.
- Stretch and the sprint-issue column moves stay on the #658 keys. This block does not repeat them.

### Who runs it, and what enforces it

The conductor (Flow: `beercanlabs-conductor`, and Grok-Flow when that app is the one posting). Archie triages new issues. Archie does not write the sprint issue. Cody and Rev do not pick their own sprint from the Ready column. Nothing enforces the table today. A miss means the previous sprint issue stays the assignment list until someone posts the next one.

The follow-up writes the issue body from config and leaves card moves to `board-sync`. It does not add a handler that polls. It runs when a bell signal the factory already has tells Flow the boundary was crossed (the board workflow, or Flow's existing `fleet-resumed` wake).

## 4. Backlog grooming

### What ships today

Three event-driven pieces, and no grooming ceremony:

- **Planned work.** After the budget hold, `sdlc-story-breaker` files epics and stories from `plans/<slug>.json` on the default branch. Fields the plan does not name stay unresolved and the story is labeled `dor-failed`. The breaker does not add `ready`.
- **Small work.** `sdlc-triage` on `issue-opened`. A small bug can be one story through the DoR checker. A feature waits for the owner (`feature:<repo>#<n>`), the same hold shape as the budget.
- **The Ready label.** Only the DoR checker adds it.

The ceremony itself is Flow's session on the planning issue. The 27 Nov 2026 pass (comment on #583) stated the rules this schema now stores: the pass does not merge, close, or delete; a card moves to Ready only when DoR holds; the pass is a comment, not a clock. Retro follow-ups from Sprint 4 were filed in Backlog, for a later decision on Ready. Lane labels (`lane: agent-factory`, `lane: dalesackrider.com`) were applied in that pass. Lane is a label. It does not choose the sprint (GAP-278 and `board.labelsNeverOverride`).

### The default

```yaml
grooming:
  trigger: planning-issue-comment
  author: conductor
  readyRequires: definitionOfReady
  mayMerge: false
  mayClose: false
  mayDelete: false
  retroItemsStart: backlog
```

### Who reads it, and what enforces it

Flow runs the pass. The checker is the only writer of Ready, so `readyRequires: definitionOfReady` is the checker, not a second opinion from the conductor. Archie still triages on `issue-opened`. That path is INTAKE, not this pass. A grooming comment that tries to merge, close, or delete is a bug in the routine. The three flags are constants so the config cannot turn them on.

The skill's board move refuses to drag an in-progress item back to Backlog. The grooming story keeps that. It only moves Backlog to Ready on a pass, and Ready to Backlog on a fail.

## 5. Sprint retros

### What ships today

`sprint.retro.contributors` in the #658 schema: every provider that took part, for Flow, Cody, and Rev. dalesackrider.com names AGY, Grok, and BCL. Thanos is `retro.later` and is not an agent id. `issue.retroCommentRequired` says a comment is posted before the sprint issue leaves In Review for Done. No job reads the comment.

Sprint 4's report on [#642](https://github.com/BeerCanLabs/agent-factory/issues/642#issuecomment-7243904250) is the template the schema names:

| Section key | What the Sprint 4 report contained |
|---|---|
| `done` | Issues and PRs that merged or finished in the window |
| `failedOrBlocked` | What failed, what was blocked, what carried |
| `agreed` | Themes the providers agreed on |
| `disagreed` | Where the record differed |
| `newBacklog` | New issues, filed in Backlog, not Ready |

Providers who took part also post their own notes. Sprint 12's AGY note on #720 is that shape. The schema does not require a second comment beyond the report. The report links the notes that exist.

### The default, and the paused-vendor case

```yaml
retro:
  report:
    sections: [done, failedOrBlocked, agreed, disagreed, newBacklog]
    missingContributor: record-and-continue
    newItemsStart: backlog
```

`record-and-continue` is the dalesackrider.com default because of #664. A provider who took part and has not commented is named in the report. The sprint issue can still move to Done. Waiting on a paused Antigravity chat to unpause would leave the sprint issue in In Review with no one for the bell to wake. An adopter who wants the move to wait sets `missingContributor: block`.

`retro.contributors` still says `when: took-part`. A provider who was paused for the whole window and did no work is not a missing contributor. Flow's live check (the #658 `reassignment.liveCheck`: comments, reviews, commits) is how "took part" is decided. The retro does not grow its own activity rule.

New stories from the report start in Backlog (`grooming.retroItemsStart` is the same key). Ready is a later grooming pass.

### Who reads it, and what enforces it

Flow writes the report and moves the sprint issue from In Review to Done after the sections are present. `board-sync` does not learn to parse the comment. GAP-278's job is card moves from claims, pull requests, merges, and the bell. Adding a comment parser there would mix the ceremony into the backstop.

Nothing checks the sections today. `retroCommentRequired: true` is a schema flag with no reader.

## 6. The fleet generates the adopter's answers

Same shape as the Draftsman interview in this repo's `AGENTS.md`: questions in a fixed order, answers written into the config the adopter already edits, then a normal PR. Draftsman writes `.draft/sdp.yaml`. Flow writes the `sprint` object on `sdlc.yaml`.

Flow (`<company>-conductor`) asks. The owner answers. Archie can suggest DoR wording, because Archie already writes the triage story, and the owner still decides. FinOps is not on this interview. A ceremony change is not a plan-budget hold. The PR that records the answers goes through the ordinary review gate (`review.pairing`, `mergeGate`). A later edit is the same PR. There is no factory API for ceremony settings, and no edit under `packages/*`.

The interview starts from `examples[0]` of the #658 schema plus `examples[0]` of this ceremony fragment (the dalesackrider.com default). The owner overrides. Unanswered questions stay at that default.

Questions, in order:

1. **Cadence.** Length, IANA timezone, and one start time. Day lengths follow the #658 rules (a 7-day sprint needs a weekday, any other multi-day length needs a start date). Confirm the bells or list them.
2. **Board.** Org, project number, title, and the Status option names for the seven column keys. dalesackrider.com is BeerCanLabs project 4, title Agent Factory Sprint Board, with the names in the #658 example.
3. **DoR profile.** `dale-board` or `dor-01-10`. Confirm or edit the item text.
4. **DoD.** Keep `matchesAcceptanceCriteria: true`, or set it false. Confirm or edit the seven item texts.
5. **Planning.** Keep the conductor as the author. Choose `pausedVendor`. Say whether the check-in records budget.
6. **Review pairs and juror count.** These are the #658 keys. The interview asks them here so one conversation fills the sprint object. dalesackrider.com is the two pairs in the #658 example, three jurors, `humanGate: false`.
7. **Grooming.** Confirm the pass is a planning-issue comment and that it cannot merge, close, or delete.
8. **Retro.** Which providers and roles owe a note when they took part. `missingContributor` is `record-and-continue` or `block`. Thanos-style later names go on `retro.later` without an agent id.
9. **Deploy, stretch, reassignment, reservations.** The remaining #658 keys, asked once so the object is complete. dalesackrider.com: non-disruptive at the bell, disruptive when the owner sets a time, stretch on the sprint issue, one sprint of silence plus a live check logged on the planning issue, GAP and TSK reserved on the planning issue.

The conductor posts a PR that changes `sdlc.yaml` and, when the words changed, the ceremonies section of `docs/SPRINT.md`. Registration puts one sprint object on `SDLC_FLEET_CONFIG` (the #658 rule: deploy default, per-repo override only when that repo differs). The ceremony items are the id and the short text. The interview transcript is the PR, not a second document in the env.

`phase4SkillExamples()` in `scripts/fleet-registration.mjs` is not called by `registration()`. Adopting the checker is still a pack-and-register step. The interview story does not skip that.

## 7. Follow-up stories

Draft text only. No issues were opened. Sizes match #658 and #626: S is under half a sprint slot, M is about one. Each story fits one sprint. Owners are left to grooming. Dale's DoR is the shape of each draft: roadmap value, verifiable acceptance criteria, dependencies, and a Definition of Done that is those criteria. Suggested order is the order below.

### Story 1. Publish the ceremony fields

**Roadmap value.** Adopters get DoR, DoD, planning, grooming, and the retro report on the same `sprint` object as the cadence, so later stories have a file to read.

**Fits one sprint.** S. Repo: agentic-sdlc.

**Dependencies.** #658 follow-up 1 (publish `shared/schemas/sprint.schema.json` and `docs/SPRINT.md`). Until that merges, this story can carry both files, using `docs/spikes/658-sprint-process.schema.json` and `docs/spikes/659-ceremonies.schema.json` from agent-factory as the sources. No factory deploy.

**Acceptance criteria.**

- Given `shared/schemas/sprint.schema.json` includes this fragment, when the schema suite runs on the dalesackrider.com example, then that example validates.
- Given a `definitionOfReady.profile` of `dale-board` with `outOfScopeList` set to `required`, when the suite runs, then the example is rejected.
- Given a `dor-01-10` profile with `outOfScopeList` set to `not-required`, when the suite runs, then the example is rejected.
- Given an unknown property on the ceremony fragment, when the suite runs, then the example is rejected.
- Given `docs/SPRINT.md`, when an adopter opens the ceremonies section, then it names the five keys, points at the schema, and says `retroReport` is stored at `retro.report`.

**Done when.** Those five hold, the schema tests passed, the PR is merged, and `docs/SPRINT.md` contains that section.

### Story 2. The DoR checker and the story-breaker read the profile

**Roadmap value.** dalesackrider.com can mark a story Ready under Dale's five items, including a story that has no out-of-scope list, and another adopter can keep the 31 Oct checklist by setting the profile.

**Fits one sprint.** M. Repo: agentic-sdlc (`sdlc-dor-checker`, `sdlc-story-breaker`, `shared/schemas/story.schema.json`, `shared/rules/dor.yaml`).

**Dependencies.** Story 1. The conductor keeps using `ready_record()` and does not need a change in this story. Board moves stay Backlog and Ready.

**Acceptance criteria.**

- Given profile `dale-board`, when a story states roadmap value, names its dependencies, fits one sprint, has verifiable acceptance criteria, and its done statement is those criteria, and `out_of_scope` is empty, then `sdlc-dor-check` returns ok and does not fail the story for a missing out-of-scope list.
- Given profile `dale-board`, when roadmap value is missing, then the failure id is `dor-value`.
- Given profile `dale-board`, when the story carries a done list that contradicts its acceptance criteria, then the failure id is `dor-dod`.
- Given profile `dor-01-10`, when `out_of_scope` is empty, then the failure id is `dor-02`, as the checker does today.
- Given profile `dale-board`, when the story-breaker files a story from a plan that has no out-of-scope section, then that story is schema-valid and the checker can pass it.
- Given `tests/test_dor_checker.py` and the story-breaker tests, when they run, then both profiles above are covered.

**Done when.** Those six hold on the merged PR and the named tests passed.

### Story 3. The sprint issue body at the bell

**Roadmap value.** A new company gets a sprint issue written from its config at the bell, with a factory owner when the vendor session is paused, instead of a checklist that lives only on one planning thread.

**Fits one sprint.** M. Repo: agentic-sdlc (conductor routine).

**Dependencies.** Story 1 for the field names. #658 follow-up 2 so `SDLC_FLEET_CONFIG` carries one sprint object. #658 follow-up 7 owns card moves, the stall reassignment, and GAP/TSK reservations. If that routine does not exist yet, this story writes the issue body only and leaves those three to it. #664's recommendation is the `pausedVendor` behavior. This story does not map `review_requested` and does not add a client that resumes Antigravity.

**Acceptance criteria.**

- Given a bell and at least one Ready item, when the routine runs, then the sprint issue lists each committed ticket with an owner and the reviewer from `review.pairing`, and the planning issue body links that sprint issue and does not hold the assignment table.
- Given `pausedVendor` is `assign-factory-agent` and the vendor named as owner has no living session, when the routine fills the owner column, then the owner is the factory coder on the conductor's wake list.
- Given the routine finishes, when Board 4 is read, then this routine has not moved a card. Current Sprint → In Progress and Next Sprint → Current Sprint stay on `board-sync`.
- Given the delivery loop, when this routine is added, then `sdlc-on-event` still has no scheduled tick. The routine runs from a bell signal the factory already emits.

**Done when.** Those four hold, the routine's tests passed, and the PR is merged.

### Story 4. Grooming pass from a planning-issue comment

**Roadmap value.** Ready means the adopter's DoR, applied by Flow on demand, and a grooming pass cannot merge or delete the backlog by accident.

**Fits one sprint.** M. Repo: agentic-sdlc (conductor).

**Dependencies.** Story 2, so the checker is the Ready decision. Column names that are not Backlog or Ready wait for #658 follow-up 6 (the backlog skill learning the sprint columns). This pass only moves between Backlog and Ready.

**Acceptance criteria.**

- Given a grooming comment on the planning issue and a Backlog story that passes `definitionOfReady`, when Flow runs the pass, then that story is labeled `ready` and its status is Ready.
- Given a Backlog story that fails the profile, when the pass runs, then the story stays in Backlog, `dor-failed` is applied, and the comment lists the failing ids.
- Given the same pass, when it runs, then it has not merged a PR, closed an issue, or deleted an issue.
- Given items the retro just filed, when they are created, then their status is Backlog until a later pass.

**Done when.** Those four hold, the pass's tests passed, and the PR is merged.

### Story 5. Retro report before the sprint issue is Done

**Roadmap value.** The sprint issue leaves In Review with a report the next grooming pass can trust, and a paused vendor cannot hold that issue open.

**Fits one sprint.** S. Repo: agentic-sdlc (conductor). `board-sync` in agent-factory is not modified.

**Dependencies.** Story 1 for `retro.report`. The #658 `issue` keys already say the sprint issue waits in In Review until the retro comment, then moves to Done. This story is the check that the comment has the sections.

**Acceptance criteria.**

- Given the sprint issue is In Review and its work is complete, when a comment contains `done`, `failedOrBlocked`, `agreed`, `disagreed`, and `newBacklog`, then Flow may move that issue to Done.
- Given `missingContributor` is `record-and-continue` and a provider who took part has not commented, when the report is posted, then the report names that provider and the move to Done still happens.
- Given the report files new stories, when they are created, then their status is Backlog.

**Done when.** Those three hold, the routine's tests passed, and the PR is merged.

### Story 6. Ceremony interview

**Roadmap value.** An adopting company leaves onboarding with its own DoR, DoD, cadence, planning, grooming, and retro settings, generated from the dalesackrider.com defaults and changed later by PR.

**Fits one sprint.** M. Repo: agentic-sdlc (a conductor path, or a small skill the conductor already wakes). No `packages/*` change in agent-factory.

**Dependencies.** Story 1, so the PR validates. Stories 2 through 5 can land after the interview writes the file. The interview does not wait on them to open the PR. Pack-and-register of `sdlc-dor-checker` stays a separate install step, called out in the PR body when the profile is not the one the deployed checker implements.

**Acceptance criteria.**

- Given the dalesackrider.com sprint example, when Flow runs the nine questions and the owner answers, then a pull request updates that repo's `sdlc.yaml` `sprint` object and the object validates against the published schema.
- Given the owner leaves a question unanswered, when the PR is opened, then that key is the dalesackrider.com default.
- Given the owner changes a key later, when they open a pull request, then the change is the ordinary review gate (`review.pairing` and `mergeGate`) and not a new factory route.
- Given registration builds `SDLC_FLEET_CONFIG`, when the ceremony block is included, then each item is an id plus a short text and the narrative is the doc, not the env value.

**Done when.** Those four hold, the interview's tests passed, and the PR is merged.
