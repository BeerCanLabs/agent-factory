#!/usr/bin/env bash
# Fails if text carries an organization-specific identifier. Only the documented example values are allowed.
#   Account id   a 12-digit run (not touching another digit) other than 123456789012 or an obvious placeholder (one digit
#                repeated, or zero-padded counters up to 999, such as 000000000001). Whole hex digests (32, 40, 56, 64, 96 or 128 characters) and https://host/.../articles/<id>-Title URLs are skipped
#   ARN          arn:aws...:<12-digit account> with an account other than the allowed ones above
#   Hostname     <host>.internal.<domain> unless the label after .internal is "example" (for example host.internal.example.com)
#   VPC id       vpc- followed by 8 or more hex digits
#
# Usage:
#   check-no-org-identifiers.sh --diff [BASE]   scan only lines added since the merge base with BASE (default origin/main)
#   check-no-org-identifiers.sh --all           scan every tracked file in the working tree
#   check-no-org-identifiers.sh --files F...    scan the named files (used by the tests)
# Exit 0 when clean, 1 on any finding (each is printed as path:line: rule: matched text), 2 on a usage error.
set -euo pipefail

EXAMPLE_ACCOUNT=123456789012
# Obvious fake placeholders: one digit repeated twelve times (000000000000, 111111111111, ...) and zero-padded small
# counters (000000000001). They name no real account, so they are allowed alongside the example account.
PLACEHOLDER_ACCOUNTS='0{12}|1{12}|2{12}|3{12}|4{12}|5{12}|6{12}|7{12}|8{12}|9{12}|0{9}[0-9]{3}'
ALLOWED_ACCOUNTS="${EXAMPLE_ACCOUNT}|${PLACEHOLDER_ACCOUNTS}"
usage() { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

[ "$#" -ge 1 ] || usage
mode=$1
shift

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
meta="$tmp/meta" # one "path:line" per scanned line
text="$tmp/text" # the same lines' content, aligned with meta
: >"$meta"
: >"$text"

case "$mode" in
  --all)
    [ "$#" -eq 0 ] || usage
    cd "$(git rev-parse --show-toplevel)"
    git grep -nI '' >"$tmp/raw" || true
    ;;
  --files)
    [ "$#" -ge 1 ] || usage
    grep -nIH '' -- "$@" >"$tmp/raw" 2>/dev/null || true
    ;;
  --diff) ;;
  *) usage ;;
esac

if [ "$mode" != --diff ]; then
  # raw lines are path:line:content; split at the first :digits: so the content may hold colons.
  awk -v meta="$meta" -v text="$text" '
    match($0, /:[0-9]+:/) { print substr($0, 1, RSTART + RLENGTH - 2) >> meta; print substr($0, RSTART + RLENGTH) >> text }
  ' "$tmp/raw"
else
  [ "$#" -le 1 ] || usage
  base=${1:-origin/main}
  cd "$(git rev-parse --show-toplevel)"
  git diff -U0 --no-color --no-ext-diff --diff-filter=AMR "$base...HEAD" |
    awk -v meta="$meta" -v text="$text" '
      /^\+\+\+ / { file = substr($0, 7); if ($0 == "+++ /dev/null") file = ""; next }
      /^@@ / { s = $3; sub(/^\+/, "", s); split(s, p, ","); line = p[1] + 0; next }
      /^\+/ && file != "" { print file ":" line >> meta; print substr($0, 2) >> text; line++ }
    '
fi

fail=0
report() { # report <rule> <regex> [<allowed-token-regex>]
  local rule=$1 re=$2 allow=${3:-} n tok where
  while IFS=: read -r n tok; do
    [ -n "$n" ] || continue
    if [ -n "$allow" ] && printf '%s\n' "$tok" | grep -Eq -- "$allow"; then continue; fi
    where=$(sed -n "${n}p" "$meta")
    printf '%s: %s: %s\n' "$where" "$rule" "$tok"
    fail=1
  done < <(grep -noE -- "$re" "$text" || true)
}

# 12-digit runs not touching another digit, so tfstate-<id>, x_<id> and <id>-us all count. Two shapes are not account
# ids and are blanked first: hex digests (a whole hex token of a digest length: 32, 40, 56, 64, 96 or 128) and help-article URL ids (https://host/.../articles/<id>-Title); both must stand alone, so an id glued to hex is still caught.
sed -E 's#(https?://[^ /]+/([^ /()]+/)*articles/)[0-9]{12}-[A-Z]#\1-#g' "$text" |
  sed -E 's/(^|[^0-9A-Za-z])([0-9A-Fa-f]{32}|[0-9A-Fa-f]{40}|[0-9A-Fa-f]{56}|[0-9A-Fa-f]{64}|[0-9A-Fa-f]{96}|[0-9A-Fa-f]{128})([^0-9A-Za-z]|$)/\1\3/g' |
  sed -E 's/(^|[^0-9A-Za-z])([0-9A-Fa-f]{32}|[0-9A-Fa-f]{40}|[0-9A-Fa-f]{56}|[0-9A-Fa-f]{64}|[0-9A-Fa-f]{96}|[0-9A-Fa-f]{128})([^0-9A-Za-z]|$)/\1\3/g' >"$tmp/text.ids"
while IFS=: read -r n tok; do
  [ -n "$n" ] || continue
  digits=$(printf '%s' "$tok" | grep -oE '[0-9]{12}')
  printf '%s\n' "$digits" | grep -Eqx "$ALLOWED_ACCOUNTS" && continue
  printf '%s: account-id: %s\n' "$(sed -n "${n}p" "$meta")" "$digits"
  fail=1
done < <(grep -noE '(^|[^0-9])[0-9]{12}([^0-9]|$)' "$tmp/text.ids" || true)

report arn 'arn:aws[a-z-]*:[A-Za-z0-9-]*:[A-Za-z0-9-]*:[0-9]{12}:' "^arn:aws[a-z-]*:[A-Za-z0-9-]*:[A-Za-z0-9-]*:(${ALLOWED_ACCOUNTS}):\$"
report internal-hostname '[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.internal\.[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*' '\.internal\.example([.-]|$)'
report vpc-id 'vpc-[0-9a-f]{8,}'

if [ "$fail" -ne 0 ]; then
  echo "check-no-org-identifiers: organization-specific identifiers found. Use 123456789012 and example.* values only." >&2
  exit 1
fi
echo "check-no-org-identifiers: clean"
