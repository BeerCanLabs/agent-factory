# Add-on services

Intent: DESIGN_AUTHORITY.md §6.20 (AS1 to AS4), Dale's decision on 2026-12-22. Gap: GAP-423. Tasks: TSK-514 to TSK-518.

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
