/**
 * One-click cloud model services (epic #1002 item 17): AWS Bedrock and Google Vertex AI.
 *
 * The factory already runs with a cloud identity (the gatekeeper-egress task role on AWS, its VM service account on
 * GCP), so these providers need no API key. This module answers three questions with that identity alone:
 *   1. which cloud model services this runtime can use (`detectCloudProviders`),
 *   2. which chat models each one offers in this deployment's region (`listBedrockModels`, `listVertexModels`),
 *   3. whether each model is usable now, and if not, how an admin turns it on (the `access` fields).
 *
 * Nothing here reads a secret, and nothing here invokes a model: listing and access checks are free control-plane calls.
 */
import { signV4, awsCredentialsFromEnv, type AwsCredentials } from './sigv4.js';
import { modelCapabilities } from './capabilities.js';
import { resolveModelReference } from './discovery.js';
import { gcpAccessTokenFromEnv } from './models.js';

export type CloudProviderId = 'bedrock' | 'vertex';

export type CloudProviderInfo = {
  id: CloudProviderId;
  name: string;
  cloud: 'aws' | 'gcp';
  /** The factory runs on this cloud: offer this provider first. */
  native: boolean;
  /** The runtime has an identity and location for it, so a scan can run. */
  configured: boolean;
  region?: string;
  project?: string;
  /** Why the provider is not configured, in words an admin can act on. */
  reason?: string;
};

/**
 * available: the runtime identity can call it now.
 * needs_access: the cloud account must turn it on first (see `accessNote` / `enableUrl`).
 * unavailable: not offered in this region.
 * unknown: the cloud gives no free way to check; try it after admitting (the console's probe) or follow `enableUrl`.
 */
export type CloudModelAccess = 'available' | 'needs_access' | 'unavailable' | 'unknown';

export type CloudModel = {
  /** The id the adapter calls (a Bedrock model or inference-profile id, or a Vertex publisher model id). */
  id: string;
  name: string;
  /** Catalog `provider` (adapter key) to admit it with. */
  provider: 'bedrock-converse' | 'vertex-gemini' | 'vertex-anthropic';
  /** Model maker, e.g. Anthropic, Amazon, Google. */
  vendor: string;
  /** Catalog `region` to admit it with. */
  region: string;
  access: CloudModelAccess;
  accessNote?: string;
  enableUrl?: string;
  launchStage?: string;
  suggestedFriendlyName: string;
  suggestedPrice?: { inputPerMTok: number; outputPerMTok: number };
};

type Env = Record<string, string | undefined>;

function awsHasIdentity(env: Env): boolean {
  return Boolean(
    (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) || env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
  );
}

/** The AWS region from the environment, or (ECS without AWS_REGION) from the task metadata endpoint. */
export async function resolveAwsRegion(env: Env = process.env, doFetch: typeof fetch = fetch): Promise<string | undefined> {
  const fromEnv = env.AWS_REGION || env.AWS_DEFAULT_REGION;
  if (fromEnv) return fromEnv;
  const meta = env.ECS_CONTAINER_METADATA_URI_V4 || env.ECS_CONTAINER_METADATA_URI;
  if (!meta) return undefined;
  try {
    const res = await doFetch(`${meta.replace(/\/$/, '')}/task`, { signal: AbortSignal.timeout(2_000) });
    if (!res.ok) return undefined;
    const j = (await res.json()) as { TaskARN?: string; AvailabilityZone?: string };
    const fromArn = j.TaskARN?.split(':')[3];
    if (fromArn) return fromArn;
    return j.AvailabilityZone?.replace(/[a-z]$/, '');
  } catch {
    return undefined;
  }
}

function gcpProject(env: Env): string | undefined {
  return env.FACTORY_GCP_PROJECT || env.FACTORY_SECRETS_GCP_PROJECT || env.GOOGLE_CLOUD_PROJECT || undefined;
}

