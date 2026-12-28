# Fetch stage (§6.8 L3): reads the checked-out source, in the current directory, and runs none of it.
# Exit codes: 3 = no_tests, 6 = hardcoded_secret, 7 = archetype_required.
# K1 / GAP-045: refuse a repository that hard-codes credentials (file:line only, never the value).
KNOWN='github_pat_[A-Za-z0-9_]{20,}|ghp_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-ant-[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|ntn_[A-Za-z0-9]{30,}|secret_[A-Za-z0-9]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----'
GENERIC='(secret|password|passwd|api_?key|token|client_secret)[A-Za-z0-9_]*["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"'][A-Za-z0-9_/+=.-]{20,}["'"'"']'
HITS="$(git ls-files -z | xargs -0 grep -nIE -i -- "$KNOWN|$GENERIC" 2>/dev/null | grep -v 'secret-scan:allow' | grep -E -- "$KNOWN|[\"'][A-Za-z0-9_/+=.-]*[a-z][A-Za-z0-9_/+=.-]*[0-9][A-Za-z0-9_/+=.-]*[\"']|[\"'][A-Za-z0-9_/+=.-]*[0-9][A-Za-z0-9_/+=.-]*[a-z][A-Za-z0-9_/+=.-]*[\"']" | grep -vE '(example|EXAMPLE|placeholder|your[-_]|changeme|<[a-z_]+>)' | cut -d: -f1,2 | sort -u)"
if [ -n "$HITS" ]; then echo "ADMISSION REFUSED (hardcoded_secret):"; echo "$HITS"; exit 6; fi
# AM1 / GAP-179: the commit must declare its memory archetype (cartridge.yaml memory.archetype, or memory.yaml archetype).
ARCH='[\"'"'"']?(purpose-built|personal-assistant|team-member|ephemeral|episodic|workspace)[\"'"'"']?[[:space:]]*(#.*)?$'
if ! { [ -f cartridge.yaml ] && grep -qE "^[[:space:]]+archetype:[[:space:]]*$ARCH" cartridge.yaml; } && ! { [ -f memory.yaml ] && grep -qE "^archetype:[[:space:]]*$ARCH" memory.yaml; } && ! { [ ! -f cartridge.yaml ] && [ -f "agents/staff/$AGENT_ID/cartridge.yaml" ] && [ -f "runtimes/python-staff/Dockerfile" ] && grep -qE "^[[:space:]]+archetype:[[:space:]]*$ARCH" "agents/staff/$AGENT_ID/cartridge.yaml"; }; then echo "ADMISSION REFUSED (archetype_required): declare memory.archetype: purpose-built, personal-assistant or team-member"; exit 7; fi
staff=""
if [ ! -f cartridge.yaml ] && [ -f "agents/staff/$AGENT_ID/cartridge.yaml" ] && [ -f runtimes/python-staff/Dockerfile ]; then staff=1; fi
if [ -n "$staff" ]; then
  find "agents/staff/$AGENT_ID/tests" -type f \( -name 'test_*.py' -o -name '*_test.py' \) | grep -q . || { echo "ADMISSION REFUSED (no_tests): no tests found for staff agent $AGENT_ID"; exit 3; }
else
  if [ -f requirements.txt ] || [ -f pyproject.toml ] || [ -f setup.py ]; then KIND=python
  elif [ -f package.json ]; then KIND=node
  else KIND=unknown; fi
  echo "Agent language: $KIND"
  # package.json is parsed as data: loading it as a module could run a file it links to.
  case "$KIND" in
    python) find . \( -path ./.git -o -path ./node_modules -o -path ./.venv \) -prune -o -type f \( -name 'test_*.py' -o -name '*_test.py' \) -print | grep -q . ;;
    node) node -e "const t=(JSON.parse(require('fs').readFileSync('package.json','utf8')).scripts||{}).test||'';process.exit(t&&!/no test specified/.test(t)?0:1)" ;;
    *) false ;;
  esac || { echo "ADMISSION REFUSED (no_tests): no tests found for a $KIND agent"; exit 3; }
fi
