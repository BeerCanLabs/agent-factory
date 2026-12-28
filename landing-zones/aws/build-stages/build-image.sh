# Test stage (§6.8 L3): builds the agent's own Dockerfile, which runs its code, with no credential in reach.
# Exit code: 9 = build_failed.
staff=""
if [ ! -f cartridge.yaml ] && [ -f "agents/staff/$AGENT_ID/cartridge.yaml" ] && [ -f runtimes/python-staff/Dockerfile ]; then staff=1; fi
if [ -n "$staff" ]; then docker build -f runtimes/python-staff/Dockerfile --build-arg "STAFF_ID=$AGENT_ID" -t agent-image:build . || exit 9
else docker build -t agent-image:build . || exit 9; fi
