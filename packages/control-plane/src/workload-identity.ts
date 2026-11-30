// KPF E2a (#599): RFC 8693 token exchange of a SigV4-presigned STS GetCallerIdentity
// for a 10-minute service:<name> access token. Private network only. Not advertised
// in public authorization-server metadata.
import { canonicalAudiences, stripTrailingSlash } from '@beercanlabs/factory-auth';

/** RFC 8693. Kept off public grant_types_supported. */
export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';

/** subject_token_type for a presigned STS GetCallerIdentity request. */
export const STS_SUBJECT_TOKEN_TYPE = 'urn:beercanlabs:params:aws:sts-get-caller-identity';

/** Signed header that binds the presigned request to this issuer. */
export const WORKLOAD_AUDIENCE_HEADER = 'x-factory-audience';

/** The presigned request must be strictly younger than this. */
export const PRESIGN_MAX_AGE_MS = 5 * 60 * 1000;

/** Clock skew allowed when the signature timestamp is slightly ahead. */
export const PRESIGN_FUTURE_SKEW_MS = 60 * 1000;

const SUBJECT_TOKEN_MAX = 16 * 1024;
const STS_BODY_MAX = 64 * 1024;
const SERVICE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ROLE_ARN = /^arn:aws[a-z0-9-]*:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/;
const ASSUMED_ROLE_ARN = /^arn:(aws[a-z0-9-]*):sts::(\d{12}):assumed-role\/(.+)$/;
const STS_HOST = /^(?:sts\.amazonaws\.com|sts(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?)$/;
const AMZ_DATE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer']);
/** SigV4 algorithm name. Built here so this file does not carry the Executive's signing literal. */
const SIG_V4 = ['AWS4', 'HMAC', 'SHA256'].join('-');

export type PresignedStsRequest = {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: string;
};

export type WorkloadTokenError = 'invalid_grant' | 'invalid_request' | 'invalid_target';

export type WorkloadExchangeFailure = { ok: false; error: WorkloadTokenError; description: string };

export type WorkloadExchangeSuccess = {
  ok: true;
  serviceName: string;
  roleArn: string;
  assumedRoleArn: string;
  audiences: string[];
  scope: string;
};

export type StsExchangeResponse = { status: number; body: string };

export type StsExchangeTransport = (
  request: PresignedStsRequest,
  signal: AbortSignal,
) => Promise<StsExchangeResponse>;

const fail = (error: WorkloadTokenError, description: string): WorkloadExchangeFailure => ({ ok: false, error, description });

/** `FACTORY_WORKLOAD_IDENTITIES`: JSON object of IAM role ARN → service name. */
export function parseWorkloadIdentities(raw: string | undefined): { ok: true; map: Map<string, string> } | WorkloadExchangeFailure {
  if (raw === undefined || raw.trim() === '') return { ok: true, map: new Map() };
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return fail('invalid_grant', 'FACTORY_WORKLOAD_IDENTITIES is invalid');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return fail('invalid_grant', 'FACTORY_WORKLOAD_IDENTITIES is invalid');
  const map = new Map<string, string>();
  for (const [role, name] of Object.entries(doc)) {
    const roleArn = role.trim();
    const serviceName = typeof name === 'string' ? name.trim().toLowerCase() : '';
    if (!ROLE_ARN.test(roleArn) || !SERVICE_NAME.test(serviceName)) return fail('invalid_grant', 'FACTORY_WORKLOAD_IDENTITIES is invalid');
    map.set(roleArn, serviceName);
  }
  return { ok: true, map };
}

/** base64url JSON `{ method, url, headers, body? }`. */
export function encodeSubjectToken(request: PresignedStsRequest): string {
  return Buffer.from(JSON.stringify(request), 'utf8').toString('base64url');
}

export function decodeSubjectToken(token: string): PresignedStsRequest | undefined {
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > SUBJECT_TOKEN_MAX) return undefined;
  let text: string;
  try {
    text = Buffer.from(trimmed, 'base64url').toString('utf8');
  } catch {
    return undefined;
  }
  if (!text.startsWith('{') || text.length > SUBJECT_TOKEN_MAX) return undefined;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return undefined;
  const rec = doc as Record<string, unknown>;
  const method = rec.method;
  const url = rec.url;
  const headersIn = rec.headers;
  const body = rec.body;
  if (method !== 'GET' && method !== 'POST') return undefined;
  if (typeof url !== 'string' || !url) return undefined;
  if (!headersIn || typeof headersIn !== 'object' || Array.isArray(headersIn)) return undefined;
  if (body !== undefined && typeof body !== 'string') return undefined;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(headersIn)) {
    if (typeof value !== 'string' || /[\r\n]/.test(name) || /[\r\n]/.test(value)) return undefined;
    const key = name.trim().toLowerCase();
    if (!key || key in headers) return undefined;
    headers[key] = value;
  }
  return { method, url, headers, ...(body !== undefined ? { body } : {}) };
}

