# Spike #626: deploy the factory without disrupting running agents

- **Issue:** BeerCanLabs/agent-factory#626 (sprint issue #643, Sprint 5, 28 Nov 2026, 08:00–12:00 MST)
- **Author:** Grok-Cody. **Reviewer:** AGY-Rev (cross-vendor).
- **Status:** research only. Nothing in this PR changes code, Terraform, `DESIGN_AUTHORITY.md` or production. No design-authority rows are added, so no GAP/TSK ids are reserved. A build would need its own (see "Design-authority impact").
- **Times** are MST (America/Phoenix, UTC-7) unless a source says otherwise.

## 1. Recommendation in short

1. **Don't pick one approach. Build in three layers, cheapest first.** Each layer is useful alone.
2. **Layer 1: make the gap survivable (agent and edge resilience, plus a graceful shutdown).** Today a control-plane gap fails live runs on the first refused call. A bounded retry budget in the agent runtime, the shim and ingress, and a real SIGTERM drain in the control plane, turn a 2–6 minute gap into a delay instead of a failure. No LG1 change, no new AWS cost, and the GCP landing zone gets it too.
3. **Layer 2: gate the deploy on state, not on the calendar (drain-style).** A deploy preflight reads the live runs and a classifier says whether this deploy is disruptive. Fewer deploys then need a human go-ahead.
4. **Layer 3: ECS-native blue/green with an explicit lease handoff.** This is the only option that reaches "seconds". Stop-then-start on Fargate has a floor of about 2 minutes (section 3) that no startup tuning can remove, because ECS needs 70–80 s to place a new task. It costs under a cent per deploy while both tasks overlap, or about $18 a month if a standby stays warm. It needs an LG1 wording change, which is Dale's decision.
5. **Don't build, for now:** the stateless-API-plus-writer split and the standalone ledger service. The control plane keeps most of its state in process memory and local files (section 5), so a second active instance is unsafe even if the ledger were moved. Both are large and neither removes the gap without the standby work in layer 3.

Draft stories for all of this are in section 8. They are text only; no issues were created.

## 2. Method and limits

- **Sources:** `DESIGN_AUTHORITY.md` §6.10 LG1, GAP-043 / TSK-034, GAP-170, GAP-176 / TSK-237; `landing-zones/aws/*.tf`, `landing-zones/gcp/cloud_run.tf`; `packages/control-plane/src/index.ts`, `app.ts`; `packages/ledger/src/lease.ts`; `packages/property-manager`; `packages/gatekeeper/src/{egress,ingress}`; `packages/hydrate/src/shim.ts`; `runtimes/agent-runtime/runtime/{factory,loop}.py`.
- **Live evidence (read-only):** ECS service events for `factory-prod/control-plane`, target group settings, task definition, and CloudWatch Logs in `/ecs/factory-prod`. Only describe, get and filter calls were made. Nothing was changed and no deploy was triggered.
- **Limit 1: no ledger rows.** The ledger lives on EFS and is only readable through the control plane API, so the spike used CloudWatch instead of ledger rows. Claims about ledger rows come from code, and are marked "from code".
- **Limit 2: the 27 Nov 21:57 deploy (`e32c648`) had no live run to hurt.** The spike's assumption was that this deploy would show run damage. It did not: no agent task ran between 21:56:13 and 22:07:46, so only service-level effects show. The best evidence of run damage is this morning's `b94d9b8` rollout (28 Nov, 07:02–07:16) and the 07:37 rollback, both of which overlapped real runs. Both are used below.
- **Not verified:** exact agent behaviour on ledger rows during a gap, whether the egress writes its ledger row before or after the vendor call (section 4, item 9), and the Terraform provider version needed for ECS native blue/green.

## 3. What actually happens in a deploy today (question 1)

### 3.1 The timeline, measured

All three rollouts below used the same stop-then-start (min healthy 0, max 100, `landing-zones/aws/ecs.tf`).

