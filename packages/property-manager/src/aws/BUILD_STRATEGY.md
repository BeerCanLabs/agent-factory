# Agent Container Build Strategy

## Objective
To establish a secure, cloud-native architecture for building agent Docker images dynamically when `POST /api/v1/registry/agents` is invoked with a GitHub repository URL, transitioning the Factory to a native PaaS model.

## Evaluated Approaches

### 1. AWS CodeBuild (Recommended)
AWS CodeBuild is a fully managed build service that compiles source code, runs tests, and produces ready-to-deploy software packages (including Docker images).

**Architecture Flow:**
1. **API Invocation:** `POST /api/v1/registry/agents` receives a GitHub URL.
2. **Trigger Build:** The Factory's Control Plane (via AWS SDK) calls `StartBuild` on a pre-provisioned generic AWS CodeBuild project, passing the GitHub URL and target ECR repository/tag as environment variables (or source overrides).
3. **Build Execution:** three builds fetch the source, build and test it, and publish the image to Amazon ECR (see Stages below).
4. **Completion:** the control plane polls each build and updates the agent's deployment status.

**Pros:**
- **Security:** Fully isolated, ephemeral build environments. No privileged containers required in the Control Plane.
- **Scalability:** Automatically scales to handle multiple concurrent agent builds.
- **Native Integration:** Seamless integration with IAM, ECR, and EventBridge.
- **Serverless:** No underlying compute to manage for builds (unlike EC2-based ECS).

### 2. Docker-in-Docker (DinD) on ECS
Running the Docker daemon inside an ECS container (where the Factory runs) to build images locally.

**Cons (Why it is NOT recommended):**
- **Security Risk:** Requires containers to run in `privileged` mode, exposing the host instance to severe security risks (container escape).
- **Fargate Incompatibility:** AWS Fargate does not support `privileged` containers. You would be forced to use ECS on EC2, increasing operational overhead.
- **Resource Contention:** Builds can be highly CPU/memory intensive, potentially starving the Control Plane API processes if run on the same compute nodes.

## Stages and identities

Admission is three CodeBuild builds, each with its own role (DESIGN_AUTHORITY.md §6.8 L3; `landing-zones/aws/codebuild.tf`):

| Stage | Project | May | Runs submitted code |
|---|---|---|---|
| Fetch | `factory-agent-fetcher` | read the source token and skill packages, store the source | no |
| Test | `factory-agent-builder` | write its own log | yes: the Dockerfile and the tests |
| Publish | `factory-agent-publisher` | read the stored image, push to `factory-dynamic-agents` | no |

The control plane starts them in turn (`codebuild.ts`). The test stage gets a link to its own source and a link that stores its image once (`handoff.ts`). A tag is written once, and the control plane reads the digest from the registry (`image-digest.ts`). Skill checks follow the same split: `factory-skill-checker` reads a skill, `factory-skill-tester` runs it.

## Recommendation Summary
For a secure, scalable, and cloud-native PaaS architecture on AWS, **AWS CodeBuild** is the definitive choice for on-the-fly container builds. It avoids the severe security implications and infrastructure limitations of DinD, maintains compatibility with serverless compute (Fargate), and integrates securely and natively with Amazon ECR via IAM roles.
