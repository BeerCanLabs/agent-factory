/**
 * #965: seeding the staff pack (agents/staff-pack, #964) on a fresh factory, on any cloud.
 *
 * Dale's decision (2026-12-09): the pack is seeded by default at install, and deployed once a model route is healthy.
 * The control plane does it itself, so AWS and GCP (and compose) seed the same way with no cloud-specific code. The
 * installer only carries the setting (`seed_staff_pack`, default on) into FACTORY_SEED_STAFF.
 *
 * A pass (`seedStaffPack`) runs at startup and then on an interval until it is done:
 *   1. Off when FACTORY_SEED_STAFF is `off`. Done for good once the ledger says so (STAFF_PACK_SEEDED or STAFF_PACK_SEED_SKIPPED).
 *   2. Never touches an existing factory's staff: when any pack member's id already exists (a registered, configured or
 *      retired agent) before this factory's own seeding began, the pass records `skipped_existing` and stops for good.
 *      Existing installs (prod) migrate by runbook (#966), never by this pass.
 *   3. Waits for a human admin (the first admin claims the factory in the console) and the pinned shared runtime.
 *   4. Creates each member as that admin (team agent, the admin its accountable lead), exactly as an import would, and
 *      applies its policy template. Ledgered STAFF_PACK_MEMBER_CREATED with actor `factory:staff-seed`.
 *   5. Deploys the members (activation smoke) only once a model route answers: the default model's probe through
 *      gatekeeper-egress. Until then they wait in PENDING_DEPLOY and the next pass tries again.
 *   6. Ledgers STAFF_PACK_SEEDED when every member is deployed.
 */
import http from 'node:http';
import { registryOf } from '@beercanlabs/factory-registrar';
import type { Role } from '@beercanlabs/factory-auth';
import { defaultModelOf, type FactoryState } from './app.js';
import { createFromConfiguration, deployConfigured } from './agent-creation.js';
import { recordConfig } from './config-store.js';
import { activeHumanAdmins } from './recover.js';
import { loadStaffPack, type StaffPackMember } from './staff-pack.js';

export const SEED_ACTOR = 'factory:staff-seed';
export const SEED_INTERVAL_MS = 5 * 60_000;

export type SeedOutcome =
  | 'disabled'
  | 'done'
  | 'skipped_existing'
  | 'invalid_pack'
  | 'waiting_for_admin'
  | 'waiting_for_runtime'
  | 'waiting_for_model'
  | 'deploy_failed'
  | 'seeded';

/** `seeding`: this factory's pass has started creating members, so the members it finds are its own. */
type Marker = { state: 'seeding' | 'done' | 'skipped_existing'; at: string; members?: string[] };

export type SeedOptions = {
  /** Where the pack is read from (default: AGENTS_ROOT/staff-pack). */
  root?: string;
  /** Whether a model route answers now (default: the default model's probe through gatekeeper-egress). */
  modelHealthy?: (state: FactoryState) => Promise<boolean>;
  env?: NodeJS.ProcessEnv;
};

const MARK = { seeding: 'STAFF_PACK_SEED_STARTED', done: 'STAFF_PACK_SEEDED', skipped_existing: 'STAFF_PACK_SEED_SKIPPED' } as const;
const markers = new WeakMap<FactoryState, Marker>();

/** The marker is the ledger itself (append-only and durable): the last of this pass's rows says where seeding stands. */
function readMarker(state: FactoryState): Marker | undefined {
  const known = markers.get(state);
  if (known && known.state !== 'seeding') return known;
  let found: Marker | undefined;
  for (const row of state.ledger.query({ agent: 'control-plane' })) {
    if (row.actor !== SEED_ACTOR) continue;
    for (const [k, action] of Object.entries(MARK)) if (row.action === action) found = { state: k as Marker['state'], at: String(row.timestamp) };
  }
  if (found) markers.set(state, found);
  return found;
}

function writeMarker(state: FactoryState, marker: Marker, detail?: string): void {
  markers.set(state, marker);
  state.ledger.append({ timestamp: marker.at, agentId: 'control-plane', type: 'action', action: MARK[marker.state], actor: SEED_ACTOR, members: marker.members, ...(detail ? { reason: detail } : {}) });
}

function ledger(state: FactoryState, action: string, agentId = 'control-plane'): void {
  state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action, actor: SEED_ACTOR });
}

export function seedEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(off|false|0|no)$/i.test(String(env.FACTORY_SEED_STAFF ?? '').trim());
}

