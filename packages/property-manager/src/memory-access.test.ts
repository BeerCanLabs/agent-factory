import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryAccessUnavailableError, memoryFolder, scopedMemoryAccess } from './memory-access.js';
import { mindPolicyDocument } from './aws/iam.js';

const AWS = { FACTORY_MIND_BUCKET: 'mind', FACTORY_MEMORY_ACCESS_ROLE_ARN: 'arn:aws:iam::123456789012:role/memory' };
const fakeSts = () => {
  const asked: any[] = [];
  return { asked, sts: { send: async (c: any) => (asked.push(c.input), { Credentials: { AccessKeyId: 'AK', SecretAccessKey: 'sk', SessionToken: 'st', Expiration: new Date('2030-01-01T00:00:00Z') } }) } as any };
};
/** What the policy lets a container do with an object, as IAM matches it. */
const allows = (policy: string, action: string, resource: string) =>
  (JSON.parse(policy).Statement as any[]).some((s) => s.Action.includes(action) && s.Resource.some((r: string) => (r.endsWith('*') ? resource.startsWith(r.slice(0, -1)) : r === resource)));

describe('RT9 access limited to one memory folder', () => {
  it('RT9 a team has a folder no agent can own, and ids that could leave it are refused', () => {
    assert.equal(memoryFolder('cody'), 'cody');
    assert.equal(memoryFolder('cody', 'red'), '.teams/cody/red');
    for (const bad of ['', '..', 'a/b', 'A', '*', 'a.b', '-a', 'x'.repeat(64)]) assert.throws(() => memoryFolder('cody', bad), /invalid team id/);
    for (const bad of ['.teams', 'a/b', '*']) assert.throws(() => memoryFolder(bad, 'red'), /invalid mind prefix/);
  });

  it('RT9 AWS: the session policy opens team A and refuses team B, the agent’s own folder and other agents', async () => {
    const { sts, asked } = fakeSts();
    const got = await scopedMemoryAccess('cody', 'a', { env: AWS, sts });
    assert.equal(got.prefix, '.teams/cody/a');
    assert.equal(got.access?.kind, 'aws');
    assert.equal(asked[0].RoleArn, AWS.FACTORY_MEMORY_ACCESS_ROLE_ARN);
    const at = (key: string) => `arn:aws:s3:::mind/${key}`;
    for (const action of ['s3:GetObject', 's3:PutObject', 's3:DeleteObject']) {
      assert.ok(allows(asked[0].Policy, action, at('.teams/cody/a/volumes/x')));
      for (const other of ['.teams/cody/b/x', '.teams/cody/ab/x', '.teams/other/a/x', 'cody/x']) assert.equal(allows(asked[0].Policy, action, at(other)), false, other);
    }
    assert.deepEqual(JSON.parse(asked[0].Policy).Statement[1].Condition.StringLike['s3:prefix'], ['.teams/cody/a/', '.teams/cody/a/*']);
    // The agent's standing role reaches no team's folder at all.
    assert.equal(allows(mindPolicyDocument('mind', 'cody'), 's3:GetObject', at('.teams/cody/a/x')), false);
  });

  it('RT9 AWS: without a team it is the agent’s own folder, by its recorded name', async () => {
    const { sts, asked } = fakeSts();
    assert.equal((await scopedMemoryAccess('cody', undefined, { env: AWS, sts, memoryPrefix: 'old-name' })).prefix, 'old-name');
    assert.ok(allows(asked[0].Policy, 's3:GetObject', 'arn:aws:s3:::mind/old-name/x'));
    assert.equal(allows(asked[0].Policy, 's3:GetObject', 'arn:aws:s3:::mind/.teams/old-name/a/x'), false);
  });

  it('RT9 AWS: with no role to limit access from, nothing wider is given', async () => {
    await assert.rejects(scopedMemoryAccess('cody', 'a', { env: { FACTORY_MIND_BUCKET: 'mind' } }), MemoryAccessUnavailableError);
  });

  it('RT9 Google Cloud: the token is exchanged for one limited to the folder, and an unlimited one is never passed on', async () => {
    let sent: URLSearchParams | undefined;
    const env = { MEMORY_STORE_URI: 'gcs://mind' };
    const sourceToken = async () => ({ token: 'whole-bucket' });
    const answer = (status: number, body: unknown) => (async (_u: string, init: any) => ((sent = init.body), new Response(JSON.stringify(body), { status }))) as unknown as typeof fetch;
    const got = await scopedMemoryAccess('cody', 'a', { env, sourceToken, fetch: answer(200, { access_token: 'narrow', expires_in: 1200 }) });
    assert.deepEqual([got.access?.kind, (got.access as any).token], ['gcp', 'narrow']);
    const rule = JSON.parse(sent!.get('options')!).accessBoundary.accessBoundaryRules[0];
    assert.equal(rule.availableResource, '//storage.googleapis.com/projects/_/buckets/mind');
    assert.match(rule.availabilityCondition.expression, /objects\/\.teams\/cody\/a\/'\)/);
    assert.match(rule.availabilityCondition.expression, /objectListPrefix', ''\)\.startsWith\('\.teams\/cody\/a\/'\)/);
    await assert.rejects(scopedMemoryAccess('cody', 'a', { env, sourceToken, fetch: answer(403, {}) }), /token exchange failed: 403/);
    await assert.rejects(scopedMemoryAccess('cody', 'a', { env, sourceToken, fetch: answer(200, { access_token: 'whole-bucket' }) }), /no limited token/);
  });

  it('RT9 a folder store has no credential: the runtime mounts the one folder', async () => {
    assert.deepEqual(await scopedMemoryAccess('cody', 'a', { env: {} }), { prefix: '.teams/cody/a' });
  });
});
