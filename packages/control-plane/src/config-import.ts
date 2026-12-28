/**
 * Restore agent configurations from a factory export (KPF F2, #603; DESIGN_AUTHORITY.md §6.14 SK3, §6.18 CF1, §6.17 CL6).
 *
 *   POST /api/v1/config/import[?dryRun=false]   body: the document `GET /api/v1/config/export` returned (admin: `config.import`)
 *
 * What it restores is each agent's own settings (the `agent` section: soul, roles, memory, timezone, facts, triggers) as of the
 * export's current version. Skills, policy, owners and source are live state with their own approval paths (adoption,
 * policy, grants, registration) and are never written from an export. It never creates an agent: an agent the export
 * names that this factory does not have is `missing-agent` (bundle import creates agents).
 *
 * The default is a dry run: the report is the only effect. An apply writes a NEW configuration version per
 * `would-update` agent (history kept, nothing overwritten), is ledgered as `CONFIG_IMPORTED` with counts and agent ids
 * (never the soul), and a document that fails the export shape, or carries anything shaped like a secret, writes
 * nothing at all (CL6).
 */
import http from 'node:http';
import { payloadHash } from '@beercanlabs/factory-ledger';
import { AGENT_ID, applySettingsChange, changedParts, type AgentSettings } from '@beercanlabs/factory-registrar';
import { SYSTEM_SERVICE_IDS } from '@beercanlabs/factory-registrar';
import { json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { changeReason, configOf, ledgerVersion } from './config-store.js';
import { effectiveSkills } from './agent-settings.js';
import { TRIGGERS_FROM_REPOSITORY, addsTrigger } from './webhook-triggers.js';

const IMPORT_PATH = '/api/v1/config/import';
const MAX_AGENTS = 5_000;

/** Credential shapes refused anywhere in an import document (the same set the draft security scan refuses). */
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bfk_[A-Za-z0-9_-]{16,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
];
/** A field named like a credential, with a string value, inside an agent's settings. */
const SECRET_KEY = /(secret|password|passwd|api[-_]?key|private[-_]?key|credential|^token$|access[-_]?token|bearer)/i;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export type ImportStatus = 'unchanged' | 'would-update' | 'updated' | 'missing-agent' | 'rejected';
export type ImportEntry = { agentId: string; status: ImportStatus; changed?: string[]; version?: number; reason?: string };

type Parsed = { agentId: string; settings: AgentSettings | undefined };

/** Finds a secret-shaped value anywhere, or a secret-named string field inside `agent` settings. Returns where, never what. */
function findSecret(value: unknown, path: string, inSettings: boolean): string | undefined {
  if (typeof value === 'string') return SECRET_VALUE_PATTERNS.some((re) => re.test(value)) ? path : undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findSecret(value[i], `${path}[${i}]`, inSettings);
      if (hit) return hit;
    }
    return undefined;
  }
  if (isObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      // A webhook trigger names its signing secret (`secretRef`); the parser has already held it to a plain name.
      if (inSettings && typeof v === 'string' && SECRET_KEY.test(k) && k !== 'secretRef') return `${path}.${k}`;
      const hit = findSecret(v, `${path}.${k}`, inSettings || k === 'agent');
      if (hit) return hit;
    }
  }
  return undefined;
}

/** The export's shape (what `exportAll()` produces), reduced to what an import needs. Error text never echoes values. */
function parseExport(body: Record<string, unknown>): { ok: true; entries: Parsed[] } | { ok: false; message: string } {
  if (typeof body.exportedAt !== 'string' || Number.isNaN(Date.parse(body.exportedAt))) return { ok: false, message: 'exportedAt must be an ISO timestamp' };
  if (typeof body.store !== 'string') return { ok: false, message: 'store must be a string' };
  if (!Array.isArray(body.agents)) return { ok: false, message: 'agents must be a list' };
  if (body.agents.length > MAX_AGENTS) return { ok: false, message: `agents may hold at most ${MAX_AGENTS} entries` };
  const seen = new Set<string>();
  const entries: Parsed[] = [];
  for (const [i, a] of body.agents.entries()) {
    if (!isObject(a)) return { ok: false, message: `agents[${i}] must be an object` };
    if (typeof a.agentId !== 'string' || !AGENT_ID.test(a.agentId)) return { ok: false, message: `agents[${i}].agentId is not a valid agent id` };
    if (seen.has(a.agentId)) return { ok: false, message: `agents[${i}] repeats an agent id` };
    seen.add(a.agentId);
    if (!Number.isInteger(a.current) || (a.current as number) < 1) return { ok: false, message: `agents[${i}].current must be a version number` };
    if (!Array.isArray(a.versions) || !a.versions.length) return { ok: false, message: `agents[${i}].versions must be a non-empty list` };
    const current = a.versions.find((v) => isObject(v) && v.version === a.current && v.agentId === a.agentId);
    if (!isObject(current)) return { ok: false, message: `agents[${i}].versions has no version ${String(a.current)} for this agent` };
    if (current.agent !== undefined && !isObject(current.agent)) return { ok: false, message: `agents[${i}] current version has an agent section that is not an object` };
    let settings: AgentSettings | undefined;
    if (current.agent !== undefined && Object.keys(current.agent).length) {
      // The same strict parser a person's settings change goes through: an export that would not be accepted is refused.
      const parsed = applySettingsChange(undefined, current.agent);
      if (!parsed.ok) return { ok: false, message: `agents[${i}] settings are not valid: ${parsed.error}` };
      settings = parsed.settings;
    }
    entries.push({ agentId: a.agentId, settings });
  }
  return { ok: true, entries };
}

