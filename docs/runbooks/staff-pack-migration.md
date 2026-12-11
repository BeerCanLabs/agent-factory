# Staff pack migration on an existing factory (#966, slice 7)

**Do not run without Dale's explicit go for this run. Never between 3:30 and 4:30 AM EST.** Each step changes prod.

This moves an existing factory (prod) from the repository-based house staff (`agents/staff/*`, the python-staff image)
to the configuration staff pack (`agents/staff-pack`, #964). A fresh factory never needs it: the control plane seeds the
pack there (#965). On a factory that already has any staff id, seeding records `STAFF_PACK_SEED_SKIPPED` and does
nothing, so this runbook is the only path for prod.

Design: [`docs/design/staff-config-agent.md`](../design/staff-config-agent.md), "Existing installs".

## What changes

| Row | Today (prod) | After |
|---|---|---|
| `factory-manager` | repository agent on the python-staff image (ERROR) | converted in place to a configuration agent; same id, owners, ledger, memory prefix; the CLI default id is unchanged |
| `agent-builder` | repository agent, no model, no spend | converted in place; policy gains `models`, a small budget and `delegatedOps: ["agents.build"]` |
| `skill-builder` | no deployed row expected (never admitted on AWS) | imported from the pack; if a row exists, converted in place instead |
| `personal-trainer` | repository agent | purged, **only after Dale's separate yes** |

Not changed: the skill training-account API (`PUT /api/v1/skills/:id/training-account`) and the accounts it holds.
Converted agents keep their registry record, so their `warmDownSeconds` stays as it is.
The old JSON notebooks are not read by the shared runtime, so `factory` CLI chat history starts empty.

## Preconditions (all must hold; stop if any does not)

1. #962 (delegated operations), #964 (staff pack) and #965 (seeding) are merged, and the prod control plane runs a build
   that includes them (a normal prod deploy, itself on Dale's go).
2. The prod shared runtime pin (`FACTORY_RUNTIME_IMAGE` / `FACTORY_RUNTIME_COMMIT`) is a build that includes #960, #961
   and #962's runtime changes (client tools, runtime settings, `runtime/ops.py`). Check:
   `GET /api/v1/runtime` → `commit` is at or after the #965 merge commit.
3. A model route is healthy: `POST /api/v1/models/probe {"model": "<default model>"}` answers 200.
4. The rehearsal ran this runbook (or seeded fresh) and Dale signed off on it.
5. Outside 3:30–4:30 AM EST. Prod is not mid-deploy (`aws ecs describe-services ... control-plane` has one deployment).

## Setup

Use the admin's own signed-in session (`factory login --url https://auth.<your-domain>`; use your own hostnames in place of `example.com` below). Never print the token.

```bash
export API=https://api.example.com
export TOKEN=...            # the admin session bearer; do not echo it
api() { curl -fsS -X "$1" "$API$2" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -H "x-change-reason: staff pack migration (#966)" ${3:+--data "$3"}; }
PACK=agents/staff-pack       # from a checkout of the merged commit
member() { python3 -c "import json,sys;b=json.load(open('$PACK/$1/bundle.json'));b['settings']['soul']=open('$PACK/$1/soul.md').read();print(json.dumps(b))"; }
```

## 0. Snapshot (read only)

```bash
mkdir -p ~/staff-migration && cd ~/staff-migration
for id in factory-manager agent-builder skill-builder personal-trainer; do
  api GET /api/v1/agents/$id > agent-$id.json || echo "$id: no row"
  api GET /api/v1/agents/$id/policy > policy-$id.json 2>/dev/null || true
done
api GET /api/v1/runtime > runtime.json
```

Record each row's `state`, `createdFrom`, `artifact` and `deployedCommit`. If any row is already `createdFrom:
configuration`, skip its convert step.

## 1. Policies first (convert refuses an agent with no route)

Merge the pack's template into the existing policy: keep every existing route, add the template's routes, set its
`delegatedOps` and budget. Example for `agent-builder`:

```bash
python3 - <<'PY' > policy-agent-builder.new.json
import json
cur = json.load(open('policy-agent-builder.json'))
tpl = json.load(open('../agent-factory/agents/staff-pack/agent-builder/bundle.json'))['policy']
cur['routes'] = sorted(set(cur.get('routes', [])) | set(tpl['routes']))
for k in ('delegatedOps', 'budgetUsd'):
    if k in tpl: cur[k] = tpl[k]
print(json.dumps(cur))
PY
api PUT /api/v1/agents/agent-builder/policy "$(cat policy-agent-builder.new.json)"
```

Repeat for `factory-manager` (template has no `delegatedOps`: the manager acts through the person's own console or CLI
tools). Budget changes are risky operations; this is the admin acting directly, so no confirm card is involved.

## 2. Convert factory-manager

```bash
B=$(member factory-manager)
api POST /api/v1/agents/factory-manager/convert "$(python3 -c "import json,sys;b=json.loads(sys.argv[1]);s=b['settings'];print(json.dumps({'soul':s['soul'],'memory':s['memory'],'skills':[]}))" "$B")"
api PUT /api/v1/agents/factory-manager/settings "$(python3 -c "import json,sys;print(json.dumps({'runtime':json.loads(sys.argv[1])['settings']['runtime']}))" "$B")"
```

Expect 200 with `smoke.ok: true` and `state: SLEEPING`. A failed activation smoke answers 502 and the control plane puts
the old image and record back (`restoreAgent` in `agent-creation.ts`); stop and report.

## 3. Convert agent-builder

Same as step 2 with `agent-builder`.

## 4. skill-builder

No row (expected):

```bash
api POST /api/v1/agents/import "$(python3 -c "import json,sys;b=json.loads(sys.argv[1]);b.pop('policy',None);print(json.dumps({'bundle':b}))" "$(member skill-builder)")"
api PUT /api/v1/agents/skill-builder/policy "$(python3 -c "import json;print(json.dumps(json.load(open('$PACK/skill-builder/bundle.json'))['policy']))")"
api POST /api/v1/registry/agents/skill-builder/deploy
```

A repository row exists: do steps 1 and 2 for it instead.

## 5. personal-trainer (only on Dale's separate yes)

```bash
api POST /api/v1/registry/agents/personal-trainer/retire
api POST /api/v1/registry/agents/personal-trainer/purge
```

Purge removes its identity, task definitions and images. Skill training accounts live on the skills and are untouched.

## 6. Verify

1. `factory` (CLI, default agent `factory-manager`): ask "what agents do I have?" It answers and runs a read tool.
2. In the same session ask to build an agent; the manager hands off to Agent Builder, which interviews, drafts,
   validates, and asks for a confirm card before `publish`. Publish a throwaway `staff-migration-check` agent, then
   retire and purge it.
3. Ask for a trivial skill (for example "uppercase a string"); Skill Builder searches the catalog first, builds,
   validates, registers, and asks for a confirm card before attaching. Retire the test skill afterwards.
4. Ledger: `DELEGATED_ACTION_*` rows carry `actor: agent:<id>` and `onBehalfOf: <you>`; no `AGENT_SMOKE_FAILED` for
   the three ids.
5. `GET /api/v1/agents` shows the three as `createdFrom: configuration`, state `SLEEPING`.

## Rollback

- A failed convert rolls itself back (step 2). After a successful convert there is no in-place revert to the
  repository image; the snapshot JSON has the old `artifact` and `deployedCommit` if a manual revert is ever needed, and
  slice 8 (#967) must not merge until this runbook has succeeded on prod.
- A bad policy: `PUT` the saved `policy-<id>.json` back.
- An imported skill-builder that misbehaves: `POST /api/v1/registry/agents/skill-builder/retire`.

## After

Record the run (times in MST, who gave the go, outcomes per step) on #966. Slice 8 (#967) may then merge: it deletes the
old staff code, which is safe only once no prod row runs a python-staff image.
