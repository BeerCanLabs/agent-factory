# GCP Landing Zone — Agent Factory

Implements the native PaaS orchestrator pattern on Google Cloud Platform.
Equivalent in architecture to `landing-zones/aws/` but using GCP-native services.

## Service Mapping (AWS → GCP)

| AWS Service | GCP Service | Purpose |
|---|---|---|
| ECR (`dynamic_agents` repo) | **Artifact Registry** repository | Stores PaaS-built agent images |
| CodeBuild project | **Cloud Build** inline + Artifact Registry | Builds Docker images dynamically |
| ECS Fargate Task Definition | **Cloud Run Job** | Agent compute unit, scale to 0 |
| IAM Role (task + exec) | **Service Account** (single SA) | Per-agent zero-trust identity |
| Secrets Manager | **Secret Manager** | Runtime secrets |
| S3 (mind bucket) | **Cloud Storage** (mind bucket) | Agent working memory |
| S3 (ledger WORM, Object Lock) | **Cloud Storage** with retention policy | Immutable ledger checkpoints |
| ECS Cluster + ALB | **Cloud Run** Services | Control plane, gatekeeper-egress, gatekeeper-ingress |
| EventBridge | Cloud Audit Logs / Pub/Sub | (Future) Event routing |

## Composable install options

`landing-zones/gcp` is one installation. Every resource is driven by independent variables. Starter, Standard, and Enterprise are installer presets (bulk option selections), not separate Terraform code paths.

Defaults keep today's no-tier shape: load balancer and Cloud Armor on, warm console (`console_min_instances = 1`), dual-homed `e2-small` gatekeeper-egress, Cloudflare tunnel off.

| Knob | No-tier default | Example Starter preset | Example Standard preset | Example Enterprise preset |
|---|---|---|---|---|
| `enable_load_balancer` | `true` | `false` | `true` | `true` |
| `enable_cloud_armor` | `true` | `false` | `true` | `true` |
| `console_min_instances` | `1` | `1` | `0` | `1` |
| `ingress_cpu_idle` | `false` | `true` | `true` | `false` |
| `log_retention_days` | `30` | `30` | `30` | longer (for example `365`) |
| `egress_mode` | `dual_homed` | `dual_homed` | `dual_homed` | `nat` |
| `gatekeeper_egress_machine_type` | `e2-small` | `e2-small` | `e2-small` | `e2-medium` |
| `ledger_retention_days` | `365` | `365` | `365` | longer (for example `730`) |

WAF is optional at any combination of those knobs:

- `cloud_native`: `enable_cloud_armor = true` with `enable_load_balancer = true` (Cloud Armor on the load balancer).
- `cloudflare`: `enable_cloudflare_tunnel = true` (Cloudflare Free Tunnel + WAF). The adopter hands the installer their Cloudflare Tunnel token. The installer writes that token into GCP Secret Manager and passes `cloudflare_tunnel_token_secret_name` to Terraform. Terraform never takes the token in tfvars. `cloudflared` runs as a sidecar on `gatekeeper-ingress` and reads the secret.

The two WAF choices are independent. Cloud Armor can be on with the small-VM / dual-homed preset; the Cloudflare tunnel can be on with or without Cloud Armor and the load balancer.

`terraform test` in `landing-zones/gcp` plans these shapes with mocked providers.

When the load balancer is off, `load_balancer_ip` and `dns_records` are empty. `control_plane_url`, `console_url`, `gatekeeper_ingress_url`, `public_origin_urls`, and `cloudflare_tunnel_token_secret_name` remain available for a later live apply. This landing zone does not create the tunnel token; the installer writes the adopter-supplied token into Secret Manager and passes the secret name.

## Who may reach the load balancer (`ingress_mode`)

A deployment choice with no default: set `ingress_mode` in your tfvars or install answers.

| Mode | Cloud Armor admits | Tradeoff |
|---|---|---|
| `cloudflare` | Only Cloudflare's published IPv4 ranges, listed in `ingress_cidrs` | Nobody can bypass Cloudflare's WAF and rate limits by calling the origin directly. Needs the zone proxied through Cloudflare, and the list has to be refreshed when Cloudflare changes its ranges. |
| `cidrs` | Only the ranges you list in `ingress_cidrs` | You own the allowlist. |
| `open` | Any source (`ingress_cidrs` must be empty) | Works with any DNS provider and no proxy. The origin is reachable from the whole internet; the Host allowlist, the fixed 404 and sign-in still apply, but there is no CDN or WAF in front. |

