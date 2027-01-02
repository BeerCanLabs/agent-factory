variable "project_id" {
  type        = string
  description = "GCP Project ID for the Agent Factory."
}

variable "region" {
  type    = string
  default = "us-central1"
}

variable "environment" {
  type    = string
  default = "prod"
}

variable "control_plane_image" {
  type        = string
  description = "Control plane container image URI. Set to empty string to skip Cloud Run service creation."
  default     = ""
}

variable "control_plane_cpu" {
  type        = string
  description = "CPU limit for the control-plane Cloud Run service."
  default     = "2000m"
}

variable "control_plane_memory" {
  type        = string
  description = "Memory limit for the control-plane Cloud Run service."
  default     = "4Gi"
}

variable "control_plane_max_old_space_mb" {
  type        = number
  description = "Node.js V8 --max-old-space-size heap limit (MiB) for the control-plane process."
  default     = 3072
}

variable "gatekeeper_egress_image" {
  type    = string
  default = ""
}

variable "gatekeeper_ingress_image" {
  type    = string
  default = ""
}

variable "console_image" {
  type        = string
  description = "Console (dashboard) container image URI."
  default     = ""
}

variable "ingress_mode" {
  description = "Who may reach the external load balancer (A1). A deployment choice that must be made explicitly. cloudflare: only the CDN's published ranges in ingress_cidrs, so nobody can bypass the CDN's WAF by calling the origin directly. cidrs: only the ranges in ingress_cidrs (your own proxy, VPN or office). open: any source (all IPv4 and IPv6); the Host allowlist, the fixed 404 and sign-in still apply, but the origin is exposed to direct internet traffic."
  type        = string
  validation {
    condition     = contains(["cloudflare", "cidrs", "open"], var.ingress_mode)
    error_message = "ingress_mode must be cloudflare, cidrs or open."
  }
}

variable "ingress_cidrs" {
  description = "CIDR blocks allowed to reach the external load balancer when ingress_mode is cloudflare or cidrs (for example Cloudflare's published ranges). Must be empty when ingress_mode is open. A /0 is never accepted here."
  type        = list(string)
  default     = []
  validation {
    condition     = var.ingress_mode == "open" ? length(var.ingress_cidrs) == 0 : (length(var.ingress_cidrs) > 0 && alltrue([for c in var.ingress_cidrs : can(cidrhost(c, 0)) && !can(regex("/0$", c))]))
    error_message = "ingress_cidrs must be empty when ingress_mode is open; otherwise non-empty valid CIDRs, none of them /0 (use ingress_mode = \"open\" to allow any source)."
  }
}

variable "base_domain" {
  description = "Deployment base domain. The LB answers only auth.<base_domain> and api.<base_domain>; every other Host gets 404."
  type        = string
  default     = ""
}

variable "auth_hostname" {
  description = "Override for the auth hostname (default auth.<base_domain>)."
  type        = string
  default     = ""
}

variable "api_hostname" {
  description = "Override for the api hostname (default api.<base_domain>)."
  type        = string
  default     = ""
}

variable "console_hostname" {
  description = "Console head hostname (installer proposes factory.<base_domain>, or garrison.<base_domain> for the 3D head). The console runs outside the factory VPC (no VPC access) as a client of auth./api.; empty = no console route."
  type        = string
  default     = ""
}

variable "enable_overworld" {
  description = "Opt-in (mirrors AWS): install the console's Overworld head. Off by default; the console shows only installed heads."
  type        = bool
  default     = false
}

variable "environment_label" {
  description = "Badge the console header shows (max 32 characters). Empty: \"GCP <ENVIRONMENT>\" from var.environment."
  type        = string
  default     = ""
  validation {
    condition     = length(var.environment_label) <= 32
    error_message = "environment_label must be at most 32 characters."
  }
}

variable "enable_console" {
  description = "Opt-in (mirrors AWS enable_garrison): serve the console head at console_hostname. Off by default; the installer turns it on when the adopter keeps a console hostname."
  type        = bool
  default     = false
}

variable "extra_public_hostnames" {
  description = "Opt-in extra front-door hosts routed to the control plane like auth/api (same as AWS). Every other host gets the LB's fixed 404."
  type        = list(string)
  default     = []
}

variable "dns_provider" {
  description = "Who creates the DNS records: cloud_dns (this module, in dns_managed_zone) or external (the installer creates them at Cloudflare/Route 53 from the dns_records output)."
  type        = string
  default     = "external"
  validation {
    condition     = contains(["cloud_dns", "external"], var.dns_provider)
    error_message = "dns_provider must be cloud_dns or external."
  }
}

