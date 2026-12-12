# AWS landing zone (ECS Fargate, pattern `orchestrated-tasks`)

This landing zone provisions the reference Agent Factory architecture on AWS ECS Fargate.

## What it builds

| Tier | Subnets | Route out | Runs |
|---|---|---|---|
| Edge | public, one per AZ (`az_count`: 2 or 3, default 2) | IGW | ALB (HTTPS only, :80 redirects), and the egress point (the `dual_homed` host's second interface, or one NAT gateway per AZ in `nat` mode) |
| Service | private, one per AZ | the egress point: `dual_homed` default route via the gatekeeper-egress host, `nat` one default route per AZ to its own NAT gateway, `none` no route | control plane (1 task, the single ledger writer), gatekeeper-egress, gatekeeper-ingress, console (`console_count`) |
| Agents | private, one per AZ | **none** — no NAT, no IGW | one Fargate task per run, started by the control plane |

- **Agents' reachable set** is the control plane (`control-plane.factory.internal:8088`), the gatekeeper-egress (`gatekeeper-egress.factory.internal:8081`), the VPC interface endpoints listed in [Interface endpoints and their cost](#interface-endpoints-and-their-cost), and the S3 gateway endpoint (mind bucket and ECR layers only). Of the agents' S3 endpoint policy, only the mind-bucket statement (`AgentMindOnly`) is locked to this account (`aws:PrincipalAccount`). The ECR image-layers statement (`EcrImageLayers`) is not account-conditioned, and the services subnets' S3 and DynamoDB gateway endpoints carry no policy. The interface endpoint policies are not yet (GAP-264), so they do not stop another account's credentials from using them.
- **IAM:** each agent gets its own task role limited to `s3://<mind>/<agent-id>/*`. The control plane can `RunTask` only `factory-prod-agent-*` definitions in this cluster and is explicitly denied provider keys. Only the gatekeeper-egress role can read provider keys.
- **Ledger:** EFS (encrypted, uid-1000 access point) holds the hot chain. Checkpoints ship to an S3 bucket with **Object Lock in COMPLIANCE mode** (`ledger_retention_days`). The control plane deploys stop-before-start, so the chain never has two writers.
- **Metrics:** an ADOT collector next to the control plane and gatekeeper-egress turns OTLP into CloudWatch metrics.
- **Secrets:** Terraform generates every factory credential (one per caller→callee edge). Provider keys (`provider_secret_names`) are created empty for you to fill.

### Security Groups & Traffic Matrix (`network.tf`)

Security group rules implement the canonical traffic matrix (`../PATTERNS.md`):

| Ingress Rule (`local.ingress`) | Destination SG | Port | Source SG / CIDR | Purpose |
|---|---|---|---|---|
| `cp_from_alb` | `control_plane` | 8088 | `alb` | API & MCP tools via ALB |
| `garrison_from_alb` | `control_plane` | 3000 | `alb` | Garrison Web UI via ALB |
| `garrison_from_cp` | `control_plane` | 3000 | `control_plane` | Garrison 3D proxy from console (`factory.<domain>/garrison`) |
| `cp_from_cp` | `control_plane` | 8088 | `control_plane` | Garrison/internal proxy loopback |
| `cp_from_ag` | `control_plane` | 8088 | `agents` | Agent input/result/heartbeat/mailbox |
| `cp_from_gw` | `control_plane` | 8088 | `gatekeeper_egress` | Run context, ledger sync, connection tokens, catalog sync |
| `cp_from_dm` | `control_plane` | 8088 | `gatekeeper_ingress` | Ingress wake / handoff |
| `gw_from_ag` | `gatekeeper_egress` | 8081 | `agents` | Agent LLM & API tool calls |
| `gw_from_cp` | `gatekeeper_egress` | 8081 | `control_plane` | Control plane model discovery (`/internal/vendor-models`) |
| `dm_from_cp` | `gatekeeper_ingress` | 8090 | `control_plane` | Typing activity indicator & presence |
| `efs_from_cp` | `efs` | 2049 | `control_plane` | EFS ledger volume mount |
| `ep_from_vpc` | `endpoints` | 443 | Agents tier VPC CIDR | AWS PrivateLink VPC endpoints |

- **Agents Egress:** Strictly bounded to `control_plane` (8088), `gatekeeper_egress` (8081), and VPC endpoints (443). Internet route table entry and NAT gateways are omitted (E1, E6).
- **Services Egress:** `control_plane`, `gatekeeper_egress`, `gatekeeper_ingress`, and `alb` are permitted outbound `0.0.0.0/0` to reach model providers, Discord gateway, IdPs, and webhook targets.


## Resilience and availability

`az_count` (2 or 3, default 2) places the edge, service and agents subnets, the ALB, the EFS mount targets and the interface endpoints across the first N availability zones the region reports. `egress_mode` (default `dual_homed`) decides how many egress points there are. The table says which tiers keep working when one AZ is lost. "Redundant" means a surviving AZ keeps that tier serving without an operator step. The numbers are the defaults unless a row says otherwise.

| Tier | Component | Placement | Redundant? | If one AZ is lost |
|---|---|---|---|---|
| Edge | ALB | spans every edge subnet | **Redundant** (AWS-managed) | Keeps serving from the surviving AZs |
| Edge | Egress point, `dual_homed` (default) | one EC2 host in AZ 0: eth0 in service AZ 0, eth1 in edge AZ 0 with one EIP | **Not redundant** | Platform egress stops. EC2 auto-recovery replaces the hardware in the same AZ; it does not move the host |
| Edge | NAT gateways, `nat` | one per AZ, each in its edge subnet with its own EIP | **Redundant** | The lost AZ's NAT goes away; each surviving service table routes to its own AZ's NAT |
| Edge | Egress point, `none` | none | n/a | No egress, by design (`acknowledge_no_egress`) |
| Service | Control plane | 1 task (`desired_count = 1`) | **Not redundant** (single ledger writer) | Replacement in a surviving AZ. Under `dual_homed`, if AZ 0 is lost, the replacement control plane starts in a surviving AZ (AZ 1 or AZ 2) but its service-subnet default route goes through the AZ 0 egress host, so it has no outbound internet (IdPs, providers, Cloudflare Access JWKS, webhooks) until AZ 0 returns or the install uses `egress_mode = nat`. See the failover expectation below |
| Service | gatekeeper-egress, `dual_homed` | 1 task, pinned to the AZ 0 host (`service[0]`) | **Not redundant** | Agent model and tool calls fail until the task runs again in AZ 0 |
| Service | gatekeeper-egress, `nat` or `none` | `gatekeeper_egress_count` tasks (default 1) on Fargate Spot, across the service subnets | **Only at a count of 2 or more** | With 1 task, a replacement starts in a surviving AZ. With 2 or more, the survivors keep serving |
| Service | gatekeeper-ingress | 1 task (fixed) | **Not redundant** | The Discord and Buzz heads stop until the task restarts. Agents do not use this path |
| Service | Console | `console_count` tasks (default 1) behind the ALB | **Only at a count of 2 or more, with `FACTORY_CONSOLE_BEARER` off** | With bearer sessions on, a second task breaks sign-in, because session state lives in one task's memory |
| Service | Garrison (opt-in) | 1 task (fixed), FARGATE_SPOT with no on-demand base | **Not redundant** | The UI is offline until the task restarts |
| Agents | Agent runs | one Fargate task per run, started by the control plane, no service | **Not redundant** | A run in the lost AZ stops. This landing zone does not restart runs |
| Agents | Interface endpoints | one endpoint network interface per endpoint per agents subnet | **Redundant** (per AZ) | The endpoint interfaces in the surviving AZs keep answering |
| Data | EFS ledger | one mount target per AZ | **Redundant storage, mountable from every AZ** | A replacement control plane task mounts the same ledger in a surviving AZ. EFS automatic backups (daily, 35-day retention) are a separate restore path |
| Data | S3 ledger checkpoints (Object Lock), mind bucket, config | regional S3 buckets | AWS-managed regional storage; no cross-region replication is configured | Not affected by an AZ loss |

### Control plane: single ledger writer

The control plane is the only writer of the hot ledger chain, so it runs as one task. Its ECS service sets `deployment_minimum_healthy_percent = 0` and `deployment_maximum_percent = 100`, so the old task stops before the new one starts. Two writers would tear and fork the chain, and the landing zone never runs two. The control plane is not active-active, and multi-region is out of scope.

The task is not tied to one AZ. ECS can place it in any service subnet, and each AZ has an EFS mount target for the ledger, so a replacement mounts the same ledger wherever it lands.

**Failover expectation.** The control plane does not fail over in place. When its AZ is lost, ECS stops the lost task and places a replacement in a surviving service subnet. The replacement waits for the ledger lease, loads configuration and only then listens on its probe port. The landing zone sets a 600-second health-check grace period, and the control plane's own note puts the start at about 60 to 100 seconds (GAP-288). So expect the control plane to be unavailable from the loss until the replacement is healthy: ECS's detection and placement time, plus that start time. This repository does not measure it. Agents in surviving AZs keep running, but they cannot start runs or report results until the control plane is back, and a run in progress can fail to report. Under `dual_homed`, if AZ 0 is lost, the replacement control plane starts in a surviving AZ (AZ 1 or AZ 2) but its service-subnet default route goes through the AZ 0 egress host, so it has no outbound internet (IdPs, providers, Cloudflare Access JWKS, webhooks) until AZ 0 returns or the install uses `egress_mode = nat`.

A deploy is the same kind of outage: the old task stops before the new one starts, so the control plane is unavailable for roughly the same start time.

### What is not redundant

- **The control plane.** One task. Availability is a restart, not a failover.
- **The `dual_homed` egress point and gatekeeper-egress.** Both are in AZ 0. Adding AZs does not add egress redundancy here (see the next section).
- **gatekeeper-ingress and Garrison.** Each is one task by design. Ingress holds per-task Discord and Buzz sessions. Garrison is Spot with no on-demand base, so its count is capped at 1.
- **Defaults.** `gatekeeper_egress_count` and `console_count` are 1 until you raise them. Raising `gatekeeper_egress_count` on `nat` puts model and tool traffic on Fargate Spot with no on-demand fallback.
- **Agent runs.** Each run is a single task.
- **Cross-region.** Nothing here is multi-region. EFS and S3 are not replicated to another region.

### `dual_homed` pins egress to AZ 0

In `dual_homed`, the egress host, its two interfaces, its EIP and the gatekeeper-egress task all sit in AZ 0, and every service subnet's default route goes through that host. The gatekeeper-egress task is pinned to `service[0]` in this mode whatever `az_count` is.

Other AZs reach the internet across AZs through the AZ 0 host. That is a single point of failure and cross-AZ data transfer. It already happens at `az_count = 2`, because the AZ 1 service subnet also routes through the AZ 0 host. Terraform raises the check `dual_homed_single_egress_host` as a plan warning when `az_count > 2`. The warning does not block the plan. To get per-AZ egress, set `egress_mode = "nat"`.

### Interface endpoints and their cost

The agents' subnets carry these interface endpoints (`aws_vpc_endpoint.interface` in `network.tf`). Each one has a network interface in every agents subnet, so each one costs per AZ it spans.

| Endpoint service (`com.amazonaws.<region>.`) | Type |
|---|---|
| `ecr.api` | Interface |
| `ecr.dkr` | Interface |
| `secretsmanager` | Interface |
| `logs` | Interface |
| `bedrock-runtime` | Interface |
| `sts` | Interface |
| `ecs` | Interface |
| `ssm` | Interface |
| `monitoring` | Interface |
| `s3` (mind bucket and ECR layers only) | Gateway endpoint, no hourly charge |
| `s3` and `dynamodb` for the service tables | Gateway endpoint, no hourly charge |

**Price.** An interface endpoint bills per hour for each AZ it spans, and per GB processed. At an approximate AWS list price of $0.01 per endpoint-hour per AZ (about $7.30 a month), the nine interface endpoints cost about $0.09 an hour, roughly $66 a month, for each AZ they span. Going from 2 AZs to 3 adds that amount plus data processing. These are approximate list prices. They vary by region, so check the AWS pricing page for your region before you budget.

**NAT gateways** (`nat` mode) bill hourly per NAT gateway and per GB processed. Three AZs mean three NAT gateways' hourly charges.

### Cross-AZ data transfer

Traffic between AZs is billed per GB in each direction. The AWS list price is commonly about $0.01 per GB each way, and it varies by region, so verify it. Where it arises here:

- ALB traffic to targets in another AZ.
- Agent calls to an interface endpoint. Private DNS returns every endpoint interface, so a call can be answered from another AZ.
- `dual_homed`: every service subnet in another AZ sends its internet traffic through the AZ 0 host.

In `nat` mode each service table routes to the NAT gateway in its own AZ, so egress stays inside the AZ.

### Raising `az_count` to 3

Raising `az_count` from 2 to 3 adds a third edge, service and agents subnet, a third EFS mount target, and a third set of endpoint interfaces. In `nat` mode it also adds a third EIP, NAT gateway and service table.

It also changes `FACTORY_ECS_SUBNETS`, which the control plane receives as the list of agents subnets (`ecs.tf`). That makes the control plane task definition a new revision, so the control plane rolls. It stops before it starts, so expect the outage described above. Treat it as a maintenance step with an outage risk. The [migration runbook](MIGRATION-multi-az.md) has the checks.

### Lowering `az_count` is not supported

The variable accepts 2 or 3, so a plan that lowers 3 to 2 is valid. It destroys the removed AZ's subnets and EFS mount target and, in `nat` mode, its NAT gateway, EIP and service table. No guard blocks this. A `prevent_destroy` would block teardown for every install, so it is not used. Do not lower `az_count` on a live install.

### Migration

Installs at the defaults see no plan change, because the service route table keeps its address (`moved` block). An existing `nat` install gets a single cutover for AZ 1 with a brief egress blip. Raising `az_count` to 3 rolls the control plane. Both are operator deploy points with outage risk. The [migration runbook](MIGRATION-multi-az.md) gives the safe-cutover order and the plan checks.

### Existing-VPC mode: route53 permissions

In existing-VPC mode the island VPC is associated with the factory namespace's private hosted zone. The principal that runs the deploy needs these route53 actions: `route53:AssociateVPCWithHostedZone`, `route53:DisassociateVPCFromHostedZone`, `route53:GetHostedZone` and `route53:ListHostedZonesByVPC`. The bootstrap IAM in `bootstrap/main.tf` is unchanged, because the deploy role already holds `AdministratorAccess`. A deploy through a narrower role must add these four actions to it.

## Prerequisites

1. An AWS account with permissions to provision VPC, ECS, S3, Secrets Manager, and IAM roles.
2. An ACM TLS certificate and domain name for the control plane ALB in `us-east-1`.

## Provisioning

### 1. Bootstrap State & CI Deploy Role
```bash
cd landing-zones/aws/bootstrap
terraform init
terraform apply -var="account_id=<YOUR_AWS_ACCOUNT_ID>" -var="github_repo=<OWNER>/<OPS_REPO>"
```
Only the `main` branch of `github_repo` (your private deployment repo, not this public reference) can assume the deploy role.

### 2. Provision Landing Zone
```bash
cd landing-zones/aws
terraform init -reconfigure \
  -backend-config="bucket=<STATE_BUCKET>" \
  -backend-config="key=agent-factory/landing-zone.tfstate" \
  -backend-config="region=us-east-1"
terraform apply \
  -var="account_id=<YOUR_AWS_ACCOUNT_ID>" \
  -var="certificate_arn=<YOUR_ACM_CERT_ARN>"
```

## Enable LLM egress for an agent

1. Put the key in Secrets Manager:
   ```bash
   aws secretsmanager put-secret-value --secret-id factory/prod/ANTHROPIC_API_KEY --secret-string ...
   ```
2. Set `gatekeeper_egress_prices` (USD per million tokens). Unpriced models are refused.
3. `PUT /api/v1/agents/<id>/policy {"routes":["anthropic"], "budgetUsd":{"perDay":5}}`, or run `factory-bench --apply` to set the model and budget from measured cost and quality.

## Factory model API (Bedrock)

Agents call models at `${FACTORY_MODEL_BASE_URL}/chat/completions` (OpenAI Chat Completions format). The gatekeeper-egress's `models` route translates each call to Bedrock Converse and signs it with the gatekeeper-egress task role, which is allowed `bedrock:InvokeModel` on foundation models and this account's inference profiles; agents hold no AWS credentials.

1. A new install starts with an empty `model_catalog`: the admin connects a provider and admits models on first login. **Set up AWS Bedrock** in the console lists the models this account can call (the egress role also has `bedrock:ListFoundationModels`, `bedrock:ListInferenceProfiles` and `bedrock:GetFoundationModelAvailability`) and shows which need model access first; see [docs/guides/cloud-model-providers.md](../../docs/guides/cloud-model-providers.md). An operator may optionally set `model_catalog` to seed models (for example open-weight Bedrock models, optionally with cheaper `-flex` entries). Enable model access for them in the Bedrock console.
2. `PUT /api/v1/agents/<id>/policy {"routes":["models"], "models":["minimax-m2.5"], "budgetUsd":{"perDay":5}}`.

## Who may reach the load balancer (`ingress_mode`)

This is a deployment choice with no default. Set `ingress_mode` in your tfvars or install answers (`network.ingress_sources.mode`):

| Mode | Load balancer admits | Tradeoff |
|---|---|---|
| `cloudflare` | Only Cloudflare's published IPv4 ranges, listed in `ingress_cidrs` | Nobody can bypass Cloudflare's WAF and rate limits by calling the origin directly. Needs the zone proxied through Cloudflare, and the list has to be refreshed when Cloudflare changes its ranges. |
| `cidrs` | Only the ranges you list in `ingress_cidrs` (your own proxy, VPN or office) | You own the allowlist. |
| `open` | Any source (`0.0.0.0/0` and `::/0`; `ingress_cidrs` must be empty) | Works with any DNS provider and no proxy. The origin is reachable from the whole internet; the Host allowlist, the fixed 404 and sign-in still apply, but there is no CDN or WAF in front. |

A `/0` is never accepted in `ingress_cidrs`; `open` is the only way to allow any source.

## Front-door lockout

When sign-in is locked and the control plane is still running, an operator with this AWS account follows [docs/runbooks/lockout-recovery.md](../../docs/runbooks/lockout-recovery.md). That procedure restores an admin grant with a one-off task of the control-plane image. It does not read Secrets Manager values and it does not add a recovery key.

## Break-glass key rotation

`POST /api/v1/keys/:id/rotate` on the `service:break-glass` key writes the new value with `secretsmanager:PutSecretValue` on `factory/<environment>/BREAK_GLASS_KEY` (`FACTORY_BREAK_GLASS_SECRET_ID`) and only then revokes the old key. The control-plane task role's `BreakGlassKeyWrite` statement is that one write. Ops applies this landing zone after the control-plane change merges. Until `FACTORY_BREAK_GLASS_SECRET_ID` is set, rotation of that key is refused (`409 break_glass_secret_unconfigured`). A failed write leaves the old key active (`502 vault_write_failed`). The ledger records `BREAK_GLASS_ROTATED` and not the value.

## Operator identity (Cloudflare Access)

The control plane takes a person's identity only from the Access assertion it verifies itself (Design Authority §6.12 A2): an RS256 JWT in `cf-access-jwt-assertion` or the `CF_Authorization` cookie, checked against `https://<access_team_domain>/cdn-cgi/access/certs`, issuer `https://<access_team_domain>`, and `access_aud`. The `cf-access-authenticated-user-email` header grants nothing. The dashboard adds no token; it forwards each caller's assertion.

- `access_team_domain`, `access_aud`: both empty (default) disables Access identity, so only factory tokens work and the dashboard cannot act for anyone. List every Access application that fronts the dashboard or the control plane in `access_aud` (comma-separated).
- `admin_emails`: verified emails that get the admin roles; every other verified user is a viewer. Empty: no admins through Access.
- Access service tokens authenticate as `cloudflare-service:<common name>` with no roles; machine callers also send a factory bearer token.

## First admin (bootstrap token)

- `bootstrap_token_sha256`: lowercase hex SHA-256 of a one-time token, or empty (default). `bootstrap_token_expires_at`: the UTC expiry (`2026-01-01T00:00:00Z`), set exactly when the digest is set. They reach the control plane as `FACTORY_BOOTSTRAP_TOKEN_SHA256` and `FACTORY_BOOTSTRAP_TOKEN_EXPIRES_AT`; only the digest is ever configured, never the token. The installer sets them (`packages/installer/README.md`, "First admin"). With the digest empty, `POST /api/v1/setup/bootstrap` answers 404. Once an admin exists the route answers `409 bootstrap_closed`, so leaving the digest in place after use is harmless, and the installer removes it on the next apply.

## Images and the private registry

Every task image comes from a variable (`control_plane_image`, `gatekeeper_egress_image`, `gatekeeper_ingress_image`, `console_image`, `shared_runtime_image`, `otel_collector_image`) and must be in this account's private ECR: the service and agent subnets have no route to `public.ecr.aws` (no NAT or internet gateway is added for them; the edge subnets' internet gateway serves only the load balancer and the egress point). Pulls use the `ecr.api` and `ecr.dkr` interface endpoints (private DNS, reachable from the whole VPC on 443) and the S3 gateway endpoints on the service and agent route tables. This module owns the private repositories (`factory-control-plane`, `-gatekeeper-ingress`, `-gatekeeper-egress`, `-garrison`, `-agent-runtime`, `-console`, `-otel-collector`). The installer copies a release's public images into them by digest before the apply (`packages/installer/README.md`, "Images: private ECR only"); a team that applies this module by hand copies them itself and passes the private URIs. `otel_collector_image` still defaults to the public AWS image for that case; set it to your private copy on a deployment without internet egress. A repository an older deployment made by hand (for example `factory-console`) needs `terraform import 'aws_ecr_repository.repo["console"]' factory-console` once; the installer does it for you.

## Cost notes

At the defaults (`dual_homed`) there are no NAT gateways. Fixed costs are the ALB, the nine interface endpoints (billed hourly per AZ, two AZs; see [Interface endpoints and their cost](#interface-endpoints-and-their-cost)), EFS, and the always-on control plane, gatekeeper-egress and gatekeeper-ingress tasks. Agents cost nothing while idle.
