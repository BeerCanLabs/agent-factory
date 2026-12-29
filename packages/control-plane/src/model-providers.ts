/**
 * Connected model providers: list, edit a provider's models, and remove a provider (#852, GAP-564).
 *
 * Existing DELETE /api/v1/models/:model and DELETE /api/v1/subscriptions/:id keep today's behaviour.
 * These routes are admin-only (`models.manage`). Removal asks for a replacement model for every affected
 * agent, refuses to leave an agent without a working model, and puts the catalog and policies back if a
 * later step fails.
 */
import type http from 'node:http';
import { catalogCapabilities } from '@beercanlabs/factory-executive';
import type { SecretProvider } from '@beercanlabs/factory-secrets-bind';
import type { AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';
import type { SubagentRecord } from '@beercanlabs/factory-registrar';
import { AI_PROVIDER_TEMPLATES, platformCredentialName } from '@beercanlabs/factory-contract';
import {
  activePersonalOwnerOf,
  admitModel,
  defaultModelOf,
  json,
  readJson,
  requirePrivilege,
  retireCatalogModel,
  syncModelCatalogFromStore,
  vendorTarget,
  type FactoryState,
} from './app.js';
import { modelAccessOf } from './model-access.js';
import { subagentsOf } from './subagents.js';
import { SubagentStore } from '@beercanlabs/factory-registrar';
import { recordConfig } from './config-store.js';
import { invalidateSecret } from './app-setup-providers.js';
import { ModelCatalogError, type StagedModel, type StoredModel } from './models.js';
import {
  evictCachedSubscriptionView,
  getSubscriptions,
} from './subscriptions.js';
import { getSubscriptionCaps } from './subscription-caps.js';
import { getSubscriptionWindows } from './subscription-windows.js';

export type ConnectedProviderKind = 'api-key' | 'subscription' | 'cloud';

export type ConnectedProvider = {
  id: string;
  name: string;
  kind: ConnectedProviderKind;
  vendorId?: string;
  connection?: string;
  modelCount: number;
  models: string[];
  suppliesDefault: boolean;
  credential?: string;
};

export type AffectedAgent = {
  agentId: string;
  models: string[];
  replacements: string[];
  helper?: boolean;
};

const CLOUD_PROVIDERS = new Set(['bedrock-converse', 'bedrock', 'vertex', 'vertex-ai', 'vertex-gemini', 'vertex-anthropic']);

type CatalogSnap = ReturnType<NonNullable<FactoryState['modelStore']>['snapshot']>;

function providerKeyOf(m: StoredModel): { id: string; name: string; kind: ConnectedProviderKind; vendorId?: string; connection?: string } {
  if (m.credentialMode === 'subscription' && m.connection) {
    return {
      id: `subscription:${m.connection}`,
      name: m.connection,
      kind: 'subscription',
      connection: m.connection,
      vendorId: m.vendorId ?? m.templateId ?? m.provider,
    };
  }
  const cloudId = [m.provider, m.vendorId].find((id) => id && CLOUD_PROVIDERS.has(id));
  if (cloudId) {
    return { id: `cloud:${cloudId}`, name: cloudId, kind: 'cloud', vendorId: cloudId };
  }
  const vendorId = (m.vendorId || m.provider || 'other').trim();
  return {
    id: `vendor:${vendorId}`,
    name: vendorId,
    kind: 'api-key',
    vendorId,
  };
}

function modelsOf(state: FactoryState, providerId: string): StoredModel[] {
  return (state.modelStore?.listOffered() ?? []).filter((m) => {
    if (m.credentialMode === 'subscription' && m.scope === 'personal') return false;
    return providerKeyOf(m).id === providerId;
  });
}

function stagedOf(state: FactoryState, provider: ConnectedProvider): StagedModel[] {
  const staged = state.modelStore?.listStaged() ?? [];
  if (provider.kind === 'subscription') return [];
  const vendor = provider.vendorId ?? provider.name;
  return staged.filter((s) => s.vendorId === vendor);
}

function policyUses(policy: AgentPolicy | undefined, names: Set<string>, defaultModel: string | undefined): string[] {
  if (!policy) {
    return defaultModel && names.has(defaultModel) ? [defaultModel] : [];
  }
  const used = new Set<string>();
  for (const m of policy.models ?? []) if (names.has(m)) used.add(m);
  for (const m of [policy.currentModel, policy.primaryModel, policy.secondaryModel]) {
    if (m && names.has(m)) used.add(m);
  }
  for (const m of Object.values(policy.modelsByWork ?? {})) {
    if (m && names.has(m)) used.add(m);
  }
  if ((!policy.models || policy.models.length === 0) && defaultModel && names.has(defaultModel)) used.add(defaultModel);
  return [...used];
}

export function affectedAgentsForModels(state: FactoryState, modelNames: readonly string[]): AffectedAgent[] {
  const names = new Set(modelNames);
  const def = defaultModelOf(state);
  const out: AffectedAgent[] = [];
  const seen = new Set<string>();
  for (const agentId of state.policies.ids()) {
    if (agentId.startsWith('__')) continue;
    const used = policyUses(state.policies.get(agentId), names, def);
    if (used.length === 0) continue;
    seen.add(agentId);
    out.push({ agentId, models: used, replacements: [] });
  }
  for (const agent of state.agents.values()) {
    if (seen.has(agent.id) || agent.retiredAt) continue;
    const used = policyUses(state.policies.get(agent.id), names, def);
    if (agent.model && names.has(agent.model) && !used.includes(agent.model)) used.push(agent.model);
    for (const m of agent.approvedModels ?? []) if (names.has(m) && !used.includes(m)) used.push(m);
    if (used.length === 0) continue;
    out.push({ agentId: agent.id, models: used, replacements: [] });
  }
  for (const helper of subagentsOf(state).values()) {
    const used = (helper.approvedModels ?? []).filter((m) => names.has(m));
    if (used.length === 0) continue;
    out.push({ agentId: helper.id, models: used, replacements: [], helper: true });
  }
  return out.sort((a, b) => a.agentId.localeCompare(b.agentId));
}

function agentMayUse(state: FactoryState, agentId: string, modelName: string, helper = false): boolean {
  const entry = state.modelStore?.getOffered(modelName);
  if (!entry) return false;
  if (entry.credentialMode === 'subscription' && entry.scope === 'personal') {
    if (helper) return false;
    return Boolean(entry.ownerPrincipalId && activePersonalOwnerOf(state, agentId) === entry.ownerPrincipalId);
  }
  if (entry.restricted && !modelAccessOf(state).has(agentId, modelName)) return false;
  return true;
}

function replacementsFor(state: FactoryState, agentId: string, removing: Set<string>, helper = false): string[] {
  return (state.modelStore?.listOffered() ?? [])
    .filter((m) => !removing.has(m.name) && agentMayUse(state, agentId, m.name, helper))
    .map((m) => m.name);
}

function withReplacements(state: FactoryState, affected: AffectedAgent[], removing: Set<string>): AffectedAgent[] {
  return affected.map((row) => ({ ...row, replacements: replacementsFor(state, row.agentId, removing, row.helper) }));
}

function remainingNames(state: FactoryState, removing: Set<string>): Set<string> {
  return new Set((state.modelStore?.listOffered() ?? []).map((m) => m.name).filter((n) => !removing.has(n)));
}

function parseReplacements(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [agentId, model] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof model === 'string' && model.trim()) out[agentId] = model.trim();
  }
  return out;
}

