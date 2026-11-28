# GitHub Issues Engagement Head

The GitHub Issues engagement head (`packages/gatekeeper/src/ingress/github-issues.ts`) lets authorized people converse with a factory agent by opening or commenting on a GitHub issue, routed through the **shared factory wake path** — the same control-plane `/wake` and `/conversation` neck used by Discord and other engagement heads.

> **Rollout note:** Live repository webhook activation in production is deferred to a later approved deployment PR. This document describes the adapter contract, its coexistence with SDLC workflow webhooks, and how to wire a repository once enabled.

## Architecture & Coexistence with SDLC Webhooks

1. **Thin conversation head on the shared neck.** `createGithubIssuesAdapter` verifies `X-Hub-Signature-256`, validates and deduplicates `X-GitHub-Delivery`, enforces opt-in repository scope (`allowedRepos`), suppresses bot loops and SDLC workflow traffic, maps the verified webhook sender (`payload.sender.login`) to `requestedBy: { provider: 'github', id: senderLogin }`, and calls `wakePath.deliver(...)`:
   - **Agent asleep (`offline`)** → `POST /api/v1/agents/:agentId/wake`
   - **Agent running (`starting` or `available`)** → `POST /api/v1/agents/:agentId/conversation` (never starts a second run)
2. **Coexists with SDLC GitHub webhooks (`packages/control-plane/src/github-webhooks.ts`).**
   - Existing SDLC conductor and ops wakes remain on `POST /hooks/:agentId` in the Control Plane and are completely unchanged.
   - The GitHub Issues conversation head lives on `gatekeeper-ingress` at `POST /api/v1/github/issues/:agentId`.
   - Even if a repository delivers both event classes, the conversation head **only** accepts non-PR `issues` (`opened`) and `issue_comment` (`created`) events for opt-in repositories, and explicitly ignores `ping`, `pull_request`, `workflow_run`, `check_suite`, `status`, `sdlc:plan` issues, and SDLC marker comments (`/approve`, `/reject`, `<!-- sdlc-triage:`, `<!-- sdlc-review:`).
3. **Control plane decides authorization and budget.** The head holds no new privileged factory credentials and never makes local allow/deny decisions. The Control Plane resolves `requestedBy` through Bouncer identity links and returns:
   - `403 unauthorized_caller` → nothing is started; presence rolls back to `offline`.
   - `402 budget_exceeded` → nothing is started; presence rolls back to `offline`.
4. **Secrets stay out of git and cartridges (S1).** The GitHub Webhook Secret is referenced by secret name (`webhookSecretRef`) and resolved at runtime via `@beercanlabs/factory-secrets-bind` (Keymaster / cloud secrets manager / env). If the secret is unbound, the endpoint fails closed with HTTP `503`.

## Security Controls

- **Constant-time HMAC-SHA256 verification:** Every request to `POST /api/v1/github/issues/:agentId` is verified against `X-Hub-Signature-256: sha256=<hex>` using `crypto.timingSafeEqual`. Missing, malformed, or mismatched signatures return HTTP `401`.
- **Delivery deduplication:** `X-GitHub-Delivery` is required (HTTP `400` if missing/invalid) and recorded in a bounded, TTL-evicted set *before* calling `deliver()`. Duplicate deliveries return `200 { ok: true, duplicate: true }` without waking the agent again. Dedupe entries are evicted only on retryable `502` failures.
- **Body bounds:** Payloads larger than 256 KB are rejected with HTTP `413`.
- **Bot-loop suppression:** Deliveries where `sender.type === 'Bot'`, `sender.login` ends with `[bot]`, or `sender.login` matches `selfLogins` are ignored.
- **Verified identity only:** `requestedBy.id` is taken exclusively from the signed webhook's `sender.login` (normalized to lowercase) and is never read from issue titles or comment bodies.

## Connecting a Repository to an Agent

### 1. Create the Repository Webhook (Opt-In)
1. Generate a random webhook secret and store it in your factory secrets manager (e.g., `GITHUB_ISSUES_WEBHOOK_SECRET_<AGENT>`). Do not commit the secret value to git.
2. Configure the agent's GitHub Issues surface with:
   - `webhookSecretRef`: the secret name in your secrets manager
   - `allowedRepos`: explicit opt-in list of `owner/repo` repositories bound to this agent
   - `selfLogins` (optional): any bot logins the agent posts under
3. In the target GitHub repository, go to **Settings → Webhooks → Add webhook**:
   - **Payload URL:** `https://<gatekeeper-ingress-host>/api/v1/github/issues/<agentId>`
   - **Content type:** `application/json`
   - **Secret:** the webhook secret stored in step 1
   - **Events:** select **Issues** and **Issue comments** only.

### 2. Map GitHub Users to Factory Principals
An unmapped GitHub user is refused (`403 unauthorized_caller`) and cannot wake an agent. Link each authorized GitHub login (lowercase, e.g., `dsackr`) to a factory principal using the Bouncer identity-link API or MCP tool:

```bash
curl -X PUT "$FACTORY_URL/api/v1/identity-links/github/dsackr" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"principalName": "Dale"}'
```

Or via MCP:

```text
set_identity_link({ provider: "github", id: "dsackr", principalName: "Dale" })
```
