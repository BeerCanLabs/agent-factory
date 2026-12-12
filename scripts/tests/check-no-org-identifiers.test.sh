#!/usr/bin/env bash
# Tests for scripts/check-no-org-identifiers.sh. Fixtures are built at run time in a temp dir outside the repo, from
# fragments, so this file itself holds no identifier-shaped text. Usage: bash scripts/tests/check-no-org-identifiers.test.sh
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
script="$root/scripts/check-no-org-identifiers.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
failures=0

# Fragments: join to form values the script must reject.
digits12="9876""54321098"
ok_account="1234""56789012"
arn_pre="arn:""aws:iam::"
vpc_hex="0a1b""2c3d4e5f"
mkfile() { printf '%s\n' "$2" >"$tmp/$1"; echo "$tmp/$1"; }

expect() { # expect <pass|fail> <name> <file>
  local want=$1 name=$2 f=$3 rc=0
  bash "$script" --files "$f" >"$tmp/out" 2>&1 || rc=$?
  if { [ "$want" = pass ] && [ "$rc" -eq 0 ]; } || { [ "$want" = fail ] && [ "$rc" -eq 1 ]; }; then
    echo "ok   $name"
  else
    echo "FAIL $name (want $want, rc=$rc)"; sed 's/^/     /' "$tmp/out"; failures=$((failures + 1))
  fi
}

