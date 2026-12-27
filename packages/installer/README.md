# @beercanlabs/factory-installer

Deploys and maintains an Agent Factory from an operator's own machine. It runs as
`factory` subcommands: `install`, `plan`, `upgrade`, `status`, `teardown`, `images`,
`config set|get|sync`, and `update`.

## Prerequisites
- Node 22 or later
- AWS CLI v2. Version 2.32 or later is needed for `aws login`; SSO or a named profile also works.
- `gcloud` for GCP deployments.
- Terraform 1.10 or later. If it is missing, the installer downloads the pinned version (1.10.5) and checks it against SHA256SUMS.
- When the Cloudflare tunnel is enabled: the Cloudflare Tunnel token, **and** a Cloudflare API token with **Account.Cloudflare Tunnel Edit**. A Zone DNS Edit token is not enough. Set `CLOUDFLARE_API_TOKEN` (or `FACTORY_DNS_TOKEN` only if that token also has Tunnel Edit). The installer checks this token **before** it applies infrastructure, and stores only a reference.

## Config store
- Each deployment's record is kept at `~/.config/beercanlabs-factory/deployments/<id>.json`, mode 0600, outside any git checkout.
- `factory config sync --deployment <id>` mirrors the record to SSM under `/factory/<id>/installer/*`.
- Secrets are stored only as references: `aws-secretsmanager:<arn>`, `keychain:<service>/<account>`, or `env:<NAME>`. On Linux the installer uses `secret-tool` when it is installed and the Secret Service answers. A headless host without `secret-tool`, or without a working secret service, stores and reads those installer secrets in the adopter's cloud secret store.
- The schema is in `schema/deployment.schema.json`.

## Flow
1. `factory install`, interactive or with a machine-generated `--answers file.json --yes` payload, gathers:
   - a plain-English installation name, then the cloud (`AWS` or `GCP`). The installation name becomes the deployment id and, on a new install, the environment used in secret names (`factory/<environment>/...`) and the ECS cluster (`factory-<environment>`). A saved record keeps the environment it already has.
   - an install tier (`starter`, `standard`, `enterprise`) as a t-shirt-size preset of defaults, with the monthly estimate for the chosen cloud on each line. Interactive installs default to Starter on AWS. Google Cloud offers `standard` and `enterprise` only. Omitting `tier` in `--answers` keeps today's landing-zone defaults. Every preset option stays independently overridable. The monthly figure is a low-traffic infrastructure estimate, not a quote, and comes from the same cost model as `beercanlabs.ai/infrastructure`.
   - on Google Cloud, no WAF question: traffic always enters through the load balancer with Cloud Armor, and there is no Cloudflare tunnel. On AWS, WAF is optional at every tier. Interactive installs default `Enable WAF?` to Yes and the WAF provider to Cloudflare Free (`cloudflare`). The adopter can still choose No, or choose `cloud_native` (AWS WAF). If enabled, the WAF provider is `cloudflare` (`Tunnel + basic WAF · $0/mo`) or `cloud_native`. Enterprise may keep `cloud_native` alongside Cloudflare. Non-interactive `--answers` that omit `waf_provider` and `cloudflare_free_edge` keep the tier preset defaults (`schema_version` 1).
   - when the WAF provider is Cloudflare, the Cloudflare Tunnel token from https://one.dash.cloudflare.com/ (Networks → Tunnels → Create a tunnel). The installer writes that token to AWS Secrets Manager or GCP Secret Manager and keeps only the secret reference. The token is never written to `terraform.tfvars` or the deployment record. Non-interactive installs pass `FACTORY_CLOUDFLARE_TUNNEL_TOKEN` or a secret reference. `--plan-only` can skip the token. Before apply, the installer also needs a Cloudflare API token with Account.Cloudflare Tunnel Edit so it can write the tunnel's public hostname routes (factory, auth, and api to `console.factory.internal:3000`). A saved DNS token created with Zone DNS Edit only is checked and refused if it cannot edit tunnels. Non-interactive installs pass `CLOUDFLARE_API_TOKEN`, or `FACTORY_DNS_TOKEN` when that token has Tunnel Edit. If no usable token is available, install and upgrade stop before applying.
   - on GCP, a project picker from `gcloud` when you are signed in, or a typed project ID. `--plan-only` can preview with a placeholder project. `--plan-only` never opens `gcloud auth login` or `gcloud auth application-default login`; if Google sign-in is missing it says a real install will need it and continues the dry run.
   - the base domain and endpoint names. It proposes `api.`, `auth.` and `factory.` on the base domain, shows that summary, and asks once whether to keep those defaults. Extra 3D or 2D consoles are added later from the web console. A name outside the base domain is accepted only if the DNS provider controls that zone.
   - ingress lockdown is derived from the WAF choice. `cidrs` remains an `--answers` / record option.
   - the admin email
   - before provisioning, a compact cost screen with one action menu: Continue, Customize options (cloud-aware), Show technical details, or Cancel. Choosing Continue confirms the estimate.
