# Add-on services

Intent: DESIGN_AUTHORITY.md §6.20 (AS1 to AS7), Dale's decisions on 2026-12-22, 2026-12-27 and 2026-12-31 (AS7).
Gaps: GAP-423; GAP-540 for AS6; GAP-571 for AS7. Tasks: TSK-514 to TSK-518; TSK-710 and TSK-711 for AS6; TSK-746 for AS7.

An add-on service is a web service that a product built for the factory needs, such as the BCL Fleet's Product
Portal. The factory runs it, so the product brings no hosting or identity provider of its own.

## What an admin installs

`PUT /api/v1/addons/:name` with:

| Field | Meaning |
|---|---|
| `name` (path) | A slug. It becomes the path `/<name>` on the factory host. Reserved names that the factory already serves (`api`, `ui`, `login`, `mcp`, `oauth`, `chat`, `garrison`, `connect`, `jwks`, `token`, `authorize`, `revoke`, `register`, `device`, `device_authorization`, `setup`, `health`, `.well-known` and the like) are refused. |
| `image` | `<repository>@sha256:<digest>`. A mutable tag is refused (the same rule as agent images, L4). |
| `port` | The port the container listens on. Default `8080`. |
| `settings` | Plain environment values (strings). A value that looks like a secret is refused: a credential belongs in the Keymaster (AS4). |
| `egress` | Optional: the routes the service asks for (for example `github`). A request only; an admin grants it (E7). |

`GET /api/v1/addons` and `GET /api/v1/addons/:name` read the record: `name`, `path`, `image`, `state`
(`starting`, `running`, `failed`), `health`, `installedBy`, `installedAt`, `revision`. `DELETE` removes it.
A `PUT` with a new image is an upgrade. Each change writes a ledger row (`ADDON_INSTALLED`, `ADDON_UPGRADED`,
`ADDON_REMOVED`), with no settings values.

Privileges: `addons.read` and `addons.manage`, both admin roles in the Bouncer table.

## What the service gets

The factory sets these, in addition to `settings`:

| Variable | Value |
|---|---|
| `ADDON_NAME` | The name |
| `ADDON_BASE_PATH` | `/<name>`; the service serves every page under it |
| `FACTORY_URL` | The factory's internal API address, for server-side calls |
| `FACTORY_PUBLIC_URL` | The factory's public address; the OAuth issuer the service signs people in with |
| `ADDON_OAUTH_CLIENT_ID` | `addon-<name>`: the service's own first-party sign-in client (AS5) |
| `ADDON_DATA_DIR` | A directory that survives restarts and upgrades, kept for this service alone |
| `HTTPS_PROXY`, `HTTP_PROXY` | The gatekeeper-egress, with the service's own token (TSK-515) |

## How it signs people in (AS5)

Installing the service registers an OAuth client, `addon-<name>`, as first-party. It has one redirect address:
`<factory public address>/<name>/auth/callback`. The service uses this client instead of registering one itself.
A first-party client may ask for `admin`, so the person who signs in keeps their own grants. Their live grants
are the ceiling (A2): a viewer who signs in still has viewer rights. Without the client, the service would be a
third-party client, held below `admin`, `grants:manage` and `keys:manage`, and could not do the admin's setup
work. The client is registered again on each restart if it is missing. Removing the service deletes the client
and revokes its sign-ins. A factory with no public address sets no client.

## How it is reached

The console server is the front door's web entry. It proxies `/<name>` and `/<name>/*` for an installed
add-on to that add-on's internal address, with the path unchanged. Before forwarding it removes the factory's
own credentials (the `factory_session` cookie and any `Authorization` header), so the service never holds a
person's factory session (A2). The service signs people in itself, as an OAuth public client of the factory
(dynamic registration, PKCE, `resource=<issuer>/api`), and learns who they are from `GET /api/v1/whoami`. It
keeps its own cookie, scoped to `Path=/<name>`.