/** A model route is healthy when the factory's default model answers a probe through gatekeeper-egress. */
export async function defaultModelAnswers(state: FactoryState): Promise<boolean> {
  const model = defaultModelOf(state);
  const base = state.gatekeeperEgressUrl?.replace(/\/$/, '');
  const token = state.gatekeeperEgressToken;
  if (!model || !base || !token) return false;
  const catalog = state.modelStore ? state.modelStore.toEgressCatalog() : (state.modelCatalog ?? {});
  if (!Object.hasOwn(catalog, model)) return false;
  try {
    const r = await fetch(`${base}/internal/model-probe`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, kind: 'json' }),
      signal: AbortSignal.timeout(120_000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** Runs the deploy route's own code for one agent, without an HTTP request, and returns its status. */
async function deployQuietly(state: FactoryState, agentId: string): Promise<number> {
  const agent = state.agents.get(agentId);
  if (!agent) return 404;
  let status = 0;
  const req = { headers: { 'x-change-reason': 'staff pack seeded at install' } } as unknown as http.IncomingMessage;
  const res = {
    writeHead(s: number) {
      status = s;
      return this;
    },
    setHeader() {},
    end() {},
  } as unknown as http.ServerResponse;
  await deployConfigured(state, agent, SEED_ACTOR, req, res);
  return status;
}

async function create(state: FactoryState, admin: string, m: StaffPackMember): Promise<{ ok: true } | { ok: false; error: string }> {
  const b = m.bundle as { agent: { id: string; name: string; role: string; model?: string }; settings: Record<string, unknown> };
  const principal = { actor: admin, roles: ['admin'] as Role[] };
  const created = await createFromConfiguration(state, principal, {
    id: b.agent.id,
    name: b.agent.name,
    role: b.agent.role,
    kind: 'team',
    accountableLead: admin,
    model: b.agent.model,
    soul: b.settings.soul,
    memory: b.settings.memory,
    roles: b.settings.roles,
    runtime: b.settings.runtime,
    includeDefaultSkills: false,
    reason: 'staff pack seeded at install',
  });
  if (created.status !== 201) return { ok: false, error: String(created.body.error ?? created.status) };
  state.policies.set(m.id, m.policy);
  const agent = state.agents.get(m.id);
  if (agent && agent.state === 'PENDING_BUDGET') agent.state = 'PENDING_DEPLOY';
  if (agent) registryOf(state).save(agent);
  await recordConfig(state, m.id, { actor: SEED_ACTOR, reason: 'staff pack policy template applied' });
  ledger(state, 'STAFF_PACK_MEMBER_CREATED', m.id);
  return { ok: true };
}

let running = false;

/** One seeding pass. Safe to call repeatedly; one pass runs at a time. */
export async function seedStaffPack(state: FactoryState, opts: SeedOptions = {}): Promise<SeedOutcome> {
  if (!seedEnabled(opts.env)) return 'disabled';
  const marker = readMarker(state);
  if (marker?.state === 'done') return 'done';
  if (marker?.state === 'skipped_existing') return 'skipped_existing';
  if (running) return 'waiting_for_runtime';
  running = true;
  try {
    const pack = loadStaffPack(opts.root);
    if (!pack.ok) {
      console.error(`[staff-seed] the staff pack is invalid: ${pack.issues.join('; ')}`);
      return 'invalid_pack';
    }
    const ids = pack.members.map((m) => m.id);
    const ours = marker?.state === 'seeding';
    const foreign = ids.filter((id) => !ours && (state.agents.has(id) || state.configs?.current(id) || state.repositoryAgentIds?.has(id)));
    if (foreign.length) {
      writeMarker(state, { state: 'skipped_existing', at: new Date().toISOString(), members: foreign }, 'the factory already has staff');
      return 'skipped_existing';
    }
    const admins = state.grants ? activeHumanAdmins(state.grants).sort() : [];
    if (!admins.length) return 'waiting_for_admin';
    if (!state.sharedRuntime || !state.deployProvider || !state.configs) return 'waiting_for_runtime';
    if (!ours) writeMarker(state, { state: 'seeding', at: new Date().toISOString(), members: ids });
    for (const m of pack.members) {
      if (state.agents.has(m.id)) continue;
      const made = await create(state, admins[0], m);
      if (!made.ok) {
        console.error(`[staff-seed] could not create ${m.id}: ${made.error}`);
        ledger(state, `STAFF_PACK_MEMBER_CREATE_FAILED:${made.error}`.slice(0, 120), m.id);
        return 'waiting_for_runtime';
      }
    }
    const pending = ids.filter((id) => state.agents.get(id)?.state !== 'SLEEPING');
    if (!pending.length) {
      writeMarker(state, { state: 'done', at: new Date().toISOString(), members: ids });
      return 'seeded';
    }
    if (!(await (opts.modelHealthy ?? defaultModelAnswers)(state))) return 'waiting_for_model';
    let failed = false;
    for (const id of pending) {
      const status = await deployQuietly(state, id);
      if (status !== 200) {
        failed = true;
        console.error(`[staff-seed] deploy of ${id} answered ${status}; the next pass tries again`);
      }
    }
    if (failed) return 'deploy_failed';
    writeMarker(state, { state: 'done', at: new Date().toISOString(), members: ids });
    return 'seeded';
  } finally {
    running = false;
  }
}

/** Starts the passes: one now, then every SEED_INTERVAL_MS until the pack is seeded, skipped or switched off. */
export function startStaffSeeding(state: FactoryState, opts: SeedOptions = {}): void {
  if (!seedEnabled(opts.env)) return;
  let timer: NodeJS.Timeout | undefined;
  const pass = async () => {
    const out = await seedStaffPack(state, opts).catch((err) => {
      console.error(`[staff-seed] ${err instanceof Error ? err.message : String(err)}`);
      return 'waiting_for_runtime' as SeedOutcome;
    });
    if (out === 'done' || out === 'seeded' || out === 'skipped_existing' || out === 'disabled' || out === 'invalid_pack') {
      if (timer) clearInterval(timer);
    }
  };
  timer = setInterval(() => void pass(), SEED_INTERVAL_MS);
  timer.unref();
  void pass();
}
