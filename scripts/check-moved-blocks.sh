#!/usr/bin/env bash
# Fails if a resource whose count depends on existing_vpc_id has no moved block from its un-indexed address.
# Gating a resource with count turns aws_x.y into aws_x.y[0]; without `moved { from = aws_x.y }` the default-mode
# plan would destroy and recreate it. Usage: check-moved-blocks.sh [dir ...] (default: landing-zones/aws)
#
# Fail closed. The whole count value (continuation lines joined, comments stripped) is matched. A resource is exempt
# only when the value is exactly one of these forms, which are 0 in default mode (existing_vpc_id null) and so are new,
# stateless resources in existing mode:
#   var.existing_vpc_id == null ? 0 : <expr>
#   var.existing_vpc_id == null || <cond without ?> ? 0 : <expr>
#   var.existing_vpc_id != null ? <expr without ? or :> : 0
# Every other count that mentions existing_vpc_id, or mentions a local whose value (transitively) mentions it, needs a
# moved block. Anything before the ternary (&&, a leading ternary, parentheses) is not exempt. Limit: only locals in
# the same directory are resolved; indirection through module outputs, data sources or other attributes is not seen.
# Single-line blocks (`resource "t" "n" { count = ... }`, and one-line moved and locals) are parsed the same way.
# `to = <addr>[0]` is not checked (the story only requires a moved block from the un-indexed address).
set -euo pipefail
cd "$(dirname "$0")/.."
dirs=("$@")
[ "${#dirs[@]}" -gt 0 ] || dirs=(landing-zones/aws)
fail=0
for d in "${dirs[@]}"; do
  [ -d "$d" ] || { echo "check-moved-blocks: no such directory: $d" >&2; exit 2; }
  files=("$d"/*.tf)
  [ -e "${files[0]}" ] || continue
  # Emits "G <addr>" for gated resources and "M <addr>" for moved-block "from" addresses.
  out="$(awk '
    function strip(s,   i, c, q, r) {   # drop # and // comments outside double quotes
      q = 0; r = ""
      for (i = 1; i <= length(s); i++) {
        c = substr(s, i, 1)
        if (c == "\\" && q) { r = r substr(s, i, 2); i++; continue }
        if (c == "\"") q = !q
        if (!q && (c == "#" || (c == "/" && substr(s, i + 1, 1) == "/"))) break
        r = r c
      }
      return r
    }
    function count(s, ch,   t) { t = s; return gsub(ch, "", t) }
    function nobq(s) { gsub(/"([^"\\]|\\.)*"/, "\"\"", s); return s }
    function trim(s) { gsub(/[[:space:]]+/, " ", s); sub(/^ /, "", s); sub(/ $/, "", s); return s }
    function finish() {
      v = trim(cap)
      if (kind == "resource" && capname == "count") cnt[addr] = v
      else if (kind == "locals") loc[capname] = v
      else if (kind == "moved" && capname == "from") mv[++nm] = v
      capname = ""
    }
    function attr(l,   nm_, rest) {   # start capturing a relevant "name = value" attribute found in l
      if (match(l, /^[[:space:]]*[A-Za-z_][A-Za-z0-9_-]*[[:space:]]*=[^=]/)) {
        nm_ = l; sub(/^[[:space:]]*/, "", nm_); sub(/[[:space:]]*=.*$/, "", nm_)
        if ((kind == "resource" && nm_ == "count") || kind == "locals" || (kind == "moved" && nm_ == "from")) {
          capname = nm_; cap = l; sub(/^[^=]*=[[:space:]]*/, "", cap)
          rest = l; sub(/^[^=]*=/, "", rest); rest = nobq(rest)
          capbal = count(rest, "[\\(\\[\\{]") - count(rest, "[\\)\\]\\}]")
          if (capbal <= 0) finish()
        }
      }
    }
    BEGIN { depth = 0; kind = ""; capname = "" }
    {
      line = strip($0)
      plain = nobq(line)
      db = count(plain, "\\{") - count(plain, "\\}")
      if (depth == 0) {
        body = ""
        if (line ~ /^resource[[:space:]]+"/) {
          split(line, p, "\""); addr = p[2] "." p[4]; kind = "resource"
          if (match(line, /^resource[[:space:]]+"[^"]*"[[:space:]]+"[^"]*"[[:space:]]*\{/)) body = substr(line, RLENGTH + 1)
        }
        else if (line ~ /^locals[[:space:]]*\{/) { kind = "locals"; match(line, /^locals[[:space:]]*\{/); body = substr(line, RLENGTH + 1) }
        else if (line ~ /^moved[[:space:]]*\{/) { kind = "moved"; match(line, /^moved[[:space:]]*\{/); body = substr(line, RLENGTH + 1) }
        else kind = ""
        # Single-line block: the attribute sits on the opening line, so read it from the text after the brace.
        if (kind != "" && body ~ /[^[:space:]]/) {
          if (db == 0) sub(/[[:space:]]*\}[[:space:]]*$/, "", body)
          attr(body)
        }
      } else if (capname != "") {
        cap = cap " " line
        capbal += count(plain, "[\\(\\[\\{]") - count(plain, "[\\)\\]\\}]")
        if (capbal <= 0) finish()
      } else if (depth == 1 && kind != "") {
        attr(line)
      }
      depth += db
      if (depth <= 0) { depth = 0; if (capname != "") finish(); kind = "" }
    }
    function mentions(v, t,   n) {
      if (v ~ /existing_vpc_id/) return 1
      for (n in taint) if (v ~ ("local\\." n "([^A-Za-z0-9_]|$)")) return 1
      return 0
    }
    function exempt(v) {
      if (v ~ /^var\.existing_vpc_id == null \? 0 : ./) return 1
      if (v ~ /^var\.existing_vpc_id == null \|\| [^?]+ \? 0 : ./) return 1
      if (v ~ /^var\.existing_vpc_id != null \? [^?:]+ : 0$/) return 1
      return 0
    }
    END {
      do { ch = 0; for (n in loc) if (!(n in taint) && mentions(loc[n])) { taint[n] = 1; ch = 1 } } while (ch)
      for (a in cnt) if (mentions(cnt[a]) && !exempt(cnt[a])) print "G " a
      for (i = 1; i <= nm; i++) print "M " mv[i]
    }
  ' "${files[@]}" | sort -u)"
  moved="$(sed -n 's/^M //p' <<<"$out")"
  while IFS= read -r addr; do
    [ -n "$addr" ] || continue
    if ! grep -Fxq -- "$addr" <<<"$moved"; then
      echo "check-moved-blocks: $addr is gated on existing_vpc_id but has no moved block (from = $addr) in $d" >&2
      fail=1
    fi
  done < <(sed -n 's/^G //p' <<<"$out")
done
[ "$fail" = 0 ] && echo "check-moved-blocks: ok"
exit "$fail"
