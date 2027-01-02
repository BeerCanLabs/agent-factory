import { readFileSync } from 'node:fs';
import { runTokenVerifierFromEnv } from '@beercanlabs/factory-auth';
import { providersFromEnv } from '@beercanlabs/factory-secrets-bind';
import { createGatekeeperEgress, egressDrain, type ControlClient, type LimitWindowView, type Route, type SubscriptionCapView } from './gatekeeper-egress.js';
import type { Price } from '@beercanlabs/factory-budget';
import { parseModelCatalog, type ModelCatalog } from '@beercanlabs/factory-executive';
import { traceConfigFromEnv } from '@beercanlabs/factory-inspector';
import { initTelemetry } from '@beercanlabs/factory-telemetry';
import { installGracefulShutdown } from '../shutdown.js';
import { createBuzzExchangeClient } from '../buzz-exchange.js';
import { gcpBillingProjectFromEnv } from './gcp-billing.js';
import { controlFetch } from './control-fetch-error.js';
import { LedgerQueue } from './ledger-queue.js';
import { enforcesDeclaredActions } from './action-grants.js';
import { addonIdentityFromEnv } from './addon-route.js';

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

const FACTORY_URL = required('FACTORY_URL').replace(/\/$/, '');
const TOKEN = required('FACTORY_GATEKEEPER_EGRESS_TOKEN');
const config = process.env.FACTORY_GATEKEEPER_EGRESS_CONFIG
  ? (JSON.parse(readFileSync(process.env.FACTORY_GATEKEEPER_EGRESS_CONFIG, 'utf8')) as { routes?: Route[]; prices?: Record<string, Price>; models?: ModelCatalog })
  : { routes: JSON.parse(process.env.FACTORY_GATEKEEPER_EGRESS_ROUTES ?? '[]') as Route[], prices: JSON.parse(process.env.FACTORY_PRICES ?? '{}') as Record<string, Price> };
