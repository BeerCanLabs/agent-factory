#!/usr/bin/env bash
# Writes this machine's Compose tokens to .env (or the file you name), once. Run it again after an update: it adds
# any token that is missing and never changes one that is there. Nothing is printed.
set -euo pipefail
file="${1:-$(cd "$(dirname "$0")" && pwd)/.env}"
umask 077
touch "$file"
chmod 600 "$file"
random() { head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'; }
add() { # name [prefix]
  grep -q "^$1=." "$file" && return
  # Start on a new line even when the file does not end with one.
  [ -z "$(tail -c 1 "$file")" ] || echo >> "$file"
  printf '%s=%s%s\n' "$1" "${2:-}" "$(random)" >> "$file"
}
add FACTORY_LOCAL_ADMIN_TOKEN
add FACTORY_LOCAL_RUN_TOKEN_KEY
add FACTORY_LOCAL_CALLBACK_SIGNING_KEY
add FACTORY_LOCAL_PRESENCE_TOKEN
# The control plane accepts a service key only in this shape.
add FACTORY_LOCAL_GATEKEEPER_EGRESS_KEY fk_
add FACTORY_LOCAL_GATEKEEPER_INGRESS_KEY fk_
echo "Compose tokens are in $file (readable by you only)."
