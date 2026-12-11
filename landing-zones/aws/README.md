# AWS landing zone (ECS Fargate, pattern `orchestrated-tasks`)

This landing zone provisions the reference Agent Factory architecture on AWS ECS Fargate.

## What it builds

| Tier | Subnets | Route out | Runs |
|---|---|---|---|
| Service | public ×2 | IGW | ALB (HTTPS only, :80 redirects), control plane (1 task, the single ledger writer), gatekeeper-egress, gatekeeper-ingress |
| Agents | private ×2 | **none** — no NAT, no IGW | one Fargate task per run, started by the control plane |

- **Agents' reachable set** is the control plane (`control-plane.factory.internal:8088`), the gatekeeper-egress (`gatekeeper-egress.factory.internal:8081`), and VPC endpoints for ECR, S3 (mind bucket and ECR layers only), Secrets Manager and CloudWatch Logs. Endpoint policies admit only this account's principals, so the endpoints cannot be used to ship data to another account.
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
| `ep_from_vpc` | `endpoints` | 443 | VPC CIDR | AWS PrivateLink VPC endpoints |

- **Agents Egress:** Strictly bounded to `control_plane` (8088), `gatekeeper_egress` (8081), and VPC endpoints (443). Internet route table entry and NAT gateways are omitted (E1, E6).
- **Services Egress:** `control_plane`, `gatekeeper_egress`, `gatekeeper_ingress`, and `alb` are permitted outbound `0.0.0.0/0` to reach model providers, Discord gateway, IdPs, and webhook targets.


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

There are no NAT gateways. Fixed costs are the ALB, the four interface endpoints (billed hourly per AZ, two AZs), EFS, and the always-on control plane, gatekeeper-egress and gatekeeper-ingress tasks. Agents cost nothing while idle.
