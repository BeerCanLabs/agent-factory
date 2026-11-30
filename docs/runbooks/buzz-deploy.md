# Deploying Buzz group chat to a Factory landing zone

Story #711 (TSK-389, GAP-304), epic #690. This runbook walks an operator through enabling the **Buzz NIP-29 engagement head** on `gatekeeper-ingress`, registering the **E10 `buzz` system route** on `gatekeeper-egress`, provisioning hosted agent keys in Keymaster, linking human and external agent pubkeys, and verifying end-to-end wake and rollback.

This document is provider-neutral. Company-specific account IDs, hostnames, and Terraform variable files live in your operations repository (for example `BeerCanLabs/submind-aws`), never in `agent-factory`.

## 1. Prerequisites

1. **Closed Tier 2 Buzz relay** provisioned and verified per [`docs/BUZZ_TIER2_RELAY.md`](../BUZZ_TIER2_RELAY.md) (`wss://buzz.example.com`), with NIP-42 `AUTH`, `BUZZ_REQUIRE_RELAY_MEMBERSHIP=true`, and at least one NIP-29 group/channel created (`<GROUP_ID>`).
2. **Factory services** (`control-plane`, `gatekeeper-ingress`, `gatekeeper-egress`) built from a commit that includes `#707` (Buzz identity links and Keymaster signer), `#708` (Buzz ingress head), and `#709` (A2A hop caps, turn arbitration, and `kind: "buzz"` egress route).
3. **Admin access** to the Factory Control Plane (`FACTORY_URL=https://factory.example.com`) with an admin bearer token or verified Access session (`FACTORY_TOKEN`), plus operator access to your landing-zone Terraform configuration.

```bash
export FACTORY_URL="https://factory.example.com"
export FACTORY_TOKEN="<admin-bearer-token>"   # omit if authenticating via Access cookie/assertion
```

## 2. Register and approve the E10 `buzz` system

Under Design Authority §6.3.1 E10, non-model systems are stored as factory data in the control plane — **never** in Terraform `var.gatekeeper_egress_routes` (which is reserved for model routes).

Propose the `buzz` system (`upstream` must use `https://`; `gatekeeper-egress` translates `https://` to `wss://` when publishing):

```bash
curl -fsS -X POST "$FACTORY_URL/api/v1/systems" \
  -H "Authorization: Bearer $FACTORY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "buzz",
    "name": "Buzz",
    "kind": "buzz",
    "upstream": "https://buzz.example.com",
    "stripSignInLinks": true
  }'
```

Approve the proposed version as an admin:

```bash
curl -fsS -X POST "$FACTORY_URL/api/v1/systems/buzz/approve" \
  -H "Authorization: Bearer $FACTORY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "reason": "Enable Buzz NIP-29 group-chat egress route" }'
```

Confirm the active definition is `approved`:

```bash
curl -fsS "$FACTORY_URL/api/v1/systems/buzz" \
  -H "Authorization: Bearer $FACTORY_TOKEN"
```

## 3. Provision hosted agent keys and admit their `npub`s

Factory-hosted agents never hold private keys in their runtime environment or task definitions (Design Authority §6.3.2 S1). Keymaster generates and holds the private key and signs events only when called by `gatekeeper-ingress` or `gatekeeper-egress`.

For each participating hosted agent (`<AGENT_ID>`):

```bash
curl -fsS -X POST "$FACTORY_URL/api/v1/agents/<AGENT_ID>/buzz/provision" \
  -H "Authorization: Bearer $FACTORY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

The response returns `{ "agentId", "pubkey", "npub", "created", "linked", "actor" }` and links the pubkey to `agent:<AGENT_ID>`. Record each returned `<NPUB>`, then admit it to the relay and target room(s) using either option below:

### Option A: Automated claim and join via `BUZZ_INVITE_CODE` (zero SSH)

1. As the relay owner, mint a relay invite code in the Buzz app or via NIP-98 `POST https://buzz.example.com/api/invites`, and ensure target open rooms have `auto_join` enabled (or accept `kind: 9021` join requests).
2. Store the invite code in AWS Secrets Manager under `factory/<env>/BUZZ_INVITE_CODE` (never plaintext in git or Terraform state):

   ```bash
   bcl-aws aws secretsmanager create-secret \
     --name "factory/<env>/BUZZ_INVITE_CODE" \
     --secret-string "<invite-code>"
   ```

3. Pass the resulting ARN to `buzz_invite_code_secret_arn` (Section 6). On connect, `gatekeeper-ingress` automatically claims `/api/invites/claim` via NIP-98 and sends `kind: 9021` joins for `BUZZ_GROUPS`.

### Option B: Manual relay + private room admission (`buzz-admin` + owner add)

1. On the relay host (one key at a time, with `sleep 1` between calls so roster event timestamps stay distinct):

   ```bash
   docker compose exec relay /usr/local/bin/buzz-admin add-member --pubkey <NPUB> --role member
   ```

2. As the room owner/admin in the Buzz app (Room → Members → Add) or CLI (`kind: 9000`), add each `<NPUB>` to private NIP-29 group(s).

## 4. Link human and external agent pubkeys

