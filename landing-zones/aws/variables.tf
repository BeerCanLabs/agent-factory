variable "account_id" {
  type        = string
  description = "Target AWS account id."
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a valid 12-digit AWS account id."
  }
}

variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "az_count" {
  type        = number
  default     = 2
  description = "How many availability zones the factory spans (the first N AZs the region reports). Scales the service, agents and edge subnets, their route-table associations, the ALB subnets, the EFS mount targets and the interface endpoint subnets. 2 is the default; 1 is allowed on a new install; 3 adds a third AZ. Lowering it after apply is unsupported: it destroys the subnets and EFS mount targets of the removed zones. See MIGRATION-multi-az.md."
  validation {
    condition     = contains([1, 2, 3], var.az_count)
    error_message = "az_count must be 1, 2 or 3."
  }
  validation {
    condition     = var.existing_vpc_id == null || var.az_count >= 2
    error_message = "existing_vpc_id requires az_count of 2 or 3 (an Application Load Balancer needs subnets in at least two Availability Zones)."
  }
}

variable "environment" {
  type    = string
  default = "prod"
}

variable "ingress_mode" {
  type        = string
  description = "Who may reach the load balancer (§6.12 A1). A deployment choice that must be made explicitly. cloudflare: only the CDN's published ranges in ingress_cidrs, so nobody can bypass the CDN's WAF by calling the origin directly. cidrs: only the ranges in ingress_cidrs (your own proxy, VPN or office). open: any source (0.0.0.0/0 and ::/0); the Host allowlist, the fixed 404 and sign-in still apply, but the origin is exposed to direct internet traffic."
  validation {
    condition     = contains(["cloudflare", "cidrs", "open"], var.ingress_mode)
    error_message = "ingress_mode must be cloudflare, cidrs or open."
  }
}

variable "ingress_cidrs" {
  type        = list(string)
  default     = []
  description = "The only IPv4 sources allowed to reach the load balancer when ingress_mode is cloudflare or cidrs, for example https://www.cloudflare.com/ips-v4. Must be empty when ingress_mode is open. A /0 is never accepted here."
  validation {
    condition     = var.ingress_mode == "open" ? length(var.ingress_cidrs) == 0 : (length(var.ingress_cidrs) > 0 && alltrue([for c in var.ingress_cidrs : can(cidrhost(c, 0)) && !can(regex("/0$", c))]))
    error_message = "ingress_cidrs must be empty when ingress_mode is open; otherwise a non-empty list of IPv4 CIDRs, none of them /0 (use ingress_mode = \"open\" to allow any source)."
  }
}

variable "certificate_arn" {
  type        = string
  description = "ACM certificate for the control plane's HTTPS listener. There is no plain-HTTP listener."
  validation {
    condition     = can(regex("^arn:aws:acm:", var.certificate_arn))
    error_message = "certificate_arn must be an ACM certificate ARN; the control plane is HTTPS-only."
  }
}

variable "control_plane_image" {
  type    = string
  default = ""
}

variable "gatekeeper_ingress_image" {
  type    = string
  default = ""
}

variable "gatekeeper_egress_image" {
  type    = string
  default = ""
}

variable "agent_source_token_secret_arn" {
  type        = string
  default     = ""
  description = "Secrets Manager ARN of a read-only git token (e.g. a GitHub fine-grained PAT with Contents: read on the agent repositories) that the agent admission build uses to clone private agent repositories. Empty = public repositories only."
}

variable "agents" {
  description = "Cartridges to run as ECS task definitions. Each gets its own task role scoped to its mind prefix."
  type = map(object({
    image   = string
    secrets = optional(list(string), [])
    cpu     = optional(number, 512)
    memory  = optional(number, 1024)
  }))
  default = {}
  validation {
    # factory-agent-runtime is the shared agent runtime's registry (CF6, RT1); an agent named "runtime" would share it.
    condition     = !contains(keys(var.agents), "runtime")
    error_message = "an agent cannot be named \"runtime\": its registry factory-agent-runtime is the shared agent runtime's."
  }
}

variable "provider_secret_names" {
  description = "Credentials the gatekeeper-egress injects (S1; values set in Secrets Manager by an operator): model provider keys and shared workspace integrations such as Notion (§6.11 K5.5). Only the gatekeeper-egress can read them; they are never put in an agent task definition."
  type        = list(string)
  default     = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "NOTION_API_KEY", "MOTION_API_KEY"]
}

variable "runtime_secret_prefix" {
  description = "Reserved name segment for the credentials of systems an admin adds at runtime (E4). Secrets live under factory/<environment>/<this>/. The control plane and the Keymaster share one IAM role, which may write the prefix (create and put) but is explicitly denied reading it; the Keymaster's wildcard allow has no read action. The execution role and the agent role boundary explicitly deny both reading and creating. Only the gatekeeper-egress reads them. Changing it later orphans the secrets already stored under the old value."
  type        = string
  default     = "runtime"
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{0,30}$", var.runtime_secret_prefix))
    error_message = "runtime_secret_prefix is one lowercase segment (letters, digits and dashes, at most 31 characters, no slash)."
  }
}

variable "extra_provider_secret_names" {
  description = "Deployment-specific gatekeeper-held secrets (e.g. a private service's API token), merged with provider_secret_names. Same rules: only the gatekeeper-egress reads them, never an agent task definition. Until the Keymaster names every entry (TSK-071, GAP-073)."
  type        = list(string)
  default     = []
}

variable "systems_import" {
  description = "TRANSITIONAL (GAP-068, TSK-066): a JSON array of systems imported once into the factory's systems store as approved systems (actor migration:landing-zone; an existing system is never overwritten). Defaults to empty: a new install starts with an empty catalog. An install that already has seeded systems keeps them in the store; set this only to import more. The gatekeeper-egress receives none of them; the routes of enabled features (enable_discord_egress, enable_github_egress, signin_egress_providers) come from the built-in feature route catalog in iam.tf unless this value defines a route with the same id. Removed once every deployment has imported them."
  type        = string
  default     = "[]"
}

