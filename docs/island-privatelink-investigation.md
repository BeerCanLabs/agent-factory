# Island PrivateLink investigation (E0, issue #1060)

Scope: reading only. Findings (a) to (d) from the island plan, the final endpoint set for E4, and whether the conditional proxy story (S20) is needed. Values are examples only (account `123456789012`, `example.*`, `vpc-example`). Paths: `landing-zones/...`, `packages/...` and `scripts/...` are from the repository root. Bare names such as `login.ts`, `app.ts` and `aws/accountant.ts` are under `packages/control-plane/src`. Property-manager citations carry the full `packages/property-manager/src` path.

## (a) Outbound HTTPS proxy support

**No.** The control plane has no proxy support.

- No `HTTPS_PROXY`, `ProxyAgent`, `NodeHttpHandler` or dispatcher setting exists under `packages/control-plane/src`.
- Third-party calls use the global `fetch`: `workload-identity.ts:314` (the fetch inside `defaultStsTransport`, declared at `:311`; citations in this doc use `:314` for the fetch), `github-app-install.ts:130-233`, `github-app-setup.ts:127,283`, `discord-app-setup.ts:88`, `dm-surfaces.ts:125-154`.
- Sign-in calls go through `fetcher(state)` (`login.ts:423`), which is `state.oauthFetch ?? fetch`. `login.ts:436,450,662,669`.
- AWS SDK clients are built with only region and credentials, so they use the SDK default handler with no proxy: `aws/accountant.ts:45,87,159`, `aws/s3-reader.ts:24`, `aws/data-export.ts:136`, `aws/skill-checker.ts:15`, `aws/sdk-cli.ts:100-102`, `packages/secrets-bind/src/index.ts:242,262`.
- The control plane also runs `@beercanlabs/factory-property-manager` in-process: `index.ts:25,399` (`ecsRuntime`) and `index.ts:205` (`awsDeployProvider`). The landing zone sets `FACTORY_RUNTIME=ecs` on the task (`landing-zones/aws/ecs.tf:112`), so both are active. Its clients use the default handler: EC2 (`packages/property-manager/src/runtime-ecs.ts:53`), ECS (`packages/property-manager/src/runtime-ecs.ts:66`, `packages/property-manager/src/aws/ecs.ts:15,139`), ECR (`packages/property-manager/src/aws/ecr.ts:13`), IAM (`packages/property-manager/src/aws/iam.ts:204,282,389,402,415`), CodeBuild (`packages/property-manager/src/aws/codebuild.ts:82,174,217`), CloudWatch Logs (`packages/property-manager/src/aws/ecs.ts:202`, `packages/property-manager/src/aws/codebuild.ts:250`), Secrets Manager (`packages/property-manager/src/aws/ecs.ts:16`), plus S3 and ECS probes (`packages/property-manager/src/aws/iam.ts:101,118`). S20's request-handler scope must cover these too.
- Calls to the gatekeeper-egress (`app.ts:3555,5763,5858`, `skill-builder.ts:785-787` (`${base}/skill-docs`), base `gatekeeperEgressUrl`, `app.ts:395`) and the gatekeeper-ingress (`ingress-hooks.ts:51`, `progress-routes.ts:114`, base `gatekeeperIngressUrl`, `app.ts:401`) are plain `fetch` to internal base URLs. They are internal calls, not proxy use.

Smallest change (S20, default off): a config-gated undici `ProxyAgent` installed as the global fetch dispatcher, plus the same proxy URL given to the SDK clients through a request handler. Off by default, so today's behaviour is unchanged. Do not proxy the internal gatekeeper URLs (a no-proxy list naming both `gatekeeperEgressUrl` and `gatekeeperIngressUrl`). The AWS SDK clients would only need it for any endpoint not served privately.

Env-only option: Node 22 can route global `fetch` through a proxy with `NODE_USE_ENV_PROXY` plus `HTTPS_PROXY` and `NO_PROXY` (`packages/control-plane/Dockerfile` uses `node:22-alpine`). It depends on a Node 22 patch release that was not verified here. `NO_PROXY` would cover both internal gatekeeper URLs. It does not cover the AWS SDK clients, which need a request handler. The code change above is preferred only if the env option is unavailable on the pinned image. Open question: does the pinned Node 22 patch release support it? Whichever fetch option is chosen, AWS SDK calls are not routed through egress: every AWS service the control plane calls has an interface or gateway endpoint (X1208).

