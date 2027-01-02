#!/usr/bin/env bash
# Private-network conformance (agent-factory #860). Static checks always; live checks with --live <deployment-id>
# (needs the adopter's cloud credentials and the factory installer).
set -euo pipefail
cd "$(dirname "$0")/.."
# Terraform is required, never skipped: a missing binary must fail the gate, not silently drop the mock-provider tests.
if ! type -P terraform >/dev/null; then
  echo "conformance: terraform is not installed or not on PATH; it is required to validate and test the landing zone (install Terraform >= 1.10)" >&2
  exit 1
fi
npx tsx --test packages/conformance/src/private-network.test.ts packages/conformance/src/egress.test.ts packages/conformance/src/console-words.test.ts packages/conformance/src/plain-language.test.ts
# Plain-language guard (GAP-435, GAP-448): every console screen is rendered, the round 2 screens with factory data, and checked against the banned-terms list.
(cd packages/console && npx tsx --test src/copy/plain-language.test.tsx src/copy/plain-language-r2.test.tsx src/copy/plain-language-r3.test.tsx src/copy/plain-language-r4.test.tsx src/copy/plain-language-r5.test.tsx)
terraform -chdir=landing-zones/aws init -backend=false -input=false >/dev/null
terraform -chdir=landing-zones/aws validate
terraform -chdir=landing-zones/aws test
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