variable "extra_gatekeeper_egress_routes" {
  description = "TRANSITIONAL (GAP-068, TSK-066): a deployment's own routes, imported once into the factory's systems store with systems_import. Never given to the gatekeeper-egress. Removed once imported."
  type        = string
  default     = "[]"
  validation {
    condition     = can(tolist(jsondecode(var.extra_gatekeeper_egress_routes)))
    error_message = "extra_gatekeeper_egress_routes must be a JSON array of routes."
  }
}

variable "gatekeeper_egress_routes" {
  description = "JSON array of model gatekeeper-egress routes (anthropic, openai, models). Non-model routes are factory data (§6.3.1 E10), maintained in the control plane."
  type        = string
  default     = "[{\"id\":\"anthropic\",\"kind\":\"llm\",\"provider\":\"anthropic\",\"upstream\":\"https://api.anthropic.com\",\"credential\":{\"secret\":\"ANTHROPIC_API_KEY\",\"header\":\"x-api-key\"}},{\"id\":\"openai\",\"kind\":\"llm\",\"provider\":\"openai\",\"upstream\":\"https://api.openai.com\",\"credential\":{\"secret\":\"OPENAI_API_KEY\",\"header\":\"authorization\",\"format\":\"Bearer {}\"}},{\"id\":\"models\",\"kind\":\"models\"}]"
}


variable "enable_discord_egress" {
  description = "Add the Discord route (discord.com) to the gatekeeper-egress allowlist. Off by default; the allowlist adds no host for a disabled feature."
  type        = bool
  default     = false
}

variable "enable_github_egress" {
  description = "Add the GitHub route (api.github.com) to the gatekeeper-egress allowlist. Off by default."
  type        = bool
  default     = false
}

variable "signin_egress_providers" {
  description = "Sign-in providers whose hosts the gatekeeper-egress may reach. Only google is supported (accounts.google.com, oauth2.googleapis.com); any other provider is unsupported behind the gatekeeper-egress in island placement. Empty by default."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for p in var.signin_egress_providers : contains(["google"], p)])
    error_message = "signin_egress_providers supports only: google."
  }
}

variable "gatekeeper_egress_prices" {
  description = "JSON object of model -> USD per million tokens. Unpriced models are refused."
  type        = string
  default     = "{}"
}

variable "model_catalog" {
  description = "Models the factory model API offers (§6.9 M3): neutral name -> provider adapter, provider model id, region, optional Bedrock service tier, and USD per million tokens. Passed to the gatekeeper-egress as FACTORY_MODEL_CATALOG. Empty by default: a new install starts with no models, and the admin sets up providers and models on first login. An operator may optionally seed models here, with their prices (USD per million tokens)."
  type = map(object({
    provider    = string
    id          = string
    region      = optional(string)
    serviceTier = optional(string)
    price       = object({ inputPerMTok = number, outputPerMTok = number })
  }))
  validation {
    condition     = alltrue([for m in values(var.model_catalog) : m.serviceTier == null || (m.provider == "bedrock-converse" && contains(["default", "flex", "priority"], coalesce(m.serviceTier, "default")))])
    error_message = "serviceTier must be default, flex or priority, and only on bedrock-converse models."
  }
  default = {}
}

variable "gatekeeper_egress_count" {
  type        = number
  default     = 1
  description = "How many gatekeeper-egress tasks run. Honored only when egress_mode is nat or none. With dual_homed the service is forced to 1 task, pinned to service[0] (the gatekeeper-egress host), whatever this is set to. Must be at least 1: 0 would leave the platform with no egress."
  validation {
    condition     = var.gatekeeper_egress_count >= 1
    error_message = "gatekeeper_egress_count must be at least 1."
  }
}

variable "console_count" {
  type        = number
  default     = 1
  description = "How many console tasks run behind the load balancer. Raise only while FACTORY_CONSOLE_BEARER is off (the landing-zone default): with it on, console sessions live in task memory and the target group has no stickiness, so sign-in breaks across tasks. Must be at least 1."
  validation {
    condition     = var.console_count >= 1
    error_message = "console_count must be at least 1."
  }
}

variable "oidc_issuer" {
  type    = string
  default = ""
}

variable "oidc_audience" {
  type    = string
  default = ""
}

variable "oidc_roles_claim" {
  type    = string
  default = ""
}

# §6.12 A2: the identity-aware proxy's signed assertion. Both empty (the default) disables Access identity: only
# factory tokens authenticate, and nobody reaches the control plane as themselves through the dashboard.
variable "access_team_domain" {
  type        = string
  default     = ""
  description = "Cloudflare Access team domain, e.g. example.cloudflareaccess.com (issuer https://<domain>; keys from /cdn-cgi/access/certs). Empty disables Access identity."
}

variable "access_aud" {
  type        = string
  default     = ""
  description = "Cloudflare Access application audience tag(s), comma-separated; the assertion's aud must contain one. Empty disables Access identity."
}

variable "cloudflare_admin_emails" {
  type        = string
  default     = ""
  description = "Comma-separated emails admitted by the root Cloudflare Access application policy (who can reach the front door). Used only when cloudflare_zone_id is set. It grants no factory role: admins come from stored role assignments."
}

variable "admin_emails" {
  type        = string
  default     = ""
  description = "Deprecated alias of cloudflare_admin_emails; the two lists are merged. Use cloudflare_admin_emails. Setting this plans a warning (check admin_emails_deprecated). Not passed to the control plane."
}

variable "bootstrap_token_sha256" {
  type        = string
  default     = ""
  description = "SHA-256 (hex) of the one-time first-admin bootstrap token the installer minted. Never the token itself. Empty once the first admin exists; the control plane then has no bootstrap route (#865)."
  validation {
    condition     = var.bootstrap_token_sha256 == "" || can(regex("^[0-9a-f]{64}$", var.bootstrap_token_sha256))
    error_message = "bootstrap_token_sha256 must be empty or a 64-character lowercase hex SHA-256 digest."
  }
}

