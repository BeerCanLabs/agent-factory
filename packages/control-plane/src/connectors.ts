/**
 * Optional connector packages (GAP-389, GAP-411). A package lives under connectors/<id>/ and is not applied on boot.
 * Listing the catalog changes nothing. Adding a package proposes and approves its systems and, when a bundled skill
 * is present and not already registered, registers that skill. It never grants an agent a route (E7), never writes a
 * credential (S1), and never adopts the skill onto an agent (SK3).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { packSkillPackage, validateSystemProposal, type SystemProposal } from '@beercanlabs/factory-contract';
import type { Principal } from '@beercanlabs/factory-auth';
import { requirePrivilege, json, readJson, relinkVendorModels, type FactoryState } from './app.js';
import { systemsStore } from './systems.js';

export type ConnectorPackage = {
  id: string;
  name: string;
  description: string;
  status: 'ready';
  skill?: string;
  ingress?: string;
  systems: unknown[];
  setup: string[];
};

const CONNECTOR_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function connectorsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.FACTORY_CONNECTORS_ROOT || fileURLToPath(new URL('../../../connectors', import.meta.url));
}

export function loadConnectorCatalog(root = connectorsRoot()): ConnectorPackage[] {
  if (!existsSync(root)) return [];
  const out: ConnectorPackage[] = [];
  for (const name of readdirSync(root).sort()) {
    if (!CONNECTOR_ID.test(name)) continue;
    const file = join(root, name, 'connector.json');
    if (!existsSync(file)) continue;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as ConnectorPackage;
    if (raw.id !== name || raw.status !== 'ready' || !Array.isArray(raw.systems)) continue;
    out.push(raw);
  }
  return out;
}

export function connectorSkillDir(pkg: ConnectorPackage, root = connectorsRoot()): string | undefined {
  if (!pkg.skill) return undefined;
  const dir = join(root, pkg.id, pkg.skill);
  return existsSync(join(dir, 'skill.yaml')) ? dir : undefined;
}

type ConnectorSkillAddResult = {
  id: string;
  dir: string | null;
  registered: boolean;
  alreadyRegistered: boolean;
  adopted: false;
  version?: string;
  status?: string;
  tests?: string;
  error?: string;
  reasons?: string[];
};

async function registerBundledSkill(
  state: FactoryState,
  principal: Principal,
  pkg: ConnectorPackage,
  root: string,
): Promise<ConnectorSkillAddResult | null> {
  if (!pkg.skill) return null;
  const dir = connectorSkillDir(pkg, root) ?? null;
  if (!dir) {
    return { id: pkg.id, dir: null, registered: false, alreadyRegistered: false, adopted: false, error: 'skill_missing' };
  }
  const packed = await packSkillPackage(dir);
  if (!packed.ok) {
    return {
      id: pkg.id,
      dir,
      registered: false,
      alreadyRegistered: false,
      adopted: false,
      error: 'package_invalid',
      reasons: packed.issues,
    };
  }
  const { skillRegistry, registerSkillPackageBuffer } = await import('./skills.js');
  const registry = skillRegistry(state);
  const existing = registry.versions(packed.manifest.id);
  if (existing.length > 0) {
    const rec = registry.get(packed.manifest.id, packed.manifest.version) ?? existing[0];
    return {
      id: packed.manifest.id,
      dir,
      registered: true,
      alreadyRegistered: true,
      adopted: false,
      version: rec.version,
      status: rec.status,
      tests: rec.tests,
    };
  }
  const registered = await registerSkillPackageBuffer(state, principal, packed.buffer);
  if (!registered.ok) {
    return {
      id: packed.manifest.id,
      dir,
      registered: false,
      alreadyRegistered: false,
      adopted: false,
      version: packed.manifest.version,
      error: typeof registered.body.error === 'string' ? registered.body.error : 'skill_register_failed',
      reasons: Array.isArray(registered.body.reasons) ? registered.body.reasons.filter((r): r is string => typeof r === 'string') : undefined,
    };
  }
  return {
    id: registered.record.id,
    dir,
    registered: true,
    alreadyRegistered: false,
    adopted: false,
    version: registered.record.version,
    status: registered.record.status,
    tests: registered.record.tests,
  };
}

function publicView(pkg: ConnectorPackage, root: string) {
  return {
    id: pkg.id,
    name: pkg.name,
    description: pkg.description,
    status: pkg.status,
    ingress: pkg.ingress ?? null,
    skill: pkg.skill ? { id: pkg.id, present: Boolean(connectorSkillDir(pkg, root)) } : null,
    systems: pkg.systems.map((s) => (s && typeof s === 'object' && 'id' in s ? (s as { id: string }).id : null)).filter(Boolean),
    setup: pkg.setup ?? [],
  };
}

export async function handleConnectors(
  state: FactoryState,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  path: string,
): Promise<boolean> {
  const root = connectorsRoot();
  if (path === '/api/v1/connectors' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'systems.read'))) return true;
    json(res, 200, { connectors: loadConnectorCatalog(root).map((pkg) => publicView(pkg, root)) });
    return true;
  }

  const one = path.match(/^\/api\/v1\/connectors\/([a-z0-9-]+)$/);
  if (one && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'systems.read'))) return true;
    const pkg = loadConnectorCatalog(root).find((c) => c.id === one[1]);
    if (!pkg) {
      json(res, 404, { error: 'connector_not_found' });
      return true;
    }
    json(res, 200, { connector: publicView(pkg, root) });
    return true;
  }

  const add = path.match(/^\/api\/v1\/connectors\/([a-z0-9-]+)\/add$/);
  if (add && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'systems.decide');
    if (!principal) return true;
    const pkg = loadConnectorCatalog(root).find((c) => c.id === add[1]);
    if (!pkg) {
      json(res, 404, { error: 'connector_not_found' });
      return true;
    }
    let body: Record<string, unknown> = {};
    try {
      const parsed = await readJson(req);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      json(res, 400, { error: 'json_required' });
      return true;
    }
    const store = systemsStore(state);
    const added: string[] = [];
    const skipped: string[] = [];
    for (const raw of pkg.systems) {
      const proposalRaw = { ...(raw as Record<string, unknown>) };
      if (pkg.id === 'buzz' && typeof body.buzzUpstream === 'string' && body.buzzUpstream.startsWith('https://')) {
        proposalRaw.upstream = body.buzzUpstream;
      }
      const validation = validateSystemProposal(proposalRaw);
      if (!validation.ok) {
        json(res, 400, { error: 'invalid_connector_system', connector: pkg.id, issues: validation.issues });
        return true;
      }
      const proposal: SystemProposal = validation.proposal;
      if (store.history(proposal.id).length > 0) {
        skipped.push(proposal.id);
        continue;
      }
      await store.propose(proposal, principal.actor);
      await store.approve(proposal.id, undefined, principal.actor, `added from the ${pkg.id} connector package`);
      added.push(proposal.id);
    }
    state.gatekeeperEgressHeldSecrets = new Set(store.platformCredentialNames());
    relinkVendorModels(state);
    const skill = await registerBundledSkill(state, principal, pkg, root);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: `connector:${pkg.id}`,
      type: 'action',
      action: 'CONNECTOR_ADDED',
      actor: principal.actor,
      route: pkg.id,
    });
    json(res, 201, {
      connector: pkg.id,
      added,
      skipped,
      skill,
      grantsAgentRoutes: false,
      storesCredentials: false,
      adoptsSkill: false,
    });
    return true;
  }

  return false;
}
