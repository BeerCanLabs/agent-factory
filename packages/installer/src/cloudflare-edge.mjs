// Optional Cloudflare Free edge (Tunnel + basic WAF, $0/mo). The adopter creates the tunnel in Cloudflare
// and hands the installer the tunnel token. The installer writes that token to AWS Secrets Manager or GCP
// Secret Manager. The token never goes into terraform.tfvars or the deployment record.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './exec.mjs';
import { awsEnv } from './aws.mjs';

export const TUNNEL_SECRET = 'CLOUDFLARE_TUNNEL_TOKEN';
export const TUNNEL_TOKEN_ENV = 'FACTORY_CLOUDFLARE_TUNNEL_TOKEN';
export const TUNNEL_API_TOKEN_ENVS = ['CLOUDFLARE_API_TOKEN', 'FACTORY_DNS_TOKEN'];
export const TUNNEL_EDIT_TOKEN_HINT = 'Cloudflare API token with Account.Cloudflare Tunnel Edit (a Zone DNS Edit token is not enough)';

export function tunnelEditTokenMissingError() {
  return new Error(`Cloudflare tunnel routing needs ${TUNNEL_API_TOKEN_ENVS.join(' or ')} with Account.Cloudflare Tunnel Edit`);
}

function tunnelConfigUrl(accountId, tunnelId) {
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`;
}

function cloudflareErrorMessage(body, status) {
  return (body?.errors || []).map((e) => e.message).join('; ') || `HTTP ${status}`;
}

/**
 * Prove a Cloudflare API token can edit this tunnel's routes. GET needs Tunnel Read;
 * writing the current configuration back needs Tunnel Edit. Never logs the token.
 */
export async function verifyTunnelEditToken({ accountId, tunnelId, apiToken, fetchImpl = fetch } = {}) {
  if (!apiToken) throw tunnelEditTokenMissingError();
  if (!tunnelId || !accountId) throw new Error('Cloudflare tunnel routing needs the tunnel id and account id from the tunnel token');
  const url = tunnelConfigUrl(accountId, tunnelId);
  const headers = { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' };
  const got = await fetchImpl(url, { method: 'GET', headers });
  const body = await got.json().catch(() => ({}));
  if (!got.ok || body.success === false) {
    throw new Error(`Cloudflare tunnel routing token cannot edit this tunnel (needs Account.Cloudflare Tunnel Edit): ${cloudflareErrorMessage(body, got.status)}`);
  }
  const config = body.result?.config && typeof body.result.config === 'object'
    ? body.result.config
    : { ingress: [{ service: 'http_status:404' }] };
  const put = await fetchImpl(url, { method: 'PUT', headers, body: JSON.stringify({ config }) });
  const putBody = await put.json().catch(() => ({}));
  if (!put.ok || putBody.success === false) {
    throw new Error(`Cloudflare tunnel routing token cannot edit this tunnel (needs Account.Cloudflare Tunnel Edit): ${cloudflareErrorMessage(putBody, put.status)}`);
  }
  return true;
}

/** Public CNAME target for a Cloudflare Tunnel. The tunnel id is not a secret. */
export function tunnelCnameTarget(tunnelId) {
  const id = String(tunnelId || '').trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? `${id}.cfargotunnel.com` : '';
}

/** Read the tunnel id out of a Cloudflare tunnel token. Never returns or logs the token or its secret. */
export function tunnelIdFromToken(token) {
  if (typeof token !== 'string' || !token || token === 'plan-only-placeholder') return '';
  try {
    const json = JSON.parse(Buffer.from(token, 'base64').toString('utf8'));
    return tunnelCnameTarget(json?.t || json?.TunnelID || '') ? String(json.t || json.TunnelID).trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

/** Cloudflare account tag from a tunnel token. Not a secret. */
export function tunnelAccountIdFromToken(token) {
  if (typeof token !== 'string' || !token || token === 'plan-only-placeholder') return '';
  try {
    const json = JSON.parse(Buffer.from(token, 'base64').toString('utf8'));
    const account = String(json?.a || json?.AccountTag || '').trim().toLowerCase();
    return /^[0-9a-f]{32}$/.test(account) ? account : '';
  } catch {
    return '';
  }
}

export function rememberTunnelId(rec, token) {
  const id = tunnelIdFromToken(token);
  rec.network ??= {};
  if (id) rec.network.cloudflare_tunnel_id = id;
  const account = tunnelAccountIdFromToken(token);
  if (account) rec.network.cloudflare_tunnel_account_id = account;
  return rec.network.cloudflare_tunnel_id || '';
}

/** Stable VPC origin for the public factory names. Cloud Map keeps it valid across task restarts. */
export function tunnelOriginService(rec) {
  const image = rec?.images?.console_image ?? rec?.tfvars?.console_image;
  if (image === '') return 'http://control-plane.factory.internal:8088';
  return 'http://console.factory.internal:3000';
}

export function tunnelPublicHostnames(rec, consoleHost) {
  return [...new Set([
    consoleHost,
    rec?.network?.console_hostname,
    rec?.network?.auth_hostname,
    rec?.network?.api_hostname,
  ].filter((h) => typeof h === 'string' && h.trim()).map((h) => h.trim().toLowerCase()))];
}

/** Remotely-managed tunnel ingress: factory, auth, and api to the stable origin, then a catch-all 404. */
export function tunnelIngressConfig(rec, consoleHost) {
  const service = tunnelOriginService(rec);
  return {
    ingress: [
      ...tunnelPublicHostnames(rec, consoleHost).map((hostname) => ({ hostname, service })),
      { service: 'http_status:404' },
    ],
  };
}

export async function configureTunnelRouting(rec, { token, apiToken, fetchImpl = fetch, apply = true, consoleHost } = {}) {
  const config = tunnelIngressConfig(rec, consoleHost);
  if (!apply) return { planned: true, config };
  const tunnelId = rec?.network?.cloudflare_tunnel_id || tunnelIdFromToken(token);
  const accountId = rec?.network?.cloudflare_tunnel_account_id || tunnelAccountIdFromToken(token);
  if (!tunnelId || !accountId) throw new Error('Cloudflare tunnel routing needs the tunnel id and account id from the tunnel token');
  if (!apiToken) throw tunnelEditTokenMissingError();
  const r = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ config }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || body.success === false) {
    const msg = (body.errors || []).map((e) => e.message).join('; ') || `HTTP ${r.status}`;
    throw new Error(`Cloudflare tunnel routing failed: ${msg}`);
  }
  return { planned: false, config };
}

export function awsTunnelSecretName(rec) {
  return `factory/${rec.environment || 'prod'}/${TUNNEL_SECRET}`;
}

export function gcpTunnelSecretName(rec) {
  return `factory-${rec.environment || 'prod'}-${TUNNEL_SECRET}`;
}

function withSecretFile(value, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-cf-'));
  try {
    const f = join(dir, 'secret');
    writeFileSync(f, value, { mode: 0o600 });
    return fn(f);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function storeTunnelToken(rec, token, { env, runImpl = run } = {}) {
  if (!token) throw new Error('Cloudflare tunnel token is missing');
  rec.secrets ??= {};
  if (rec.cloud === 'gcp') {
    const id = gcpTunnelSecretName(rec);
    const project = `--project=${rec.gcp?.project_id}`;
    const exists = runImpl('gcloud', ['secrets', 'describe', id, project, '--format=value(name)'], { allowFail: true });
    if (exists.code !== 0) runImpl('gcloud', ['secrets', 'create', id, project, '--replication-policy=automatic']);
    withSecretFile(token, (f) => runImpl('gcloud', ['secrets', 'versions', 'add', id, project, `--data-file=${f}`]));
    rec.secrets[TUNNEL_SECRET] = `sm://${id}`;
    rec.gcp ??= {};
    rec.gcp.cloudflare_tunnel_token_secret_name = id;
    return rec.secrets[TUNNEL_SECRET];
  }
  const name = awsTunnelSecretName(rec);
  const awsRunEnv = env || awsEnv(rec);
  const exists = runImpl('aws', ['secretsmanager', 'describe-secret', '--secret-id', name, '--output', 'json'], { env: awsRunEnv, allowFail: true });
  if (exists.code !== 0 && !/ResourceNotFoundException/.test(exists.err || '')) {
    throw new Error(`could not check ${name}: ${(exists.err || '').trim().slice(-300)}`);
  }
  const input = exists.code === 0
    ? { SecretId: name, SecretString: token }
    : { Name: name, SecretString: token, Description: `Agent Factory ${rec.deployment_id}: Cloudflare Tunnel token for the gatekeeper-ingress sidecar` };
  const out = withSecretFile(JSON.stringify(input), (f) => runImpl('aws', ['secretsmanager', exists.code === 0 ? 'put-secret-value' : 'create-secret', '--cli-input-json', `file://${f}`, '--output', 'json'], { env: awsRunEnv }));
  const arn = exists.code === 0 ? JSON.parse(exists.out || '{}').ARN : JSON.parse(out.out || '{}').ARN;
  if (!arn) throw new Error(`could not record the Secrets Manager ARN for ${name}`);
  rec.secrets[TUNNEL_SECRET] = arn;
  rec.network ??= {};
  rec.network.cloudflare_tunnel_token_secret_arn = arn;
  return arn;
}