variable "bootstrap_token_expires_at" {
  type        = string
  default     = ""
  description = "RFC 3339 expiry of the bootstrap token (a short window after the install). Required when bootstrap_token_sha256 is set."
  validation {
    condition     = (var.bootstrap_token_sha256 == "") == (var.bootstrap_token_expires_at == "") && (var.bootstrap_token_expires_at == "" || can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$", var.bootstrap_token_expires_at)))
    error_message = "bootstrap_token_expires_at must be set (UTC, RFC 3339 with a Z suffix) exactly when bootstrap_token_sha256 is set."
  }
}

variable "cloudflare_zone_id" {
  type        = string
  default     = ""
  description = "Cloudflare Zone ID fronting the factory public endpoint (§6.12 A1, S5b). Empty (default) skips Cloudflare edge resource management in this module."
  validation {
    condition     = var.cloudflare_zone_id == "" || can(regex("^[0-9a-f]{32}$", var.cloudflare_zone_id))
    error_message = "cloudflare_zone_id must be empty or a 32-character lowercase hex Cloudflare Zone ID."
  }
}

variable "cloudflare_account_id" {
  type        = string
  default     = ""
  description = "Optional Cloudflare Account ID owning the zone's edge Worker. When empty, looked up automatically from cloudflare_zone_id."
  validation {
    condition     = var.cloudflare_account_id == "" || can(regex("^[0-9a-f]{32}$", var.cloudflare_account_id))
    error_message = "cloudflare_account_id must be empty or a 32-character lowercase hex Cloudflare Account ID."
  }
}

variable "cloudflare_hostname" {
  type        = string
  default     = ""
  description = "Public DNS hostname fronted by Cloudflare Access (e.g. factory.example.com). When empty, derived from factory_public_base_url."
  validation {
    condition     = var.cloudflare_hostname == "" || can(regex("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$", var.cloudflare_hostname))
    error_message = "cloudflare_hostname must be a bare lowercase DNS hostname without scheme, port, path, or wildcards."
  }
}

variable "cloudflare_access_allowed_email_domains" {
  type        = list(string)
  default     = []
  description = "Email domains admitted by the root Cloudflare Access application policy (§6.12 A1, D1). Never wildcard."
  validation {
    condition     = alltrue([for d in var.cloudflare_access_allowed_email_domains : can(regex("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\\.[a-z]{2,}$", lower(trimspace(d))))])
    error_message = "Each entry in cloudflare_access_allowed_email_domains must be a valid DNS domain without @ or wildcards."
  }
}

variable "cloudflare_access_allowed_emails" {
  type        = list(string)
  default     = []
  description = "Individual email addresses admitted by the root Cloudflare Access application policy in addition to cloudflare_admin_emails."
  validation {
    condition     = alltrue([for e in var.cloudflare_access_allowed_emails : can(regex("^[^@\\s*]+@[^@\\s*]+\\.[^@\\s*]+$", trimspace(e)))])
    error_message = "Each entry in cloudflare_access_allowed_emails must be a valid email address without wildcards."
  }
}

variable "cloudflare_access_service_token_ids" {
  type        = list(string)
  default     = []
  description = "Optional Cloudflare Access service token IDs permitted on the root Access application during S10 transition (D9: passes the door only, zero factory authority)."
  validation {
    condition     = alltrue([for id in var.cloudflare_access_service_token_ids : trimspace(id) != "" && !can(regex("\\*", id))])
    error_message = "cloudflare_access_service_token_ids entries must be non-empty Access service token IDs."
  }
}

variable "cloudflare_webhook_paths" {
  type        = list(string)
  default     = ["/api/v1/hooks/*"]
  description = "Signature-verified inbound webhook paths that bypass interactive Cloudflare Access (§6.12 A1, D22, TSK-285, TSK-286). Restricted strictly to /api/v1/hooks/* or /hooks/*."
  validation {
    condition     = alltrue([for p in var.cloudflare_webhook_paths : can(regex("^/(?:api/v1/)?hooks/(?:\\*|[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*(?:/\\*)?)$", p)) && !can(regex("(?:^|/)\\.\\.?($|/)", p)) && !can(regex("\\.\\.", p))])
    error_message = "cloudflare_webhook_paths may only contain canonical signature-verified webhook paths under /api/v1/hooks/ or /hooks/ with optional trailing /* (never mid-path wildcards, /*, /api/v1/*, or /ui)."
  }
}

variable "repository_agent_ids" {
  type        = string
  default     = ""
  description = "CF6: comma-separated agent ids admitted from repositories (FACTORY_REPOSITORY_AGENT_IDS on the control plane). Empty admits none."
}

variable "ledger_retention_days" {
  type        = number
  default     = 365
  description = "COMPLIANCE-mode retention for ledger checkpoints. Cannot be shortened once objects are written."
}

variable "config_noncurrent_retention_days" {
  type        = number
  default     = 365
  description = "§6.13 R1: how long the configuration bucket keeps superseded or deleted object versions for point-in-time restore."
  validation {
    condition     = var.config_noncurrent_retention_days >= 90
    error_message = "Keep non-current configuration versions for at least 90 days."
  }
}

variable "bedrock_guard_user_input" {
  description = "Tag the person's own text in Bedrock Converse requests as guardContent (GAP-419). Pair it with an account guardrail that guards messages selectively, so the guardrail checks the person's input and not the agent's own earlier answers resent as history. With a comprehensive guardrail it changes nothing. Off by default."
  type        = bool
  default     = false
}

variable "trace_prompts" {
  type    = bool
  default = false
}

variable "otel_collector_image" {
  type    = string
  default = "public.ecr.aws/aws-observability/aws-otel-collector@sha256:8aa9ea5f67b8d318f7d6af24677e3c70f7098bc0631147cb5fa91addbe980b06" # v0.43.3
}

variable "garrison_image" {
  type        = string
  description = "Docker image for Agent Garrison gaming interface and control deck"
  default     = ""
}
variable "console_image" {
  type        = string
  description = "Docker image for Factory Dashboard 2D UI"
  default     = ""
}

variable "console_extra_hostnames" {
  type        = list(string)
  description = "More hostnames the ALB forwards to the console (front-door D-7: auth.<domain>, api.<domain>, factory.<domain>). Each needs DNS through the identity-aware proxy and a listener certificate that covers it. Empty adds no rule."
  default     = []
  validation {
    condition     = length(var.console_extra_hostnames) <= 5 && alltrue([for h in var.console_extra_hostnames : can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", h))])
    error_message = "console_extra_hostnames takes at most 5 lowercase DNS hostnames (one ALB host condition)."
  }
}

variable "ledger_recover_seq" {
  description = "LG2: optional leftover from an earlier recovery. A failed ledger is archived on boot even when this does not match the failing seq."
  type        = string
  default     = ""
}

variable "ledger_recover_reason" {
  description = "LG2: optional reason recorded with the new segment. Empty uses an automatic recovery reason."
  type        = string
  default     = ""
}

variable "factory_public_base_url" {
  description = "Public origin of the factory for browser flows and third-party callbacks (Keymaster OAuth consent and callbacks §6.11, GitHub App manifest callback and webhook URL), e.g. https://factory.example.com. It must be a host whose /api/v1/* reaches the control plane without a Cloudflare Access login (the console host, which proxies /api/v1/*; agent-factory #526). Register <this>/api/v1/connections/<provider>/callback as a redirect URI on each OAuth client. Set cloudflare_hostname explicitly when this is not the Access-protected control-plane host. Empty disables consent links."
  type        = string
  default     = ""
}

variable "default_model" {
  description = "Seed for the factory default model (DESIGN_AUTHORITY M2): used only until an admin sets the default, which is factory configuration. Empty means no seed; must be in model_catalog when set."
  type        = string
  default     = ""
}

variable "agent_source_token_hosts" {
  type        = list(string)
  default     = ["github.com"]
  description = "Hosts the agent source token may be sent to. Admission and skill-check builds, and the control plane's skill.yaml fetch, clone any other host without it, so a registration can never send the token elsewhere."
}

variable "shared_runtime_image" {
  description = "The shared agent runtime image (runtimes/agent-runtime, DESIGN_AUTHORITY RT1) in this deployment's factory-agent-runtime registry, by tag (never a digest or :latest), the tag naming the commit it was built from. Agents created from a configuration run it, and an agent with skills is built on it. Empty: none can be created (the control plane answers 503)."
  type        = string
  default     = ""
  validation {
    condition     = var.shared_runtime_image == "" ? true : can(regex("/factory-agent-runtime:[A-Za-z0-9_.-]+$", var.shared_runtime_image))
    error_message = "shared_runtime_image must be <registry>/factory-agent-runtime:<tag>."
  }
}

variable "workspace_image" {
  description = "RT10: the shared runtime with a workspace (runtimes/workspace), in this deployment's factory-agent-runtime registry, by digest or by a tag. An agent an admin gives a workspace runs it. Empty: no agent can be given one."
  type        = string
  default     = ""
  validation {
    condition     = var.workspace_image == "" ? true : can(regex("/factory-agent-runtime(@sha256:[0-9a-f]{64}|:[A-Za-z0-9_.-]+)$", var.workspace_image))
    error_message = "workspace_image must be <registry>/factory-agent-runtime@sha256:<digest>, or with a :<tag>."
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
  description = "The full agent-factory commit shared_runtime_image was built from. Required when shared_runtime_image is set."
  type        = string
  default     = ""
  validation {
    condition     = var.shared_runtime_image == "" ? true : can(regex("^[0-9a-f]{40}$", var.shared_runtime_commit))
    error_message = "shared_runtime_commit must be the full 40-character commit of the runtime image."
  }
}

variable "shared_runtime_repo" {
  description = "The repository shared_runtime_commit is in."
  type        = string
  default     = "https://github.com/BeerCanLabs/agent-factory"
}

variable "factory_login_base_url" {
  description = "Origin people browse to sign in (the console host), e.g. https://console.example.com. Sign-in callbacks are <this>/api/v1/auth/<idp>/callback, so the session cookie lands on that host. Empty uses factory_public_base_url."
  type        = string
  default     = ""
}

variable "factory_login_allowed_origins" {
  description = "Extra origins a sign-in may start and finish on, e.g. [\"https://factory.example.com\", \"https://auth.example.com\"]. A sign-in started on one of these (or on factory_login_base_url) sends the IdP back to the same host, so the host-only OAuth state cookie, the callback and the session share it. Register <origin>/api/v1/auth/<idp>/callback at every IdP. Empty: only factory_login_base_url."
  type        = list(string)
  default     = []
}

variable "cors_denied_origins" {
  description = "Origins the control plane never grants CORS to, even when listed in factory_login_allowed_origins (for example a legacy console host that must stay same-origin). Empty (default): none. Each must be an https origin."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for o in var.cors_denied_origins : can(regex("^https://[a-z0-9.-]+(:[0-9]+)?$", o))])
    error_message = "cors_denied_origins entries must be https origins such as https://legacy.example.com."
  }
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

variable "buzz_relay_url" {
  description = "WebSocket URL (ws:// or wss://) of the Buzz NIP-29 relay (GAP-304). Empty leaves the gatekeeper-ingress Buzz head sleeping."
  type        = string
  default     = ""
  validation {
    condition     = var.buzz_relay_url == "" || can(regex("^wss?://", var.buzz_relay_url))
    error_message = "buzz_relay_url must be empty or a ws:// or wss:// URL."
  }
}

variable "buzz_groups" {
  description = "Comma-separated NIP-29 group IDs the gatekeeper-ingress Buzz head listens on. Empty keeps the Buzz head sleeping."
  type        = string
  default     = ""
}

variable "buzz_max_a2a_hops" {
  description = "Maximum autonomous bot-to-bot A2A hop count enforced by gatekeeper-ingress arbitration and gatekeeper-egress Buzz publishing (non-negative integer)."
  type        = number
  default     = 6
  validation {
    condition     = var.buzz_max_a2a_hops >= 0 && floor(var.buzz_max_a2a_hops) == var.buzz_max_a2a_hops
    error_message = "buzz_max_a2a_hops must be a non-negative integer."
  }
}

variable "buzz_invite_code_secret_arn" {
  description = "Optional AWS Secrets Manager ARN under factory/<env>/ for BUZZ_INVITE_CODE container secret injection on gatekeeper-ingress. Never store plaintext invite codes in git or Terraform state."
  type        = string
  default     = ""
  validation {
    condition     = var.buzz_invite_code_secret_arn == "" || can(regex("^arn:aws:secretsmanager:", var.buzz_invite_code_secret_arn))
    error_message = "buzz_invite_code_secret_arn must be empty or an AWS Secrets Manager ARN."
  }
}

# #723: 0.5 vCPU saturated under normal fleet load (the control plane does its AWS I/O through AWS CLI subprocesses).
# Fargate pairs 1 vCPU with 2-8 GB.
variable "control_plane_cpu" {
  type        = number
  default     = 1024
  description = "Fargate CPU units for the control-plane task (1024 = 1 vCPU)."
  validation {
    condition     = contains([256, 512, 1024, 2048, 4096, 8192, 16384], var.control_plane_cpu)
    error_message = "control_plane_cpu must be a Fargate CPU value: 256, 512, 1024, 2048, 4096, 8192 or 16384."
  }
}

variable "control_plane_memory" {
  type        = number
  default     = 2048
  description = "Memory (MiB) for the control-plane task; must be valid for control_plane_cpu on Fargate."
}

# ---- private network (installer / deployment config store) ------------------------------------------------------

variable "egress_mode" {
  type        = string
  default     = "dual_homed"
  description = "How platform services in the private service subnets reach the internet. dual_homed (default): the gatekeeper-egress EC2 host with eth1 + Elastic IP in an edge subnet. nat: enterprise opt-in dedicated NAT gateway. none: no route (needs acknowledge_no_egress)."
  validation {
    condition     = contains(["dual_homed", "nat", "none"], var.egress_mode)
    error_message = "egress_mode must be dual_homed, nat or none."
  }
  validation {
    condition     = var.egress_mode != "none" || var.acknowledge_no_egress
    error_message = "egress_mode = none leaves providers, Discord and model APIs unreachable; set acknowledge_no_egress = true to deploy it anyway (CI flags it)."
  }
}

variable "acknowledge_no_egress" {
  type    = bool
  default = false
}

variable "egress_instance_type" {
  type        = string
  default     = "t3.small"
  description = "dual_homed only: the gatekeeper-egress host. Needs 3 ENIs (eth0, eth1, the task's awsvpc interface)."
}

variable "auth_hostname" {
  type        = string
  description = "Public sign-in host (e.g. auth.example.com). With api_hostname, the only hosts the ALB serves by default."
  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", var.auth_hostname))
    error_message = "auth_hostname must be a fully qualified lowercase hostname."
  }
}

variable "api_hostname" {
  type        = string
  description = "Public API/MCP host (e.g. api.example.com)."
  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", var.api_hostname))
    error_message = "api_hostname must be a fully qualified lowercase hostname."
  }
}