**S20 is needed** if the island control plane must reach third-party hosts (sign-in provider, GitHub, Discord) through gatekeeper-egress as plan E4 requires, or must reach AWS services without a VPC endpoint through egress (none today: X1208 gave `iam`, `ce`, `codebuild`, `sqs` and `events` interface endpoints).

## (b) AWS endpoints the control plane calls

Per client in code (feature-gated unless noted):

| Service | Where | Notes |
| --- | --- | --- |
| sts | `aws/accountant.ts:27,45`; `workload-identity.ts:26`; fetch at `:314` | AssumeRole for cost and compute reads; plus a presigned GetCallerIdentity request that the server fetches from the regional or global `sts` host (checked by `STS_HOST`, `workload-identity.ts:26`) |
| ecs | `aws/accountant.ts:26,159` | ListTasks and DescribeTasks for compute cost |
| ce (Cost Explorer) | `aws/accountant.ts:13,87` | Fixed to `us-east-1`; interface endpoint added (X1208) |
| s3 | `aws/s3-reader.ts:9,24`, `aws/data-export.ts:8,136`, `aws/sdk-cli.ts:25,100` | Gateway endpoint (planned) |
| sqs, events | `aws/sdk-cli.ts:26-27,101-102` | Used by the SDK CLI helper; interface endpoints added (X1208) |
| codebuild | `aws/skill-checker.ts:1,15` | Skill checking feature; interface endpoint added (X1208) |
| secretsmanager | `packages/secrets-bind/src/index.ts:6-10,313,601` | Via `@beercanlabs/factory-secrets-bind` (workspace package `packages/secrets-bind`). The landing zone always sets `FACTORY_SECRETS_AWS_PREFIX` on the control-plane task (`landing-zones/aws/ecs.tf:142`) and `index.ts:296` calls `providersFromEnv()` at startup, which registers the provider (`secrets-bind/src/index.ts:601`) |

Bedrock is not called by the control plane directly; model listing goes to the gatekeeper-egress (`app.ts:3488,5836`). DynamoDB: no client found in control-plane code.

### Final endpoint set (E4 upper bound: ecr.api, ecr.dkr, logs, ecs, sts, secretsmanager, monitoring, ssm)

| Endpoint | Decision | Reason |
| --- | --- | --- |
| ecr.api | keep | ECS needs it for image pulls, and the control plane calls ECR through property-manager (`packages/property-manager/src/aws/ecr.ts:13`) |
| ecr.dkr | keep | ECS image pulls (registry traffic); not called by control-plane code directly |
| logs | keep | ECS task log delivery, and the control plane reads logs through property-manager (`packages/property-manager/src/aws/ecs.ts:202`, `packages/property-manager/src/aws/codebuild.ts:250`) |
| ec2 | add (new) | `packages/property-manager/src/runtime-ecs.ts:53` (DescribeSubnets, DescribeRouteTables) is on the `FACTORY_RUNTIME=ecs` path, so it runs at runtime; it is outside the plan's eight, so the island set adds `ec2` as an interface endpoint (X1208); AWS SDK calls are not routed through egress |
| iam | interface endpoint | `packages/property-manager/src/aws/iam.ts` calls IAM. IAM has an interface endpoint with the global service name `com.amazonaws.iam` (no region; private DNS `iam.amazonaws.com` and `iam.global.api.aws`). The island set includes it (X1208); AWS SDK calls are not routed through egress |
| codebuild | interface endpoint (X1208) | `packages/property-manager/src/aws/codebuild.ts:82,174,217` and `aws/skill-checker.ts:15`; feature-gated (build strategy and skill checking), gating not verified |
| ecs | keep | `accountant.ts:159` |
| sts | keep | `accountant.ts:45` (AssumeRole). The presigned exchange is a separate matter, see the STS host note below |
| secretsmanager | keep | `packages/secrets-bind/src/index.ts:313`; needed by the control plane unconditionally whenever the prefix is set |
| monitoring | drop | No CloudWatch metrics client or `PutMetricData` found in control-plane code; no evidence of need |
| ssm | drop | No SSM client or parameter read found; no evidence of need (an ECS exec feature would justify adding it) |

