import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { sdkS3Reader, type S3ReadClient } from './s3-reader.js';

describe('sdkS3Reader (GAP-288)', () => {
  it('lists every page and reads an object as text', async () => {
    const sent: Array<{ kind: string; input: Record<string, unknown> }> = [];
    const client: S3ReadClient = {
      async send(command) {
        if (command instanceof ListObjectsV2Command) {
          sent.push({ kind: 'list', input: { ...command.input } });
          return command.input.ContinuationToken
            ? { Contents: [{ Key: 'p/c' }], IsTruncated: false }
            : { Contents: [{ Key: 'p/a' }, { Key: 'p/b' }], IsTruncated: true, NextContinuationToken: 'next' };
        }
        sent.push({ kind: 'get', input: { ...(command as GetObjectCommand).input } });
        return { Body: { transformToString: async () => 'hello' } };
      },
    };
    const reader = sdkS3Reader(client);
    assert.deepEqual(await reader.listKeys('bkt', 'p/'), ['p/a', 'p/b', 'p/c']);
    assert.equal(await reader.getText('bkt', 'p/a'), 'hello');
    assert.deepEqual(sent.map((s) => s.kind), ['list', 'list', 'get']);
    assert.equal(sent[0].input.Prefix, 'p/');
    assert.equal(sent[1].input.ContinuationToken, 'next');
    assert.equal(sent[2].input.Key, 'p/a');
  });

  it('an object with no body is an error, not an empty record', async () => {
    const reader = sdkS3Reader({ send: async () => ({}) });
    await assert.rejects(reader.getText('bkt', 'k'), /empty response/);
  });
});