| Step | `e32c648` (27 Nov) | `b94d9b8` rollout and retries (28 Nov) |
|---|---|---|
| Old task stopped | 21:57:29 | 07:02:07 |
| New task "started" (ECS event) | 21:58:42 (+73 s) | 07:03:28 (+81 s) |
| Registered in target group | 21:59:21 (+39 s) | 07:04:19 (+51 s) |
| Process log starts (lease held) | 21:59:16 | 07:04:10 |
| App listening on :8088 and :8089 | 22:00:42 (+86 s after lease) | not logged (task killed at 07:06:10) |
| ALB marked it unhealthy and ECS stopped it | 22:01:03 | 07:06:10 |
| Second attempt registered | 22:02:55 | 07:08:11, killed 07:10:04; third 07:11:56, replaced 07:13:06; fourth 07:14:59 |
| Second attempt listening | 22:03:50 | n/a |
| Service steady | 22:04:57 | 07:16:29 |
| Agent-visible outage | about 6 min 20 s (up for 21 s in the middle) | about 14 min of flapping |

Across the seven stop-then-start events in the service history, stop to "started" is always 71–82 s and "started" to target-group registration is 39–51 s. Those two numbers are a floor of about 2 minutes that depends on Fargate, not on our code.

Application startup was 86 s on `e32c648` (S3 config sync through the AWS CLI took most of it; the ledger open and verify took under 6 s). PR #648 targets that part. The ALB health check (30 s interval, 3 passes needed) then adds up to 90 s for the console and webhooks, which go through the ALB. Agents, ingress and egress reach the control plane through Cloud Map (`http://control-plane.<ns>:8088`, 10 s DNS TTL), not through the ALB, so for them the outage ends when the process listens.

**Expected gap after #647 and #648** (estimate, not measured): about 75 s placement, 40 s image pull and start, and a few seconds of app startup, so roughly 2 minutes. "Start in seconds" is true of the app after #648, but not of the gap.

### 3.2 What breaks for a live run

| # | What | What happens in the gap | Evidence |
|---|---|---|---|
| 1 | **Run start** (`config()`, `input()`) | The runtime exits at once with `no agent configuration: URLError`; the shim then cannot post a result. | CloudWatch, conductor runs at 07:02:44, 07:06:47, 07:10:43, 07:13:43 and 07:37:39 on 28 Nov |
| 2 | **Model calls** (`complete()`) | The egress refuses with `503 ledger_unavailable` once a ledger write has failed (a circuit breaker that keeps auditing honest). The runtime has no retry, so the turn fails and the run is marked failed. | Donna run, 07:02:20: `factory answered 503: {'error': 'ledger_unavailable'}` (a real run alive at the first stop, 07:02:07) |
| 3 | **Run results** | The shim retries once after 250 ms. A result that lands in the gap is lost; the new control plane judges the run from the task exit code. | `[shim] result was not accepted: no response` for Donna (07:02:29) and five conductor runs |
| 4 | **Mailbox and long polls** | Mailboxes and their waiters are in-process memory (`state.mailboxes`). A queued follow-up is lost on restart. `next_message` raises `URLError`, which the warm loop does not catch (it only catches `FactoryError` with status 401, 409 or 410), so a warm conversational run ends as failed. | From code: `app.ts` mailbox handler, `loop.py` warm loop |
| 5 | **Heartbeats** | Safe. The agent's `heartbeat()` swallows errors, and since TSK-237 the control plane gives every run a full 90 s timeout from its own start. No `HEARTBEAT_LOST` appears in either deploy. | From code and logs |
| 6 | **Callbacks, replies** | `reply_console` and the Discord reply path have no retry. A reply that is produced during the gap is dropped. | From code: `factory.py` |
| 7 | **Triggers** | Cron, queue pollers and run creation all live inside the control plane. During the gap nothing starts. After `e32c648` no run began for 11 min 33 s (21:56:13 to 22:07:46), and the first conductor run came back at 22:10:33. SQS messages are durable and are redelivered. Cron has no catch-up: it matches the current minute and dedupes on `lastRunMinute`, so a minute missed in the gap is skipped (from code). | CloudWatch |
| 8 | **Ingress** | `reconcile`, approval prompts and presence log `fetch failed` every 10 s for the whole gap (285 lines in the `e32c648` window). The Discord `handoff` and `wake` calls have no retry or buffer, so a person's message sent during the gap gets an error or nothing. They recover on their own afterwards. | CloudWatch; from code: `ingress/server.ts` |
| 9 | **Ledger writes** | LG1 holds: the lease is released on SIGTERM, and the new task verified the chain before writing in both deploys. No integrity failure was logged. The egress logs and drops a failed ledger write (`ledger write failed`), so an egress call that completes in the gap may have no ledger row. **To verify:** whether the row is written before or after the vendor call. | From code: `egress/main.ts` `ledger()` |
| 10 | **In-flight HTTP requests** | `SIGTERM` runs `ship()` (checkpoint flush) and then `process.exit(0)`. There is no `server.close()`, so in-flight requests are cut, not drained. The 15 s target group drain (GAP-176) only stops new ALB traffic. | From code: `index.ts` lines 482–489 |
| 11 | **Sign-in keys** | `FACTORY_AS_SIGNING_KEY` is unset in prod, so every restart logs "using an ephemeral ES256 key. /jwks will change on every process start" (seen in the 27 Nov 21:59 log). Tokens signed by the old key stop verifying. This is the likely reason connectors need reconnecting after a deploy. | CloudWatch; `landing-zones` sets no `FACTORY_AS_SIGNING_KEY*` |
| 12 | **Agent tasks themselves** | Fargate agent tasks keep running and the run store survives on EFS (`FileRunStore`). Nothing in the gap killed a task. What fails is each task's next call to the factory. | From code and logs |

