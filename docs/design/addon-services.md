# Add-on services

Intent: DESIGN_AUTHORITY.md §6.20 (AS1 to AS6), Dale's decisions on 2026-12-22 and 2026-12-27. Gaps: GAP-423; GAP-540 for
AS6. Tasks: TSK-514 to TSK-518; TSK-710 and TSK-711 for AS6.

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