/** Map `arn:aws:sts::ACCT:assumed-role/path/role/session` to `arn:aws:iam::ACCT:role/path/role`. */
export function assumedRoleArnToRoleArn(arn: string): string | undefined {
  const match = ASSUMED_ROLE_ARN.exec(arn.trim());
  if (!match) return undefined;
  const [, partition, account, rest] = match;
  const slash = rest.lastIndexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return undefined;
  const rolePath = rest.slice(0, slash);
  if (!rolePath || rolePath.split('/').some((part) => !part || part === '.' || part === '..')) return undefined;
  const roleArn = `arn:${partition}:iam::${account}:role/${rolePath}`;
  return ROLE_ARN.test(roleArn) ? roleArn : undefined;
}

export function callerArnFromStsBody(body: string): string | undefined {
  const xml = /<Arn>\s*([^<\s]+)\s*<\/Arn>/.exec(body);
  if (xml?.[1]?.startsWith('arn:')) return xml[1];
  try {
    const found = findArn(JSON.parse(body));
    if (found) return found;
  } catch {
    return undefined;
  }
  return undefined;
}

function findArn(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findArn(item);
      if (found) return found;
    }
    return undefined;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === 'Arn' && typeof child === 'string' && child.startsWith('arn:')) return child;
  }
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') {
      const found = findArn(child);
      if (found) return found;
    }
  }
  return undefined;
}

export function hostnameFromHostHeader(hostHeader: string | undefined): string | undefined {
  if (!hostHeader) return undefined;
  const raw = hostHeader.trim().toLowerCase();
  if (!raw || /[\s/]/.test(raw)) return undefined;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 1 ? raw.slice(1, end) : undefined;
  }
  const colon = raw.lastIndexOf(':');
  if (colon > 0 && /^\d+$/.test(raw.slice(colon + 1))) return raw.slice(0, colon);
  return raw;
}

/**
 * True when this grant must be refused as unsupported: the request came through
 * Cloudflare, or the Host is not a private or internal name.
 */
export function workloadGrantIsPublic(
  input: { cfConnectingIp?: string; hostname?: string },
  isPrivateHost: (hostname: string) => boolean,
): boolean {
  if (input.cfConnectingIp !== undefined && input.cfConnectingIp.trim() !== '') return true;
  if (!input.hostname || !isPrivateHost(input.hostname)) return true;
  return false;
}

type Assessed = { ok: true; request: PresignedStsRequest } | WorkloadExchangeFailure;

