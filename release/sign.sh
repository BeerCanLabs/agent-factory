#!/usr/bin/env bash
# sign.sh <version> <stable|beta> <in> <out>: the signing stage of a release (DESIGN_AUTHORITY.md §6.21 BR3). It installs no
# packages and builds nothing: from <in>, what release/build.sh left, it takes only the image digests and the CLI packages.
# The module tarball, the manifest and the feed are made here from this checkout, which must be at the commit that was
# built. Needs FACTORY_RELEASE_SIGNING_KEY. FACTORY_PREVIOUS_FEED may name the last releases.json.
set -euo pipefail
v="$1"; channel="$2"; in="$(cd "$3" && pwd)"; mkdir -p "$4"; out="$(cd "$4" && pwd)"
cd "$(dirname "$0")/.."
: "${FACTORY_RELEASE_SIGNING_KEY:?is not set}"
base="https://github.com/${REPO:-BeerCanLabs/agent-factory}/releases/download/v$v"
commit="$(git rev-parse HEAD)"
[ "$(cat "$in/COMMIT")" = "$commit" ] || { echo "the build is of $(cat "$in/COMMIT"), this checkout is $commit" >&2; exit 1; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "the checkout has changes" >&2; exit 1; }
cp "$in/images.json" "$out/images.json"
cp "$in"/factory-*.tar.gz "$out/"
node scripts/release/packages.mjs "$v" "$out" > "$out/packages.json"
node scripts/release/pack-landing-zone.mjs "$v" "$commit" "$out/landing-zone-aws-$v.tar.gz"
node scripts/release/manifest.mjs "$v" "$base/landing-zone-aws-$v.tar.gz" "$out/landing-zone-aws-$v.tar.gz" "$out/images.json" "$out/release-manifest.json"
node scripts/release/sign.mjs "$out/release-manifest.json" "$out/landing-zone-aws-$v.tar.gz" "$out"/factory-*.tar.gz
node scripts/release/feed.mjs "${FACTORY_PREVIOUS_FEED:--}" "$v" "$channel" "$base" "$out/packages.json" "$out/releases.json"
node scripts/release/sign.mjs "$out/releases.json"
echo "$commit" > "$out/COMMIT"
node scripts/release/check-assets.mjs "$out"
