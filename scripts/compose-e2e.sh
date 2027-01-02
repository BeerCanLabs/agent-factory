#!/usr/bin/env bash
# End-to-end proof of the position paper on the Compose landing zone. Every check runs against the
# real stack: containers, networks, gatekeeper-egress, ledger. Exits non-zero on the first broken claim.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/landing-zones/compose"
if docker compose version >/dev/null 2>&1; then DC=(docker compose); else DC=(docker-compose); fi
PLAIN=("${DC[@]}")
# This run's own tokens, never the developer's .env.
TOKENS="$(mktemp)"
./generate-tokens.sh "$TOKENS" >/dev/null
DC+=(--env-file "$TOKENS" -f docker-compose.yml -f docker-compose.e2e.yml)
FACTORY_LOCAL_ADMIN_TOKEN="$(sed -n 's/^FACTORY_LOCAL_ADMIN_TOKEN=//p' "$TOKENS")"
export FACTORY_LOCAL_ADMIN_TOKEN
NODE_IMAGE=node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
CP=http://localhost:8088
ADMIN="Authorization: Bearer $FACTORY_LOCAL_ADMIN_TOKEN"
PASS=0

ok() { PASS=$((PASS + 1)); printf '  \033[32mok\033[0m  %s\n' "$1"; }
die() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; "${DC[@]}" logs --tail 60 control-plane gatekeeper-egress >&2 || true; exit 1; }
api() { curl -sS -H "$ADMIN" -H 'content-type: application/json' "$@"; }
wait_run() { # runId -> terminal run JSON
  for _ in $(seq 1 120); do
    local r; r="$(api "$CP/api/v1/runs/$1")"
    case "$(jq -r .state <<<"$r")" in DONE | FAILED | TIMED_OUT | CANCELLED | BLOCKED_*) echo "$r"; return ;; esac
    sleep 0.5
  done
  die "run $1 did not finish"
}
cleanup() { [ "${KEEP:-0}" = 1 ] || { "${DC[@]}" down -v --remove-orphans >/dev/null 2>&1 || true; rm -f "$TOKENS"; }; }
trap cleanup EXIT

echo "== no token, no start (A1)"
if refusal="$(env -u FACTORY_LOCAL_ADMIN_TOKEN "${PLAIN[@]}" --env-file /dev/null -f docker-compose.yml config 2>&1)"; then die "compose accepted a configuration with no tokens"; fi
grep -q 'generate-tokens.sh' <<<"$refusal" || die "compose refused for another reason: $refusal"
ok "compose refuses to start without generated tokens"

echo "== build and start"
(cd "$ROOT" && npm run build >/dev/null)
# COMPOSE_BUILDER (CI): build with the buildx builder that already holds these layers.
"${DC[@]}" --profile agents build -q ${COMPOSE_BUILDER:+--builder "$COMPOSE_BUILDER"}
"${DC[@]}" up -d --wait control-plane gatekeeper-egress gatekeeper-ingress mock-provider >/dev/null
ok "stack healthy"

echo "== service keys (S11: no FACTORY_TOKENS; gatekeepers hold grants-backed API keys)"
mint() { # name role... -> plaintext key on stdout
  local n=$1; shift
  for r in "$@"; do api -X POST -d "{\"subject\":\"service:$n\",\"scope\":{\"kind\":\"fleet\"},\"role\":\"$r\"}" "$CP/api/v1/grants" >/dev/null || die "grant $r to service:$n"; done
  api -X POST -d "{\"owner\":\"service:$n\"}" "$CP/api/v1/keys" | jq -er .secret || die "key for service:$n"
}
FACTORY_LOCAL_GATEKEEPER_INGRESS_KEY="$(mint gatekeeper-ingress operator gatekeeper-ingress)"
FACTORY_LOCAL_GATEKEEPER_EGRESS_KEY="$(mint gatekeeper-egress gatekeeper-egress)"
export FACTORY_LOCAL_GATEKEEPER_INGRESS_KEY FACTORY_LOCAL_GATEKEEPER_EGRESS_KEY
"${DC[@]}" up -d --wait --force-recreate control-plane gatekeeper-egress gatekeeper-ingress >/dev/null
ok "gatekeepers restarted on their service keys"

