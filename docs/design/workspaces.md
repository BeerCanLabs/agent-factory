# Workspaces and CI jobs

Rule: `DESIGN_AUTHORITY.md` §6.18 RT10. A workspace is a container with git and build tools, given to an agent by an admin.

## The setting

In the agent's policy (`PUT /api/v1/agents/:id/policy`, `policy.set`):

```json
{
  "routes": ["models", "github"],
  "workspace": { "repositories": ["acme/app"], "packageSites": ["registry.npmjs.org"] },
  "ciJobs": [{ "repository": "acme/app", "workflow": "test.yml", "ref": "main" }]
}
```

- `repositories`: what a job may copy, push a branch to and open a pull request on. Exact names only, at most 50. The list may be empty, but not left out: the agent then reaches no repository. A product that an add-on sets up can bring its own, on jobs for its team alone ([AS7](addon-services.md#a-products-repositories-in-a-workspace)).
- `packageSites`: hosts builds may download packages from. GitHub is not one: code comes from the approved repositories.
- `ciJobs`: the CI jobs the agent may start. It needs no workspace. See `connectors/README.md`.

All three are per agent, off by default, and refused in the global policy and on the budget route. A workspace is for an agent created from a configuration, because only the shared runtime has a workspace image. Giving or taking one moves the agent to the other image.

The factory needs the `github` and `github-git` systems (`factory connector add github-actions`) and the agent's GitHub token or app. `github-git` needs no grant: the workspace setting allows it, for its repositories alone.

## What happens in a job

1. The run's container starts a workspace service beside the shared runtime. The two speak over a local socket; the runtime itself runs no command.
2. `workspace_open` copies an approved repository into a new folder, on a new branch `agent/<run id>`.
3. The agent reads, edits, searches and runs commands there. Commands run as a separate user, which cannot read the run token, the agent's notebook or the service's memory, and cannot call the agent's tools. They also have a network of their own, described below.
4. `workspace_push` pushes the branch; `workspace_open_pull_request` opens the pull request.
5. When the job ends every process and folder of the workspace is removed, with the container.

Two jobs never share a workspace, even for one team and one repository: each run has its own container and its own copy.

## From a skill's own code

A skill can use the workspace itself, for example to see tests pass before it marks a pull request ready, instead of believing what the model reports:

```python
from runtime.workspace import workspace_call

done = workspace_call("workspace_run", {"repository": "acme/app", "command": "make test", "timeout_seconds": 600})
passed = done.get("exitCode") == 0 and "stopped" not in done
```

It takes the names and arguments of the workspace tools and returns their answer as a dict. A failure is `{"error": "..."}`. With it, `code` is `no_workspace` when the agent has not been given one, and `workspace_unavailable` when it has but the workspace could not be made or did not answer. It has the same limits as the tools.

| Tool | Answer |
| --- | --- |
| `workspace_open` | `ok`, `branch`, `defaultBranch` |
| `workspace_run` | `exitCode`, `output`; `stopped` when it ran too long |
| `workspace_push` | `ok`, `branch`, `commit` (the full id of the pushed commit) |

The code being tested can influence its own result, as in any CI.

## The network of a command

RT10 says a workspace never holds a real key. Some platforms answer any program in a container with the container's own identity, so a command does not share the container's network. It gets one with nothing in it but itself; one local port leads to the workspace service, which passes on git for approved repositories and connections to approved package sites. The gatekeeper-egress, other containers and the platform's own services cannot be reached directly. A test can still start and use servers of its own.

Not every platform lets a program make such a network. Where it cannot be made:

- on Google Cloud, or wherever the platform's identity service answers, there is no workspace. The agent is told why, and its other work goes on.
- elsewhere, commands share the container's network, in which there is no identity to ask for. On AWS the container's credentials are at an address only the agent's own process knows, and commands cannot read it.

No setting changes this.

**On a live cloud:** Cloud Run allowed such a network when it was tried on 2026-12-29, as the build user and with the identity service out of reach. The finished workspace has not been run there yet, and Fargate has not been tried. The check in `runtimes/workspace/tests/isolation-check.mjs` runs in CI in the real image, with such a network and without one.

## The three users of the container

| User | What runs as it |
| --- | --- |
| root | One small program, `as-builder`, which is the container's first. It keeps the right to change user and group and no other |
| 1000, the agent | The shared runtime, its skills and the workspace service |
| 2000, the build user | Every command, git included |

Some platforms, Cloud Run among them, let no program change its user by a file permission. So the first program starts the other two, and neither can become root or the other: they hold no right, and `no_new_privs` is set. The first program answers only the agent's user, on a local socket, and reads nothing sent to it. For each request it starts a process that first becomes the build user for good, and that process reads the request. It ends the build user's processes itself, from a process with an id of its own (2001) that they cannot signal, so no command can outlive its stop or hold it up. If a stop ever fails, the workspace takes no further command.

## What the gatekeeper-egress enforces

| Call | Rule |
| --- | --- |
| Copy, fetch, push | Approved repositories only |
| Push | Branches only; never the default branch, a tag or a deletion. An unknown default branch refuses the push |
| Pull request | Approved repositories only |
| Package download | `packageSites`, and the hosts the agent already has |
| Start a CI job | Exactly the approved repository, workflow file and ref |
| CI log, output file | Fetched by the gatekeeper-egress without the credential; the last 1 MB of a log, 8 MB an output file |

The GitHub token is added at the gatekeeper-egress. It is never in the container.

## Settings of the factory

| Setting | Meaning | Default |
| --- | --- | --- |
| `FACTORY_WORKSPACE_IMAGE` (`workspace_image`) | The workspace image. Unset: no agent can be given a workspace | set by the release |
| `FACTORY_WORKSPACE_CPU` (`workspace_cpu`) | 1024, 2048 or 4096 | 1024 |
| `FACTORY_WORKSPACE_MEMORY_MIB` (`workspace_memory_mib`) | 2 to 4 times the CPU figure | 4096 |

Half of the memory holds the workspace's files.

## Limits

- Protect the default branch at GitHub as well. The factory refuses a push there, but an agent may move any other branch.
- The image is Alpine Linux: a tool built only for glibc does not run in it.
- A container that waits for work must be fresh to serve a job with a workspace.
- A workspace container is started as root with two Linux capabilities, `SETUID` and `SETGID`, for its first program (BR1). Every other agent container starts as the agent's user with none.
- Browser tests and deployments are CI jobs, not workspace work.