expect pass "example account id"        "$(mkfile p1 "account_id = \"$ok_account\"")"
expect pass "example arn"               "$(mkfile p2 "role ${arn_pre}${ok_account}:role/ops")"
expect pass "example internal hostname" "$(mkfile p3 "host crm.internal.example.com and proxy.internal.example")"
expect pass "factory namespace"         "$(mkfile p4 "control-plane.factory.internal:8088")"
expect pass "short vpc-like word"       "$(mkfile p5 "vpc-endpoint and vpc-0123")"
expect pass "longer digit run is not an account id" "$(mkfile p6 "ts=1${digits12}9")"
expect pass "placeholder accounts"       "$(mkfile p7 "a 000000000000 b 111111111111 ${arn_pre}000000000000:role/x")"
expect pass "zero-padded counter"       "$(mkfile p8 "id 000000000042 and 555555555555")"
expect fail "hyphen-prefixed account id" "$(mkfile f5 "bucket tfstate-${digits12}")"
expect fail "underscore-prefixed account id" "$(mkfile f6 "name x_${digits12}")"
expect fail "hyphen-suffixed account id" "$(mkfile f7 "name ${digits12}-us")"
expect fail "id before a slug, no URL" "$(mkfile f8 "path /${digits12}-Foo/")"
expect fail "s3 key id-region"         "$(mkfile f9 "s3://bucket/${digits12}-us-east-1")"
expect fail "log path id-region"       "$(mkfile f10 "logs/${digits12}-eu")"
expect fail "id glued after 32 hex"    "$(mkfile f11 "$(printf 'a%.0s' $(seq 32))${digits12}")"
expect fail "id glued before 32 hex"   "$(mkfile f12 "${digits12}$(printf 'a%.0s' $(seq 32))")"
expect fail "large zero-padded id"     "$(mkfile f13 "id 000000""987654")"
hex20="abcdef0123""456789abcd"
expect fail "id then 20 hex"           "$(mkfile f11a "${digits12}${hex20}")"
expect fail "id then 28 hex"           "$(mkfile f11b "${digits12}${hex20}abcdef01")"
expect fail "20 hex then id"           "$(mkfile f12a "${hex20}${digits12}")"
expect fail "bucket article url"       "$(mkfile f14 "https://bucket.s3.amazonaws.com/articles/${digits12}-Uploads")"
# Exact-token allowlist: only a whole token equal to a listed line is skipped, and each other token is still tested.
printf 'kk%s\n' "$digits12" >"$tmp/allow"
export CHECK_ORG_ALLOWLIST="$tmp/allow"
expect pass "listed exact token"       "$(mkfile a1 "see kk${digits12} here")"
expect fail "token longer than listed" "$(mkfile a2 "see kk${digits12}x here")"
expect fail "id alone, token not listed" "$(mkfile a3 "see ${digits12} here")"
printf '%s\n' "$digits12" >"$tmp/allow2"
CHECK_ORG_ALLOWLIST="$tmp/allow2" expect fail "bare id listed in the allowlist" "$(mkfile a6 "see ${digits12}")"
expect fail "listed token then real id" "$(mkfile a4 "kk${digits12} and ${digits12}")"
expect fail "listed token slug then bare id" "$(mkfile a5 "kk${digits12}-Foo ${digits12}")"
unset CHECK_ORG_ALLOWLIST
expect fail "example id then real id"  "$(mkfile f15 "$ok_account then ${digits12}")"
expect fail "id glued to letters"      "$(mkfile f16 "abc${digits12}def")"
expect fail "article url, non-help host" "$(mkfile f17 "https://bucket.example.com/articles/${digits12}-Uploads")"
expect pass "13-digit number"          "$(mkfile p11 "n=${digits12}1")"
ih="inter""nal"
ga=9876; gb=5432; gc=1098
expect pass "plain example host"       "$(mkfile p12 "db.${ih}.example and db.${ih}.example.org")"
expect pass "example host with tld"    "$(mkfile p13 "db.${ih}.example.com")"
expect fail "second .internal label"   "$(mkfile f22 "a.${ih}.corp.${ih}.example")"
expect fail "grouped id, hyphens"      "$(mkfile f23 "acct ${ga}-${gb}-${gc}")"
expect fail "grouped id, spaces"       "$(mkfile f24 "acct ${ga} ${gb} ${gc} end")"
expect pass "plain example id"         "$(mkfile p14 "acct ${ok_account}")"
g1="${ga}-${gb}-${gc}"
expect fail "grouped id beside a longer run" "$(mkfile f25 "${g1} and ${g1}3")"
expect pass "grouped shape inside a longer run" "$(mkfile p15 "${g1}3")"
expect pass "uuid with grouped-looking middle" "$(mkfile p16 "id 00000000-1111-4222-8333-444444444444")"
expect pass "prose number list"        "$(mkfile p17 "1882, 1963, 1996 and 1024 * 1024 + 1024")"
expect fail "grouped id, underscores"  "$(mkfile f27 "acct ${ga}_${gb}_${gc}")"
expect fail "example- prefix host"     "$(mkfile f18 "db.${ih}.example-corp.com")"
expect fail "example then more labels" "$(mkfile f19 "x.${ih}.example.corp.net")"
expect fail "uppercase internal host"  "$(mkfile f20 "HOST.INTER""NAL.corp.net")"
expect fail "bare id cannot be listed" "$(mkfile f21 "${digits12}")"
expect fail "non-example account id"    "$(mkfile f1 "account_id = \"$digits12\"")"
expect fail "non-example arn"           "$(mkfile f2 "role ${arn_pre}${digits12}:role/ops")"
expect fail "non-example internal host" "$(mkfile f3 "host db.inter""nal.corp.net")"
expect fail "vpc id"                    "$(mkfile f4 "vpc_id = \"vpc-${vpc_hex}\"")"

# Diff mode: a throwaway repo with a clean base and a branch that adds one bad line.
repo="$tmp/repo"
git init -q "$repo"
(
  cd "$repo"
  git config user.email t@example.com; git config user.name t
  printf 'clean\n' >a.txt
  git add a.txt; git commit -qm base; git branch -M main
  git checkout -qb pass; printf 'x %s\n' "$ok_account" >>a.txt; git commit -qam ok
  bash "$script" --diff main >/dev/null && echo "ok   diff pass"
  git checkout -qb bad main; printf 'vpc-%s\n' "$vpc_hex" >b.txt; git add b.txt; git commit -qm bad
  if bash "$script" --diff main >"$tmp/out" 2>&1; then echo "FAIL diff fail"; exit 1; else echo "ok   diff fail"; fi
  grep -q 'b.txt:1: vpc-id' "$tmp/out" || { echo "FAIL diff location"; exit 1; }
) || failures=$((failures + 1))

[ "$failures" -eq 0 ] || { echo "$failures failure(s)"; exit 1; }
echo "all passed"
