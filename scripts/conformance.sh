#!/usr/bin/env bash
# Private-network conformance (agent-factory #860). Static checks always; live checks with --live <deployment-id>
# (needs the adopter's cloud credentials and the factory installer).
set -euo pipefail
cd "$(dirname "$0")/.."
npx tsx --test packages/conformance/src/private-network.test.ts packages/conformance/src/egress.test.ts
if command -v terraform >/dev/null; then
  terraform -chdir=landing-zones/aws init -backend=false -input=false >/dev/null
  terraform -chdir=landing-zones/aws validate
fi
# egress_mode = none must never be committed without the explicit acknowledgement, and is always flagged.
flag=0
while IFS= read -r f; do
  if grep -Eq 'egress_mode"?[[:space:]]*[=:][[:space:]]*"none"' "$f"; then
    echo "::warning file=$f::egress_mode none (no platform egress)"
    grep -Eq 'acknowledge_no_egress"?[[:space:]]*[=:][[:space:]]*true' "$f" || { echo "::error file=$f::egress_mode none without acknowledge_no_egress = true"; flag=1; }
  fi
done < <(git ls-files '*.tfvars' '*.tfvars.json' '*.answers.json' 'examples/**/*.json' 2>/dev/null)
[ "$flag" = 0 ]
if [ "${1:-}" = "--live" ]; then
  node packages/cli/dist/main.js status --deployment "${2:?deployment id}"
fi
echo "private-network conformance: ok"
