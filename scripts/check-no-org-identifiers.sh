#!/usr/bin/env bash
# Fails if text carries an organization-specific identifier. Only the documented example values are allowed.
#   Account id   a run of exactly 12 digits (also inside an ARN) other than 123456789012 or an obvious placeholder (one digit
#                repeated, or zero-padded counters up to 999, such as 000000000001)
#   Hostname     <host>.internal.<domain> unless the label after .internal is exactly "example" with at most one more label
#                (host.internal.example, host.internal.example.com), after the first .internal, case-insensitively
#   Grouped id   three groups of four digits joined by one hyphen, space or underscore (console format), always a
#                finding; UUIDs are exempt. Not caught: dot or multi-character separators, and a group split across lines
#   VPC id       vpc- followed by 8 or more hex digits
# Account ids are found token by token: a line is split on every character that is not a letter or digit, and each token
# is tested alone. A token is skipped only if it equals a line of scripts/check-no-org-identifiers.allowlist exactly
# (CHECK_ORG_ALLOWLIST overrides the path). A bare 12-digit token is never skipped. Nothing is skipped by shape. The
# allowlist file is scanned like any other file, so a bare id or a stray number in it fails.
#
# Usage:
#   check-no-org-identifiers.sh --diff [BASE]   scan only lines added since the merge base with BASE (default origin/main)
#   check-no-org-identifiers.sh --all           scan every tracked file in the working tree
#   check-no-org-identifiers.sh --files F...    scan the named files (used by the tests)
# Exit 0 when clean, 1 on any finding (each is printed as path:line: rule: matched text), 2 on a usage error.
set -euo pipefail

EXAMPLE_ACCOUNT=123456789012
usage() { sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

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

allowlist=${CHECK_ORG_ALLOWLIST:-$(dirname "$0")/check-no-org-identifiers.allowlist}
# Console-style grouped ids (three groups of four digits, each pair joined by one hyphen, space or underscore) would be
# split by the tokenizer below, so they are found first. The grouped form is never the example id, so each is a
# finding. Every occurrence is judged by its own neighbours: it counts unless a digit touches that occurrence. UUIDs
# (8-4-4-4-12 hex) are blanked first, since their middle groups look like this. Known gaps: other separators (dot,
# two or more characters) are not matched, and a group split across two lines is not seen.
awk '
  BEGIN {
    h = "[0-9A-Fa-f]"; h2 = h h; h4 = h2 h2; h8 = h4 h4; h12 = h8 h4
    uuid = h8 "-" h4 "-" h4 "-" h4 "-" h12
  }
  {
    line = $0
    while (match(line, uuid)) line = substr(line, 1, RSTART - 1) "UUIDUUIDUUIDUUIDUUIDUUIDUUIDUUIDUUIDUUID" substr(line, RSTART + RLENGTH)
    off = 1
    while (off <= length(line)) {
      rest = substr(line, off)
      if (!match(rest, /[0-9][0-9][0-9][0-9][-_ ][0-9][0-9][0-9][0-9][-_ ][0-9][0-9][0-9][0-9]/)) break
      st = off + RSTART - 1; en = st + RLENGTH - 1
      grp = substr(line, st, RLENGTH)
      before = (st > 1) ? substr(line, st - 1, 1) : ""; after = substr(line, en + 1, 1)
      if (before !~ /[0-9]/ && after !~ /[0-9]/) { print NR "\t" grp; off = en + 1 } else off = st + 1
    }
  }
' "$text" >"$tmp/grouped"
while IFS=$'\t' read -r n grp; do
  printf '%s: account-id-grouped: %s\n' "$(sed -n "${n}p" "$meta")" "$grp"
  fail=1
done <"$tmp/grouped"

# Token pass in one awk run. Prints "<line number>\t<12 digits>" for every maximal 12-digit run, in a token that is not an
# exact allowlist entry, whose value is not allowed. Maximal means not touching another digit, so tfstate-<id>, x_<id>,
# <id>-us and abc<id>def all count, while a 13-digit number does not.
awk -v allow="$allowlist" -v ex="$EXAMPLE_ACCOUNT" '
  BEGIN { while ((getline l < allow) > 0) if (l != "" && l !~ /^#/) listed[l] = 1 }
  function placeholder(r,   t) {
    if (r == ex) return 1
    t = r; gsub(substr(r, 1, 1), "", t); if (t == "") return 1       # one digit repeated
    return substr(r, 1, 9) == "000000000"                               # zero-padded counter up to 999
  }
  {
    n = split($0, tok, /[^A-Za-z0-9]+/)
    for (i = 1; i <= n; i++) {
      t = tok[i]
      if (t == "" || (length(t) != 12 && (t in listed))) continue
      while (match(t, /[0-9]+/)) {
        r = substr(t, RSTART, RLENGTH); t = substr(t, RSTART + RLENGTH)
        if (length(r) == 12 && !placeholder(r)) print NR "\t" r
      }
    }
  }
' "$text" >"$tmp/ids"
while IFS=$'\t' read -r n digits; do
  where=$(sed -n "${n}p" "$meta")
  printf '%s: account-id: %s\n' "$where" "$digits"
  fail=1
done <"$tmp/ids"

# Hostnames match case-insensitively. The label right after the FIRST ".internal." must be exactly "example", with at
# most one more (TLD) label: host.internal.example and host.internal.example.com pass; a host with a second
# .internal label, example-corp and example plus two more labels all fail.
while IFS=: read -r n host; do
  [ -n "$n" ] || continue
  lower=$(printf '%s' "$host" | tr 'A-Z' 'a-z')
  rest=${lower#*.internal.}
  if printf '%s\n' "$rest" | grep -Eqx 'example(\.[a-z]+)?'; then continue; fi
  printf '%s: internal-hostname: %s\n' "$(sed -n "${n}p" "$meta")" "$host"
  fail=1
done < <(grep -noiE '[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.internal\.[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*' "$text" || true)
report vpc-id 'vpc-[0-9a-f]{8,}'

if [ "$fail" -ne 0 ]; then
  echo "check-no-org-identifiers: organization-specific identifiers found. Use 123456789012 and example.* values only." >&2
  exit 1
fi
echo "check-no-org-identifiers: clean"
