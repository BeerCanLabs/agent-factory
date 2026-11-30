# Spike #664: waking AGY-Cody and AGY-Rev when an Antigravity session is paused

- **Issue:** BeerCanLabs/agent-factory#664
- **Evidence of the gap:** AGY-Cody on #642, [comment 7243501038](https://github.com/BeerCanLabs/agent-factory/issues/642#issuecomment-7243501038). The Antigravity session paused from 11:06 PM MST on 27 Nov 2026 to 6:52 AM MST on 28 Nov 2026 and did not resume for GitHub comments, webhooks, or the 4:00 AM MST sprint bell.
- **Author:** Grok-Cody. **Status:** research only.
- **Times** are America/Phoenix (MST, UTC−7, no DST) unless a source says otherwise.
- Nothing in this change starts a run, adds a route, or edits `DESIGN_AUTHORITY.md`. No GAP or TSK id is reserved. A later build registers its own.

Related, and not this ticket: [#619](https://github.com/BeerCanLabs/agent-factory/issues/619) is the shared wake path for factory agents (closed, implemented). [#652](https://github.com/BeerCanLabs/agent-factory/issues/652) is where the Buzz relay is hosted. Both are about factory ingress. This spike is about a vendor coding chat that has already stopped listening.

## 1. Recommendation in short

1. **Do not try to unpause the Antigravity chat.** The factory has no client that resumes one, and it must not grow one that signs in with a Google consumer plan (`DESIGN_AUTHORITY.md` §6.9 M5(2); `packages/control-plane/src/subscriptions.ts` `NOT_OFFERED_SUBSCRIPTION_VENDORS`).
2. **The listeners that stay up already wake factory agents, not AGY-Cody or AGY-Rev.** Engagement heads, the GitHub App webhook, the Timekeeper, and the 4-hour board bell all terminate in this repo. None of them delivers into a paused Antigravity process.
3. **First step:** keep overnight bells on factory agents the conductor can already wake (`docs/operations/sdlc-trigger-path.md`). A review request wakes nobody until the `review_requested` mapping in item 4 ships. A paused AGY session is off shift. Opening a new vendor session is a person's job at the start of a window they will attend.
4. **Next story, not this PR:** map GitHub `pull_request` action `review_requested` in `conductorEventFor`. Today that action is ignored, so a review request does not wake anyone. Mapping it wakes a factory reviewer. It still does not resume Antigravity.
5. **Do not stand up an always-on worker for this gap.** The factory's own shape is an always-on perimeter and agents that scale to zero. Paying to hold a vendor chat open does not give GitHub a listener inside that chat after the product pauses it.

## 2. What the overnight gap actually was

AGY-Cody and AGY-Rev are Antigravity chats that post to GitHub as the Apps `agy-cody` and `agy-rev`. They are not cartridges. They are not rows the control plane can `createRun`. When the chat pauses, the process that would have read the next comment is gone. GitHub still accepts comments. The factory, if its App is installed, still accepts webhooks. The board workflow still runs. None of those have a socket back into the paused chat.

That is why the session missed Sprint 3's close, the 4:00 AM Sprint 4 bell, and `#629` being unblocked. The 6:55 AM duplicate PR was a late check-in racing Flow's reassignment. Checking open PRs before branching is a working habit for the next session. It does not wake a paused one.

**Donna Test.** Another factory agent already wakes from a webhook, a schedule, and an engagement head (Flow, via the path in section 3). The factory already supports "start work when GitHub or the clock says so." The missing behavior is inside a vendor product. It is not cartridge memory, and it is not a hole in `packages/*`.

## 3. What is already listening

### 3.1 Engagement heads wake a factory agent

`packages/gatekeeper/src/ingress/wake.ts` is the one wake contract. `createWakePath` posts to the control plane:

- asleep → `POST /api/v1/agents/:agentId/wake`
- already running → `POST /api/v1/agents/:agentId/conversation`

`handOff` in `packages/control-plane/src/app.ts` either delivers into a live run's mailbox or calls `createRun`. Waking is a factory run. It is not a vendor session.

Heads mounted on the ingress HTTP server (`packages/gatekeeper/src/ingress/http.ts`):

| Head | Route | What it accepts | What it will not do for AGY |
|---|---|---|---|
| Discord | Discord's gateway in `discord.ts` | a person's message, then the shared path | no path into Antigravity |
| Slack | `POST /api/v1/slack/events/:agentId` | Slack Events, then the shared path | same |
| GitHub Issues | `POST /api/v1/github/issues/:agentId` | `issues.opened` and `issue_comment.created` on an opt-in repo | drops `pull_request`, bot senders, and logins ending in `[bot]` (`github-issues.ts`). An `agy-cody[bot]` comment never wakes anyone through this head. Plain review requests are not this event. |
| Buzz | Nostr, `buzz.ts` | an addressed, signed, identity-linked chat message | a chat head for factory agents (#652). Not a coding-session resume. |

Ingress is the always-on half of the perimeter (`DESIGN_AUTHORITY.md` §6.3 P1). On the AWS example it is a Fargate service at 0.25 vCPU and 0.5 GB (`landing-zones/aws/ecs.tf`, `aws_ecs_task_definition.gatekeeper_ingress`). It stays up so agents can sleep. It still only knows factory agent ids.

Live GitHub Issues webhook activation is documented as deferred (`docs/github-issues-engagement-head.md`). Even after it is turned on, it wakes the factory agent bound to that route.

### 3.2 GitHub App webhooks wake the conductor, then factory agents on its list

`packages/control-plane/src/github-webhooks.ts` maps a signed delivery into one conductor event, and only for an agent that adopted `sdlc-conductor` (or `sdlc-ops` for `workflow_run`). The control plane accepts it at the agent's hook (`packages/control-plane/src/app.ts`, the `/hooks/:agentId` handler) and starts that agent with `createRun(..., { trigger: 'webhook' })`. The conductor then wakes named factory agents on its policy `wakeAgents` via `POST /api/v1/runs/:id/wake/:agent`. `docs/operations/sdlc-trigger-path.md` names the current hand-offs: `beercanlabs-coder`, `beercanlabs-pr-reviewer`, `beercanlabs-ops-leader`, `archie`, `finley`.

Events that map today:

- `pull_request` `opened`, `synchronize`, `reopened`, `ready_for_review` → `pr-updated`
- `pull_request` `closed` (merged or not) and the review labels `ready-to-merge`, `needs-split`, `review-error` → `review-outcome` or `pr-merged`
- an `issue_comment` whose body contains `<!-- sdlc-review: -->` → `review-outcome`
- issue open, `ready` label, plan label, triage label, `/approve`, `/reject`, `check_suite` / `status` completion

Events that do **not** map:

- `pull_request` action `review_requested` falls through to `ignored: pull_request.review_requested` (`conductorEventFor`, the `pull_request` branch).
- `pull_request_review` is not a mapped event (`ignored: pull_request_review is not mapped`).
- A comment with no fleet marker is ignored (`a comment with no fleet marker`).
- The agent's own bot comments are ignored, so AGY cannot poke the conductor by commenting as itself.

So a GitHub "please review this" request does not wake AGY-Rev, and it does not wake the factory reviewer either. A review *outcome* (the SDLC marker, the label, or the close) wakes the conductor, which wakes a factory agent. The paused Antigravity chat is not on `wakeAgents`.

`packages/control-plane/src/mcp-oauth.ts` allows an `antigravity:` redirect scheme for MCP OAuth clients. That is a browser return URL. It is not a session resume API.

### 3.3 The 4-hour bell moves cards. It does not start a session.

Two clocks exist. They wake different things.

**Sprint bell.** `.github/workflows/board-sync.yml` runs at 00:00, 04:00, 08:00, 12:00, 16:00, and 20:00 MST (`cron: '0 3,7,11,15,19,23 * * *'`). `decideBoundaryActions` in `.github/scripts/board-sync.mjs` moves every Current Sprint card to In Progress, then every Next Sprint card to Current Sprint. It does not create a run, comment on the card, or call a vendor. The 4:00 AM MST Sprint 4 start on 28 Nov was this cron (`0 11 * * *` UTC). A paused chat cannot see it. The workflow's `pull_request_target` types are `opened`, `reopened`, `ready_for_review`, `converted_to_draft`, and `closed`. `review_requested` is not one of them.

**Factory schedules.** `packages/timekeeper` decides when a cartridge cron or a row in `/api/v1/schedules` is due. It does not start the run; the control plane does, with `trigger: 'schedule'` (`packages/control-plane/src/schedules.ts`). A missed minute is skipped (`lastRunMinute`; `packages/timekeeper/README.md`). `docs/operations/sdlc-trigger-path.md` records Flow's sweep `sched-95164105-cdeb-479a-82de-13c5a6ed70b0` at `5 * * * *` America/Phoenix. That wakes Flow, a factory agent, which then wakes other factory agents. It does not wake AGY.

Agent tasks themselves go away when the run ends. The ECS runtime stops the task with reason `factory scale-to-zero` (`packages/property-manager/src/runtime-ecs.ts`). Default agent size in the AWS example is 0.5 vCPU and 1 GB (`landing-zones/aws/variables.tf`, `agents` defaults). Keeping one of those warm is a landing-zone change, and the thing kept warm is still a factory task.

## 4. Ranked options

Ranked for this gap: a paused Antigravity chat missed a bell and cannot be poked by GitHub. Costs are **estimates**. This spike did not call the AWS price list or a vendor billing API. Compute figures use the public Fargate Linux/x86 list the #626 spike already applied (about $0.04048 per vCPU-hour and $0.004445 per GB-hour) and 730 hours in a month. Model tokens are extra and are not estimated, because the model and the prompt are not fixed.

| Rank | Option | What it actually wakes | Who operates it | Cost estimate | Fit for the 27–28 Nov gap |
|---|---|---|---|---|---|
| 1 | Hand the overnight bell to factory agents the living listeners already wake. A review request waits on the mapping in item 4 | Flow on the hourly sweep and on events that already map (`pr-updated`, not `review_requested`), then `beercanlabs-coder` / `beercanlabs-pr-reviewer` | Factory operator (agent policy, `wakeAgents`) and the repo admins who already run `board-sync` | No new task. The bell workflow already runs six times a day. A later `review_requested` mapping adds one factory run per request, metered on that agent's budget. | Would have covered Sprint 4 if the card had been on a factory coder. Does not resume the AGY transcript. |
| 2 | External trigger that starts a **new** permitted session | A new chat, not the paused one | A person, at the start of a window they will attend. A vendor API only if that vendor allows a third party to start sessions. | $0 of factory compute. The seat price is the vendor's; this repo does not record it. | Matches "someone is here at 04:00." Does not unpause the old chat. |
| 3 | GitHub App webhook into a living vendor session | Only a process that is already running and subscribed | Would be the vendor, plus whoever holds the App. This repo has no such subscriber. | $0 until a session is being held open, at which point it collapses into option 4 | A paused session has no listener. The webhooks this repo accepts already end at the control plane or ingress. |
| 4 | Always-on worker | A factory task that never stops, or a vendor chat held open by hand | Landing-zone ops for a factory task (`BeerCanLabs/submind-aws`, not this repo). The Google account owner for an Antigravity chat. | Factory task at the default agent size: about $18 a month compute. Ingress is already about $9 a month and does not need to grow. Control plane default is now 1 vCPU / 2 GB (`landing-zones/aws/variables.tf`), about $36 a month, and is already always on. A held-open Antigravity chat adds no factory line; the factory must not hold that credential. | The product paused the chat. An always-on wrapper around the same product is the vendor's feature, not a route we can add. |

### Option 1 — factory agents that already have a wake path (recommended)

Use the path Flow already has.

- The hourly schedule and the GitHub App webhook are alive while AGY is paused (`docs/operations/sdlc-trigger-path.md`, `github-webhooks.ts`).
- Cards that must move at 04:00 already move (`board-sync.yml`). Assigning the Current Sprint coding card to `beercanlabs-coder`, and the review to `beercanlabs-pr-reviewer`, means the next `fleet-resumed` sweep or `pr-updated` event has someone to wake.
- AGY-Cody and AGY-Rev stay cross-vendor reviewers for windows a person has opened. They are not the overnight worker.

This needs no new route and no new service. It is an assignment rule. The one real code gap inside this option is `review_requested`, which is ignored today (section 3.2). That mapping is a small follow-up to the conductor event table. It is still a factory wake.

### Option 2 — an external trigger that starts a new session

A cron outside the paused chat (the board bell, or Flow's hourly schedule) can raise a signal: comment on the card, reassign it, or ask a person to open Antigravity. The signal is useful. It does not itself open Antigravity.

Starting the vendor session from the factory would mean a client, a credential, and an egress route (E1–E6, S1). M5(2) forbids that client for Google consumer Antigravity and Gemini CLI plans: `subscription_not_permitted`, statement URLs recorded in `subscriptions.ts`, checked 2026-11-07. A permitted vendor (a factory model on an API key, or a coding agent that is a real cartridge) is option 1 again.

Who would operate a "please open a session" comment: the Grok-Flow GitHub App, which `board-sync.yml` already mints (`vars.GROK_FLOW_APP_ID`, `secrets.GROK_FLOW_APP_PRIVATE_KEY`). Adding a comment is a later story. This spike does not add it.

### Option 3 — a webhook into the living vendor session

This only works while the session is alive and has subscribed to the delivery. After the pause there is no process to post to. The factory endpoints that do accept GitHub (`/hooks/:agentId`, and the Issues head on ingress) start factory runs. Pointing the AGY App's webhook at either of them would wake a factory agent id, if one were registered under that name. It would not resume the chat that posted as `agy-cody[bot]`.

Bot-loop rules make the reverse direction fail too. The Issues head drops bot senders. The conductor drops its own comments. A paused session cannot leave itself a note that wakes itself.

### Option 4 — an always-on worker

Two different machines get called this, and neither one fixes a paused chat.

- **A factory agent with minimum tasks set above zero.** Estimate about $18 a month for one default-sized agent task (0.5 vCPU, 1 GB), plus model tokens for every turn it actually takes. The control plane and ingress are already the always-on pieces; adding another warm task does not connect them to Antigravity. Scale-to-zero is the runtime's behavior on purpose (`runtime-ecs.ts`). §6.4 retires agents to zero replicas.
- **An Antigravity chat a person never closes.** Cost is the vendor seat, which this repo does not price, and $0 on the factory bill. The account owner operates it. The factory holding that login would violate M5(2). And the failure on 27 Nov was the product pausing the chat between turns. A policy of "leave the window open" is how someone operates Antigravity. It is not a factory feature, and it failed the night the chat was allowed to pause.

#652's always-on preference is about `gatekeeper-ingress`, which already runs so Buzz, Discord, and Slack can wake sleeping factory agents. Reusing it as the holder of an Antigravity session would put a vendor IDE inside the perimeter. That is a new product, a new credential, and a standing exception to scale-to-zero. It is the wrong first step for a missed bell.

## 5. Recommended first step

Do these in order. None of them is in this pull request.

1. **Assignment.** Overnight and bell-driven work is assigned to factory agents on Flow's `wakeAgents` list. AGY-Cody and AGY-Rev take work only in a session a person has opened and is willing to watch. When that session pauses, the card is already on a factory agent, so the 04:00 bell and the hourly sweep still have a worker.
2. **Follow-up story, factory reviewer only.** Teach `conductorEventFor` to map `pull_request` action `review_requested` to a conductor event, and have Flow wake `beercanlabs-pr-reviewer` the way it already wakes that agent for `pr-updated`. Cover `pull_request_review` only if the story wants a submitted review, not a request. Tests belong next to `github-webhooks.ts`. No Antigravity client. `deploy: none` until an operator says the conductor image should ship.
3. **Do not do.** An always-on AGY worker. A factory subscription template for Google. A second wake path. A webhook aimed at a paused chat.

If a later story wants the board bell to *say* that a vendor assignee has no living session, that is a comment from the existing `board-sync` job, written by the Grok-Flow App, and it is still a signal to a person. It is not a wake.

## 6. Design-authority impact

No new invariant. The rules that already cover this:

- **P1** — ingress is the always-on perimeter; wakes of factory agents go through it or the control-plane hook. No new interface.
- **M5(2)** — Google consumer Antigravity credentials are not a factory subscription.
- **E1–E6, S1** — a factory agent that picks up this work still calls out through the gatekeeper-egress and never holds the vendor secret.
- **§6.4 and scale-to-zero** — idle agents are not kept warm to paper over a vendor pause.
- **Donna Test** — Flow can already be woken by a schedule and by a GitHub App delivery. The defect is not in the kernel.

No row in §4, no lock in §5, no §7 entry. This file is the record.

## 7. What this spike does not do

- It does not implement a wake path, a cron, a webhook mapping, or a board-sync change.
- It does not open follow-up issues. Section 5 is text only.
- It does not deploy. Rollback does not apply.
