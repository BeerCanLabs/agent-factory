# Multi-AZ and per-AZ NAT migration runbook

For the operator who applies this landing zone to a live install. It covers two changes: moving an existing `egress_mode = "nat"` install to one NAT gateway and one service route table per AZ, and raising `az_count` from 2 to 3. Read the [landing zone README](README.md#resilience-and-availability) first for what is and is not redundant.

Nothing in this repository applies these changes. The operator's deployment applies them. CI runs only `terraform init -backend=false`, `validate` and `test` (`.github/workflows/ci.yml`).

## 1. Which installs are affected

| Install | Change at this revision | Operator action |
|---|---|---|
| `dual_homed` or `none`, `az_count` 2 (defaults) | None. The service route table keeps its address (`moved` block), so the plan has no diff | Run the [default-install check](#4-plan-checks) and expect exit 0 |
| `nat`, `az_count` 2 (single NAT before this revision) | AZ 1 gets its own EIP, NAT gateway, service route table and default route, then its service subnet is re-associated to that table | Follow the [safe-cutover order](#3-safe-cutover-order) and accept the [egress blip](#2-the-egress-blip-risk) |
| Any install, `az_count` 3 | A third edge, service and agents subnet, a third EFS mount target, a third set of endpoint interfaces. In `nat`, a third EIP, NAT gateway and service table. The control plane task definition gets a new revision and rolls | Plan a maintenance window. See [section 5](#5-raising-az_count-to-3) |

Lowering `az_count` is not supported, including from 2 to 1. `az_count = 1` is allowed on a new install only. See the README.

Changing other tier knobs on an existing 2-AZ install (`vpc_endpoints_mode` from `all` to `minimal`, `egress_mode` from `nat` to `dual_homed`, enabling `enable_cloudflare_tunnel`, toggling `enable_public_alb` / `enable_waf`) is supported. The plan may add or remove Interface endpoints, NAT gateways, the public ALB and the `cloudflared` sidecar. It must not destroy or replace EFS, S3, DynamoDB gateway endpoints, Secrets Manager secrets or agent data.

## 2. The egress blip risk

The nat migration re-associates the AZ 1 service subnet from the shared table to the AZ 1 table. Expect the following. This is the one step with user-visible risk on an existing install.

- **Connections drop.** Outbound connections from AZ 1 service tasks that go through the old NAT gateway are reset when the subnet moves. The tasks in AZ 1 are the control plane (if placed there), gatekeeper-egress, gatekeeper-ingress and the console. Those clients retry, so the effect is a brief blip, but it is not zero.
- **The source address changes.** AZ 1 traffic now leaves through the new AZ 1 EIP. If a provider, a Discord or Buzz endpoint, or an IdP allowlists the old address, add the new EIP before the cutover or accept the change. Get the EIP from the plan (`aws_eip.nat[1]`) or from the applied outputs.
- **AZ 0 does not change.** Its table, NAT gateway and default route are the same resources at the same addresses.
- **Dual-homed and none installs do not switch at all.** They keep their single table (index 0).

The NAT gateway itself takes a few minutes to create. It does not affect traffic until the subnet is re-associated, which is the last step.

## 3. Safe-cutover order

This is the dependency order for the AZ 1 resources of a `nat` install at `az_count = 2`. Terraform orders the apply by references and `depends_on`. Steps 1 and 2 are independent and may run in parallel. The guarantee is that the association in step 5 waits for steps 1 to 4 through its `depends_on`:

| Step | Resource (address) | What it does | Why it must come first |
|---|---|---|---|
| 1 | `aws_eip.nat[1]`, `aws_nat_gateway.egress[1]` | New EIP and NAT gateway in edge subnet 1 | The route in step 3 targets this NAT |
| 2 | `aws_route_table.service_private[1]` | New service route table for AZ 1 | The route in step 3 and the endpoint routes in step 4 target this table |
| 3 | `aws_route.service_default_nat[1]` | Default route `0.0.0.0/0` on table 1 to NAT 1 | Table 1 must have an egress route before any subnet uses it |
| 4 | `aws_vpc_endpoint.s3_services`, `aws_vpc_endpoint.dynamodb` (updated) | Their `route_table_ids` now include table 1, so AWS adds the S3 and DynamoDB endpoint routes to it | Table 1 needs its endpoint routes before any subnet uses it |
| 5 | `aws_route_table_association.service[1]` (updated) | The AZ 1 service subnet moves from table 0 to table 1 | Last. Its `depends_on` lists `aws_route.service_default_nat`, `aws_route.service_default_dual_homed`, `aws_vpc_endpoint.s3_services` and `aws_vpc_endpoint.dynamodb`, so Terraform waits for steps 1 to 4 |

Notes on this order:

- `depends_on` names whole resources, so the AZ 1 association waits for every NAT route, not only its own. That is intentional, and it is valid in every mode.
- Table 0 is not replaced. A `moved` block maps the old unindexed `aws_route_table.service_private` to `aws_route_table.service_private[0]`, so the existing table, its route and its NAT keep their addresses.
- The ECS services for the control plane, gatekeeper-egress, gatekeeper-ingress and the console depend on the associations. They update only after step 5.

## 4. Plan checks

Run from the operator's deployment environment, with the same backend and variables as the apply (`README.md`, "Provisioning"). Use `-detailed-exitcode`, which exits 0 for no changes, 2 when there are changes, and 1 on error.

```bash
cd landing-zones/aws
terraform plan -detailed-exitcode \
  -var="account_id=<YOUR_AWS_ACCOUNT_ID>" \
  -var="certificate_arn=<YOUR_ACM_CERT_ARN>"
echo "exit=$?"
```

Add any other variables your install sets, such as `egress_mode`, `az_count` and `ingress_mode`, so the plan matches the install you are changing.

| Case | Expected exit code | What to check |
|---|---|---|
| Existing install at the defaults (`dual_homed`, `az_count` 2) | **0** | No changes. Exit 2 means a diff to review before any apply. Do not apply until you understand it |
| Existing `nat` install, `az_count` 2 (the migration) | **2** | Only the AZ 1 additions and the AZ 1 association and endpoint updates from [section 3](#3-safe-cutover-order). Zero destroys. If anything else changes, or a table or NAT gateway for index 0 is replaced, stop and review |
| `az_count` 3 | **2** | Additions for the AZ 2 subnets, mount target, endpoint interfaces (and, in `nat`, the AZ 2 EIP, NAT gateway, table and route), and a new revision of the control plane task definition. Zero destroys |
| `dual_homed` with `az_count` 3 | **2** (with a `check` warning) | The `dual_homed_single_egress_host` warning is expected. It is a warning and does not fail the plan |

To review a saved plan, write it with `-out` and inspect it with `terraform show` before applying it:

```bash
terraform plan -detailed-exitcode -out=multi-az.tfplan ...
terraform show multi-az.tfplan
```

The offline tests (`terraform test` in `landing-zones/aws/tests`, which CI runs) check the evaluated counts with mocked providers. They do not replace the plan check against real state, because only a real plan reads the live Availability Zones and existing state.

After apply, the installer's verify step (`packages/installer`) checks that every service route table has a default route. In `nat` mode it expects one table per service subnet.

## 5. Raising `az_count` to 3

- The control plane task definition changes (`FACTORY_ECS_SUBNETS` now includes the AZ 2 agents subnet). The control plane rolls with stop-before-start, so it is unavailable for the start time described in the [README](README.md#control-plane-single-ledger-writer). Schedule the change for a window.
- Interface endpoints add one network interface per endpoint in AZ 2, which costs hourly per AZ. See [Interface endpoints and their cost](README.md#interface-endpoints-and-their-cost).
- `dual_homed` keeps all egress in AZ 0 and warns at plan time. Use `egress_mode = "nat"` to get per-AZ egress.
- Do not lower `az_count` after this. See the README.

## 6. Operator deploy point

This is the deploy point for both changes. It has outage risk, so the operator owns the decision and the window.

1. Run the plan check in [section 4](#4-plan-checks) and review the plan.
2. Apply it from the operator's deployment environment: the installer (`packages/installer`), or the `terraform apply` in the README's "Provisioning" section, with the same variables.
3. Confirm with `factory status`, which runs the installer's verify, and check the ALB target health for the control plane and the console.

**Rollback.** Raising `az_count` is not reversible in place. Rolling the nat migration back means reverting this module to the single-table revision and applying again. That path has not been rehearsed on this branch, so rehearse it on a non-production install first.
