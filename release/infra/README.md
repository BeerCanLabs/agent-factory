# Release infrastructure (#864)

Terraform for what the factory release needs outside an adopter's landing zone:

- ECR Public repositories for the five platform images (`factory-control-plane`, `-gatekeeper-egress`, `-gatekeeper-ingress`, `-console`, `-agent-runtime`). Image URIs read `public.ecr.aws/<alias>/<repository>@sha256:...`. The alias is the registry alias (the default one is a random string; a custom alias is requested in the ECR Public console and cannot be set through the API). No account id appears in a URI.
- A private, encrypted artifacts bucket that expires build output after 30 days.
- The `factory-release` CodeBuild project (privileged, for Docker), which builds. Its role can push to those five repositories, store unsigned output and use the GitHub connection. It cannot read the signing key or any other secret.
- The `factory-release-sign` CodeBuild project, which signs and publishes. Its role can read `factory/release/SIGNING_KEY` and the unsigned output, store signed output and use the GitHub connection. It installs no packages and runs no build (DESIGN_AUTHORITY.md §6.21 BR3).

Nothing here is in an adopter's module (`landing-zones/aws`). No account id, alias, connection ARN or secret is committed: they are variables.

## Apply (an operator, with their own AWS credentials)

```
cd release/infra
terraform init -backend-config="bucket=<state bucket>" -backend-config="key=release/terraform.tfstate" -backend-config="region=us-east-1"
terraform apply -var registry_alias=<alias> -var github_connection_arn=<arn of an AVAILABLE CodeConnections connection>
```

Repositories that already exist are adopted with `terraform import 'aws_ecrpublic_repository.image["factory-console"]' factory-console`.

## Cut a release

Build, then sign the build's output at the same commit:

```
aws codebuild start-build --project-name factory-release --source-version <commit> \
  --environment-variables-override name=RELEASE_VERSION,value=0.1.0-rc.1,type=PLAINTEXT

aws codebuild start-build --project-name factory-release-sign --source-version <the same commit> \
  --environment-variables-override name=RELEASE_VERSION,value=0.1.0-rc.1,type=PLAINTEXT name=RELEASE_CHANNEL,value=beta,type=PLAINTEXT \
    name=BUILD_OUTPUT,value=releases/<build id>/factory-release,type=PLAINTEXT
```

The build pushes the images, records their digests and packs the CLI; its last log line gives `BUILD_OUTPUT`. The signing stage takes only the image digests and the CLI packages from it. It makes the module tarball, the manifest and the feed itself from the commit, signs them and the CLI packages with `factory/release/SIGNING_KEY`, and refuses to finish if any asset carries an account id (`scripts/release/check-assets.mjs`). Signed output lands under `signed/` in the artifacts bucket. To publish, download it and run `release/publish.sh <version> <stable|beta> <dir> <commit>` with a short-lived GitHub token (for example a GitHub App installation token); no long-lived token is stored. A project that sets `github_token_secret_arn` publishes by itself at the end of the signing stage.

A version with a `-` (for example `0.1.0-rc.1`) is a pre-release on the `beta` channel. The installer verifies the manifest's signature against the key embedded in the CLI, and refuses a manifest of another version than it asked for, one that does not name every image and the module by digest, and an older release than the deployment runs unless `--allow-downgrade` is given.