/** Which cloud model services this runtime can use. The cloud the factory runs on comes first. */
export async function detectCloudProviders(env: Env = process.env, doFetch: typeof fetch = fetch): Promise<CloudProviderInfo[]> {
  const project = gcpProject(env);
  const onEcs = Boolean(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || env.AWS_CONTAINER_CREDENTIALS_FULL_URI || env.ECS_CONTAINER_METADATA_URI_V4);
  const awsIdentity = awsHasIdentity(env);
  const awsRegion = awsIdentity || onEcs ? await resolveAwsRegion(env, doFetch) : undefined;
  const bedrock: CloudProviderInfo = {
    id: 'bedrock',
    name: 'AWS Bedrock',
    cloud: 'aws',
    native: onEcs,
    configured: awsIdentity && Boolean(awsRegion),
    ...(awsRegion ? { region: awsRegion } : {}),
  };
  if (!bedrock.configured) {
    bedrock.reason = !awsIdentity
      ? 'This factory has no AWS identity. Bedrock is offered when the factory runs on AWS.'
      : 'The AWS region is unknown (set AWS_REGION on the gatekeeper-egress).';
  }
  const vertex: CloudProviderInfo = {
    id: 'vertex',
    name: 'Google Vertex AI',
    cloud: 'gcp',
    native: !onEcs && Boolean(project),
    configured: Boolean(project),
    ...(project ? { project, region: env.FACTORY_GCP_REGION || 'us-central1' } : {}),
  };
  if (!vertex.configured) vertex.reason = 'This factory has no Google Cloud project. Vertex AI is offered when the factory runs on Google Cloud.';
  return [bedrock, vertex].sort((a, b) => Number(b.native) - Number(a.native) || Number(b.configured) - Number(a.configured));
}

/** Catalog-friendly name and reference price for a cloud model id (only an exact reference match carries a price). */
export function cloudModelSuggestion(id: string): { suggestedFriendlyName: string; suggestedPrice?: { inputPerMTok: number; outputPerMTok: number } } {
  const base = id
    .replace(/^(us-gov|us|eu|apac|ap|ca|jp|au|global)\.(?=[a-z])/, '')
    .replace(/^[a-z][a-z0-9-]*\.(?=[a-z])/, '')
    .replace(/-v\d+(:\d+)?$/, '')
    .replace(/@.*$/, '')
    .replace(/-\d{8}$/, '');
  const name = base.replace(/[^A-Za-z0-9._:@/-]+/g, '-').slice(0, 120) || id.slice(0, 120);
  const direct = resolveModelReference(id);
  const ref = direct.price && direct.friendlyName === name ? direct : resolveModelReference(name);
  return { suggestedFriendlyName: name, ...(ref.price && ref.friendlyName === name ? { suggestedPrice: ref.price } : {}) };
}

class CloudListError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
export { CloudListError };

async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 300) };
  }
}

// ---------------------------------------------------------------------------------------------
// AWS Bedrock

export type BedrockListOptions = {
  region: string;
  credentials?: () => Promise<AwsCredentials>;
  /** Control-plane base URL for a region; tests point it at a fake. */
  endpoint?: (region: string) => string;
  fetch?: typeof fetch;
  /** Access checks run this many at a time (default 8). */
  concurrency?: number;
};

type BedrockSummary = {
  modelId: string;
  modelName?: string;
  providerName?: string;
  outputModalities?: string[];
  inferenceTypesSupported?: string[];
  modelLifecycle?: { status?: string };
};
type BedrockProfile = { inferenceProfileId: string; inferenceProfileName?: string; status?: string; models?: Array<{ modelArn?: string }> };
type BedrockAvailability = {
  agreementAvailability?: { status?: string; errorMessage?: string };
  authorizationStatus?: string;
  entitlementAvailability?: string;
  regionAvailability?: string;
};

