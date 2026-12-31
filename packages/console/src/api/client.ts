import type {
  AddonSetup,
  AgentCredentials,
  AgentPolicy,
  AgentRecord,
  ApprovalItem,
  FactoryMetrics,
  FactoryRole,
  IdentityLink,
  IdentityProvider,
  LedgerEvent,
  OfferedModel,
  ModelProbeRead,
  OutstandingCredentials,
  AgentRolesInfo,
  AgentSkills,
  SkillAdopter,
  SkillSummary,
  SkillVersion,
  SystemDefinition,
  SystemSummary,
  SystemTemplateView,
  SystemFromTemplateRequest,
  ConnectorPackageView,
  ConnectorAddResult,
  Team,
  TeamCapacity,
  TriageIncident,
  StoredModel,
  StagedModel,
  ModelsCatalogResponse,
  ConnectedProvider,
  ProviderPreview,
  ScanModelsResponse,
  CloudProviderInfo,
  CloudScanResponse,
  AdmitModelRequest,
  AgentModelsState,
  AgentModelAccess,
  ModelAccessGrant,
  SetAgentModelsInput,
  DefaultSkillEntry,
  DefaultSkillsResponse,
  SubscriptionScope,
  SubscriptionsListResponse,
  SubscriptionSignInStart,
  SubscriptionSignInPollResponse,
  SubscriptionConnectionView,
  SubscriptionDiscoveryMeta,
  SubscriptionDiscoveredModel,
  SubscriptionSpendReport,
  WorkSpendReport,
  UnreadDmsSummary,
  ConsoleReplyCause,
  ConsoleRepliesResponse,
  UndeclaredAction,
  AgentActionGrants,
} from './types.js';

import type { ChannelKind, ChannelRow } from '../views/channels-model.js';

const API_BASE = '/api/v1';

/** Pseudo-agent id for the platform credentials page (never a real agent id: agent ids are lowercase). */
export const PLATFORM_CREDENTIALS = '__platform__';

/** E6-S4: one of the signed-in person's own links, as `GET /me/identities` lists it. */
export interface MyIdentity {
  provider: IdentityProvider;
  id: string;
  name?: string;
  built_in?: boolean;
  linkedAt: string;
}

/** A failed call: the HTTP status and the control plane's JSON body (reasons, agents, ...), when it sent one. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: Record<string, any> | null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Where a 401 from the console BFF (#597) says to start sign-in again.
 * Only a same-origin path is accepted. Anything else is ignored.
 */
export function signInRedirect(status: number, header: string | null): string | undefined {
  if (status !== 401 || !header || !header.startsWith('/') || header.startsWith('//')) return undefined;
  return header;
}

/**
 * Sign out (#427): end the factory session (the server clears the HttpOnly cookie and ledgers SIGN_OUT), then go to
 * /login. When `FACTORY_CONSOLE_BEARER=1`, the console server revokes the refresh family at `/revoke` before that
 * returns; the browser still never sees an access or refresh token. Navigates even if the call fails, so the button
 * never strands anyone on a page.
 */
export async function signOut(go: (url: string) => void = (u) => window.location.assign(u)): Promise<void> {
  try {
    await fetch(`${API_BASE}/auth/logout`, { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' } });
  } catch {
    // fall through to /login
  }
  go('/login');
}

/** E5-S10: the one-action admit route. The admitted agent's id is its first segment (kept neutral: only this line names it). */
const ADMIT_ROUTE = '/factory-manager/admit';
export const ADMITTED_AGENT_ID = ADMIT_ROUTE.split('/')[1];

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set('Accept', 'application/json');
  // S9: an admin's Act-As choice rides every call; the factory checks and ledgers it (D10, D30).
  const actAs = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('factory.actAs') : null;
  if (actAs && !headers.has('x-factory-act-as')) headers.set('x-factory-act-as', actAs);
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });
  const signIn = signInRedirect(res.status, res.headers.get('x-factory-sign-in'));
  if (signIn && typeof window !== 'undefined') window.location.assign(signIn);
  // D-5: reload whoami when grants moved (JWT hint) or a call was refused, including a session cookie that carries no grants_v.
  if (
    typeof window !== 'undefined' &&
    (res.headers.get('x-factory-grants-stale') === '1' || res.status === 403)
  ) {
    window.dispatchEvent(new Event('factory-grants-stale'));
  }

  if (!res.ok) {
    let errMessage = `HTTP ${res.status} ${res.statusText}`;
    let body: Record<string, any> | null = null;
    try {
      const errJson = await res.json();
      if (errJson && typeof errJson === 'object') body = errJson;
      if (errJson && errJson.error) errMessage = errJson.error;
    } catch {
      // ignore
    }
    throw new ApiError(errMessage, res.status, body);
  }

  return (await res.json()) as T;
}

export type AppSetupAction = { kind: 'secret'; path: string } | { kind: 'browser-post'; path: string; input?: string; postField: string } | { kind: 'list'; path: string; input: string };
export type AppSetupProvider = { id: string; title: string; configured: boolean; links?: Array<{ label: string; url: string }>; steps: Array<{ id: string; manual: boolean; text: string; action?: AppSetupAction }> };

/** #332: a helper definition as the registry returns it. */
export interface HelperDefinition {
  id: string;
  name?: string;
  description?: string;
  approvedModels?: string[];
}

export type PrincipalView = { id: string; displayName?: string; emails?: string[]; /** #1196: set when an admin retired the person. */ retiredAt?: string; retiredBy?: string };
export type GrantView = { id: string; subject: string; role: string; scope: { kind: string; id?: string }; state?: string; expiresAt?: string | null };
export type KeyView = { id: string; deviceFamily?: string; createdAt?: string; lastUsedAt?: string; revokedAt?: string | null };
export interface OAuthClientAdminView {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  firstParty: boolean;
  blocked: boolean;
  createdAt?: string;
}
export interface OAuthConsentView {
  clientId: string;
  clientName: string;
  scope: string;
  /** Plain-language scope lines from the authorization server. */
  scopes?: { id: string; label: string }[];
  origin?: string;
  /** First-party factory head (Console, Garrison, Web Chat, Connect). Not a third-party console. */
  firstParty?: boolean;
  blocked?: boolean;
  createdAt: string;
  updatedAt?: string;
  lastUsedAt?: string;
}
export type AuthLifetimes = {
  sessionIdleHours: number;
  sessionAbsoluteDays: number;
  refreshPeopleDays: number;
  refreshDeviceDays: number;
};
export type AccountSession = {
  sid: string;
  idp: string;
  createdAt: string;
  lastSeenAt: string;
  absoluteExpiresAt: string;
  idleExpiresAt: string;
  current: boolean;
};
export type RefreshFamily = {
  familyId: string;
  clientId: string;
  clientName: string;
  holder: 'person' | 'device';
  createdAt: string;
  expiresAt: string;
  generation: number;
};

