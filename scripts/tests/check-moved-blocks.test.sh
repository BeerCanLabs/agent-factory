#!/usr/bin/env bash
# Self-test for check-moved-blocks.sh: the current tree and the ok fixture pass; the missing fixture fails and names the resource.
set -uo pipefail
cd "$(dirname "$0")/../.."
S=scripts/check-moved-blocks.sh F=scripts/tests/check-moved-blocks
bad=0
$S >/dev/null || { echo "FAIL: current tree should pass"; bad=1; }
$S $F/ok >/dev/null || { echo "FAIL: ok fixture should pass"; bad=1; }
out="$($S $F/missing 2>&1)"; rc=$?
[ "$rc" -ne 0 ] || { echo "FAIL: missing fixture should fail"; bad=1; }
grep -q 'aws_vpc.factory' <<<"$out" || { echo "FAIL: output should name aws_vpc.factory"; bad=1; }
[ "$bad" = 0 ] && echo "check-moved-blocks self-test: ok"
exit "$bad"