/** The geography prefix of the region's cross-region inference profiles (us-east-1 -> us.). */
function geoPrefix(region: string): string {
  if (region.startsWith('us-gov-')) return 'us-gov.';
  if (region.startsWith('us-')) return 'us.';
  if (region.startsWith('eu-')) return 'eu.';
  if (region.startsWith('ap-northeast-1')) return 'jp.';
  if (region.startsWith('ap-southeast-2') || region.startsWith('ap-southeast-4')) return 'au.';
  if (region.startsWith('ap-')) return 'apac.';
  if (region.startsWith('ca-')) return 'ca.';
  return '';
}

export function bedrockAccess(a: BedrockAvailability | undefined, region: string): { access: CloudModelAccess; accessNote?: string; enableUrl?: string } {
  const enableUrl = `https://${region}.console.aws.amazon.com/bedrock/home?region=${region}#/model-catalog`;
  if (!a) return { access: 'unknown', accessNote: 'The access check did not answer. Grant bedrock:GetFoundationModelAvailability to the gatekeeper-egress role, or check the model in the Bedrock console.', enableUrl };
  if (a.regionAvailability === 'NOT_AVAILABLE') return { access: 'unavailable', accessNote: `Not offered in ${region}.` };
  if (a.authorizationStatus === 'NOT_AUTHORIZED') {
    return { access: 'needs_access', accessNote: 'An IAM or organization policy denies this model to the factory. Ask your AWS administrator to allow it.', enableUrl };
  }
  const agreement = a.agreementAvailability?.status;
  if (agreement === 'PENDING') return { access: 'needs_access', accessNote: 'Model access was requested and is pending in the Bedrock console.', enableUrl };
  if (agreement === 'NOT_AVAILABLE' || a.entitlementAvailability === 'NOT_AVAILABLE') {
    return {
      access: 'needs_access',
      accessNote: "Not turned on for this AWS account yet. Open the model in the Bedrock console's model catalog and request access (some providers, such as Anthropic, ask for a short use-case form first).",
      enableUrl,
    };
  }
  if (agreement === 'ERROR') return { access: 'unknown', accessNote: a.agreementAvailability?.errorMessage?.slice(0, 200) || 'Bedrock reported an access error for this model.', enableUrl };
  return { access: 'available' };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

/**
 * The text-chat models Bedrock offers in `region`: foundation models callable on demand, and for models that run only
 * through a cross-region inference profile, that region's geography profile (else the global one). Each carries the
 * account's access status from GetFoundationModelAvailability.
 */
export async function listBedrockModels(opts: BedrockListOptions): Promise<CloudModel[]> {
  const region = opts.region;
  const creds = opts.credentials ?? awsCredentialsFromEnv();
  const doFetch = opts.fetch ?? fetch;
  const base = (opts.endpoint ?? ((r: string) => `https://bedrock.${r}.amazonaws.com`))(region).replace(/\/$/, '');
  let c: AwsCredentials;
  try {
    c = await creds();
  } catch {
    throw new CloudListError(503, 'the factory has no AWS credentials');
  }
  const get = async (path: string): Promise<Response> => {
    const url = new URL(`${base}${path}`);
    const headers = signV4({ method: 'GET', url, headers: { accept: 'application/json' }, body: '' }, c, { region, service: 'bedrock' });
    delete headers['host'];
    return doFetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(15_000) });
  };

  const fmRes = await get('/foundation-models?byOutputModality=TEXT');
  const fmBody = await readJson(fmRes);
  if (!fmRes.ok) throw new CloudListError(fmRes.status === 403 ? 403 : 502, `ListFoundationModels: ${String(fmBody?.message ?? fmRes.status).slice(0, 200)}`);
  const summaries: BedrockSummary[] = Array.isArray(fmBody?.modelSummaries) ? fmBody.modelSummaries : [];

  const profiles: BedrockProfile[] = [];
  let token: string | undefined;
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ maxResults: '1000', typeEquals: 'SYSTEM_DEFINED' });
    if (token) q.set('nextToken', token);
    const r = await get(`/inference-profiles?${q.toString()}`);
    const b = await readJson(r);
    if (!r.ok) break; // Profiles only add ids for profile-only models; on-demand models still list.
    if (Array.isArray(b?.inferenceProfileSummaries)) profiles.push(...b.inferenceProfileSummaries);
    token = typeof b?.nextToken === 'string' && b.nextToken ? b.nextToken : undefined;
    if (!token) break;
  }

  const chat = summaries.filter(
    (m) =>
      m.modelId &&
      (m.outputModalities ?? []).includes('TEXT') &&
      (m.modelLifecycle?.status ?? 'ACTIVE') === 'ACTIVE' &&
      !/embed|rerank|sonic/i.test(m.modelId) &&
      // Bedrock lists provisioned-only variants (":28k", ":mm") that cannot be called on demand.
      !/:\d+k$|:mm$/.test(m.modelId),
  );
  const geo = geoPrefix(region);
  type Pick = { summary: BedrockSummary; id: string; name: string };
  const picks: Pick[] = [];
  for (const m of chat) {
    const types = m.inferenceTypesSupported ?? [];
    if (types.includes('ON_DEMAND')) {
      picks.push({ summary: m, id: m.modelId, name: m.modelName ?? m.modelId });
      continue;
    }
    if (!types.includes('INFERENCE_PROFILE')) continue;
    const fmArn = `arn:aws:bedrock:${region}::foundation-model/${m.modelId}`;
    const matching = profiles.filter((p) => (p.status ?? 'ACTIVE') === 'ACTIVE' && (p.models ?? []).some((x) => x.modelArn === fmArn));
    const chosen = (geo && matching.find((p) => p.inferenceProfileId.startsWith(geo))) || matching.find((p) => p.inferenceProfileId.startsWith('global.'));
    if (chosen) picks.push({ summary: m, id: chosen.inferenceProfileId, name: chosen.inferenceProfileName ?? m.modelName ?? chosen.inferenceProfileId });
  }

  const availability = await mapLimit(picks, opts.concurrency ?? 8, async (p): Promise<BedrockAvailability | undefined> => {
    try {
      const r = await get(`/foundation-model-availability/${encodeURIComponent(p.summary.modelId)}`);
      if (!r.ok) return undefined;
      return (await r.json()) as BedrockAvailability;
    } catch {
      return undefined;
    }
  });

  return picks
    .map((p, i) => ({
      id: p.id,
      name: p.name,
      provider: 'bedrock-converse' as const,
      vendor: p.summary.providerName ?? 'Unknown',
      region,
      ...bedrockAccess(availability[i], region),
      ...cloudModelSuggestion(p.id),
    }))
    .sort(byAccessThenName);
}

