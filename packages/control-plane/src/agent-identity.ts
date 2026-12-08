/**
 * Read and reconcile an agent's cloud IAM identity over REST and MCP
 * (KPF F6, #607; DESIGN_AUTHORITY.md §6.3.1 E5/E6, §6.3.2 S1, §6.10 E3, §6.11 K5.7, §6.17 CL6/CL11).
 *
 *   GET  /api/v1/registry/agents/:id/identity            provider-neutral identity & drift check (agents.read)
 *   POST /api/v1/registry/agents/:id/identity/reconcile  reconcile drift & revoke direct model grants (registry.deploy)
 */
import http from 'node:http';
import { payloadHash } from '@beercanlabs/factory-ledger';
import { effectiveMindPrefix, MindPrefixRefusedError, ownMindPrefix } from '@beercanlabs/factory-property-manager';
import { json, readJson, requirePrivilege, type FactoryState } from './app.js';

const READ_IDENTITY = /^\/api\/v1\/registry\/agents\/([^/]+)\/identity$/;
const RECONCILE_IDENTITY = /^\/api\/v1\/registry\/agents\/([^/]+)\/identity\/reconcile$/;

function resolveOwnPrefix(state: FactoryState, agent: { id: string; memoryPrefix?: string }): {
  prefix: string;
  validOwnPrefix: boolean;
  refusal?: string;
} {
  const effective = effectiveMindPrefix(agent);
  try {
    return { prefix: ownMindPrefix(state.agents.values(), agent), validOwnPrefix: true };
  } catch (err) {
    return {
      prefix: effective,
      validOwnPrefix: false,
      refusal: err instanceof MindPrefixRefusedError ? err.message : 'mind prefix refused',
    };
  }
}

/** Handles `GET /api/v1/registry/agents/:id/identity` and `POST /api/v1/registry/agents/:id/identity/reconcile`. */
export async function handleAgentIdentity(
  state: FactoryState,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  path: string,
): Promise<boolean> {
  const readMatch = path.match(READ_IDENTITY);
  if (readMatch && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'agents.read'))) return true;
    const agentId = decodeURIComponent(readMatch[1]);
    const agent = state.agents.get(agentId);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return true;
    }
    const readIdentity = state.deployProvider?.readIdentity;
    if (!readIdentity) {
      json(res, 501, { error: 'identity_unsupported' });
      return true;
    }
    const { prefix, validOwnPrefix, refusal } = resolveOwnPrefix(state, agent);
    try {
      const status = await readIdentity.call(state.deployProvider!, agentId, validOwnPrefix ? { memoryPrefix: prefix } : undefined);
      const detail = [status.detail, refusal].filter(Boolean).join('; ') || undefined;
      json(res, 200, {
        identity: status.identity,
        exists: Boolean(status.exists),
        boundaryAttached: Boolean(status.boundaryAttached),
        expectedPolicyMatches: Boolean(status.expectedPolicyMatches && validOwnPrefix),
        ...(status.directModelPolicies?.length ? { directModelPolicies: status.directModelPolicies } : {}),
        ...(detail ? { detail } : {}),
      });
    } catch {
      // Never echo raw provider errors: they can expose account IDs or IAM ARNs.
      json(res, 502, { error: 'identity_unavailable' });
    }
    return true;
  }

  const reconcileMatch = path.match(RECONCILE_IDENTITY);
  if (!reconcileMatch || req.method !== 'POST') return false;
  const principal = await requirePrivilege(req, res, state, 'registry.deploy');
  if (!principal) return true;

  const agentId = decodeURIComponent(reconcileMatch[1]);
  const agent = state.agents.get(agentId);
  if (!agent) {
    json(res, 404, { error: 'not_found' });
    return true;
  }
  const reconcileIdentity = state.deployProvider?.reconcileIdentity;
  if (!reconcileIdentity) {
    json(res, 501, { error: 'identity_unsupported' });
    return true;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJson(req);
  } catch {
    json(res, 400, { error: 'invalid_json' });
    return true;
  }
  if (body.narrow !== undefined && typeof body.narrow !== 'boolean') {
    json(res, 400, { error: 'invalid_request', message: 'narrow must be a boolean' });
    return true;
  }

  const requestedNarrow = body.narrow ?? true;
  const { prefix, validOwnPrefix, refusal } = resolveOwnPrefix(state, agent);
  // GAP-263: never narrow an agent's mind grant onto an invalid or shared prefix, even on manual reconcile.
  const narrow = requestedNarrow && validOwnPrefix;

  let result: { role?: string; outcome: 'updated' | 'no-role' | 'mismatch' | 'not-narrowed'; revoked: string[]; detail?: string };
  try {
    result = await reconcileIdentity.call(state.deployProvider!, agentId, { memoryPrefix: prefix, narrow });
  } catch {
    json(res, 502, { error: 'identity_reconcile_failed' });
    return true;
  }

  const detail = result.detail ?? (!validOwnPrefix && requestedNarrow ? `${refusal}; mind grant left unchanged` : undefined);
  const responseBody = {
    ...(result.role ? { role: result.role } : {}),
    outcome: result.outcome,
    revoked: result.revoked,
    ...(detail ? { detail } : {}),
  };

  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId,
    type: 'action',
    action: 'AGENT_IDENTITY_RECONCILED',
    actor: principal.actor,
    payloadSha256: payloadHash(responseBody),
  });

  json(res, 200, responseBody);
  return true;
}