Two cross-checks: GAP-176's fixes (15 s drain, heartbeat grace, wake from `/conversation`) are doing their job; none of the failures above is a heartbeat kill. And the 600 s `health_check_grace_period_seconds` from #647 stops ECS killing a slow starter, but it also means a truly broken task is only noticed after 10 minutes.

## 4. What the control plane can and cannot share (constraints for any overlap)

- **The ledger lease is a file on EFS** (`ledger.jsonl.lease`, 30 s TTL, renewed every 10 s, released on exit). It reads and then writes by rename, so it is a best-effort lease, not a compare-and-swap. Two holders racing over a stale lease are caught by a re-read, which is adequate for stop-then-start but weak for a deliberate overlap.
- **On GCP the lease file sits in `/tmp`** (`FACTORY_LEDGER_PATH=/tmp/ledger.jsonl`, hydrated from the GCS WORM bucket), so it excludes nothing across instances. LG1 on GCP depends on `min_instance_count = max_instance_count = 1`. Whether a Cloud Run revision rollout briefly runs two instances should be verified before relying on it.
- **The control plane keeps live state in process memory and per-process files:** `FileRunStore` (an in-memory map written through to files, loaded once), the agent registry, policies, approvals, fleet state, identity links, schedules, budgets, `mailboxes`, `idleTimers`, cron state, and the auth stores. Two active instances would each hold a stale copy of the others' writes. This is why a stateless API tier is a rewrite, not a deploy setting.
- **Background loops that must run once:** queue pollers, the Timekeeper, `reconcileRuns` (every 15 s), `drainRecovery`, the hourly budget check, the ledger checkpointer (WORM keys are write-once).

## 5. The approaches (questions 2 and 3)

Each approach is judged against LG1, the run store and the pollers. Costs are AWS us-east-1 Fargate list prices for the control-plane task (0.5 vCPU, 1 GB, about $0.0247 per hour, about $18 a month always on); they are estimates.

### A. Agent-side and edge resilience (retry, reconnect, buffer)

- **What:**
  - `runtimes/agent-runtime/runtime/factory.py`: retry with jittered backoff on connection errors and 502, 503, 504 for `config`, `input`, `complete`, `reply_*` and `next_message`, with a total budget (proposed 5 minutes), honouring `Retry-After`.
  - `loop.py`: treat `URLError` like a transient error in the warm loop.
  - `shim.ts`: `postResult` retries over the same budget instead of once after 250 ms.
  - `gatekeeper-ingress`: a bounded in-memory retry queue for `wake` and `handoff`, with a short "one moment" acknowledgement when a message waits more than a few seconds.
  - `egress`: keep the fail-closed breaker, but return `Retry-After` so the runtime waits rather than fails; buffer failed ledger rows and replay them in order (this needs the item 9 check first).
  - `control-plane`: a real shutdown (stop accepting, `server.close()`, wait for in-flight requests inside the 30 s `stopTimeout`, then flush and release the lease), and persist mailboxes to `/data`.
  - **Terraform:** none.
