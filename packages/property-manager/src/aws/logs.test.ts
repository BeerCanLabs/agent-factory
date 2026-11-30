import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { RunLogsUnavailableError } from '../runtime.js';
import { AGENT_CONTAINER_NAME, agentLogStreamName, readAgentRunLogs } from './ecs.js';

const TASK = 'arn:aws:ecs:us-east-1:123456789012:task/factory/abc123def';
const GROUP = '/ecs/factory-test';

describe('readAgentRunLogs (GAP-318)', () => {
  it('asks GetLogEvents for agent-<id>/<container>/<taskId>, oldest first, and pages a full result', async () => {
    const sent: GetLogEventsCommand[] = [];
    const client = {
      async send(command: GetLogEventsCommand) {
        sent.push(command);
        return {
          events: [
            { timestamp: 1_700_000_002_000, message: 'second' },
            { timestamp: 1_700_000_001_000, message: 'first' },
          ],
          nextForwardToken: 'cursor-2',
        };
      },
    };
    const page = await readAgentRunLogs('echo', TASK, { limit: 2, cursor: 'cursor-1' }, { client, logGroup: GROUP });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].input.logGroupName, GROUP);
    assert.equal(sent[0].input.logStreamName, `agent-echo/${AGENT_CONTAINER_NAME}/abc123def`);
    assert.equal(sent[0].input.limit, 2);
    assert.equal(sent[0].input.nextToken, 'cursor-1');
    assert.equal(sent[0].input.startFromHead, true);
    assert.deepEqual(page.lines.map((l) => l.message), ['first', 'second']);
    assert.equal(page.lines[0].ts, new Date(1_700_000_001_000).toISOString());
    assert.equal(page.nextCursor, 'cursor-2');
    assert.equal(agentLogStreamName('echo', TASK), sent[0].input.logStreamName);
    assert.doesNotMatch(sent[0].input.logStreamName ?? '', /arn:aws/);
  });

  it('omits nextCursor when the page is short or the token does not advance', async () => {
    const short = await readAgentRunLogs('echo', TASK, { limit: 10 }, {
      client: { async send() { return { events: [{ timestamp: 1, message: 'only' }], nextForwardToken: 'end' }; } },
      logGroup: GROUP,
    });
    assert.equal(short.nextCursor, undefined);
    const stuck = await readAgentRunLogs('echo', TASK, { limit: 1, cursor: 'end' }, {
      client: { async send() { return { events: [{ timestamp: 1, message: 'only' }], nextForwardToken: 'end' }; } },
      logGroup: GROUP,
    });
    assert.equal(stuck.nextCursor, undefined);
  });

  it('a missing stream is an empty page', async () => {
    const err = new Error('stream gone arn:aws:logs:us-east-1:1:log-group:x');
    err.name = 'ResourceNotFoundException';
    const page = await readAgentRunLogs('echo', TASK, { limit: 200 }, {
      client: { async send() { throw err; } },
      logGroup: GROUP,
    });
    assert.deepEqual(page, { lines: [] });
  });

  it('AccessDenied becomes logs_unavailable and the error does not echo the ARN', async () => {
    const err = new Error('User: arn:aws:iam::123456789012:role/factory-control-plane is not authorized to perform logs:GetLogEvents on resource arn:aws:logs:us-east-1:123456789012:log-group:/ecs/factory');
    err.name = 'AccessDeniedException';
    await assert.rejects(
      () => readAgentRunLogs('echo', TASK, { limit: 200 }, { client: { async send() { throw err; } }, logGroup: GROUP }),
      (caught: unknown) => {
        assert.ok(caught instanceof RunLogsUnavailableError);
        assert.equal(caught.message, 'logs_unavailable');
        assert.doesNotMatch(caught.message, /arn:/i);
        assert.doesNotMatch(String(caught), /123456789012/);
        return true;
      },
    );
  });

  it('refuses a missing log group and a task handle that is not an id', async () => {
    await assert.rejects(
      () => readAgentRunLogs('echo', TASK, { limit: 1 }, { client: { async send() { return { events: [] }; } }, logGroup: '' }),
      RunLogsUnavailableError,
    );
    assert.throws(() => agentLogStreamName('echo/other', TASK), RunLogsUnavailableError);
  });
});

describe('control-plane log read IAM (GAP-318)', () => {
  it('grants logs:GetLogEvents on the factory log group streams only', () => {
    const iam = readFileSync(fileURLToPath(new URL('../../../../landing-zones/aws/iam.tf', import.meta.url)), 'utf8');
    const start = iam.indexOf('Sid      = "ReadAgentRunLogs"');
    assert.ok(start >= 0);
    const block = iam.slice(start, iam.indexOf('\n      }', start));
    assert.match(block, /Action\s*=\s*\["logs:GetLogEvents"\]/);
    assert.match(block, /Resource\s*=\s*"\$\{aws_cloudwatch_log_group\.factory\.arn\}:\*"/);
    assert.doesNotMatch(block, /Resource\s*=\s*"\*"/);
    assert.doesNotMatch(block, /logs:(Describe|Filter|StartQuery|PutLogEvents)/);
  });
});