2. It detects the DNS provider from the NS records (Cloudflare, Route 53 or Cloud DNS) and stores the DNS admin token in the OS keychain or the cloud secret store. The token is never printed and never written to git.
3. It requests or reuses the TLS certificate and validates it over DNS. The request covers the sign-in and api hosts, plus the console host when the installer routes it (a `console_hostname` not already in `extra_public_hostnames`), which also gets a load-balancer rule and a DNS record. With no certificate ARN (left blank, or any non-interactive run), the installer requests one; `--plan-only` and `factory plan` only say they would and plan with a stand-in ARN.
4. It runs `terraform plan` against the published module at the published image digests, plus a DNS change plan. The plan fails if any stateful resource would be destroyed or replaced. When `--answers` does not name a release and the CLI is not running from a factory checkout, the installer selects the latest published factory release, including a prerelease, and verifies its signed `release-manifest.json` before downloading the landing-zone module.
5. On confirmation it applies, upserts the endpoint records idempotently, waits for ECS to settle, and then runs the conformance and data-preservation checks.
6. On a fresh install it then issues the first-run setup code and prints where to finish setup (below), and `factory status` reports the endpoints, whether they answer, the egress mode and whether setup is finished.

## Images: private ECR only
The factory's tasks have no route to the internet (no NAT gateway or internet gateway is added for them), so they can never pull from `public.ecr.aws`. A release names its images by digest at `public.ecr.aws/<alias>/...`; before an install or upgrade applies anything, the installer copies them into your own private ECR and gives Terraform only the private URIs:

1. It creates the private repositories it needs (`factory-control-plane`, `-gatekeeper-egress`, `-gatekeeper-ingress`, `-console`, `-agent-runtime`, `-otel-collector`; the landing zone owns them) and imports any that exist but are not in the state yet, so the apply does not fail on "already exists".
2. It copies each image registry to registry with `crane`, **by digest**, so the manifest and its digest are unchanged and the release's pins stay valid. The agent runtime is pinned by commit tag (RT1) and the OTel collector sidecar by version tag; both are copied the same way and the digest is read back after the copy.
3. It is idempotent: an image already in ECR with the same digest is skipped, and a failed copy applies nothing. ECR credentials go into a throwaway Docker config that is deleted afterwards.
4. Task definitions then reference `<account>.dkr.ecr.<region>.amazonaws.com/factory-...@sha256:...` only. They are pulled over the VPC's `ecr.api` and `ecr.dkr` interface endpoints and the S3 gateway endpoints, which every tier has. `factory status` checks that those endpoints exist and that agent subnets have no default route. Factory containers still pull from the private registry. The Cloudflare tunnel sidecar may use `cloudflare/cloudflared`. A tunnel install with no public load balancer is not asked for one.

**Where the copy runs: the installer host.** `crane` is one static binary and needs no Docker daemon, so it works on an operator laptop without Docker; the installer uses `crane` from PATH or downloads the pinned release and checks it against a pinned sha256. A CodeBuild copy in your account would need a project, a role and Docker there before the first install. The cost is that the images move through the operator's connection once per release. `factory plan` and `--plan-only` copy nothing and create nothing; they print what would be copied.

`images.agents.<id>.image` entries are not mirrored yet; keep them in your private registry.