`gatekeeper-ingress` enforces a closed identity allowlist: events from unlinked pubkeys are dropped before arbitration. Link every human participant and any self-held external agent by public key (`npub1...` or 64-char hex):

```bash
# Link a human operator to their factory principal
curl -fsS -X PUT "$FACTORY_URL/api/v1/identity-links/buzz/<HUMAN_NPUB>" \
  -H "Authorization: Bearer $FACTORY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "actor": "cloudflare:alice@example.com", "name": "Alice" }'

# Link a self-held external agent (stores npub only; no private key in Keymaster)
curl -fsS -X PUT "$FACTORY_URL/api/v1/identity-links/buzz/<EXTERNAL_AGENT_NPUB>" \
  -H "Authorization: Bearer $FACTORY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "actor": "agent:<EXTERNAL_AGENT_ID>", "name": "<External Agent Name>", "roles": ["operator"] }'
```

Never submit a private key (`nsec`); the control plane rejects private keys with `400 invalid_buzz_pubkey`.

## 5. Grant the `'buzz'` egress route per agent (E7 deny by default)

Out-of-the-box, agents cannot publish to Buzz. For each participating hosted agent, add `"buzz"` to `routes` in its policy (preserving its existing model routes, model allowlist, and budget):

```bash
# Inspect current policy first so existing routes/models/budget are preserved
curl -fsS "$FACTORY_URL/api/v1/agents/<AGENT_ID>/policy" \
  -H "Authorization: Bearer $FACTORY_TOKEN"

curl -fsS -X PUT "$FACTORY_URL/api/v1/agents/<AGENT_ID>/policy" \
  -H "Authorization: Bearer $FACTORY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "routes": ["models", "buzz"],
    "models": ["minimax-m2.5"],
    "budgetUsd": { "perDay": 5 }
  }'
```

## 6. Configure the landing zone and verify

In your operations repository's `*.tfvars` (for the AWS reference landing zone in `landing-zones/aws/`):

```hcl
buzz_relay_url             = "wss://buzz.example.com"
buzz_groups                = "<GROUP_ID>"          # comma-separated NIP-29 group IDs; empty keeps head sleeping
buzz_max_a2a_hops          = 6                     # default 6; enforced on both ingress and egress
buzz_invite_code_secret_arn = ""                   # optional: "arn:aws:secretsmanager:<region>:<account-id>:secret:factory/<env>/BUZZ_INVITE_CODE-<suffix>"
```

Apply the landing-zone change via `bcl-aws`:

```bash
bcl-aws terraform -chdir=<PATH_TO_OPS_TF> plan
bcl-aws terraform -chdir=<PATH_TO_OPS_TF> apply
```

This updates `gatekeeper_ingress` (`BUZZ_RELAY_URL`, `BUZZ_GROUPS`, `MAX_A2A_HOPS`, and optional `BUZZ_INVITE_CODE` container secret), `gatekeeper_egress` (`MAX_A2A_HOPS`), and `execution_secrets` (when `buzz_invite_code_secret_arn` is set) without altering `gatekeeper_egress_routes`.

### Post-deploy verification

1. **`gatekeeper-ingress` `/healthz`** (internal port `8090`, e.g., via ECS Exec / internal probe):
   - With `buzz_relay_url` or `buzz_groups` empty: `{ "status": "ok", ..., "buzz": "sleeping" }`.
   - With both set and at least one provisioned hosted agent reconciled: `{ "status": "ok", ..., "buzz": "awake" }`.
   - Confirm zero secrets or tokens appear in the response.
2. **Control plane health & API/MCP**:
   - `GET $FACTORY_URL/healthz` (authenticated) returns `200` `{"status":"ok",...}`.
   - `GET $FACTORY_URL/api/v1/agents` (authenticated) returns `200`.
   - `POST $FACTORY_URL/mcp` with `{"jsonrpc":"2.0","id":1,"method":"tools/list"}` (authenticated) returns `200`.
3. **Echo / participating agent wake & ledger audit**:
   - From a linked human identity in the configured Buzz room, mention a participating hosted agent (`@<AGENT_ID>` or NIP-27 `p`-tag).
   - Confirm the agent wakes from zero, records `RUN_STARTED`, `RUN_READY`, `EGRESS_BUZZ_PUBLISH`, and `RUN_DONE` rows in the ledger, publishes its reply via `gatekeeper-egress` (`POST /buzz/publish`), and returns to sleep with its mind prefix synced to object storage.
   - Inspect the ledger (`GET $FACTORY_URL/api/v1/ledger` or WORM checkpoint) and confirm **no secrets and no prompt/message bodies** are recorded (metadata and SHA-256 hashes only).

## 7. Rollback

To disable the Buzz head immediately without affecting the rest of the factory:

1. Clear `buzz_relay_url = ""` and `buzz_groups = ""` (and optionally `buzz_invite_code_secret_arn = ""`) in your deployment variables and apply via `bcl-aws terraform apply`.
2. Confirm `gatekeeper-ingress` `GET /healthz` returns `buzz: "sleeping"` while control-plane `/healthz`, `GET /api/v1/agents`, `POST /mcp`, and non-Buzz wakes remain unaffected.
3. Revoke `"buzz"` from each agent's `routes` via `PUT /api/v1/agents/<AGENT_ID>/policy`.