variable "dns_managed_zone" {
  description = "Existing Cloud DNS public managed zone name that serves base_domain (required when dns_provider = cloud_dns)."
  type        = string
  default     = ""
}

variable "dns_project_id" {
  description = "Project holding dns_managed_zone (default: project_id)."
  type        = string
  default     = ""
}

variable "egress_mode" {
  description = "Internet egress for gatekeeper-egress: dual_homed (default, edge-VPC NIC + static IP), nat (enterprise, Cloud NAT on the egress subnet only), none (requires acknowledge_no_egress)."
  type        = string
  default     = "dual_homed"
  validation {
    condition     = contains(["dual_homed", "nat", "none"], var.egress_mode)
    error_message = "egress_mode must be dual_homed, nat or none."
  }
}

variable "acknowledge_no_egress" {
  description = "Must be true when egress_mode = none."
  type        = bool
  default     = false
}

variable "vpc_supernet" {
  description = "Range covering every factory VPC subnet (used for the gatekeeper-egress return route)."
  type        = string
  default     = "10.0.0.0/16"
}

variable "services_cidr" {
  type    = string
  default = "10.0.1.0/24"
}

variable "agents_cidr" {
  type    = string
  default = "10.0.2.0/24"
}

variable "egress_cidr" {
  type    = string
  default = "10.0.3.0/28"
}

variable "edge_cidr" {
  description = "Edge VPC subnet for the dual-homed gatekeeper-egress NIC (separate VPC; may overlap nothing in the factory VPC)."
  type        = string
  default     = "10.255.0.0/28"
}

variable "zone_suffix" {
  description = "Zone letter for the gatekeeper-egress VM (for example b for us-east1-b). Empty (default): the region's first zone that is UP. Not every region has an -a zone (us-east1 starts at -b)."
  type        = string
  default     = ""
}

variable "gatekeeper_egress_machine_type" {
  type    = string
  default = "e2-small"
}

variable "access_team_domain" {
  description = "Cloudflare Access team domain (e.g. beercanlabs.cloudflareaccess.com) for A2 JWT verification."
  type        = string
  default     = ""
}

variable "access_aud" {
  description = "Cloudflare Access Application Audience (AUD) tag for A2 JWT verification."
  type        = string
  default     = ""
}

variable "admin_emails" {
  description = "Comma-separated operator emails granted the admin role when verified by Access (A2)."
  type        = string
  default     = ""
}

variable "bootstrap_token_sha256" {
  description = "SHA-256 (hex) of the one-time first-admin bootstrap token the installer minted. Never the token itself. Empty once the first admin exists (#865)."
  type        = string
  default     = ""
  validation {
    condition     = var.bootstrap_token_sha256 == "" || can(regex("^[0-9a-f]{64}$", var.bootstrap_token_sha256))
    error_message = "bootstrap_token_sha256 must be empty or a 64-character lowercase hex SHA-256 digest."
  }
}

variable "bootstrap_token_expires_at" {
  description = "RFC 3339 expiry (UTC, Z suffix) of the bootstrap token. Set exactly when bootstrap_token_sha256 is set."
  type        = string
  default     = ""
  validation {
    condition     = (var.bootstrap_token_sha256 == "") == (var.bootstrap_token_expires_at == "") && (var.bootstrap_token_expires_at == "" || can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$", var.bootstrap_token_expires_at)))
    error_message = "bootstrap_token_expires_at must be set exactly when bootstrap_token_sha256 is set."
  }
}

variable "agents" {
  description = "Static cartridges declared at Terraform time. Each gets its own Cloud Run Job and Service Account. Dynamic (PaaS) agents are provisioned by the control plane at runtime — those do NOT appear here."
  type = map(object({
    image   = string
    cpu     = optional(string, "1000m")
    memory  = optional(string, "512Mi")
    secrets = optional(list(string), [])
  }))
  default = {}
}

variable "provider_secret_names" {
  description = "Names of provider API-key secrets in Secret Manager (e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY, XAI_API_KEY). Only the gatekeeper-egress SA reads these (S1)."
  type        = list(string)
  default     = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "XAI_API_KEY"]
}

variable "discord_secret_name" {
  description = "Name of the Discord bot token secret in Secret Manager. Leave empty to deploy gatekeeper-ingress in sleeping mode (no Discord app required at factory build)."
  type        = string
  default     = ""
}

variable "agent_source_token_secret_name" {
  description = "Secret Manager secret name holding the read-only GitHub PAT for cloning private agent and skill repositories during Cloud Build admission."
  type        = string
  default     = ""
}

