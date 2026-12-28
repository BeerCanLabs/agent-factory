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

- `repositories`: what a job may copy, push a branch to and open a pull request on. Exact names only.
- `packageSites`: hosts builds may download packages from. GitHub is not one: code comes from the approved repositories.
- `ciJobs`: the CI jobs the agent may start. It needs no workspace. See `connectors/README.md`.

All three are per agent, off by default, and refused in the global policy and on the budget route. A workspace is for an agent created from a configuration, because only the shared runtime has a workspace image. Giving or taking one moves the agent to the other image.

The factory needs the `github` and `github-git` systems (`factory connector add github-actions`) and the agent's GitHub token or app. `github-git` needs no grant: the workspace setting allows it, for its repositories alone.

## What happens in a job

1. The run's container starts a workspace service beside the shared runtime. The two speak over a local socket; the runtime itself runs no command.
2. `workspace_open` copies an approved repository into a new folder, on a new branch `agent/<run id>`.
3. The agent reads, edits, searches and runs commands there. Commands run as a separate user, which cannot read the run token, the agent's notebook or the service's memory, and cannot call the agent's tools.
4. `workspace_push` pushes the branch; `workspace_open_pull_request` opens the pull request.
5. When the job ends every process and folder of the workspace is removed, with the container.

Two jobs never share a workspace, even for one team and one repository: each run has its own container and its own copy.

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
- Locally (compose), a workspace container runs without `no-new-privileges`, because commands change to the build user. It holds no Linux capability.
- On Google Cloud a command can reach the container's own platform identity, which reaches the agent's own notebook and nothing else.
- Browser tests and deployments are CI jobs, not workspace work.
