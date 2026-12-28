import http from 'node:http';
import { MemoryDocBackend, isDamagedDocument, snapshotSha256, type VersionedDocBackend } from '@beercanlabs/factory-bouncer';
import { identify, json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { validateGroupMappings, type GroupMapping } from './idp-group-mappings.js';
import { lockoutProblem, untestedProvider } from './idp-admin.js';
import { endpointsFor } from './login.js';
import { allRequirements, hostsForProvider } from './provider-requirements.js';
import { latestLockoutRecoveredAt, recoveryRunbookRef, type BootstrapAdminResult } from './recover.js';

/**
 * S6 (D16, R12): the identity providers this deployment trusts are a setup value, not code. Starter set: Google, Meta,
 * Cloudflare, Microsoft Entra ID, plus generic OIDC. Only references to secrets are stored (`clientSecretRef`), never
 * secret values.
 */
export const IDP_KINDS = ['google', 'meta', 'cloudflare', 'entra', 'oidc'] as const;
export type IdpKind = (typeof IDP_KINDS)[number];

export type IdpProvider = {
  id: IdpKind;
  clientId: string;
  /** OIDC issuer URL (required for `oidc`), or the Cloudflare Access team domain for `cloudflare`. */
  issuer?: string;
  /**
   * Microsoft Entra ID only: the one directory (tenant) whose users may sign in, as its tenant id (a GUID) or a
   * verified domain name. The multi-tenant authorities `common`, `organizations` and `consumers` are refused, because
   * a sign-in through them proves nothing about who owns the email address.
   */
  tenant?: string;
  /** Name of the secret holding the client secret (e.g. a Secrets Manager id). Never the secret itself. */
  clientSecretRef?: string;
  /** Optional: only verified emails in these domains may sign in through this provider. */
  allowedDomains?: string[];
};

export type IdpConfigDoc = {
  providers: IdpProvider[];
  /** E2-S3: per provider, the groups-claim group to fleet role mappings. Kept in this document so it persists with it. */
  groupMappings?: Partial<Record<IdpKind, GroupMapping[]>>;
};

const SECRETISH = /secret|password|token|private/i;
const ENTRA_MULTI_TENANT = new Set(['common', 'organizations', 'consumers']);
const ENTRA_TENANT = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i;

export function validateIdpConfig(raw: unknown): { ok: true; doc: IdpConfigDoc } | { ok: false; error: string } {
  const list = (raw as { providers?: unknown })?.providers;
  if (!Array.isArray(list) || list.length === 0) return { ok: false, error: 'providers must be a non-empty list' };
  const seen = new Set<string>();
  const providers: IdpProvider[] = [];
  for (const p of list as Record<string, unknown>[]) {
    if (!p || typeof p !== 'object') return { ok: false, error: 'each provider must be an object' };
    for (const k of Object.keys(p)) {
      if (k !== 'clientSecretRef' && SECRETISH.test(k)) return { ok: false, error: `'${k}' looks like a secret; store a clientSecretRef instead` };
      if (!['id', 'clientId', 'issuer', 'tenant', 'clientSecretRef', 'allowedDomains'].includes(k)) return { ok: false, error: `unknown field '${k}'` };
    }
    if (!(IDP_KINDS as readonly string[]).includes(p.id as string)) return { ok: false, error: `id must be one of ${IDP_KINDS.join(', ')}` };
    if (seen.has(p.id as string)) return { ok: false, error: `duplicate provider '${p.id}'` };
    seen.add(p.id as string);
    if (typeof p.clientId !== 'string' || !p.clientId.trim()) return { ok: false, error: `${p.id}: clientId is required` };
    if ((p.id === 'oidc' || p.id === 'cloudflare') && (typeof p.issuer !== 'string' || !/^https:\/\/[^\s/]+/.test(p.issuer))) {
      return { ok: false, error: `${p.id}: issuer must be an https URL` };
    }
    if (p.id === 'entra') {
      if (typeof p.tenant !== 'string' || !p.tenant.trim()) return { ok: false, error: 'entra: tenant is required (a tenant id or a verified domain name)' };
      if (ENTRA_MULTI_TENANT.has(p.tenant.trim().toLowerCase())) return { ok: false, error: `entra: tenant must name one directory, not '${p.tenant}'` };
      if (!ENTRA_TENANT.test(p.tenant.trim())) return { ok: false, error: 'entra: tenant must be a tenant id (GUID) or a domain name' };
      if (p.issuer !== undefined) return { ok: false, error: 'entra: issuer is derived from tenant; do not set it' };
    } else if (p.tenant !== undefined) {
      return { ok: false, error: `${p.id}: tenant applies only to entra` };
    }
    if (p.clientSecretRef !== undefined && (typeof p.clientSecretRef !== 'string' || !/^[A-Za-z0-9/_+=.@-]{1,256}$/.test(p.clientSecretRef))) {
      return { ok: false, error: `${p.id}: clientSecretRef must be a secret name` };
    }
    let allowedDomains: string[] | undefined;
    if (p.allowedDomains !== undefined) {
      if (!Array.isArray(p.allowedDomains) || p.allowedDomains.some((d) => typeof d !== 'string' || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(d))) {
        return { ok: false, error: `${p.id}: allowedDomains must be domain names` };
      }
      allowedDomains = [...new Set((p.allowedDomains as string[]).map((d) => d.toLowerCase()))];
    }
    providers.push({
      id: p.id as IdpKind,
      clientId: (p.clientId as string).trim(),
      ...(typeof p.issuer === 'string' ? { issuer: p.issuer } : {}),
      ...(p.id === 'entra' ? { tenant: (p.tenant as string).trim() } : {}),
      ...(typeof p.clientSecretRef === 'string' ? { clientSecretRef: p.clientSecretRef } : {}),
      ...(allowedDomains ? { allowedDomains } : {}),
    });
  }
  return { ok: true, doc: { providers } };
}

/** The setup listing must not hang on an issuer that accepts the connection and never answers (R3-F1). */
export const DISCOVERY_BUDGET_MS = 3000;
function withinDiscoveryBudget<T>(work: Promise<T>, ms = DISCOVERY_BUDGET_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('discovery_timeout')), ms);
  });
  work.catch(() => undefined);
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export class IdpConfigStore {
  private doc: IdpConfigDoc = { providers: [] };
  private version = 0;
  private constructor(private readonly backend: VersionedDocBackend<IdpConfigDoc>) {}

  static async open(backend: VersionedDocBackend<IdpConfigDoc> = new MemoryDocBackend()): Promise<IdpConfigStore> {
    const s = new IdpConfigStore(backend);
    // R2: damaged beyond its previous copy, no sign-in provider is offered and none can be set until it is repaired.
    const snap = await backend.loadLatest().catch((err) => {
      if (!isDamagedDocument(err)) throw err;
      console.error(`[state] sign-in providers cannot be read (${(err as Error).message}); none is offered until it is repaired`);
      return undefined;
    });
    if (snap) {
      const v = validateIdpConfig(snap.data);
      if (v.ok) {
        s.doc = v.doc;
        const gm = (snap.data as IdpConfigDoc).groupMappings;
        for (const p of v.doc.providers) {
          const m = validateGroupMappings(gm?.[p.id] ?? []);
          if (m.ok && m.mappings.length) (s.doc.groupMappings ??= {})[p.id] = m.mappings;
        }
      }
      s.version = snap.version;
    }
    return s;
  }

  get(): IdpConfigDoc {
    return structuredClone(this.doc);
  }

  get configured(): boolean {
    return this.doc.providers.length > 0;
  }

  groupMappings(provider: string): GroupMapping[] {
    return structuredClone(this.doc.groupMappings?.[provider as IdpKind] ?? []);
  }

  listGroupMappings(): Array<{ provider: IdpKind; group: string; role: GroupMapping['role'] }> {
    return IDP_KINDS.flatMap((provider) => (this.doc.groupMappings?.[provider] ?? []).map((m) => ({ provider, ...m })));
  }

  async setGroupMappings(provider: IdpKind, mappings: GroupMapping[], by: string): Promise<void> {
    const next: IdpConfigDoc = structuredClone(this.doc);
    if (mappings.length) (next.groupMappings ??= {})[provider] = structuredClone(mappings);
    else if (next.groupMappings) delete next.groupMappings[provider];
    await this.write(next, by);
  }

  /** Replaces the providers; the group mappings of a provider that stays are kept, those of a removed one are dropped. */
  async put(doc: IdpConfigDoc, by: string): Promise<void> {
    const next: IdpConfigDoc = { providers: doc.providers };
    for (const p of doc.providers) {
      const m = this.doc.groupMappings?.[p.id];
      if (m?.length) (next.groupMappings ??= {})[p.id] = m;
    }
    await this.write(next, by);
  }

  private async write(doc: IdpConfigDoc, by: string): Promise<void> {
    const version = this.version + 1;
    await this.backend.write({ version, updatedAt: new Date().toISOString(), updatedBy: by, sha256: snapshotSha256(doc), data: doc });
    this.doc = structuredClone(doc);
    this.version = version;
  }
}

