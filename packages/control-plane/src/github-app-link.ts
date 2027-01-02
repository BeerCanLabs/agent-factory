/**
 * GAP-432 (#1366): link an agent to a GitHub App that already exists, so nobody creates a new one.
 *
 *   POST /api/v1/keymaster/agents/:agentId/github-app/link   credentials.agent.set:
 *        { appId, privateKey, slug?, owner?, ownerType?, orgs?, replace? } → { appId, slug, installUrl }
 *
 * An adopter may already hold one GitHub App per agent from an earlier system (Dale, 2026-12-23: "do not create new
 * apps - they already exist"). The factory checks the key with GitHub (`GET /app`, signed with an app JWT) before it
 * stores anything, then stores the app exactly as the manifest conversion does (github-app-setup.ts finishSetup): id,
 * slug and private key, with no webhook secret (an existing app's secret is unknown). The key is never returned,
 * logged or ledgered (K5.3, S1).
 */
import http from 'node:http';
import { createPrivateKey } from 'node:crypto';
import { writableProvider } from '@beercanlabs/factory-secrets-bind';
import { requirePrivilege, json, type FactoryState } from './app.js';
import { invalidateCredentials } from './credentials.js';
import { invalidateSecret, readSecret } from './app-setup-providers.js';
import { GITHUB_CALL_TIMEOUT_MS, appJwt, describeCause, githubCause, invalidateGithubApp, thrownCause, appInstallUrl, appSlugNow } from './github-app-install.js';
import { githubAppSecretNames } from './github-app-names.js';
import { OWNER, legacyOrgs, readAppRecord, writeAppRecord, type OwnerType } from './github-app-owners.js';

/** The same limits as the installations route (github-app-install.ts). */
const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const MAX_ORGS = 50;
/** A GitHub App id: digits only. */
export const APP_ID = /^[0-9]{1,20}$/;
/** A GitHub App slug: lower-case letters, digits and hyphens. */
export const APP_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;
/** A PEM private key is a few kilobytes; anything far larger is not one. */
export const MAX_PRIVATE_KEY_LENGTH = 16_384;
/** The request body is read here, not by readJson, so a parse error can never quote the key. */
const MAX_BODY_BYTES = 64 * 1024;

const apiBase = (s: FactoryState) => (s.githubApiBase ?? 'https://api.github.com').replace(/\/$/, '');
const webBase = (s: FactoryState) => (s.githubWebBase ?? 'https://github.com').replace(/\/$/, '');

