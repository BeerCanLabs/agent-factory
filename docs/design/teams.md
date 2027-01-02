# Teams (RT9)

One agent can work for several teams without a copy of it for each. A job belongs to a team; it uses that team's memory
and no other; jobs of an agent that serves teams run at the same time.

## Who a job is for

- An admin keeps the teams (`/api/v1/teams`, privilege `groups.manage`): members (`user:`, `group:`, `service:`,
  `agent:`, `token:`, `addon:`) and chat channels (`discord:<id>`, `buzz:<room>`). An agent's policy lists the teams it
  serves (`teams`, at most 500). Adding a team makes no agent.
- An add-on can add teams itself, for people who are no admins, inside one approval an admin gave
  ([Add-on services](addon-services.md#how-it-sets-up-products-as7)). A team it added has `addedBy`, and a job is for it only
  when a `teamId`, a channel or the starting run names it. The first team an agent serves lets it do jobs at the same time.
- A wake, a conversation or a schedule names its team in the top-level field `teamId`. It is never read from the message
  or `input`, except from the signed body of a webhook an admin allowed this for
  ([A webhook that names a team](addon-services.md#a-webhook-that-names-a-team)). The control plane checks that the caller may act for the team and that the agent serves it before a run
  exists; otherwise 403.
- A service, a token, an add-on or another agent needs to be listed by name. A group it belongs to is not enough.
- With no `teamId`: a channel an admin gave to a team decides, for people in that team. Otherwise the one team of the
  agent's that the person is in, not counting teams an add-on added. In more than one: 409 `team_required`, and in chat a sentence that says so. In none:
  the job has no team and uses the agent's own memory.
- Helper runs and the wake at a helper's end keep the parent's team. A run may wake another agent for its own team only,
  and only one that serves it. A schedule keeps its team and is checked again each time it fires.
- The run record holds `teamId`; the runtime gets it as `FACTORY_TEAM_ID`, and the agent cannot change it. The control
  plane puts it on every ledger row of the run. Older rows have none and verify as before.

## Memory

A `team-member` agent keeps a notebook for each `project_id` in its input. Work a run starts for its own team, a wake of another
agent or the news of a helper's end or of an approval, has the run's `project_id` when it names none, so it opens the same notebook. It
goes to no other team, and not from or to a job without one. A schedule's job has none.

A team's memory with an agent is the folder `.teams/<agent's prefix>/<team id>`, beside the agents' own folders and not
inside one, because an agent's standing access covers everything under its own folder. A team's id is never used again.

- **AWS**: the run asks the control plane for credentials (`GET /api/v1/runs/:id/memory-access`): the role
  `memory_access`, limited to that folder by a session policy.
- **Google Cloud**: a token limited to that folder by a credential access boundary.
- **Compose**: only that folder of the memory volume is mounted.
- There is no falling back to the container's own identity. That identity still reaches the agent's own folder (jobs with
  no team), never another team's.

## Jobs at the same time

- An agent that serves teams has no limit on jobs, for a team or in all. An agent that serves none does one at a time.
- A conversation (a channel or thread, or a person's console conversation, for one team) has one live run. Later messages
  go to it, or wait behind it, in order.
- Each run has its own container, mailbox and timers. A pause holds back all of an agent's jobs; a reset or a retirement
  ends all of them. The agent's budget is one budget: what a call may cost is held before it is sent, over all its runs.
- **Memory saved at the same time.** The first save replaces the notebook. The other is kept beside it and ledgered
  (AM6). The next job is given that copy in `$MEMORY_DIR/.mind-merge/<name>/`; the shared runtime adds what its notebook
  lacks and removes the folder, and the save that follows records the copy as brought together. The factory moves the
  copies and never reads them (AM5). Turns and rows are added; a record both changed keeps the newer one; a file that
  differs goes to `kept-copies/`. A cartridge with its own runtime is given the same folder; until it handles it, the
  copies wait in the store. Turns that were brought together come after the ones already there, whatever their time.

## Limits of the account

`FACTORY_CLOUD_TASK_LIMIT` (`cloud_task_limit`) is how many tasks the account can run at once. At 80% of it, when the
cloud answers that it has no room, or when a model provider answers 429, the ledger gets one row an hour
(`CLOUD_TASK_LIMIT_NEAR`, `CLOUD_TASK_LIMIT_REACHED`, `MODEL_PROVIDER_LIMIT_REACHED`) and admins see it under Teams and
Problems. No team is held back. A provider's limit is known only from its answers: the first 429 is tried again, so the
warning normally comes before work is lost, but not before the limit was met once.