variable "ui_hostname" {
  type        = string
  default     = ""
  description = "Public UI host (e.g. app.example.com), routed like auth/api. Empty adds no rule. On the island it is the third front-door hostname."
  validation {
    condition     = var.ui_hostname == "" || can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", var.ui_hostname))
    error_message = "ui_hostname must be empty or a fully qualified lowercase hostname."
  }
  validation {
    condition     = var.existing_vpc_service_placement != "island" || var.ui_hostname != ""
    error_message = "ui_hostname is required when existing_vpc_service_placement = \"island\" (the front door serves the UI, auth and API hostnames)."
  }
}

variable "certificate_domains" {
  type        = list(string)
  default     = []
  description = "Names (exact or one-label wildcard such as *.internal.example) the listener certificates cover. Island placement only: when set, planning fails unless the ui, auth and api hostnames are each covered. Empty skips the check."
}

variable "extra_public_hostnames" {
  type        = list(string)
  default     = []
  description = "Opt-in extra front-door hosts routed like auth/api. Every other host gets the ALB's fixed 404."
}

variable "enable_overworld" {
  type        = bool
  default     = false
  description = "Opt-in: install the console's Overworld head (/lens/overworld and its header link). Off by default; the console shows only installed heads."
}

variable "environment_label" {
  type        = string
  default     = ""
  description = "Badge the console header shows next to \"Agent Factory\" (max 32 characters). Empty: \"<CLOUD> <ENVIRONMENT>\" from var.environment, e.g. AWS PROD or AWS REHEARSAL."
  validation {
    condition     = length(var.environment_label) <= 32
    error_message = "environment_label must be at most 32 characters."
  }
}

