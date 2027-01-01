# Background work beside the chat

Dale, 2026-12-09: "I would like it if the default behavior [is to] use a subagent for work so the chat is natural while
work happens." Messages must not interrupt running work. This applies to every agent (the archetype rule); Higgins is
the first test case.

## How a turn ran before

- One live run per agent. A message to an agent with no run wakes one (`handOff` → `createRun`). A message to an agent
  with a live run goes to that run's mailbox (`deliverToMailbox`); nothing is dropped and nothing is interrupted.
- The runtime (the shared `runtimes/agent-runtime`, and cartridge loops such as SM-higgins `agent.py`) handled one turn at
  a time: the model loop for a turn ran to the end, then the runtime read the next mailbox message. A long turn (a
  Closing Climb search, a list rebuild) made every later message wait behind it.
- The factory's helper subagents (`/api/v1/registry/subagents`, `spawn_subagent`, `helper-run-ended`) are separate
  ephemeral runs with a prompt, a model and read-only GitHub only: no skills, no memory, no channels. They fit review
  and analysis work a parent reads back, not a person's request that needs the agent's own tools.

## What changes

Background work runs **inside the agent's own run**, on a worker thread:

- The model gets `start_background_task(task, summary)` and `background_tasks()` on an ordinary conversational turn a
  person sent (not scheduled, helper, smoke, factory-built or voice turns, and only where a result can be posted). The
  default guidance tells it to delegate anything beyond a quick answer and reply briefly that it is on it.
- The task is the same turn again with the task as its message and its own larger step budget (12 model rounds against
  the chat turn's 6; a run nobody is chatting with has 40). It starts once the turn's "on it" has been delivered, and its answer is posted to the conversation
  the request came from (Discord channel, Buzz room/thread, console turn, or DM).
- Meanwhile the run keeps reading its mailbox, so the agent can answer quick questions, report what is still running,
  or take another request. A task never starts tasks. At most `maxConcurrent` (default 2) run and `maxQueued` (default
  3) wait; beyond that the tool refuses and the agent says so.
- Same run, so the same run token, policy, roles, gatekeeper egress and budget: every model call is the run's, ledgered
  and budget-checked by the factory as before. The runtime marks a task's model calls as background work, so the owner's
  model for that work serves them when one is chosen (M2, GAP-552) and the ledger shows them as `background`. Same payload (caller, audience, room), so the same privacy gate: a
  personal assistant's protected data never goes to a group, from a task or otherwise.
- The run result lists each task's summary, state, timing and whether it was delivered, never its content.
- Memory is shared between the chat and its tasks one call at a time (`SerializedMind`); model and skill calls run in
  parallel.

Factory side (small and generic):

- A heartbeat with `{"busy": true}` from a `WORKING` run younger than 4 hours restarts its idle timer (still bounded by
  the operator run cap), so a run doing work between messages is not timed out.
- A console turn takes up to 4 answers instead of 1 (the reply, then background results).

Per-agent configuration: `backgroundTasks: {"enabled": false}` turns it off; `maxConcurrent` 1-4; `maxQueued` 0-8.

Cartridge agents that carry their own loop (SM-higgins and others) implement the same tools and rules in their loop.