function reassignPolicy(policy: AgentPolicy, removing: Set<string>, replacement: string): AgentPolicy {
  const next: AgentPolicy = structuredClone(policy);
  const kept = (next.models ?? []).filter((m) => !removing.has(m));
  if (!kept.includes(replacement)) kept.push(replacement);
  next.models = kept;
  if (!next.currentModel || removing.has(next.currentModel)) next.currentModel = replacement;
  if (!next.primaryModel || removing.has(next.primaryModel)) next.primaryModel = replacement;
  if (next.secondaryModel && removing.has(next.secondaryModel)) {
    if (replacement === next.primaryModel || replacement === next.currentModel) delete next.secondaryModel;
    else next.secondaryModel = replacement;
  }
  if (next.modelsByWork) {
    const work = { ...next.modelsByWork };
    for (const [kind, model] of Object.entries(work)) {
      if (model && removing.has(model)) work[kind as keyof typeof work] = replacement;
    }
    next.modelsByWork = work;
  }
  return next;
}

function snapshotHelpers(state: FactoryState): Map<string, SubagentRecord> {
  const snap = new Map<string, SubagentRecord>();
  for (const [id, rec] of subagentsOf(state)) snap.set(id, structuredClone(rec));
  return snap;
}

function restoreHelpers(state: FactoryState, snap: Map<string, SubagentRecord>): void {
  const map = subagentsOf(state);
  const store = new SubagentStore(state.registryDir, () => {});
  for (const [id, rec] of snap) {
    map.set(id, structuredClone(rec));
    store.save(rec);
  }
}