variable "enable_garrison" {
  type        = bool
  default     = false
  description = "Opt-in: run Garrison and route garrison_hostname to it. Off by default."
}

variable "garrison_hostname" {
  type    = string
  default = ""
}

variable "enable_flow_logs" {
  type        = bool
  default     = true
  description = "VPC flow logs (all traffic) to CloudWatch Logs."
}

variable "dns_threat_detection" {
  type        = string
  default     = "off"
  description = "Route 53 Resolver DNS Firewall Advanced on the agents' VPC: off (default), alert (matches are marked in the DNS query log) or block. AWS bills a fixed hourly fee for each VPC (third-party figures: about $115 a month), so check the Route 53 price page first. Lookups are logged whatever this is set to."
  validation {
    condition     = contains(["off", "alert", "block"], var.dns_threat_detection)
    error_message = "dns_threat_detection must be off, alert or block."
  }
}

variable "enable_waf" {
  type        = bool
  default     = true
  description = "Optional AWS WAF on the ALB with the AWS managed common, known-bad-inputs and IP-reputation rule sets. Independent of every other option, including enable_cloudflare_tunnel and az_count. The ACL associates only when the ALB exists."
}

variable "vpc_endpoints_mode" {
  type        = string
  default     = "all"
  description = "Interface VPC endpoints in the factory-managed VPC. all (default): the seven Interface endpoints (ecr.api, ecr.dkr, secretsmanager, logs, bedrock-runtime, sts, ecs). minimal: only the four an agent or add-on task needs to start (ecr.api, ecr.dkr, logs, secretsmanager); platform services reach the other AWS APIs through the egress point. off: the old name for minimal. Agent subnets have no internet route in any mode (E6). The free S3 and DynamoDB Gateway endpoints are always on. Existing-VPC and island placement keep their own endpoint sets and ignore this knob."
  validation {
    condition     = contains(["all", "minimal", "off"], var.vpc_endpoints_mode)
    error_message = "vpc_endpoints_mode must be all or minimal (off is accepted as the old name for minimal)."
  }
}

variable "enable_container_insights" {
  type        = bool
  default     = true
  description = "CloudWatch Container Insights on the factory ECS cluster. Default true matches today's installs."
}

variable "enable_public_alb" {
  type        = bool
  default     = true
  description = "Public Application Load Balancer, its listeners, and the WAF association. Default true. false omits the public ALB. Island placement always keeps its internal ALB."
}

