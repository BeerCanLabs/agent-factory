/**
 * System definition store & endpoints (DESIGN_AUTHORITY.md §6.3.1 E10, §6.13 R1).
 *
 * External systems an agent reaches, other than model providers (§6.9), are defined once in the factory:
 * where requests go (upstream), the credential kind (static secret or OAuth connection) and how it is injected.
 * Admin approval is required per definition version.
 *
 * Reads are served from memory (GAP-056). Records live in `<dataDir>/systems/<id>/<version>.json` (backed up, R1).
 *
 * The store itself (the definitions, their versions and the ledger rows) is the Registrar's, in `@beercanlabs/factory-registrar`.
 * This file is the control plane's side: the routes below, and a subclass of the store that adds the two methods which turn
 * a system's OAuth description into a Keymaster connection provider, so the Registrar does not depend on the Keymaster.
 *
 *   GET  /api/v1/systems                                  viewer: list systems & current status
 *   GET  /api/v1/system-templates                         admin: the built-in library of system templates
 *   POST /api/v1/systems/from-template                    admin: add a system from a template with its one credential (write-only)
 *   GET  /api/v1/systems/:id                              viewer: system details & version history
 *   POST /api/v1/systems                                  viewer/admin: propose a new system or edit
 *   POST /api/v1/systems/:id/approve                      admin: approve a system definition version
 *   POST /api/v1/systems/:id/reject                       admin: reject a system definition version
 *   GET  /api/v1/gatekeeper-egress/routes                 gatekeeper-egress: active routes derived from approved systems
 */
import http from 'node:http';
import { validateSystemProposal, SYSTEM_TEMPLATES, type SystemProposal, type SystemTemplate } from '@beercanlabs/factory-contract';
import { runtimeSecretName } from '@beercanlabs/factory-property-manager';
import { connectionProviderFromSystem, type ConnectionProvider } from '@beercanlabs/factory-keymaster';
import { SystemsStore as RegistrarSystemsStore } from '@beercanlabs/factory-registrar';
import { requirePrivilege, json, readBody, readJson, relinkVendorModels, type FactoryState } from './app.js';
import { CREDENTIAL_VALUE_BOUNDS, writeRuntimeCredential } from './credentials.js';

/**
 * E4-S4: a template's routes. The system definition a template expands to: the upstream, the credential's header and
 * format, and the credential's secret name, which is the one place a value is bound (a name only, never a value, S1).
 */
export function templateToProposal(template: SystemTemplate, secretName: string): SystemProposal {
  const [credential] = template.credentials;
  return {
    id: template.id,
    name: template.name,
    description: template.description,
    kind: template.kind,
    upstream: template.upstream,
    credential: { secret: secretName, header: credential.header, ...(credential.format ? { format: credential.format } : {}) },
  };
}

/** The ids of the systems that have a gatekeeper-egress route: the catalog an agent's `<SYSTEM>_BASE_URL` follows (E4-S4). */
export function systemCatalogIds(store: SystemsStore): ReadonlySet<string> {
  return new Set(store.activeRoutes().map((r) => r.id));
}

/**
 * E4-S6: apply the deployment's `FACTORY_SYSTEMS_IMPORT` value. An empty, blank or empty-list value is a no-op: it never
 * deletes or changes a system the store already holds (an install seeded by an earlier import keeps its systems and routes).
 */
export async function importFromEnv(
  store: RegistrarSystemsStore,
  value: string | undefined,
  actor: string,
): Promise<{ imported: string[]; skipped: string[] }> {
  if (!value || !value.trim()) return { imported: [], skipped: [] };
  return store.importRoutes(JSON.parse(value), actor);
}

/** The Registrar's systems store, plus the connection providers the Keymaster derives from its OAuth systems. */
export class SystemsStore extends RegistrarSystemsStore {
  getConnectionProvider(id: string): ConnectionProvider | undefined {
    const sys = this.current.get(id);
    if (!sys || !sys.oauth) return undefined;
    return connectionProviderFromSystem(sys);
  }

