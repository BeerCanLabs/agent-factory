# AWS ↔ GCP landing zone mapping (private-network design)

This doc covers how each part of the AWS landing zone (`landing-zones/aws`) maps to the GCP landing zone (`landing-zones/gcp`). Both modules share one installer flow: the same prompts, the same local config store (`~/.config/beercanlabs-factory/deployments/<id>.json`), the same plan-mode stateful-destroy guard, and the same variable names (`egress_mode`, `base_domain`, `auth_hostname`, `api_hostname`, `acknowledge_no_egress`).

Anything marked **⚠ differs** below either can't be matched exactly or behaves differently on GCP.

## Network

| Concern | AWS | GCP | Notes |
|---|---|---|---|
| VPC | `aws_vpc` (one CIDR) | Custom-mode `google_compute_network` | GCP VPCs are global and subnets are regional. |
| Subnets | Service, agent and egress subnets per AZ | `services`, `agents` and `egress` subnets in one region | A GCP subnet spans every zone in its region, so no per-AZ duplication is needed. |
| Route tables | A route table per subnet. Agents get local + S3 only (`agents-no-egress`). | No per-subnet route tables. Routes are VPC-wide. Agent isolation comes from **firewall egress rules** keyed by the network tag `factory-agent`: deny `0.0.0.0/0`, then allow tcp/443 to `199.36.153.8/30` and tcp/8081 to gatekeeper-egress. | **⚠ differs.** Isolation is a firewall property, not a missing route. A default internet route exists in the VPC, but agents are firewalled off it. |
| Security groups | Stateful per-ENI SGs that reference other SGs | Stateful VPC firewall rules scoped by network tags or service accounts | **⚠ differs.** Firewall rules can't use "SG A → SG B" references. Use tags/SAs or CIDRs. Cloud Run Direct VPC egress supports network tags. |
| Internet egress, dev default | `dual_homed`: the gatekeeper-egress EC2 instance gets a second ENI in a public subnet with an Elastic IP | `dual_homed`: the gatekeeper-egress VM's **nic0 sits in a separate edge VPC** with a static IP and a priority-0 deny-all ingress rule. nic1 is in the factory egress subnet. | **⚠ differs.** GCP requires **each NIC in a different VPC**, so an edge VPC is needed. A multi-NIC VM's default route uses nic0, so the guest adds a return route for the factory supernet via nic1. |
| Internet egress, enterprise | NAT gateway scoped to the gatekeeper-egress subnet | Cloud NAT with `LIST_OF_SUBNETWORKS` = the egress subnet only | Cloud NAT is a managed control-plane feature, not an appliance. No hourly NAT gateway charge, only per-VM and data fees. |
| Internet egress, `none` | No route | No NAT and no edge VPC | Both need `acknowledge_no_egress = true`. Validation and CI flag it otherwise. |
| VPC endpoints (ecr, secretsmanager, logs, bedrock-runtime, S3 gateway endpoint) | Interface and gateway endpoints in the agent subnets | **Private Google Access** on every subnet, plus a private DNS zone that maps `*.googleapis.com` to `private.googleapis.com` (199.36.153.8/30) | PSC endpoints are an option for a fixed internal IP. PGA covers Artifact Registry, Secret Manager, Logging, GCS and Vertex with one range. |
| Service discovery (Cloud Map) | `*.factory.local` private namespace | Cloud Run `*.run.app` internal URLs (ingress `internal`) and the gatekeeper-egress VM's fixed internal IP (`egress_cidr` + 10). Service Directory isn't needed. | **⚠ differs.** Cloud Run URLs are HTTPS hostnames, not task IPs. |
| DNS (Route 53 / Cloudflare) | Cloudflare records to the ALB, proxied | `dns_provider = external` (default): the installer creates the A and cert-validation CNAME records from the `dns_records` output at the adopter's DNS host (Cloudflare, Route 53). `dns_provider = cloud_dns`: the module creates them in an existing public managed zone (`dns_managed_zone`). Private zones for `googleapis.com` and `run.app` map both to `private.googleapis.com`. | GCP certificates use Certificate Manager **DNS authorization** (a CNAME), so they issue behind a proxied record. |

## Front door

| Concern | AWS | GCP | Notes |
|---|---|---|---|
| Load balancer | ALB with host-header rules for `auth.` and `api.`, and a fixed-response 404 default | Global external Application LB (`EXTERNAL_MANAGED`). The URL map has one host rule for `auth.`/`api.`. The **default route aborts with 404** through fault injection. | The behavior matches: an unknown host never reaches a backend. |
| Edge allowlist | ALB SG allows the Cloudflare ranges | Cloud Armor policy allows `ingress_cidrs` and denies everything else with 403 | `/0` is refused in both. |
| Unknown hosts in the app | `FACTORY_ALLOWED_HOSTS` on the control plane (auth, api and `extra_public_hostnames`) | Same env var and the same host list | This is shared control-plane code. |
| Webhooks (`api./api/v1/hooks/*`) | Path on the api host to the control plane; Cloudflare Access bypass for signature-verified hooks | Same path on the api host to the control plane, which forwards to the internal-only gatekeeper-ingress at its deterministic `run.app` URL (`GATEKEEPER_INGRESS_URL`). | The gatekeeper-ingress wake path is preserved. **⚠ differs:** the internal call only stays inside the VPC because of the private `run.app` DNS zone. Without it, `ingress = internal` would reject it. |
| TLS | ACM | Certificate Manager map with DNS-authorized certs | The `dns_records` output lists the A and CNAME records. |

