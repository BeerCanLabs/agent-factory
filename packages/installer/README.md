# @beercanlabs/factory-installer

Deploys and maintains an Agent Factory from an operator's own machine. It runs as
`factory` subcommands: `install`, `plan`, `upgrade`, `status`, `teardown`, `images`,
`config set|get|sync`, and `update`.

## Prerequisites
- Node 22 or later
- AWS CLI v2. Version 2.32 or later is needed for `aws login`; SSO or a named profile also works.
- `gcloud` for GCP deployments.
- Terraform 1.10 or later. If it is missing, the installer downloads the pinned version (1.10.5) and checks it against SHA256SUMS.

## Config store
- Each deployment's record is kept at `~/.config/beercanlabs-factory/deployments/<id>.json`, mode 0600, outside any git checkout.
- `factory config sync --deployment <id>` mirrors the record to SSM under `/factory/<id>/installer/*`.
- Secrets are stored only as references: `aws-secretsmanager:<arn>`, `keychain:<service>/<account>`, or `env:<NAME>`.
- The schema is in `schema/deployment.schema.json`.

## Flow
1. `factory install`, interactive or with `--answers file.json --yes`, gathers:
   - cloud identity
   - the base domain and endpoint names. It proposes `api.`, `auth.` and `factory.` (or `garrison.`) on the base domain. You can rename any of them to a full FQDN, but a name outside the base domain is accepted only if the DNS provider controls that zone.
   - the egress mode
   - the admin email
2. It detects the DNS provider from the NS records (Cloudflare, Route 53 or Cloud DNS) and stores the DNS admin token in the OS keychain or the cloud secret store. The token is never printed and never written to git.
3. It requests or reuses the TLS certificate and validates it over DNS. The request covers the sign-in and api hosts, plus the console host when the installer routes it (a `console_hostname` not already in `extra_public_hostnames`), which also gets a load-balancer rule and a DNS record. With no certificate ARN (left blank, or any non-interactive run), the installer requests one; `--plan-only` and `factory plan` only say they would and plan with a stand-in ARN.
4. It runs `terraform plan` against the published module at the published image digests, plus a DNS change plan. The plan fails if any stateful resource would be destroyed or replaced.
5. On confirmation it applies, upserts the endpoint records idempotently, waits for ECS to settle, and then runs the conformance and data-preservation checks.
6. On a fresh install it then creates the first admin (below), and `factory status` reports the endpoints, whether they answer, the egress mode and the admin identity.

## Images: private ECR only
The factory's tasks have no route to the internet (no NAT gateway or internet gateway is added for them), so they can never pull from `public.ecr.aws`. A release names its images by digest at `public.ecr.aws/<alias>/...`; before an install or upgrade applies anything, the installer copies them into your own private ECR and gives Terraform only the private URIs:

1. It creates the private repositories it needs (`factory-control-plane`, `-gatekeeper-egress`, `-gatekeeper-ingress`, `-console`, `-agent-runtime`, `-otel-collector`; the landing zone owns them) and imports any that exist but are not in the state yet, so the apply does not fail on "already exists".
2. It copies each image registry to registry with `crane`, **by digest**, so the manifest and its digest are unchanged and the release's pins stay valid. The agent runtime is pinned by commit tag (RT1) and the OTel collector sidecar by version tag; both are copied the same way and the digest is read back after the copy.
3. It is idempotent: an image already in ECR with the same digest is skipped, and a failed copy applies nothing. ECR credentials go into a throwaway Docker config that is deleted afterwards.
4. Task definitions then reference `<account>.dkr.ecr.<region>.amazonaws.com/factory-...@sha256:...` only. They are pulled over the VPC's `ecr.api` and `ecr.dkr` interface endpoints and the S3 gateway endpoints that the landing zone already creates; `factory status` checks that those endpoints exist and that every running task definition's images are in the private registry.

**Where the copy runs: the installer host.** `crane` is one static binary and needs no Docker daemon, so it works on an operator laptop without Docker; the installer uses `crane` from PATH or downloads the pinned release and checks it against a pinned sha256. A CodeBuild copy in your account would need a project, a role and Docker there before the first install. The cost is that the images move through the operator's connection once per release. `factory plan` and `--plan-only` copy nothing and create nothing; they print what would be copied.

`images.agents.<id>.image` entries are not mirrored yet; keep them in your private registry.

## Gatekeeper service keys
The gatekeepers sign in to the control plane with `service:gatekeeper-ingress` and `service:gatekeeper-egress` machine keys, read from `factory/<env>/FACTORY_KEY_GATEKEEPER_INGRESS` and `_EGRESS`. The installer decides once who owns them and records it as `aws.service_keys`:
- `existing`: both secrets exist (a deployment that went through the S8 import). The landing zone looks them up by name; nothing about them changes and no new variable is passed.
- `installer`: neither exists (a fresh install). Before the apply, the installer creates both with a random `fk_` value handed to the AWS CLI through a private 0600 temp file that is removed right after the call (never argv, a log, the record or Terraform state; the landing zone never creates secrets, K5) and records their ARNs under `secrets.FACTORY_KEY_*`. The landing zone gets `service_key_secret_arns` and `seed_service_keys = true`, so the control plane receives the keys as `FACTORY_SEED_KEY_*` and at startup registers each one's SHA-256 if its key store does not hold it yet. Restarts are a no-op, and a revoked seeded key is never brought back. An existing secret is never overwritten.