variable "cloudflared_image" {
  type        = string
  # 2025.8.1, by digest (every architecture), so the image cannot change under the tag.
  default     = "cloudflare/cloudflared@sha256:b77d84e8704db38db22c22661cf7e56468c526e3a6a5fe9c8b7c151452fa1472"
  description = "Image for the cloudflared sidecar on gatekeeper-ingress. Used only when enable_cloudflare_tunnel is true."
}

variable "enable_cloudflare_tunnel" {
  type        = bool
  default     = false
  description = "Run cloudflared as a sidecar on gatekeeper-ingress. The sidecar reads the Cloudflare Tunnel token from the Secrets Manager secret named by cloudflare_tunnel_token_secret_arn. The adopter hands the installer the tunnel token; the installer writes it into AWS Secrets Manager and passes the secret ARN here. Never put the token in tfvars or git. Default false. This module does not call the Cloudflare API."
}

variable "cloudflare_tunnel_token_secret_arn" {
  type        = string
  default     = ""
  description = "Secrets Manager ARN of the Cloudflare Tunnel token. Empty by default. Required when enable_cloudflare_tunnel is true. The installer stores the adopter-supplied tunnel token in AWS Secrets Manager during install and passes this ARN to Terraform; do not put the token in tfvars or git."
  validation {
    condition     = var.cloudflare_tunnel_token_secret_arn == "" || can(regex("^arn:aws:secretsmanager:", var.cloudflare_tunnel_token_secret_arn))
    error_message = "cloudflare_tunnel_token_secret_arn must be empty or an AWS Secrets Manager ARN."
  }
  validation {
    condition     = !var.enable_cloudflare_tunnel || var.cloudflare_tunnel_token_secret_arn != ""
    error_message = "enable_cloudflare_tunnel = true requires cloudflare_tunnel_token_secret_arn (the installer stores the adopter-supplied tunnel token in AWS Secrets Manager and passes the ARN)."
  }
}

# ---- safe cutover onto an existing deployment ------------------------------------------------------------------

variable "front_door_priority" {
  type        = number
  default     = 30
  description = "Lowest listener-rule priority the front-door (and control_plane_hostnames) rules may take. They take the next free priorities from here, skipping reserved_listener_priorities and the fixed rules (garrison 20, api hooks 25)."
}

variable "reserved_listener_priorities" {
  type        = list(number)
  default     = []
  description = "HTTPS listener-rule priorities held by rules this landing zone does not manage (for example another app's host rule on the same load balancer). Terraform never gives one of these to a rule of its own."
}

variable "control_plane_hostnames" {
  type        = list(string)
  default     = []
  description = "Opt-in hosts routed straight to the control plane (not through the console), for example an operator host behind an identity-aware proxy. They are added to the control plane's allowed hosts."
}

variable "unmatched_host_action" {
  type        = string
  default     = "not_found"
  description = "What the HTTPS listener does with a host no rule names. not_found (default): a fixed 404. control_plane: forward to the control plane (which still rejects hosts outside its allowed hosts), only to keep an older deployment's fall-through during a cut-over."
  validation {
    condition     = contains(["not_found", "control_plane"], var.unmatched_host_action)
    error_message = "unmatched_host_action must be not_found or control_plane."
  }
}

variable "service_key_secret_arns" {
  type        = map(string)
  default     = {}
  description = "Fresh install: the gatekeepers' service-key secret ARNs (keys GATEKEEPER_INGRESS and GATEKEEPER_EGRESS), set by the installer, which creates the secrets. Empty (default) looks the existing factory/<env>/FACTORY_KEY_* secrets up by name."
  validation {
    condition     = length(var.service_key_secret_arns) == 0 || (length(var.service_key_secret_arns) == 2 && alltrue([for k, a in var.service_key_secret_arns : contains(["GATEKEEPER_INGRESS", "GATEKEEPER_EGRESS"], k) && can(regex("^arn:aws:secretsmanager:", a))]))
    error_message = "service_key_secret_arns is empty or names exactly GATEKEEPER_INGRESS and GATEKEEPER_EGRESS with Secrets Manager ARNs."
  }
}

variable "seed_service_keys" {
  type        = bool
  default     = false
  description = "Fresh install: give the control plane the gatekeepers' service keys as FACTORY_SEED_KEY_* so it registers their hashes as machine keys at startup (idempotent). false (default) changes nothing on an existing deployment."
}

variable "alb_internal" {
  type        = bool
  default     = false
  description = "true makes the load balancer internal (private IPs only). Reach it over VPN, peering or a transit hub; ingress_cidrs must then list the private source ranges."
  validation {
    condition     = !var.alb_internal || var.ingress_mode == "cidrs"
    error_message = "alb_internal = true requires ingress_mode = \"cidrs\", with ingress_cidrs listing the private source ranges that reach the internal load balancer."
  }
}

variable "additional_certificate_arns" {
  type        = list(string)
  default     = []
  description = "Extra ACM certificates added to the HTTPS listener (SNI), one per additional hostname. certificate_arn stays the default certificate."
}

variable "vpc_cidr" {
  type        = string
  default     = "10.42.0.0/16"
  description = "VPC CIDR. Must be a /16 (subnets are carved as /24s) and must not overlap networks that route to an internal ALB."
  validation {
    condition     = can(cidrhost(var.vpc_cidr, 0)) && endswith(var.vpc_cidr, "/16")
    error_message = "vpc_cidr must be an IPv4 /16."
  }
}

# ---- existing-VPC (bring your own VPC) mode -----------------------------------------------------------------------
variable "existing_vpc_id" {
  type        = string
  default     = null
  description = "Reuse this VPC for every tier except agents (which run in an island VPC peered to it). null (default) keeps the factory-managed VPC. Requires egress_mode = nat."
  validation {
    condition     = var.existing_vpc_id == null || var.egress_mode == "nat"
    error_message = "existing_vpc_id requires egress_mode = nat: set egress_mode = \"nat\" (dual_homed and none are not supported with an existing VPC)."
  }
}