A `/0` is never accepted in `ingress_cidrs`; `open` is the only way to allow any source.

## Terraform Files

| File | Purpose |
|---|---|
| `main.tf` | Provider config, backend (GCS), API enablement |
| `variables.tf` | All input variables |
| `artifact_registry.tf` | Artifact Registry repo for dynamic agent images |
| `cloudbuild.tf` | Cloud Build SA + IAM + template trigger |
| `iam.tf` | Service Accounts for all components |
| `cloud_run.tf` | Cloud Run Services (CP, GW, DM) + Jobs (agents) |
| `storage.tf` | Mind, ledger WORM, state, configuration (with skill packages) and add-on data buckets |
| `perimeter.tf` | Optional service perimeter and the agents' private route to the control plane |
| `lb.tf` | External load balancer and Cloud Armor (`enable_load_balancer`, `enable_cloud_armor`) |
| `tests/` | Mock-provider `terraform test` plans, including composable install options |

## PaaS Deploy Flow

When a user hits `POST /api/v1/registry/agents/<id>/deploy` with `provider: "gcp"`:

1. **Provision SA** — `gcp/iam.ts` creates a dedicated Service Account in the agent identity project, scoped to the agent's mind prefix and required secrets.
2. **Cloud Build** — `gcp/cloudbuild.ts` submits an inline build to Cloud Build; it clones the Git repo, runs `docker build`, and pushes to Artifact Registry.
3. **Register Job** — `gcp/cloudrun.ts` creates a Cloud Run Job (idempotent) using the new image and the agent's SA.
4. **Wake** — The Cloud Run runtime invokes the Job on-demand when the agent is started.

## First Deploy

```bash
# 1. Bootstrap: create the Terraform state bucket
gcloud storage buckets create gs://your-project-tf-state --project=your-project

# 2. Init
terraform init \
  -backend-config="bucket=your-project-tf-state" \
  -backend-config="prefix=agent-factory"

# 3. Plan (images not set yet — services will be created when images are ready)
terraform plan -var="project_id=your-project" -var="agent_identity_project_id=your-agents-project"

# 4. Apply
terraform apply -var="project_id=your-project" -var="agent_identity_project_id=your-agents-project"
```

## Tiers

Google Cloud offers **Standard** and **Enterprise**. Starter, the Cloudflare tunnel and an install without the load balancer are refused: the load balancer with Cloud Armor is the only way in.

| Setting | Standard | Enterprise |
|---|---|---|
| Internet egress | Dual-homed gatekeeper-egress | Cloud NAT on the egress subnet |
| gatekeeper-egress VM | `e2-small` | `e2-medium` |
| Ledger retention | 365 days | 730 days |
| Cloud Logging retention | 30 days | 365 days |

The control plane and gatekeeper-ingress are billed for CPU all the time because they work between requests. The console is billed for CPU only while it serves one.

## Ledger retention lock

`lock_ledger_retention = true` (in the record: `gcp.lock_ledger_retention` with `gcp.acknowledge_permanent_ledger_lock`) makes the ledger bucket's retention permanent. **Nobody can undo it**, and the project cannot be deleted until every ledger object has aged out. It is off unless you choose it.

## Agent identity project

The control plane creates one service account per agent. It creates them in `agent_identity_project_id`, a project that holds nothing else, so its rights over accounts reach only agents. The installer creates the project (`<project-id>-agents` unless `gcp.agent_identity_project_id` names another).

An organization policy administrator must allow that project's accounts to be used from the factory's project. Google blocks this by default:

```sh
gcloud resource-manager org-policies disable-enforce iam.disableCrossProjectServiceAccountUsage --project=<agent-identity-project>
```

The project's default service accounts must hold no role such as Editor.

## Private systems

Agents reach private systems only through gatekeeper-egress, and only those you name in `gatekeeper_private_hosts` (in the record: `gcp.gatekeeper_private_hosts`), for example `["crm.corp.example.com", "db.corp.example.com:8443"]`. The list is empty by default and every other private address is refused.

An action at a connected system that the agent does not declare, or no admin has approved, is refused. To record such actions and still send them, set `enforce_declared_actions = false` (in the record: `gcp.enforce_declared_actions`).

## Service perimeter (prerequisite for full agent isolation)

Google-hosted services share address ranges, so a firewall alone cannot tell this factory's services from anyone else's. A VPC Service Controls perimeter can. It needs a Google Cloud **organization** and an Access Context Manager policy, so it is off by default and the installer warns while it is.