// ---------------------------------------------------------------------------------------------
// Google Vertex AI

export type VertexListOptions = {
  project: string;
  region: string;
  accessToken?: () => Promise<string>;
  /** Base URL for a location ('global' or a region); tests point it at a fake. */
  endpoint?: (location: string) => string;
  fetch?: typeof fetch;
  /** Publishers to list (default google and anthropic). */
  publishers?: string[];
};

type PublisherModel = { name?: string; versionId?: string; launchStage?: string };

const VERTEX_PUBLISHER: Record<string, { provider: CloudModel['provider']; vendor: string }> = {
  google: { provider: 'vertex-gemini', vendor: 'Google' },
  anthropic: { provider: 'vertex-anthropic', vendor: 'Anthropic' },
};

/**
 * The chat models Vertex AI offers this project: Gemini and partner models (Claude) from the publisher model list,
 * in the deployment region where offered, else on the global endpoint.
 */
export async function listVertexModels(opts: VertexListOptions): Promise<CloudModel[]> {
  const doFetch = opts.fetch ?? fetch;
  const getToken = opts.accessToken ?? (() => gcpAccessTokenFromEnv(doFetch));
  const endpoint = opts.endpoint ?? ((loc: string) => (loc === 'global' ? 'https://aiplatform.googleapis.com' : `https://${loc}-aiplatform.googleapis.com`));
  let token: string;
  try {
    token = await getToken();
  } catch {
    throw new CloudListError(503, 'the factory has no Google Cloud credentials');
  }
  const list = async (location: string, publisher: string): Promise<PublisherModel[]> => {
    const out: PublisherModel[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams({ pageSize: '200' });
      if (pageToken) q.set('pageToken', pageToken);
      const listUrl = `${endpoint(location).replace(/\/$/, '')}/v1beta1/publishers/${publisher}/models?${q.toString()}`;
      // The project header bills the call to this project (needed for user credentials). A service account without
      // serviceusage.services.use is refused with it, and is billed to its own project without it.
      let res = await doFetch(listUrl, { headers: { authorization: `Bearer ${token}`, 'x-goog-user-project': opts.project }, signal: AbortSignal.timeout(15_000) });
      if (res.status === 403) res = await doFetch(listUrl, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
      const body = await readJson(res);
      if (!res.ok) throw new CloudListError(res.status === 403 ? 403 : 502, `Vertex publisher models (${publisher}, ${location}): ${String(body?.error?.message ?? res.status).slice(0, 200)}`);
      if (Array.isArray(body?.publisherModels)) out.push(...body.publisherModels);
      pageToken = typeof body?.nextPageToken === 'string' && body.nextPageToken ? body.nextPageToken : undefined;
      if (!pageToken) break;
    }
    return out;
  };

  const models: CloudModel[] = [];
  for (const publisher of opts.publishers ?? ['google', 'anthropic']) {
    const meta = VERTEX_PUBLISHER[publisher];
    if (!meta) continue;
    const regional = opts.region === 'global' ? [] : await list(opts.region, publisher);
    const global = await list('global', publisher);
    const regionalIds = new Set(regional.map((m) => m.name?.split('/').pop()));
    const seen = new Set<string>();
    for (const m of [...regional, ...global]) {
      const base = m.name?.split('/').pop();
      if (!base || seen.has(base)) continue;
      seen.add(base);
      const stage = m.launchStage ?? 'GA';
      if (stage === 'EXPERIMENTAL' || stage === 'DEPRECATED') continue;
      if ((publisher === 'google' && !/^gemini-/i.test(base)) || (publisher === 'anthropic' && !/^claude-/i.test(base))) continue;
      if (modelCapabilities(base).kind !== 'chat' || /embedding|tts|live|transcribe|translate|native-audio|image/i.test(base)) continue;
      const id = publisher === 'anthropic' && m.versionId && m.versionId !== 'default' ? `${base}@${m.versionId}` : base;
      const location = regionalIds.has(base) ? opts.region : 'global';
      const partner = publisher !== 'google';
      models.push({
        id,
        name: base,
        provider: meta.provider,
        vendor: meta.vendor,
        region: location,
        launchStage: stage,
        ...(partner
          ? {
              access: 'unknown' as const,
              accessNote:
                'Partner model: enable it once for this project in Vertex AI Model Garden (accept the terms), and check the project has quota for it. Google offers no free check, so probe it after admitting.',
              enableUrl: `https://console.cloud.google.com/vertex-ai/publishers/${publisher}/model-garden/${base}?project=${encodeURIComponent(opts.project)}`,
            }
          : { access: 'available' as const }),
        ...cloudModelSuggestion(base),
      });
    }
  }
  return models.sort(byAccessThenName);
}

const ACCESS_ORDER: Record<CloudModelAccess, number> = { available: 0, unknown: 1, needs_access: 2, unavailable: 3 };
function byAccessThenName(a: CloudModel, b: CloudModel): number {
  return ACCESS_ORDER[a.access] - ACCESS_ORDER[b.access] || a.vendor.localeCompare(b.vendor) || a.name.localeCompare(b.name);
}
