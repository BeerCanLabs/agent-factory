/**
 * The build stage scripts both clouds run (DESIGN_AUTHORITY.md §6.8 L3): landing-zones/aws/build-stages/*.sh, embedded in the
 * AWS buildspecs by Terraform and in the Cloud Build steps from here. build-stages.test.ts fails if a pair differs.
 * Keep them free of backticks and "$" + "{".
 */

export const SCAN_SOURCE = String.raw`# Fetch stage (§6.8 L3): reads the checked-out source, in the current directory, and runs none of it.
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
`;

export const BUILD_IMAGE = String.raw`# Test stage (§6.8 L3): builds the agent's own Dockerfile, which runs its code, with no credential in reach.
# Exit code: 9 = build_failed.
staff=""
if [ ! -f cartridge.yaml ] && [ -f "agents/staff/$AGENT_ID/cartridge.yaml" ] && [ -f runtimes/python-staff/Dockerfile ]; then staff=1; fi
if [ -n "$staff" ]; then docker build -f runtimes/python-staff/Dockerfile --build-arg "STAFF_ID=$AGENT_ID" -t agent-image:build . || exit 9
else docker build -t agent-image:build . || exit 9; fi
`;

export const TEST_AGENT = String.raw`# Test stage (§6.8 L3): runs the agent's own tests. The image is already stored, so nothing here can change it.
# Exit codes: 3 = no_tests, 4 = tests_failed.
for v in $(compgen -e); do case "$v" in AWS_*|ECS_*|CODEBUILD_*|*_URL|GOOGLE_*) unset "$v" ;; esac; done
staff=""
if [ ! -f cartridge.yaml ] && [ -f "agents/staff/$AGENT_ID/cartridge.yaml" ] && [ -f runtimes/python-staff/Dockerfile ]; then staff=1; fi
if [ -n "$staff" ]; then
  (cd "agents/staff/$AGENT_ID" && python3 -m unittest discover -s tests -p 'test_*.py') || { echo "ADMISSION REFUSED (tests_failed)"; exit 4; }
else
  if [ -f requirements.txt ] || [ -f pyproject.toml ] || [ -f setup.py ]; then KIND=python
  elif [ -f package.json ]; then KIND=node
  else KIND=unknown; fi
  case "$KIND" in
    python)
      python3 -m venv /tmp/admission-venv && . /tmp/admission-venv/bin/activate || exit 4
      if [ -f requirements.txt ]; then pip install -q -r requirements.txt || exit 4; fi
      if [ -f requirements-dev.txt ]; then pip install -q -r requirements-dev.txt || exit 4; fi
      if [ ! -f requirements.txt ] && [ -f pyproject.toml ]; then pip install -q . || exit 4; fi
      python -m pytest --version >/dev/null 2>&1 || pip install -q pytest || exit 4
      python -m pytest -q; RC=$?
      deactivate
      [ "$RC" -eq 5 ] && { echo "ADMISSION REFUSED (no_tests): pytest collected no tests"; exit 3; }
      [ "$RC" -eq 0 ] || { echo "ADMISSION REFUSED (tests_failed)"; exit 4; } ;;
    node)
      npm ci && npm test || { echo "ADMISSION REFUSED (tests_failed)"; exit 4; } ;;
  esac
fi
`;

export const SEAL_IMAGE = String.raw`# Publish stage (§6.8 L3, L4): turns the stored image into the one that is published, as $TARGET, and runs none of it.
# Reads image.tar.gz and, for an agent with skills, the composed skills/ context, in the current directory.
# Exit codes: 8 = the image runs as root (BR1), 9 = build_failed.
docker load -i image.tar.gz >/dev/null && docker image inspect agent-image:build >/dev/null || { echo "the test stage stored no image"; exit 9; }
# An ONBUILD instruction would run in this stage, so an image that carries one is refused.
case "$(docker image inspect -f '{{json .Config.OnBuild}}' agent-image:build)" in
  null|'[]'|'') ;;
  *) echo "ADMISSION REFUSED (build_failed): the image has ONBUILD instructions"; exit 9 ;;
esac
# BR1: the image must name a user other than root. A name is looked up in the image's own passwd file, which is read, not run.
user="$(docker image inspect -f '{{.Config.User}}' agent-image:build | cut -d: -f1)"
case "$user" in
  '') uid=0 ;;
  *[!0-9]*)
    id="$(docker create agent-image:build none)" || exit 9
    uid="$(docker cp "$id:/etc/passwd" - 2>/dev/null | tar -xO 2>/dev/null | awk -F: -v u="$user" '$1 == u { print $3; exit }')"
    docker rm "$id" >/dev/null ;;
  *) uid="$user" ;;
esac
case "$uid" in ''|*[!0-9]*) uid=0 ;; esac
if [ "$uid" -eq 0 ]; then echo "ADMISSION REFUSED (root_image): the image runs as root, or as a user it does not define; end the Dockerfile with USER <another user>"; exit 8; fi
if [ ! -d skills ]; then mkdir skills && printf 'ARG BASE\nFROM $BASE\n' > skills/Dockerfile; fi
docker build --network none --label "org.opencontainers.image.revision=$GIT_COMMIT" --label "org.opencontainers.image.source=$REPO_URL" \
  --build-arg BASE=agent-image:build -t "$TARGET" skills || exit 9
`;
