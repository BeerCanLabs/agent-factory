#!/usr/bin/env bash
# build-images.sh <version> <registry> <out.json>: builds and pushes every platform image (linux/amd64), records each
# by digest. The digests are what the signed release manifest names (BR4).
set -euo pipefail
v="$1"; reg="$2"; out="$3"
cd "$(dirname "$0")/.."
case "$reg" in
  *.dkr.ecr.*) aws ecr get-login-password | docker login --username AWS --password-stdin "${reg%%/*}" >/dev/null ;;
  public.ecr.aws*) aws ecr-public get-login-password --region us-east-1 | docker login --username AWS --password-stdin public.ecr.aws >/dev/null ;;
  *-docker.pkg.dev*)
    host="${reg%%/*}"
    cfg="${DOCKER_CONFIG:-$HOME/.docker}/config.json"
    if [ -f "$cfg" ] && grep -Fq "$host" "$cfg"; then
      : # already logged in (the GitHub Actions build job logs in before this script)
    else
      gcloud auth print-access-token | docker login -u oauth2accesstoken --password-stdin "$host" >/dev/null
    fi
    ;;
esac
declare -A IMAGES=(
  [control_plane_image]="factory-control-plane packages/control-plane/Dockerfile"
  [gatekeeper_egress_image]="factory-gatekeeper-egress packages/gatekeeper/Dockerfile"
  [gatekeeper_ingress_image]="factory-gatekeeper-ingress packages/gatekeeper/ingress.Dockerfile"
  [console_image]="factory-console packages/console/Dockerfile"
  [shared_runtime_image]="factory-agent-runtime runtimes/agent-runtime/Dockerfile"
  # RT10: the same runtime with a workspace, in the same repository, so what may build on one may build on the other.
  [workspace_image]="factory-agent-runtime runtimes/workspace/Dockerfile"
)
echo '{}' > "$out"
for key in "${!IMAGES[@]}"; do
  read -r repo dockerfile <<<"${IMAGES[$key]}"
  ref="$reg/$repo:$v"
  [ "$key" = workspace_image ] && ref="$ref-workspace"
  docker buildx build --platform linux/amd64 -f "$dockerfile" -t "$ref" --push --provenance=false --metadata-file /tmp/meta.json . >/dev/null
  digest="$(jq -r '."containerimage.digest"' /tmp/meta.json)"
  pinned="$reg/$repo@$digest"
  # RT1: the shared runtime goes by a tag naming its commit, and by its digest beside it.
  [ "$key" = shared_runtime_image ] && { docker buildx imagetools create -t "$reg/$repo:$(git rev-parse --short=7 HEAD)" "$pinned" >/dev/null; pinned="$reg/$repo:$(git rev-parse --short=7 HEAD)"; runtime_digest="$digest"; }
  jq --arg k "$key" --arg v "$pinned" '.[$k] = $v' "$out" > "$out.tmp" && mv "$out.tmp" "$out"
  echo "  $key $pinned"
done
jq --arg c "$(git rev-parse HEAD)" --arg d "$runtime_digest" '.shared_runtime_commit = $c | .shared_runtime_digest = $d | .shared_runtime_repo = "https://github.com/BeerCanLabs/agent-factory"' "$out" > "$out.tmp" && mv "$out.tmp" "$out"