variable "existing_edge_subnet_ids" {
  type        = list(string)
  default     = []
  description = "Existing-VPC mode: one edge (ALB) subnet per AZ, in distinct AZs. Length must equal az_count."
  validation {
    condition     = var.existing_vpc_id == null || length(var.existing_edge_subnet_ids) == var.az_count
    error_message = "existing_edge_subnet_ids must have exactly az_count entries when existing_vpc_id is set."
  }
}

variable "existing_service_subnet_ids" {
  type        = list(string)
  default     = []
  description = "Existing-VPC mode: one private service subnet per AZ, in distinct AZs. Length must equal az_count."
  validation {
    condition     = var.existing_vpc_id == null || var.existing_vpc_service_placement == "island" || length(var.existing_service_subnet_ids) == var.az_count
    error_message = "existing_service_subnet_ids must have exactly az_count entries when existing_vpc_id is set and existing_vpc_service_placement is existing."
  }
  validation {
    condition     = var.existing_vpc_service_placement != "island" || length(var.existing_service_subnet_ids) == 0
    error_message = "existing_service_subnet_ids must be empty when existing_vpc_service_placement = \"island\" (the services run in the island VPC)."
  }
}

variable "existing_service_route_table_ids" {
  type        = list(string)
  default     = []
  description = "Existing-VPC mode: the route table of each service subnet (one per service subnet, never the VPC main table). Length must equal az_count."
  validation {
    condition     = var.existing_vpc_id == null || var.existing_vpc_service_placement == "island" || length(var.existing_service_route_table_ids) == var.az_count
    error_message = "existing_service_route_table_ids must have exactly az_count entries when existing_vpc_id is set and existing_vpc_service_placement is existing."
  }
  validation {
    condition     = var.existing_vpc_service_placement != "island" || length(var.existing_service_route_table_ids) == 0
    error_message = "existing_service_route_table_ids must be empty when existing_vpc_service_placement = \"island\" (the services run in the island VPC)."
  }
}

variable "island_vpc_cidr" {
  type        = string
  default     = null
  description = "Existing-VPC mode: CIDR of the island VPC that holds the agents. Must be an IPv4 /16 (subnets are carved as /24s) and must not overlap the existing VPC. vpc_cidr is ignored in this mode."
  validation {
    condition     = var.island_vpc_cidr == null ? true : (can(cidrhost(var.island_vpc_cidr, 0)) && endswith(var.island_vpc_cidr, "/16"))
    error_message = "island_vpc_cidr must be an IPv4 /16."
  }
}

# ---- island placement (existing-VPC mode) ---------------------------------------------------------------------------
variable "existing_vpc_service_placement" {
  type        = string
  default     = "existing"
  description = "Existing-VPC mode: where the platform services run. existing (default): in the existing VPC's service subnets, today's behaviour. island: in the island VPC with the agents; requires existing_vpc_id, island_vpc_cidr, egress_mode = nat, island_egress, ingress_mode = cidrs and a non-empty ingress_cidrs."
  validation {
    condition     = contains(["existing", "island"], var.existing_vpc_service_placement)
    error_message = "existing_vpc_service_placement must be existing or island."
  }
  validation {
    condition     = var.existing_vpc_service_placement != "island" || var.existing_vpc_id != null
    error_message = "existing_vpc_service_placement = \"island\" requires existing_vpc_id (island placement is an existing-VPC mode)."
  }
  validation {
    condition     = var.existing_vpc_service_placement != "island" || var.island_vpc_cidr != null
    error_message = "existing_vpc_service_placement = \"island\" requires island_vpc_cidr."
  }
  validation {
    condition     = var.existing_vpc_service_placement != "island" || var.egress_mode == "nat"
    error_message = "existing_vpc_service_placement = \"island\" requires egress_mode = \"nat\"."
  }
  validation {
    condition     = var.existing_vpc_service_placement != "island" || (var.ingress_mode == "cidrs" && length(var.ingress_cidrs) > 0)
    error_message = "existing_vpc_service_placement = \"island\" requires ingress_mode = \"cidrs\" with a non-empty ingress_cidrs (never cloudflare or open)."
  }
}

variable "island_egress" {
  type        = string
  default     = null
  description = "Island placement only: how the island reaches the internet. own_nat: a NAT gateway in the island VPC. operator_nat: the operator's existing NAT, reached over the peering. Required when existing_vpc_service_placement is island; ignored when it is existing."
  validation {
    condition     = var.island_egress == null ? true : contains(["own_nat", "operator_nat"], var.island_egress)
    error_message = "island_egress must be own_nat or operator_nat."
  }
  validation {
    condition     = var.existing_vpc_service_placement != "island" || var.island_egress != null
    error_message = "island_egress is required (own_nat or operator_nat) when existing_vpc_service_placement = \"island\"."
  }
}

# ---- island egress, option B (operator_nat) -------------------------------------------------------------------------
variable "existing_egress_subnet_ids" {
  type        = list(string)
  default     = []
  description = "Island placement with island_egress = operator_nat only: the operator's existing egress (NAT) subnet in each AZ, one per AZ, in distinct AZs. Length must equal az_count. Must be empty otherwise."
  validation {
    condition     = var.existing_vpc_service_placement == "island" && var.island_egress == "operator_nat" ? length(var.existing_egress_subnet_ids) == var.az_count : true
    error_message = "existing_egress_subnet_ids must have exactly az_count entries when existing_vpc_service_placement = \"island\" and island_egress = \"operator_nat\"."
  }
  validation {
    condition     = var.existing_vpc_service_placement == "island" && var.island_egress == "operator_nat" ? true : length(var.existing_egress_subnet_ids) == 0
    error_message = "existing_egress_subnet_ids must be empty unless existing_vpc_service_placement = \"island\" and island_egress = \"operator_nat\"."
  }
}

variable "existing_egress_route_table_ids" {
  type        = list(string)
  default     = []
  description = "Island placement with island_egress = operator_nat only: the route table of each existing egress subnet, one per AZ (never the VPC main table). Length must equal az_count. Must be empty otherwise."
  validation {
    condition     = var.existing_vpc_service_placement == "island" && var.island_egress == "operator_nat" ? length(var.existing_egress_route_table_ids) == var.az_count : true
    error_message = "existing_egress_route_table_ids must have exactly az_count entries when existing_vpc_service_placement = \"island\" and island_egress = \"operator_nat\"."
  }
  validation {
    condition     = var.existing_vpc_service_placement == "island" && var.island_egress == "operator_nat" ? true : length(var.existing_egress_route_table_ids) == 0
    error_message = "existing_egress_route_table_ids must be empty unless existing_vpc_service_placement = \"island\" and island_egress = \"operator_nat\"."
  }
}

