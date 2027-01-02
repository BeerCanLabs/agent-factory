# Stateful resources (AWS landing zone)

Infrastructure may be torn down and rebuilt; these hold agent data and are never destroyed or replaced by a deploy.
They carry `prevent_destroy` (or live outside the module), `factory plan` fails if a plan would delete or replace one, and
`factory teardown` keeps them unless `--destroy-data` is given with a typed confirmation (agent-factory #861).

| Resource | Holds | Protection |
| --- | --- | --- |
| `aws_efs_file_system.ledger` (+ mount targets, access point) | the ledger: agents, conversations, schedules, grants, approvals, runs | `prevent_destroy`; daily EFS backup (35 days) |
| `aws_s3_bucket.mind` | agent memory and personalities (mind prefixes) | `prevent_destroy`, versioned; old versions kept 90 days, the newest 10 always |
| `aws_s3_bucket.ledger_worm` | Object Lock ledger checkpoints | `prevent_destroy`, Object Lock |
| `aws_s3_bucket.config` | factory configuration documents (sessions, keys, settings) | `prevent_destroy`, versioned |
| `aws_s3_bucket.skill_packages`, `aws_s3_bucket.data_exports` | skill packages, exports | `prevent_destroy`, versioned |
| `aws_ecr_repository.repo`, `aws_ecr_repository.dynamic_agents` | platform and agent images | `prevent_destroy` |
| Secrets Manager `factory/<env>/*` | provider keys, app credentials (GitHub Apps, Discord, Buzz), service keys | created outside the module; read by name only |
| `agent-factory-tfstate-<account>` | Terraform state | outside the module; versioned; old versions kept 90 days, the newest 20 always |
| Deployment-specific DynamoDB tables / buckets | e.g. add-on data | outside the module |

## Existing-VPC mode is greenfield only

Setting `existing_vpc_id` on an install that already runs in the factory-managed VPC is not supported. The factory VPC, its subnets and route tables are not created in that mode, so the plan would destroy them, and the stateful resources above (the ledger EFS mount targets in particular) sit in those subnets. `factory plan` fails if a plan would delete or replace one. Use the mode for a new install only. See the Existing-VPC mode section of [README.md](README.md).

## Before any infrastructure change

1. On-demand AWS Backup of the ledger EFS into a dedicated vault (`aws backup start-backup-job`); wait for `COMPLETED`.
2. Copy the Terraform state object(s) out of the state bucket.
3. Record every Secrets Manager secret name and ARN (never values): `aws secretsmanager list-secrets --query 'SecretList[].[Name,ARN]'`.
4. On-demand DynamoDB backups; `aws s3 sync` each data bucket into a dated backup bucket.

## Restore

- **Ledger EFS:** `aws backup start-restore-job --recovery-point-arn <rp> --metadata file-system-id=<fs>,newFileSystem=false,Encrypted=true,PerformanceMode=generalPurpose,ItemsToRestore='["/factory"]' --iam-role-arn <role>` restores into a recovery directory on the same file system; stop the control plane (desired count 0), move the restored `/factory` into place, start it, then `GET /api/v1/ledger/verify`. The move needs a mount of the file system's root, which its policy refuses: run `aws efs delete-file-system-policy --file-system-id <fs>` after the control plane is stopped, and put the policy back with the next apply before you start it.
- **S3:** objects are versioned; restore a version, or `aws s3 sync s3://<backup-bucket>/<bucket> s3://<bucket>`.
- **Terraform state:** `aws s3 cp <copy> s3://agent-factory-tfstate-<account>/agent-factory/landing-zone.tfstate` (or restore a prior object version).
- **DynamoDB:** `aws dynamodb restore-table-from-backup --target-table-name <name>-restored --backup-arn <arn>`, then swap.

## After a rebuild

`factory status --deployment <id>` checks no public IPs, no IGW/NAT route on agent or service subnets, the 404 default,
platform services running, the egress host, and that the EFS id, buckets and secret count are unchanged. Then verify the
control plane reads the ledger (`/api/v1/ledger/verify`), one agent wakes with its memory, and Discord/Buzz reach it.

## Cutover clean-up

Cutting an existing two-tier deployment over to the private network leaves a few older resources in place, no longer
managed by Terraform (`removed { lifecycle { destroy = false } }`), so nothing is deleted before its replacement exists:

- the `console_route` and `control_plane_dummy` HTTPS listener rules (they route to the same target groups as before);
- the four allow-all `service_out` egress rules on the ALB, control-plane, gatekeeper-egress and gatekeeper-ingress
  security groups.

After the apply, once the front door answers on every host and the tightened `service` egress rules exist, delete those
rules by hand (ALB console or `aws elbv2 delete-rule`, `aws ec2 revoke-security-group-egress`), then drop their
priorities from `reserved_listener_priorities`. Until then the services keep the older, wider egress they had before.
None of these is stateful.