// Offered models (§6.9 M3): FACTORY_MODEL_CATALOG wins over a config file's `models`.
const modelCatalog = process.env.FACTORY_MODEL_CATALOG ? parseModelCatalog(process.env.FACTORY_MODEL_CATALOG) : parseModelCatalog(JSON.stringify(config.models ?? {}));
/** What a call may wait for before it is answered: its run and the routes. A control plane that hangs must not hold every call. */
const LOOKUP_MS = 2_000;
async function call(method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<Response> {
  return controlFetch(FACTORY_URL, `${FACTORY_URL}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

// E3: rows that could not be delivered wait and are sent again; new calls are refused meanwhile.
const ledgerQueue = new LedgerQueue({
  async send(row) {
    const res = await call('POST', '/api/v1/ledger', row);
    const answer = (await res.json().catch(() => undefined)) as { eventId?: unknown } | undefined;
    return { status: res.status, eventId: answer?.eventId };
  },
});

const control: ControlClient = {
  ledgerAvailable: () => ledgerQueue.available(),
  async runContext(runId) {
    const res = await call('GET', `/api/v1/gatekeeper-egress/runs/${encodeURIComponent(runId)}`, undefined, LOOKUP_MS);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`control plane ${res.status}`);
    return res.json() as never;
  },
  async requestApproval(req) {
    const res = await call('POST', '/api/v1/gatekeeper-egress/approvals', req);
    if (!res.ok) throw new Error(`approval request ${res.status}`);
    return res.json() as never;
  },
  async holdRequest(req) {
    const res = await call('POST', '/api/v1/gatekeeper-egress/holds', req);
    if (!res.ok) throw new Error(`hold request ${res.status}`);
    return res.json() as never;
  },
  async consumeApproval(id) {
    return (await call('POST', `/api/v1/gatekeeper-egress/approvals/${encodeURIComponent(id)}/consume`)).ok;
  },
  async connectionToken(req) {
    const res = await call('POST', '/api/v1/gatekeeper-egress/connections/token', req);
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok && typeof body.accessToken === 'string' && typeof body.expiresAt === 'string') {
      return { ok: true, accessToken: body.accessToken, expiresAt: body.expiresAt };
    }
    return {
      ok: false,
      status: res.status,
      error: typeof body.error === 'string' ? body.error : `control_plane_${res.status}`,
      provider: typeof body.provider === 'string' ? body.provider : undefined,
      connectUrl: typeof body.connectUrl === 'string' ? body.connectUrl : undefined,
    };
  },
  // M5(6): a subscription connection's access token. A 428 is the Keymaster's needs-re-consent; nothing else is a re-consent.
  async subscriptionToken(req) {
    try {
      const res = await call('POST', '/api/v1/gatekeeper-egress/subscriptions/token', {
        connection: req.connection,
        id: req.connection,
        ...(req.invalidate ? { invalidate: true } : {}),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.ok && typeof body.accessToken === 'string' && typeof body.templateId === 'string') {
        return { ok: true, accessToken: body.accessToken, templateId: body.templateId, ...(typeof body.accountId === 'string' ? { accountId: body.accountId } : {}) };
      }
      if (res.status === 428) return { ok: false, kind: 'needs_reconsent', reason: typeof body.reason === 'string' ? body.reason : undefined };
      return { ok: false, kind: 'unavailable', message: typeof body.error === 'string' ? body.error : `control_plane_${res.status}` };
    } catch (err) {
      return { ok: false, kind: 'unavailable', message: err instanceof Error ? err.message : String(err) };
    }
  },
  // M5(7a), (8): plan-limit windows and per-agent daily token caps live in the control plane so every egress instance and restart sees them.
  async subscriptionWindows() {
    const res = await call('GET', '/api/v1/gatekeeper-egress/subscription-windows');
    if (!res.ok) throw new Error(`control plane subscription windows ${res.status}`);
    const body = (await res.json()) as { windows?: LimitWindowView[]; caps?: SubscriptionCapView[] };
    return { windows: body.windows ?? [], caps: body.caps ?? [] };
  },
  async subscriptionWindow(req) {
    const { connection, ...rest } = req;
    const res = await call('PUT', `/api/v1/gatekeeper-egress/subscription-windows/${encodeURIComponent(connection)}`, rest);
    if (!res.ok) throw new Error(`control plane subscription window ${res.status}`);
    return (await res.json()) as { opened?: boolean; closed?: boolean; granted?: boolean; window?: LimitWindowView };
  },
  // S1: a gated secret for one approved request.
  async checkoutSecret(req) {
    const res = await call('POST', '/api/v1/gatekeeper-egress/keymaster/checkout', req);
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok && typeof body.secretName === 'string' && typeof body.value === 'string' && typeof body.expiresAt === 'string') return { ok: true, secretName: body.secretName, value: body.value, expiresAt: body.expiresAt };
    return { ok: false, status: res.ok ? 502 : res.status, error: typeof body.error === 'string' ? body.error : `control_plane_${res.status}` };
  },
  // #334: the agent's GitHub App installation key; any failure means the route's own credential is used.
  async githubAppToken(req) {
    const res = await call('POST', '/api/v1/gatekeeper-egress/github-app/token', req);
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok && typeof body.accessToken === 'string' && typeof body.expiresAt === 'string') {
      return { ok: true, accessToken: body.accessToken, expiresAt: body.expiresAt, ...(typeof body.org === 'string' ? { org: body.org } : {}) };
    }
    return { ok: false, status: res.status, error: typeof body.error === 'string' ? body.error : `control_plane_${res.status}` };
  },
  // §6.20 AS6: one signed assertion for one call to one add-on. Never kept and never logged.
  async addonAssertion(req) {
    const res = await call('POST', '/api/v1/gatekeeper-egress/addons/assertion', req, LOOKUP_MS);
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok && typeof body.assertion === 'string' && typeof body.jti === 'string') return { ok: true, assertion: body.assertion, jti: body.jti };
    return { ok: false, status: res.status, error: typeof body.error === 'string' ? body.error : `control_plane_${res.status}` };
  },
  // Run progress (§6.5): best effort, batched by the emitter, one request in flight. Never touches the ledger
  // circuit breaker: a lost progress batch is not a lost audit row.
  async progress(events) {
    const res = await call('POST', '/api/v1/gatekeeper-egress/progress', { events });
    if (!res.ok) throw new Error(`control plane ${res.status}`);
    await res.body?.cancel();
  },
  async systemRoutes() {
    const res = await call('GET', '/api/v1/gatekeeper-egress/routes', undefined, LOOKUP_MS);
    if (!res.ok) throw new Error(`control plane system routes ${res.status}`);
    const body = (await res.json()) as { routes?: Route[]; platformCredentials?: string[]; platformCredentialHosts?: Record<string, string[]> };
    return { routes: body.routes ?? [], platformCredentials: body.platformCredentials ?? [], platformCredentialHosts: body.platformCredentialHosts ?? {} };
  },
  async modelCatalog() {
    const res = await call('GET', '/api/v1/models/internal/catalog');
    if (!res.ok) throw new Error(`control plane model catalog ${res.status}`);
    const body = (await res.json()) as { models?: ModelCatalog; catalog?: ModelCatalog; default?: string };
    return { catalog: body.catalog ?? body.models ?? {}, default: body.default };
  },
  async modelFailover(req: { runId: string; toModel: string; fromModel?: string; reason?: string }) {
    const res = await call('POST', `/api/v1/gatekeeper-egress/runs/${encodeURIComponent(req.runId)}/failover`, {
      toModel: req.toModel,
      fromModel: req.fromModel,
      reason: req.reason,
    });
    if (!res.ok) {
      console.error(`[gatekeeper-egress] modelFailover rejected: ${res.status}`);
      return { ok: false };
    }
    const body = (await res.json()) as { ok: boolean; currentModel?: string };
    return { ok: Boolean(body?.ok), currentModel: body?.currentModel };
  },
  async getRunModels(req: { runId: string; runToken: string }) {
    try {
      const res = await controlFetch(FACTORY_URL, `${FACTORY_URL}/api/v1/runs/${encodeURIComponent(req.runId)}/models`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${req.runToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        console.error(`[gatekeeper-egress] getRunModels rejected: ${res.status}`);
        return undefined;
      }
      return (await res.json()) as any;
    } catch (err) {
      console.error(`[gatekeeper-egress] getRunModels failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  },
  async setRunModels(req: { runId: string; runToken: string; currentModel?: string; primaryModel?: string; secondaryModel?: string }) {
    try {
      const res = await controlFetch(FACTORY_URL, `${FACTORY_URL}/api/v1/runs/${encodeURIComponent(req.runId)}/models`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${req.runToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(req.currentModel !== undefined ? { currentModel: req.currentModel } : {}),
          ...(req.primaryModel !== undefined ? { primaryModel: req.primaryModel } : {}),
          ...(req.secondaryModel !== undefined ? { secondaryModel: req.secondaryModel } : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        console.error(`[gatekeeper-egress] setRunModels rejected: ${res.status}`);
        return undefined;
      }
      return (await res.json()) as any;
    } catch (err) {
      console.error(`[gatekeeper-egress] setRunModels failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  },
  async buzzDmTarget(req: { runId: string; runToken: string; to?: string }) {
    try {
      const qs = req.to ? `?to=${encodeURIComponent(req.to)}` : '';
      const res = await controlFetch(FACTORY_URL, `${FACTORY_URL}/api/v1/runs/${encodeURIComponent(req.runId)}/buzz-dm-target${qs}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${req.runToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.ok && typeof body.actor === 'string' && typeof body.pubkey === 'string' && typeof body.npub === 'string') {
        return { ok: true as const, actor: body.actor, pubkey: body.pubkey, npub: body.npub };
      }
      return {
        ok: false as const,
        status: res.status,
        error: typeof body.error === 'string' ? body.error : `control_plane_${res.status}`,
      };
    } catch (err) {
      return {
        ok: false as const,
        status: 502,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  /** E5: resolves only when the control plane accepted the row. Anything else throws, so the caller keeps the spend pending. */
  ledger: (event) => ledgerQueue.write(event),
};

const maxA2aHopsRaw = process.env.MAX_A2A_HOPS?.trim();
const maxA2aHops = maxA2aHopsRaw && /^\d+$/.test(maxA2aHopsRaw) ? Number(maxA2aHopsRaw) : undefined;

const server = createGatekeeperEgress({
  factoryPublicUrl: process.env.FACTORY_PUBLIC_BASE_URL || undefined,
  factoryBrowserUrls: [process.env.FACTORY_CONSOLE_BASE_URL, process.env.FACTORY_LOGIN_BASE_URL].filter((url): url is string => Boolean(url && url.trim())),
  routes: config.routes ?? [],
  prices: config.prices ?? {},
  // A2, S1: one kind of run token, chosen by FACTORY_RUN_TOKEN_ALG as on the control plane. With ES256 this process holds
  // only the public key, so it can tell whose token it is and never make one.
  runTokens: runTokenVerifierFromEnv(FACTORY_URL),
  control,
  providers: providersFromEnv(),
  controlTunnel: {
    serviceToken: TOKEN,
    hosts: (process.env.FACTORY_GATEKEEPER_CONTROL_TUNNEL_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
  },
  traces: traceConfigFromEnv(),
  meter: initTelemetry('factory-gatekeeper-egress', '0.1.0').meter,
  modelCatalog,
  defaultModel: process.env.FACTORY_DEFAULT_MODEL || undefined,
  gcpBillingProject: gcpBillingProjectFromEnv(process.env.FACTORY_GCP_BILLING_PROJECT),
  serviceToken: TOKEN,
  version: process.env.FACTORY_VERSION || '0.1.0',
  // GAP-182: hosts the operator trusts with model provider keys beyond each key's own vendor (comma-separated host[:port]).
  trustedModelHosts: (process.env.FACTORY_MODEL_TRUSTED_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
  // E1: private hosts agents may reach, by name (comma-separated host[:port]). Never link-local or metadata addresses.
  privateHosts: (process.env.FACTORY_GATEKEEPER_PRIVATE_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean),
  // §6.20 AS6: where this landing zone puts add-on services. Unset: agents reach none.
  addonUpstream: process.env.FACTORY_GATEKEEPER_ADDON_UPSTREAM || undefined,
  addonIdentity: addonIdentityFromEnv(process.env.FACTORY_GATEKEEPER_ADDON_IDENTITY),
  enforceDeclaredActions: enforcesDeclaredActions(process.env.FACTORY_ENFORCE_DECLARED_ACTIONS),
  buzzExchange: createBuzzExchangeClient({ factoryUrl: FACTORY_URL, token: TOKEN }),
  ...(maxA2aHops !== undefined ? { maxA2aHops } : {}),
});

const port = parseInt(process.env.PORT || '8081', 10);
server.listen(port, '0.0.0.0', () => {
  console.log(`[gatekeeper-egress] :${port} routes=${(config.routes ?? []).map((r) => r.id).join(',') || '(none)'} models=${Object.keys(modelCatalog).join(',') || '(none)'}`);
});
// The container's stop time must be longer than this by 10 s, or the last ledger rows are cut off.
const graceMs = Number(process.env.FACTORY_SHUTDOWN_GRACE_MS);
installGracefulShutdown(server, { name: 'gatekeeper-egress', ...(Number.isFinite(graceMs) && graceMs > 0 ? { graceMs } : {}), ...egressDrain(server) });
