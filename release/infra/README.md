# Release infrastructure (#864)

Terraform for what the factory release needs outside an adopter's landing zone:

- ECR Public repositories for the five platform images (`factory-control-plane`, `-gatekeeper-egress`, `-gatekeeper-ingress`, `-console`, `-agent-runtime`). Image URIs read `public.ecr.aws/<alias>/<repository>@sha256:...`. The alias is the registry alias (the default one is a random string; a custom alias is requested in the ECR Public console and cannot be set through the API). No account id appears in a URI.
- A private, encrypted artifacts bucket that expires build output after 30 days.
- The `factory-release` CodeBuild project (privileged, for Docker) and its role. The role can push to those five repositories only, read `factory/release/SIGNING_KEY`, write the artifacts bucket and use the GitHub connection. It cannot read any other secret.

Nothing here is in an adopter's module (`landing-zones/aws`). No account id, alias, connection ARN or secret is committed: they are variables.

## Apply (an operator, with their own AWS credentials)

```
cd release/infra
terraform init -backend-config="bucket=<state bucket>" -backend-config="key=release/terraform.tfstate" -backend-config="region=us-east-1"
terraform apply -var registry_alias=<alias> -var github_connection_arn=<arn of an AVAILABLE CodeConnections connection>
```

Repositories that already exist are adopted with `terraform import 'aws_ecrpublic_repository.image["factory-console"]' factory-console`.

## Cut a release

```
aws codebuild start-build --project-name factory-release --source-version <commit> \
  --environment-variables-override name=RELEASE_VERSION,value=0.1.0-rc.1,type=PLAINTEXT name=RELEASE_CHANNEL,value=beta,type=PLAINTEXT
```

The build pushes the images, records their digests, builds the module tarball and CLI packages, signs the manifest, the tarball, the CLI packages and the feed with `factory/release/SIGNING_KEY`, and refuses to finish if any asset carries an account id (`scripts/release/check-assets.mjs`). Output lands in the artifacts bucket. To publish, download it and run `release/publish.sh <version> <stable|beta> <dir> <commit>` with a short-lived GitHub token (for example a GitHub App installation token); no long-lived token is stored. A project that sets `github_token_secret_arn` publishes by itself at the end of the build.

A version with a `-` (for example `0.1.0-rc.1`) is a pre-release on the `beta` channel; the installer reads the manifest's `module_url`, `module_sha256` and image digests and verifies the manifest signature against the key embedded in the CLI.
