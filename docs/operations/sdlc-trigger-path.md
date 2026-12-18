# How SDLC work wakes the BCL fleet (#678)

Flow (`beercanlabs-conductor`) is the hub. Nobody should have to wake Cody, Rev or Thanos by hand.

## Triggers into Flow
- **GitHub events.** Flow's GitHub App delivers to `POST /api/v1/hooks/beercanlabs-conductor`. `conductorEventFor`
  (`packages/control-plane/src/github-webhooks.ts`) maps each delivery to one `sdlc-on-event` event: `pr-updated`,
  `check-completed`, `review-outcome`, `pr-merged`, `issue-opened`, `story-ready`, `plan-submitted` or `approval-signal`.
  A repo has to be in Flow's `SDLC_FLEET_CONFIG` (submind-aws `config/sdlc-fleet/deploy.json`). A `check-completed`
  for any other repo is dropped before a run starts (`WEBHOOK_DROPPED`, reason `not_fleet_repo`), so it costs nothing.
  The latest check state of a commit wakes Flow once. The factory remembers one state per check-suite app and one per
  commit-status context, so a suite and a status do not replace each other. A repeated sync suite that matches that
  latest state, while the run is queued or running or after it has finished, is `WEBHOOK_COALESCED`
  (`check_state_unchanged`) and starts nothing. A later failure, a return to green, a suite with more finished checks,
  or a new commit-status context still wakes her.
  The hourly `fleet-resumed` sweep below still routes a pull request whose checks went green without a new state.
- **Schedule.** `sched-95164105-cdeb-479a-82de-13c5a6ed70b0` runs at `5 * * * *` America/Phoenix, with Flow's own
  authority (`requestedBy: system`). It sends the `fleet-resumed` sweep, which routes every open fleet PR that missed
  its event and starts the next startable Ready story.
- **Direct engagement.** A person talks to Flow through `agents_converse`.

## Flow's hand-offs
Flow wakes `beercanlabs-coder`, `beercanlabs-pr-reviewer`, `beercanlabs-ops-leader`, `archie` and `finley` on the
run-token route `POST /api/v1/runs/:id/wake/:agent`, which is limited to its policy `wakeAgents`. Every hand-off carries
a `message` naming the tool to call, for example "Call sdlc-review-pr with exactly these arguments". A wake without
one does nothing: the run ends with "handled 1 turn(s)".
A person can ask Flow for a hand-off in conversation too: the runtime gives any agent whose policy lists `wakeAgents` a
built-in `wake_agent {agent, message}` tool (agent-factory #854). It is the same route and the same allow-list, and its
`message` must name the tool and arguments just the same. The run result lists each attempt under `output.wakes`. For a
PR that needs review, prefer `sdlc-on-event` with `pr-updated`, which builds the full hand-off itself.

## Failure modes seen on Nov 28
- **RunTask overrides over 8192 bytes.** Adding a repo to the fleet config made Flow's start fail. The factory then
  crash-loop paused Flow, and every delivery after that got a 409. `ecsOverrides` (`property-manager/src/runtime-ecs.ts`)
  now trims the shim-rebuilt egress aliases from a 7168-byte budget. If an agent is crash-loop paused, lift it with
  `resume_agent` once its start works.
- **Board column names.** The fleet's names are `In progress`, `In review` and `Merged`. Board 4 uses `In Progress`
  and `In Review`. sdlc-backlog-github 0.2.2 (agentic-sdlc #155) matches them case-insensitively and skips a move to a
  missing `Merged` or `Deployed` column.