variable "agent_source_token_hosts" {
  description = "Git hosts that may receive the agent source token during admission and skill checks (S1)."
  type        = list(string)
  default     = ["github.com"]
}

variable "oidc_issuer" {
  description = "OIDC issuer URL for control-plane auth (e.g. https://accounts.google.com)"
  type        = string
  default     = ""
}

variable "oidc_audience" {
  type    = string
  default = ""
}

variable "oidc_roles_claim" {
  type    = string
  default = "roles"
}

variable "trace_prompts" {
  type    = bool
  default = false
}

variable "ledger_retention_days" {
  type    = number
  default = 365
}

variable "model_catalog" {
  description = "JSON model catalog (M1-M3) served by both the control plane and the Executive inside gatekeeper-egress (supports Vertex AI and API-key providers). Empty by default ({}): a new install starts with no models, and the admin sets up providers and models on first login. An operator may optionally seed models here."
  type        = string
  default     = "{}"
}

variable "default_model" {
  description = "Seed for the factory default model (DESIGN_AUTHORITY M2): used only until an admin sets the default, which is factory configuration. Empty means no seed."
  type        = string
  default     = ""
}

variable "systems_import" {
  description = "TRANSITIONAL (GAP-068, TSK-066): a JSON array of systems imported once into the factory's systems store as approved systems (an existing system is never overwritten). Defaults to empty: a new install starts with an empty catalog. Add a connector package when the adopter chooses that service. Removed once every deployment has imported them."
  type        = string
  default     = "[]"
}

variable "gatekeeper_egress_routes" {
  description = "JSON gatekeeper-egress model route config passed to FACTORY_GATEKEEPER_EGRESS_ROUTES. Non-model routes are factory data (§6.3.1 E10), maintained in the control plane."
  type        = string
  default     = "[{\"id\":\"models\",\"kind\":\"models\"},{\"id\":\"anthropic\",\"kind\":\"llm\",\"provider\":\"anthropic\",\"upstream\":\"https://api.anthropic.com\",\"credential\":{\"secret\":\"ANTHROPIC_API_KEY\",\"header\":\"x-api-key\"}},{\"id\":\"openai\",\"kind\":\"llm\",\"provider\":\"openai\",\"upstream\":\"https://api.openai.com\",\"credential\":{\"secret\":\"OPENAI_API_KEY\",\"header\":\"authorization\",\"format\":\"Bearer {}\"}},{\"id\":\"xai\",\"kind\":\"llm\",\"provider\":\"xai\",\"upstream\":\"https://api.x.ai\",\"credential\":{\"secret\":\"XAI_API_KEY\",\"header\":\"authorization\",\"format\":\"Bearer {}\"}}]"
}

variable "gatekeeper_egress_prices" {
  description = "JSON price map for budget tracking."
  type        = string
  default     = "{}"
}

variable "gcp_billing_project" {
  description = "The GCP project whose BigQuery billing export a gcp-sa-jwt egress route may query (read-only jobs/query), for example an agent's GCP spend report. Empty (default): no such call is allowed and those routes answer 503."
  type        = string
  default     = ""
  validation {
    condition     = var.gcp_billing_project == "" || can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.gcp_billing_project))
    error_message = "gcp_billing_project must be empty or a GCP project id (6-30 lowercase letters, digits and hyphens, starting with a letter)."
  }
}

variable "factory_login_base_url" {
  description = "Origin sign-in callbacks default to when a sign-in does not start on one of factory_login_allowed_origins (mirrors AWS). Empty: https://<auth_hostname>."
  type        = string
  default     = ""
}

variable "factory_login_allowed_origins" {
  description = "Origins a sign-in may start and finish on, so the host-only OAuth state cookie, the IdP callback and the session all share the host people browse (mirrors AWS). Register <origin>/api/v1/auth/<idp>/callback at the IdP for each. Empty: the auth host, plus the console host when the console is enabled."
  type        = list(string)
  default     = []
}

variable "agent_identity_project_id" {
  description = "Project that holds the agents' service accounts and nothing else (S1). The control plane administers accounts there and nowhere else. Its organization policy must allow its accounts to be used from another project (iam.disableCrossProjectServiceAccountUsage not enforced). The installer creates it."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.agent_identity_project_id)) && var.agent_identity_project_id != var.project_id
    error_message = "agent_identity_project_id must be a valid project id, and not the factory's own project."
  }
}

variable "lock_ledger_retention" {
  description = "Permanently lock the ledger bucket's retention. IRREVERSIBLE: nobody, Google support included, can shorten it, and the bucket and project cannot be deleted until every object has aged out. Off unless you choose it."
  type        = bool
  default     = false
}