## Compute

| Concern | AWS | GCP | Notes |
|---|---|---|---|
| Control plane, console, gatekeeper-ingress | ECS Fargate services with no public IP | Cloud Run services, ingress `internal`/`internal-and-LB`, Direct VPC egress on the `services` subnet | **⚠ differs.** A Cloud Run service on `PRIVATE_RANGES_ONLY` sends public traffic out through Google-managed egress, not a customer IP. It never has an IP of its own. Forcing it through gatekeeper-egress needs `ALL_TRAFFIC` plus proxy support in the service (follow-up). |
| Single ledger writer | `deployment_minimum_healthy_percent = 0`, max 100 | `max_instance_count = 1` plus the ledger lease | Same semantics. |
| gatekeeper-egress | EC2 instance (dual-homed) or Fargate | Container-Optimized OS VM, so it can own the static IP | Cloud Run can't hold a dedicated egress IP without Cloud NAT. |
| Agents (cartridges) | Fargate `run-task` on no-egress subnets with a per-task ENI | Cloud Run **Jobs** on the `agents` subnet with Direct VPC egress `ALL_TRAFFIC` and tag `factory-agent` | **⚠ differs.** (1) Fargate gives each task its own ENI and SG. Cloud Run Jobs share the subnet, and isolation comes from tag-scoped firewall rules, so all agents share one policy. (2) A `run-task` override, such as env or command per run, maps to Cloud Run Jobs **execution overrides**, which are limited to args, env and task count. (3) Cold start and max run duration differ: Jobs allow up to 24h per task. |
| EC2 capacity provider | ASG-backed ECS capacity provider | GCE managed instance group | Only needed if agents move off Cloud Run. The default design doesn't use it. |
| Images (ECR) | ECR private repos | Artifact Registry `platform` repo with immutable tags. The installer mirrors release images **by digest** with `crane copy`. | GCP runs byte-identical images. |

## Data, secrets and identity

| Concern | AWS | GCP | Notes |
|---|---|---|---|
| Ledger and state (EFS) | EFS mounted at `/data` | GCS bucket `state`, versioned with `prevent_destroy`, mounted at `/data` through Cloud Run GCS FUSE. A separate WORM ledger bucket holds the retention copy. | **⚠ differs.** GCS FUSE has no POSIX append or locking. Single-writer behavior relies on `max_instance_count = 1` plus the ledger lease, and appends rewrite objects. **Filestore option:** a Zonal instance can be 100 GiB to 10 TiB, about $20/instance/mo + $0.12/GiB-mo + IOPS, about $61/mo at the 100 GiB minimum, because instances under 1 TiB need custom performance with at least 2,000 IOPS ($20 + $12 + about $29). Basic HDD has a **1 TiB minimum, about $164/mo**. Basic SSD has a 2.5 TiB minimum, about $768/mo. For a dev factory, use GCS. Move to Zonal Filestore over NFS (Cloud Run supports NFS mounts with Direct VPC egress) if ledger write rates need real appends. |
| Agent memory | S3 bucket | GCS `mind` bucket with `prevent_destroy` | |
| Secrets | Secrets Manager, name-prefixed, read per task role | Secret Manager, name-prefixed, conditional IAM on the name (`*_API_KEY`, `*_DISCORD_BOT_TOKEN`) | Equivalent. The installer generates the platform secrets from stdin and never prints them. |
| Workload identity | ECS task role through the container credentials endpoint (the agent IMDS is blocked) | A service account per service, per agent job and for the gatekeeper VM, through the metadata server | **⚠ differs.** The GCE/Cloud Run metadata server (169.254.169.254) is always reachable and can't be firewalled. A compromised agent can mint tokens for its own SA. Keep agent SAs minimal: their own mind prefix and own secrets only. |
| CI and deploy identity | GitHub OIDC to an IAM role | Workload Identity Federation (`bootstrap/`) | The local installer uses the adopter's `gcloud` user credentials plus ADC instead. |
| Models | Bedrock through the `bedrock-runtime` endpoint | Vertex AI (`aiplatform.googleapis.com`) through PGA, called by gatekeeper-egress's SA | Model catalogs differ by vendor. The catalog is configured per deployment. |

## Rough monthly cost, dev, idle (public list prices, us-east-1 and us-central1)

| Item | AWS | GCP |
|---|---|---|
| Egress, dual-homed | t3.small (module default `egress_instance_type`) about $15 + public IPv4 $3.65 | e2-small about $12 + static IP $3.65 |
| Egress, nat | NAT gateway about $33 + $0.045/GB | Cloud NAT about $1 per VM + $0.045/GB |
| Front door | ALB about $16 + LCU | Forwarding rule about $18 + data |
| Endpoints | Interface endpoints about $7.30 each per AZ | $0 (PGA) |
| Ledger store | EFS, pay per GB used | GCS, about $0.02/GB (Filestore Zonal at the 100 GiB minimum is about $61) |
