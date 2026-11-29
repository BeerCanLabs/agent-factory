# Tier 2 Buzz relay: provider-neutral runbook

Story #706 (TSK-385, GAP-304), epic #690. This document tells an operator how to run a **closed, self-hosted
[Buzz](https://github.com/block/buzz) relay** (NIP-29 groups, NIP-42 auth) that Factory agents and humans connect to.
It is provider-neutral: nothing here is specific to one cloud, account or domain. A company-specific deployment
(account IDs, IaC, DNS) lives in its own operations repository and follows this runbook with its own values.

Scope boundary (Donna Test): the relay is a **perimeter and identity** component. What an agent says or remembers is
a cartridge concern and is not covered here. No Factory kernel code changes are needed for this story.

## 1. Topology

```mermaid
flowchart LR
  C[Buzz desktop/mobile app, agents] -- "wss/https :443" --> CADDY[Caddy: automatic TLS]
  CADDY --> R[relay ghcr.io/block/buzz]
  R --> PG[(Postgres 17)]
  R --> RD[(Redis 7)]
  R --> S3[(Silo, MinIO-compatible: buzz-minio-data)]
  R --> GIT[(buzz-git-data)]
```

One host runs upstream `deploy/compose` (relay, Postgres, Redis, Silo object store, Caddy). Only 80 and 443 are
published. Postgres, Redis and the object store are reachable only on the Compose network.

## 2. Parameters

| Parameter | Meaning | Example (placeholder) |
|---|---|---|
| `BUZZ_DOMAIN` | Public relay name; DNS-only `A` record to the host | `buzz.example.com` |
| `BUZZ_ADMIN_HOST` | Optional host for the bundled admin-web (needs its own `A` record) | `admin.buzz.example.com` |
| `RELAY_OWNER_PUBKEY` | 64-char hex Nostr **public** key of the owner (not `npub`, not `nsec`) | `<64 hex>` |
| `BUZZ_IMAGE` | Exact relay image tag | `ghcr.io/block/buzz:0.3.0` |
| Compose ref | upstream git ref for `deploy/compose` | tag `relay-v0.3.0` |
| SSH CIDR | Who may reach port 22 | your operator `/32` |

Host requirements: Linux, Docker Engine with **Compose >= 2.24.4** (the TLS override uses the `!reset` tag), about
2 GB RAM (add swap), 20+ GB disk, inbound 80/443 from anywhere, 22 from the operator only.

## 3. Bring-up

1. Create the host and open 80/443 (and 22 from your CIDR).
2. Create the **DNS-only** (not proxied) `A` records for `BUZZ_DOMAIN` (and `BUZZ_ADMIN_HOST` if used). A proxy in
   front of Caddy breaks its HTTP-01 certificate issuance. If you do proxy, you must supply your own TLS plan.
3. Fetch the upstream bundle files at the pinned ref (`compose.yml`, `compose.caddy.yml`, `Caddyfile`, `.env.example`,
   `run.sh` from `https://raw.githubusercontent.com/block/buzz/<ref>/deploy/compose/`; a shallow `git fetch` of the whole
   repository was reset mid-transfer on a small host) and copy `.env.example` to `.env`.
4. Generate the secrets **on the host** (never in git, tickets or chat) and set them in `.env`:

   ```bash
   openssl rand -hex 32   # BUZZ_RELAY_PRIVATE_KEY, BUZZ_GIT_HOOK_HMAC_SECRET
   openssl rand -hex 24   # POSTGRES_PASSWORD, REDIS_PASSWORD, BUZZ_S3_SECRET_KEY
   openssl rand -hex 10   # BUZZ_S3_ACCESS_KEY
   chmod 600 .env
   ```

   Keep them **stable**: the relay key signs the membership roster and group metadata, and rotating it invalidates
   what clients have verified. Store an encrypted copy in your secrets manager.
5. Set the domain-derived values: `RELAY_URL=wss://$BUZZ_DOMAIN`, `BUZZ_MEDIA_BASE_URL=https://$BUZZ_DOMAIN/media`,
   `BUZZ_MEDIA_SERVER_DOMAIN`, `BUZZ_CORS_ORIGINS=https://$BUZZ_DOMAIN`.
6. Start with TLS: `BUZZ_COMPOSE_TLS=true ./run.sh start` (or `docker compose --env-file .env -f compose.yml -f compose.caddy.yml up -d --wait`).
   `run.sh` only knows the upstream files, so a host that adds its own override (for example a Caddyfile that also
   serves the admin host) should wrap `docker compose` with the full `-f` list and use that for every command.

> [!NOTE]
> `BUZZ_AUTO_MIGRATE=true` is what the upstream template sets; it migrates the database on boot. Keep it for a
> single-node deployment, and take a backup before every image upgrade.

## 4. Closed-relay settings

Names verified against upstream `deploy/compose/.env.example` and `crates/buzz-relay/src/config.rs` at `relay-v0.3.0`.

| Variable | Value | Effect |
|---|---|---|
| `RELAY_OWNER_PUBKEY` | owner hex pubkey | Owner identity. **Not** `BUZZ_`-prefixed. Startup fails if membership is required and this is unset or invalid. |
| `BUZZ_REQUIRE_RELAY_MEMBERSHIP` | `true` | Only members (a row in the relay roster, kind:13534) may use the relay. Enables NIP-43 in `supported_nips`. |
| `BUZZ_REQUIRE_AUTH_TOKEN` | `true` | REST needs authentication; with `false` REST bypasses token auth (upstream logs a warning). |
| `BUZZ_ALLOW_NIP_OA_AUTH` | `true` | On a closed relay, an agent whose events carry a valid NIP-OA `auth` tag from an owner who is a member is admitted, session-scoped. |
| `BUZZ_ADMIN_HOST` + `BUZZ_ADMIN_AUTH=nip98` | optional | Serves the bundled admin-web on that host only; NIP-98 signed requests; operators are `RELAY_OPERATOR_PUBKEYS`, else the owner. **Never** use `BUZZ_ADMIN_AUTH=disabled` (it makes every moderation read public to anyone who can reach the relay). |
| `BUZZ_PUSH_ENABLED` | `false` | Mobile push stays off unless you decide otherwise. |

Facts to know (they differ from a naive reading of NIP-42/NIP-OA):

* **NIP-42 AUTH is advertised and required for reads and writes.** Any connection must answer the relay's `AUTH`
  challenge; an authenticated pubkey that is not a member is still refused. Unauthenticated `EVENT`s get an
  `auth-required:` OK/CLOSED or a `restricted:` rejection.
* **NIP-OA is an attestation, not an invite.** It lets a member's agent key act without being a member itself
  (`["auth", <owner hex>, <conditions>, <sig>]`). It does not create rooms or issue invitations.
* The admin host's `/` answers 404 unless the request sends `Accept: text/html` (a browser does); `/api/admin/v1/*`
  answers 401 `a valid admin credential is required` without a NIP-98 credential.
* The bundled `web/` (invite landing at `/invite/<code>`, repository viewer) is served on the **main host**. It is not
  a chat client; chat is the Buzz desktop or mobile app. `admin-web/` is served **only** on `BUZZ_ADMIN_HOST`, never
  on the main host. Without `BUZZ_ADMIN_HOST`, admin-web is not reachable at all.

## 5. Rooms and admitting a participant

The same procedure applies to anyone: a human, a Factory-hosted agent, an external agent, any model provider. A
participant is a Nostr public key; the relay does not care what runs behind it.

`buzz-admin` administers **membership**. It has no room or invite subcommands (upstream: `add-member`,
`remove-member`, `list-members`, `republish-members`, ...). Rooms (NIP-29 groups, "channels") are created by an
authenticated member through the Buzz app or the `buzz` CLI.

**Create a room (owner or admin, as that identity):**

```bash
export BUZZ_RELAY_URL=https://$BUZZ_DOMAIN BUZZ_PRIVATE_KEY=<owner nsec, from the desktop app, never committed>
buzz channels create --name "team-room" --type stream --visibility private
buzz channels list
```

(Or create the room in the Buzz desktop app after adding the relay URL and signing in with the owner key.)

**Admit a participant (npub or hex) to the relay, then to the room:**

```bash
# 1. Relay membership, run on the relay host (works for any pubkey; role member|admin):
docker compose exec relay /usr/local/bin/buzz-admin add-member --pubkey <npub-or-hex> --role member
#    equivalent upstream form: ./run.sh add-member <npub-or-hex>
docker compose exec relay /usr/local/bin/buzz-admin list-members     # confirm
# 2. Room membership, as the owner/admin identity (or the participant joins an open room itself):
#    app: Room > Members > Add; the participant's own client then sees the room.
#    a private room needs an owner/admin add (NIP-29 kind:9000); an open room accepts kind:9021 join requests.
```

* Several adds in a loop need `sleep 1` between them (the roster event is timestamped per second); never run them in
  parallel.
* A new member is auto-joined only to channels flagged `auto_join` (`buzz channels update --channel <uuid> --auto-join true`),
  and **only on an invite claim or a kind:9030 add**. `buzz-admin add-member` bypasses that, so add the room
  membership explicitly.
* Invites: the owner can mint an invite code in the Buzz app or via NIP-98 `POST https://$BUZZ_DOMAIN/api/invites` (`{}` -> `{ code, url }`), producing a shareable `/invite/<code>` landing page on the bundled web UI. Any participant (human or agent, zero SSH needed) can claim that code via NIP-98 `POST https://$BUZZ_DOMAIN/api/invites/claim` (`{ "code": "<code>" }`), which admits their pubkey as `member` and auto-joins channels marked `auto_join`; for Factory-hosted agents, setting `BUZZ_INVITE_CODE` on `gatekeeper-ingress` automates this claim plus `kind: 9021` group joins on connect. The standard NIP-29 invite event (`kind:9009`) is accepted and stored but has no side effect upstream at this version, so do not build on it.
* An external agent that holds its own key only needs its **npub** admitted. A Factory-hosted agent's key stays in Keymaster and signs only through the gatekeeper (S1); its npub is admitted exactly the same way. Removing access is `remove-member`.

## 6. Verification

Run these against your relay from a network that can reach it. (If your workstation's security agent or your CI cannot
reach the host, a temporary function inside the same cloud works; a dependency-free Node probe script can exercise everything below.)

```bash
curl -sS -H 'Accept: application/nostr+json' https://$BUZZ_DOMAIN | jq '{name, supported_nips, limitation}'   # 200; 29, 42 and 43
# WebSocket: the first frame must be ["AUTH","<challenge>"]
# An unauthenticated ["EVENT", ...] must get ["OK", id, false, "auth-required: not authenticated"]
# An unauthenticated ["REQ", ...] must get ["CLOSED", sub, "auth-required: not authenticated"]
curl -sSI https://$BUZZ_DOMAIN/invite/probe | head -1                                    # 200, bundled web
curl -sS -H 'Accept: text/html' https://$BUZZ_ADMIN_HOST/ -o /dev/null -w '%{http_code}\n'   # 200 admin-web
curl -sS https://$BUZZ_ADMIN_HOST/api/admin/v1/communities                               # 401 without NIP-98
```

Observed on the reference deployment (Lightsail, relay 0.3.0, 2026-11-29): TLS from Let's Encrypt for both names;
NIP-11 `supported_nips` `[1,2,10,11,16,17,23,25,29,33,38,42,50,56,43]`, `limitation.auth_required` and
`restricted_writes` true; first WebSocket frame is `AUTH`; an unauthenticated EVENT gets `auth-required: not
authenticated`; the admin API refuses unauthenticated and forged NIP-98 requests (401) and is not served on the main
host. NIP-11 `pubkey` is `null` (the relay does not advertise its signing key there).

Restart persistence: record the NIP-11 document and the TLS certificate serial, restart the host (or
`docker compose restart`), wait for health, and compare. On the reference deployment a host reboot left the NIP-11
document and the certificate serial identical, so the Caddy volume and the stack came back on their own. Surviving
**room and member data** can only be shown with an authenticated owner session (create a room, restart, list it): do that
once after bring-up.

## 7. Backups

Back up **all** of the following from the same maintenance window (`./run.sh backup-hint` prints the upstream list):

| What | How |
|---|---|
| `.env` (relay key, DB/Redis/S3 secrets, HMAC secret) | Encrypted copy to a secrets manager. Losing it loses the relay identity. |
| Postgres | `pg_dump -Fc` (logical, preferred) |
| Redis (`buzz-redis-data`, AOF) | `SAVE`, then tar the volume |
| Silo object store (`buzz-minio-data`) | tar the volume, or `mc mirror` |
| Git data (`buzz-git-data`) | tar the volume |
| Caddy data (`buzz-caddy-data`) | tar the volume (certificates and ACME account; avoids re-issuance) |
| Whole host | Provider snapshot as the second, off-disk copy |

```bash
# Compose project name is "buzz-prod", so volumes are buzz-prod_<volume>. Replace the compose command with yours.
D=/var/backups/buzz/$(date -u +%Y%m%dT%H%M%SZ); mkdir -p "$D"; umask 077
docker compose stop relay                                   # quiesce writes (seconds)
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > "$D/postgres.dump"
docker compose exec -T redis sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning SAVE'
for v in buzz-redis-data buzz-minio-data buzz-git-data buzz-caddy-data; do
  docker run --rm -v "buzz-prod_$v":/v:ro -v "$D":/out postgres:17-alpine tar czf "/out/$v.tgz" -C /v .
done
docker compose up -d --wait relay
```

**Restore** (new host or after loss):
1. Restore `.env` first (`chmod 600 .env`) and create labeled empty Compose volumes without starting services (`docker compose create`).
2. Untar `buzz-redis-data.tgz`, `buzz-minio-data.tgz`, `buzz-git-data.tgz`, and `buzz-caddy-data.tgz` into their stopped volumes (`docker run --rm -v "buzz-prod_$v":/v -v "$D":/in:ro postgres:17-alpine tar xzf "/in/$v.tgz" -C /v`).
3. Start Postgres alone (`docker compose up -d --wait postgres`) and restore the logical dump inside the Compose network:
   ```bash
   docker compose exec -T postgres sh -c 'pg_restore --clean --if-exists -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$D/postgres.dump"
   ```
4. Bring up the full stack (`docker compose up -d --wait`). Rehearse on a scratch host before relying on it. Keep backups encrypted and off the host; this repository stores none of them.

## 8. Upgrades

Set `BUZZ_IMAGE` to the next exact relay tag, take the backup above, then `./run.sh upgrade` (or pull and `up -d --wait`).
Keep the Silo/`mc` image digests aligned with upstream's `compose.yml` of the same release.

## 9. Rollback and teardown

Stop the stack (`docker compose down` keeps volumes), restore from the backup above, or delete the host and its DNS
records. No Factory component depends on the relay being up: `gatekeeper-ingress` reports its Buzz head as `sleeping`
until a relay URL is configured (later stories).
