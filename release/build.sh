#!/usr/bin/env bash
# build.sh <version> <registry> <out>: the build stage of a release (DESIGN_AUTHORITY.md §6.21 BR3). Installs the lockfile,
# builds and pushes the images, and packs the CLI. It runs third-party code, so it must never see the signing key or a
# GitHub token; release/sign.sh does the rest, in another job, from what this leaves in <out>.
set -euo pipefail
v="$1"; reg="$2"; out="$3"
cd "$(dirname "$0")/.."
if [ -n "${FACTORY_RELEASE_SIGNING_KEY:-}${GH_TOKEN:-}${GITHUB_TOKEN:-}" ]; then echo "the build stage must not hold the signing key or a GitHub token (BR3)" >&2; exit 1; fi
npm ci --ignore-scripts --no-audit --no-fund
mkdir -p "$out"
./release/build-images.sh "$v" "$reg" "$out/images.json"
node scripts/release/build-cli.mjs "$v" "$out" > /dev/null
git rev-parse HEAD > "$out/COMMIT"
(cd "$out" && sha256sum -- *)
