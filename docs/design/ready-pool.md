# The ready pool (SK4)

Containers of the shared runtime, started ahead of time and kept waiting for whichever agent needs one next. A run that
gets one skips the cold start. Off by default.

## The setting

`GET /api/v1/ready-pool` (anyone who may read agents) and `PUT /api/v1/ready-pool {"enabled": true, "size": 2}` (a factory
admin, `runtime.set`); the size is 1 to 20. `GET` also shows how many wait, the estimated monthly cost (list prices) and
the measured start times. Ledger: `READY_POOL_ON:<size>`, `READY_POOL_OFF`, and for each container `READY_CONTAINER_STARTED`,
`READY`, `TAKEN`, `FAILED` and `STOPPED:<why>`.

## While it waits

The container runs the shared runtime image on compute of its own (`-ready-pool`), made like a helper's: a cloud identity
with no memory and no secrets, and in Docker no memory volume. It names no agent and has no run token, so the control plane
and the gatekeeper-egress answer it nothing. All it holds is a secret for one question, "is there work for me?", which the
control plane keeps only as a SHA-256 hash.

## When a run takes it

1. The control plane picks one container for the run in one step, so two runs never get the same one.
2. The container's own question is answered with the run's environment: its run token, its memory folder and the pins of its
   skills. The container confirms before anything starts. The secret opens nothing after that.
3. It fetches each skill package with the run token. Only skills in that agent's configuration are served. All of them are
   checked against their SHA-256 before any is unpacked. One that differs ends the run with `skill_mismatch`, and the
   agent's program does not start.
4. It asks for access to its memory. The run decides which folder that is: the agent's, or the team's for a team run.
5. When the run ends the container is destroyed. Another was started as soon as this one was taken.

If none is ready, or the container does not confirm within seconds, the run starts in a container of its own as before.

## Memory access

| Where | How it is limited |
| --- | --- |
| AWS | One-hour credentials from the memory-access role, with a session policy that names the one folder. Without `FACTORY_MEMORY_ACCESS_ROLE_ARN` there is no pool. |
| Google Cloud | The control plane's token, exchanged for one limited to the one folder. |
| Docker Compose, local | `/api/v1/runs/:id/memory-objects`: the control plane, which already holds the volume, reads and writes that run's folder. The run token stops working when the run ends. |

The landing zones need nothing more than what helpers and team memory already use: the role above, the right to make agent
compute, and the mind volume on the control plane.

## Which runs may use it

An agent made from a configuration, on the runtime version now in force, with no secret bound to its own container, whose
skills are all published packages. Not an agent built from its own code (turn on Always Warm for it), not a helper, and not
an activation check. Everyone else starts as before.