### The trust that a path on the factory host carries

An add-on at `/<name>` shares the factory's origin. The console strips every factory credential from the requests it
forwards and refuses any cookie the add-on sets outside `/<name>`, but a page the add-on serves runs scripts on the
factory's origin, and the browser lets those scripts call the factory API with the session of the person viewing it.
An add-on is therefore trusted like a console head: only an admin installs one, by digest. Serving each add-on from an
origin of its own (`<name>.<factory host>`) removes that trust and is the next step for add-ons that are not the
operator's own (GAP-423).

## Where it runs

The Property Manager owns compute, so it owns the add-on host. There is one host per landing zone, next to the
agent runtimes:

| Landing zone | Host | Storage |
|---|---|---|
| compose | One container on its own internal network, beside the control plane only (Docker API); the image is pulled by digest | A named volume per add-on |
| AWS | An ECS service in the agent subnets (no internet route, E6) in the add-on security group, open only to the console and control plane, named `factory-addon-<name>.<namespace>` in Cloud Map. The image must be in a registry the agent subnets reach (the factory's ECR). Needs the agents and services in one VPC. | An EFS access point per add-on on the add-on file system; a purge deletes the access point and a reinstall starts in a fresh directory |
| GCP | A Cloud Run service with internal ingress only, under an account of its own, open only to the console and control plane, with no route but the factory API | A Cloud Storage folder per add-on, which only its account may use |

The control plane reconciles: on start it brings every recorded add-on to its recorded image (marking it `failed`
and unrouted when it cannot), and reads health at `/<name><healthPath>` (`/<name>/healthz` by default).

## Tasks

- **TSK-514:** contract, control-plane API, Bouncer privileges, ledger rows, the Docker host and compose wiring,
  and the console proxy. Demos 1 and 2 on compose.
- **TSK-515:** egress. The service's traffic goes through the gatekeeper-egress under its own policy, with no
  egress by default and every call ledgered (Demo 3).
- **TSK-516:** AWS. The ECS host, EFS storage, IAM and landing-zone variables.
- **TSK-517:** GCP. The Cloud Run host and storage.
- **TSK-518:** the CLI: `factory addon install`, `list` and `remove`.
- **TSK-524:** the service's own first-party sign-in client (AS5, GAP-429).

## How it sets up products (AS7)

Each product an add-on manages needs a team, a place for that team in some agents' policies, and CI jobs for its
repositories. Without this, each of those takes an admin. With it, an admin approves once and people signed in through
the add-on do the rest.

### The approval

`PUT /api/v1/addons/:name/setup-approval`, by an admin (`policy.set`, `groups.manage` and `addons.manage`):

```json
{
  "teamPrefix": "fleet-",
  "newTeamsPerDay": 20,
  "agents": [
    { "agent": "acme-cody", "serveTeams": true, "workflows": [], "workspace": true },
    { "agent": "acme-tessa", "serveTeams": true, "workflows": ["fleet-tessa.yml"] },
    { "agent": "acme-thanos", "serveTeams": false, "workflows": ["fleet-thanos.yml"] }
  ]
}
```

- `serveTeams` lets the add-on add its teams to that agent. An agent that serves a team does its jobs at the same time,
  so leave it `false` for one whose jobs must not overlap.
- `newTeamsPerDay` is a circuit breaker, from 1 to 500, and 20 when it is left out. See [Too many new teams](#too-many-new-teams).
- `hookTeams` is optional, for one agent, and `false` when it is left out. See [A webhook that names a team](#a-webhook-that-names-a-team).
- `workspace` is optional, for one agent, and `false` when it is left out. See [A product's repositories in a workspace](#a-products-repositories-in-a-workspace).
- `workflows` are exact file names. The branch is always the repository's default branch, as GitHub names it.
- It replaces an earlier approval. A narrower one stops new entries and leaves the old ones.
- `DELETE` withdraws it: nothing more is added and what was added keeps working. The add-on may still remove a team, or take
  members and repositories off one. The same holds for a team whose id a newer approval no longer covers.
- An upgrade keeps it. Removing the add-on ends it and leaves the teams and jobs, which an admin then manages. **An add-on
  installed again cannot take those teams over, and their ids cannot be used again**: each product then needs a new id and
  starts with an empty memory. The answer to `DELETE /api/v1/addons/:name` lists them in `teamsLeft`, with this warning.
- The same from a terminal: `factory addon approve-setup fleet --prefix fleet- --new-per-day 20 --serve acme-cody,acme-tessa
  --jobs acme-tessa=fleet-tessa.yml,acme-thanos=fleet-thanos.yml`, `factory addon setup fleet`, `factory addon resume-setup fleet`, `factory addon withdraw-setup fleet`. `--hook-teams <agent,...>` sets `hookTeams`,
  `--workspace <agent,...>` sets `workspace`.

`GET` on the same path (`addons.read`) returns the approval, who gave it and when, how many teams are used, and every
team. A person signed in through the add-on gets the same answer from `GET /api/v1/addons/:name/teams`, with only the
teams they may change.

### Too many new teams

There is no limit on how many products an add-on may have. But when it would add more new teams than `newTeamsPerDay` within
24 hours, something is probably wrong, and it is paused: that request and each later one for a new team gets
`409 new_teams_paused`. Changing, finishing and removing teams it has goes on.

- It stays paused, also after a restart or a new approval, until an admin (the same three privileges as the approval) sends
  `POST /api/v1/addons/:name/setup-approval/resume`, with no body. Counting then starts afresh. When it is not paused, this changes
  nothing. It is a route of its own so that a product that sends its approval again does not switch it back on unseen.
- Every new team that somebody who is not an admin makes through the add-on counts, also after it was removed. A repeated request
  does not.
- A team an admin makes does not count and does not pause the add-on, on the Teams page or signed in through the add-on. An admin here is
  who may switch it back on. So a product can give what it already has its teams at the first approval. While the add-on is
  paused, an admin may still add a team through it; it stays paused for everybody else.
- `GET` shows it: `"newTeams": { "perDay": 20, "addedLast24Hours": 3, "paused": false, "pausedSince": null }`.
- The ledger has one `ADDON_SETUP_PAUSED`, with the person whose request it was, and one `ADDON_SETUP_RESUMED`. The first also goes to
  the factory's event bus, as a budget alert does. That is the whole alert: the factory itself sends no message to a person
  (GAP-047). An admin sees it in the add-on, on the Teams page of the console, and in the ledger.

### A webhook that names a team

A run that a webhook starts (`POST /api/v1/hooks/:agent`) has no team. With `"hookTeams": true` on an agent in the approval, a call
to that agent's webhook may name one, in a top-level `teamId` of its JSON body. An add-on needs this to wake an agent for a
product when no person asks.

- Whoever starts a job must be allowed to act for its team (RT9). Here an admin allows it, in the approval: **whoever holds that
  agent's webhook secret may start it for any team this add-on made.** So set it only for an agent whose webhook secret the add-on
  alone holds, never for one whose secret is also in the products' own systems. A run a webhook starts names no person.
- The team counts only when the body is signed with that secret (HMAC). It must be a team this add-on made, not an admin's or
  another add-on's, and the agent must serve it. Anything else gets `403 team_not_allowed`, starts nothing, and is in the
  ledger as `TEAM_REFUSED`.
- **For an agent an add-on is or was approved for, a signed call that names a team is never started without it.** Without
  `hookTeams`, or after a withdrawal, it gets `403 team_not_allowed` too; so does a call to any agent that names the id of a team
  the factory has or had. Otherwise `teamId` is a field of the sender's own, and the run starts with no team. In a call with the plain secret header, or from GitHub (`X-GitHub-Event`), it is
  never read.
- **After the approval is withdrawn, or replaced by one without `hookTeams`, the teams that are there keep it**, and new ones do not
  get it. An admin ends it for one team: delete the team, or take it off the agent. `hookAgents` in a team's answer names the agents
  whose webhook may name it now.
- A `project_id` in the body reaches the run with the rest of the body, and a job that run starts for the same team keeps it
  ([Teams](teams.md#memory)).
- While this may name a team for an agent, writing that agent's webhook secret takes `policy.set`; its owner alone cannot. A
  value the owner set earlier still works, so **set a new secret after the approval**. An agent whose trigger is in its
  configuration never receives the secret; one with a `cartridge.yaml` may, when that also lists it under `secrets`.
- One add-on for an agent: while one may name a team, a second approval with `hookTeams` for the same agent gets `409 hook_teams_taken`.
- `hookTeams` needs `serveTeams`.

### A product's repositories in a workspace

An agent with a workspace (RT10) works only on the repositories an admin listed in its policy. With `"workspace": true` on an
agent in the approval, a team's repositories are approved for that agent's workspace as well, **on jobs for that team alone**.

- An admin gives the agent its workspace once, at setup. The list may be empty: `"workspace": { "repositories": [], "packageSites":
  ["registry.npmjs.org"] }`. The agent then reaches no repository until a product is added. An agent without a workspace gets none.
- The factory works the list out for each job, from the job's team. It is written in no policy, so an admin's save or a new
  version of the policy cannot lose it, and the limit of 50 repositories in a policy does not count it. A job for no team,
  or for another one, does not have it.
- The agent's own GitHub App must be on the repository; if not, the request gets `422 repository_not_reachable`. Everything else
  of RT10 stays: exact names, branches only and never the default one, and the package sites the admin listed.
- It ends when the repository is taken off the team, the team or the add-on is removed, or an admin takes the team out of the agent's
  policy. After that last one it comes back only with the next request for that product, while the approval covers it. After a
  withdrawn approval, products keep what they have and nothing new is added.
- The ledger has one `WORKSPACE_REPOSITORY_APPROVED` or `WORKSPACE_REPOSITORY_REMOVED` for each agent and repository, with the person,
  the team, and `repository:<owner/name>` as its `requestId`. A removed add-on or an admin's change of the policy has its own row instead.
- A repository another product has is refused with `409 repository_taken`; see [One product](#one-product). **For a repository no product
  has yet, the add-on has to check whose it is.** Someone who may sign in to it could send the request by hand and name any such
  repository the agent's app reaches. So install the app on the products' repositories only.
- `workspace` needs `serveTeams`.

### One product

`PUT /api/v1/addons/:name/teams/:teamId`, with the person's access token from the add-on's own sign-in (AS5, scope `admin`):

```json
{ "name": "Web shop", "members": ["user:ann", "group:shop"], "repositories": ["acme/shop"] }
```

In one step it makes the team, sets its members, lists it in the policies of the agents with `serveTeams`, adds each
approved workflow for each repository, and approves the repositories for the agents with `workspace`. The answer names the jobs in
`ciJobs` and the repositories in `workspaces` (`[{ "agent", "repository" }]`). It answers `201`, or `200` for a team that was there. Sending it again is safe, and
after a wider approval it adds what is missing. A field left out keeps its value; without `repositories` no CI job
changes. A repository that is no longer listed loses the add-on's own entries. Nothing else can be sent. A request that changes
nothing writes nothing, in the ledger neither.

- **A repository belongs to one product.** One that a team of this or another add-on has already gets `409 repository_taken`, unless
  the person is an admin or may change that team too. The answer names no team. A repository the team has already is always
  fine, and a deleted team holds none.
- **The CI jobs are not separated by team.** They are entries in the agent's policy, so that agent may start each of them on any of its
  jobs, for whichever team. Only the workspace's repositories are tied to jobs for the team.
- **No role is needed to add a team**: signing in through the add-on is enough. Having the factory create the repository, or put the
  agents' apps on one, needs `agents.wake` on the agent whose app does it ([Creating agents](../CREATING_AGENTS.md)). So somebody
  with no role can add a product only for a repository that is there and that the agents' apps are on.
- **Who may change it**: the people in the team, and an admin. The person who added it may too, until they have been in it; from then on
  they are like everyone, so being taken off the team ends it. Nobody but an admin takes the last member off: `409 last_member`.
- **Members** are people and groups (`user:`, `group:`). A service, an agent, a token or an add-on is an admin's to add; one
  that is already in the team may be sent back.
- **A job is for such a team only when it is named**: by `teamId` on the wake, conversation or schedule, by a chat channel an
  admin gave the team, or by the run that starts it. The factory never picks it because the person is in it, and it does not
  count towards `team_required`. So nobody's work moves to another memory because someone put them in a team. The add-on
  has to send `teamId` with every job for a product. This stays so after the add-on is removed.
- After a stop in the middle, the same request finishes what was begun, and writes the `TEAM_CREATED` row if it may be missing.
  So after a stop at the wrong moment that row can be there twice. If an admin made a team with that id meanwhile, it is the
  admin's: the add-on neither lists, changes nor removes it.
- While an approved agent is gone, members and repositories can still be taken off; such a request adds nothing. A request that
  takes nothing off gets `409 agent_unavailable`, also when it is the same as before, because the product may be half set up.

`DELETE` on the same path removes the team and only the entries the add-on added for it. An entry an admin made stays,
and so does one that another of its products still needs. A team's id is not used again.

### When an admin saves the same policy

- `PUT /api/v1/agents/:id/policy` replaces the whole policy. With the current `revision` an admin may take the add-on's
  entries away. Without a `revision`, a policy that leaves them out is refused with `409 addon_entries_dropped`; `teams` and
  `ciJobs` in the answer name them, and nothing is changed. A stale `revision` is refused as always.
- An entry an admin took away is no longer the add-on's. If an admin adds the same one later, it stays when the product is
  removed. The add-on's next request for that product does add an approved entry that is missing; to stop that, make the
  approval narrower.

| Status | `error` | Meaning |
|---|---|---|
| 401 | `unauthorized` | No valid sign-in. An agent's run token is none |
| 403 | `addon_sign_in_required` | Not a person signed in through this add-on: another add-on, an API key, an admin's own token |
| 403 | `insufficient_scope` | The sign-in did not ask for the scope `admin` |
| 403 | `setup_not_approved` | No approval, or it was withdrawn |
| 403 | `team_outside_approval` | The id does not begin with the approved prefix |
| 403 | `not_your_team` | The person is not in the team and is no admin, and did not add it or was in it and is no more |
| 400 | `invalid_team` | A name or member that is not valid, or a new member who is no person or group |
| 409 | `team_exists`, `team_id_used` | The add-on did not add this team, or its id belonged to a deleted one, whoever asks. When an admin deleted a team the add-on added, `DELETE` on this path frees its place |
| 409 | `repository_taken` | A team of this or another add-on has that repository, and the person may not change that team. The message names the repository, not the team |
| 409 | `last_member` | Nobody would be left in the team. Put somebody else in it first, remove the team, or ask an admin |
| 409 | `new_teams_paused` | More new teams within 24 hours than `newTeamsPerDay`, and the person is not an admin. An admin switches it back on; `pausedSince` says since when |
| 409 | `agent_full` | The factory is full for that agent: it holds 500 teams, 1,000 CI jobs and a policy of 200 KB for one. Nobody chose this as a limit |
| 409 | `team_in_use` | Removal: an admin gave the team to other agents |
| 409 | `agent_unavailable` | An approved agent is gone, or has no policy of its own, and the request does more than take members or repositories off |
| 409 | `setup_approval_changed` | The approval changed meanwhile. Send it again |
| 422 | `repository_not_reachable` | The agent's GitHub App is not on that repository |
| 422 | `default_branch_not_supported` | The repository's default branch, named in the message, has a character a CI job cannot name |
| 502 | `github_unavailable` | GitHub gave the agent's app no usable answer. Nothing was changed |

### What the factory checks, and what it leaves to the add-on

The factory checks by itself, on every request: who the person is and that they signed in through this add-on; the
approval; that each agent's GitHub App is installed on the repository, and its default branch; and that the person
may change the team. It decides and writes in one go after GitHub has answered, so requests at the
same time keep each other's entries. A policy an admin read before that is refused when it is saved: by its `revision` if it
is sent with one, and otherwise when it would leave out what the add-on added. The console always sends the revision.

It trusts the add-on, and through the approval everyone who can sign in to it, for the rest:

- **Which repository belongs to which product**, for one that no product has yet. The factory cannot know. It makes sure that the agents
  can reach it and that no other product has it.
- **Who may add a product.** The token proves the person and the client, not that the add-on's server sent the
  request. Somebody who can sign in could send it by hand and pass over the add-on's own rules. They can then make a team of
  their own, and let the approved agents start the approved workflow files on a repository those agents
  already reach and no other product has. They cannot touch a team that is not theirs, and when they make too many the add-on is paused, for everybody. Every row in the ledger names them.
- **Who the members are.** Whoever may change a team decides who may use its memory.

### Size

500 products with two CI jobs each make a policy of about 90 KB. The add-on fills one to at most 200 KB, so that an admin can
still save it (a request may have 256 KB). Every change of a policy keeps a full copy in the configuration history, on disk
and in the control plane's memory, so the history grows with the square of the number of products: adding 500 products one
by one to three agents took about 40 MB. It is not shortened, because each version is a record of who changed what.

## How an agent calls it (AS6)

An agent reaches an add-on only through the gatekeeper-egress. The gatekeeper-egress takes the run token off the request
and puts on a 60-second assertion, signed by the factory, that names the agent, the run and the add-on.

### The address

`$FACTORY_GATEKEEPER_EGRESS_URL/addons/<name>/<path>`, with the run token sent as on any other route. The factory also sets
`FACTORY_ADDON_<NAME>_URL` (upper case, `-` as `_`) to `…/addons/<name>` for each add-on the agent is granted.

`<path>` is the path inside the add-on, without its base path. The gatekeeper-egress adds the base path:
`POST /addons/fleet/api/runs/start` arrives at the add-on as `POST /fleet/api/runs/start`.

`/addons/` is a route of its own:

- `addons` cannot be the id of a system route, and `addon:<name>` cannot appear in a policy's `routes`.
- The destination comes from the landing zone's add-on address template, as the console's does, and the installed add-on's
  name and port. Nothing the agent sends, and nothing in a policy, can choose the host.
- Only this route may connect to an add-on's private address. The rule that refuses private addresses (E1) is unchanged,
  and link-local and metadata addresses are refused here too.
- An add-on's address is refused as a `hosts` grant, as an entry in the private-hosts list and as a system's address, so
  there is no second way in.

Redirects are returned, not followed. WebSocket upgrades are refused. `Set-Cookie` is removed from the answer.

### The grant

Installing an add-on grants no agent anything. An agent's definition, or a skill it has adopted, declares the actions it
needs on the route `addon:<name>`. An admin grants them in the agent's policy, in a new field, `addons`:

```json
{
  "revision": "<from GET /api/v1/agents/acme-rev/policy?include=revision>",
  "routes": ["github"],
  "addons": {
    "fleet": {
      "actions": [
        { "method": "GET", "path": "/api/products/{id}/epic-reviews", "hold": false },
        { "method": "PUT", "path": "/api/products/{id}/epic-reviews/{number}", "hold": false }
      ]
    }
  }
}
```

- `PUT /api/v1/agents/:id/policy` replaces the whole policy. An installer reads it, adds `addons`, and sends everything
  back with the `revision`. A `409 policy_revision_conflict` means read again and retry.
- Every method needs a grant, `GET` and `HEAD` included. A path matches by exact segments; `{x}` matches one segment.
  There is no wildcard for "everything". The query string is not part of the match.
- `hold` is required (E9). A held action waits for a person, as on any other route.
- A grant for an undeclared action is refused with `422 addon_action_not_declared` (E8). One for an add-on that is not
  installed is refused with `422 addon_not_installed`.
- A change applies to the next request. Upgrading an add-on keeps its grants. Removing it removes them, so another product
  installed later under the same name starts with none.
- Helper runs and skill smoke runs reach no add-on.

### What the gatekeeper-egress does to the request

It removes, whatever the caller sent:

- every place a run token can travel: `Authorization`, `Proxy-Authorization`, `x-api-key`, `x-factory-run-token`
- `x-upstream-authorization`, which this route never honours, and `Cookie`
- `X-Factory-Agent-Assertion`, `Cf-Access-Jwt-Assertion`, `Forwarded` and every `X-Forwarded-*`

It then adds one header, `X-Factory-Agent-Assertion: <assertion>`. The method, query, body and remaining headers are
forwarded, apart from connection headers. The console also removes `X-Factory-Agent-Assertion` from every request it
forwards, so nobody can send one through the front door.

### The assertion

A JWT signed with ES256 by the factory's sign-in key.

| Part | Value |
|---|---|
| Header `typ` | `factory-addon-agent+jwt` |
| Header `kid` | The signing key's id at `/jwks` |
| `iss` | `FACTORY_PUBLIC_URL` without a trailing slash; `agent-factory` when the factory has no public address |
| `aud` | `addon:<name>`, a single value |
| `sub` | The agent's full id, for example `acme-rev` |
| `run_id` | The run |
| `iat`, `exp` | Issue time, and 60 seconds later |
| `jti` | A unique id, also written to the ledger |

The control plane signs one for each request, at `POST /api/v1/gatekeeper-egress/addons/assertion` with
`{ "runId", "agentId", "addon" }`. Only the gatekeeper-egress may call it; an admin token is not enough. The control plane
checks for itself that the run is live and belongs to that agent, that the agent is not paused or isolated, that it holds a
grant for the add-on, and that the add-on is running. Assertions are never cached or logged.

### What the add-on must do

1. Read only `X-Factory-Agent-Assertion`. Never accept a run token, in any header.
2. Get the public keys from `$FACTORY_URL/jwks`, and keep them for at most 5 minutes.
3. Require `ES256` and the exact `typ`, `iss` and `aud`. Require every claim in the table. Allow 5 seconds of clock
   difference.
4. For an unknown `kid`, read the keys again once, at most every 5 seconds, then refuse.
5. If the keys cannot be read, refuse.
6. Compare `sub` with the full agent ids it knows. Never match part of a name.
7. Decide for itself what that agent may do. The assertion says who is calling, not what is allowed.

With `jose`:

```js
const issuer = (process.env.FACTORY_PUBLIC_URL ?? 'agent-factory').replace(/\/+$/, '');
const keys = createRemoteJWKSet(new URL('/jwks', process.env.FACTORY_URL), {
  cooldownDuration: 5_000,
  cacheMaxAge: 300_000,
});

async function callingAgent(req) {
  const token = req.headers['x-factory-agent-assertion'];
  if (typeof token !== 'string') return null;
  const { payload } = await jwtVerify(token, keys, {
    issuer,
    audience: `addon:${process.env.ADDON_NAME}`,
    typ: 'factory-addon-agent+jwt',
    algorithms: ['ES256'],
    maxTokenAge: 60,
    clockTolerance: 5,
    requiredClaims: ['sub', 'run_id', 'jti', 'iat', 'exp'],
  });
  return { agentId: payload.sub, runId: payload.run_id }; // jwtVerify throws on any failure: answer 401
}
```

### Refusals

The gatekeeper-egress answers with JSON, `{ "error": "<code>" }`. Nothing reaches the add-on in any of these cases except
the last two.

| Status | `error` | Meaning |
|---|---|---|
| 401 | `invalid_run_token`, `run_not_live` | No valid run token, or the run has ended |
| 403 | `isolated` | The agent is isolated |
| 403 | `addon_not_granted` | No grant for this add-on. The answer is the same whether or not it is installed |
| 403 | `addon_action_not_granted` | The add-on is granted, but not this method and path |
| 403 | `method_override` | The request asks to be treated as another method |
| 403 | `role_not_allowed` | The run works for a person whose role does not reach this route (E12) |
| 400 | `bad_path` | The path is malformed or climbs out of the add-on |
| 400 | `upgrade_not_supported` | The request asks for a WebSocket |
| 413 | `request_too_large` | The body is over the gatekeeper-egress limit |
| 503 | `paused`, `unhealthy`, `ledger_unavailable`, `access_unreadable`, `control_plane_unavailable` | As on every other route |
| 503 | `addon_unavailable` | The add-on is installed but not running |
| 503 | `assertion_unavailable` | The control plane could not sign. The call is never sent without an assertion |
| 502 | `upstream_unreachable` | The add-on did not answer, or its answer broke off |
| 504 | `upstream_timeout` | The add-on took too long |

An add-on answers `401 agent_assertion_invalid` when the assertion fails, and `403` with its own code when the agent is
known but not allowed. The gatekeeper-egress passes both back unchanged.

### The ledger

Each call from an identified run writes one row, allowed or refused. A held call also writes the usual approval rows:

| Field | Value |
|---|---|
| `agentId`, `runId`, `actor` | The agent, the run, `run:<agent id>` |
| `route` | `addon:<name>` |
| `action` | `EGRESS`, or `EGRESS_DENIED_<CODE>` |
| `method`, `pathShape` | The method and the granted path pattern (`/api/products/{id}/epic-reviews`). For a refused action, the path with its variable parts removed |
| `status` | The add-on's status, when it answered |
| `reason` | Why there is no complete answer: `upstream_timeout`, `upstream_unreachable` or `caller_left` |
| `assertionId` | The assertion's `jti`, when one was issued |

A row never holds the assertion, a query string, a header or a body. A `401` from an add-on is recorded as `EGRESS` with its
status, not as `RUNTIME_AUTH_FAILURE`, because no stored credential failed.

### Run tokens and assertions never stand in for each other

The same factory key can sign run tokens, assertions and people's access tokens, so a valid signature alone proves nothing.
Every verifier checks both `typ` and `aud`, and each check must be enough on its own. The tests prove it:

| Presented | To | Result |
|---|---|---|
| A run token, ES256 or HS256 | An add-on, as an assertion | Refused |
| An assertion | The gatekeeper-egress, in each place it reads a run token | Refused |
| An assertion | The control plane, as a run token or a person's access token | Refused |
| A person's access token | An add-on, as an assertion | Refused |
| An assertion for one add-on | Another add-on | Refused |
| A token with the right `typ` and wrong `aud`, and the reverse | Each verifier above | Refused |

### Where it runs

| Landing zone | What lets the gatekeeper-egress reach an add-on |
|---|---|
| compose | The gatekeeper-egress joins the add-on network. Agents do not |
| AWS | A rule from the gatekeeper-egress security group to the add-on group, on the add-on ports. No rule for agents |
| GCP | Not available until the GCP add-on host exists (TSK-517). A grant there is refused with `422 addon_not_installed` |