/** Day-zero and recovery visibility for any verified principal (#605). Names no secret, account, or address. */
export function setupStatusBody(state: FactoryState): {
  setupComplete: boolean;
  providers: string[];
  breakGlassAlert: boolean;
  bootstrapAdmin: BootstrapAdminResult;
  recoveryRunbook: string;
  lastLockoutRecoveredAt: string | null;
} {
  const recorded = state.bootstrapAdmin;
  const bootstrapAdmin: BootstrapAdminResult =
    recorded === 'bootstrapped' || recorded === 'ignored' || recorded === 'unset' ? recorded : 'unset';
  return {
    setupComplete: Boolean(state.idpConfig?.configured),
    providers: state.idpConfig?.get().providers.map((p) => p.id) ?? [],
    breakGlassAlert: Boolean(state.keys?.breakGlassAlert()),
    bootstrapAdmin,
    recoveryRunbook: recoveryRunbookRef(),
    lastLockoutRecoveredAt: latestLockoutRecoveredAt(state.ledger.query()),
  };
}

/** GET/PUT /api/v1/setup/idp (admin) and GET /api/v1/setup/status (any signed-in caller). */
export async function handleSetupRoutes(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path === '/api/v1/setup/status' && req.method === 'GET') {
    const who = await identify(req, state);
    if (!who.ok) {
      json(res, 401, { error: 'unauthorized' });
      return true;
    }
    json(res, 200, setupStatusBody(state));
    return true;
  }
  if (path === '/api/v1/setup/idp' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'grants.manage'))) return true;
    const doc = state.idpConfig?.get() ?? { providers: [] };
    // E3-S5: what each configured provider needs (redirect path, scopes, consent) and the hosts it reaches. No secrets.
    // Issuer-based providers: read the discovery document so token and userinfo hosts on other domains are listed too. A failed read lists the issuer host only.
    const requirements = await Promise.all(doc.providers.map(async (p) => {
      let discoveredEndpoints: string[] | undefined;
      if (p.id === 'oidc' || p.id === 'cloudflare') {
        try {
          const e = await withinDiscoveryBudget(endpointsFor(state, p));
          if (e) discoveredEndpoints = [e.authorize, e.token, e.userinfo];
        } catch {
          discoveredEndpoints = undefined;
        }
      }
      return { ...allRequirements().find((r) => r.type === p.id), type: p.id, hosts: hostsForProvider({ ...p, discoveredEndpoints }) };
    }));
    json(res, 200, { ...doc, requirements });
    return true;
  }
  if (path === '/api/v1/setup/idp' && req.method === 'PUT') {
    const principal = await requirePrivilege(req, res, state, 'grants.manage');
    if (!principal) return true;
    if (!state.idpConfig) {
      json(res, 503, { error: 'idp_config_unavailable' });
      return true;
    }
    const v = validateIdpConfig(await readJson(req));
    if (!v.ok) {
      json(res, 400, { error: 'invalid_idp_config', message: v.error });
      return true;
    }
    // #944: once any provider is live, a new or changed one goes live only through a test sign-in, and no change may
    // leave every active admin without a provider they can sign in with.
    if (state.idpConfig.configured) {
      const untested = untestedProvider(state.idpConfig.get(), v.doc);
      if (untested) {
        json(res, 409, { error: 'test_required', message: `${untested.id} is new or changed: test it first with POST /api/v1/setup/idp/test (console: Sign-in providers)` });
        return true;
      }
    }
    const lockout = lockoutProblem(state, v.doc);
    if (lockout) {
      json(res, 409, { error: 'would_lock_out_admins', message: lockout });
      return true;
    }
    await state.idpConfig.put(v.doc, principal.actor);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: 'control-plane',
      type: 'action',
      action: `IDP_CONFIG_SET:${v.doc.providers.map((p) => p.id).join('+')}`,
      actor: principal.actor,
    });
    json(res, 200, v.doc);
    return true;
  }
  return false;
}