X1208 decision: `ce`, `sqs`, `events`, `iam` and `codebuild` get interface endpoints, alongside `ec2`. The drop of `monitoring` and `ssm` is also limited to what was read: property-manager was scanned for client constructors only, and no metrics or SSM client was seen. Today the existing-VPC set is `ecr.api`, `ecr.dkr`, `logs` plus `secretsmanager` only when an agent declares secrets (`landing-zones/aws/network.tf:459-464`). That gating is for agent secrets; the control plane needs `secretsmanager` regardless, so E4 must not inherit it for the island set; the full historical set at line 460 is default mode only. The island set therefore adds `ecs` and `sts` to those, keeps six of the eight, and adds `ec2`, `iam` and `codebuild` per the X1208 decision above.

STS host note: `STS_HOST` (`workload-identity.ts:26`) accepts the global host `sts.amazonaws.com` as well as regional hosts, and `defaultStsTransport` (`workload-identity.ts:314`) fetches the presigned URL exactly as the workload sent it. An STS interface endpoint helps only if the URL names the regional host. The plan assumes island workloads presign against the regional STS host, so the `sts` endpoint covers it. This is an assumption to confirm: either enforce regional presigning, or give the global host an egress route. How the global host resolves inside the island was not verified here.

## (c) Where sign-in token exchange runs

**On the server.** `login.ts:660-662` builds a `grant_type=authorization_code` form with the PKCE `code_verifier` (and `client_secret` when configured) and POSTs it from the control plane to the IdP token endpoint. `login.ts:669` then fetches the userinfo. The browser only carries the redirect. `mcp-oauth.ts:2168-2182` also handles RFC 8693 token exchange for workload identity, using `defaultStsTransport` (the fetch is at `workload-identity.ts:314`; the declaration is at `:311`). So the control plane needs an outbound route to the IdP token and userinfo hosts, which is why a proxy or gatekeeper route is required.

## (d) NLB targeting the ALB and its health check

Present today (`landing-zones/aws/alb.tf`): an application load balancer `aws_lb.factory` (line 2-5), target groups of `target_type = "ip"` with matcher `200` (lines 48-59, 73-76, 163-169), a 443 listener whose default action is the fixed 404 `not found` when `unmatched_host_action = "not_found"` (lines 88-99), and a port 80 listener redirecting with `HTTP_301` (lines 146-155). There is no NLB or endpoint service in the repository yet.

Planned (plan.md, E3), recorded here as the E0(d) answer:

- An NLB target group of target type `alb` registers the ALB as the target (supported for an internal NLB in front of an ALB). TLS is TCP passthrough; the ALB terminates it.
- The NLB health check is **HTTP on port 80** with matcher **200-399**, because the port 80 listener answers 301.
- A **443 probe without a valid Host header gets the fixed 404** and so would be unhealthy. It must not be used as the health check.
- `preserve_client_ip = false` is set explicitly. The ALB security group admits the NLB subnets on 443 and 80.
- Change against the plan: plan.md says E0(d) confirms this behaviour before E3 merges. This doc is read-only and nothing was probed live, so the confirmation moves to the first apply (manual `curl` with each Host header, and the NLB target health). The E3 health-check story should record that it relies on this unconfirmed behaviour.

## Summary

| Question | Answer |
| --- | --- |
| Proxy support | No; S20 needed |
| Endpoint set | ecr.api, ecr.dkr, logs, ecs, sts, secretsmanager; drop monitoring, ssm; add ec2, iam (`com.amazonaws.iam`), codebuild, events, sqs, ce (X1208) |
| Sign-in exchange on server | Yes |
| NLB to ALB | target type `alb`, HTTP 80 check, matcher 200-399, 443 without Host gets fixed 404 |
