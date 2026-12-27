# Test stage (§6.8 L3): runs the agent's own tests. The image is already stored, so nothing here can change it.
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
