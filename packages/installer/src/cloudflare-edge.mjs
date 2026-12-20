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

export function rememberTunnelId(rec, token) {
  const id = tunnelIdFromToken(token);
  if (!id) return rec?.network?.cloudflare_tunnel_id || '';
  rec.network ??= {};
  rec.network.cloudflare_tunnel_id = id;
  return id;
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
  const pending = { tunnelToken: '' };
  if (typeof rec.cloudflare_tunnel_token === 'string' && rec.cloudflare_tunnel_token) {
    pending.tunnelToken = rec.cloudflare_tunnel_token;
    delete rec.cloudflare_tunnel_token;
  }
  if (typeof rec.cloudflare_api_token === 'string') delete rec.cloudflare_api_token;
  const secret = rec.secrets?.[TUNNEL_SECRET];
  if (typeof secret === 'string' && secret && !isSecretRef(secret, rec.cloud)) {
    pending.tunnelToken = secret;
    delete rec.secrets[TUNNEL_SECRET];
  }
  if (!pending.tunnelToken && process.env[TUNNEL_TOKEN_ENV]) pending.tunnelToken = process.env[TUNNEL_TOKEN_ENV];
  return pending;
}