```json
"gcp": { "perimeter": { "access_policy_id": "<number>", "mode": "dry_run", "operators": ["user:you@example.com"] } }
```

1. Start with `dry_run`: violations are logged and nothing is blocked.
2. List in `operators` everyone and every pipeline that installs the factory from outside, or they lose access.
3. Switch to `enforced` when the log is clean.

With a perimeter, agents use a private load balancer to reach the control plane, which adds its own monthly charge.

> [!WARNING]
> The agent identity project and the perimeter have been planned against a mocked provider only, never run in a live project. Prove both in a test project first.

## Required APIs

Enabled automatically by `main.tf`:
- `run.googleapis.com`
- `cloudbuild.googleapis.com`
- `artifactregistry.googleapis.com`
- `secretmanager.googleapis.com`
- `storage.googleapis.com`
- `iam.googleapis.com`
- `logging.googleapis.com`

## Control Plane Environment Variables (set by Terraform outputs)

| Variable | Source | Purpose |
|---|---|---|
| `FACTORY_RUNTIME` | `"cloudrun"` | Runtime mode selector |
| `FACTORY_GCP_PROJECT` | `var.project_id` | GCP Project ID |
| `FACTORY_GCP_REGION` | `var.region` | GCP Region |
| `FACTORY_ARTIFACT_REGISTRY` | AR repo URI | Image push/pull target |
| `FACTORY_CLOUDBUILD_TRIGGER` | trigger ID | Reference for Cloud Build |
| `FACTORY_GCP_JOBS` | comma-map | Static agent-id:job-name map |
| `MEMORY_STORE_URI` | GCS URI | Agent mind bucket URI |
| `FACTORY_LEDGER_WORM_URI` | GCS URI | Ledger WORM checkpoint URI |

## Secrets (Set in Secret Manager before first apply)

```
factory-token               # Control plane bearer token
factory-as-signing-key      # P-256 private key: signs sign-in and run tokens; the control plane alone reads it
factory-callback-signing-key # Callback HMAC key
gatekeeper-ingress-token               # gatekeeper-ingress ↔ Control plane token
gatekeeper-ingress-operator-token      # gatekeeper-ingress operator token
factory-tokens              # Multi-token map; the gatekeeper-ingress entry must carry roles ["operator", "gatekeeper-ingress"] (TSK-111), or Discord wakes that name an author get 403
gatekeeper-egress-token               # gatekeeper-egress bearer token
```

> [!NOTE]
> gatekeeper-ingress deploys **sleeping** — no Discord bot token is required at `terraform apply`. Add `DISCORD_BOT_TOKEN` to Secret Manager and set `discord_secret_name` variable to go live.

### Gatekeeper service keys

The installer creates `FACTORY_GATEKEEPER_EGRESS_TOKEN` and `GATEKEEPER_INGRESS_OPERATOR_TOKEN` as machine keys (`fk_` plus 43 characters). The control plane registers their SHA-256 at start (`FACTORY_SEED_KEY_GATEKEEPER_EGRESS` / `_INGRESS`, same secrets), which is what lets the egress VM and gatekeeper-ingress sign in. A key from an earlier install (no `key-format=fk` label) is re-issued by the next `install` or `upgrade` with a new secret version (the old value is never read), and the egress VM, which reads its key once at boot, is restarted (stop and start) after the apply when the key is newer than its last start.

## Zero-Trust Network Perimeter & Egress Architecture

Equivalent to the AWS security boundary, GCP isolates agent cartridges from direct internet access:
- **`factory-vpc` Network:** Configured with two distinct subnets:
  - `services` (`10.0.1.0/24`): Hosts Control Plane, gatekeeper-egress, and gatekeeper-ingress with Cloud NAT enabled for outbound provider communication.
  - `agents` (`10.0.2.0/24`): Hosts all cartridge Cloud Run Jobs with **Zero Cloud NAT** and `egress = "ALL_TRAFFIC"`.