variable "control_plane_outbound_via_gatekeeper" {
  type        = bool
  default     = false
  description = "The control plane sends its third-party HTTPS calls (for example sign-in provider discovery) through the gatekeeper-egress, authenticating with its service key. The gatekeeper tunnels only the hosts in control_plane_tunnel_hosts. Allowed in island placement, and in the factory-managed VPC when vpc_endpoints_mode = minimal. Do not combine with control_plane_outbound_https_proxy."
  validation {
    condition     = !var.control_plane_outbound_via_gatekeeper || ((var.existing_vpc_service_placement == "island" || (var.existing_vpc_id == null && var.vpc_endpoints_mode != "all")) && length(var.control_plane_tunnel_hosts) > 0 && var.control_plane_outbound_https_proxy == "")
    error_message = "control_plane_outbound_via_gatekeeper needs island placement or vpc_endpoints_mode = minimal, a non-empty control_plane_tunnel_hosts and an empty control_plane_outbound_https_proxy."
  }
}

variable "control_plane_tunnel_hosts" {
  type        = list(string)
  default     = []
  description = "Hostnames (port 443 only) the gatekeeper-egress tunnels for the control plane itself, for example the sign-in provider's login host. Empty: it tunnels none."
  validation {
    condition     = alltrue([for h in var.control_plane_tunnel_hosts : can(regex("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\\.[a-z]{2,}$", h))])
    error_message = "control_plane_tunnel_hosts must be lowercase DNS hostnames without scheme, port, path or wildcards."
  }
}

variable "control_plane_outbound_https_proxy" {
  type        = string
  default     = ""
  description = "An outbound HTTPS proxy URL the control plane sends its third-party calls through (for example http://proxy.example.internal:8081). Empty (default) keeps direct connections. Applied in island placement, and in the factory-managed VPC when vpc_endpoints_mode = minimal. Ignored otherwise. Do not put credentials in the URL; this value appears in the task definition."
  validation {
    condition     = var.control_plane_outbound_https_proxy == "" || can(regex("^https?://[^/@:\\s]+(:[0-9]+)?/?$", var.control_plane_outbound_https_proxy))
    error_message = "control_plane_outbound_https_proxy must be empty or an http:// or https:// URL with a host, optional port and no credentials or path."
  }
}

variable "alarm_topic_arn" {
  type        = string
  default     = ""
  description = "SNS topic the alarms notify (R5): a service or the outbound host stopped, server errors at the load balancer, a refused read of a factory secret. The operator makes the topic and its subscriptions; its policy must let cloudwatch.amazonaws.com and events.amazonaws.com publish. Empty: alarms show in CloudWatch and notify nobody."
  validation {
    condition     = var.alarm_topic_arn == "" || can(regex("^arn:aws[a-z-]*:sns:[a-z0-9-]+:[0-9]{12}:[A-Za-z0-9_-]+$", var.alarm_topic_arn))
    error_message = "alarm_topic_arn must be an SNS topic ARN or empty."
  }
}

variable "egress_host_patch_schedule" {
  type        = string
  default     = "cron(0 3 ? * SUN *)"
  description = "When the outbound host (egress_mode = dual_homed) installs patches, UTC. A patch that needs a reboot stops outbound traffic for a few minutes. Default: Sunday 03:00."
  validation {
    condition     = can(regex("^(cron|rate)\\(.+\\)$", var.egress_host_patch_schedule))
    error_message = "egress_host_patch_schedule must be a cron(...) or rate(...) expression."
  }
}

variable "platform_key_secret_arns" {
  type        = map(string)
  default     = {}
  description = "The platform's own key secrets (K7): FACTORY_TOKEN, GATEKEEPER_INGRESS_TOKEN, FACTORY_CALLBACK_SIGNING_KEY, FACTORY_AS_SIGNING_KEY and ECHO_WEBHOOK_SECRET, each with its Secrets Manager ARN. The installer makes them and sets this. Empty (default) looks the existing factory/<env>/ secrets up by name. Never a value."
  validation {
    condition     = length(var.platform_key_secret_arns) == 0 || (toset(keys(var.platform_key_secret_arns)) == toset(["FACTORY_TOKEN", "GATEKEEPER_INGRESS_TOKEN", "FACTORY_CALLBACK_SIGNING_KEY", "FACTORY_AS_SIGNING_KEY", "ECHO_WEBHOOK_SECRET"]) && alltrue([for a in values(var.platform_key_secret_arns) : can(regex("^arn:aws:secretsmanager:", a))]))
    error_message = "platform_key_secret_arns is empty or names exactly the five platform keys, each with a Secrets Manager ARN."
  }
}

variable "enforce_declared_actions" {
  type        = bool
  default     = true
  nullable    = false
  description = "Refuse any action at a connected system that the agent does not declare or no admin has approved (E11). On by default. false records such actions and still sends them."
}

variable "gatekeeper_private_hosts" {
  type        = list(string)
  default     = []
  description = "Private systems agents may reach through the gatekeeper-egress, each by name (host or host:port). Empty (default): a host that resolves to a private address is refused, whatever an agent's policy says. Policy still decides which agent may use a host listed here. No wildcard and no IP address."
  validation {
    condition     = alltrue([for h in var.gatekeeper_private_hosts : can(regex("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\\.[a-z][a-z0-9-]*(:[0-9]{1,5})?$", h))])
    error_message = "gatekeeper_private_hosts takes lower-case host names, each with an optional port: no wildcard, scheme, path or IP address."
  }
}

variable "cloud_task_limit" {
  description = "How many Fargate tasks this account can run at once: its Fargate vCPU quota divided by an agent task's vCPU. The factory warns an admin at 80% of it and never holds a job back for it. 0 (default): not known, so the first warning is the cloud's own refusal."
  type        = number
  default     = 0
  validation {
    condition     = var.cloud_task_limit >= 0 && floor(var.cloud_task_limit) == var.cloud_task_limit
    error_message = "cloud_task_limit is a whole number, 0 or more."
  }
}