function snapshotPolicies(state: FactoryState): Map<string, AgentPolicy> {
  const snap = new Map<string, AgentPolicy>();
  for (const id of state.policies.ids()) snap.set(id, structuredClone(state.policies.get(id)));
  return snap;
}

function restorePolicies(state: FactoryState, snap: Map<string, AgentPolicy>): void {
  for (const [id, policy] of snap) state.policies.set(id, structuredClone(policy));
}

function snapshotAgents(state: FactoryState): Map<string, { model?: string; approvedModels?: string[] }> {
  const snap = new Map<string, { model?: string; approvedModels?: string[] }>();
  for (const agent of state.agents.values()) {
    snap.set(agent.id, { model: agent.model, approvedModels: agent.approvedModels ? [...agent.approvedModels] : undefined });
  }
  return snap;
}

function restoreAgents(state: FactoryState, snap: Map<string, { model?: string; approvedModels?: string[] }>): void {
  for (const [id, row] of snap) {
    const agent = state.agents.get(id);
    if (!agent) continue;
    if (row.model !== undefined) agent.model = row.model;
    if (row.approvedModels) agent.approvedModels = [...row.approvedModels];
  }
}

async function applyReplacements(
  state: FactoryState,
  affected: AffectedAgent[],
  replacements: Record<string, string>,
  remaining: Set<string>,
  removing: Set<string>,
  actor: string,
): Promise<void> {
  for (const row of affected) {
    const replacement = replacements[row.agentId];
    if (!replacement) {
      throw new ModelCatalogError(409, 'replacement_required', `Pick a replacement model for ${row.agentId} before removing this.`);
    }
    if (!remaining.has(replacement) || removing.has(replacement) || !agentMayUse(state, row.agentId, replacement, row.helper)) {
      throw new ModelCatalogError(409, 'replacement_unavailable', `${replacement} is not a model ${row.agentId} can use.`);
    }
    if (row.helper) {
      const helper = subagentsOf(state).get(row.agentId);
      if (!helper) continue;
      const kept = (helper.approvedModels ?? []).filter((m) => !removing.has(m));
      if (!kept.includes(replacement)) kept.push(replacement);
      const next = { ...helper, approvedModels: kept };
      subagentsOf(state).set(helper.id, next);
      new SubagentStore(state.registryDir, () => {}).save(next);
      continue;
    }
    const current = state.policies.get(row.agentId) ?? { routes: [] };
    state.policies.set(row.agentId, reassignPolicy(current, removing, replacement));
    const agent = state.agents.get(row.agentId);
    if (agent) {
      const approved = (agent.approvedModels ?? []).filter((m) => !removing.has(m));
      if (!approved.includes(replacement)) approved.push(replacement);
      agent.approvedModels = approved;
      if (agent.model && removing.has(agent.model)) agent.model = replacement;
    }
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: row.agentId,
      type: 'action',
      action: 'POLICY_UPDATED',
      actor,
    });
    await recordConfig(state, row.agentId, { actor, reason: `model replaced with ${replacement}` });
  }
}

async function holderOf(secretName: string, providers: SecretProvider[]): Promise<SecretProvider | undefined> {
  for (const p of providers) {
    try {
      if (p.has ? await p.has(secretName) : (await p.get(secretName)) !== undefined) return p;
    } catch {
      // try the next backend
    }
  }
  return undefined;
}