function isBuiltinId(state: FactoryState, agentId: string): boolean {
  const a = state.agents.get(agentId);
  return !!a && !!(a.isBuiltin || a.category === 'builtin' || SYSTEM_SERVICE_IDS.has(a.id));
}

export async function handleConfigImport(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path !== IMPORT_PATH || req.method !== 'POST') return false;
  const principal = await requirePrivilege(req, res, state, 'config.import');
  if (!principal) return true;
  if (!state.configs) return json(res, 503, { error: 'config_store_unavailable' }), true;
  const dryParam = new URL(req.url ?? '/', 'http://factory.local').searchParams.get('dryRun');
  if (dryParam !== null && dryParam !== 'true' && dryParam !== 'false') return json(res, 400, { error: 'invalid_dry_run', message: 'dryRun must be true or false' }), true;
  const dryRun = dryParam !== 'false';

  let body: Record<string, unknown>;
  try {
    body = await readJson(req);
  } catch {
    return json(res, 400, { error: 'invalid_export', message: 'the body must be the JSON document GET /api/v1/config/export returned' }), true;
  }
  const parsed = parseExport(body);
  if (!parsed.ok) return json(res, 400, { error: 'invalid_export', message: parsed.message }), true;
  const hit = findSecret(body, 'export', false);
  if (hit) return json(res, 400, { error: 'secret_in_export', message: `${hit} looks like a secret value; an export holds none, and nothing was imported (CL6)` }), true;

  const configs = state.configs;
  const entries: ImportEntry[] = [];
  let triggersAdded = false;
  const plans: Array<{ entry: ImportEntry; settings: AgentSettings | undefined }> = [];
  for (const { agentId, settings } of parsed.entries) {
    const agent = state.agents.get(agentId);
    if (!agent) {
      entries.push({ agentId, status: 'missing-agent' });
      continue;
    }
    if (isBuiltinId(state, agentId)) {
      entries.push({ agentId, status: 'rejected', reason: 'builtin_agents_have_no_settings' });
      continue;
    }
    // A role may name only a skill the agent declares or has adopted (CF2): the live ceiling decides, as for a person's change.
    const live = configs.current(agentId);
    const known = new Set(effectiveSkills(state, agent).skillIds);
    for (const s of live?.skills ?? []) known.add(s.id);
    const unknown = (settings?.roles ?? []).flatMap((r) => Object.keys(r.skills)).find((k) => k !== '*' && !known.has(k));
    if (unknown) {
      entries.push({ agentId, status: 'rejected', reason: `unknown_skill: ${unknown}` });
      continue;
    }
    const changed = changedParts(live?.agent, settings);
    if (!changed.length) {
      entries.push({ agentId, status: 'unchanged' });
      continue;
    }
    if (addsTrigger(live?.agent, settings)) {
      if (agent.createdFrom !== 'configuration') {
        entries.push({ agentId, status: 'rejected', reason: TRIGGERS_FROM_REPOSITORY.error });
        continue;
      }
      triggersAdded = true;
    }
    const entry: ImportEntry = { agentId, status: 'would-update', changed: [...changed] };
    entries.push(entry);
    plans.push({ entry, settings });
  }

  // A trigger lets something outside the factory start the agent: restoring one takes the same right as adding one.
  if (triggersAdded && !(await requirePrivilege(req, res, state, 'policy.set'))) return true;

  if (!dryRun) {
    for (const { entry, settings } of plans) {
      try {
        const { agent: _was, ...content } = configOf(state, entry.agentId);
        const { record, created } = await configs.put(
          { ...content, ...(settings && Object.keys(settings).length ? { agent: settings } : {}) },
          { updatedBy: principal.actor, reason: changeReason(req, `imported from a factory export: ${(entry.changed ?? []).join(', ')}`), replaces: ['agent'] },
        );
        if (created) ledgerVersion(state, record, principal.actor);
        entry.status = 'updated';
        entry.version = record.version;
      } catch (err) {
        console.error(`[control-plane] import for ${entry.agentId} not stored: ${err instanceof Error ? err.message : String(err)}`);
        entry.status = 'rejected';
        entry.reason = 'not_stored';
        delete entry.changed;
      }
    }
  }

  const count = (s: ImportStatus) => entries.filter((e) => e.status === s).length;
  const counts = { unchanged: count('unchanged'), wouldUpdate: count('would-update'), updated: count('updated'), missingAgent: count('missing-agent'), rejected: count('rejected') };
  if (!dryRun) {
    // Counts and ids only: never the soul, roles or facts.
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: 'factory',
      type: 'action',
      action: 'CONFIG_IMPORTED',
      actor: principal.actor,
      requestId: `config-import:updated=${counts.updated},unchanged=${counts.unchanged},missing=${counts.missingAgent},rejected=${counts.rejected}`,
      payloadSha256: payloadHash({ counts, agents: entries.filter((e) => e.status === 'updated').map((e) => e.agentId) }),
    });
  }
  json(res, 200, { dryRun, counts, agents: entries });
  return true;
}
