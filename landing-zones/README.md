# Landing zones

Reference patterns for running the Agent Factory on a provider. They bind provider products to the kernel's slots; see
[`PATTERNS.md`](PATTERNS.md) for the three baseline patterns and [`CONTRACT.md`](CONTRACT.md) for the contract.

| Directory | Pattern |
|---|---|
| `aws/` | orchestrated-tasks × AWS only |
| `azure/`, `gcp/` | bind notes |
| `compose/` | compose-host |

## Companion services

These are not factory kernel modules. The factory reaches them only through the gatekeeper.

- **Tier 2 Buzz relay** (closed NIP-29/NIP-42 group-chat relay, single host, upstream `block/buzz` `deploy/compose`):
  [`docs/BUZZ_TIER2_RELAY.md`](../docs/BUZZ_TIER2_RELAY.md), a provider-neutral runbook with parameters, closed-relay
  settings, participant admission and backups. Account- and domain-specific infrastructure lives in your operations
  repository, never here.