- **LG1 and ledger:** unchanged. Held rows are replayed by the single writer, so the hash chain is unaffected. The one open question is audit completeness for an egress call that finishes inside the gap.
- **Cost:** none.
- **Rollback:** trivial (revert the images). Runtime changes are per agent image, so they roll out as agents restart, with no control-plane deploy.
- **GCP parity:** full. These are code changes in shared packages.
- **Limits:** the gap still exists. People wait about 2 minutes for a reply, and the Discord messages are held, not lost, only if ingress itself stays up. Any request that needs the control plane's answer still waits.

### B. Blue/green control plane with a lease handoff

- **What:**
  - **Terraform:** move `aws_ecs_service.control_plane` to ECS's native `BLUE_GREEN` strategy with a second target group, a bake time and a lifecycle hook (a small Lambda for `PRE_PRODUCTION_TRAFFIC_SHIFT` that calls handoff and then activate). The repo pins `hashicorp/aws ~> 5.0`; native blue/green needs a newer provider, so this includes an upgrade (**verify the minimum version**). `deployment_minimum_healthy_percent = 0` and `maximum_percent = 100` go away, and the conformance test `egress.test.ts` ("the control plane deploys stop-then-start") must change.
  - **Code:** a **standby mode**. A new task starts, pulls the image, loads configuration and answers its private health port with `standby`, but does not take the lease, open the ledger, start pollers, the Timekeeper or the reconciler, and returns 503 with `Retry-After` on the main port. Two internal endpoints: `POST /internal/handoff` on the active task (stop pollers and Timekeeper, finish in-flight requests, flush the checkpoint, release the lease) and `POST /internal/activate` on the standby (acquire the lease, verify the chain, start the loops). The lease becomes a real compare-and-swap (S3 conditional write with `If-None-Match` / `If-Match`, or GCS `ifGenerationMatch`) with a fencing token written into the segment.
  - **Open design point:** agents use Cloud Map, not the ALB. During a blue/green both tasks would register in Cloud Map and DNS (MULTIVALUE) would hand out the standby too. ECS updates Cloud Map health from the container health check, so the standby's container health must stay unhealthy until it is active, while the ALB still needs it healthy to be shifted to. Whether those two can be satisfied together is untested here. **A prototype in a scratch stack is the first story**, before any production change.
- **Gap after build:** handoff plus activate plus the DNS TTL: an estimate of 5–15 s (the 10 s Cloud Map TTL is the largest piece). The 70–80 s placement and 40 s image pull happen while the old task is still serving.
- **LG1 and ledger:** LG1's "never side by side" is replaced by "at most one holder at any moment; the old holder releases before the new one acquires". One writer at a time, so no forks and no change to the tamper-evident chain. LG1's second enforcement sentence and the conformance test change, so this needs Dale's approval and a design-authority row (out of scope here).
- **Cost:** while both tasks run (bake time 0–15 min): about $0.006 per deploy at a 15-minute bake. No standing cost. A permanently warm standby would be about $18 a month.
- **Rollback:** moderate. The old task stays up through the bake time, and rolling back is a second handoff. Because only one task writes at a time, a rollback does not fork the ledger. The new task must not have run a schema migration the old one cannot read (see section 7).
- **GCP parity:** partial. Cloud Run revisions and traffic splitting are native, but the GCS-backed lease and the standby mode are needed, and today's `/tmp` lease would not protect an overlap. A separate story.

### C. Rolling update with min healthy above 0, plus a writer split

- **What:** two or more active control-plane tasks behind the ALB; a stateless API tier; one writer service for the ledger and the singleton loops. This needs every in-memory store in section 4 moved to shared storage, a lease-based leader for the singleton loops, and the API tier rewritten to call the writer.
- **LG1:** the single writer is kept but moved behind an RPC, and LG1's wording changes. Ledger throughput and latency now depend on that RPC.
- **Cost:** a second always-on task (about $18 a month) plus a writer task (about $9 a month at 0.25 vCPU) plus the engineering.
- **Rollback:** hard. State migrates with the tiers, and a bad writer deploy still stops all writes.
- **GCP parity:** a second rewrite. Effort is the largest of the five (**L, 3 or more sprints**) and it fixes the gap only for the API tier; a writer deploy still has the lease gap.
- **Verdict:** not now. Layer 3 gets the same user-visible result at a fraction of the work.

