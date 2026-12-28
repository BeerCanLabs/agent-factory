import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { bedrockAccess, cloudModelSuggestion, detectCloudProviders, listBedrockModels, listVertexModels, resolveAwsRegion } from './cloud-models.js';

const AWS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-example' };

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('detectCloudProviders', () => {
  it('offers Bedrock first on ECS, with Vertex not configured', async () => {
    const ps = await detectCloudProviders({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/creds', AWS_REGION: 'us-east-1' });
    assert.equal(ps[0].id, 'bedrock');
    assert.equal(ps[0].native, true);
    assert.equal(ps[0].configured, true);
    assert.equal(ps[0].region, 'us-east-1');
    assert.equal(ps[1].id, 'vertex');
    assert.equal(ps[1].configured, false);
    assert.match(ps[1].reason ?? '', /Google Cloud/);
  });

  it('offers Vertex first on GCP, with Bedrock not configured', async () => {
    const ps = await detectCloudProviders({ FACTORY_GCP_PROJECT: 'proj', FACTORY_GCP_REGION: 'us-east1' });
    assert.deepEqual(
      ps.map((p) => [p.id, p.native, p.configured]),
      [
        ['vertex', true, true],
        ['bedrock', false, false],
      ],
    );
    assert.equal(ps[0].project, 'proj');
    assert.equal(ps[0].region, 'us-east1');
  });

  it('reads the region from ECS task metadata when AWS_REGION is unset', async () => {
    const fetchFn = (async (url: string) => {
      assert.equal(url, 'http://meta/v4/task');
      return jsonRes({ TaskARN: 'arn:aws:ecs:eu-west-1:123:task/c/abc' });
    }) as unknown as typeof fetch;
    assert.equal(await resolveAwsRegion({ ECS_CONTAINER_METADATA_URI_V4: 'http://meta/v4' }, fetchFn), 'eu-west-1');
    const ps = await detectCloudProviders({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/c', ECS_CONTAINER_METADATA_URI_V4: 'http://meta/v4' }, fetchFn);
    assert.equal(ps[0].region, 'eu-west-1');
  });
});

describe('bedrockAccess', () => {
  const ok = { agreementAvailability: { status: 'AVAILABLE' }, authorizationStatus: 'AUTHORIZED', entitlementAvailability: 'AVAILABLE', regionAvailability: 'AVAILABLE' };
  it('maps the availability answer to an access status an admin can act on', () => {
    assert.equal(bedrockAccess(ok, 'us-east-1').access, 'available');
    const gated = bedrockAccess({ ...ok, agreementAvailability: { status: 'NOT_AVAILABLE' } }, 'us-east-1');
    assert.equal(gated.access, 'needs_access');
    assert.match(gated.accessNote ?? '', /request access/);
    assert.match(gated.enableUrl ?? '', /us-east-1\.console\.aws\.amazon\.com\/bedrock/);
    assert.equal(bedrockAccess({ ...ok, authorizationStatus: 'NOT_AUTHORIZED' }, 'us-east-1').access, 'needs_access');
    assert.equal(bedrockAccess({ ...ok, regionAvailability: 'NOT_AVAILABLE' }, 'us-east-1').access, 'unavailable');
    assert.equal(bedrockAccess(undefined, 'us-east-1').access, 'unknown');
  });
});

describe('cloudModelSuggestion', () => {
  it('strips geography, vendor, version and date from cloud ids', () => {
    assert.equal(cloudModelSuggestion('us.anthropic.claude-haiku-4-5-20251001-v1:0').suggestedFriendlyName, 'claude-haiku-4-5');
    assert.equal(cloudModelSuggestion('amazon.nova-lite-v1:0').suggestedFriendlyName, 'nova-lite');
    assert.equal(cloudModelSuggestion('gemini-3.1-flash-lite').suggestedFriendlyName, 'gemini-3.1-flash-lite');
    assert.equal(cloudModelSuggestion('claude-haiku-4-5@20251001').suggestedFriendlyName, 'claude-haiku-4-5');
  });
  it('carries a reference price only for an exact match', () => {
    assert.ok(cloudModelSuggestion('gemini-2.5-flash').suggestedPrice);
    assert.equal(cloudModelSuggestion('gemini-2.5-flash-lite').suggestedPrice, undefined);
  });
});

describe('listBedrockModels', () => {
  it('lists on-demand models and the region geography profile for profile-only models, with access per model', async () => {
    const seen: string[] = [];
    const fetchFn = (async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push(url.pathname + url.search);
      const auth = (init?.headers as Record<string, string>)['authorization'];
      assert.match(auth, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/bedrock\/aws4_request/);
      if (url.pathname === '/foundation-models') {
        assert.equal(url.searchParams.get('byOutputModality'), 'TEXT');
        return jsonRes({
          modelSummaries: [
            { modelId: 'amazon.nova-lite-v1:0', modelName: 'Nova Lite', providerName: 'Amazon', outputModalities: ['TEXT'], inferenceTypesSupported: ['ON_DEMAND'], modelLifecycle: { status: 'ACTIVE' } },
            { modelId: 'anthropic.claude-haiku-4-5-20251001-v1:0', modelName: 'Claude Haiku 4.5', providerName: 'Anthropic', outputModalities: ['TEXT'], inferenceTypesSupported: ['INFERENCE_PROFILE'] },
            { modelId: 'amazon.titan-embed-text-v2:0', providerName: 'Amazon', outputModalities: ['TEXT'], inferenceTypesSupported: ['ON_DEMAND'] },
            { modelId: 'meta.llama2-13b-chat-v1', providerName: 'Meta', outputModalities: ['TEXT'], inferenceTypesSupported: ['ON_DEMAND'], modelLifecycle: { status: 'LEGACY' } },
            { modelId: 'amazon.nova-pro-v1:0:300k', providerName: 'Amazon', outputModalities: ['TEXT'], inferenceTypesSupported: ['PROVISIONED'] },
          ],
        });
      }
      if (url.pathname === '/inference-profiles') {
        return jsonRes({
          inferenceProfileSummaries: [
            { inferenceProfileId: 'global.anthropic.claude-haiku-4-5-20251001-v1:0', status: 'ACTIVE', models: [{ modelArn: 'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0' }] },
            { inferenceProfileId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', inferenceProfileName: 'US Claude Haiku 4.5', status: 'ACTIVE', models: [{ modelArn: 'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0' }] },
          ],
        });
      }
      if (url.pathname.startsWith('/foundation-model-availability/')) {
        const id = decodeURIComponent(url.pathname.split('/').pop()!);
        const gated = id.startsWith('anthropic.');
        return jsonRes({ agreementAvailability: { status: gated ? 'NOT_AVAILABLE' : 'AVAILABLE' }, authorizationStatus: 'AUTHORIZED', entitlementAvailability: 'AVAILABLE', regionAvailability: 'AVAILABLE' });
      }
      return jsonRes({ message: 'unexpected' }, 404);
    }) as unknown as typeof fetch;

    const models = await listBedrockModels({ region: 'us-east-1', credentials: async () => AWS, endpoint: () => 'https://bedrock.test', fetch: fetchFn });
    assert.deepEqual(
      models.map((m) => [m.id, m.access, m.provider, m.region]),
      [
        ['amazon.nova-lite-v1:0', 'available', 'bedrock-converse', 'us-east-1'],
        ['us.anthropic.claude-haiku-4-5-20251001-v1:0', 'needs_access', 'bedrock-converse', 'us-east-1'],
      ],
    );
    assert.equal(models[1].name, 'US Claude Haiku 4.5');
    assert.equal(models[1].suggestedFriendlyName, 'claude-haiku-4-5');
    assert.ok(seen.some((p) => p.startsWith('/foundation-model-availability/anthropic.claude-haiku-4-5-20251001-v1')));
  });

  it('marks access unknown when the availability check is refused (an install without the grant)', async () => {
    const fetchFn = (async (input: URL | string) => {
      const url = new URL(String(input));
      if (url.pathname === '/foundation-models') return jsonRes({ modelSummaries: [{ modelId: 'amazon.nova-micro-v1:0', providerName: 'Amazon', outputModalities: ['TEXT'], inferenceTypesSupported: ['ON_DEMAND'] }] });
      if (url.pathname === '/inference-profiles') return jsonRes({ message: 'denied' }, 403);
      return jsonRes({ message: 'not authorized' }, 403);
    }) as unknown as typeof fetch;
    const models = await listBedrockModels({ region: 'us-east-1', credentials: async () => AWS, endpoint: () => 'https://bedrock.test', fetch: fetchFn });
    assert.equal(models.length, 1);
    assert.equal(models[0].access, 'unknown');
    assert.match(models[0].accessNote ?? '', /GetFoundationModelAvailability/);
  });

  it('reports a refused listing as a permission error', async () => {
    const fetchFn = (async () => jsonRes({ message: 'User is not authorized to perform: bedrock:ListFoundationModels' }, 403)) as unknown as typeof fetch;
    await assert.rejects(
      listBedrockModels({ region: 'us-east-1', credentials: async () => AWS, endpoint: () => 'https://bedrock.test', fetch: fetchFn }),
      (e: Error & { status?: number }) => e.status === 403 && /ListFoundationModels/.test(e.message),
    );
  });
});

describe('listVertexModels', () => {
  it('lists Gemini and Claude chat models, regional where offered, else global', async () => {
    const calls: string[] = [];
    const fetchFn = (async (input: string, init?: RequestInit) => {
      const u = new URL(input);
      calls.push(`${u.host}${u.pathname}`);
      assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer tok');
      const regional = u.host.startsWith('us-east1-');
      if (u.pathname.endsWith('/publishers/google/models')) {
        return jsonRes({
          publisherModels: regional
            ? [{ name: 'publishers/google/models/gemini-2.5-flash', launchStage: 'GA' }, { name: 'publishers/google/models/text-embedding-005', launchStage: 'GA' }]
            : [
                { name: 'publishers/google/models/gemini-2.5-flash', launchStage: 'GA' },
                { name: 'publishers/google/models/gemini-4-argon', launchStage: 'GA' },
                { name: 'publishers/google/models/alphafold3', launchStage: 'GA' },
                { name: 'publishers/google/models/gemini-2.5-pro-exp-03-25', launchStage: 'EXPERIMENTAL' },
                { name: 'publishers/google/models/gemini-2.5-flash-tts', launchStage: 'GA' },
                { name: 'publishers/google/models/gemini-3.1-flash-image', launchStage: 'GA' },
              ],
        });
      }
      return jsonRes({ publisherModels: regional ? [] : [{ name: 'publishers/anthropic/models/claude-haiku-4-5', versionId: '20251001', launchStage: 'GA' }] });
    }) as unknown as typeof fetch;
    const models = await listVertexModels({ project: 'proj', region: 'us-east1', accessToken: async () => 'tok', fetch: fetchFn, endpoint: (l) => (l === 'global' ? 'https://global.test' : `https://${l}-vertex.test`) });
    assert.deepEqual(
      models.map((m) => [m.id, m.provider, m.region, m.access]),
      [
        ['gemini-2.5-flash', 'vertex-gemini', 'us-east1', 'available'],
        ['gemini-4-argon', 'vertex-gemini', 'global', 'available'],
        ['claude-haiku-4-5@20251001', 'vertex-anthropic', 'global', 'unknown'],
      ],
    );
    assert.match(models[2].enableUrl ?? '', /model-garden\/claude-haiku-4-5\?project=proj/);
    assert.equal(calls.length, 4);
  });

  it('retries without the project header when a service account may not bill to it', async () => {
    let n = 0;
    const fetchFn = (async (_input: string, init?: RequestInit) => {
      n += 1;
      const h = init?.headers as Record<string, string>;
      if (h['x-goog-user-project']) return jsonRes({ error: { message: 'USER_PROJECT_DENIED' } }, 403);
      return jsonRes({ publisherModels: [{ name: 'publishers/google/models/gemini-2.5-pro' }] });
    }) as unknown as typeof fetch;
    const models = await listVertexModels({ project: 'p', region: 'global', publishers: ['google'], accessToken: async () => 't', fetch: fetchFn });
    assert.deepEqual(models.map((m) => m.id), ['gemini-2.5-pro']);
    assert.equal(n, 2);
  });
});
