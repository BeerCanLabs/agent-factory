# AWS landing zone (ECS Fargate, pattern `orchestrated-tasks`)

This landing zone provisions the reference Agent Factory architecture on AWS ECS Fargate.

## What it builds

| Tier | Subnets | Route out | Runs |
|---|---|---|---|
| Edge | public, one per AZ (`az_count`: 1, 2 or 3, default 2) | IGW | ALB (HTTPS only, :80 redirects) unless `enable_public_alb` is false, and the egress point (the `dual_homed` host's second interface, or one NAT gateway per AZ in `nat` mode) |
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
| `console_from_alb` | `console` | 3000 | `alb` | Console via ALB |
| `console_probe_alb` | `console` | 3001 | `alb` | Console private health probe |
| `garrison_from_alb` | `garrison` | 3000 | `alb` | Garrison Web UI via ALB (only with Garrison on) |
| `garrison_from_console` | `garrison` | 3000 | `console` | Garrison 3D proxy from console (`factory.<domain>/garrison`; only with Garrison on) |
| `cp_from_console`, `cp_from_garrison` | `control_plane` | 8088 | `console`, `garrison` | Factory API for the console and Garrison |
| `cp_from_cp` | `control_plane` | 8088 | `control_plane` | Control plane loopback |
| `cp_from_ag` | `control_plane` | 8088 | `agents` | Agent input/result/heartbeat/mailbox |
| `cp_from_gw` | `control_plane` | 8088 | `gatekeeper_egress` | Run context, ledger sync, connection tokens, catalog sync |
| `cp_from_dm` | `control_plane` | 8088 | `gatekeeper_ingress` | Ingress wake / handoff. When the public ALB is omitted, this same rule also carries the API from the Cloudflare tunnel sidecar |
| `console_from_tunnel` | `console` | 3000 | `gatekeeper_ingress` | Console via Cloudflare tunnel sidecar, when the public ALB is omitted |
| `gw_from_ag` | `gatekeeper_egress` | 8081 | `agents` | Agent LLM & API tool calls |
| `gw_from_cp` | `gatekeeper_egress` | 8081 | `control_plane` | Control plane model discovery (`/internal/vendor-models`) |
| `dm_from_cp` | `gatekeeper_ingress` | 8090 | `control_plane` | Typing activity indicator & presence |
| `efs_from_cp` | `efs` | 2049 | `control_plane` | EFS ledger volume mount |
| `ep_from_vpc` | `endpoints` | 443 | Agents tier VPC CIDR | AWS PrivateLink VPC endpoints |

- **Agents Egress:** Strictly bounded to `control_plane` (8088), `gatekeeper_egress` (8081), and VPC endpoints (443). Internet route table entry and NAT gateways are omitted (E1, E6).
- **Services Egress:** `control_plane`, `gatekeeper_egress`, `gatekeeper_ingress`, and `alb` are permitted outbound `0.0.0.0/0` to reach model providers, Discord gateway, IdPs, and webhook targets.
- **Console and Garrison (P3):** each has its own security group and its own task role with no policies. They reach the control plane, each other's port, add-ons (console only), DNS, and what ECS needs to start and log. They have no path to the ledger file system. On the first upgrade to this layout the console is unreachable for the few minutes its new task takes to replace the old one.


- **Start-up identities (P3):** platform services, agents and add-ons each start with their own execution role. The agents' role, and every role the control plane creates, is denied the platform's own secrets, gatekeeper-held keys and Keymaster grants. The add-ons' role reads no secret. The gatekeeper-egress is denied the platform's own secrets.
- **Endpoints and DNS (E6):** every interface endpoint accepts only this account's identities. Lookups made in the agents' VPC are logged to `/aws/vendedlogs/route53resolver/<name>` for 30 days. `dns_threat_detection = "alert"` or `"block"` adds AWS's detection of data carried in lookups; it has a fixed monthly fee and is off by default. It needs `cloudformation:*` on the deploying role.

## Resilience and availability

`az_count` (1, 2 or 3, default 2) places the edge, service and agents subnets, the ALB, the EFS mount targets and the interface endpoints across the first N availability zones the region reports. `az_count = 1` is for a new Starter install. Lowering `az_count` on an existing install is unsupported. `egress_mode` (default `dual_homed`) decides how many egress points there are. The table says which tiers keep working when one AZ is lost. "Redundant" means a surviving AZ keeps that tier serving without an operator step. The numbers are the defaults unless a row says otherwise.

| Tier | Component | Placement | Redundant? | If one AZ is lost |
|---|---|---|---|---|
| Edge | ALB | spans every edge subnet | **Redundant** (AWS-managed) | Keeps serving from the surviving AZs |
| Edge | Egress point, `dual_homed` (default) | one EC2 host in AZ 0: eth0 in service AZ 0, eth1 in edge AZ 0 with one EIP | **Not redundant** | Platform egress stops. EC2 auto-recovery replaces the hardware in the same AZ; it does not move the host |
| Edge | NAT gateways, `nat` | one per AZ, each in its edge subnet with its own EIP | **Redundant** | The lost AZ's NAT goes away; each surviving service table routes to its own AZ's NAT |
| Edge | Egress point, `none` | none | n/a | No egress, by design (`acknowledge_no_egress`) |
| Service | Control plane | 1 task (`desired_count = 1`) | **Not redundant** (single ledger writer) | Replacement in a surviving AZ. Under `dual_homed`, if AZ 0 is lost, the replacement control plane starts in a surviving AZ (AZ 1 or AZ 2) but its service-subnet default route goes through the AZ 0 egress host, so it has no outbound internet (IdPs, providers, Cloudflare Access JWKS, webhooks) until AZ 0 returns or the install uses `egress_mode = nat`. See the failover expectation below |
| Service | gatekeeper-egress, `dual_homed` | 1 task, pinned to the AZ 0 host (`service[0]`) | **Not redundant** | Agent model and tool calls fail until the task runs again in AZ 0 |
| Service | gatekeeper-egress, `nat` or `none` | `gatekeeper_egress_count` tasks (default 1), the first on demand and the rest on Fargate Spot, across the service subnets | **Only at a count of 2 or more** | With 1 task, a replacement starts in a surviving AZ. With 2 or more, the survivors keep serving |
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
- **Defaults.** `gatekeeper_egress_count` and `console_count` are 1 until you raise them. On `nat` the first gatekeeper-egress task is on demand; tasks above it run on Fargate Spot. Keep it at 1 for now: spending limits are not yet counted across several tasks.
- **Agent runs.** Each run is a single task.
- **Cross-region.** Nothing here is multi-region. EFS and S3 are not replicated to another region.

### Failed deploys, health and alarms (R5)

- **Rollback.** Every service has ECS's deployment circuit breaker with rollback. After a few failed starts ECS puts the last working version back by itself. The control plane still stops before it starts (LG1), so it is unavailable until the old version is up again. `factory status` then reports the service as rolled back. The next apply tries the new version again. A first install has no earlier version to go back to.
- **Health.** The control plane, both gatekeepers and the console have a container health check, so ECS replaces a task that hangs. Garrison has only the load balancer's check, because its image is built elsewhere.
- **Alarms.** Set `alarm_topic_arn` to an SNS topic you made. You hear when a service has had no running task for 5 minutes, when the outbound host stops, when the load balancer returns many server errors, when a read of a factory secret is refused, and when the services report trouble themselves: a ledger checkpoint not written, an event dropped, the ledger out of reach, or many failed model calls. Without a topic the alarms still show in CloudWatch.
- **What the account must have.** The refused-read alarm needs a CloudTrail trail that records management events. Turning on GuardDuty is recommended. This module makes neither.
- **Behind the Cloudflare tunnel** there is no load balancer, so there is no server-error alarm yet.
- **The outbound host** (`dual_homed`) is recovered when its hardware fails, rebooted when its system hangs, and patched weekly (`egress_host_patch_schedule`, default Sunday 03:00 UTC). A patch that needs a reboot stops outbound traffic for a few minutes. The first upgrade to this layout replaces the host once, with the same short stop.

### Platform keys (K7)

`FACTORY_TOKEN`, `GATEKEEPER_INGRESS_TOKEN`, `FACTORY_CALLBACK_SIGNING_KEY`, `FACTORY_AS_SIGNING_KEY` (signs sign-in and run tokens; the control plane alone reads it) and `ECHO_WEBHOOK_SECRET` (the example agent's) live under `factory/<environment>/` in Secrets Manager. Terraform never makes them or holds their values.

- **With the installer**, nothing to do: it creates the missing ones before the apply and passes their ARNs.
- **With Terraform alone**, create them once before the first apply, with the account's credentials: `node packages/installer/src/service-keys.mjs create --environment prod`. The module then finds them by name. An install from before `FACTORY_AS_SIGNING_KEY` needs this once too: the command makes only what is missing.
- **Upgrading an install where Terraform made them.** The apply drops them from the state and leaves the secrets as they are, so nothing changes for a running factory. Older versions of the state still hold the old values, so **rotate right after that apply, in the same maintenance window**: run the rotate command below as the last step of the upgrade.
- **Rotating:** `node packages/installer/src/service-keys.mjs rotate --environment prod --yes`, or one key with `--key <NAME>`. It gives each key a new value and restarts the services that read it. A new `FACTORY_AS_SIGNING_KEY` ends every live run and signs everyone out, and the control plane is unavailable for a minute or two, so pick a quiet time.
- **Run tokens** are signed with the control plane's private key, and the gatekeeper-egress checks them with the public one. **This needs control-plane and gatekeeper-egress images that support it (TSK-684, TSK-689). With older images the gatekeeper-egress does not start**, so deploy the images and this landing zone together. Runs in progress at that moment end.
- **Left over:** `FACTORY_RUN_TOKEN_KEY`, `GATEKEEPER_INGRESS_OPERATOR_TOKEN` and `GATEKEEPER_EGRESS_TOKEN` from older installs are read by nothing. Delete them in Secrets Manager when you rotate.

### Private systems, client addresses and agent images

- **Private systems.** Agents reach a private host only if you name it in `gatekeeper_private_hosts` (`host` or `host:port`) and their policy allows it. **When you upgrade, list the private hosts your agents use**, or they stop reaching them.
- **Undeclared actions.** An action at a connected system that the agent does not declare, or no admin has approved, is refused (`enforce_declared_actions`, on by default). `false` records such actions and still sends them.
- **Client addresses.** Limits count by the address our own proxies report. The module works out how many there are: 2 behind Cloudflare's proxy and the load balancer, otherwise 1.
- **Agent image tags** in `factory-dynamic-agents` cannot be moved once published. Deploy the control plane from the same release together with this setting: an older one fails when it rebuilds an existing tag.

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
| `s3` (mind bucket and ECR layers only) | Gateway endpoint, no hourly charge |
| `s3` and `dynamodb` for the service tables | Gateway endpoint, no hourly charge |

**Price.** An interface endpoint bills per hour for each AZ it spans, and per GB processed. At an approximate AWS list price of $0.01 per endpoint-hour per AZ (about $7.30 a month), the seven interface endpoints cost about $0.07 an hour, roughly $51 a month, for each AZ they span. Going from 2 AZs to 3 adds that amount plus data processing. These are approximate list prices. They vary by region, so check the AWS pricing page for your region before you budget.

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

The variable accepts 1, 2 or 3, so a plan that lowers 3 to 2 or 2 to 1 is valid Terraform. It destroys the removed AZ's subnets and EFS mount target and, in `nat` mode, its NAT gateway, EIP and service table. No guard blocks this. A `prevent_destroy` would block teardown for every install, so it is not used. Do not lower `az_count` on a live install. `az_count = 1` is supported only for a new install.

## Composable install options

`landing-zones/aws` is one installation. Every resource is driven by the individual option variables below. Starter, Standard and Enterprise are installer t-shirt-size presets: bulk selections of these knobs, not separate Terraform code paths. An install that does not choose a preset keeps today's defaults (`az_count = 2`, `vpc_endpoints_mode = all`, Container Insights on, public ALB on, tunnel off). Any combination of the knobs is valid unless a variable's own validation says otherwise.

| Knob | Default | Example preset: smaller | Example preset: default size | Example preset: larger |
|---|---|---|---|---|
| `az_count` | 2 | 1 | 2 | 3 |
| `control_plane_cpu` / memory | 1024 / 2048 | 512 / 1024 | 1024 / 2048 | 2048 / 4096 |
| `egress_mode` | `dual_homed` | `dual_homed` | `dual_homed` | `nat` |
| `vpc_endpoints_mode` | `all` | `minimal` | `minimal` | `all` |
| `enable_waf` | true | optional | optional | optional |
| `enable_container_insights` | true | false | true | true |
| `enable_flow_logs` | true | false | true | true |
| `enable_public_alb` | true | optional | optional | optional |
| `enable_cloudflare_tunnel` | false | optional | optional | optional |

`vpc_endpoints_mode = minimal` keeps only the four Interface endpoints an agent or add-on task needs to start: `ecr.api`, `ecr.dkr`, `logs` and `secretsmanager` (about $29 a month for each AZ), with the free S3 and DynamoDB gateway endpoints. Platform services reach the other AWS APIs through the egress point. `off` is the old name for `minimal` and gives the same result. In every mode the agent subnets have no internet route (E6).

**Images for agents and add-ons come from this account's ECR.** The agent subnets reach no other registry, so an image named by a public registry does not start. Copy it into ECR first.

**Upgrading an install that used `off`.** One apply creates the four endpoints, then removes the old route and rules, so agents keep starting throughout. The endpoints' private names apply to the whole VPC: platform services use them too, as they already do in the `all` mode. Before the upgrade, check that no agent or add-on uses an image from another registry.

WAF is optional. `enable_waf` turns AWS WAF on the ALB. `enable_cloudflare_tunnel` turns the Cloudflare Free tunnel (and Cloudflare Free WAF at the edge). The two flags are independent. AWS WAF associates only when the ALB exists. This module does not call the Cloudflare API.

Optional Cloudflare Free tunnel (`enable_cloudflare_tunnel`, default false): the adopter hands the installer the Cloudflare Tunnel token. The installer writes that token into AWS Secrets Manager and passes `cloudflare_tunnel_token_secret_arn` to Terraform. `cloudflared` runs as a sidecar on `gatekeeper-ingress` and reads the token from that secret. The token never goes in tfvars. The ingress security group then allows outbound TCP and UDP 7844 so the sidecar can reach Cloudflare. When the public ALB is omitted, public DNS for factory, auth, and api is a CNAME to `<tunnel-id>.cfargotunnel.com`, not to a load balancer. The installer also writes the tunnel's public hostname routes so those three names reach `console.factory.internal:3000` (or `control-plane.factory.internal:8088` when no console image is set). Those Cloud Map names stay valid when a task restarts.

Example smaller install + Cloudflare Free values: [`examples/starter-cloudflare.tfvars.example`](examples/starter-cloudflare.tfvars.example). Fill the live account, certificate, hostnames and the installer-written secret ARN at apply time. Useful outputs: `alb_dns_name` (empty when the public ALB is omitted), `cloudflare_tunnel_enabled`, `public_alb_enabled`, `vpc_endpoints_mode`, `cloudflare_tunnel_token_secret_arn`.

Changing `vpc_endpoints_mode`, `egress_mode`, the tunnel, the public ALB or WAF on an existing install must not destroy EFS, S3, DynamoDB gateway endpoints, Secrets Manager secrets or agent data. Lowering `az_count` remains unsupported.

### Migration

Installs at the defaults see no plan change, because the service route table keeps its address (`moved` block). An existing `nat` install gets a single cutover for AZ 1 with a brief egress blip. Raising `az_count` to 3 rolls the control plane. Both are operator deploy points with outage risk. The [migration runbook](MIGRATION-multi-az.md) gives the safe-cutover order and the plan checks.

## Existing-VPC mode (island agents)

Existing-VPC mode runs the factory's edge and service tiers in a VPC you already own, and puts the agents in a new island VPC that this landing zone creates. Set `existing_vpc_id` to enter it. Leave it unset (the default) and nothing here applies: default-mode plans are unchanged. No separate preview flag is needed.

> **Greenfield only.** Use this mode for a new install. Do not set `existing_vpc_id` on a live install that already has the factory-managed VPC: the factory VPC, its subnets, route tables and egress resources are not created in this mode, so the plan would destroy them and the stateful resources that depend on them. See [STATEFUL_RESOURCES.md](STATEFUL_RESOURCES.md). There is no in-place migration between the two modes.

```
 existing VPC (yours: example 10.0.0.0/16)                      island VPC (created here: example 10.100.0.0/16)
 +------------------------------------------+                  +-------------------------------------+
 | edge subnets (ALB), one per AZ           |                  | agents subnets, one per AZ          |
 | service subnets, one per AZ              |<== peering ======| island agents SG                    |
 |   control plane :8088                    |  routes only to  | interface endpoints: ecr.api,       |
 |   gatekeeper-egress :8081                |  the service     |   ecr.dkr, logs, secretsmanager*    |
 |   service route tables (yours) --> NAT   |  subnet CIDRs    | S3 gateway endpoint on the          |
 +------------------------------------------+                  |   agents route table                |
          ^ private zone factory.internal                      | no internet, NAT or transit route   |
          +---------------- zone association -----------------> +-------------------------------------+
 * only when an agent defines secrets
```

### Inputs

All values below are examples.

| Input | Example | Notes |
|---|---|---|
| `existing_vpc_id` | `vpc-example` | Enters the mode. Default `null`. |
| `egress_mode` | `"nat"` | **Required.** `dual_homed` and `none` are rejected with an existing VPC. |
| `az_count` | `2` | 2 or 3 in existing-VPC mode. Every list below must have exactly this many entries. |
| `existing_edge_subnet_ids` | `["subnet-example-a", "subnet-example-b"]` | One ALB subnet per AZ, in distinct AZs. |
| `existing_service_subnet_ids` | `["subnet-example-c", "subnet-example-d"]` | One private subnet per AZ, in distinct AZs. |
| `existing_service_route_table_ids` | `["rtb-example-a", "rtb-example-b"]` | **Explicit.** The route table of each service subnet, one per subnet, never the VPC main table. |
| `island_vpc_cidr` | `"10.100.0.0/16"` | An IPv4 /16 that does not overlap any CIDR of the existing VPC. `vpc_cidr` is ignored. |

Terraform checks these at plan time: the DNS support and hostnames flags on the existing VPC, no CIDR overlap, distinct AZs, and that each listed route table is not the main table and has a `0.0.0.0/0` route whose target is not an internet gateway (a NAT gateway, transit gateway, firewall endpoint or NAT instance).

### What you must provide

- **Egress.** `egress_mode = "nat"` is required, but this landing zone creates no NAT in this mode. Your service route tables must already carry the default route out, as above. The factory only adds one route to each listed table: the island CIDR, via the peering.
- **Network ACLs.** The factory creates none. If your edge or service subnets use custom network ACLs, allow the island CIDR to reach the service subnets on TCP 8088 (control plane) and 8081 (gatekeeper-egress), and allow the return traffic on ephemeral ports.
- **Route propagation.** The island CIDR route in each service route table is static. If a route table has propagated routes (a VPN or transit attachment), none may cover or be more specific than the island CIDR, or replies will leave by the wrong path. Pick an `island_vpc_cidr` that no propagated route covers.

### Control plane egress and the allowlist (island placement)

Under island placement the control plane security group has no `0.0.0.0/0` egress on 443 or 80. Its only path out is TCP 8081 to the gatekeeper-egress (a security group reference under option A, one CIDR rule per operator egress subnet under option B). Default mode keeps its baseline rules.

The gatekeeper-egress allowlist follows the enabled features and never adds a host beyond the routes this module already declares:

| Feature | Variable | Hosts added |
|---|---|---|
| Discord | `enable_discord_egress` | `discord.com` |
| GitHub | `enable_github_egress` | `api.github.com` |
| Google sign-in | `signin_egress_providers = ["google"]` | `accounts.google.com`, `oauth2.googleapis.com` |

All are off by default, so the allowlist equals `gatekeeper_egress_routes`. Any other sign-in provider or host is unsupported behind the gatekeeper-egress in island placement (S1): `signin_egress_providers` rejects it, and a new host needs a new catalog entry in `iam.tf` first. Google sign-in in the control plane also calls `openidconnect.googleapis.com`, which no flag allowlists.

### What the island holds

- Agents subnets (one per AZ) with one route table whose only routes are to the service subnet CIDRs through the peering, and the S3 gateway endpoint route.
- The island agents security group: egress to the service subnets on 8088 and 8081, and to the endpoints on 443.
- Interface endpoints `ecr.api`, `ecr.dkr`, `logs` and `secretsmanager`. The other endpoints in the table above are not created in the island.
- An S3 gateway endpoint on the agents route table, with the mind-bucket policy.
- An association of the island VPC with the factory namespace's private hosted zone, so agents resolve the factory's private names. Under island placement the zone lives in the island VPC instead, and the edge VPC is associated with it.

### Resources not created in this mode

These are gated off when `existing_vpc_id` is set (default mode keeps them, with `moved` blocks so its plans are unchanged): the factory VPC, its internet gateway, the edge and service subnets, the edge and service route tables and their associations, the NAT gateways and their EIPs (`aws_nat_gateway.egress`, `aws_eip.nat`), the default routes (`aws_route.service_default_nat`, `aws_route.service_default_dual_homed`), and the S3 and DynamoDB gateway endpoints for the service tables.

### Manual check after apply

Terraform cannot test DNS from inside the island, so check it once by hand. From a task in an agents subnet (a one-off task in an agents subnet, with the agents security group, that runs the commands and writes their output to its CloudWatch log), resolve both names:

```bash
nslookup control-plane.factory.internal
nslookup gatekeeper-egress.factory.internal
```

Each must return the private address of a service-subnet task. If one does not resolve, check the zone association and that the existing VPC has DNS support and DNS hostnames on.

### Existing-VPC mode: route53 permissions

In existing-VPC mode the island VPC is associated with the factory namespace's private hosted zone (placement existing), or the edge VPC is associated with it (placement island). The principal that runs the deploy needs these route53 actions: `route53:AssociateVPCWithHostedZone`, `route53:DisassociateVPCFromHostedZone`, `route53:GetHostedZone` and `route53:ListHostedZonesByVPC`. The bootstrap IAM in `bootstrap/main.tf` is unchanged, because the deploy role already holds `AdministratorAccess`. A deploy through a narrower role must add these four actions to it.

## Island placement (services in the island)

Island placement is a second shape of existing-VPC mode. The agents, the control plane, the gatekeepers, the console and the internal front door all run in the island VPC this landing zone creates. Your existing VPC holds only an interface endpoint to the front door, in your edge subnets. Set `existing_vpc_service_placement = "island"` to enter it. The default, `"existing"`, is the mode described in the previous section, and its plans do not change.

> **Greenfield only.** The same warning as for existing-VPC mode applies. Do not switch a live install between placements.

```mermaid
flowchart LR
  user[Operator clients<br/>ingress_cidrs] --> dns[Operator DNS alias<br/>app.internal.example]
  subgraph opvpc[Existing VPC - vpc-example]
    epc[Interface endpoint<br/>one IP per edge subnet and AZ]
    egs[Option B only: gatekeeper-egress in<br/>operator NAT subnets<br/>existing_egress_subnet_ids]
  end
  dns --> epc
  epc -->|PrivateLink| svc[Endpoint service]
  subgraph island[Island VPC - island_vpc_cidr]
    svc --> nlb[Internal NLB<br/>TCP 443 passthrough]
    nlb --> alb[Internal ALB<br/>TLS ends here]
    alb --> cp[Control plane :8088, console and gatekeeper-ingress]
    cp -->|TCP 8081 only| gke[gatekeeper-egress, option A]
    agents[Agents] --> cp
    vpce[Interface endpoints: ecr.api, ecr.dkr,<br/>logs, ecs, sts, secretsmanager, ec2<br/>S3 and DynamoDB gateway endpoints]
    cp --> vpce
    gke -->|Option A: own NAT per AZ| net1((Internet))
  end
  cp -.->|Option B: TCP 8081 over peering| egs
  egs -.-> net2((Internet))
```

Ingress is one path only: operator client, your DNS alias, the interface endpoint in your VPC, PrivateLink, the NLB, the ALB. The control plane has no `0.0.0.0/0` egress on 443 or 80. Its only way out to third parties is TCP 8081 to the gatekeeper-egress (see [Control plane egress and the allowlist](#control-plane-egress-and-the-allowlist-island-placement)).

### Inputs common to both egress options

All values are examples.

| Input | Example | Notes |
|---|---|---|
| `existing_vpc_id` | `vpc-example` | Required. |
| `existing_vpc_service_placement` | `"island"` | Enters island placement. Default `"existing"`. |
| `island_vpc_cidr` | `"10.100.0.0/16"` | Required. An IPv4 /16 that does not overlap the existing VPC. |
| `egress_mode` | `"nat"` | Required. |
| `island_egress` | `"own_nat"` or `"operator_nat"` | Required. Picks option A or B below. |
| `az_count` | `2` | 2 or 3. |
| `existing_edge_subnet_ids` | `["subnet-example-a", "subnet-example-b"]` | The interface endpoint's subnets, one per AZ, in distinct AZs matching the island AZs. |
| `existing_service_subnet_ids`, `existing_service_route_table_ids` | `[]` | Must be empty: the services run in the island. |
| `ingress_mode` | `"cidrs"` | Required. Never `cloudflare` or `open` in this placement. |
| `ingress_cidrs` | `["10.0.0.0/16"]` | Required and non-empty. Only these CIDRs reach the endpoint on 443. Start with the sandbox VPC range and add your VPN or proxy range after the first connect. |
| `ui_hostname` | `"app.internal.example"` | Required. With `auth_hostname` and `api_hostname` it makes the three front-door hostnames. |
| `certificate_domains` | `["*.internal.example"]` | Optional. When set, planning fails unless the UI, auth and API hostnames are each covered by an exact name or a one-label wildcard. Empty skips the check. |
| `control_plane_outbound_https_proxy` | `"http://proxy.example.internal:8081"` | Optional. Empty (default) keeps direct connections. A URL with no credentials and no path. It reaches the control plane as `FACTORY_OUTBOUND_HTTPS_PROXY`. Ignored outside island placement. Mutually exclusive with `control_plane_outbound_via_gatekeeper`. |
| `control_plane_outbound_via_gatekeeper` | `true` | Optional, default `false`. Island placement only. The control plane sends its third-party HTTPS calls (for example sign-in provider discovery) through the gatekeeper-egress: it gets `FACTORY_OUTBOUND_HTTPS_PROXY` set to the gatekeeper-egress URL and `FACTORY_OUTBOUND_HTTPS_PROXY_AUTH=service-key`, so it authenticates with its service key. Needs a non-empty `control_plane_tunnel_hosts` and an empty `control_plane_outbound_https_proxy`; planning fails otherwise. |
| `control_plane_tunnel_hosts` | `["idp.example.com"]` | Lowercase DNS hostnames the gatekeeper-egress will tunnel for the control plane, and only for its service key. Passed to the gatekeeper-egress as `FACTORY_GATEKEEPER_CONTROL_TUNNEL_HOSTS`. No scheme, port, path or wildcards. |
| `enable_discord_egress`, `enable_github_egress`, `signin_egress_providers` | `false`, `false`, `[]` | Add hosts to the gatekeeper-egress allowlist. See the allowlist table above. |

### Option A: `island_egress = "own_nat"`

The island has its own way out. It creates a public tier with an internet gateway route and one NAT gateway with its own EIP per AZ, and an egress-task tier per AZ whose default route goes to its AZ's NAT. The gatekeeper-egress runs in the egress-task tier. No peering to your VPC is created. The only routes to the internet are those public and egress-task tiers. The service and agents tiers have no default route. The control plane reaches the gatekeeper-egress by security group reference.

Option A needs no further inputs. `existing_egress_subnet_ids` and `existing_egress_route_table_ids` must be empty. Cost to plan for: a NAT gateway per AZ bills hourly and per GB processed (see [Interface endpoints and their cost](#interface-endpoints-and-their-cost)).

### Option B: `island_egress = "operator_nat"`

The island has no internet gateway and no NAT. The gatekeeper-egress runs in your existing egress subnets and reaches the internet through the NAT you already operate. A peering connection joins the island VPC to your VPC, and the factory adds routes only for the island CIDR (in each listed egress route table) and for each egress subnet's CIDR (in the island tables). It never adds `0.0.0.0/0`. The control plane reaches the gatekeeper-egress on 8081 through one CIDR rule per egress subnet.

| Input | Example | Notes |
|---|---|---|
| `existing_egress_subnet_ids` | `["subnet-example-e", "subnet-example-f"]` | Your egress (NAT-routed) subnet in each AZ, one per AZ, in distinct AZs. Length equals `az_count`. |
| `existing_egress_route_table_ids` | `["rtb-example-e", "rtb-example-f"]` | The route table of each egress subnet, one per AZ. Never the VPC main table. Length equals `az_count`. |

Each egress route table must already carry the default route out through your NAT. If your egress subnets use custom network ACLs, allow the island CIDR to reach the egress subnets on TCP 8081, and allow outbound TCP 8088 from the egress subnets to the island CIDR (the gatekeeper-egress calls the control plane there, which is why the control plane admits 8088 from each egress subnet CIDR). Allow the return traffic on ephemeral ports in both directions. Do not choose an `island_vpc_cidr` that a propagated route in those tables covers.

### DNS is your responsibility

The landing zone does not create public or operator DNS records. After apply, read the endpoint DNS name from the output `island_endpoint_dns_names` (and the endpoint service name from `island_endpoint_service_name`). Then create a record in your own DNS for each front-door hostname that points at that name, for example:

| Record | Type | Target |
|---|---|---|
| `app.internal.example` | CNAME or alias | the first value of `island_endpoint_dns_names`, such as `vpce-0example.vpce-svc-0example.us-east-1.vpce.example` |
| `auth.internal.example` | CNAME or alias | the same name |
| `api.internal.example` | CNAME or alias | the same name |

The three hostnames must match `ui_hostname`, `auth_hostname` and `api_hostname`, because the ALB routes by Host header and answers every other host with a fixed 404. The endpoint and its DNS name are in your VPC, so a client must resolve and reach them from a CIDR listed in `ingress_cidrs`. TLS ends at the ALB, so the certificate must cover the three names (use `certificate_domains` to catch a gap at plan time).

### Manual checks after apply (island placement)

Terraform and CI cannot test these paths, so run them once by hand after the first apply. All hostnames and addresses below are examples. Replace them with your own values. These checks are not automated.

#### 1. DNS from an island task

Run from a task in an island agents subnet (a one-off task in an agents subnet, with the agents security group, that runs the commands and writes their output to its CloudWatch log), not from your own VPC:

```bash
nslookup control-plane.factory.internal
nslookup gatekeeper-egress.factory.internal
```

Expected: each name returns one or more private A records, for example `10.100.2.17`. Under option A the gatekeeper-egress address is in an island egress-task subnet. Under option B it is in one of your `existing_egress_subnet_ids` subnets. An `NXDOMAIN` or timeout means the namespace zone is not visible from the island VPC, or the service has no healthy task registered.

#### 2. Curl with each Host header through the endpoint

Run from a host in your existing VPC whose address is inside `ingress_cidrs`. Read the endpoint name with the `island_endpoint_dns_names` output, then send one request per front-door hostname. `--resolve` pins each hostname to the endpoint while keeping the Host header and TLS name correct:

```bash
EP=vpce-0example.vpce-svc-0example.us-east-1.vpce.example
EP_IP=$(getent hosts "$EP" | awk 'NR==1{print $1}')   # or: dig +short "$EP" | head -1

for h in app.internal.example auth.internal.example api.internal.example; do
  curl -sS -o /dev/null -w "$h %{http_code}\n" --resolve "$h:443:$EP_IP" "https://$h/"
done

# A name that is not one of the three must be refused by the ALB
curl -sS -o /dev/null -w "other %{http_code}\n" --resolve "other.internal.example:443:$EP_IP" "https://other.internal.example/"
```

Expected: the TLS handshake succeeds with no certificate warning for all three names. Each of `app`, `auth` and `api` returns a normal application status (a `200`, or a `301` or `302` redirect to sign-in), never `404`. The `other` host returns the ALB's fixed `404`. A `404` for a real hostname means it does not match `ui_hostname`, `auth_hostname` or `api_hostname`. A hang means the client address is outside `ingress_cidrs` or the edge subnets cannot reach the endpoint. A certificate error means `certificate_domains` does not cover that name.

#### 3. Option B: Cloud Map registration of the gatekeeper-egress

Only for `island_egress = "operator_nat"`. The gatekeeper-egress runs in your egress subnets but must still register in the factory Cloud Map namespace, so the island control plane can find it. From the same island task as check 1:

```bash
nslookup gatekeeper-egress.factory.internal
curl -sS -m 5 -o /dev/null -w "%{http_code}\n" "http://gatekeeper-egress.factory.internal:8081/healthz"
```

Expected: the lookup returns the private address of the task in one of your egress subnets, for example `10.0.8.21` (an address in your VPC range, not in `island_vpc_cidr`). There is one address per running task (`gatekeeper_egress_count`, default 1). The curl reaches the gatekeeper-egress over the peering connection and needs no token. It must print `200`. A connection timeout means there is no network path. If the name does not resolve, confirm the egress service is running and healthy. If it resolves but times out, check the peering routes, the egress route tables, any network ACLs (see [Option B](#option-b-island_egress--operator_nat)) the gatekeeper-egress TCP 8081 ingress rule from the agents subnet CIDRs (`gatekeeper_egress_cidr`), and the agents security group's TCP 8081 egress rule.

### Endpoint IPs and cost

The operator-side interface endpoint places one network interface, and so one private IP, in each subnet of `existing_edge_subnet_ids`. With `az_count = 2` that is two IPs from your edge subnets, and three with `az_count = 3`. Each IP is taken from the subnet's address space for the life of the endpoint, so size the edge subnets with room for it.

The cost is per endpoint per AZ, plus per GB processed. This README's price note gives an approximate list price of $0.01 per endpoint-hour per AZ (about $7.30 a month); see [Interface endpoints and their cost](#interface-endpoints-and-their-cost). Prices vary by region, so check the AWS price list for yours. The island also bills the same way for its own interface endpoints (`ecr.api`, `ecr.dkr`, `logs`, `ecs`, `sts`, `secretsmanager`, `ec2`) in each AZ, for the NLB and ALB, and under option A for the NAT gateways. The S3 and DynamoDB gateway endpoints have no hourly charge.

### Unsupported hosts

This list comes from the S1 findings in [island-privatelink-investigation.md](../../docs/island-privatelink-investigation.md). In island placement the control plane has no direct path to the internet, and the gatekeeper-egress forwards only the hosts of features you enable, for agent-tool routes. S20 added the opt-in `control_plane_outbound_https_proxy` input, which sets `FACTORY_OUTBOUND_HTTPS_PROXY` on the control plane. It routes the control plane's undici `fetch` calls through that proxy, not its AWS SDK calls. It does not make the hosts below reachable by itself: the control-plane proxy sends no proxy credential, and the gatekeeper-egress CONNECT handler answers 401 without a live agent run token.

The allowlist flags (`enable_discord_egress`, `enable_github_egress`, `signin_egress_providers`) only add routes that agent tools reach through the gatekeeper-egress. They do not give the control plane's own calls a working path today, so those rows are unsupported for the control plane.

Third-party hosts the control plane calls and how each is reached:

| Host | Used for | Reached through gatekeeper-egress | Status |
|---|---|---|---|
| `discord.com` | Discord app and messages | `enable_discord_egress = true` | Unsupported for the control plane's own calls |
| `api.github.com` | GitHub app and API | `enable_github_egress = true` | Unsupported for the control plane's own calls |
| `accounts.google.com`, `oauth2.googleapis.com` | Google sign-in (the token exchange runs on the server, S1 (c)) | `signin_egress_providers = ["google"]` | Unsupported for the control plane's own calls |
| `openidconnect.googleapis.com` | Google sign-in userinfo (`packages/control-plane/src/login.ts`) | None | Unsupported (not in the allowlist catalog) |
| Any other sign-in provider host | Sign-in | None | Unsupported: `signin_egress_providers` rejects it |
| `auth.x.ai`, `auth.openai.com` | Keymaster subscription OAuth (defined in `packages/contract/src/system.ts`) | None | Unsupported |
| `bigquery.googleapis.com`, `iamcredentials.googleapis.com`, `run.googleapis.com` | GCP accountant only (`packages/control-plane/src/gcp/accountant.ts`), wired only when `FACTORY_GCP_PROJECT` is set and no AWS accountant role is set. Not used by the AWS landing zone | None | Unsupported |
| Hosts of other systems, when imported (for example `api.notion.com`, `api.usemotion.com`, `api.linkedin.com`, Google API hosts) | Agent tools, not the control plane's own calls | Out of scope here: agent-tool hosts follow the systems store, which the gatekeeper-egress refreshes from the control plane at runtime | Not a control-plane call |
| `sts.amazonaws.com` (global STS host) | Presigned workload-identity exchange | None | Unsupported. Only the regional host is served, by the `sts` interface endpoint. Presign against the regional host. |
| `iam.amazonaws.com` | Deploy and admission paths in property-manager | None. IAM has no regional interface endpoint | Unsupported behind gatekeeper-egress. Feature gating was not verified in S1. |
| `ce.us-east-1.amazonaws.com` (Cost Explorer) | Cost reads | None. No interface endpoint | Unsupported |
| CodeBuild, SQS and EventBridge hosts | Build strategy, skill checking, SDK CLI helper | None. No interface endpoint | Unsupported |

AWS hosts the island does serve privately are the interface endpoints `ecr.api`, `ecr.dkr`, `logs`, `ecs`, `sts`, `secretsmanager` and `ec2`, and the S3 and DynamoDB gateway endpoints. Anything not on either list is unsupported until a route or endpoint is added.

## Upgrade note: the paas orchestration policy is now a managed policy

The control plane role's inline policies share one 10240-byte limit, and `control-plane` plus `control-plane-paas-orchestration` together exceeded it, so a pin bump failed at apply with `LimitExceeded` after the services had already rolled. `control-plane-paas-orchestration` is now a managed policy (`aws_iam_policy.control_plane_paas`, named `factory-<env>-control-plane-paas-orchestration`) attached with `aws_iam_role_policy_attachment.control_plane_paas`. A managed policy has its own 6144-character limit and a role takes up to 10 attachments, so put any further large control plane policy there rather than inline. `tests/iam_policy_size.tftest.hcl` fails in CI when the inline policies on a role exceed 10240 bytes combined.

Three-step upgrade for an existing install. The old inline policy is no longer in config, so nothing orders its delete before the `control-plane` inline update, and that update (about 6.3 KB) hits `LimitExceeded` while the old 4.0 KB inline policy is still on the role. Remove the old inline policy yourself before the full apply.

1. Create the managed policy and attach it, so the role holds both for a moment and loses no permission:

```sh
terraform apply \
  -target=aws_iam_policy.control_plane_paas \
  -target=aws_iam_role_policy_attachment.control_plane_paas \
  -var="account_id=<YOUR_AWS_ACCOUNT_ID>" -var="github_repo=<OWNER>/<OPS_REPO>"
```

2. Once the attachment exists, delete the orphaned inline policy and drop it from state (the old resource address was `aws_iam_role_policy.control_plane_paas`; skip `state rm` if `terraform state list` no longer shows it):

```sh
aws iam delete-role-policy \
  --role-name factory-<ENV>-control-plane \
  --policy-name control-plane-paas-orchestration
terraform state rm aws_iam_role_policy.control_plane_paas
```

3. Apply the rest, now that the inline budget is free:

```sh
terraform apply -var="account_id=<YOUR_AWS_ACCOUNT_ID>" -var="github_repo=<OWNER>/<OPS_REPO>"
```

Pass the same variables you normally use. If you skip step 2 and the apply fails with `LimitExceeded`, the delete has finished by the time it fails, so re-running the apply is safe. A new install needs only one plain apply.

## Upgrade note: `systems_import` now defaults to empty

`systems_import` (a JSON string, not a list) now defaults to `"[]"`, so `FACTORY_SYSTEMS_IMPORT` is `[]` on a new install and its systems catalog starts empty. An existing install keeps the systems already in its store and its held-secret protections (`provider_secret_names`, `held_secret_names` and the `NeverReadProviderKeys` deny are unchanged). A tfvars that still sets `systems_import` keeps importing those routes. `enable_discord_egress`, `enable_github_egress` and `signin_egress_providers` keep adding the same gatekeeper-egress routes: they come from a built-in catalog in `iam.tf`, and a `systems_import` route with the same id replaces the built-in one.

Operator notice: the only task-definition change is the `FACTORY_SYSTEMS_IMPORT` value. The control plane runs as a single task, which stops before the new one starts, so every existing install restarts once on apply.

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

## Reserved prefix for systems added at runtime (`runtime_secret_prefix`)

The credentials of systems an admin adds in the console live in Secrets Manager under one reserved prefix, `factory/<environment>/runtime/` (the segment is `runtime_secret_prefix`, default `runtime`), so adding a system needs no Terraform change. Access is one-way:

- The control plane may only write there (`PutSecretValue`, `CreateSecret`, `DescribeSecret`) and is explicitly denied reading (`NeverReadRuntimeSecrets`). The Keymaster's allow on the factory secret wildcard (`KeymasterAgentSecrets`) is unchanged and stays write-only (no read action), so it cannot read the prefix either.
- The agent start-up role and the agent role boundary explicitly deny reading and creating under the prefix, whatever inline policy an agent role is given.
- The gatekeeper-egress is the only reader, through its existing allow on the factory prefix (no new Allow).
- `held_secret_names` and the `NeverReadProviderKeys` deny are unchanged. A secret under the reserved prefix is never injected into an agent container (the ecs.tf agent secrets filter and `agentContainerSecrets` skip it) and is held by the control plane (pre-flight never reads it). If `FACTORY_RUNTIME_SECRET_PREFIX` is unset, only the name list is in force (fail-open, by design).
- The control plane and the gatekeeper-egress receive the prefix as one new environment entry, `FACTORY_RUNTIME_SECRET_PREFIX`.

**Deploy point: one-time restart.** The new environment entry changes the control-plane task definition. The control plane is a single task that stops before the new one starts, so every existing install restarts once on the apply that carries this change (the gatekeeper-egress task rolls too). Before applying, check that the plan shows only `FACTORY_RUNTIME_SECRET_PREFIX` as a task-definition difference for those two tasks. Do not change `runtime_secret_prefix` after secrets exist under it: they would be orphaned.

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
- `cloudflare_admin_emails`: comma-separated emails the Cloudflare Access policy admits to the front door (used only when `cloudflare_zone_id` is set). It grants no factory role: admins come from stored role assignments. See "Rename: admin_emails to cloudflare_admin_emails" below.
- `admin_emails`: deprecated alias of `cloudflare_admin_emails`; the two lists are merged. Setting it still works and plans a warning (`check.admin_emails_deprecated`).
- Access service tokens authenticate as `cloudflare-service:<common name>` with no roles; machine callers also send a factory bearer token.

### Rename: admin_emails to cloudflare_admin_emails

`admin_emails` only ever fed the Cloudflare Access allow list (the control plane no longer reads roles from it), so it is now `cloudflare_admin_emails`. The old name keeps working as a deprecated alias: both lists are merged, the Access policy is unchanged, and the plan prints a deprecation warning while `admin_emails` is set. To migrate, rename the key in your tfvars:

```hcl
cloudflare_admin_emails = "admin@example.com"
```

The control plane no longer receives `FACTORY_ADMIN_EMAILS`. That changes the control-plane task definition, so the next apply rolls the control plane once: the single task stops before the new one starts, so every existing install restarts once (a short outage). Apply in a quiet window. With no Cloudflare zone, the removed environment entry is the only plan difference. The alias will be removed in a later change.

## First admin (bootstrap token)

- `bootstrap_token_sha256`: lowercase hex SHA-256 of a one-time token, or empty (default). `bootstrap_token_expires_at`: the UTC expiry (`2026-01-01T00:00:00Z`), set exactly when the digest is set. They reach the control plane as `FACTORY_BOOTSTRAP_TOKEN_SHA256` and `FACTORY_BOOTSTRAP_TOKEN_EXPIRES_AT`; only the digest is ever configured, never the token. The installer sets them (`packages/installer/README.md`, "First admin"). With the digest empty, `POST /api/v1/setup/bootstrap` answers 404. Once an admin exists the route answers `409 bootstrap_closed`, so leaving the digest in place after use is harmless, and the installer removes it on the next apply.

## First-run setup code (Terraform-only install)

Without the installer, nothing issues the code that proves you own a new factory. After the apply, print the command and run it from a checkout of this repository with your own AWS credentials (the factory's tasks can neither read nor write the code):

```
terraform output setup_code_command
# node scripts/issue-setup-code.mjs --deployment factory-prod --environment prod --region us-east-1 --api-host api.example.com
```

The script writes `factory/<environment>/SETUP_CODE_DIGEST` and `SETUP_CODE` and prints the code once (valid 24 hours by default; `--ttl-hours 1-168`). It never prints the code again; only its digest persists beside it. If the code was already used, or one already exists, it refuses and names `--reissue`; add that flag to replace the code (the old one stops working at once). `--profile <name>` selects an AWS CLI profile. Design: `docs/design/first-run-setup.md`.

## Images and the private registry

Every task image comes from a variable (`control_plane_image`, `gatekeeper_egress_image`, `gatekeeper_ingress_image`, `console_image`, `shared_runtime_image`, `otel_collector_image`) and must be in this account's private ECR: the service and agent subnets have no route to `public.ecr.aws` (no NAT or internet gateway is added for them; the edge subnets' internet gateway serves only the load balancer and the egress point). Pulls use the `ecr.api` and `ecr.dkr` interface endpoints (private DNS, reachable from the whole VPC on 443) and the S3 gateway endpoints on the service and agent route tables. This module owns the private repositories (`factory-control-plane`, `-gatekeeper-ingress`, `-gatekeeper-egress`, `-garrison`, `-agent-runtime`, `-console`, `-otel-collector`). The installer copies a release's public images into them by digest before the apply (`packages/installer/README.md`, "Images: private ECR only"); a team that applies this module by hand copies them itself and passes the private URIs. `otel_collector_image` still defaults to the public AWS image for that case; set it to your private copy on a deployment without internet egress. A repository an older deployment made by hand (for example `factory-console`) needs `terraform import 'aws_ecr_repository.repo["console"]' factory-console` once; the installer does it for you.

## Cost notes

At the defaults (`dual_homed`) there are no NAT gateways. Fixed costs are the ALB, the seven interface endpoints (billed hourly per AZ, two AZs; see [Interface endpoints and their cost](#interface-endpoints-and-their-cost)), EFS, and the always-on control plane, gatekeeper-egress and gatekeeper-ingress tasks. Agents cost nothing while idle.
