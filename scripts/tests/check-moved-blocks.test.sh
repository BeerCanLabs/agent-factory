#!/usr/bin/env bash
# Self-test for check-moved-blocks.sh. Asserts the exit code of the current tree and of each fixture; every failing
# fixture must also name the offending resource.
set -uo pipefail
cd "$(dirname "$0")/../.."
S=scripts/check-moved-blocks.sh F=scripts/tests/check-moved-blocks
bad=0
$S >/dev/null || { echo "FAIL: current tree should pass"; bad=1; }
expect_pass() { $S "$F/$1" >/dev/null 2>&1 || { echo "FAIL: $1 should pass"; bad=1; }; }
expect_fail() { # fixture, resource address that must be named
  local out rc
  out="$($S "$F/$1" 2>&1)"; rc=$?
  [ "$rc" -ne 0 ] || { echo "FAIL: $1 should fail"; bad=1; }
  grep -Fq "$2 is gated" <<<"$out" || { echo "FAIL: $1 output should name $2"; bad=1; }
}
expect_pass ok
expect_pass ok-forms
expect_pass ok-moved-comment
expect_pass ok-oneline
expect_pass ok-oneline-moved
expect_fail missing aws_vpc.factory
expect_fail fail-loose-and aws_vpc.loose
expect_fail fail-nested-ternary aws_vpc.nested
expect_fail fail-local aws_vpc.viaLocal
expect_fail fail-multiline aws_vpc.multi
expect_fail fail-not-null-nested aws_vpc.notnull
expect_fail fail-oneline aws_vpc.oneline
expect_fail fail-oneline aws_subnet.viaOnelineLocal
[ "$bad" = 0 ] && echo "check-moved-blocks self-test: ok"
exit "$bad"