variable "log_retention_days" {
  description = "How long Cloud Logging keeps the project's logs. 30 days carry no storage charge."
  type        = number
  default     = 30
  validation {
    condition     = var.log_retention_days >= 1 && var.log_retention_days <= 3650
    error_message = "log_retention_days must be between 1 and 3650."
  }
}

variable "console_min_instances" {
  description = "Console instances kept warm: 1 answers at once, 0 costs nothing while idle and starts on the first request."
  type        = number
  default     = 1
  validation {
    condition     = contains([0, 1], var.console_min_instances)
    error_message = "console_min_instances must be 0 or 1."
  }
}

variable "perimeter" {
  description = "Service perimeter that limits agents to this factory's Google-hosted services (E6). Needs an organization: access_policy_id is its Access Context Manager policy number, and operators are the identities (user:..., serviceAccount:...) that install the factory from outside. Null (default): no perimeter, and the installer warns."
  type = object({
    access_policy_id = string
    mode             = optional(string, "dry_run")
    operators        = list(string)
  })
  default = null
  validation {
    condition     = var.perimeter == null ? true : contains(["dry_run", "enforced"], var.perimeter.mode) && can(regex("^[0-9]+$", var.perimeter.access_policy_id)) && length(var.perimeter.operators) > 0
    error_message = "perimeter needs a numeric access_policy_id, mode dry_run or enforced, and at least one operator (without one, nobody could run Terraform again)."
  }
}

variable "perimeter_services" {
  description = "Google services the perimeter protects."
  type        = list(string)
  default = [
    "storage.googleapis.com", "run.googleapis.com", "secretmanager.googleapis.com", "artifactregistry.googleapis.com",
    "bigquery.googleapis.com", "pubsub.googleapis.com", "cloudbuild.googleapis.com", "logging.googleapis.com",
    "aiplatform.googleapis.com", "cloudfunctions.googleapis.com", "firestore.googleapis.com", "spanner.googleapis.com",
    "bigtable.googleapis.com", "sqladmin.googleapis.com", "cloudkms.googleapis.com", "compute.googleapis.com",
    "iam.googleapis.com", "iamcredentials.googleapis.com", "monitoring.googleapis.com",
  ]
}

variable "proxy_cidr" {
  description = "Range for the internal load balancer's proxies. Used only with a perimeter."
  type        = string
  default     = "10.0.4.0/24"
}

variable "enforce_declared_actions" {
  type        = bool
  default     = true
  nullable    = false
  description = "Refuse any action at a connected system that the agent does not declare or no admin has approved (E11). On by default. false records such actions and still sends them."
}

variable "gatekeeper_private_hosts" {
  description = "Private systems agents may reach through gatekeeper-egress, by name: host or host:port (E1). Every other private address is refused. Never an IP address, a wildcard, or a link-local or metadata name."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for h in var.gatekeeper_private_hosts : can(regex("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$", h)) && !can(regex("^[0-9.]+(:[0-9]+)?$", h)) && !startswith(h, "metadata")])
    error_message = "gatekeeper_private_hosts takes host names, optionally with a port: no IP address, wildcard or metadata name."
  }
}
variable "shared_runtime_image" {
  description = "Shared agent runtime container image URI pinned for configuration-hosted agents (CF6, RT1)."
  type        = string
  default     = ""
}

variable "workspace_image" {
  description = "RT10: the shared runtime with a workspace (runtimes/workspace), in this deployment's registry, by digest. An agent an admin gives a workspace runs it. Empty: no agent can be given one."
  type        = string
  default     = ""
  validation {
    condition     = var.workspace_image == "" ? true : can(regex("/factory-agent-runtime@sha256:[0-9a-f]{64}$", var.workspace_image))
    error_message = "workspace_image must be <registry>/factory-agent-runtime@sha256:<digest>."
  }
}

variable "workspace_cpu" {
  description = "RT10: the processor of a container with a workspace: 1024 is one, 2048 two, 4096 four."
  type        = number
  default     = 1024
  validation {
    condition     = contains([1024, 2048, 4096], var.workspace_cpu)
    error_message = "workspace_cpu is 1024, 2048 or 4096."
  }
}

variable "workspace_memory_mib" {
  description = "RT10: the memory of a container with a workspace, in MiB, a multiple of 1024. Half of it may hold the copied repositories and what a build makes. 2048 to 4096 with workspace_cpu 1024, 4096 to 8192 with 2048, 8192 to 16384 with 4096."
  type        = number
  default     = 4096
  validation {
    condition     = var.workspace_memory_mib % 1024 == 0 && var.workspace_memory_mib >= 2 * var.workspace_cpu && var.workspace_memory_mib <= 4 * var.workspace_cpu
    error_message = "workspace_memory_mib is a multiple of 1024 from 2 to 4 times workspace_cpu."
  }
}