/** The model key this vendor is allowed to use. A catalog row naming any other secret is not enough to delete it. */
function knownModelProviderKey(state: FactoryState, vendorId: string | undefined, secretName: string): boolean {
  if (!vendorId) return false;
  const target = vendorTarget(state, vendorId);
  const expected = 'error' in target
    ? (AI_PROVIDER_TEMPLATES[vendorId]?.heldSecret || platformCredentialName(vendorId))
    : target.secretName;
  if (!expected || secretName !== expected) return false;
  for (const sys of state.systems?.list() ?? []) {
    const used = sys.activeDefinition?.credential?.secret;
    if (sys.kind !== 'ai-provider' && used === secretName) return false;
  }
  return true;
}

async function cleanupCredential(
  state: FactoryState,
  secretName: string | undefined,
  cloud: boolean,
  vendorId: string | undefined,
): Promise<'deleted' | 'none' | 'kept'> {
  if (!secretName || cloud) return secretName && cloud ? 'kept' : 'none';
  if (!knownModelProviderKey(state, vendorId, secretName)) return 'kept';
  const stillUsed = (state.modelStore?.listOffered() ?? []).some((m) => m.secret === secretName);
  if (stillUsed) return 'kept';
  const holder = await holderOf(secretName, state.providers);
  if (!holder) {
    invalidateSecret(state, secretName);
    return 'none';
  }
  if (typeof holder.delete !== 'function') return 'kept';
  try {
    await holder.delete(secretName);
  } catch {
    // The store refused, or the key is managed by the deployment. Removal still completes.
    return 'kept';
  }
  invalidateSecret(state, secretName);
  return 'deleted';
}

