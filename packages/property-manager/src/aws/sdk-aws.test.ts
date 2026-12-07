import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { deleteAgentEcrImages, sdkEcrExec } from './ecr.js';
import { awsMindProbe } from './iam.js';

const fakeClient = (reply: (name: string, input: any) => unknown) => {
  const sent: Array<{ name: string; input: any }> = [];
  return {
    sent,
    client: {
      async send(cmd: any, opts?: { abortSignal?: AbortSignal }) {
        assert.ok(opts?.abortSignal, 'every call carries a timeout signal');
        sent.push({ name: cmd.constructor.name, input: cmd.input });
        const r = reply(cmd.constructor.name, cmd.input);
        if (r instanceof Error) throw r;
        return r;
      },
    },
  };
};

describe('#726: ECR and the mind probe without an `aws` subprocess', () => {
  it('ecr list-images pages through the SDK and answers the CLI shape', async () => {
    const { client, sent } = fakeClient((_n, input) => (input.nextToken ? { imageIds: [{ imageTag: 'b' }] } : { imageIds: [{ imageTag: 'a' }], nextToken: 'n' }));
    const { stdout } = await sdkEcrExec('aws', ['ecr', 'list-images', '--repository-name', 'repo', '--filter', 'tagStatus=TAGGED', '--output', 'json', '--registry-id', '123456789012', '--region', 'us-east-1'], client);
    assert.deepEqual(JSON.parse(stdout).imageIds, [{ imageTag: 'a' }, { imageTag: 'b' }]);
    assert.deepEqual(sent[0].input, { repositoryName: 'repo', registryId: '123456789012', filter: { tagStatus: 'TAGGED' } });
    assert.equal(sent[1].input.nextToken, 'n');
  });

  it('ecr batch-delete-image maps imageTag= and imageDigest= ids', async () => {
    const { client, sent } = fakeClient(() => ({ imageIds: [{ imageTag: 'ada-aaaaaaaaaaaa' }], failures: [] }));
    const { stdout } = await sdkEcrExec('aws', ['ecr', 'batch-delete-image', '--repository-name', 'repo', '--image-ids', 'imageTag=ada-aaaaaaaaaaaa', 'imageDigest=sha256:abc', '--output', 'json'], client);
    assert.deepEqual(JSON.parse(stdout).imageIds, [{ imageTag: 'ada-aaaaaaaaaaaa' }]);
    assert.deepEqual(sent[0].input, { repositoryName: 'repo', imageIds: [{ imageTag: 'ada-aaaaaaaaaaaa' }, { imageDigest: 'sha256:abc' }] });
  });

  it('SDK errors keep the name deleteAgentEcrImages matches on; other calls and timeouts fail cleanly', async () => {
    const { client } = fakeClient(() => Object.assign(new Error('The repository does not exist'), { name: 'RepositoryNotFoundException' }));
    await assert.rejects(sdkEcrExec('aws', ['ecr', 'list-images', '--repository-name', 'r'], client), /RepositoryNotFoundException/);
    await assert.rejects(sdkEcrExec('aws', ['ecr', 'describe-repositories'], client), /unsupported/);
    await assert.rejects(sdkEcrExec('docker', ['ecr'], client), /unsupported/);
    const hanging = { send: () => new Promise(() => {}) };
    await assert.rejects(sdkEcrExec('aws', ['ecr', 'list-images', '--repository-name', 'r'], hanging, 10), /TimeoutError.*timed out/);
  });

  it('deleteAgentEcrImages still works through an injected exec', async () => {
    const calls: string[][] = [];
    const out = await deleteAgentEcrImages('ada', {
      ecrRepoUri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/repo',
      exec: async (_f, args) => {
        calls.push(args);
        return { stdout: JSON.stringify(args[1] === 'list-images' ? { imageIds: [{ imageTag: 'ada-0123456789ab' }, { imageTag: 'ada-helper-0123456789ab' }] } : { imageIds: [{ imageTag: 'ada-0123456789ab' }] }) };
      },
    });
    assert.deepEqual(out, ['ada-0123456789ab']);
  });

  it('awsMindProbe.prefixHasObjects is one SDK ListObjectsV2 with MaxKeys 1 and honors timeout', async () => {
    const { client, sent } = fakeClient(() => ({ KeyCount: 1 }));
    const probe = awsMindProbe({ send: async () => ({}) } as any, client as any);
    assert.equal(await probe.prefixHasObjects('bkt', 'donna-state'), true);
    assert.deepEqual(sent[0].input, { Bucket: 'bkt', Prefix: 'donna-state/', MaxKeys: 1 });
    const empty = awsMindProbe({ send: async () => ({}) } as any, fakeClient(() => ({ KeyCount: 0 })).client as any);
    assert.equal(await empty.prefixHasObjects('bkt', 'donna-state'), false);
    const hanging = awsMindProbe({ send: () => new Promise(() => {}) } as any, { send: () => new Promise(() => {}) } as any, 10);
    await assert.rejects(hanging.prefixHasObjects('bkt', 'donna-state'), /timed out/);
    await assert.rejects(hanging.liveMindPrefix('donna'), /timed out/);
  });
});