### D. Move the ledger writer out of the control plane

- **What:** a new long-lived `ledger-writer` service owns the lease and file. The control plane appends through an API and no longer holds the lease.
- **Effect:** control-plane deploys stop touching the lease, so they could overlap. But the control plane still owns the run store, mailboxes, timers and pollers (section 4), so two control planes would still conflict, and while the control plane is down agents still cannot start or report. It moves LG1 without removing the gap.
- **LG1 and ledger:** the writer still serialises, but every ledger append becomes a network call. A writer outage blocks every control-plane write, so the writer must itself be deployed rarely and carefully.
- **Cost:** about $9 a month for a small task, plus a new service to secure and observe.
- **Rollback:** hard (the ledger would need an import path and a new trust boundary). GCP: a new Cloud Run service. **M–L.**
- **Verdict:** only worth it as part of C. Don't build alone.

### E. Drain-style gating (reuse `pendingDrain` and `restart_now` for the factory)

- **What:** agent updates already stage with `pendingDrain` and apply when a run ends (`app.ts` around line 4685, `lifecycle.ts` around line 771). Do the same for the factory:
  1. A deploy preflight reads `GET /api/v1/runs?active=true` and the schedule.
  2. An optional `POST /api/v1/factory/drain` makes `createRun` for human-triggered turns answer 503 or queue, lets live runs finish up to a limit, and then lets the deploy proceed.
  3. `restart_now` is the explicit override.
- **Effect:** it does not shorten the gap. It makes the deploy land when no human turn is in flight. Most runs are 3 s conductor runs, so a quiet moment is common and a hold is rarely needed.
- **LG1 and ledger:** unchanged. **Cost:** none. **Rollback:** trivial (a flag). **GCP parity:** full.
- **Limit:** warm conversational runs can stay live up to `warmDownSeconds`. The gate needs a timeout and an override.

### Ranking

| Rank | Approach | Effort | Why |
|---|---|---|---|
| 1 | **A. Agent-side and edge resilience** | M (about 3 stories) | Removes the failures on every deploy type, helps with outages that are not deploys, no LG1 change, no cost. |
| 2 | **E. Drain-style gating plus a disruption classifier** | S–M | Cheap; turns "disruptive" into a computed answer so Dale is asked less often. |
| 3 | **B. Blue/green with lease handoff** | L (about 5 stories, prototype first) | The only way to reach "seconds". Needs Dale's LG1 decision and a provider upgrade. |
| 4 | D. Ledger writer service | M–L | Only useful as a part of C. |
| 5 | C. Rolling plus writer split | L+ | A rewrite of the state model. |

**Name one to build first: A**, starting with the sign-in key fix (a one-line change with immediate benefit) and the SIGTERM drain. Bring B to grooming for Dale's LG1 decision once A is in and the first #648 deploy has produced a real startup timing.

## 6. What counts as disruptive (question 4)

"Disruptive" below means a live run fails or a person sees an error, not just that something restarts.

| Deploy type | Today (stop-then-start) | After A (resilience) | After B (blue/green) |
|---|---|---|---|
| **Control-plane image change** | Disruptive: 2–6 min gap (14 min with a failed start), runs fail. | **Tolerable:** about 2 min of waiting, runs survive; replies are late. Needs the quiet-window check (E). | **Not disruptive** (about 5–15 s). |
| **Ledger or registry schema change** | Disruptive. | Disruptive if the new code cannot read the old files (rollback also breaks). | Not disruptive only if it is expand-then-contract: the new code reads old and new, the old code reads the new. Otherwise disruptive. |
| **Terraform replace** (EFS, ALB, target group, Cloud Map service, the ECS service itself) | Disruptive. | Disruptive; the gap may be longer than the retry budget. | Disruptive. Blue/green covers task replacement, not replacing the service, its load balancer or its volume. Egress, ingress and console replacements have the same 2-minute gap as the control plane. |
| **API contract change** | Disruptive if agents, egress, ingress or console still call the old shape. | Same. | Non-disruptive only if the change is additive or versioned. Agents run pinned runtime images that move on their own schedule. |
| **Secrets or IAM change** | A secret read at start (`FACTORY_TOKEN`, service keys) needs a restart, so it counts as a control-plane image change. In-place IAM policy edits do not restart anything. | Same. | Secret change: not disruptive. **Exception:** rotating `FACTORY_RUN_TOKEN_KEY` or `FACTORY_CALLBACK_SIGNING_KEY` invalidates tokens held by live runs, so it is disruptive under every approach until the old key is accepted for a grace period. |
| **Sign-in key (`FACTORY_AS_SIGNING_KEY`)** | Disruptive for connected clients on every restart today (item 11). | Fixed by the durable key story. | Same. |