function isSecretRef(value, cloud) {
  if (typeof value !== 'string' || !value) return false;
  if (cloud === 'gcp') return /^(sm|gcpsm):\/\/|^projects\/[^/]+\/secrets\//.test(value);
  return /^arn:aws:secretsmanager:/.test(value);
}

/** Pull a tunnel token out of answers/env. Never leave the token on the record. */
export function takeCloudflareSecretsFromAnswers(rec) {
  const pending = { tunnelToken: '', apiToken: '' };
  if (typeof rec.cloudflare_tunnel_token === 'string' && rec.cloudflare_tunnel_token) {
    pending.tunnelToken = rec.cloudflare_tunnel_token;
    delete rec.cloudflare_tunnel_token;
  }
  if (typeof rec.cloudflare_api_token === 'string' && rec.cloudflare_api_token) {
    pending.apiToken = rec.cloudflare_api_token;
    delete rec.cloudflare_api_token;
  } else if (typeof rec.cloudflare_api_token === 'string') delete rec.cloudflare_api_token;
  const secret = rec.secrets?.[TUNNEL_SECRET];
  if (typeof secret === 'string' && secret && !isSecretRef(secret, rec.cloud)) {
    pending.tunnelToken = secret;
    delete rec.secrets[TUNNEL_SECRET];
  }
  if (!pending.tunnelToken && process.env[TUNNEL_TOKEN_ENV]) pending.tunnelToken = process.env[TUNNEL_TOKEN_ENV];
  return pending;
}
