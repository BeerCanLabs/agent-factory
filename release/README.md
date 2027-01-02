# Factory releases

A release is two GitHub Actions jobs on a `v*` tag. Published CLI packages, the landing-zone tarball, the signed manifest and `releases.json` stay on GitHub Releases. Existing CLIs verify those files against the minisign public key embedded in the installer (`packages/installer/src/update.mjs`). The signing key does not change, and this path does not use keyless signing.

Old releases keep their image pins on `public.ecr.aws`. That registry stays frozen. New images go to the public Artifact Registry repository named by the `FACTORY_RELEASE_REGISTRY` repository variable (`REGION-docker.pkg.dev/PROJECT/REPOSITORY`).

DESIGN_AUTHORITY.md §6.21 BR3 still holds: the build job cannot read the signing key; the sign job cannot push images or run `npm`, `docker` or a build.

The live workflow is `.github/workflows/release.yml`. `release/github-actions-release.yml` is the same file, kept beside the release scripts.

## Repository variables

Set these as GitHub Actions repository variables. Do not commit project ids, service-account emails or secret resource names.

| Variable | What it holds |
| :--- | :--- |
| `FACTORY_RELEASE_REGISTRY` | Public Artifact Registry repository for new images, `REGION-docker.pkg.dev/PROJECT/REPOSITORY`. |
| `GCP_WIF_PROVIDER` | Workload Identity provider resource name that GitHub Actions uses to sign in. |
| `GCP_RELEASE_BUILD_SA` | Service account the build job impersonates. It can push to the release Artifact Registry repository. It cannot read the signing key. |
| `GCP_RELEASE_SIGN_SA` | Service account the sign job impersonates. It can read the signing-key secret. It cannot push images. |
| `GCP_SIGNING_KEY_SECRET` | Secret Manager resource of the existing minisign secret key, `projects/PROJECT/secrets/SECRET` or the same with `/versions/latest`. |

Also create a protected GitHub environment named `release`, limited to `v*` tags, with a required reviewer. The sign job is the only job that uses that environment.

Workload Identity: both service accounts trust the GitHub OIDC provider for this repository. Bind the build account so only the build job can assume it, and the sign account so only a `release`-environment job on a `v*` tag can assume it.

## Cut a release

1. Confirm the five repository variables and the `release` environment.
2. Tag the commit `vX.Y.Z` or `vX.Y.Z-rc.N` and push the tag.
3. The build job installs the lockfile, builds and pushes the platform images, records each digest, and packs the CLI. It uploads that unsigned output as a workflow artifact.
4. After a reviewer approves the `release` environment, the sign job downloads the unsigned output, fetches the signing key, writes the module tarball, manifest and feed from the same commit, signs them with the existing minisign key, and publishes the GitHub release. A version with a `-` is a pre-release on the `beta` channel.

The installer verifies the manifest signature against the key embedded in the CLI, and refuses a manifest of another version, one that does not name every image and the module by digest, and an older release than the deployment runs unless `--allow-downgrade` is given.

## Verify with a test pre-release

Use an existing v0.1.1 CLI. That build already embeds the current public key, so it accepts a new signature only when the same secret key signed the feed. GitHub's `/releases/latest` URL ignores pre-releases, so point the check at the tag.

1. Push a pre-release tag such as `v0.1.2-rc.1` after this workflow is on the default branch and the variables and environment are set.
2. Wait for the `release` workflow to publish the GitHub pre-release.
3. Download the feed and its signature from that tag:

```
curl -fsSLO https://github.com/BeerCanLabs/agent-factory/releases/download/v0.1.2-rc.1/releases.json
curl -fsSLO https://github.com/BeerCanLabs/agent-factory/releases/download/v0.1.2-rc.1/releases.json.minisig
```

4. Verify with the public key embedded in the v0.1.1 CLI:

```
untrusted comment: factory release public key
RWQTq5R00QDYz0KXObREZkcHNThWUlKi1PdV+Vt5ZdPhoKV1E8JO7yDZ
```

   If `minisign` is installed, write that key to a file and run `minisign -Vm releases.json -p factory.pub`. The v0.1.1 CLI accepts the same signature. Point its feed at the pre-release, then check:

```
mkdir -p ~/.config/beercanlabs-factory
printf '%s\n' '{"feed":"https://github.com/BeerCanLabs/agent-factory/releases/download/v0.1.2-rc.1/releases.json","channel":"beta"}' > ~/.config/beercanlabs-factory/update.json
factory update --check --channel beta
```

   If verification fails, the sign job used a different key.
5. Confirm `release-manifest.json` names the new images at `FACTORY_RELEASE_REGISTRY` by digest, and that those images pull without credentials from the public Artifact Registry repository.

Do not retag or rewrite v0.1.1. That release stays on its original ECR Public pins.