## 7. Design-authority impact (for the build, not this PR)

- **LG1 wording** in §6.10 ("every landing zone deploys the control plane stop-then-start, never side by side") would change under B to "at most one writer at any moment". This is Dale's decision. The spike does not change LG1.
- **A build would add** a gap row for the unaudited-egress-call question (item 9), a row for the missing graceful shutdown, a row for the ephemeral sign-in key, and rows for each layer. Ids should be reserved on #583 when the stories are groomed, not now.
- **The disruptive-deploy rule** (Dale, 27 Nov) stays as is. The classifier in story S7 would encode it, not change it.

## 8. Proposed follow-up stories (draft text, not filed)

Sizes: S is under half a sprint slot, M is about one sprint, L is two to three. Order is the suggested build order. Owners are left to grooming.

### 1. [S] Set a durable sign-in key so a restart does not invalidate tokens
**Why:** every control-plane start generates an ephemeral ES256 key, so `/jwks` changes and tokens signed before the restart stop verifying (the likely reason connectors need reconnecting after a deploy).
**Do:** create a Secrets Manager secret, pass `FACTORY_AS_SIGNING_KEY_SECRET` (and `FACTORY_AS_PREVIOUS_SIGNING_KEY_SECRET` for rotation) in `ecs.tf` and the GCP equivalent; keep the ephemeral fallback for local runs.
**Done when:** two consecutive restarts publish the same `kid` at `/jwks`, and a token issued before a restart still verifies after it. A test covers rotation with the previous key.

### 2. [M] Control plane shuts down gracefully
**Why:** SIGTERM flushes the checkpoint and exits at once; in-flight requests are cut and the mailbox is lost.
**Do:** on SIGTERM stop accepting new connections (`server.close()`, new requests get 503 with `Retry-After`), wait for in-flight requests up to the `stopTimeout` minus a margin, flush the checkpoint, release the lease, exit. Persist mailboxes to `/data` and reload them on start.
**Done when:** a test sends SIGTERM during a slow request and sees it complete; a queued mailbox message survives a restart; the ledger still verifies.

### 3. [M] Agent runtime and shim retry through a control-plane gap
**Why:** a model call, a config fetch or a result post during the gap fails the run on the first error (Donna run at 07:02:20; conductor runs at 07:02:44 and four later times on 28 Nov).
**Do:** jittered backoff over a 5-minute budget on connection errors and 502, 503, 504 for `config`, `input`, `complete`, `reply_*`, `next_message`; treat `URLError` as transient in the warm loop; make `postResult` use the same budget; honour `Retry-After`. Keep a hard cap so a dead factory still ends the run as failed.
**Done when:** a test flaps a fake factory for 3 minutes and the run completes with one result. The same run against a factory that never returns fails after the budget.

### 4. [M] Ingress and egress hold work through a gap
**Why:** a Discord message sent during the gap gets an error or nothing, and an egress call that finishes in the gap may leave no ledger row.
**Do:** a bounded retry queue in `gatekeeper-ingress` for `wake` and `handoff`; the egress returns `Retry-After` on `ledger_unavailable` and buffers failed ledger rows for in-order replay. **First verify** whether the egress writes its ledger row before or after the vendor call and record the answer in the story.
**Done when:** a message sent while the control plane is down is delivered once it is back; no egress call completed during a gap is missing from the ledger.