export type ReadinessRead = {
  ready: boolean;
  rows: Array<{ id: string; label: string; status: 'green' | 'amber' | 'red'; detail: string; fix: string }>;
  unmet: Array<{ id: string; label: string; status: 'green' | 'amber' | 'red'; detail: string; fix: string }>;
  notDelivered: Array<{ id: string; label: string; status: 'not delivered'; waitsFor: string }>;
};

/** RT7: the always-ready switch as the factory reports it. */
export interface WarmSettings {
  alwaysWarm: boolean;
  warm: { supported: boolean; estMonthlyUsd: number; waiting: boolean; since?: string; retryAt?: string; secondsToFirstModelCall: { cold?: number; ready?: number } };
}

/** SK4: the ready pool as the factory reports it. */
export interface ReadyPoolView {
  enabled: boolean;
  size: number;
  maxSize: number;
  supported: boolean;
  waiting: number;
  starting: number;
  retryAt?: string;
  secondsToReady?: number;
  estMonthlyUsd: number;
  estMonthlyUsdPerContainer: number;
  secondsToFirstModelCall: { cold?: number; ready?: number };
}

export const factoryApi = {
  getReadyPool: () => request<ReadyPoolView>('/ready-pool'),
  setReadyPool: (change: { enabled?: boolean; size?: number }) => request<ReadyPoolView>('/ready-pool', { method: 'PUT', body: JSON.stringify(change) }),
  getWarmSettings: (id: string) => request<WarmSettings>(`/agents/${encodeURIComponent(id)}/settings`),
  setAlwaysWarm: (id: string, alwaysWarm: boolean) => request<WarmSettings>(`/agents/${encodeURIComponent(id)}/settings`, { method: 'PUT', body: JSON.stringify({ alwaysWarm }) }),
  // S9: people, grants and keys.
  listPrincipals: (opts?: { includeRetired?: boolean }) => request<{ principals: PrincipalView[] }>(opts?.includeRetired ? '/principals?includeRetired=true' : '/principals'),
  /** #1196: revokes every grant, session and key and hides the person. Refused 409 last_admin when no admin would remain. */
  retirePrincipal: (id: string) => request<{ principal: PrincipalView }>(`/principals/${encodeURIComponent(id)}/retire`, { method: 'POST' }),
  /** #1196: brings a retired person back with no roles. */
  restorePrincipal: (id: string) => request<{ principal: PrincipalView }>(`/principals/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
  /** #434: an admin (grants.manage) adds a person; the factory assigns the user:<id>. */
  createPrincipal: (displayName: string, email: string) => request<{ principal?: PrincipalView } & Partial<PrincipalView>>('/principals', { method: 'POST', body: JSON.stringify({ displayName: displayName.trim(), emails: [email.trim().toLowerCase()] }) }),
  renamePrincipal: (id: string, displayName: string) => request<{ principal: PrincipalView }>(`/principals/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ displayName: displayName.trim() }) }),
  /** #436: one confirmed action; ends grants, groups, sessions and CLI login tokens (API keys stay). */
  revokeAllAccess: (id: string) => request<{ revoked: { grants: string[]; groups: string[]; cliTokens: string[]; sessions: number } }>(`/principals/${encodeURIComponent(id)}/revoke-access`, { method: 'POST', body: JSON.stringify({ confirm: id }) }),
  addPrincipalEmail: (id: string, email: string) => request<unknown>(`/principals/${encodeURIComponent(id)}/emails`, { method: 'POST', body: JSON.stringify({ email }) }),
  listGrants: () => request<{ grants: GrantView[] }>('/grants'),
  createGrant: (subject: string, role: string, scope: GrantView['scope']) => request<unknown>('/grants', { method: 'POST', body: JSON.stringify({ subject, role, scope }) }),
  revokeGrant: (id: string) => request<unknown>(`/grants/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // #944: sign-in providers (admin). A new or changed provider goes live only after a test sign-in through it.
  getIdpConfig: () => request<{ providers: IdpProviderView[] }>('/setup/idp'),
  putIdpConfig: (providers: IdpProviderView[]) => request<{ providers: IdpProviderView[] }>('/setup/idp', { method: 'PUT', body: JSON.stringify({ providers }) }),
  getIdpTest: () => request<IdpTestState>('/setup/idp/test'),
  startIdpTest: (body: { provider: Omit<IdpProviderView, 'clientSecretRef'>; clientSecret?: string; returnOrigin?: string }) =>
    request<{ startUrl: string; expiresAt: string; testerEmail: string }>('/setup/idp/test', { method: 'POST', body: JSON.stringify(body) }),
  // E2-S3/E2-S4: identity-provider group to role mappings (admin; the server enforces).
  getGroupMappings: () => request<IdpGroupMappings>('/setup/idp/group-mappings'),
  putGroupMappings: (provider: string, mappings: GroupMapping[]) =>
    request<{ provider: string; mappings: GroupMapping[] }>(`/setup/idp/group-mappings/${encodeURIComponent(provider)}`, { method: 'PUT', body: JSON.stringify({ mappings }) }),
  cancelIdpTest: () => request<IdpTestState>('/setup/idp/test', { method: 'DELETE' }),
  listKeys: () => request<{ keys: KeyView[] }>('/keys'),
  issueKey: (deviceFamily: string) => request<{ key: KeyView; secret: string }>('/keys', { method: 'POST', body: JSON.stringify({ deviceFamily }) }),
  rotateKey: (id: string) => request<{ key: KeyView; secret: string }>(`/keys/${encodeURIComponent(id)}/rotate`, { method: 'POST' }),
  revokeKey: (id: string) => request<unknown>(`/keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listOAuthConsents: () => request<{ consents: OAuthConsentView[] }>('/oauth/consents'),
  revokeOAuthConsent: (clientId: string) => request<{ ok: boolean; revoked: boolean }>(`/oauth/consents/${encodeURIComponent(clientId)}`, { method: 'DELETE' }),
  listOAuthClients: () => request<{ clients: OAuthClientAdminView[] }>('/oauth/clients'),
  updateOAuthClient: (clientId: string, patch: { firstParty?: boolean; blocked?: boolean }) =>
    request<{ client: OAuthClientAdminView }>('/oauth/clients', {
      method: 'PATCH',
      body: JSON.stringify({ clientId, ...patch }),
    }),
  listAccountSessions: (owner?: string) => request<{ lifetimes: AuthLifetimes; sessions: AccountSession[] }>(`/account/sessions${owner ? `?owner=${encodeURIComponent(owner)}` : ''}`),
  revokeAccountSession: (sid: string, owner?: string) => request<{ ok: boolean; revoked: string }>(`/account/sessions/${encodeURIComponent(sid)}${owner ? `?owner=${encodeURIComponent(owner)}` : ''}`, { method: 'DELETE' }),
  listRefreshFamilies: (owner?: string) => request<{ lifetimes: AuthLifetimes; refreshFamilies: RefreshFamily[] }>(`/account/refresh-families${owner ? `?owner=${encodeURIComponent(owner)}` : ''}`),
  legacyCredentialUse: (options?: Pick<RequestInit, 'signal'>) => request<{ source: string; ledgerAction?: string; kinds: { id: string; label?: string; detail?: string; count?: number; ledgerSamples?: number; lastSeenAt?: string; recent?: { ts: string; actor?: string; path: string; keyId?: string; ledgered?: boolean }[] }[] }>('/auth/legacy-credentials', options),
  /** E11: which actions an agent may take at each connected service. */
  getActionGrants: (agentId: string) => request<AgentActionGrants>(`/agents/${encodeURIComponent(agentId)}/action-grants`),
  setActionGrants: (agentId: string, system: string, actions: Array<{ method: string; path: string; hold?: boolean }>) =>
    request<AgentActionGrants>(`/agents/${encodeURIComponent(agentId)}/action-grants`, { method: 'PUT', body: JSON.stringify({ system, actions }) }),
  /** E11: what agents tried at connected services that nobody approved, in the last `days` days (at most 7). */
  undeclaredActions: (agentId?: string) => request<{ days: number; actions: UndeclaredAction[] }>(`/egress/undeclared-actions${agentId ? `?agent=${encodeURIComponent(agentId)}` : ''}`),
  revokeRefreshFamily: (familyId: string, owner?: string) => request<{ ok: boolean; revoked: string }>(`/account/refresh-families/${encodeURIComponent(familyId)}${owner ? `?owner=${encodeURIComponent(owner)}` : ''}`, { method: 'DELETE' }),
  // Agent Registry & Lifecycle
  async listAgents(): Promise<AgentRecord[]> {
    const res = await request<AgentRecord[] | { agents: AgentRecord[] }>('/registry/agents');
    if (Array.isArray(res)) {
      return res;
    }
    return res.agents || [];
  },

  async getAgent(id: string): Promise<AgentRecord> {
    return request<AgentRecord>(`/registry/agents/${id}`);
  },

  async checkAgentUpdate(id: string): Promise<Record<string, any>> {
    return request<Record<string, any>>(`/agents/${id}/updates/check`, { method: 'POST' });
  },

  async installAgentUpdate(id: string, options: { version?: string; commit?: string } = {}): Promise<Record<string, any>> {
    return request<Record<string, any>>(`/agents/${id}/updates/install`, {
      method: 'POST',
      body: JSON.stringify(options),
    });
  },

  /**
   * Send a conversation turn (GAP-177). The factory hands it to the agent's live run, or wakes the agent with it
   * when none is running (GAP-176). Agents read the turn's text from `content`.
   */
  async converse(id: string, content: string): Promise<{ ok: boolean; woke?: boolean; runId?: string; turnId?: string; cause?: ConsoleReplyCause }> {
    return request<{ ok: boolean; woke?: boolean; runId?: string; turnId?: string; cause?: ConsoleReplyCause }>(`/agents/${id}/conversation`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    });
  },

  /**
   * Same conversation route, with a structured body (#705). The factory still stamps `caller` and strips any
   * caller the browser sends. Do not put a token or a secret in `body`.
   */
  async converseTurn(id: string, body: Record<string, unknown>): Promise<{ ok?: boolean; woke?: boolean; runId?: string; turnId?: string; reply?: string; status?: string }> {
    const copy = { ...body };
    delete copy.caller;
    delete copy.authorization;
    delete copy.token;
    return request(`/agents/${encodeURIComponent(id)}/conversation`, {
      method: 'POST',
      body: JSON.stringify(copy),
    });
  },

  async getRun(runId: string): Promise<{ runId: string; agentId?: string; state: string; result?: unknown; error?: string }> {
    return request(`/runs/${encodeURIComponent(runId)}`);
  },

  /** AM5: ask the agent for your conversations (`list`) or a conversation's last turns (`turns`); the answer arrives as a reply. */
  async requestConversations(id: string, body: { op: 'list' | 'turns'; conversation?: string; limit?: number }): Promise<{ ok: boolean; turnId?: string }> {
    return request<{ ok: boolean; turnId?: string }>(`/agents/${encodeURIComponent(id)}/conversation-requests`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  /** AM2: the agent's replies to your console turns and unprompted console DMs, after sequence number `after`. Only yours. */
  async replies(id: string, after = 0): Promise<ConsoleRepliesResponse> {
    return request(`/agents/${encodeURIComponent(id)}/replies?after=${after}`);
  },

  /** #1330: return a handed-off conversation to this agent. Missing on older control planes; the caller handles that. */
  async handback(id: string): Promise<{ ok?: boolean }> {
    return request<{ ok?: boolean }>(`/agents/${encodeURIComponent(id)}/handback`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  /** X1204: which first-sign-in tours this person has seen. Kept on the factory, so it holds across browsers. */
  async getTour(): Promise<{ welcome: boolean; setup: boolean }> {
    return request<{ welcome: boolean; setup: boolean }>('/me/tour');
  },
  async setTour(patch: { welcome?: boolean; setup?: boolean }): Promise<{ welcome: boolean; setup: boolean }> {
    return request<{ welcome: boolean; setup: boolean }>('/me/tour', { method: 'PUT', body: JSON.stringify(patch) });
  },

  /** #781 / #782: unread unprompted console DMs waiting for the signed-in caller across all agents. */
  async unread(): Promise<UnreadDmsSummary> {
    return request<UnreadDmsSummary>('/me/unread');
  },

  async wakeAgent(id: string, payload: Record<string, any> = {}): Promise<{ runId: string }> {
    return request<{ runId: string }>(`/agents/${id}/wake`, {
      method: 'POST',
      body: JSON.stringify({ input: payload }),
    });
  },

  async cancelRun(runId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/runs/${runId}/cancel`, {
      method: 'POST',
    });
  },

  async pauseAgent(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/agents/${id}/pause`, {
      method: 'POST',
    });
  },

  /** Ends the agent's stuck or stale runs and returns it to SLEEPING. Budget, policy and memory are untouched. */
  async resetAgent(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/agents/${id}/reset`, {
      method: 'POST',
    });
  },

  async resumeAgent(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/agents/${id}/resume`, {
      method: 'POST',
    });
  },

  async isolateAgent(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/agents/${id}/isolate`, {
      method: 'POST',
    });
  },

  // E5-S10: one action admits the Factory Manager, which carries no budget (idempotent). 409 model_route_not_ready names the cause.
  async admitFactoryManager(): Promise<{ agentId: string; admitted: boolean; alreadyAdmitted: boolean; state: string; budgetUsd: Record<string, number> }> {
    return request(ADMIT_ROUTE, { method: 'POST' });
  },

  // ORDER (#1256): admit the Agent Builder (idempotent, same gate as the Manager's admit).
  async admitAgentBuilder(): Promise<{ agentId: string; admitted: boolean; state: string }> {
    return request('/agent-builder/admit', { method: 'POST' });
  },

  async admitSkillBuilder(): Promise<{ agentId: string; admitted: boolean; state: string }> {
    return request('/skill-builder/admit', { method: 'POST' });
  },

  /** Chuck Finley is house staff. Admission does not wait for a model. */
  async admitFinley(): Promise<{ agentId: string; admitted: boolean; state: string }> {
    return request('/finley/admit', { method: 'POST' });
  },

  // ORDER (#1256): which first-run steps are done, by step id. Booleans only.
  async getFirstRunSteps(): Promise<{ steps: Record<string, boolean>; next: string | null; nextLabel: string | null }> {
    return request('/first-run/steps');
  },

  async deployAgent(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/registry/agents/${id}/deploy`, {
      method: 'POST',
    });
  },

  async listTeams(): Promise<{ teams: Team[]; capacity?: TeamCapacity }> {
    return request<{ teams: Team[]; capacity?: TeamCapacity }>('/teams');
  },
  /** AS7: the add-ons that an admin approved to add teams, or that are paused. */
  async listAddonSetups(): Promise<AddonSetup[]> {
    const { items } = await request<{ items: Array<{ name: string }> }>('/addons');
    const all = await Promise.all(items.map((a) => request<AddonSetup>(`/addons/${encodeURIComponent(a.name)}/setup-approval`)));
    return all.filter((s) => s.approval || s.newTeams.paused);
  },
  async createTeam(team: { id: string; name: string; members: string[]; channels: string[] }): Promise<{ team: Team }> {
    return request<{ team: Team }>('/teams', { method: 'POST', body: JSON.stringify(team) });
  },
  async updateTeam(id: string, team: { name: string; members: string[]; channels: string[] }): Promise<{ team: Team }> {
    return request<{ team: Team }>(`/teams/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(team) });
  },
  async deleteTeam(id: string): Promise<{ deleted: boolean }> {
    return request<{ deleted: boolean }>(`/teams/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  // The company's policy for an agent (E7): routes, models, hosts, tools, budget. Admin-only to change.
  async getPolicy(id: string): Promise<AgentPolicy> {
    return request<AgentPolicy>(`/agents/${encodeURIComponent(id)}/policy`);
  },

  /**
   * Changes a policy as it is now: read with its revision, changed, and sent back with that revision, so nothing another
   * person or an add-on (AS7) saved in between is lost. When something was, it is read and changed once more.
   */
  async changePolicy(id: string, change: (policy: AgentPolicy) => AgentPolicy): Promise<AgentPolicy> {
    const path = `/agents/${encodeURIComponent(id)}/policy`;
    type Read = AgentPolicy & { revision?: string };
    for (let again = false; ; again = true) {
      const { revision, ...policy } = await request<Read>(`${path}?include=revision`);
      try {
        const { revision: _saved, ...saved } = await request<Read>(path, { method: 'PUT', body: JSON.stringify({ ...change(policy), revision }) });
        return saved;
      } catch (err) {
        if (again || !(err instanceof ApiError && err.body?.error === 'policy_revision_conflict')) throw err;
      }
    }
  },

  // The agent's owners, held on its configuration record (TSK-103). Anyone may read; an admin sets them (a new version).
  async getOwners(id: string): Promise<string[]> {
    const cfg = await request<{ owners?: string[] }>(`/agents/${encodeURIComponent(id)}/config`);
    return cfg.owners ?? [];
  },

  async setOwners(id: string, owners: string[], reason: string): Promise<string[]> {
    const cfg = await request<{ owners?: string[] }>(`/agents/${encodeURIComponent(id)}/owners`, {
      method: 'PUT',
      headers: { 'x-change-reason': reason },
      body: JSON.stringify({ owners }),
    });
    return cfg.owners ?? [];
  },

  // #332: helper (subagent) definitions and each helper's approved model list.
  async listSubagents(): Promise<HelperDefinition[]> {
    return request<HelperDefinition[]>('/registry/subagents');
  },

  async setSubagentModels(id: string, approvedModels: string[]): Promise<{ id: string; approvedModels: string[] }> {
    return request<{ id: string; approvedModels: string[] }>(`/registry/subagents/${encodeURIComponent(id)}/models`, {
      method: 'PUT',
      body: JSON.stringify({ approvedModels }),
    });
  },

  // The models this factory offers (M3).
  async listModels(): Promise<OfferedModel[]> {
    return (await request<{ models: OfferedModel[] }>('/models')).models;
  },

  // The offered models and the factory default an agent gets when its policy names none (M2).
  // The default is factory configuration (GAP-181): null when none is configured, never a value in code.
  async modelCatalog(): Promise<{ models: OfferedModel[]; default: string | null }> {
    const r = await request<{ models: OfferedModel[]; default?: string | null }>('/models');
    return { models: r.models, default: r.default ?? null };
  },

  // Dynamic Model Governance & FinOps (GAP-162)
  async getDynamicModelCatalog(): Promise<ModelsCatalogResponse> {
    return request<ModelsCatalogResponse>('/models');
  },

  async scanVendorModels(params: { vendorId?: string; upstream?: string; adapter?: string; discoveryPath?: string; apiKey?: string }): Promise<ScanModelsResponse> {
    return request<ScanModelsResponse>('/models/scan', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  },

  // Epic #1002 item 17: Bedrock / Vertex AI with the factory's own cloud identity (no API key).
  async cloudModelProviders(): Promise<{ providers: CloudProviderInfo[] }> {
    return request<{ providers: CloudProviderInfo[] }>('/models/cloud-providers');
  },

  async scanCloudModels(provider: CloudProviderInfo['id']): Promise<CloudScanResponse> {
    return request<CloudScanResponse>('/models/cloud-scan', { method: 'POST', body: JSON.stringify({ provider }) });
  },

  async admitModel(params: AdmitModelRequest): Promise<{ ok: boolean; model: StoredModel }> {
    return request<{ ok: boolean; model: StoredModel }>('/models/admit', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  },

  async updateModelPricing(name: string, price: { inputPerMTok: number; outputPerMTok: number }): Promise<{ ok: boolean; model: StoredModel }> {
    return request<{ ok: boolean; model: StoredModel }>(`/models/${encodeURIComponent(name)}/pricing`, {
      method: 'PUT',
      body: JSON.stringify({ price }),
    });
  },

  async deleteModel(name: string): Promise<{ ok: boolean; retired: string; affectedAgents: string[] }> {
    return request<{ ok: boolean; retired: string; affectedAgents: string[] }>(`/models/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    });
  },

  async listModelProviders(): Promise<{ providers: ConnectedProvider[] }> {
    return request<{ providers: ConnectedProvider[] }>('/models/providers');
  },

  async getModelProvider(id: string): Promise<ProviderPreview> {
    return request<ProviderPreview>(`/models/providers/${encodeURIComponent(id)}`);
  },

  async getModelRetirePreview(name: string): Promise<{ model: string; affectedAgents: ProviderPreview['affectedAgents']; suppliesDefault: boolean; replacements: StoredModel[]; default: string | null }> {
    return request(`/models/${encodeURIComponent(name)}/retire-preview`);
  },

  async editModelProvider(
    id: string,
    body: { add?: Array<{ name: string; id: string; price?: { inputPerMTok: number; outputPerMTok: number } }>; remove?: string[]; replacements?: Record<string, string>; newDefault?: string },
  ): Promise<{ ok: boolean; admitted?: StoredModel[]; retired?: string[] }> {
    return request(`/models/providers/${encodeURIComponent(id)}/models`, { method: 'POST', body: JSON.stringify(body) });
  },

  async removeModelProvider(
    id: string,
    body: { replacements: Record<string, string>; newDefault?: string },
  ): Promise<{ ok: boolean; retired: string[]; affectedAgents: string[]; message?: string }> {
    return request(`/models/providers/${encodeURIComponent(id)}`, { method: 'DELETE', body: JSON.stringify(body) });
  },

  // E5-S6: readiness rows in fix order (E5-S4 route). Stored state only.
  async getReadiness(): Promise<ReadinessRead> {
    return request<ReadinessRead>('/readiness');
  },

  // E5-S8: the last recorded probe of a model (the default when none is named). Reads the stored record; no live call.
  async getModelProbe(model?: string): Promise<ModelProbeRead> {
    return request<ModelProbeRead>(`/models/probe${model ? `?model=${encodeURIComponent(model)}` : ''}`);
  },

  // E5-S3: run a test call through the gatekeeper-egress (spends a few tokens; the control plane records the outcome).
  async probeModel(model: string): Promise<Record<string, unknown>> {
    return request<Record<string, unknown>>('/models/probe', { method: 'POST', body: JSON.stringify({ model, kind: 'json' }) });
  },

  async setDefaultModel(model: string): Promise<{ ok: boolean; default: string }> {
    return request<{ ok: boolean; default: string }>('/models/default', {
      method: 'PUT',
      body: JSON.stringify({ model }),
    });
  },

  /** M6: keep a model for approved agents only, or open it to every agent again (admin). */
  async setModelRestricted(model: string, restricted: boolean): Promise<{ model: string; restricted: boolean; movedAgents: string[]; replacedBy?: string | null }> {
    return request(`/models/${encodeURIComponent(model)}/restricted`, { method: 'PUT', body: JSON.stringify({ restricted }) });
  },

  /** M6: every agent's approval to use a restricted model (admin). */
  async listModelAccess(): Promise<{ access: ModelAccessGrant[] }> {
    return request<{ access: ModelAccessGrant[] }>('/model-access');
  },

  /** M6: one agent's approvals, open requests and warnings. */
  async getAgentModelAccess(id: string): Promise<AgentModelAccess> {
    return request<AgentModelAccess>(`/agents/${encodeURIComponent(id)}/model-access`);
  },

  /** M6: ask an admin to let this agent use a restricted model, saying what for. */
  async requestModelAccess(id: string, model: string, useCase: string): Promise<{ approvalId: string; state: string }> {
    return request(`/agents/${encodeURIComponent(id)}/model-access`, { method: 'POST', body: JSON.stringify({ model, useCase }) });
  },

  /** M6: take an agent's approval away (admin). */
  async revokeModelAccess(id: string, model: string): Promise<{ revoked: boolean; moved: boolean }> {
    return request(`/agents/${encodeURIComponent(id)}/model-access/${encodeURIComponent(model)}`, { method: 'DELETE' });
  },

  /** Effective model configuration and slots for an agent (M2). */
  async getAgentModels(id: string): Promise<AgentModelsState> {
    return request<AgentModelsState>(`/agents/${encodeURIComponent(id)}/models`);
  },

  /** Set approved models and execution slots for an agent (M2). */
  async setAgentModels(id: string, body: SetAgentModelsInput, reason?: string): Promise<AgentModelsState> {
    return request<AgentModelsState>(`/agents/${encodeURIComponent(id)}/models`, {
      method: 'PUT',
      body: JSON.stringify(body),
      headers: reason ? { 'x-change-reason': reason } : undefined,
    });
  },

  /** Save full agent policy including budget limits (GAP-214). */
  async saveAgentBudgetPolicy(id: string, policy: AgentPolicy, reason?: string): Promise<AgentRecord> {
    return request<AgentRecord>(`/registry/agents/${encodeURIComponent(id)}/budget`, {
      method: 'PUT',
      body: JSON.stringify(policy),
      headers: reason ? { 'x-change-reason': reason } : undefined,
    });
  },

  async setAgentBudget(id: string, spendLimitUsd: number, period: 'daily' | 'monthly' = 'monthly'): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/registry/agents/${encodeURIComponent(id)}/budget`, {
      method: 'PUT',
      body: JSON.stringify({ spendLimitUsd, period }),
    });
  },

  async retireAgent(id: string): Promise<{ ok: boolean; holdingPeriodDays: number }> {
    return request<{ ok: boolean; holdingPeriodDays: number }>(`/registry/agents/${id}/retire`, {
      method: 'POST',
    });
  },

  async reinstateAgent(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/registry/agents/${id}/reinstate`, {
      method: 'POST',
    });
  },

  async purgeAgent(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/registry/agents/${id}/purge`, {
      method: 'POST',
    });
  },

  // Approvals (Human-in-the-Loop)
  async listApprovals(): Promise<ApprovalItem[]> {
    try {
      const res = await request<ApprovalItem[] | { approvals: ApprovalItem[] }>('/approvals?state=pending');
      if (Array.isArray(res)) return res;
      return res.approvals || [];
    } catch {
      return [];
    }
  },

  /**
   * GAP-446: every approval this person may list, decided ones included. Same read and same filter as the pending list,
   * so who may see a decision is who may see the pending item. Unlike `listApprovals`, a failed read throws.
   */
  async listAllApprovals(): Promise<ApprovalItem[]> {
    const res = await request<ApprovalItem[] | { approvals: ApprovalItem[] }>('/approvals');
    if (Array.isArray(res)) return res;
    return res.approvals || [];
  },

  /**
   * E9 / GAP-259: `delivered` says how the agent heard (its live run's mailbox, or a new run).
   * `capUsd` is sent only when approving. A decision hold opened with `requiresCap` is refused
   * by the server (400 `cap_required`) unless this amount is present.
   */
  async decideApproval(
    id: string,
    decision: 'approve' | 'reject',
    notes?: string,
    capUsd?: number,
  ): Promise<ApprovalItem & { delivered?: 'mailbox' | 'run' | 'not_delivered' }> {
    const body: { decision: 'approve' | 'reject'; notes?: string; capUsd?: number } = { decision, notes };
    if (decision === 'approve' && typeof capUsd === 'number' && Number.isFinite(capUsd) && capUsd >= 0 && capUsd <= 1e9) body.capUsd = capUsd;
    return request<ApprovalItem & { delivered?: 'mailbox' | 'run' | 'not_delivered' }>(`/approvals/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  // Immutable Ledger
  async getLedger(limit = 25, offset = 0, agentId?: string): Promise<LedgerEvent[]> {
    try {
      const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
      if (agentId) query.set('agentId', agentId);
      const res = await request<LedgerEvent[] | { events: LedgerEvent[] }>(`/ledger?${query.toString()}`);
      if (Array.isArray(res)) return res;
      return res.events || [];
    } catch {
      return [];
    }
  },

  async verifyLedgerWorm(): Promise<{ ok: boolean; checkpointsChecked: number; worm: boolean; reason?: string }> {
    try {
      return await request<{ ok: boolean; checkpointsChecked: number; worm: boolean; reason?: string }>('/ledger/verify');
    } catch (err) {
      if (err instanceof ApiError) {
        return {
          ok: false,
          checkpointsChecked: typeof err.body?.checkpointsChecked === 'number' ? err.body.checkpointsChecked : 0,
          worm: Boolean(err.body?.worm),
          reason: typeof err.body?.reason === 'string' ? err.body.reason : err.message,
        };
      }
      return {
        ok: false,
        checkpointsChecked: 0,
        worm: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  },

  // Operational Metrics
  async getMetrics(): Promise<FactoryMetrics> {
    const res = await request<any>('/metrics');
    return {
      activeRuns: res.runs?.active ?? 0,
      agentsByState: res.agents?.byState ?? {},
      totalSpendUsd: res.spendUsd?.day ?? 0,
      spendLimitUsd: res.spendUsd?.limit ?? 0,
      ledgerEventsCount: res.ledger?.totalRows ?? 0,
      ledgerHealthy: true,
      wormVerified: Boolean(res.ledger?.wormConfigured),
    };
  },

  // Triage Incidents
  /** #1332: a failed read throws, so the Triage page can say it could not load instead of showing an empty, healthy stream. */
  async getTriageIncidents(): Promise<TriageIncident[]> {
    const res = await request<TriageIncident[] | { incidents: TriageIncident[] }>('/triage');
    if (Array.isArray(res)) return res;
    return res.incidents || [];
  },

  // Keymaster credentials (§6.11 K5). Values are write-only: nothing here ever reads one back.
  async getCredentials(agentId: string): Promise<AgentCredentials> {
    return request<AgentCredentials>(`/keymaster/agents/${encodeURIComponent(agentId)}/credentials`);
  },

  /** Gatekeeper-held platform keys (model providers, shared integrations): created and filled through the Keymaster. */
  async getPlatformCredentials(): Promise<AgentCredentials> {
    const res = await request<Omit<AgentCredentials, 'agentId'>>('/keymaster/platform/credentials');
    return { agentId: PLATFORM_CREDENTIALS, ...res };
  },

  async submitPlatformCredential(name: string, value: string): Promise<{ name: string; status: string; action: string; at: string }> {
    return this.submitCredential(`/keymaster/platform/credentials/${encodeURIComponent(name)}`, value);
  },

  /** E5.3: every app setup provider's steps, status and links for an agent (never a value). */
  async getAppSetup(agentId: string): Promise<{ providers: AppSetupProvider[] }> {
    return request(`/keymaster/agents/${encodeURIComponent(agentId)}/app-setup`);
  },

  /** E5.3: run a setup step's action at the path the provider gave. */
  async appSetupAction(path: string, body: Record<string, unknown>): Promise<Record<string, any>> {
    return request(path, { method: 'POST', body: JSON.stringify(body) });
  },

  async getOutstandingCredentials(): Promise<OutstandingCredentials> {
    return request<OutstandingCredentials>('/keymaster/outstanding');
  },

  /** Write-only submission to the path the Keymaster gave for this credential (agent or platform). */
  async submitCredential(path: string, value: string): Promise<{ name: string; status: string; action: string; at: string }> {
    return request(path.startsWith(API_BASE) ? path.slice(API_BASE.length) : path, {
      method: 'POST',
      body: JSON.stringify({ value }),
    });
  },

  /** The consent start endpoint (same origin); the browser follows its redirect to the provider. */
  connectUrl(path: string): string {
    return path.startsWith(API_BASE) ? path : `${API_BASE}${path}`;
  },

  // Skill registry and catalog (§6.14 SK1). Any signed-in user reads and registers; an admin decides.
  async listSkills(): Promise<SkillSummary[]> {
    return request<SkillSummary[]>('/skills');
  },

  async getSkill(id: string): Promise<SkillSummary> {
    return request<SkillSummary>(`/skills/${encodeURIComponent(id)}`);
  },

  async getSkillVersion(id: string, version: string): Promise<SkillVersion> {
    return request<SkillVersion>(`/skills/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`);
  },

  /** No manifest: the control plane reads skill.yaml at the pin itself, and resolves a branch or tag to its SHA. */
  async registerSkill(payload: { repo: string; path: string; commit: string }): Promise<SkillVersion> {
    return request<SkillVersion>('/registry/skills', { method: 'POST', body: JSON.stringify(payload) });
  },

  /** Uploads a raw skill package (.tar.gz, up to 5 MiB) via POST /api/v1/registry/skills (A5, A6). */
  async uploadSkillPackage(file: Blob | ArrayBuffer): Promise<SkillVersion> {
    return request<SkillVersion>('/registry/skills', {
      method: 'POST',
      headers: { 'Content-Type': 'application/gzip' },
      body: file,
    });
  },

  async approveSkill(id: string, version: string, reason?: string): Promise<SkillVersion> {
    return request<SkillVersion>(`/registry/skills/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/approve`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    });
  },

  /** Reject, or revoke when approved. `force` revokes a version in use and pauses its agents (SK1). */
  async rejectSkill(id: string, version: string, reason: string, force = false): Promise<SkillVersion> {
    return request<SkillVersion>(`/registry/skills/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason, ...(force ? { force: true } : {}) }),
    });
  },

  // Who uses a skill, and the adoption requests waiting (SK7). A private skill the caller may not see is a 404.
  async listSkillAdopters(id: string): Promise<SkillAdopter[]> {
    return request<SkillAdopter[]>(`/skills/${encodeURIComponent(id)}/adopters`);
  },

  // SK3, SK5: what one agent runs, has asked for, was refused, and could adopt. Visible to a viewer; private skills the caller
  // may not see are left out.
  async getAgentSkills(agentId: string): Promise<AgentSkills> {
    return request<AgentSkills>(`/agents/${encodeURIComponent(agentId)}/skills`);
  },

  // Adoption is a configuration change with its own approval (SK3). An admin decides; an owner may ask and remove.
  async requestAdoption(agentId: string, skillId: string, version: string, reason?: string, redeploy = true): Promise<Record<string, unknown>> {
    return request(`/agents/${encodeURIComponent(agentId)}/skills`, { method: 'POST', body: JSON.stringify({ skillId, version, redeploy, ...(reason ? { reason } : {}) }) });
  },

  async approveAdoption(agentId: string, skillId: string, reason?: string, redeploy = true): Promise<Record<string, unknown>> {
    return request(`/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(skillId)}/adoption/approve`, { method: 'POST', body: JSON.stringify({ redeploy, ...(reason ? { reason } : {}) }) });
  },

  async rejectAdoption(agentId: string, skillId: string, reason?: string): Promise<Record<string, unknown>> {
    return request(`/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(skillId)}/adoption/reject`, { method: 'POST', body: JSON.stringify(reason ? { reason } : {}) });
  },

  async removeAdoption(agentId: string, skillId: string, reason?: string): Promise<Record<string, unknown>> {
    return request(`/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(skillId)}`, { method: 'DELETE', body: JSON.stringify(reason ? { reason } : {}) });
  },

  // SK6: retire every version of a skill. Refused while an agent runs it (409 skill_in_use); `force` pauses those agents,
  // removes the skill from their configuration and redeploys them without it.
  async retireSkill(id: string, opts: { reason?: string; force?: boolean } = {}): Promise<{ id: string; retired: string[]; paused?: string[]; pauseFailed?: string[]; removedFrom?: string[] }> {
    return request(`/registry/skills/${encodeURIComponent(id)}/retire`, { method: 'POST', body: JSON.stringify(opts) });
  },

  async rerunSkillChecks(id: string, version: string): Promise<SkillVersion> {
    return request<SkillVersion>(`/registry/skills/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/checks`, { method: 'POST' });
  },

  // Default skills (GAP-216, TSK-292, SK3, CF6)
  async getDefaultSkills(): Promise<DefaultSkillsResponse> {
    return request<DefaultSkillsResponse>('/skills/defaults');
  },

  async setDefaultSkills(skills: DefaultSkillEntry[], reason?: string): Promise<DefaultSkillsResponse & { ok: boolean }> {
    return request<DefaultSkillsResponse & { ok: boolean }>('/skills/defaults', {
      method: 'PUT',
      body: JSON.stringify({ skills, ...(reason ? { reason } : {}) }),
    });
  },

  /**
   * GAP-437: add an agent from a configuration (CF6), as the Agents page's Add an agent form does. The factory answers
   * with the recorded agent; a new agent is never registered from a repository.
   */
  async createAgent(body: {
    id: string;
    name: string;
    soul: string;
    model?: string;
    memory: { archetype: 'purpose-built' | 'personal-assistant' | 'team-member' };
    roles: Array<{ name: string; skills: Record<string, { allow: string[] }> }>;
  }): Promise<AgentRecord> {
    return request<AgentRecord>('/agents', { method: 'POST', body: JSON.stringify(body) });
  },

  // Register New Cartridge
  // GAP-425: the API reads the cartridge object (and `repo`), and answers with the recorded agent.
  async registerCartridge(payload: { cartridge: Record<string, unknown>; repo?: string }): Promise<AgentRecord & { warnings?: string[] }> {
    return request<AgentRecord & { warnings?: string[] }>('/registry/agents', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  // Systems as Factory Data (§6.3.1 E10)
  async listSystems(): Promise<SystemSummary[]> {
    const res = await request<{ systems: SystemSummary[] }>('/systems');
    return res.systems ?? [];
  },

  async getSystem(id: string): Promise<{ id: string; active: SystemDefinition | null; history: SystemDefinition[] }> {
    return request<{ id: string; active: SystemDefinition | null; history: SystemDefinition[] }>(`/systems/${encodeURIComponent(id)}`);
  },

  /** TSK-067: whether an OAuth provider's app client is set (never its value). */
  async getProviderClient(id: string): Promise<{ system: string; kind: string; name: string; present: boolean }> {
    return request(`/keymaster/providers/${encodeURIComponent(id)}/client`);
  },

  /** TSK-067, K5.3: write-only. The value goes to the Keymaster and is never returned. */
  async setProviderClient(id: string, body: { client_id: string; client_secret: string } | { value: string }): Promise<{ status: string }> {
    return request(`/keymaster/providers/${encodeURIComponent(id)}/client`, { method: 'POST', body: JSON.stringify(body) });
  },

  async listSystemTemplates(): Promise<SystemTemplateView[]> {
    const res = await request<{ templates: SystemTemplateView[] }>('/system-templates');
    return res.templates ?? [];
  },

  /** E4-S4: the credential is write-only; the response carries its name and status, never its value. */
  async addSystemFromTemplate(body: SystemFromTemplateRequest): Promise<{ system: SystemDefinition; credential: { name: string; status: string } }> {
    return request('/systems/from-template', { method: 'POST', body: JSON.stringify(body) });
  },

  /** Optional connector packages (GAP-389). Listing does not enable them. */
  async listConnectors(): Promise<ConnectorPackageView[]> {
    const res = await request<{ connectors: ConnectorPackageView[] }>('/connectors');
    return res.connectors ?? [];
  },

  /**
   * Add a connector package: approve its systems. The body carries no secret.
   * Adding does not grant any agent those routes and does not store credentials.
   */
  async addConnector(id: string, body: { buzzUpstream?: string } = {}): Promise<ConnectorAddResult> {
    return request<ConnectorAddResult>(`/connectors/${encodeURIComponent(id)}/add`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async proposeSystem(payload: unknown): Promise<{ system: SystemDefinition }> {
    return request<{ system: SystemDefinition }>('/systems', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async approveSystem(id: string, version?: number, reason?: string): Promise<{ system: SystemDefinition }> {
    return request<{ system: SystemDefinition }>(`/systems/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      body: JSON.stringify({ ...(version !== undefined ? { version } : {}), ...(reason ? { reason } : {}) }),
    });
  },

  async rejectSystem(id: string, version?: number, reason?: string): Promise<{ system: SystemDefinition }> {
    return request<{ system: SystemDefinition }>(`/systems/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ ...(version !== undefined ? { version } : {}), ...(reason ? { reason } : {}) }),
    });
  },

  // Bouncer Identity Mapping (§6.12 A1, A2, GAP-090)
  async listIdentityLinks(): Promise<IdentityLink[]> {
    const res = await request<{ links: IdentityLink[] }>('/identity-links');
    return res.links ?? [];
  },

  async setIdentityLink(
    provider: IdentityProvider,
    id: string,
    data: { actor: string; name?: string; roles?: FactoryRole[]; agentRoles?: Record<string, string[]> },
  ): Promise<IdentityLink> {
    return request<IdentityLink>(`/identity-links/${encodeURIComponent(provider)}/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },

  // E12: the roles an agent's cartridge declares. With `held`, also what someone who holds those roles may use, by the
  // one rule the gatekeeper-egress applies. An admin and the agent's owner may read it.
  async getAgentRoles(agentId: string, held?: string[]): Promise<AgentRolesInfo> {
    const q = held ? `?held=${encodeURIComponent(held.join(','))}` : '';
    return request<AgentRolesInfo>(`/agents/${encodeURIComponent(agentId)}/roles${q}`);
  },

  // CH-CONSOLE (#1258): the chat channels an admin sets up. The reference names a stored credential; no route returns a secret.
  async listChannels(): Promise<ChannelRow[]> {
    const res = await request<{ channels: ChannelRow[] }>('/channels');
    return res.channels ?? [];
  },
  addChannel: (input: { kind: ChannelKind; displayName: string; credentialRef: string }) =>
    request<ChannelRow>('/channels', { method: 'POST', body: JSON.stringify(input) }),
  removeChannel: (id: string) => request<unknown>(`/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testChannel: (id: string) => request<{ ok: boolean; detail?: string }>(`/channels/${encodeURIComponent(id)}/test`, { method: 'POST' }),

  // E6-S4: the signed-in person's own linked channels. `built_in` marks the web console chat link made at sign-in.
  async listMyIdentities(): Promise<MyIdentity[]> {
    return (await this.readMyIdentities()).identities;
  },

  // ORDER (#1256): the links and the channels an admin has set up. No channel means there is nothing to link to.
  async readMyIdentities(): Promise<{ identities: MyIdentity[]; channels: string[] }> {
    const res = await request<{ identities: MyIdentity[]; channels?: string[] }>('/me/identities');
    return { identities: res.identities ?? [], channels: res.channels ?? [] };
  },

  async addMyIdentity(provider: IdentityProvider, id: string): Promise<unknown> {
    return request<unknown>('/me/identities', { method: 'POST', body: JSON.stringify({ provider, id }) });
  },

  async unlinkMyIdentity(provider: IdentityProvider, id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/me/identities/${encodeURIComponent(provider)}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async unlinkIdentity(provider: IdentityProvider, id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/identity-links/${encodeURIComponent(provider)}/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // Subscription connections & BYOM (§6.9 M5, TSK-329)
  async listSubscriptions(scope?: SubscriptionScope): Promise<SubscriptionsListResponse> {
    const q = scope ? `?scope=${encodeURIComponent(scope)}` : '';
    return request<SubscriptionsListResponse>(`/subscriptions${q}`);
  },

  async getSubscriptionSpend(): Promise<SubscriptionSpendReport> {
    return request<SubscriptionSpendReport>('/subscriptions/spend');
  },

  /** GAP-551: this month's or last month's AI spend by what started the work. */
  async getSpendByWork(period: 'current' | 'last' = 'current'): Promise<WorkSpendReport> {
    return request<WorkSpendReport>(`/spend/work?period=${period}`);
  },

  async getSpend(): Promise<{
    utcDay: string;
    utcMonth: string;
    agents: Record<string, { day: number; month: number }>;
    subscriptions?: SubscriptionSpendReport;
  }> {
    return request('/spend');
  },

  async startSubscriptionConnect(body: {
    templateId: string;
    subscriberAttested: boolean;
    scope?: SubscriptionScope;
    name?: string;
  }): Promise<{ signIn: SubscriptionSignInStart }> {
    return request<{ signIn: SubscriptionSignInStart }>('/subscriptions/connect', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async pollSubscriptionSignIn(signInId: string): Promise<SubscriptionSignInPollResponse> {
    return request<SubscriptionSignInPollResponse>(`/subscriptions/sign-ins/${encodeURIComponent(signInId)}`);
  },

  async startSubscriptionReconnect(id: string, subscriberAttested: boolean): Promise<{ signIn: SubscriptionSignInStart }> {
    return request<{ signIn: SubscriptionSignInStart }>(`/subscriptions/${encodeURIComponent(id)}/reconnect`, {
      method: 'POST',
      body: JSON.stringify({ subscriberAttested }),
    });
  },

  async updateSubscription(
    id: string,
    body: { name?: string; dailyTokenCap?: number | null },
  ): Promise<{ connection: SubscriptionConnectionView }> {
    return request<{ connection: SubscriptionConnectionView }>(`/subscriptions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  async disconnectSubscription(id: string): Promise<{ connection: SubscriptionConnectionView; entriesRetired: number }> {
    return request<{ connection: SubscriptionConnectionView; entriesRetired: number }>(`/subscriptions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async discoverSubscriptionModels(id: string): Promise<{
    ok: boolean;
    connection: SubscriptionConnectionView;
    discovery: SubscriptionDiscoveryMeta;
    models: SubscriptionDiscoveredModel[];
    entriesRetired: number;
  }> {
    return request(`/subscriptions/${encodeURIComponent(id)}/discover`, {
      method: 'POST',
    });
  },

  async addSubscriptionModel(
    id: string,
    body: {
      name: string;
      modelId: string;
      price?: { inputPerMTok: number; outputPerMTok: number };
    },
  ): Promise<{ ok: boolean; model: StoredModel }> {
    return request<{ ok: boolean; model: StoredModel }>(`/subscriptions/${encodeURIComponent(id)}/models`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async retireSubscriptionModel(
    id: string,
    modelName: string,
  ): Promise<{ ok: boolean; retired: string; policiesUpdated?: number; affectedAgents: string[] }> {
    return request<{ ok: boolean; retired: string; policiesUpdated?: number; affectedAgents: string[] }>(
      `/subscriptions/${encodeURIComponent(id)}/models/${encodeURIComponent(modelName)}`,
      { method: 'DELETE' },
    );
  },
};

/** #944: a sign-in provider as the factory stores it (a secret is only ever a reference). */
export type IdpProviderView = {
  id: 'google' | 'meta' | 'cloudflare' | 'entra' | 'oidc';
  clientId: string;
  issuer?: string;
  tenant?: string;
  clientSecretRef?: string;
  allowedDomains?: string[];
};

export type GroupMapping = { group: string; role: 'admin' | 'operator' | 'approver' | 'viewer' };
export type IdpGroupMappings = { claim: string; roles: GroupMapping['role'][]; mappings: (GroupMapping & { provider: string })[] };

export type IdpTestState = {
  callbackBase?: string | null;
  callbackBases?: string[];
  pending: { provider: IdpProviderView; testerEmail: string; setAt: string } | null;
  lastTest: { at: string; outcome: 'ok' | 'mismatch' | 'failed'; kind: string; message: string; cause?: string; host?: string } | null;
};