export async function listConnectedProviders(state: FactoryState): Promise<ConnectedProvider[]> {
  const def = defaultModelOf(state);
  const groups = new Map<string, ConnectedProvider>();
  for (const m of state.modelStore?.listOffered() ?? []) {
    if (m.credentialMode === 'subscription' && m.scope === 'personal') continue;
    const key = providerKeyOf(m);
    const existing = groups.get(key.id);
    if (existing) {
      existing.models.push(m.name);
      existing.modelCount += 1;
      if (m.name === def) existing.suppliesDefault = true;
      if (!existing.credential && m.secret) existing.credential = m.secret;
    } else {
      groups.set(key.id, {
        id: key.id,
        name: key.name,
        kind: key.kind,
        ...(key.vendorId ? { vendorId: key.vendorId } : {}),
        ...(key.connection ? { connection: key.connection } : {}),
        modelCount: 1,
        models: [m.name],
        suppliesDefault: m.name === def,
        ...(m.secret ? { credential: m.secret } : {}),
      });
    }
  }
  try {
    const connections = await getSubscriptions(state).list({ scope: 'factory' });
    for (const c of connections) {
      const id = `subscription:${c.id}`;
      const existing = groups.get(id);
      if (existing) existing.name = c.name;
      else {
        groups.set(id, {
          id,
          name: c.name,
          kind: 'subscription',
          vendorId: c.provider,
          connection: c.id,
          modelCount: 0,
          models: [],
          suppliesDefault: false,
        });
      }
    }
  } catch {
    // Listing connections is best-effort; catalog models still name their providers.
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

async function resolveProvider(state: FactoryState, providerId: string): Promise<ConnectedProvider | undefined> {
  return (await listConnectedProviders(state)).find((p) => p.id === providerId);
}

function offeredReplacements(state: FactoryState, removing: Set<string>, agentId?: string, helper = false) {
  return (state.modelStore?.listOffered() ?? [])
    .filter((m) => !removing.has(m.name) && (agentId ? agentMayUse(state, agentId, m.name, helper) : !(m.credentialMode === 'subscription' && m.scope === 'personal')))
    .map((m) => state.modelStore!.enrich(m));
}

export async function previewProvider(state: FactoryState, providerId: string) {
  const provider = await resolveProvider(state, providerId);
  if (!provider) throw new ModelCatalogError(404, 'unknown_provider', `No connected provider "${providerId}".`);
  const models = modelsOf(state, providerId).map((m) => state.modelStore!.enrich(m));
  const removing = new Set(models.map((m) => m.name));
  return {
    provider,
    models,
    offered: stagedOf(state, provider).map((s) => ({
      ...s,
      capabilities: catalogCapabilities(s.rawId),
    })),
    affectedAgents: withReplacements(state, affectedAgentsForModels(state, [...removing]), removing),
    suppliesDefault: provider.suppliesDefault,
    replacements: offeredReplacements(state, removing),
    default: defaultModelOf(state) ?? null,
  };
}

async function retireNamedModels(state: FactoryState, names: string[], actor: string): Promise<string[]> {
  const retired: string[] = [];
  for (const name of names) {
    const out = await retireCatalogModel(state, name, actor);
    if (out.retired) retired.push(name);
  }
  return retired;
}

export async function removeModelsFromProvider(
  state: FactoryState,
  providerId: string,
  names: string[],
  replacements: Record<string, string>,
  newDefault: string | undefined,
  actor: string,
) {
  if (!state.modelStore) throw new ModelCatalogError(500, 'model_store_not_configured', 'The model list is not available.');
  const provider = await resolveProvider(state, providerId);
  if (!provider) throw new ModelCatalogError(404, 'unknown_provider', `No connected provider "${providerId}".`);
  const owned = new Set(modelsOf(state, providerId).map((m) => m.name));
  const removing = [...new Set(names)];
  if (removing.length === 0) throw new ModelCatalogError(400, 'invalid_request', 'Name at least one model to take out.');
  for (const name of removing) {
    if (!owned.has(name)) throw new ModelCatalogError(400, 'model_not_on_provider', `${name} is not a model of this provider.`);
  }
  const removingSet = new Set(removing);
  const def = defaultModelOf(state);
  if (def && removingSet.has(def)) {
    if (!newDefault) throw new ModelCatalogError(409, 'new_default_required', 'This provider supplies the default model. Pick a new default first.');
    if (removingSet.has(newDefault) || !state.modelStore.getOffered(newDefault)) {
      throw new ModelCatalogError(409, 'new_default_required', 'The new default must be a model that will still be offered.');
    }
  }
  const remaining = remainingNames(state, removingSet);
  const affected = affectedAgentsForModels(state, removing);
  const catalogSnap: CatalogSnap = state.modelStore.snapshot();
  const policySnap = snapshotPolicies(state);
  const helperSnap = snapshotHelpers(state);
  const agentSnap = snapshotAgents(state);
  const previousDefault = state.defaultModel;
  try {
    await applyReplacements(state, affected, replacements, remaining, removingSet, actor);
    if (def && removingSet.has(def) && newDefault) {
      state.modelStore.setDefault(newDefault, actor);
      state.defaultModel = newDefault;
    }
    const retired = await retireNamedModels(state, removing, actor);
    syncModelCatalogFromStore(state);
    return { ok: true as const, retired, affectedAgents: affected.map((a) => a.agentId), default: defaultModelOf(state) ?? null };
  } catch (err) {
    state.modelStore.restore(catalogSnap);
    restorePolicies(state, policySnap);
    restoreHelpers(state, helperSnap);
    restoreAgents(state, agentSnap);
    state.defaultModel = previousDefault;
    syncModelCatalogFromStore(state);
    throw err;
  }
}

export async function addModelsToProvider(
  state: FactoryState,
  providerId: string,
  add: Array<{ name?: string; id?: string; price?: { inputPerMTok: number; outputPerMTok: number } }>,
  actor: string,
) {
  const provider = await resolveProvider(state, providerId);
  if (!provider) throw new ModelCatalogError(404, 'unknown_provider', `No connected provider "${providerId}".`);
  if (provider.kind === 'subscription') {
    throw new ModelCatalogError(400, 'subscription_add', 'Add a subscription model from the subscription connection.');
  }
  const admitted: StoredModel[] = [];
  for (const item of add) {
    const name = (item.name || item.id || '').trim();
    const id = (item.id || item.name || '').trim();
    if (!name || !id) throw new ModelCatalogError(400, 'invalid_request', 'Each added model needs a name and id.');
    const out = admitModel(
      state,
      {
        name,
        id,
        vendorId: provider.vendorId,
        provider: provider.vendorId,
        price: item.price,
      },
      actor,
    );
    if (!out.ok) throw new ModelCatalogError(out.status, out.error, out.message ?? out.error);
    admitted.push(out.model);
  }
  return { ok: true as const, admitted };
}

export async function removeProvider(
  state: FactoryState,
  providerId: string,
  replacements: Record<string, string>,
  newDefault: string | undefined,
  actor: string,
) {
  if (!state.modelStore) throw new ModelCatalogError(500, 'model_store_not_configured', 'The model list is not available.');
  const provider = await resolveProvider(state, providerId);
  if (!provider) throw new ModelCatalogError(404, 'unknown_provider', `No connected provider "${providerId}".`);
  const models = modelsOf(state, providerId);
  const removing = models.map((m) => m.name);
  const removingSet = new Set(removing);
  const def = defaultModelOf(state);
  if (def && removingSet.has(def)) {
    if (!newDefault) throw new ModelCatalogError(409, 'new_default_required', 'This provider supplies the default model. Pick a new default first.');
    if (removingSet.has(newDefault) || !state.modelStore.getOffered(newDefault)) {
      throw new ModelCatalogError(409, 'new_default_required', 'The new default must be a model that will still be offered.');
    }
  }
  const remaining = remainingNames(state, removingSet);
  if (remaining.size === 0 && removing.length > 0) {
    throw new ModelCatalogError(409, 'replacement_unavailable', 'Keep at least one model from another provider so agents still have a working model.');
  }
  const affected = affectedAgentsForModels(state, removing);
  const catalogSnap = state.modelStore.snapshot();
  const policySnap = snapshotPolicies(state);
  const helperSnap = snapshotHelpers(state);
  const agentSnap = snapshotAgents(state);
  const previousDefault = state.defaultModel;
  const secrets = [...new Set(models.map((m) => m.secret).filter((s): s is string => Boolean(s)))];
  let irreversible = false;
  try {
    await applyReplacements(state, affected, replacements, remaining, removingSet, actor);
    if (def && removingSet.has(def) && newDefault) {
      state.modelStore.setDefault(newDefault, actor);
      state.defaultModel = newDefault;
    }
    const retired = await retireNamedModels(state, removing, actor);
    // A subscription shares a vendor name with API models; clearing staged rows would drop those API offers.
    if (provider.kind !== 'subscription' && provider.vendorId) state.modelStore.clearStagedForVendor(provider.vendorId);
    const credentialCleanup: Record<string, string> = {};
    const keptKeys: string[] = [];
    for (const secret of secrets) {
      const result = await cleanupCredential(state, secret, provider.kind === 'cloud', provider.vendorId);
      credentialCleanup[secret] = result;
      if (result === 'deleted') irreversible = true;
      if (result === 'kept') keptKeys.push(secret);
    }
    let disconnected = false;
    if (provider.kind === 'subscription' && provider.connection) {
      const km = getSubscriptions(state);
      const r = await km.disconnect(provider.connection, actor, async () => 0);
      if (!r.ok) throw new ModelCatalogError(404, r.error, r.message);
      irreversible = true;
      getSubscriptionWindows(state).close(r.connection.id, 'disconnect');
      getSubscriptionCaps(state).closeConnection(r.connection.id, 'disconnect');
      evictCachedSubscriptionView(state, r.connection.id);
      disconnected = true;
    }
    syncModelCatalogFromStore(state);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: 'platform',
      type: 'action',
      action: 'PROVIDER_REMOVED',
      actor,
      provider: provider.vendorId ?? provider.name,
      ...(provider.connection ? { connection: provider.connection } : {}),
      models: retired,
      ...(secrets[0] ? { credential: secrets[0] } : {}),
    });
    return {
      ok: true as const,
      provider: provider.id,
      retired,
      affectedAgents: affected.map((a) => a.agentId),
      replacements,
      default: defaultModelOf(state) ?? null,
      disconnected,
      credentialCleanup,
      ...(keptKeys.length ? { keyLeftInPlace: keptKeys, message: `The stored key ${keptKeys.join(', ')} was left in place.` } : {}),
    };
  } catch (err) {
    if (!irreversible) {
      state.modelStore.restore(catalogSnap);
      restorePolicies(state, policySnap);
      restoreHelpers(state, helperSnap);
      restoreAgents(state, agentSnap);
      state.defaultModel = previousDefault;
      syncModelCatalogFromStore(state);
    }
    throw err;
  }
}