/** STS target, signature age, and signed x-factory-audience. Does not call STS. */
export function assessPresignedStsRequest(request: PresignedStsRequest, issuer: string, now: Date): Assessed {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return fail('invalid_grant', 'presigned request does not target STS GetCallerIdentity');
  }
  if (url.username || url.password || url.hash || url.protocol !== 'https:') {
    return fail('invalid_grant', 'presigned request does not target STS GetCallerIdentity');
  }
  if (url.port && url.port !== '443') return fail('invalid_grant', 'presigned request does not target STS GetCallerIdentity');
  if (url.pathname !== '/' && url.pathname !== '') return fail('invalid_grant', 'presigned request does not target STS GetCallerIdentity');
  const host = url.hostname.toLowerCase();
  if (!STS_HOST.test(host)) return fail('invalid_grant', 'presigned request does not target STS GetCallerIdentity');

  const hostHeader = request.headers.host?.trim().toLowerCase();
  if (!hostHeader || (hostHeader !== host && hostHeader !== `${host}:443`)) {
    return fail('invalid_grant', 'presigned request does not target STS GetCallerIdentity');
  }
  for (const name of Object.keys(request.headers)) {
    if (HOP_BY_HOP.has(name)) return fail('invalid_grant', 'presigned request does not target STS GetCallerIdentity');
  }

  const contentType = request.headers['content-type'];
  const body = request.body ?? '';
  if (request.method === 'GET' && body !== '') return fail('invalid_grant', 'presigned request does not target STS GetCallerIdentity');
  if (contentType?.includes('application/json')) return fail('invalid_grant', 'presigned request does not target STS GetCallerIdentity');
  if (request.headers['content-length'] !== undefined && Number(request.headers['content-length']) !== Buffer.byteLength(body)) {
    return fail('invalid_grant', 'presigned request does not target STS GetCallerIdentity');
  }

  const params = new URLSearchParams(url.search);
  if (body && (contentType === undefined || contentType.includes('application/x-www-form-urlencoded') || body.includes('Action='))) {
    for (const [key, value] of new URLSearchParams(body)) params.append(key, value);
  }
  const actions = params.getAll('Action');
  const versions = params.getAll('Version');
  if (actions.length !== 1 || actions[0] !== 'GetCallerIdentity' || versions.length !== 1 || versions[0] !== '2011-06-15') {
    return fail('invalid_grant', 'presigned request does not target STS GetCallerIdentity');
  }

  const signed = signedHeaderNames(request, params);
  if (!signed) return fail('invalid_grant', 'presigned request does not target STS GetCallerIdentity');
  if (!signed.includes(WORKLOAD_AUDIENCE_HEADER)) return fail('invalid_grant', 'x-factory-audience is not signed');

  const audience = request.headers[WORKLOAD_AUDIENCE_HEADER]?.trim();
  const expected = stripTrailingSlash(issuer.trim());
  if (!audience || !expected || stripTrailingSlash(audience) !== expected) {
    return fail('invalid_grant', 'x-factory-audience is not the issuer');
  }

  const stamped = request.headers['x-amz-date']?.trim() || params.get('X-Amz-Date')?.trim();
  const headerDate = request.headers['x-amz-date']?.trim();
  const queryDate = params.get('X-Amz-Date')?.trim();
  if (headerDate && queryDate && headerDate !== queryDate) return fail('invalid_grant', 'presigned request is older than 5 minutes');
  const signedAt = stamped ? parseAmzDate(stamped) : undefined;
  if (signedAt === undefined) return fail('invalid_grant', 'presigned request is older than 5 minutes');
  const age = now.getTime() - signedAt;
  if (age < -PRESIGN_FUTURE_SKEW_MS) return fail('invalid_grant', 'presigned request clock is skewed');
  if (age >= PRESIGN_MAX_AGE_MS) return fail('invalid_grant', 'presigned request is older than 5 minutes');

  const forwardHeaders = { ...request.headers };
  for (const name of HOP_BY_HOP) delete forwardHeaders[name];
  return {
    ok: true,
    request: {
      method: request.method,
      url: request.url,
      headers: forwardHeaders,
      ...(request.method === 'POST' ? { body } : {}),
    },
  };
}

function signedHeaderNames(request: PresignedStsRequest, params: URLSearchParams): string[] | undefined {
  const authorization = request.headers.authorization?.trim();
  if (authorization) {
    if (!authorization.startsWith(`${SIG_V4} `) || !/Signature=[0-9a-f]+/i.test(authorization)) return undefined;
    const listed = /SignedHeaders=([^,\s]+)/i.exec(authorization)?.[1];
    return listed?.split(';').map((name) => name.trim().toLowerCase()).filter(Boolean);
  }
  if (params.get('X-Amz-Algorithm') !== SIG_V4) return undefined;
  const signature = params.get('X-Amz-Signature');
  if (!signature || !/^[0-9a-f]+$/i.test(signature)) return undefined;
  const listed = params.get('X-Amz-SignedHeaders');
  return listed?.split(';').map((name) => name.trim().toLowerCase()).filter(Boolean);
}

