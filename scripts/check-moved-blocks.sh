#!/usr/bin/env bash
# Fails if a resource whose count references existing_vpc_id has no moved block from its un-indexed address.
# Gating a resource with count turns aws_x.y into aws_x.y[0]; without `moved { from = aws_x.y }` the default-mode
# plan would destroy and recreate it. Existing-mode-only resources (count is 0 when existing_vpc_id is null, e.g.
# `existing_vpc_id == null ? 0 : 1`) are new in that mode, have no prior state, and are exempt. Usage: check-moved-blocks.sh [dir ...] (default: landing-zones/aws)
set -euo pipefail
cd "$(dirname "$0")/.."
dirs=("$@")
[ "${#dirs[@]}" -gt 0 ] || dirs=(landing-zones/aws)
fail=0
for d in "${dirs[@]}"; do
  [ -d "$d" ] || { echo "check-moved-blocks: no such directory: $d" >&2; exit 2; }
  files=("$d"/*.tf)
  [ -e "${files[0]}" ] || continue
  # Pass 1: gated resources (type.name). Pass 2: un-indexed moved "from" addresses.
  gated="$(awk '
    /^resource[[:space:]]+"/ { split($0, p, "\""); addr = p[2] "." p[4]; inres = 1; next }
    /^}/ { inres = 0; next }
    inres && /^[[:space:]]+count[[:space:]]*=/ && /existing_vpc_id/ \
      && !/existing_vpc_id[[:space:]]*==[[:space:]]*null[^?]*\?[[:space:]]*0[[:space:]]*:/ { print addr }
  ' "${files[@]}" | sort -u)"
  moved="$(awk '
    /^moved[[:space:]]*\{/ { inmv = 1; next }
    /^}/ { inmv = 0; next }
    inmv && /^[[:space:]]*from[[:space:]]*=/ { sub(/^[^=]*=[[:space:]]*/, ""); gsub(/[[:space:]]+$/, ""); print }
  ' "${files[@]}" | sort -u)"
  while IFS= read -r addr; do
    [ -n "$addr" ] || continue
    if ! grep -Fxq -- "$addr" <<<"$moved"; then
      echo "check-moved-blocks: $addr is gated on existing_vpc_id but has no moved block (from = $addr) in $d" >&2
      fail=1
    fi
  done <<<"$gated"
done
[ "$fail" = 0 ] && echo "check-moved-blocks: ok"
exit "$fail"
