# Compose landing zone (pattern 3, one host)

```bash
./generate-tokens.sh                        # once: writes this machine's tokens to .env
docker compose --profile agents build      # agent images, one per cartridge
docker compose up -d                        # control plane, gatekeeper-egress, gatekeeper-ingress, docker API proxy
source .env && curl -H "Authorization: Bearer $FACTORY_LOCAL_ADMIN_TOKEN" localhost:8088/api/v1/agents
```

Requires Docker Engine 26+ (volume subpaths). Fill `../docker-secrets.env` with provider keys and `gatekeeper-egress.json` `prices` (USD per million tokens) before agents can call models: unpriced models are refused. Give an agent egress with `PUT /api/v1/agents/<id>/policy {"routes":["anthropic"]}`.

**Tokens.** None is built in. `generate-tokens.sh` writes them to `.env`, which git ignores and only you can read; without them Compose refuses to start. An existing setup needs the script once, then `docker compose up -d`: sessions signed with the old tokens end. The control plane listens on `127.0.0.1` only. If you put a proxy of your own in front, set `FACTORY_LOCAL_TRUSTED_PROXY_COUNT=1` in `.env`.

**Private systems.** Agents reach a private system (one on your network rather than the internet) only when you name it in `.env`: `FACTORY_LOCAL_PRIVATE_HOSTS=crm.corp.example.com,db.corp.example.com:8443`. The list is empty by default.

**Undeclared actions.** An action at a connected system that the agent does not declare, or no admin has approved, is refused. To record such actions and still send them, set `FACTORY_LOCAL_ENFORCE_DECLARED_ACTIONS=false` in `.env`.

**Isolation is by network, not configuration.** Each run is its own container on `factory-agents`, an `internal` Docker network whose only peers are the control plane and the gatekeeper-egress. Nothing on it can reach the internet or a provider directly.

**Trust boundary.** The control plane creates containers through a socket proxy on a network of its own, which only the control plane joins. The proxy exposes the containers, images and volumes APIs, and every container it creates is unprivileged, read-only, capability-free, and memory/PID limited. Creating containers on a single host is still root-equivalent, so treat the control plane host as the trust boundary. Managed runtimes (ECS, Cloud Run, Container Apps) avoid this.

**Ledger anchor.** `FACTORY_LEDGER_WORM_URI=file:///data/worm` is a local anchor, not write-once. Point it at an Object Lock / immutable bucket for compliance.

**Deployment configuration.** `FACTORY_CONFIG_STORE_URI=/data/config` keeps each agent's versioned configuration (source, adopted skills, policy; §6.14 SK3) on the `factory-data` volume as `<agentId>/<n>.json`. Back the volume up to restore it; the AWS landing zone uses a versioned S3 bucket instead.

**Proof.** `../../scripts/compose-e2e.sh` stands the stack up with a mock provider (`docker-compose.e2e.yml`) and checks every claim end to end.