variable "shared_runtime_commit" {
  description = "Full 40-character commit SHA corresponding to shared_runtime_image (CF6, RT1)."
  type        = string
  default     = ""
}

variable "shared_runtime_repo" {
  description = "Git repository URL corresponding to shared_runtime_image (CF6, RT1)."
  type        = string
  default     = ""
}

variable "repository_agent_ids" {
  description = "Comma-separated agent IDs allowed to be admitted from a git repository (CF6)."
  type        = string
  default     = ""
}

variable "console_extra_hostnames" {
  description = "Additional hostnames routed to the console Cloud Run service (e.g. a legacy dashboard alias)."
  type        = list(string)
  default     = []
}

variable "extra_service_hostnames" {
  description = "Map of additional front-door hostnames to existing Cloud Run v2 service names in var.region behind Cloud Armor."
  type        = map(string)
  default     = {}
}

variable "buzz_relay_url" {
  description = "Optional Buzz Tier 2 relay WebSocket URL (ws:// or wss://) for gatekeeper-ingress."
  type        = string
  default     = ""
}

variable "buzz_groups" {
  description = "Optional comma-separated NIP-29 group IDs for gatekeeper-ingress."
  type        = string
  default     = ""
}

variable "buzz_max_a2a_hops" {
  description = "Maximum agent-to-agent reply hops for Buzz group chat."
  type        = number
  default     = 6
}

variable "buzz_invite_code_secret_name" {
  description = "Optional Secret Manager secret name holding BUZZ_INVITE_CODE for gatekeeper-ingress."
  type        = string
  default     = ""
}


variable "cloud_task_limit" {
  description = "How many Cloud Run job executions this project can run at once in the region: its CPU quota divided by an agent job's CPU. The factory warns an admin at 80% of it and never holds a job back for it. 0 (default): not known, so the first warning is the cloud's own refusal."
  type        = number
  default     = 0
  validation {
    condition     = var.cloud_task_limit >= 0 && floor(var.cloud_task_limit) == var.cloud_task_limit
    error_message = "cloud_task_limit is a whole number, 0 or more."
  }
}

# ---- composable install options (Epic #1282 Slice 3). One module, independent knobs.
# Starter / Standard / Enterprise are installer presets that set these variables; Terraform
# never branches on a tier name. Defaults match today's no-tier shape so an existing install
# that does not choose a preset plans no unintended resource changes. -------------------

variable "enable_load_balancer" {
  description = "External Cloud Load Balancing in front of Cloud Run. Default true keeps today's front door. false lets callers use the Cloud Run service URL, or the Cloudflare tunnel when that sidecar is on. Independent of every other knob."
  type        = bool
  default     = true
}

variable "enable_cloud_armor" {
  description = "Cloud-native WAF: Cloud Armor policy attached to the load balancer. Active only when enable_load_balancer = true. Optional at any combination of the other knobs. Default true keeps today's Cloud Armor policy. Not mutually exclusive with enable_cloudflare_tunnel."
  type        = bool
  default     = true
}

variable "ingress_cpu_idle" {
  description = "Cloud Run CPU allocation for gatekeeper-ingress. false (default) = always-allocated ingress CPU, matching today's installs. true = request-only CPU. Cloud Run requires at least 1 vCPU when CPU is always allocated."
  type        = bool
  default     = false
}

variable "enable_cloudflare_tunnel" {
  description = "Cloudflare Free WAF path: when true, run cloudflared as a sidecar on gatekeeper-ingress. Optional at any combination of the other knobs, including together with Cloud Armor. The Cloudflare Tunnel token is read from GCP Secret Manager (cloudflare_tunnel_token_secret_name). The adopter hands the installer their tunnel token; the installer writes it into Secret Manager and passes the secret name here. Terraform never receives the token value. Default false."
  type        = bool
  default     = false
}

variable "cloudflare_tunnel_token_secret_name" {
  description = "GCP Secret Manager secret name holding the Cloudflare Tunnel token. The installer writes the adopter-supplied token into this secret during install and passes the name to Terraform. Never a plaintext token in tfvars. Empty (default) when the tunnel is off."
  type        = string
  default     = ""
  validation {
    condition     = !var.enable_cloudflare_tunnel || var.cloudflare_tunnel_token_secret_name != ""
    error_message = "enable_cloudflare_tunnel = true requires cloudflare_tunnel_token_secret_name (the Secret Manager name the installer writes)."
  }
}