`--plan-only` and `factory plan` create nothing: before the secrets exist they plan with stand-in ARNs. Only one of the two existing is an error.

## First admin
A fresh deployment has no one who can sign in, so `factory install` creates the first admin without any pre-seeded credential:

1. Before the apply, the installer mints a random one-time **setup code** (#939; 20 Crockford base-32 characters, `XXXXX-XXXXX-XXXXX-XXXXX`). After the apply it writes the code to the factory's own secret store as `SETUP_CODE` (AWS `factory/<environment>/SETUP_CODE`, GCP `factory-<environment>-SETUP_CODE`) and its digest record as `SETUP_CODE_DIGEST` (`{v, sha256, expiresAt, issuedAt, issueId}`). The code expires after 24 hours by default (`identity.setup_code_ttl_hours`, 1-168). The installer never prints the code: it prints only the command that reads it, `factory setup code --deployment <id>` (or the equivalent `aws secretsmanager get-secret-value` / `gcloud secrets versions access` line), so the code is readable only by someone with the account's cloud credentials. The deployment record keeps the digest, expiry and issue id, never the code; `plan` and `--plan-only` never mint one. `factory setup reissue --deployment <id> [--ttl-hours N]` replaces the code (the old one stops working within 30 seconds; no redeploy). On AWS the control plane, agents and gatekeeper are denied reading `SETUP_CODE`, and the control plane cannot write either secret. On GCP the control plane's Secret Manager admin role carries an IAM condition that excludes both setup secrets, and a separate accessor binding lets it read `SETUP_CODE_DIGEST` only; the agents and gatekeeper never had access.
2. After the endpoints answer, it presents the code once to the anonymous `POST /api/v1/setup/bootstrap` with the admin email (and the `identity.idps` providers, which are set only while none is configured). The control plane compares digests in constant time, writes the admin principal and fleet `admin` grant, and burns the code (`BOOTSTRAP_TOKEN_CONSUMED` in the ledger, which survives a restart). It returns no credential.
3. The admin then signs in as themselves at the auth hostname: `factory login --url https://<auth hostname>`. The installer records `identity.first_admin.state: done`, and the next apply removes the digest from the deployment.

The route is `404` when no token is configured, `410` after the expiry, `429` after five wrong tries in 15 minutes, and `409 bootstrap_closed` once any active human admin exists, so a rebuild of an existing deployment is a no-op. If the step fails, the infrastructure is already applied: re-run `factory install --deployment <id>` (it mints a fresh code), or `factory setup reissue`. The install refuses to spend the token when `identity.idps` is empty (#931): the token can set the sign-in providers only once, and nothing later can, so an admin with no provider could never sign in. Add a provider (create the OAuth client first; its redirect URI is `https://<auth host>/api/v1/auth/<provider>/callback`, and the client secret goes in Secrets Manager as `factory/<environment>/<name>`, with `clientSecretRef` naming it), set `identity.idps_later: true` to skip knowingly, or pass `--skip-first-admin`. `--skip-first-admin` leaves the admin to you. Recovery after that, with no admin and no token, is the cloud-credentials path in `docs/runbooks/lockout-recovery.md`.

`factory teardown` never deletes stateful data. To delete data, pass `--destroy-data` and type `destroy <id> data` when asked.

## Who may reach the load balancer
`network.ingress_sources` is a deployment choice that the installer asks for (and an answers file can set): `{ "mode": "cloudflare" | "cidrs" | "open", "cidrs": [...] }`.

| Mode | The load balancer admits | Tradeoff |
|---|---|---|
| `cloudflare` | Only Cloudflare's published IPv4 ranges, fetched from cloudflare.com (the pinned list is the fallback) and pinned in your record | Nobody can bypass Cloudflare's WAF and rate limits by calling the origin directly. Needs the zone proxied through Cloudflare. `factory install --refresh-ingress` refetches the list. |
| `cidrs` | Only the ranges you list | You own the allowlist. |
| `open` | Any source (`cidrs` must be empty) | Works with any DNS provider and no proxy. The origin is reachable from the whole internet; the Host allowlist, the fixed 404 and sign-in still apply, with no CDN or WAF in front. |

The default is `cloudflare` when the DNS provider (detected from NS records) is Cloudflare, otherwise `open`. A `/0` is never accepted in a list. Records that only have the older `network.ingress_cidrs` are read as mode `cidrs`. Both landing zones receive `ingress_mode` and `ingress_cidrs`.

## Self-update
`factory update` reads a minisign-signed `releases.json` (see `@beercanlabs/factory-release-feed`):
- It checks at launch at most once every 24h. `--check` forces a check.
- Packages are downloaded over HTTPS only and must pass both a sha256 check and a signature check.
- Updates are staged in `~/.local/share/beercanlabs-factory/versions/<v>`, and `current` is switched atomically. The previous version is kept for `factory update --rollback`.
- The config store is only backed up and migrated, never otherwise modified. Infrastructure is never redeployed.
