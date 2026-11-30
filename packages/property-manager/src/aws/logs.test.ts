import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { RunLogsUnavailableError } from '../runtime.js';
import { AGENT_CONTAINER_NAME, agentLogStreamName, readAgentRunLogs } from './ecs.js';

const TASK = 'arn:aws:ecs:us-east-1:123456789012:task/factory/abc123def';
const GROUP = '/ecs/factory-test';
const client = (send: (command: GetLogEventsCommand) => Promise<unknown>) => ({ send });

describe('readAgentRunLogs (GAP-320)', () => {
  it('reads agent-<id>/<container>/<taskId> oldest-first and pages a full result', async () => {
    const sent: GetLogEventsCommand[] = [];
    const page = await readAgentRunLogs('echo', TASK, { limit: 2, cursor: 'cursor-1' }, {
      logGroup: GROUP,
      client: client(async (command) => {
        sent.push(command);
        return { events: [{ timestamp: 1_700_000_002_000, message: 'second' }, { timestamp: 1_700_000_001_000, message: 'first' }], nextForwardToken: 'cursor-2' };
      }),
    });
    assert.equal(sent[0].input.logGroupName, GROUP);
    assert.equal(sent[0].input.logStreamName, `agent-echo/${AGENT_CONTAINER_NAME}/abc123def`);
    assert.deepEqual([sent[0].input.limit, sent[0].input.nextToken, sent[0].input.startFromHead], [2, 'cursor-1', true]);
    assert.deepEqual(page.lines.map((l) => l.message), ['first', 'second']);
    assert.equal(page.nextCursor, 'cursor-2');
    assert.doesNotMatch(sent[0].input.logStreamName ?? '', /arn:aws/);
  });

  it('omits nextCursor when the page is short or the token does not advance', async () => {
    const send = async () => ({ events: [{ timestamp: 1, message: 'only' }], nextForwardToken: 'end' });
    assert.equal((await readAgentRunLogs('echo', TASK, { limit: 10 }, { client: client(send), logGroup: GROUP })).nextCursor, undefined);
    assert.equal((await readAgentRunLogs('echo', TASK, { limit: 1, cursor: 'end' }, { client: client(send), logGroup: GROUP })).nextCursor, undefined);
  });

  it('a missing stream is empty; AccessDenied and a bad handle do not echo an ARN', async () => {
    const missing = Object.assign(new Error('arn:aws:logs:us-east-1:1:log-group:x'), { name: 'ResourceNotFoundException' });
    assert.deepEqual(await readAgentRunLogs('echo', TASK, { limit: 1 }, { client: client(async () => { throw missing; }), logGroup: GROUP }), { lines: [] });
    const denied = Object.assign(new Error('User arn:aws:iam::123456789012:role/x is not authorized'), { name: 'AccessDeniedException' });
    await assert.rejects(
      () => readAgentRunLogs('echo', TASK, { limit: 1 }, { client: client(async () => { throw denied; }), logGroup: GROUP }),
      (caught: unknown) => caught instanceof RunLogsUnavailableError && caught.message === 'logs_unavailable' && !/arn:|123456789012/.test(String(caught)),
    );
    await assert.rejects(() => readAgentRunLogs('echo', TASK, { limit: 1 }, { client: client(async () => ({ events: [] })), logGroup: '' }), RunLogsUnavailableError);
    assert.throws(() => agentLogStreamName('echo/other', TASK), RunLogsUnavailableError);
  });
});

describe('control-plane log read IAM (GAP-320)', () => {
  it('grants logs:GetLogEvents on the factory log group streams only', () => {
    const iam = readFileSync(fileURLToPath(new URL('../../../../landing-zones/aws/iam.tf', import.meta.url)), 'utf8');
    const start = iam.indexOf('Sid      = "ReadAgentRunLogs"');
    const block = iam.slice(start, iam.indexOf('\n      }', start));
    assert.match(block, /Action\s*=\s*\["logs:GetLogEvents"\]/);
    assert.match(block, /Resource\s*=\s*"\$\{aws_cloudwatch_log_group\.factory\.arn\}:\*"/);
    assert.doesNotMatch(block, /Resource\s*=\s*"\*"|\blogs:(Describe|Filter|StartQuery|PutLogEvents)/);
  });
});