## Gatekeeper service keys
The gatekeepers sign in to the control plane with `service:gatekeeper-ingress` and `service:gatekeeper-egress` machine keys, read from `factory/<env>/FACTORY_KEY_GATEKEEPER_INGRESS` and `_EGRESS`. The installer decides once who owns them and records it as `aws.service_keys`:
- `existing`: both secrets exist (a deployment that went through the S8 import). The landing zone looks them up by name; nothing about them changes and no new variable is passed.
- `installer`: neither exists (a fresh install). Before the apply, the installer creates both with a random `fk_` value handed to the AWS CLI through a private 0600 temp file that is removed right after the call (never argv, a log, the record or Terraform state; the landing zone never creates secrets, K5) and records their ARNs under `secrets.FACTORY_KEY_*`. The landing zone gets `service_key_secret_arns` and `seed_service_keys = true`, so the control plane receives the keys as `FACTORY_SEED_KEY_*` and at startup registers each one's SHA-256 if its key store does not hold it yet. Restarts are a no-op, and a revoked seeded key is never brought back. An existing secret is never overwritten.

`--plan-only` and `factory plan` create nothing: before the secrets exist they plan with stand-in ARNs. Only one of the two existing is an error.

## Platform keys
On AWS the installer also makes the platform's own keys (`factory/<env>/FACTORY_TOKEN`, `GATEKEEPER_INGRESS_TOKEN`, `FACTORY_RUN_TOKEN_KEY`, `FACTORY_CALLBACK_SIGNING_KEY`, `FACTORY_AS_SIGNING_KEY`, `ECHO_WEBHOOK_SECRET`) before the apply, the same way as the service keys, and passes only their ARNs. An existing key is never changed by an install or upgrade. Rotation is a separate command: see "Platform keys" in `landing-zones/aws/README.md`.

## First admin
A fresh deployment has no one who can sign in. `factory install` therefore issues a **setup code**, and the owner finishes setup in the browser (docs/design/first-run-setup.md). No admin email or sign-in provider is needed in the record.

1. **The setup code (#939).** After the apply, the installer mints a one-time setup code: 20 Crockford base-32 characters, `XXXXX-XXXXX-XXXXX-XXXXX`.
   - It writes the code to the factory's own secret store as `SETUP_CODE` (AWS `factory/<environment>/SETUP_CODE`, GCP `factory-<environment>-SETUP_CODE`).
   - It writes the digest record as `SETUP_CODE_DIGEST` (`{v, sha256, expiresAt, issuedAt, issueId}`).
   - The code expires after 24 hours by default (`identity.setup_code_ttl_hours`, 1–168).
   - The installer never prints the code. It prints only the command that reads it, `factory setup code --deployment <id>`, or the equivalent `aws secretsmanager get-secret-value` / `gcloud secrets versions access` line. So only someone with the account's cloud credentials can read it.
   - The deployment record keeps the digest, expiry and issue id, never the code.
   - `factory setup reissue --deployment <id> [--ttl-hours N]` replaces the code. The old one stops working within 30 seconds, with no redeploy.
   - Re-running `install` keeps a code that is still valid.
   - A factory whose setup is already locked gets no code.
2. **The setup page (#940–#942).** The installer prints the console URL. Before setup locks, the console shows a welcome page at `/` and `/setup`. There, the owner:
   1. enters the code, which burns it and starts a 30-minute setup session (at most 2 hours);
   2. picks one sign-in provider (Google, Microsoft Entra ID, Cloudflare Access or OIDC) and the first admin's email, and pastes every shown redirect URI into the provider's OAuth client (factory host and auth host when both are used). The client secret goes to the factory secret store as `IDP_<KIND>_CLIENT_SECRET`;
   3. clicks **Test sign-in** and signs in as that admin. When the provider returns that verified email, the provider goes live, that person becomes a fleet admin and is signed in, and setup locks. A different account is reported back on the page, and nothing changes.
3. **Recovery.** Once setup is locked, `/setup` reopens only for a code issued after the lock (`factory setup reissue`). It adds a provider and admin; nobody is removed.

**IAM.**
- AWS: the control plane, agents and gatekeeper are denied reading `SETUP_CODE`, and the control plane cannot write either secret.
- GCP: the control plane's Secret Manager admin role carries an IAM condition that excludes both setup secrets. A separate accessor binding lets it read `SETUP_CODE_DIGEST` only.

`factory status` shows whether setup is finished. It records the lock when it sees one.

**Older deployments.** A deployment from before #942 may carry a task-environment bootstrap token (#865). That token still works once at `POST /api/v1/setup/bootstrap`; the route takes no setup code. `--skip-first-admin` issues no code. Recovery without any code is the cloud-credentials path in `docs/runbooks/lockout-recovery.md`.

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