- **Egress Dropped at Perimeter:** Cartridge containers cannot reach `0.0.0.0/0` directly; any raw outbound connection to public internet is dropped by GCP routing. Google-hosted services are limited to this factory's only with the service perimeter above.
- **Base URL Reverse Proxy & Credential Injection:**
  The Factory gatekeeper-egress sits in the `services` subnet and acts as an internal HTTP reverse proxy (`INGRESS_TRAFFIC_INTERNAL_ONLY`).
  Agent jobs receive environment variables pointing to the gatekeeper-egress:
  - `DISCORD_BASE_URL` (`https://<gatekeeper-egress-internal-uri>/discord`)
  - `OPENAI_BASE_URL` (`https://<gatekeeper-egress-internal-uri>/v1`)
  - `ANTHROPIC_BASE_URL` (`https://<gatekeeper-egress-internal-uri>/anthropic`)
  Agents authenticate requests to the gatekeeper-egress using short-lived `FACTORY_RUN_TOKEN`. The gatekeeper-egress validates policy, strips the run token, resolves `{agent}_DISCORD_BOT_TOKEN` or provider API keys from Secret Manager, and forwards to the upstream service.

## Zero-Trust IAM Model

- **Control plane SA**: runs and registers Cloud Run Jobs, triggers Cloud Build, and administers accounts only in the agent identity project. It acts only as the agent, builder and skill-checker accounts, and reads billing as the Accountant.
  - It creates and writes any factory secret, provider keys included, but cannot read or grant `*_API_KEY` or `*_DISCORD_BOT_TOKEN`: those are the egress's. Do not give an agent's own secret such a name.
- **Add-on SAs**: one per add-on, created by the control plane in the agent identity project. Each may use its own folder (`addons/<name>/`) of the add-on bucket and holds no other grant. An add-on can reach the factory API and nothing else, and only the console, the control plane and, for an agent an admin granted it, the gatekeeper-egress may call it. Not proven on a live factory yet.
- **Builder and skill-checker SAs**: read the `skill-packages/` folder of the config bucket, and nothing else that holds factory or agent data. If you set `FACTORY_SKILL_PACKAGES_URI` to a bucket of your own, grant both accounts `roles/storage.objectViewer` on it.
- **gatekeeper-egress SA**: reads ONLY provider API-key secrets (Anthropic, OpenAI, etc.) and Discord bot tokens (`DISCORD_BOT_TOKEN`). Cannot read factory tokens. Holds `roles/aiplatform.user`, so **Set up Google Vertex AI** on first login lists and calls Gemini (and Claude on Vertex, once enabled in Model Garden) with no API key; see [docs/guides/cloud-model-providers.md](../../docs/guides/cloud-model-providers.md).
- **gatekeeper-ingress SA**: reads ONLY Discord bot tokens: each agent's own (`*_DISCORD_BOT_TOKEN`) and the shared one when `discord_secret_name` is set.
- **Agent SAs** (one per agent): reads/writes ONLY their own `<agentId>/` prefix in the mind bucket. Reads only their declared `requires` secrets.

## Registering a GCP Agent via API

```bash
# Register
curl -X POST https://your-cp-url/api/v1/registry/agents \
  -H "Authorization: Bearer $FACTORY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "my-agent",
    "role": "Specialist",
    "repo": "https://github.com/org/my-agent",
    "secrets": ["MY_AGENT_WEBHOOK_SECRET"],
    "provider": "gcp"
  }'

# Deploy (triggers Cloud Build → Artifact Registry → Cloud Run Job)
curl -X POST https://your-cp-url/api/v1/registry/agents/<agentId>/deploy \
  -H "Authorization: Bearer $FACTORY_TOKEN"
```

## Installing from your own machine (private-network design)

The installer GCP provider (`installer/provider.mjs`) runs locally as you. It reads the deployment record from
`~/.config/beercanlabs-factory/deployments/<id>.json`. That file is chmod 600 and kept outside git. It holds no
secret values, only `sm://` references. Start from `installer/deployment.example.json`.

```sh
gcloud auth login && gcloud auth application-default login     # once
# Headless host (CI, a remote box): instead of ADC, export GOOGLE_OAUTH_ACCESS_TOKEN="$(gcloud auth print-access-token)" (about 1 hour; re-export for long runs).
node landing-zones/gcp/installer/provider.mjs validate --deployment <id>
node landing-zones/gcp/installer/provider.mjs plan     --deployment <id>   # fails if any stateful resource would be deleted/replaced
node landing-zones/gcp/installer/provider.mjs apply    --deployment <id> --yes
```

The provider does the following:
- creates the project and links billing (when `create_project` is set),
- enables APIs and creates the versioned state bucket,
- generates the five platform tokens and the signing key into Secret Manager without displaying them,
- mirrors release images into the `platform` Artifact Registry repo **by digest**,
- then plans and applies.

`terraform output dns_records` lists the A and CNAME records to add. `egress_mode` is `dual_homed` (the default), `nat`, or `none`. `none` requires `acknowledge_no_egress: true`.