### 5. [S] Deploy preflight: quiet window and a computed disruption verdict
**Why:** today "control-plane image change" is always disruptive, so most deploys wait for a human.
**Do:** in the deploy script, read `GET /api/v1/runs?active=true` and the next cron minute; classify the diff (section 6 table) as non-disruptive, tolerable or disruptive; print the verdict and the reason; wait up to a limit for a quiet window; `--now` overrides. Optionally add `POST /api/v1/factory/drain` (new human-turn runs queue while draining).
**Done when:** the verdict is printed for the last five deploys' diffs and matches the table; a deploy with a live human turn waits, and one with only 3-second conductor runs proceeds.

### 6. [S] Measure the deploy gap
**Why:** this spike's gap numbers came from ECS events by hand.
**Do:** after each deploy, compute stop-to-listening and stop-to-healthy from ECS events and the "listening" log line and post them to the deploy summary (and a CloudWatch metric).
**Done when:** the first deploy after #648 reports app startup time and agent-visible gap automatically.

### 7. [M] Compare-and-swap ledger lease with a fencing token
**Why:** the file lease is read-then-rename on EFS, and on GCP it sits in `/tmp` and excludes nothing across instances.
**Do:** a lease in object storage (S3 conditional PutObject, GCS `ifGenerationMatch`) with an epoch (fencing token) recorded in each segment header; keep the file lease as a fallback for local runs; an explicit `handoff()` that releases and waits for the next holder.
**Done when:** a test with two processes proves only one holds the lease at a time, including a stale takeover race; the same suite passes against the AWS and GCP backends.

### 8. [M] Prototype ECS native blue/green with Cloud Map in a scratch stack
**Why:** the open design point in B: ALB and Cloud Map health must both behave for a standby task. If they cannot, the design changes.
**Do:** in a scratch AWS stack (not prod): upgrade the AWS provider as needed, run a blue/green service with a standby container, a Lambda lifecycle hook, and two target groups; observe Cloud Map registration, DNS answers and ALB behaviour; write up the result and the minimum provider version.
**Done when:** a short note says whether a standby can be kept out of DNS and in the ALB at the same time, with timings of the traffic shift. Cost cap stated up front.

### 9. [L] Standby mode and lease handoff in the control plane
**Why:** the code half of B. Depends on stories 7 and 8.
**Do:** a standby mode (no lease, no pollers, no Timekeeper, no reconciler, 503 with `Retry-After` on the main port), `POST /internal/handoff` and `POST /internal/activate`, handoff-aware shutdown, and tests that run two real processes through a handoff while a run is live.
**Done when:** a handoff completes in under 15 s with the ledger verifying across it, and no run fails in the test.

### 10. [L] Move the control-plane service to blue/green and update LG1
**Why:** the Terraform and design-authority half of B. Needs Dale's LG1 decision first.
**Do:** switch `aws_ecs_service.control_plane` to `BLUE_GREEN` with the lifecycle hook, bake time and rollback alarm; update the LG1 text and the conformance test; document rollback (a second handoff); run it first against the agents' own sandbox factory.
**Done when:** a production deploy of a control-plane image change completes with no failed runs and an agent-visible gap under 15 s, and a deliberate rollback works.

### 11. [M] GCP parity for the lease and the standby
**Why:** the GCP lease is in `/tmp`; revision rollouts may overlap instances.
**Do:** verify how a Cloud Run revision rollout treats `max_instance_count = 1`; use the GCS lease from story 7; add the standby wiring for Cloud Run.
**Done when:** the conformance LG1 checks pass on both landing zones.

**Suggested order:** 1, 2, 3, 4, 5 and 6 (in any order), then 7, then 8, then 9, then 10, with 11 alongside 9 and 10. Stories 1–6 are independent of Dale's LG1 decision and can start in the next sprint.

## 9. Open questions for grooming

- Does Dale want the blue/green path (B) at all, given LG1 changes, or is "a 2-minute gap with no failed runs" (A and E) enough?
- A warm always-on standby ($18 a month) or overlap only during a deploy (under a cent each)?
- How long a wait is acceptable to a person talking to an agent during a deploy (this sets the retry budget in story 3; the doc proposes 5 minutes)?
