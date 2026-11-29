# Slack Engagement Head

The Slack engagement head (`packages/gatekeeper/src/ingress/slack.ts`) connects a Slack workspace app to a factory agent through the **shared factory wake path** — the same control-plane `/wake` and `/conversation` neck used by Discord.

> **Rollout note:** Live Slack app registration in production is deferred to a later approved deployment PR. This document describes the adapter contract and how to wire a Slack workspace once enabled.

## Architecture

1. **Thin head on the shared neck.** `createSlackAdapter` verifies inbound Slack Events API webhooks, ignores bot loops and non-message subtypes, maps the verified Slack user ID to `requestedBy: { provider: 'slack', id: slackUserId }`, and calls `wakePath.deliver(...)`:
   - **Agent asleep (`offline`)** → `POST /api/v1/agents/:agentId/wake`
   - **Agent running (`starting` or `available`)** → `POST /api/v1/agents/:agentId/conversation` (never starts a second run)
2. **Control plane decides authorization and budget.** The Slack head holds no new privileged factory credentials and never makes local allow/deny decisions. The Control Plane resolves `requestedBy` through the Bouncer's identity links and returns:
   - `403 unauthorized_caller` → nothing is started; presence reverts to `offline`; if a Slack bot token is bound, the head posts a refusal notice in-thread.
   - `402 budget_exceeded` → nothing is started; presence reverts to `offline`; if a Slack bot token is bound, the head posts the budget window notice in-thread.
3. **Secrets stay out of git and cartridges (S1).** The Slack App Signing Secret and optional Bot User OAuth Token (`xoxb-...`) are referenced by secret name (`signingSecretRef`, `botTokenRef`) and resolved at runtime via `@beercanlabs/factory-secrets-bind` (Keymaster / cloud secrets manager / env). If the signing secret is unbound, the endpoint fails closed with HTTP `503`.

## Security Controls

- **HMAC-SHA256 verification:** Every request to `POST /api/v1/slack/events/:agentId` (including `url_verification`) is verified against `v0:${X-Slack-Request-Timestamp}:${rawBody}` using constant-time comparison (`crypto.timingSafeEqual`). Invalid or missing signatures return HTTP `401`.
- **Replay protection:** Requests with an `X-Slack-Request-Timestamp` older or newer than 5 minutes (300 seconds) are rejected with HTTP `401`.
- **Body bounds:** Payloads larger than 256 KB are rejected with HTTP `413`.
- **Loop prevention:** Events with `bot_id` or a `subtype` (such as `bot_message` or `message_changed`) are ignored.

## Connecting a Slack Workspace to an Agent

### 1. Create the Slack App
1. Open [Slack API: Your Apps](https://api.slack.com/apps) → **Create New App** → **From scratch** and name it after the agent.
2. Under **Basic Information → App Credentials**, copy the **Signing Secret** and store it in your factory secrets manager (e.g., `SLACK_SIGNING_SECRET_<AGENT>`).
3. Under **OAuth & Permissions → Bot Token Scopes**, grant the minimum scopes needed:
   - `app_mentions:read` (channel `@mentions`)
   - `im:history` (direct messages to the bot)
   - `chat:write` (optional, for posting refusal notices and agent replies)
4. Install the app to the workspace and store the **Bot User OAuth Token** (`xoxb-...`) in your secrets manager.
5. Under **Event Subscriptions**, enable events, set the **Request URL** to:
   ```text
   https://<gatekeeper-ingress-host>/api/v1/slack/events/<agentId>
   ```
   and subscribe to bot events `app_mention` and `message.im`. Slack's signed `url_verification` challenge is answered automatically once the signing secret is bound.

### 2. Map Slack Users to Factory Principals
An unmapped Slack user is refused (`403 unauthorized_caller`) and cannot wake an agent. Link each authorized Slack user ID (e.g., `U01234567`) to a factory principal using the existing Bouncer identity-link API or MCP tool:

```bash
curl -X PUT "$FACTORY_URL/api/v1/identity-links/slack/U01234567" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"principalName": "Dale"}'
```

Or via MCP: `set_identity_link({ provider: "slack", id: "U01234567", principalName: "Dale" })`.