echo "== identity"
[ "$(curl -s -o /dev/null -w '%{http_code}' $CP/api/v1/agents)" = 401 ] || die "unauthenticated catalog read"
forged="$(printf '{"alg":"RS256"}' | base64 | tr -d '=').$(printf '{"sub":"x","roles":["admin"]}' | base64 | tr -d '=').c2ln"
[ "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $forged" $CP/api/v1/agents)" = 401 ] || die "forged JWT accepted"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $FACTORY_LOCAL_GATEKEEPER_INGRESS_KEY" -d '{"agentId":"echo-agent","type":"llm"}' $CP/api/v1/ledger)" = 403 ] || die "operator wrote to the ledger"
ok "401 without token, 401 forged JWT, 403 operator->ledger"

echo "== network isolation (agents network is internal)"
RT=factory-agent-echo:dev
docker run --rm --network factory-agents --entrypoint node "$RT" -e \
  "fetch('https://api.anthropic.com',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(1),()=>process.exit(0))" \
  || die "agent network reached the internet"
docker run --rm --network factory-agents --entrypoint node "$RT" -e \
  "fetch('http://mock-provider:8080',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(1),()=>process.exit(0))" \
  || die "agent network reached the provider directly"
docker run --rm --network factory-agents --entrypoint node "$RT" -e \
  "fetch('http://gatekeeper-egress:8081/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" \
  || die "agent network cannot reach the gatekeeper-egress"
ok "internet and provider unreachable from agents; gatekeeper-egress reachable"

echo "== the control plane listens on this machine only, and alone reaches the container API (A1)"
docker inspect "$("${DC[@]}" ps -q control-plane)" | jq -e '[.[0].HostConfig.PortBindings[][].HostIp] == ["127.0.0.1"]' >/dev/null || die "the control plane is published beyond the loopback address"
to_docker_api="fetch('http://docker-proxy:2375/version',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(0),()=>process.exit(1))"
"${DC[@]}" exec -T control-plane node -e "$to_docker_api" || die "the control plane cannot reach the container API"
for s in gatekeeper-ingress gatekeeper-egress; do
  if "${DC[@]}" exec -T "$s" node -e "$to_docker_api"; then die "$s can reach the container API"; fi
done
ok "published on 127.0.0.1 only; neither gatekeeper reaches the container API"

echo "== async run with a real agent container"
r="$(curl -sS -X POST -H 'x-factory-secret: e2e-echo-webhook' -H 'content-type: application/json' -d '{"hello":"compose"}' -w '\n%{http_code}' $CP/api/v1/hooks/echo-agent)"
[ "$(tail -1 <<<"$r")" = 202 ] || die "webhook did not return 202: $r"
run="$(wait_run "$(head -1 <<<"$r" | jq -r .runId)")"
[ "$(jq -r .state <<<"$run")" = DONE ] || die "echo run: $run"
[ "$(jq -c .result <<<"$run")" = '{"echo":{"hello":"compose"}}' ] || die "echo result: $(jq -c .result <<<"$run")"
# The run is DONE before its container is stopped and removed (finishRun), so allow cleanup a few seconds.
gone=""; for _ in $(seq 1 15); do
  [ -z "$(docker ps -aq --filter label=factory.run="$(jq -r .runId <<<"$run")")" ] && { gone=1; break; }; sleep 1
done
[ -n "$gone" ] || die "run container not removed within 15 s of DONE"
ok "webhook -> 202 -> container -> input/result via run token -> DONE -> container removed"

