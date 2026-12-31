# Optional connector packages

A fresh factory install does not enable these packages. Each folder is one connector: the skill or adapter notes, the system definitions (how the factory connects to the service), and the egress routes that service needs.

Add a package only when the adopter chooses that service:

```bash
factory connector list
factory connector add gmail
```

The console Systems & Egress screen lists the same packages. An admin can add one there and grant its routes to an owner-built agent. Adding a package proposes and approves its systems. When the package bundles a skill that is not already registered, adding it registers that skill so the console can adopt it. It does not grant any agent those routes, it does not store credentials, and it does not adopt the skill onto an agent. An admin still grants the route on the agent, supplies the OAuth client, bot token, or API key, and adopts the skill. The Gmail package includes Calendar read (`google-calendar` and `calendar.readonly`); adding it still does not grant those routes.

## Packages

| Package | What it reuses | What adding it creates |
| --- | --- | --- |
| `gmail` | Donna's Gmail skill, Calendar read path, and Google gatekeeper-egress client | `google`, `google-oauth`, `google-gmail`, `google-calendar` |
| `hotmail` | Higgins's Microsoft Graph client and Hotmail mail operations | `microsoft`, `microsoft-graph` |
| `discord` | The existing Discord ingress adapter and Discord system | `discord` |
| `buzz` | The existing Buzz ingress head and Buzz egress route | `buzz` |
| `github-actions` | GitHub Actions and the GitHub API | `github`, `github-git` |
| `tavily-search` | BeerCanLabs/skill-tavily-search | `tavily` |

## GitHub and CI jobs

The `github-actions` package lets an agent start a CI job and read its result, log and output files. An admin approves each job in the agent's policy, as its repository, workflow file and branch or tag:

```json
{ "routes": ["github"], "ciJobs": [{ "repository": "acme/app", "workflow": "test.yml", "ref": "main" }] }
```

The gatekeeper-egress starts no other job, for any agent, and refuses the calls that start one without naming it (repository events and re-runs). `ref` is one branch or tag, never a pattern: the workflow file is taken from there. To test an agent's own branch, give the workflow an input for it, or let the workflow run on pull requests and read that run with `list_ci_jobs`. One agent may have at most 1,000 jobs. An add-on can add jobs for its products inside one approval (`docs/design/addon-services.md`). An output file is at most 8 MB, and of a long log the last 1 MB is read. The package also adds `github-git`, which an agent with a workspace uses (`docs/design/workspaces.md`).

Only GitHub Actions is offered. AWS CodeBuild and Google Cloud Build are not: the factory signs AWS calls and mints Google keys for billing only, and both keep logs and output files in storage services of their own.

## Slack

Slack is not a package here. `packages/gatekeeper/src/ingress/slack.ts` exists, but `server.ts` does not start the Slack adapter, and live Slack app registration was deferred. Packaging it would present Slack as a finished connector.

## Fresh install

Landing zones start with an empty systems catalog and a default policy that grants no Discord, Gmail, Hotmail, Buzz, GitHub or Tavily search routes. Model routes stay on the gatekeeper-egress. Connector packages sit in this directory until an admin adds one.