  getConnectionProviders(): ConnectionProvider[] {
    const out: ConnectionProvider[] = [];
    for (const sys of this.current.values()) {
      const p = connectionProviderFromSystem(sys);
      if (p) out.push(p);
    }
    return out;
  }
}

export function systemsStore(state: FactoryState): SystemsStore {
  if (!state.systems) {
    throw new Error('systems store not initialized');
  }
  return state.systems;
}

export async function handleSystems(
  state: FactoryState,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  path: string,
): Promise<boolean> {
  // Gatekeeper-egress non-model route resolution (§6.3.1 E10)
  if (path === '/api/v1/gatekeeper-egress/routes' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'egress.routes.read'))) return true;
    const store = systemsStore(state);
    json(res, 200, { routes: store.activeRoutes(), platformCredentials: store.platformCredentialNames(), platformCredentialHosts: store.platformCredentialHosts() });
    return true;
  }

  // Built-in system template library (E4): data, not stored; reading it changes nothing.
  if (path === '/api/v1/system-templates' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'systems.decide'))) return true;
    json(res, 200, { templates: SYSTEM_TEMPLATES });
    return true;
  }

  // Add a system from a template with its one credential (E4-S4). Admin only; the credential is write-only.
  if (path === '/api/v1/systems/from-template' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'systems.decide');
    if (!principal) return true;
    await addFromTemplate(state, req, res, principal.actor);
    return true;
  }

  // System catalog list
  if (path === '/api/v1/systems' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'systems.read'))) return true;
    const store = systemsStore(state);
    json(res, 200, { systems: store.list() });
    return true;
  }

  // Propose a new system or edit
  if (path === '/api/v1/systems' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'systems.propose');
    if (!principal) return true;
    const body = await readJson(req);
    const validation = validateSystemProposal(body);
    if (!validation.ok) {
      json(res, 400, { error: 'invalid_system_proposal', issues: validation.issues });
      return true;
    }
    const store = systemsStore(state);
    const secret = validation.proposal.credential?.secret;
    if (secret) {
      const owner = store.findActiveByCredentialSecret(secret, validation.proposal.id);
      if (owner) {
        json(res, 409, { error: 'credential_name_taken', name: secret, system: owner.id });
        return true;
      }
    }
    const def = await store.propose(validation.proposal, principal.actor);
    json(res, 201, { system: def });
    return true;
  }

  // System details & versions
  const mSys = path.match(/^\/api\/v1\/systems\/([a-z0-9-]+)$/);
  if (mSys && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'systems.read'))) return true;
    const id = mSys[1];
    const store = systemsStore(state);
    const history = store.history(id);
    if (history.length === 0) {
      json(res, 404, { error: 'system_not_found' });
      return true;
    }
    const active = store.get(id);
    json(res, 200, {
      id,
      active,
      history,
    });
    return true;
  }

  // Approve a system
  const mApprove = path.match(/^\/api\/v1\/systems\/([a-z0-9-]+)\/approve$/);
  if (mApprove && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'systems.decide');
    if (!principal) return true;
    const id = mApprove[1];
    const body = await readJson(req);
    const version = typeof body.version === 'number' ? body.version : undefined;
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const store = systemsStore(state);
    try {
      const def = await store.approve(id, version, principal.actor, reason);
      state.gatekeeperEgressHeldSecrets = new Set(store.platformCredentialNames());
      // GAP-182: a vendor's admitted models follow its current upstream and credential.
      relinkVendorModels(state);
      json(res, 200, { system: def });
    } catch (err) {
      json(res, 404, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // Reject a system
  const mReject = path.match(/^\/api\/v1\/systems\/([a-z0-9-]+)\/reject$/);
  if (mReject && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'systems.decide');
    if (!principal) return true;
    const id = mReject[1];
    const body = await readJson(req);
    const version = typeof body.version === 'number' ? body.version : undefined;
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const store = systemsStore(state);
    try {
      const def = await store.reject(id, version, principal.actor, reason);
      state.gatekeeperEgressHeldSecrets = new Set(store.platformCredentialNames());
      // GAP-182: a vendor's admitted models follow its current upstream and credential.
      relinkVendorModels(state);
      json(res, 200, { system: def });
    } catch (err) {
      json(res, 404, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  return false;
}

function noStore(res: http.ServerResponse, status: number, payload: unknown) {
  res.setHeader('Cache-Control', 'no-store');
  json(res, status, payload);
}

/**
 * E4-S4: the value exists only in `value` below. It goes to the secret manager (under the reserved runtime prefix, where
 * the held-secret check keeps it from every agent) and the redaction set, and nowhere else. The response and the ledger
 * carry the system, the template, the secret's name and the actor. Bad JSON is reported without quoting the body.
 */
async function addFromTemplate(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, actor: string) {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
  } catch {
    return noStore(res, 400, { error: 'json_required', message: 'send {"template": "<id>", "value": "<credential>"}' });
  }
  const template = SYSTEM_TEMPLATES.find((t) => t.id === body.template);
  if (!template) return noStore(res, 404, { error: 'template_not_found', template: typeof body.template === 'string' ? body.template.slice(0, 64) : null });
  const value = typeof body.value === 'string' ? body.value.trim() : '';
  if (!value) return noStore(res, 400, { error: 'value_required', message: 'send the credential as "value"' });
  if (value.length < CREDENTIAL_VALUE_BOUNDS.min || value.length > CREDENTIAL_VALUE_BOUNDS.max) {
    return noStore(res, 400, { error: 'value_invalid', message: `a value is ${CREDENTIAL_VALUE_BOUNDS.min} to ${CREDENTIAL_VALUE_BOUNDS.max} characters` });
  }
  const [credential] = template.credentials;
  if (credential.name.includes('{')) {
    return noStore(res, 409, { error: 'template_credential_per_agent', template: template.id, message: 'this template names one credential per agent, so it cannot take a single credential' });
  }
  // Without a reserved prefix the held-secret check would not keep the value from agents, so nothing is written (fail closed).
  const secretName = runtimeSecretName(state.runtimeSecretPrefix, credential.name);
  if (!secretName) return noStore(res, 503, { error: 'runtime_secret_prefix_unconfigured', message: 'FACTORY_RUNTIME_SECRET_PREFIX is not set, so a credential cannot be stored for a system added at runtime' });
  const store = systemsStore(state);
  if (store.history(template.id).length > 0) return noStore(res, 409, { error: 'system_exists', system: template.id });
  const owner = store.findActiveByCredentialSecret(secretName, template.id);
  if (owner) return noStore(res, 409, { error: 'credential_name_taken', name: secretName, system: owner.id });

  const proposal = validateSystemProposal(templateToProposal(template, secretName));
  if (!proposal.ok) return noStore(res, 500, { error: 'template_invalid', template: template.id });

  const written = await writeRuntimeCredential(state, secretName, value);
  if (written === 'no_writable_secrets_backend') return noStore(res, 503, { error: 'no_writable_secrets_backend' });
  if (written === 'write_failed') return noStore(res, 502, { error: 'write_failed', name: secretName });

  // The admin adding it is the approval: the system and its routes exist as soon as this returns.
  await store.propose(proposal.proposal, actor);
  const def = await store.approve(template.id, undefined, actor, `added from the ${template.id} template`);
  state.gatekeeperEgressHeldSecrets = new Set(store.platformCredentialNames());
  relinkVendorModels(state);
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: `system:${template.id}@${def.version}`,
    type: 'action',
    action: 'SYSTEM_ADDED_FROM_TEMPLATE',
    actor,
    route: template.id,
    // The credential's declared name (the ledger takes ENV-style names only); where it is stored is the system's definition.
    credential: credential.name,
  });
  noStore(res, 201, { system: def, credential: { name: secretName, status: 'present' }, baseUrlVariable: template.baseUrlVariable });
}