function fail(res: http.ServerResponse, err: unknown): void {
  if (err instanceof ModelCatalogError) {
    json(res, err.status, { error: err.code, message: err.message });
    return;
  }
  json(res, 400, { error: 'invalid_request', message: err instanceof Error ? err.message : 'invalid_request' });
}

export async function handleModelProviderRoutes(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path === '/api/v1/models/providers' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'models.read'))) return true;
    json(res, 200, { providers: await listConnectedProviders(state) });
    return true;
  }

  const one = path.match(/^\/api\/v1\/models\/providers\/([^/]+)$/);
  if (one && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'models.manage'))) return true;
    try {
      json(res, 200, await previewProvider(state, decodeURIComponent(one[1])));
    } catch (err) {
      fail(res, err);
    }
    return true;
  }
  if (one && req.method === 'DELETE') {
    const principal = await requirePrivilege(req, res, state, 'models.manage');
    if (!principal) return true;
    const body = await readJson(req);
    try {
      const out = await removeProvider(
        state,
        decodeURIComponent(one[1]),
        parseReplacements(body.replacements),
        typeof body.newDefault === 'string' ? body.newDefault : undefined,
        principal.actor,
      );
      json(res, 200, out);
    } catch (err) {
      fail(res, err);
    }
    return true;
  }

  const edit = path.match(/^\/api\/v1\/models\/providers\/([^/]+)\/models$/);
  if (edit && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'models.manage');
    if (!principal) return true;
    const body = await readJson(req);
    const providerId = decodeURIComponent(edit[1]);
    const catalogSnap = state.modelStore?.snapshot();
    const policySnap = snapshotPolicies(state);
    const helperSnap = snapshotHelpers(state);
    const agentSnap = snapshotAgents(state);
    const previousDefault = state.defaultModel;
    try {
      const added = Array.isArray(body.add) ? await addModelsToProvider(state, providerId, body.add as Array<{ name?: string; id?: string; price?: { inputPerMTok: number; outputPerMTok: number } }>, principal.actor) : { admitted: [] };
      let removed: Awaited<ReturnType<typeof removeModelsFromProvider>> | undefined;
      if (Array.isArray(body.remove) && body.remove.length > 0) {
        const names = body.remove.map((row: unknown) => (typeof row === 'string' ? row : typeof (row as { name?: string })?.name === 'string' ? (row as { name: string }).name : '')).filter(Boolean);
        removed = await removeModelsFromProvider(
          state,
          providerId,
          names,
          parseReplacements(body.replacements),
          typeof body.newDefault === 'string' ? body.newDefault : undefined,
          principal.actor,
        );
      }
      json(res, 200, { ok: true, admitted: added.admitted, ...(removed ? { retired: removed.retired, affectedAgents: removed.affectedAgents, default: removed.default } : {}) });
    } catch (err) {
      if (catalogSnap && state.modelStore) state.modelStore.restore(catalogSnap);
      restorePolicies(state, policySnap);
      restoreHelpers(state, helperSnap);
      restoreAgents(state, agentSnap);
      state.defaultModel = previousDefault;
      syncModelCatalogFromStore(state);
      fail(res, err);
    }
    return true;
  }

  const previewRemove = path.match(/^\/api\/v1\/models\/([^/]+)\/retire-preview$/);
  if (previewRemove && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'models.manage'))) return true;
    const name = decodeURIComponent(previewRemove[1]);
    if (!state.modelStore?.getOffered(name)) {
      json(res, 404, { error: 'not_found' });
      return true;
    }
    const removing = new Set([name]);
    json(res, 200, {
      model: name,
      affectedAgents: withReplacements(state, affectedAgentsForModels(state, [name]), removing),
      suppliesDefault: defaultModelOf(state) === name,
      replacements: offeredReplacements(state, removing),
      default: defaultModelOf(state) ?? null,
    });
    return true;
  }

  return false;
}