echo "== integration surfaces: WebSocket stream and event bus"
ws_out="$(cd "$ROOT" && node --input-type=module -e "
import { WebSocket } from 'ws';
const ws = new WebSocket('ws://localhost:8088/api/v1/events?agent=echo-agent', { headers: { authorization: 'Bearer ' + process.env.FACTORY_LOCAL_ADMIN_TOKEN } });
const seen = [];
const t = setTimeout(() => { console.log(JSON.stringify(seen)); process.exit(1); }, 30000);
ws.on('message', async (d) => {
  const e = JSON.parse(String(d));
  if (e.kind === 'hello') {
    await fetch('http://localhost:8088/api/v1/hooks/echo-agent', { method: 'POST', headers: { 'x-factory-secret': 'e2e-echo-webhook', 'content-type': 'application/json' }, body: '{\"via\":\"ws\"}' });
    return;
  }
  if (e.kind === 'run') seen.push(e.run.state);
  if (e.kind === 'run' && e.run.state === 'DONE') { clearTimeout(t); console.log(JSON.stringify(seen)); process.exit(0); }
});
")" || die "WebSocket stream: $ws_out"
grep -q '"WORKING"' <<<"$ws_out" && grep -q '"DONE"' <<<"$ws_out" || die "WebSocket stream states: $ws_out"
sleep 2
"${DC[@]}" exec -T control-plane sh -c 'cat /data/events.ndjson' | jq -se 'map(select(.kind=="run" and .run.state=="DONE")) | length >= 2' >/dev/null || die "event bus missing run:DONE"
ok "WebSocket streamed $ws_out; bus file holds run outcomes"

echo "== egress policy (deny by default)"
[ "$(api -X POST -d '{"model":"test-big"}' -o /dev/null -w '%{http_code}' $CP/api/v1/agents/llm-summarizer/runs)" = 202 ] || die "run create"
denied="$(wait_run "$(api "$CP/api/v1/runs?agent=llm-summarizer" | jq -r '.[-1].runId')")"
[ "$(jq -r .state <<<"$denied")" = FAILED ] && grep -q 403 <<<"$(jq -r .error <<<"$denied")" || die "deny-by-default policy let a call through: $denied"
api -X PUT -d '{"routes":["models"],"models":["test-big","test-small"]}' $CP/api/v1/agents/llm-summarizer/policy >/dev/null
ok "no policy = no egress (403 at the gatekeeper-egress)"

echo "== cost vs quality harness"
out="$(cd "$ROOT" && node packages/bench/dist/cli.js --cartridge agents/examples/llm-summarizer --models test-big,test-small \
  --url $CP --token "$FACTORY_LOCAL_ADMIN_TOKEN" --min-pass 0.9 --json /tmp/factory-bench.json 2>/dev/null)" || die "bench: $out"
grep -q '| test-big | 100% (2/2) |' <<<"$out" || die "bench matrix: $out"
grep -q '| test-small | 50% (1/2) |' <<<"$out" || die "bench matrix: $out"
grep -q 'Recommended: test-big' <<<"$out" || die "bench recommendation: $out"
cost="$(api "$CP/api/v1/ledger?agent=llm-summarizer" | jq '[.[] | select(.type=="llm") | .costUsd] | add')"
# Two priced calls per case through the factory model API: the request, then the turn with the tool result (GAP-174).
[ "$(jq -n "$cost == 0.096")" = true ] || die "ledger cost $cost != 0.096"
ok "matrix 100%/50%, recommends test-big; ledger holds \$$cost across 8 priced calls (tool round trips)"