/** Reads the JSON body. Undefined when it is not a JSON object; the error never carries the body's text. */
async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  try {
    const raw = Buffer.concat(chunks).toString('utf8');
    const parsed = raw.trim() ? (JSON.parse(raw) as unknown) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the text is an RSA private key (PEM). Never throws and never echoes the text. */
export function isRsaPrivateKey(pem: string): boolean {
  try {
    return createPrivateKey({ key: pem, format: 'pem' }).asymmetricKeyType === 'rsa';
  } catch {
    return false;
  }
}

/** Handles the link route. Returns false when the path is not it. */
export async function handleGitHubAppLink(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const m = path.match(/^\/api\/v1\/keymaster\/agents\/([a-z0-9-]+)\/github-app\/link$/);
  if (!m || req.method !== 'POST') return false;
  const agentId = m[1];
  const principal = await requirePrivilege(req, res, state, 'credentials.agent.set', { agentId });
  if (!principal) return true;
  res.setHeader('Cache-Control', 'no-store');
  if (!state.agents.has(agentId)) return json(res, 404, { error: 'not_found' }), true;
  const body = await readBody(req);
  if (!body) return json(res, 400, { error: 'invalid_body', message: 'send a JSON object: { appId, privateKey, ... }' }), true;

  const appId = typeof body.appId === 'number' && Number.isSafeInteger(body.appId) && body.appId > 0 ? String(body.appId) : typeof body.appId === 'string' ? body.appId : '';
  if (!APP_ID.test(appId) || /^0+$/.test(appId)) return json(res, 400, { error: 'invalid_app_id', message: 'appId is the GitHub App id: digits only' }), true;
  const pem = typeof body.privateKey === 'string' ? body.privateKey : '';
  if (!pem || pem.length > MAX_PRIVATE_KEY_LENGTH || !isRsaPrivateKey(pem)) {
    return json(res, 400, { error: 'invalid_private_key', message: 'privateKey must be the app\'s RSA private key in PEM form, as GitHub downloads it' }), true;
  }
  let wantSlug: string | undefined;
  if (body.slug !== undefined) {
    if (typeof body.slug !== 'string' || !APP_SLUG.test(body.slug.toLowerCase())) return json(res, 400, { error: 'invalid_slug', message: 'slug: lower-case letters, digits and hyphens' }), true;
    wantSlug = body.slug.toLowerCase();
  }
  let owner: string | undefined;
  let ownerType: OwnerType | undefined;
  if (body.owner !== undefined) {
    if (typeof body.owner !== 'string' || !OWNER.test(body.owner)) return json(res, 400, { error: 'invalid_owner' }), true;
    owner = body.owner.toLowerCase();
  }
  if (body.ownerType !== undefined) {
    if (body.ownerType !== 'org' && body.ownerType !== 'user') return json(res, 400, { error: 'invalid_owner_type', message: 'ownerType is "org" or "user"' }), true;
    if (!owner) return json(res, 400, { error: 'invalid_owner_type', message: 'ownerType needs owner' }), true;
    ownerType = body.ownerType;
  }
  let orgs: string[] | undefined;
  if (body.orgs !== undefined) {
    // The chosen orgs belong to the agent's original app; an owner's app serves only its owner (multi-owner apps).
    if (owner) return json(res, 400, { error: 'orgs_with_owner', message: 'orgs are for the agent\'s original app; an owner\'s app serves only that owner' }), true;
    orgs = Array.isArray(body.orgs) ? [...new Set(body.orgs.filter((o): o is string => typeof o === 'string'))] : [];
    if (!Array.isArray(body.orgs) || !body.orgs.every((o) => typeof o === 'string') || !orgs.length || orgs.length > MAX_ORGS || !orgs.every((o) => ORG.test(o))) {
      return json(res, 400, { error: 'orgs_invalid', message: `orgs: 1 to ${MAX_ORGS} GitHub org or user names` }), true;
    }
    // As the installations route does: added to the chosen list, never replacing it.
    const merged = [...readAppRecord(state, agentId).orgs];
    for (const o of orgs) if (!merged.some((x) => x.toLowerCase() === o.toLowerCase())) merged.push(o);
    if (merged.length > MAX_ORGS) return json(res, 400, { error: 'orgs_invalid', message: `at most ${MAX_ORGS} orgs` }), true;
  }
  // As at start (#522 G1): an owner the original app already serves would get two apps and two runs per event.
  if (owner && legacyOrgs(state, agentId).some((o) => o.toLowerCase() === owner)) {
    return json(res, 409, { error: 'owner_served_by_original_app', owner, message: `${owner} is already served by this agent's original GitHub App. Take it off the original app's chosen orgs first.` }), true;
  }
  const names = githubAppSecretNames(agentId, owner);
  // As at start: an app already stored for this agent (and owner) is not replaced unless the caller says so.
  const existing = await readSecret(state, names.slug);
  if (existing && body.replace !== true) {
    const now = await appSlugNow(state, agentId, githubAppSecretNames(agentId, owner), existing);
    return json(res, 409, { error: 'github_app_exists', slug: now, ...(owner ? { owner } : {}), installUrl: appInstallUrl(state, now), message: `This agent already has the GitHub App "${now}"${owner ? ` for ${owner}` : ''}. Send replace:true to link a different one.` }), true;
  }
  const writer = writableProvider(state.providers);
  if (!writer) return json(res, 503, { error: 'secret_store_unavailable', message: 'The factory has no writable secret store.' }), true;
  if ((owner || orgs) && !state.registryDir) return json(res, 503, { error: 'no_registry_dir' }), true;

  // Ask GitHub which app this key signs for, before anything is stored.
  // GAP-434: a failure says why (GitHub's status and short redacted message, or a thrown error's class and code), in
  // one log line and in the answer. Never the key, the JWT or the authorization header.
  let app: { id?: unknown; slug?: unknown; owner?: unknown };
  let jwt: string | undefined;
  try {
    jwt = appJwt(appId, pem);
    const r = await fetch(`${apiBase(state)}/app`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${jwt}` },
      signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS),
    });
    if (r.status === 401) {
      state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'GITHUB_APP_LINK_REFUSED', actor: principal.actor, reason: 'app_key_mismatch' });
      return json(res, 400, { error: 'app_key_mismatch', message: `GitHub did not accept this key for app ${appId}. Check that the app id and the private key belong to the same app. Nothing was stored.` }), true;
    }
    if (!r.ok) {
      const cause = await githubCause(state, r, [pem, jwt]);
      console.warn(`[keymaster] github-app link: GitHub GET /app ${describeCause(cause)}`);
      return json(res, 502, {
        error: 'github_unavailable',
        message: `GitHub did not confirm the app (it answered ${cause.githubStatus}). Nothing was stored.`,
        ...cause,
        ...(cause.githubStatus === 403 ? { hint: 'GitHub refused this app\'s own request (403). If the organization uses an IP allow list, add the factory\'s outbound address, or allow installed GitHub Apps.' } : {}),
      }), true;
    }
    app = (await r.json()) as typeof app;
  } catch (err) {
    const cause = thrownCause(err);
    console.warn(`[keymaster] github-app link: GitHub GET /app failed (${cause})`);
    return json(res, 502, { error: 'github_unavailable', message: 'GitHub did not confirm the app. Nothing was stored. Try again.', githubError: cause }), true;
  }
  if (typeof app.id !== 'number' || typeof app.slug !== 'string' || !APP_SLUG.test(app.slug)) {
    return json(res, 502, { error: 'github_unavailable', message: 'GitHub returned an incomplete app. Nothing was stored.' }), true;
  }
  if (String(app.id) !== appId) {
    state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'GITHUB_APP_LINK_REFUSED', actor: principal.actor, reason: 'app_id_mismatch' });
    return json(res, 400, { error: 'app_id_mismatch', message: `This key belongs to GitHub App ${app.id}, not ${appId}. Nothing was stored.` }), true;
  }
  if (wantSlug && wantSlug !== app.slug) {
    return json(res, 400, { error: 'app_slug_mismatch', message: `GitHub App ${appId} is "${app.slug}", not "${wantSlug}". Nothing was stored.` }), true;
  }
  if (owner) {
    // As in finishSetup (#522 G2): the app must belong to the owner it is recorded for.
    const got = app.owner && typeof app.owner === 'object' ? (app.owner as { login?: unknown; type?: unknown }) : {};
    const gotType: OwnerType | undefined = got.type === 'Organization' ? 'org' : got.type === 'User' ? 'user' : undefined;
    if (typeof got.login !== 'string' || got.login.toLowerCase() !== owner || !gotType || (ownerType && ownerType !== gotType)) {
      return json(res, 400, { error: 'app_owner_mismatch', message: `GitHub App "${app.slug}" does not belong to ${owner}${ownerType ? ` (${ownerType})` : ''}. Nothing was stored.` }), true;
    }
    ownerType = gotType;
  }

  // Redact before anything else can see it (S1 backstop), then store it as the manifest conversion does.
  state.secretValues.add(pem);
  try {
    await writer.put(names.id, appId);
    await writer.put(names.slug, app.slug);
    await writer.put(names.privateKey, pem);
  } catch {
    console.error(`[keymaster] storing the linked GitHub App for ${agentId} failed`);
    return json(res, 502, { error: 'secret_store_unavailable', message: 'The factory could not store the app key. Try again.' }), true;
  }
  for (const n of Object.values(names)) invalidateSecret(state, n);
  const at = new Date().toISOString();
  if (owner || orgs) {
    const rec = readAppRecord(state, agentId);
    if (owner) rec.owners[owner] = { type: ownerType ?? 'org', at, by: principal.actor };
    if (orgs) {
      for (const o of orgs) if (!rec.orgs.some((x) => x.toLowerCase() === o.toLowerCase())) rec.orgs.push(o);
      Object.assign(rec, { by: principal.actor, at });
    }
    if (!writeAppRecord(state, agentId, rec)) return json(res, 503, { error: 'no_registry_dir' }), true;
    if (orgs) state.ledger.append({ timestamp: at, agentId, type: 'action', action: 'GITHUB_APP_ORGS_CHOSEN', actor: principal.actor, orgs: rec.orgs });
  }
  invalidateCredentials(state);
  // K3, GAP-269: a key minted from the app this one replaces is not served.
  invalidateGithubApp(state, agentId);
  state.ledger.append({ timestamp: at, agentId, type: 'action', action: 'GITHUB_APP_LINKED', actor: principal.actor, appSlug: app.slug, ...(owner ? { owner } : {}) });
  json(res, 200, { appId: app.id, slug: app.slug, installUrl: `${webBase(state)}/apps/${encodeURIComponent(app.slug)}/installations/new` });
  return true;
}