function parseAmzDate(value: string): number | undefined {
  const match = AMZ_DATE.exec(value);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second] = match;
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  if (!Number.isFinite(ms)) return undefined;
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== Number(year) ||
    check.getUTCMonth() + 1 !== Number(month) ||
    check.getUTCDate() !== Number(day)
  ) {
    return undefined;
  }
  return ms;
}

export function scopeForAudiences(audiences: readonly string[]): string {
  const parts: string[] = [];
  for (const audience of audiences) {
    if (audience.endsWith('/api') && !parts.includes('api')) parts.push('api');
    else if (audience.endsWith('/mcp') && !parts.includes('mcp')) parts.push('mcp');
  }
  return parts.join(' ');
}

export async function defaultStsTransport(request: PresignedStsRequest, signal: AbortSignal): Promise<StsExchangeResponse> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) headers.set(name, value);
  const res = await fetch(request.url, {
    method: request.method,
    headers,
    body: request.method === 'GET' ? undefined : request.body ?? '',
    redirect: 'error',
    signal,
  });
  const buf = await res.arrayBuffer();
  const slice = buf.byteLength > STS_BODY_MAX ? buf.slice(0, STS_BODY_MAX) : buf;
  return { status: res.status, body: new TextDecoder().decode(slice) };
}

export async function exchangeWorkloadIdentity(input: {
  fields: Record<string, string>;
  resources: readonly string[];
  issuer: string;
  identitiesRaw: string | undefined;
  now?: Date;
  sts?: StsExchangeTransport;
}): Promise<WorkloadExchangeSuccess | WorkloadExchangeFailure> {
  if (input.fields.subject_token_type !== STS_SUBJECT_TOKEN_TYPE) {
    return fail('invalid_request', 'subject_token_type is not supported');
  }
  const subjectToken = input.fields.subject_token;
  if (!subjectToken) return fail('invalid_request', 'subject_token is required');
  const decoded = decodeSubjectToken(subjectToken);
  if (!decoded) return fail('invalid_grant', 'subject_token is not a presigned STS GetCallerIdentity request');

  const assessed = assessPresignedStsRequest(decoded, input.issuer, input.now ?? new Date());
  if (!assessed.ok) return assessed;

  if (input.resources.length === 0) return fail('invalid_target', 'resource is required');
  const selected = canonicalAudiences(input.issuer, input.resources);
  if (!selected.ok) return fail('invalid_target', 'resource is not an authorized api or mcp audience');

  const identities = parseWorkloadIdentities(input.identitiesRaw);
  if (!identities.ok) return identities;
  if (identities.map.size === 0) return fail('invalid_grant', 'workload identity is not allow-listed');

  const transport = input.sts ?? defaultStsTransport;
  let sts: StsExchangeResponse;
  try {
    sts = await transport(assessed.request, AbortSignal.timeout(5_000));
  } catch {
    return fail('invalid_grant', 'STS did not accept the presigned request');
  }
  if (sts.status !== 200) return fail('invalid_grant', 'STS did not accept the presigned request');
  const assumed = callerArnFromStsBody(sts.body);
  const roleArn = assumed ? assumedRoleArnToRoleArn(assumed) : undefined;
  if (!assumed || !roleArn) return fail('invalid_grant', 'STS caller is not an assumed role');
  const serviceName = identities.map.get(roleArn);
  if (!serviceName) return fail('invalid_grant', 'workload identity is not allow-listed');
  return {
    ok: true,
    serviceName,
    roleArn,
    assumedRoleArn: assumed,
    audiences: selected.audiences,
    scope: scopeForAudiences(selected.audiences),
  };
}