echo "== budget cap (E4: the cost of a call is held before it is sent)"
spent() { api "$CP/api/v1/ledger?agent=llm-summarizer" | jq '[.[] | select(.type=="llm") | .costUsd] | add'; }
set_cap() { api -X PUT -d "{\"routes\":[\"models\"],\"models\":[\"test-big\",\"test-small\"],\"budgetUsd\":{\"perDay\":$1}}" $CP/api/v1/agents/llm-summarizer/policy >/dev/null; }
run_big() { wait_run "$(api -X POST -d "{\"model\":\"test-big\",\"input\":{\"text\":\"$1\"}}" $CP/api/v1/agents/llm-summarizer/runs | jq -r .runId)"; }
# A run makes two calls (0.0225 each on test-big). Both fit: the run completes.
set_cap "$(jq -n "$(spent) + 0.1")"
first="$(run_big one)"
[ "$(jq -r .state <<<"$first")" = DONE ] || die "under-budget run: $(jq -c '{state,error}' <<<"$first")"
# Only the first fits: the second is refused before it is sent, and the cap is never passed.
sleep 1
before="$(spent)"; cap="$(jq -n "$before + 0.03")"
set_cap "$cap"
crossing="$(run_big two)"
[ "$(jq -r .state <<<"$crossing")" = FAILED ] && grep -q budget_exceeded <<<"$crossing" || die "the call that does not fit was not refused: $(jq -c '{state,error}' <<<"$crossing")"
sleep 1
[ "$(jq -n "($(spent) - $before - 0.0225 | fabs) < 0.000001 and $(spent) <= $cap")" = true ] || die "spend went from $before to $(spent) under cap $cap: exactly one call should have been sent"
# Nothing is left: the next wake is refused before a run starts.
set_cap "$(spent)"
second_body="$(mktemp)"
second_code="$(api -X POST -d '{"model":"test-big","input":{"text":"three"}}' -o "$second_body" -w '%{http_code}' $CP/api/v1/agents/llm-summarizer/runs)"
[ "$second_code" = 402 ] && [ "$(jq -r .error "$second_body")" = budget_exceeded ] && [ "$(jq -r .window "$second_body")" = perDay ] || die "over-budget wake not refused: $second_code $(cat "$second_body")"
api "$CP/api/v1/ledger?agent=llm-summarizer" | jq -e '[.[] | select(.action=="WAKE_REFUSED_BUDGET_EXCEEDED")] | length == 1' >/dev/null || die "expected one wake refusal in the ledger"
api "$CP/api/v1/ledger?agent=llm-summarizer" | jq -e '[.[] | select(.type=="budget.alert" and .action=="BUDGET_PERDAY_EXCEEDED")] | length == 1' >/dev/null || die "expected one budget.alert"
ok "a run that fits completes; the call that does not fit is refused unsent and the cap holds; with nothing left the next wake is refused 402 before any run starts; one budget.alert, one wake refusal"

echo "== kill switch"
api -X PUT -d '{"routes":["models"],"models":["test-big","test-small"]}' $CP/api/v1/agents/llm-summarizer/policy >/dev/null
api -X POST $CP/api/v1/agents/llm-summarizer/isolate >/dev/null
[ "$(api -X POST -o /dev/null -w '%{http_code}' $CP/api/v1/agents/llm-summarizer/runs)" = 409 ] || die "isolated agent accepted a run"
api -X POST $CP/api/v1/agents/llm-summarizer/resume >/dev/null
ok "isolate refuses new runs; resume restores"

echo "== a new agent runs on the shared runtime, created from a configuration (RT1, CF6)"
SOUL="You are Nova, a careful assistant. SOUL-MARKER-7731."
[ "$(api -X POST -d '{"repo":"https://github.com/beercanlabs/SM-fresh","commit":"1111111111111111111111111111111111111111","cartridge":{"id":"fresh","name":"fresh","memory":{"archetype":"personal-assistant"}}}' -o /dev/null -w '%{http_code}' $CP/api/v1/registry/agents)" = 422 ] || die "a new agent id was registered from a repository"
created="$(api -X POST -d "{\"id\":\"nova\",\"name\":\"Nova\",\"model\":\"test-small\",\"soul\":\"$SOUL\",\"memory\":{\"archetype\":\"personal-assistant\"},\"actAs\":\"user:nova-owner@example.com\"}" $CP/api/v1/agents)"
jq -e '.id == "nova" and .createdFrom == "configuration" and (.repo | test("agent-factory"))' >/dev/null <<<"$created" || die "create from configuration: $created"
api -X PUT -d '{"routes":["models"],"models":["test-small"],"budgetUsd":{"perDay":1,"perMonth":10}}' $CP/api/v1/agents/nova/policy >/dev/null
[ "$(api -X POST -d '{"content":"hello nova"}' -o /dev/null -w '%{http_code}' $CP/api/v1/agents/nova/conversation)" = 202 ] || die "turn to the new agent"
reply=""
for _ in $(seq 1 60); do
  reply="$(api "$CP/api/v1/agents/nova/replies" | jq -r '.replies[0].content // empty')"
  [ -n "$reply" ] && break
  sleep 1
done
[ "$reply" = "Tokens are counted." ] || die "the new agent did not answer through the shared runtime (got: '$reply')"
api "$CP/api/v1/ledger?agent=nova" | jq -e '[.[] | select(.type=="llm")] | length >= 1' >/dev/null || die "the new agent's model call is not in the ledger"
if api "$CP/api/v1/ledger" | grep -q 'SOUL-MARKER-7731'; then die "the soul is in the ledger"; fi
ok "a repository registration of a new id is refused; a new agent is created from a configuration, answers on the shared runtime image, its model call is priced in the ledger, its soul is not"

echo "== a workspace keeps the repository's commands apart from the agent (RT10)"
# The confinement the factory gives such a container, with no network at all.
# Then with a platform that lets a command have a network of its own, as far as this machine does. Either way the check
# holds: with an identity service in reach, commands cannot reach it or there is no workspace.
for more in "" "--security-opt seccomp=unconfined"; do
  # shellcheck disable=SC2086
  docker run --rm --network none --user 0:0 --read-only --cap-drop ALL --cap-add SETUID --cap-add SETGID --security-opt no-new-privileges:true $more --init --tmpfs /tmp:rw,exec,size=256m -e FACTORY_RUN_TOKEN=e2e-run-token-marker -e AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/v2/credentials/e2e-marker \
    -v "$ROOT/runtimes/workspace/tests/isolation-check.mjs:/check.mjs:ro" --entrypoint /opt/factory/workspace/as-builder factory-workspace:dev --launch node /check.mjs || die "a command in a workspace reached what is the agent's"
done
ok "the agent and its commands run as two users that cannot become root: no token, no notebook, no agent tools, nothing left behind"

echo "== convert in place, runtime rollout, and activation smoke pass/fail (TSK-280, TSK-281, TSK-283, TSK-284)"
nova_dep="$(api -X POST $CP/api/v1/registry/agents/nova/deploy)"
jq -e '.smoke.ok == true and .deployedRuntime.image == "factory-agent-runtime:dev"' >/dev/null <<<"$nova_dep" || die "deploy nova: $nova_dep"

conv="$(api -X POST -d '{"soul":"You are Summarizer on the shared runtime.","memory":{"archetype":"purpose-built"},"model":"test-small"}' $CP/api/v1/agents/llm-summarizer/convert)"
jq -e '.createdFrom == "configuration" and .smoke.ok == true and .deployedRuntime.image == "factory-agent-runtime:dev"' >/dev/null <<<"$conv" || die "convert llm-summarizer: $conv"
api "$CP/api/v1/ledger?agent=llm-summarizer" | jq -e 'map(select(.action=="AGENT_CONVERTED")) | length >= 1' >/dev/null || die "AGENT_CONVERTED not in ledger"
api "$CP/api/v1/ledger?agent=llm-summarizer" | jq -e 'map(select(.action=="AGENT_DEPLOYED")) | length >= 1' >/dev/null || die "AGENT_DEPLOYED not in ledger"
[ -z "$("${DC[@]}" exec -T control-plane sh -c 'ls -A /data/mind/llm-summarizer 2>/dev/null || true')" ] || die "llm-summarizer mind directory not empty on purpose-built archetype"

rt_digest="$(docker image inspect factory-agent-runtime:dev --format '{{range .RepoDigests}}{{.}}{{end}}' 2>/dev/null || true)"
if [ -z "$rt_digest" ]; then
  rt_id="$(docker image inspect factory-agent-runtime:dev --format '{{.Id}}' | sed 's/sha256://')"
  rt_digest="factory-agent-runtime@sha256:$rt_id"
fi

rollout="$(api -X PUT -d "{\"wait\":true,\"repo\":\"https://github.com/BeerCanLabs/agent-factory\",\"image\":\"$rt_digest\",\"commit\":\"fedcba9876543210fedcba9876543210fedcba98\"}" $CP/api/v1/runtime)"
jq -e '.pin.commit == "fedcba9876543210fedcba9876543210fedcba98" and (.results | map(select(.status == "updated")) | length >= 2)' >/dev/null <<<"$rollout" || die "runtime rollout: $rollout"
api "$CP/api/v1/ledger" | jq -e 'map(select(.action=="SHARED_RUNTIME_UPDATED")) | length >= 1' >/dev/null || die "SHARED_RUNTIME_UPDATED not in ledger"

fail_digest="factory-agent-runtime@sha256:9999999999999999999999999999999999999999999999999999999999999999"
fail_rollout="$(api -X PUT -d "{\"wait\":true,\"repo\":\"https://github.com/BeerCanLabs/agent-factory\",\"image\":\"$fail_digest\",\"commit\":\"9999999999999999999999999999999999999999\"}" $CP/api/v1/runtime)"
jq -e '.results | map(select(.status == "smoke_failed")) | length >= 2' >/dev/null <<<"$fail_rollout" || die "forced smoke failure rollout: $fail_rollout"
agents_now="$(api "$CP/api/v1/agents")"
jq -e --arg img "$rt_digest" 'map(select(.id == "nova" or .id == "llm-summarizer") | select(.artifact == $img and .deployedRuntime.commit == "fedcba9876543210fedcba9876543210fedcba98")) | length == 2' >/dev/null <<<"$agents_now" || die "rollback agents state: $agents_now"
api "$CP/api/v1/ledger" | jq -e 'map(select(.action=="AGENT_SMOKE_FAILED")) | length >= 1' >/dev/null || die "AGENT_SMOKE_FAILED not in ledger"
api -X PUT -d "{\"wait\":true,\"repo\":\"https://github.com/BeerCanLabs/agent-factory\",\"image\":\"$rt_digest\",\"commit\":\"fedcba9876543210fedcba9876543210fedcba98\"}" $CP/api/v1/runtime >/dev/null
ok "convert in place, runtime rollout, and activation smoke pass/fail"

echo "== an agent an admin gives a workspace runs the workspace image, and goes back without it (RT10)"
nova_runs() { for _ in $(seq 1 90); do [ "$(api "$CP/api/v1/agents" | jq -r '.[] | select(.id == "nova") | .artifact')" = "$1" ] && return 0; sleep 1; done; return 1; }
NOVA_POLICY='"routes":["models"],"models":["test-small"],"budgetUsd":{"perDay":1,"perMonth":10}'
api -X PUT -d "{$NOVA_POLICY,\"workspace\":{\"repositories\":[\"example/app\"]}}" $CP/api/v1/agents/nova/policy | jq -e '.workspace.repositories == ["example/app"]' >/dev/null || die "give nova a workspace"
nova_runs factory-workspace:dev || die "the agent given a workspace does not run the workspace image"
api -X PUT -d "{$NOVA_POLICY}" $CP/api/v1/agents/nova/policy >/dev/null
nova_runs "$rt_digest" || die "the agent did not go back to the shared runtime image"
ok "its activation check passes on the workspace image, and it returns to the shared runtime when the workspace is taken away"

echo "== add-on service (§6.20 AS1, AS2: installed through the API, digest-pinned, data kept across an upgrade)"
docker build -q -t factory-addon-hello:dev - >/dev/null <<'DOCKERFILE' || die "build the test add-on image"
FROM node:22-alpine
RUN mkdir -p /data && chown 1000:1000 /data
RUN printf '%s\n' "const http=require('http'),fs=require('fs');const base=process.env.ADDON_BASE_PATH||'';const dir=process.env.ADDON_DATA_DIR||'/tmp';" "http.createServer((q,r)=>{if(q.url===base+'/healthz'){r.writeHead(200);return r.end('ok');}if(!q.url.startsWith(base)){r.writeHead(404);return r.end();}fs.appendFileSync(dir+'/paths',q.method+' '+q.url+'\\n');const f=dir+'/visits';const n=(fs.existsSync(f)?+fs.readFileSync(f,'utf8'):0)+(q.headers['x-visit']?1:0);fs.writeFileSync(f,String(n));r.setHeader('content-type','application/json');r.end(JSON.stringify({name:process.env.ADDON_NAME,base,visits:n,factory:process.env.FACTORY_URL||null}));}).listen(+process.env.PORT||8080);" > /srv.js
CMD ["node","/srv.js"]
DOCKERFILE
# Nothing left from an earlier run: the add-on starts with an empty data volume.
docker rm -f factory-addon-hello >/dev/null 2>&1 || true
docker volume rm factory-addon-hello-data >/dev/null 2>&1 || true
# A registry on this host, so the factory pulls the add-on by its digest like any real one.
docker rm -f factory-e2e-registry >/dev/null 2>&1 || true
docker run -d --name factory-e2e-registry -p 127.0.0.1:5000:5000 registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373 >/dev/null || die "start a local registry"
for _ in $(seq 1 30); do curl -sf http://127.0.0.1:5000/v2/ >/dev/null && break; sleep 1; done
docker tag factory-addon-hello:dev localhost:5000/factory-addon-hello:dev
docker push -q localhost:5000/factory-addon-hello:dev >/dev/null || die "push the test add-on image"
hello_image="$(docker image inspect localhost:5000/factory-addon-hello:dev | jq -r '[.[0].RepoDigests[] | select(startswith("localhost:5000/"))][0] // empty')"
[[ "$hello_image" == localhost:5000/factory-addon-hello@sha256:* ]] || die "no digest for the test add-on image ($hello_image)"
docker rmi -f localhost:5000/factory-addon-hello:dev factory-addon-hello:dev >/dev/null
in_addons() { docker run --rm --network factory-addons --entrypoint node "$RT" -e "$1"; }
visits() { in_addons "fetch('http://factory-addon-hello:8080/hello',{headers:{'x-visit':'1'}}).then(r=>r.json()).then(j=>{console.log(j.visits);process.exit(j.name==='hello'&&j.base==='/hello'?0:1)},()=>process.exit(1))"; }
[ "$(api -o /dev/null -w '%{http_code}' -X PUT -d '{"image":"localhost:5000/factory-addon-hello:dev"}' $CP/api/v1/addons/hello)" = 400 ] || die "a mutable image tag was accepted"
[ "$(api -o /dev/null -w '%{http_code}' -X PUT -d "{\"image\":\"$hello_image\"}" $CP/api/v1/addons/api)" = 400 ] || die "a reserved add-on name was accepted"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H 'content-type: application/json' -d "{\"image\":\"$hello_image\"}" $CP/api/v1/addons/hello)" = 401 ] || die "an add-on was installed without signing in"
inst="$(api -X PUT -d "{\"image\":\"$hello_image\",\"settings\":{\"GREETING\":\"hi\"}}" $CP/api/v1/addons/hello)"
jq -e '.name == "hello" and .path == "/hello" and .revision == 1' >/dev/null <<<"$inst" || die "install add-on: $inst"
state=""
for _ in $(seq 1 30); do state="$(api $CP/api/v1/addons/hello | jq -r .state)"; [ "$state" = running ] && break; sleep 1; done
[ "$state" = running ] || die "add-on did not become running (state: $state)"
curl -s "$CP/api/v1/addons/routes" | jq -e '.routes == [{"name":"hello","path":"/hello","port":8080}]' >/dev/null || die "public add-on routes"
v1="$(visits)" || die "add-on does not answer at its base path with the factory's variables"
in_addons "fetch('https://api.github.com',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(1),()=>process.exit(0))" \
  || die "add-on network reached the internet"
# AS6: an agent reaches an add-on only through the gatekeeper-egress, and only with its run's token.
docker run --rm --network factory-agents --entrypoint node "$RT" -e \
  "fetch('http://factory-addon-hello:8080/hello',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(1),()=>process.exit(0))" \
  || die "an agent reached an add-on directly"
"${DC[@]}" exec -T gatekeeper-egress node -e "fetch('http://factory-addon-hello:8080/hello/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" \
  || die "the gatekeeper-egress cannot reach the add-on"
docker run --rm --network factory-agents --entrypoint node "$RT" -e \
  "fetch('http://gatekeeper-egress:8081/addons/hello/hello').then(r=>process.exit(r.status===401?0:1),()=>process.exit(1))" \
  || die "the gatekeeper-egress served an add-on without a run token"
[ "$(docker inspect factory-addon-hello --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}')" = "factory-addons " ] || die "add-on container joined a network other than its own"
docker inspect factory-addon-hello --format '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.Privileged}} {{.HostConfig.NetworkMode}} {{.Config.User}}' | grep -qx 'true false factory-addons 1000:1000' || die "add-on container is not hardened on its own network"
"${DC[@]}" restart control-plane >/dev/null
"${DC[@]}" up -d --wait control-plane >/dev/null
api $CP/api/v1/addons/hello | jq -e '.revision == 1' >/dev/null || die "add-on record lost across a control-plane restart"
up="$(api -X PUT -d "{\"image\":\"$hello_image\",\"settings\":{\"GREETING\":\"hello again\"}}" $CP/api/v1/addons/hello)"
jq -e '.revision == 2' >/dev/null <<<"$up" || die "upgrade add-on: $up"
for _ in $(seq 1 30); do [ "$(api $CP/api/v1/addons/hello | jq -r .state)" = running ] && break; sleep 1; done
v2="$(visits)" || die "add-on does not answer after an upgrade"
[ "$v1" -eq 1 ] && [ "$v2" -eq 2 ] || die "add-on data was lost across an upgrade (visits $v1 then $v2; requests: $(docker exec factory-addon-hello cat /data/paths | tr '\n' ',' ))"
api "$CP/api/v1/ledger?agent=addon:hello" | jq -e '[.[].action] | index("ADDON_INSTALLED") != null and index("ADDON_UPGRADED") != null' >/dev/null || die "add-on changes are not ledgered"
api -X DELETE "$CP/api/v1/addons/hello?purge=true" | jq -e '.removed == true' >/dev/null || die "remove add-on"
! docker inspect factory-addon-hello >/dev/null 2>&1 || die "add-on container still running after remove"
! docker volume inspect factory-addon-hello-data >/dev/null 2>&1 || die "add-on data kept after purge"
docker rm -f factory-e2e-registry >/dev/null
ok "add-on pulled by digest, running at /hello on its own network, kept across a restart and an upgrade with its data, ledgered, purged"

echo "== ledger integrity"
api "$CP/api/v1/ledger/verify" | jq -e '.ok == true' >/dev/null || die "ledger does not verify"
api "$CP/api/v1/ledger?agent=llm-summarizer" | jq -e 'all(.[]; (.prompt == null) and (.messages == null) and (.content == null))' >/dev/null || die "payload text in ledger"
if api "$CP/api/v1/ledger" | grep -q 'sk-e2e-provider-key'; then die "provider key in ledger"; fi
sleep 6
"${DC[@]}" restart control-plane >/dev/null
"${DC[@]}" up -d --wait control-plane >/dev/null
v="$(api "$CP/api/v1/ledger/verify")"
jq -e '.ok == true and .checkpointsChecked >= 1' >/dev/null <<<"$v" || die "after restart: $v"
ok "chain verifies, no prompts or keys stored, $(jq .checkpointsChecked <<<"$v") WORM checkpoint(s) anchor it across a restart"

echo "== tamper evidence"
"${DC[@]}" stop control-plane >/dev/null
docker run --rm -v agent-factory_factory-data:/data --entrypoint sh "$NODE_IMAGE" -c \
  "sed -i '2s/\"actor\":\"[^\"]*\"/\"actor\":\"oidc:someone-else\"/' /data/ledger.jsonl"
"${DC[@]}" start control-plane >/dev/null
detected=""
for _ in $(seq 1 30); do
  detected="$("${DC[@]}" logs control-plane 2>&1 | grep -o 'ledger integrity failure at seq [0-9]*' | tail -1 || true)"
  [ -n "$detected" ] && break
  sleep 1
done
[ "$detected" = "ledger integrity failure at seq 2" ] || die "tampered ledger not detected (got: '${detected}')"
ok "edited ledger row -> control plane refuses to start (seq 2)"

echo
echo "PASS: $PASS checks"
