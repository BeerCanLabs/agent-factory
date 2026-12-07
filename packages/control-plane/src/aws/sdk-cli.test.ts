import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { docBackendFromUri, PrincipalStore, type PrincipalsDoc } from '@beercanlabs/factory-bouncer';
import { busSinkFromEnv } from '@beercanlabs/factory-inspector';
import { checkpointSinkFromEnv } from '@beercanlabs/factory-ledger';
import { pollQueueOnce } from '@beercanlabs/factory-property-manager';
import { configBackendFromEnv, configHash, skillPackageStoreFromUri, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { sdkAwsCli, type SdkClient } from './sdk-cli.js';

type Sent = { name: string; input: any };

/** A fake SDK client: records each command and answers from `reply`. Every call must carry a timeout signal. */
function fake(reply: (c: Sent) => unknown): { client: SdkClient; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    client: {
      async send(command, options) {
        assert.ok(options?.abortSignal, 'every call carries a timeout signal');
        const c = { name: command.constructor.name, input: command.input };
        sent.push(c);
        const r = reply(c);
        if (r instanceof Error) throw r;
        return r;
      },
    },
  };
}

const body = (text: string) => ({ transformToByteArray: async () => new TextEncoder().encode(text) });

describe('sdkAwsCli (#726: the kernel AWS seam over the SDK, no `aws` subprocess)', () => {
  let dir: string;
  let marker: string;
  let savedPath: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sdk-cli-'));
    // An `aws` on PATH that records being run: no test below may trigger it.
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    marker = join(dir, 'aws-was-spawned');
    writeFileSync(join(bin, 'aws'), `#!/bin/sh\ntouch ${marker}\nexit 1\n`);
    chmodSync(join(bin, 'aws'), 0o755);
    savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
  });
  afterEach(() => {
    process.env.PATH = savedPath;
    assert.equal(existsSync(marker), false, 'the aws CLI was spawned');
  });

  it('s3api put-object: file body and every flag the stores pass', async () => {
    const f = join(dir, 'v.json');
    writeFileSync(f, '{"a":1}');
    const { client, sent } = fake(() => ({ ETag: '"e"' }));
    const cli = sdkAwsCli({ s3: client });
    const out = await cli(['s3api', 'put-object', '--bucket', 'b', '--key', 'p/1.json', '--body', f, '--content-type', 'application/json', '--checksum-algorithm', 'SHA256', '--if-none-match', '*']);
    assert.equal(JSON.parse(out).ETag, '"e"');
    assert.equal(sent[0].name, 'PutObjectCommand');
    const { Body, ...rest } = sent[0].input;
    assert.equal(Buffer.from(Body).toString(), '{"a":1}');
    assert.deepEqual(rest, { Bucket: 'b', Key: 'p/1.json', ContentType: 'application/json', ChecksumAlgorithm: 'SHA256', IfNoneMatch: '*' });
  });

  it('s3api put-object: WORM checkpoint lock mode and retain-until date', async () => {
    const f = join(dir, 'c.jsonl');
    writeFileSync(f, 'x');
    const { client, sent } = fake(() => ({}));
    await sdkAwsCli({ s3: client })(['s3api', 'put-object', '--bucket', 'b', '--key', 'k', '--body', f, '--checksum-algorithm', 'SHA256', '--object-lock-mode', 'COMPLIANCE', '--object-lock-retain-until-date', '2030-01-02T03:04:05.000Z']);
    assert.equal(sent[0].input.ObjectLockMode, 'COMPLIANCE');
    assert.equal((sent[0].input.ObjectLockRetainUntilDate as Date).toISOString(), '2030-01-02T03:04:05.000Z');
    assert.equal('IfNoneMatch' in sent[0].input, false);
  });

  it('s3api get-object writes the body to the trailing file and prints metadata only on success', async () => {
    const out = join(dir, 'sub', 'got.json');
    const { client, sent } = fake(() => ({ Body: body('hello'), ContentLength: 5 }));
    const res = JSON.parse(await sdkAwsCli({ s3: client })(['s3api', 'get-object', '--bucket', 'b', '--key', 'k', out]));
    assert.equal(readFileSync(out, 'utf8'), 'hello');
    assert.equal(res.ContentLength, 5);
    assert.equal('Body' in res, false);
    assert.deepEqual(sent[0].input, { Bucket: 'b', Key: 'k' });

    const miss = join(dir, 'miss.json');
    const failing = fake(() => Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } }));
    await assert.rejects(sdkAwsCli({ s3: failing.client })(['s3api', 'get-object', '--bucket', 'b', '--key', 'k', miss]), /NoSuchKey.*GetObject.*404/s);
    assert.equal(existsSync(miss), false, 'no file is left for a failed read');
    await assert.rejects(sdkAwsCli({ s3: client })(['s3api', 'get-object', '--bucket', 'b', '--key', 'k']), /output file/);
  });

  it('errors keep the shape callers match on: NotFound/404, PreconditionFailed/412', async () => {
    const nf = fake(() => Object.assign(new Error('UnknownError'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }));
    await assert.rejects(sdkAwsCli({ s3: nf.client })(['s3api', 'head-object', '--bucket', 'b', '--key', 'k']), (e: Error) => /NotFound/.test(e.message) && /404/.test(e.message) && /HeadObject/.test(e.message));
    const pf = fake(() => Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } }));
    const f = join(dir, 'x');
    writeFileSync(f, 'x');
    await assert.rejects(sdkAwsCli({ s3: pf.client })(['s3api', 'put-object', '--bucket', 'b', '--key', 'k', '--body', f, '--if-none-match', '*']), (e: Error) => /PreconditionFailed/.test(e.message) && /412/.test(e.message));
  });

  it('s3api head-object, delete-object and list-objects-v2 (one page, token passed through)', async () => {
    const { client, sent } = fake((c) => (c.name === 'HeadObjectCommand' ? { ContentLength: 9, LastModified: new Date('2025-01-01T00:00:00Z') } : c.name === 'ListObjectsV2Command' ? { Contents: [{ Key: 'p/a' }], IsTruncated: true, NextContinuationToken: 'n2', KeyCount: 1 } : {}));
    const cli = sdkAwsCli({ s3: client });
    const head = JSON.parse(await cli(['s3api', 'head-object', '--bucket', 'b', '--key', 'k']));
    assert.equal(head.ContentLength, 9);
    assert.equal(head.LastModified, '2025-01-01T00:00:00.000Z');
    await cli(['s3api', 'delete-object', '--bucket', 'b', '--key', 'k']);
    const page = JSON.parse(await cli(['s3api', 'list-objects-v2', '--no-paginate', '--bucket', 'b', '--prefix', 'p/', '--continuation-token', 'n1', '--max-keys', '1', '--output', 'json']));
    assert.equal(page.NextContinuationToken, 'n2');
    assert.deepEqual(sent.map((s) => s.name), ['HeadObjectCommand', 'DeleteObjectCommand', 'ListObjectsV2Command']);
    assert.deepEqual(sent[2].input, { Bucket: 'b', Prefix: 'p/', ContinuationToken: 'n1', MaxKeys: 1 });
  });

  it('s3 sync downloads every page of objects under the prefix, keeping relative paths', async () => {
    const { client, sent } = fake((c) => {
      if (c.name === 'ListObjectsV2Command') {
        return c.input.ContinuationToken
          ? { Contents: [{ Key: 'cfg/ada/2.json' }], IsTruncated: false }
          : { Contents: [{ Key: 'cfg/ada/1.json' }, { Key: 'cfg/ada/' }, { Key: 'cfg/bob/current.json' }], IsTruncated: true, NextContinuationToken: 't' };
      }
      return { Body: body(`body of ${c.input.Key}`) };
    });
    const dest = join(dir, 'tree');
    assert.equal(await sdkAwsCli({ s3: client })(['s3', 'sync', 's3://bkt/cfg/', dest, '--only-show-errors', '--no-progress']), '');
    assert.equal(readFileSync(join(dest, 'ada', '1.json'), 'utf8'), 'body of cfg/ada/1.json');
    assert.equal(readFileSync(join(dest, 'ada', '2.json'), 'utf8'), 'body of cfg/ada/2.json');
    assert.equal(readFileSync(join(dest, 'bob', 'current.json'), 'utf8'), 'body of cfg/bob/current.json');
    assert.deepEqual(readdirSync(dest).sort(), ['ada', 'bob']);
    assert.equal(sent.filter((s) => s.name === 'GetObjectCommand').length, 3, 'directory placeholder keys are not fetched');

    // A source URI without a trailing slash still lists `cfg/`, never matching `cfg-other/`.
    const noSlash = fake(() => ({ Contents: [], IsTruncated: false }));
    await sdkAwsCli({ s3: noSlash.client })(['s3', 'sync', 's3://bkt/cfg', join(dir, 'empty')]);
    assert.equal(noSlash.sent[0].input.Prefix, 'cfg/');
  });

  it('s3 sync never writes outside the destination', async () => {
    const { client } = fake((c) => (c.name === 'ListObjectsV2Command' ? { Contents: [{ Key: 'cfg/../../evil' }] } : { Body: body('x') }));
    await assert.rejects(sdkAwsCli({ s3: client })(['s3', 'sync', 's3://bkt/cfg/', join(dir, 'tree')]), /outside/);
    assert.equal(existsSync(join(dir, 'evil')), false);
  });

  it('s3 rm --recursive deletes the whole prefix in batches and reports failures', async () => {
    const keys = Array.from({ length: 1500 }, (_, i) => ({ Key: `cfg/ada/${i}.json` }));
    const { client, sent } = fake((c) => (c.name === 'ListObjectsV2Command' ? { Contents: keys, IsTruncated: false } : {}));
    assert.equal(await sdkAwsCli({ s3: client })(['s3', 'rm', 's3://bkt/cfg/ada/', '--recursive', '--only-show-errors']), '');
    const dels = sent.filter((s) => s.name === 'DeleteObjectsCommand');
    assert.deepEqual(dels.map((d) => d.input.Delete.Objects.length), [1000, 500]);
    assert.equal(sent[0].input.Prefix, 'cfg/ada/');

    const bad = fake((c) => (c.name === 'ListObjectsV2Command' ? { Contents: [{ Key: 'cfg/ada/1.json' }] } : { Errors: [{ Key: 'cfg/ada/1.json', Code: 'AccessDenied', Message: 'no' }] }));
    await assert.rejects(sdkAwsCli({ s3: bad.client })(['s3', 'rm', 's3://bkt/cfg/ada/', '--recursive']), /AccessDenied/);
    await assert.rejects(sdkAwsCli({ s3: client })(['s3', 'rm', 's3://bkt/cfg/ada/']), /unsupported/);
  });

  it('sqs receive-message / delete-message', async () => {
    const { client, sent } = fake((c) => (c.name === 'ReceiveMessageCommand' ? { Messages: [{ Body: '{}', ReceiptHandle: 'rh' }] } : {}));
    const cli = sdkAwsCli({ sqs: client });
    const got = JSON.parse(await cli(['sqs', 'receive-message', '--queue-url', 'https://q', '--max-number-of-messages', '10', '--wait-time-seconds', '20']));
    assert.equal(got.Messages[0].ReceiptHandle, 'rh');
    assert.deepEqual(sent[0].input, { QueueUrl: 'https://q', MaxNumberOfMessages: 10, WaitTimeSeconds: 20 });
    assert.equal(await cli(['sqs', 'delete-message', '--queue-url', 'https://q', '--receipt-handle', 'rh']), '');
    assert.deepEqual(sent[1].input, { QueueUrl: 'https://q', ReceiptHandle: 'rh' });
  });

  it('events put-events sends the entries and returns FailedEntryCount', async () => {
    const entries = [{ EventBusName: 'bus', Source: 'agent-factory', DetailType: 'factory.run', Detail: '{"x":1}' }];
    const { client, sent } = fake(() => ({ FailedEntryCount: 0, Entries: [{ EventId: 'e' }] }));
    const out = JSON.parse(await sdkAwsCli({ events: client })(['events', 'put-events', '--entries', JSON.stringify(entries)]));
    assert.equal(out.FailedEntryCount, 0);
    assert.deepEqual(sent[0].input, { Entries: entries });
  });

  it('serves nothing else: unknown calls and unsupported flags fail instead of starting a process', async () => {
    const cli = sdkAwsCli({ s3: fake(() => ({})).client });
    await assert.rejects(cli(['ec2', 'describe-instances']), /unsupported AWS call: ec2/);
    await assert.rejects(cli(['s3api', 'put-bucket-policy']), /unsupported AWS call: s3api put-bucket-policy/);
    await assert.rejects(cli(['s3', 'cp', 'a', 'b']), /unsupported AWS call: s3 cp/);
    await assert.rejects(cli(['s3', 'sync', 's3://bkt/cfg/', join(dir, 't'), '--exclude', '*']), /unsupported AWS call: s3 sync --exclude/);
    await assert.rejects(cli(['s3', 'rm', 's3://bkt/cfg/', '--recursive', '--exclude', '*']), /unsupported AWS call: s3 rm --exclude/);
  });

  it('s3api get-object enforces timeout across body stream read and leaves no file', async () => {
    const out = join(dir, 'stalled.json');
    let aborted = false;
    const stalled: SdkClient = {
      async send(_cmd, opts) {
        opts?.abortSignal?.addEventListener('abort', () => {
          aborted = true;
        });
        return { Body: { transformToByteArray: () => new Promise(() => {}) } };
      },
    };
    await assert.rejects(sdkAwsCli({ s3: stalled, timeoutMs: 20 })(['s3api', 'get-object', '--bucket', 'b', '--key', 'k', out]), /TimeoutError.*GetObject.*timed out/);
    assert.equal(aborted, true);
    assert.equal(existsSync(out), false);
  });

  it('wires kernel config, document, package, checkpoint, event bus, and queue seams with zero aws CLI spawns', async () => {
    const s3Objects = new Map<string, { body: Buffer; contentType?: string }>();
    const errorWithStatus = (name: string, message: string, httpStatusCode: number) =>
      Object.assign(new Error(message), { name, $metadata: { httpStatusCode } });
    const s3Client: SdkClient = {
      async send(cmd, opts) {
        assert.ok(opts?.abortSignal);
        const name = cmd.constructor.name;
        const input = cmd.input;
        if (name === 'PutObjectCommand') {
          const full = `${input.Bucket}/${input.Key}`;
          if (input.IfNoneMatch === '*' && s3Objects.has(full)) {
            throw errorWithStatus('PreconditionFailed', 'At least one of the pre-conditions you specified did not hold', 412);
          }
          s3Objects.set(full, { body: Buffer.from(input.Body), contentType: input.ContentType });
          return { ETag: '"ok"' };
        }
        if (name === 'GetObjectCommand') {
          const item = s3Objects.get(`${input.Bucket}/${input.Key}`);
          if (!item) throw errorWithStatus('NoSuchKey', 'The specified key does not exist.', 404);
          return { Body: { transformToByteArray: async () => new Uint8Array(item.body) }, ContentLength: item.body.length };
        }
        if (name === 'HeadObjectCommand') {
          const item = s3Objects.get(`${input.Bucket}/${input.Key}`);
          if (!item) throw errorWithStatus('NotFound', 'Not Found', 404);
          return { ContentLength: item.body.length, LastModified: new Date('2026-01-01T00:00:00Z') };
        }
        if (name === 'DeleteObjectCommand') {
          s3Objects.delete(`${input.Bucket}/${input.Key}`);
          return {};
        }
        if (name === 'DeleteObjectsCommand') {
          for (const o of input.Delete.Objects) s3Objects.delete(`${input.Bucket}/${o.Key}`);
          return {};
        }
        if (name === 'ListObjectsV2Command') {
          const prefix = `${input.Bucket}/${input.Prefix ?? ''}`;
          const Contents = [...s3Objects.keys()]
            .filter((k) => k.startsWith(prefix))
            .sort()
            .map((k) => ({ Key: k.slice(input.Bucket.length + 1) }));
          return { Contents, IsTruncated: false };
        }
        throw new Error(`unexpected S3 command: ${name}`);
      },
    };
    const sqsDeleted: string[] = [];
    const sqsClient: SdkClient = {
      async send(cmd, opts) {
        assert.ok(opts?.abortSignal);
        if (cmd.constructor.name === 'ReceiveMessageCommand') {
          return { Messages: [{ MessageId: 'm1', ReceiptHandle: 'rh-1', Body: '{"hello":1}' }] };
        }
        if (cmd.constructor.name === 'DeleteMessageCommand') {
          sqsDeleted.push(cmd.input.ReceiptHandle);
          return {};
        }
        throw new Error(`unexpected SQS command: ${cmd.constructor.name}`);
      },
    };
    const publishedEvents: any[] = [];
    const eventsClient: SdkClient = {
      async send(cmd, opts) {
        assert.ok(opts?.abortSignal);
        publishedEvents.push(...cmd.input.Entries);
        return { FailedEntryCount: 0, Entries: [{ EventId: 'ev-1' }] };
      },
    };

    const cli = sdkAwsCli({ s3: s3Client, sqs: sqsClient, events: eventsClient });

    // 1. Config store write -> loadAll (s3 sync) -> remove (s3 rm --recursive)
    const cfgBackend = configBackendFromEnv('s3://bkt/cfg', join(dir, 'unused-cfg'), cli);
    const content = { agentId: 'ada', source: {}, skills: [], policy: null };
    await cfgBackend.write({ ...content, version: 1, updatedAt: '2026-01-01T00:00:00Z', updatedBy: 'admin', reason: 'init', hash: configHash(content) });
    const cfgStore = await VersionedConfigStore.open(cfgBackend);
    assert.equal(cfgStore.current('ada')?.version, 1);
    await cfgBackend.remove('ada', { removedBy: 'admin', reason: 'cleanup' });
    assert.deepEqual(await cfgBackend.loadAll(), []);

    // 2. Document store (principals) write -> reload
    const docBackend = docBackendFromUri<PrincipalsDoc>('s3://bkt/auth/principals', join(dir, 'unused-p'), cli);
    const principals = await PrincipalStore.open(docBackend);
    await principals.create({ displayName: 'Ada', emails: ['ada@example.com'], by: 'admin' });
    const reloaded = await PrincipalStore.open(docBackendFromUri<PrincipalsDoc>('s3://bkt/auth/principals', join(dir, 'unused-p2'), cli));
    assert.equal(reloaded.findByEmail('ada@example.com')?.displayName, 'Ada');

    // 3. Skill package store put (incl. 404 check -> put -> getRecord -> get -> delete)
    const pkgStore = skillPackageStoreFromUri('s3://bkt/skills', { awsCli: cli });
    const payload = Buffer.from('skill-tarball');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    assert.equal(await pkgStore.get(sha256), null);
    await pkgStore.put(sha256, payload);
    assert.equal((await pkgStore.getRecord(sha256))?.size, payload.length);
    assert.deepEqual(await pkgStore.get(sha256), payload);
    assert.equal(await pkgStore.delete(sha256), true);

    // 4. Ledger checkpoint sink write (Object Lock) -> list
    const ckpt = checkpointSinkFromEnv({ FACTORY_LEDGER_WORM_URI: 's3://bkt/ledger' }, undefined, cli)!;
    await ckpt.write({ fromSeq: 1, toSeq: 2, prevHash: 'a'.repeat(64), hash: 'b'.repeat(64), rows: [] });
    assert.deepEqual((await ckpt.list()).map((r) => [r.toSeq, r.hash]), [[2, 'b'.repeat(64)]]);

    // 5. EventBridge sink
    const bus = busSinkFromEnv({ FACTORY_EVENT_BUS: 'eventbridge:factory-bus' }, cli)!;
    await bus.send([{ kind: 'run', timestamp: '2026-01-01T00:00:00Z', agentId: 'ada', runId: 'r1', state: 'DONE', trigger: 'api', actor: 'admin' }]);
    assert.equal(publishedEvents.length, 1);

    // 6. SQS queue poller
    const runs: unknown[] = [];
    const count = await pollQueueOnce(async (_agentId, opts) => (runs.push(opts.input), { status: 202 }), 'ada', 'https://q', cli);
    assert.equal(count, 1);
    assert.deepEqual(runs, [{ hello: 1 }]);
    assert.deepEqual(sqsDeleted, ['rh-1']);
  });
});
