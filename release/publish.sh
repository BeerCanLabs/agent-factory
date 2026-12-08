#!/usr/bin/env bash
# publish.sh <version> <stable|beta> <dir> <commit>: creates the GitHub release v<version> (a pre-release for beta) from
# the files build-time produced in <dir>. Needs GH_TOKEN (or an authenticated gh) with contents:write on $REPO; use a
# short-lived GitHub App token rather than a stored one. Refuses if any asset contains an account id.
set -euo pipefail
v="$1"; channel="$2"; dir="$3"; commit="$4"
repo="${REPO:-BeerCanLabs/agent-factory}"
cd "$(dirname "$0")/.."
node scripts/release/check-assets.mjs "$dir"
pre=(); [ "$channel" = beta ] && pre=(--prerelease)
shopt -s nullglob
assets=("$dir"/release-manifest.json "$dir"/release-manifest.json.minisig "$dir"/landing-zone-aws-*.tar.gz "$dir"/landing-zone-aws-*.tar.gz.minisig \
  "$dir"/factory-*.tar.gz "$dir"/factory-*.tar.gz.minisig "$dir"/releases.json "$dir"/releases.json.minisig "$dir"/images.json)
gh release create "v$v" --repo "$repo" --target "$commit" --title "v$v" --notes "Factory release $v ($channel). Images are pinned by digest in release-manifest.json and signed with the factory release key." "${pre[@]}" "${assets[@]}"
