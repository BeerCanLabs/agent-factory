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
3. It requests or reuses the TLS certificate and validates it over DNS.
4. It runs `terraform plan` against the published module at the published image digests, plus a DNS change plan. The plan fails if any stateful resource would be destroyed or replaced.
5. On confirmation it applies, upserts the endpoint records idempotently, waits for ECS to settle, and then runs the conformance and data-preservation checks.

`factory teardown` never deletes stateful data. To delete data, pass `--destroy-data` and type `destroy <id> data` when asked.

## Self-update
`factory update` reads a minisign-signed `releases.json` (see `@beercanlabs/factory-release-feed`):
- It checks at launch at most once every 24h. `--check` forces a check.
- Packages are downloaded over HTTPS only and must pass both a sha256 check and a signature check.
- Updates are staged in `~/.local/share/beercanlabs-factory/versions/<v>`, and `current` is switched atomically. The previous version is kept for `factory update --rollback`.
- The config store is only backed up and migrated, never otherwise modified. Infrastructure is never redeployed.
