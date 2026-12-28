import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DESCRIBE_TASKS_MAX, ECS_OVERRIDES_MAX, defaultEcsCli, ecsOverrides, ecsRuntime, parseTaskMap } from './runtime-ecs.js';
import { SHIM_REBUILT_ROUTE_BASE_URL_KEYS, evaluatePolicyEnvBudget } from '@beercanlabs/factory-contract';
import { gatekeeperEgressEnv, notebookEnv } from '@beercanlabs/factory-hydrate';
import type { AgentRecord } from '@beercanlabs/factory-registrar';

const echo: AgentRecord = {
  id: 'echo-agent',
  name: 'Echo',
  role: 'echo',
  state: 'IDLE',
  provider: 'aws',
  artifact: 'oci://x',
  requires: [],
  triggers: [{ type: 'http', path: '/wake' }],
  dir: '/tmp',
};

describe('parseTaskMap', () => {
  it('parses id:family pairs', () => {
    assert.deepEqual(parseTaskMap('echo-agent:factory-echo-prod'), { 'echo-agent': 'factory-echo-prod' });
  });
});

describe('ecsRuntime', () => {
  function fake() {
    const calls: string[][] = [];
    let stopped = false;
    const rt = ecsRuntime({
      cluster: 'agent-factory-prod',
      taskMap: { 'echo-agent': 'factory-echo-prod' },
      subnets: ['subnet-1'],
      securityGroups: ['sg-1'],
      cli: async (args) => {
        calls.push(args);
        if (args[1] === 'run-task') return JSON.stringify({ tasks: [{ taskArn: 'arn:task/echo-1' }] });
        if (args[1] === 'describe-tasks') {
          return JSON.stringify({
            tasks: [stopped ? { lastStatus: 'STOPPED', containers: [{ name: 'worker', exitCode: 3 }] } : { lastStatus: 'RUNNING' }],
          });
        }
        return '{}';
      },
    });
    return { rt, calls, stop: () => (stopped = true) };
  }

  it('RT7 a waiting task is not the agent running', async () => {
    const { rt } = fake();
    await rt.start(echo, {}, { runId: 'ready-1', runEnv: {}, ready: 'warm' });
    assert.equal(rt.running('echo-agent'), false);
  });

  it('RunTask carries run metadata but never secret values', async () => {
    const { rt, calls } = fake();
    const { handle } = await rt.start(echo, { ECHO_WEBHOOK_SECRET: 'super-secret-value' }, {
      runId: 'run-1',
      runEnv: { FACTORY_RUN_ID: 'run-1', FACTORY_RUN_TOKEN: 'tok' },
    });
    assert.equal(handle, 'arn:task/echo-1');
    const args = calls[0].join(' ');
    assert.ok(args.includes('FACTORY_RUN_ID'));
    assert.equal(args.includes('super-secret-value'), false);
    assert.equal(args.includes('ECHO_WEBHOOK_SECRET'), false);
  });

  it('a helper run starts on its shared helper compute, not a family of its own (E1.4)', async () => {
    const { rt, calls } = fake();
    const helper = { ...echo, id: 'juror.helper.abc', provider: 'cloud', computeId: '__helper_juror' } as AgentRecord;
    await rt.start(helper, {}, { runId: 'run-h', runEnv: {} });
    const args = calls[0];
    assert.equal(args[args.indexOf('--task-definition') + 1], 'agent-__helper_juror');
  });

  it('a landing-zone mapped task overrides its worker container, even for an oci (cloud) cartridge', async () => {
    const { rt, calls } = fake();
    await rt.start({ ...echo, provider: 'cloud' }, {}, { runId: 'run-9', runEnv: { FACTORY_RUN_ID: 'run-9' } });
    const overrides = calls[0][calls[0].indexOf('--overrides') + 1];
    assert.ok(overrides.includes('"name":"worker"'), overrides);
    assert.equal(calls[0][calls[0].indexOf('--task-definition') + 1], 'factory-echo-prod');
  });

  it('stops by durable handle and reports exit via DescribeTasks', async () => {
    const { rt, calls, stop } = fake();
    await rt.start(echo, {}, { runId: 'run-2', runEnv: {} });
    assert.deepEqual(await rt.status!('arn:task/echo-1'), { state: 'running' });
    stop();
    const s = await rt.status!('arn:task/echo-1');
    assert.equal(s.state, 'stopped');
    if (s.state === 'stopped') assert.equal(s.exitCode, 3);
    await rt.stop(echo, 'arn:task/other');
    assert.ok(calls.some((c) => c[1] === 'stop-task' && c.includes('arn:task/other')));
  });

  it('runs an admitted deploy from its registered task definition, not the static task map', async () => {
    const { rt, calls } = fake();
    await rt.start({ ...echo, deployedCommit: 'a'.repeat(40) }, {}, { runId: 'run-3', runEnv: {} });
    const args = calls[0];
    assert.equal(args[args.indexOf('--task-definition') + 1], 'agent-echo-agent');
    assert.ok(args[args.indexOf('--overrides') + 1].includes('"agent-container"'));
  });

  it('throws when RunTask returns no task', async () => {
    const rt = ecsRuntime({
      cluster: 'c',
      taskMap: { 'echo-agent': 'f' },
      subnets: [],
      securityGroups: [],
      cli: async () => JSON.stringify({ tasks: [], failures: [{ reason: 'MISSING' }] }),
    });
    await assert.rejects(rt.start(echo, {}, { runId: 'r', runEnv: {} }), /MISSING/);
  });

  describe('a just-created task role (IAM propagation)', () => {
    const assumeErr = () =>
      new Error(
        'Command failed: aws ecs run-task\nAn error occurred (ClientException) when calling the RunTask operation: ECS was unable to assume the role ' +
          "'arn:aws:iam::1:role/AgentTaskRole-x' that was provided for this task. Please verify that the role being passed has the proper trust relationship",
      );
    function harness(cliImpl: (n: number) => Promise<string>) {
      let t = 0;
      const sleeps: number[] = [];
      let calls = 0;
      const rt = ecsRuntime({
        cluster: 'c',
        taskMap: { 'echo-agent': 'f' },
        subnets: [],
        securityGroups: [],
        assumeRoleRetryWindowMs: 60_000,
        assumeRoleRetryDelayMs: 5_000,
        now: () => t,
        sleep: async (ms) => {
          sleeps.push(ms);
          t += ms;
        },
        cli: async () => cliImpl(++calls),
      });
      return { rt, sleeps, calls: () => calls };
    }

    it('retries RunTask until the role is assumable, then starts the task', async () => {
      const h = harness(async (n) => {
        if (n < 4) throw assumeErr();
        return JSON.stringify({ tasks: [{ taskArn: 'arn:task/ok' }] });
      });
      const { handle } = await h.rt.start(echo, {}, { runId: 'r', runEnv: {} });
      assert.equal(handle, 'arn:task/ok');
      assert.equal(h.calls(), 4);
      assert.deepEqual(h.sleeps, [5_000, 5_000, 5_000]);
    });

    it('does not retry any other error', async () => {
      const h = harness(async () => {
        throw new Error('An error occurred (AccessDeniedException) when calling the RunTask operation: nope');
      });
      await assert.rejects(h.rt.start(echo, {}, { runId: 'r', runEnv: {} }), /AccessDeniedException/);
      assert.equal(h.calls(), 1);
      assert.deepEqual(h.sleeps, []);
    });

    it('does not retry a RunTask that fails for a reason that will not pass', async () => {
      const h = harness(async () => JSON.stringify({ tasks: [], failures: [{ reason: 'MISSING' }] }));
      await assert.rejects(h.rt.start(echo, {}, { runId: 'r', runEnv: {} }), /MISSING/);
      assert.equal(h.calls(), 1);
    });

    it('stops retrying once the run is abandoned', async () => {
      const h = harness(async () => {
        throw assumeErr();
      });
      let n = 0;
      await assert.rejects(
        h.rt.start(echo, {}, { runId: 'r', runEnv: {}, abandoned: () => ++n > 2 }),
        /abandoned/,
      );
      assert.equal(h.calls(), 2);
    });

    it('records only ECS own answer, never the command line (run token)', async () => {
      const h = harness(async () => {
        throw new Error('Command failed: aws ecs run-task --overrides FACTORY_RUN_TOKEN=tok-secret\n' + assumeErr().message.split('\n')[1]);
      });
      await assert.rejects(h.rt.start(echo, {}, { runId: 'r', runEnv: {} }), (e: Error) => {
        assert.match(e.message, /unable to assume the role/);
        assert.equal(e.message.includes('tok-secret'), false);
        return true;
      });
    });

    it('fails with a clear reason once the window is exhausted', async () => {
      const h = harness(async () => {
        throw assumeErr();
      });
      await assert.rejects(
        h.rt.start(echo, {}, { runId: 'r', runEnv: {} }),
        /could not assume the task role after 13 attempts over 60s.*unable to assume the role/s,
      );
      assert.equal(h.calls(), 13);
    });
  });
});

describe('RT6 a start that created no task is tried again without starting two', () => {
  /** An ECS that keeps tasks by client token, as the real one does. `answer` may refuse, or lose the answer after creating. */
  function ecs(answer: (n: number) => 'ok' | 'no room' | 'lost before' | 'lost after') {
    let t = 0;
    let n = 0;
    const tasks = new Map<string, string>();
    const rt = ecsRuntime({
      cluster: 'c', taskMap: { 'echo-agent': 'f' }, subnets: [], securityGroups: [],
      now: () => t,
      sleep: async (ms) => void (t += ms),
      cli: async (args) => {
        const token = args[args.indexOf('--client-token') + 1];
        assert.ok(token.length <= 64);
        const what = answer(++n);
        if (what === 'no room') return JSON.stringify({ tasks: [], failures: [{ reason: 'Capacity is unavailable at this time. Please try again later or in a different availability zone' }] });
        if (what === 'lost before') throw new Error('ECS run-task timed out after 30000ms');
        if (!tasks.has(token)) tasks.set(token, `arn:task/${tasks.size + 1}`);
        if (what === 'lost after') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        return JSON.stringify({ tasks: [{ taskArn: tasks.get(token) }] });
      },
    });
    return { start: (abandoned?: () => boolean) => rt.start(echo, {}, { runId: 'run-1', runEnv: {}, abandoned }), tasks, tries: () => n, waited: () => t };
  }

  it('RT6 starts one task once there is room', async () => {
    const e = ecs((n) => (n < 4 ? 'no room' : 'ok'));
    assert.equal((await e.start()).handle, 'arn:task/1');
    assert.equal(e.tasks.size, 1);
  });

  it('RT6 an answer lost after the task was created does not start a second one', async () => {
    const e = ecs((n) => (['no room', 'lost after', 'lost before', 'ok'] as const)[n - 1]);
    assert.equal((await e.start()).handle, 'arn:task/1');
    assert.equal(e.tasks.size, 1);
  });

  it('RT6 gives up after 60 seconds with the reason, and stops when the run is abandoned', async () => {
    const e = ecs(() => 'no room');
    await assert.rejects(e.start(), /Capacity is unavailable/);
    assert.ok(e.waited() <= 60_000 && e.tries() > 5);
    const gone = ecs(() => 'no room');
    await assert.rejects(gone.start(() => gone.tries() > 1), /RunTask abandoned/);
    assert.equal(gone.tries(), 2);
  });
});

describe('ecsOverrides (#678: the 8192-byte RunTask limit)', () => {
  const token = 'h.' + 'p'.repeat(280) + '.s';
  const gw = 'http://gatekeeper-egress.factory.internal:8081';
  const base = {
    FACTORY_RUN_ID: 'run-1',
    FACTORY_RUN_TOKEN: token,
    FACTORY_GATEKEEPER_EGRESS_URL: gw,
    ...gatekeeperEgressEnv({ FACTORY_GATEKEEPER_EGRESS_URL: gw, FACTORY_RUN_TOKEN: token, FACTORY_EGRESS_ROUTES: 'github,models,github-git' }),
  };
  const names = (o: string) => (JSON.parse(o).containerOverrides[0].environment as Array<{ name: string }>).map((e) => e.name);

  it('passes a small environment through unchanged', () => {
    const out = ecsOverrides('agent-container', base);
    assert.deepEqual(names(out), Object.keys(base));
  });

  it('over the limit, leaves out only the aliases the shim rebuilds, and keeps the rest', () => {
    const env = { ...base, SDLC_FLEET_CONFIG: JSON.stringify({ repos: 'x'.repeat(3600) }) };
    assert.ok(JSON.stringify({ containerOverrides: [{ name: 'agent-container', environment: Object.entries(env).map(([name, value]) => ({ name, value })) }] }).length > ECS_OVERRIDES_MAX);
    const out = ecsOverrides('agent-container', env);
    assert.ok(out.length <= ECS_OVERRIDES_MAX);
    const kept = names(out);
    for (const k of ['FACTORY_RUN_ID', 'FACTORY_RUN_TOKEN', 'FACTORY_GATEKEEPER_EGRESS_URL', 'SDLC_FLEET_CONFIG', 'GITHUB_GIT_BASE_URL', 'MODELS_BASE_URL']) {
      assert.ok(kept.includes(k), `${k} kept`);
    }
    for (const k of ['HTTP_PROXY', 'https_proxy', 'ANTHROPIC_API_KEY', 'DISCORD_BASE_URL']) assert.ok(!kept.includes(k), `${k} left to the shim`);
    // The shim rebuilds exactly what was left out, from the two variables that stayed.
    const rebuilt = gatekeeperEgressEnv(Object.fromEntries(kept.map((k) => [k, (env as Record<string, string>)[k]])));
    for (const k of Object.keys(env)) if (!kept.includes(k)) assert.equal(rebuilt[k], (env as Record<string, string>)[k], k);
  });

  it('a landing-zone mapped task (no factory shim) keeps every variable, so over the limit is an error', () => {
    const env = { ...base, SDLC_FLEET_CONFIG: JSON.stringify({ repos: 'x'.repeat(3600) }) };
    assert.throws(() => ecsOverrides('worker', env, { shim: false }), /8192-byte limit/);
  });

  it('keeps headroom: overrides near 8 KB (refused by ECS in prod) are trimmed', () => {
    const env = { ...base, SDLC_FLEET_CONFIG: 'c'.repeat(7600 - JSON.stringify(base).length) };
    const out = ecsOverrides('agent-container', env);
    assert.ok(!names(out).includes('HTTP_PROXY'));
    assert.ok(out.length <= ECS_OVERRIDES_MAX);
  });

  it('still over the limit is a clear error naming the largest variables, never their values', () => {
    const secretish = 'v'.repeat(9000);
    assert.throws(() => ecsOverrides('agent-container', { ...base, BIG: secretish }), (err: Error) => {
      assert.match(err.message, /^RunTask overrides are \d+ bytes, over the 7168-byte budget for ECS's 8192-byte limit; largest: BIG \(9000 bytes\)/);
      assert.ok(!err.message.includes(secretish));
      return true;
    });
  });

  it('keeps SHIM_REBUILT_ROUTE_BASE_URL_KEYS aligned with gatekeeperEgressEnv', () => {
    const actual = Object.keys(gatekeeperEgressEnv({ FACTORY_GATEKEEPER_EGRESS_URL: gw, FACTORY_RUN_TOKEN: 'x' }))
      .filter((k) => k.endsWith('_BASE_URL'))
      .sort();
    assert.deepEqual([...SHIM_REBUILT_ROUTE_BASE_URL_KEYS].sort(), actual);
  });

  it('measures UTF-8 byte length rather than UTF-16 code units in overrides', () => {
    const euroValue = '\u20ac'.repeat(2500); // 2500 JS chars, 7500 UTF-8 bytes
    assert.throws(() => ecsOverrides('agent-container', { ...base, SDLC_EURO: euroValue }), (err: Error) => {
      assert.match(err.message, /^RunTask overrides are \d+ bytes, over the 7168-byte budget for ECS's 8192-byte limit; largest: SDLC_EURO \(7500 bytes\)/);
      assert.ok(!err.message.includes(euroValue));
      assert.ok(!err.message.includes(token));
      return true;
    });
  });

  it('GAP-300: policy env within validateEnv budget fits inside ECS_OVERRIDES_MAX on realistic and helper/juror runs', async () => {
    const routes = ['models', 'github', 'github-git'];
    const { maxEnvSerializedBytes } = evaluatePolicyEnvBudget([], { routes });
    const fleetJson = JSON.stringify({ repos: Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`org/repo-${i}`, { branch: 'main' }])) });
    const check = evaluatePolicyEnvBudget([['SDLC_FLEET_CONFIG', fleetJson], ['SDLC_APPROVALS_FALLBACK', 'github']], { routes });
    assert.equal(check.overBudget, false);
    assert.ok(check.serializedEntriesBytes <= maxEnvSerializedBytes);

    const helperToken = 'h.' + 'p'.repeat(300) + '.s';
    const helperRunEnv: Record<string, string> = {
      SDLC_FLEET_CONFIG: fleetJson,
      SDLC_APPROVALS_FALLBACK: 'github',
      FACTORY_RUN_ID: '01234567-89ab-cdef-0123-456789abcdef',
      FACTORY_RUN_TOKEN: helperToken,
      FACTORY_URL: 'https://factory.internal.example.com:8088',
      FACTORY_MODEL: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
      FACTORY_MEMORY_ARCHETYPE: 'personal-assistant',
      FACTORY_MEMORY: 'false',
      ...notebookEnv(),
      FACTORY_GATEKEEPER_EGRESS_URL: gw,
      ...gatekeeperEgressEnv({
        FACTORY_GATEKEEPER_EGRESS_URL: gw,
        FACTORY_RUN_TOKEN: helperToken,
        FACTORY_EGRESS_ROUTES: routes.join(','),
      }),
    };
    const out = ecsOverrides('agent-container', helperRunEnv);
    assert.ok(Buffer.byteLength(out, 'utf8') <= ECS_OVERRIDES_MAX);
    const kept = names(out);
    assert.ok(kept.includes('FACTORY_MEMORY'));
    assert.ok(kept.includes('MODELS_BASE_URL'));
    assert.ok(kept.includes('GITHUB_GIT_BASE_URL'));
    assert.ok(kept.includes('SDLC_FLEET_CONFIG'));

    // Also verify end-to-end through ecsRuntime.start() for a helper/juror compute record.
    const sent: string[][] = [];
    const rt = ecsRuntime({
      cluster: 'agent-factory-prod',
      taskMap: {},
      subnets: ['subnet-1'],
      securityGroups: ['sg-1'],
      cli: async (args) => {
        sent.push(args);
        return JSON.stringify({ tasks: [{ taskArn: 'arn:task/juror-1' }] });
      },
    });
    const helper = { ...echo, id: 'juror.helper.0123456789ab', provider: 'cloud', computeId: '__helper_juror' } as AgentRecord;
    const { handle } = await rt.start(helper, {}, { runId: 'run-juror-1', runEnv: helperRunEnv });
    assert.equal(handle, 'arn:task/juror-1');
    const overridesArg = sent[0][sent[0].indexOf('--overrides') + 1];
    assert.ok(Buffer.byteLength(overridesArg, 'utf8') <= ECS_OVERRIDES_MAX);
  });
});

describe('ecsRuntime.statuses batches DescribeTasks (control-plane CPU, Nov 29)', () => {
  function batchFake(failures: Array<{ arn: string; reason: string }> = []) {
    const calls: string[][] = [];
    const rt = ecsRuntime({
      cluster: 'c',
      taskMap: {},
      subnets: [],
      securityGroups: [],
      cli: async (args) => {
        calls.push(args);
        const asked = args.slice(args.indexOf('--tasks') + 1);
        const failed = new Set(failures.map((f) => f.arn));
        return JSON.stringify({
          tasks: asked
            .filter((h) => !failed.has(h))
            .map((h) =>
              h.endsWith('-stopped')
                ? { taskArn: h, lastStatus: 'STOPPED', stoppedReason: 'Essential container exited', containers: [{ name: 'agent-container', exitCode: 2 }] }
                : { taskArn: h, lastStatus: 'RUNNING' },
            ),
          failures: failures.filter((f) => asked.includes(f.arn)),
        });
      },
    });
    return { rt, calls };
  }

  it('asks for up to 100 tasks per AWS CLI call', async () => {
    const { rt, calls } = batchFake();
    const handles = Array.from({ length: 150 }, (_, i) => `arn:aws:ecs:us-east-1:1:task/c/t${i}`);
    const got = await rt.statuses!(handles);
    assert.equal(calls.length, 2, 'two describe-tasks calls for 150 tasks');
    assert.equal(calls[0].slice(calls[0].indexOf('--tasks') + 1).length, DESCRIBE_TASKS_MAX);
    assert.equal(got.size, 150);
    assert.deepEqual(got.get(handles[149]), { state: 'running' });
  });

  it('a failed chunk leaves only its own handles unanswered', async () => {
    let n = 0;
    const rt = ecsRuntime({
      cluster: 'c',
      taskMap: {},
      subnets: [],
      securityGroups: [],
      cli: async (args) => {
        if (n++ === 1) throw new Error('Command failed: aws ecs describe-tasks: timeout');
        const asked = args.slice(args.indexOf('--tasks') + 1);
        return JSON.stringify({ tasks: asked.map((h) => ({ taskArn: h, lastStatus: 'RUNNING' })) });
      },
    });
    const handles = Array.from({ length: 150 }, (_, i) => `arn:task/t${i}`);
    const got = await rt.statuses!(handles);
    assert.equal(got.size, DESCRIBE_TASKS_MAX, 'the first chunk keeps its answers');
    assert.equal(got.has('arn:task/t120'), false);
  });

  it('every chunk failing rejects the batch', async () => {
    const rt = ecsRuntime({ cluster: 'c', taskMap: {}, subnets: [], securityGroups: [], cli: async () => { throw new Error('Rate exceeded'); } });
    await assert.rejects(rt.statuses!(['arn:task/a', 'arn:task/b']), /Rate exceeded/);
  });

  it('reports stopped tasks with their exit code, MISSING as unknown, and leaves other failures unanswered', async () => {
    const { rt } = batchFake([
      { arn: 'arn:task/gone', reason: 'MISSING' },
      { arn: 'arn:task/throttled', reason: 'Rate exceeded' },
    ]);
    const got = await rt.statuses!(['arn:task/a-stopped', 'arn:task/b', 'arn:task/gone', 'arn:task/throttled']);
    assert.deepEqual(got.get('arn:task/a-stopped'), { state: 'stopped', exitCode: 2, reason: 'Essential container exited' });
    assert.deepEqual(got.get('arn:task/b'), { state: 'running' });
    assert.deepEqual(got.get('arn:task/gone'), { state: 'unknown' });
    assert.equal(got.has('arn:task/throttled'), false, 'a non-MISSING failure says nothing about the task');
  });
});

import { checkNoEgressSubnets } from './runtime-ecs.js';
import { test as t2 } from 'node:test';
import assert2 from 'node:assert/strict';

t2('Property Manager refuses agent subnets with an IGW or NAT route and accepts no-egress ones', async () => {
  const cliWith = (routes: object[]) => async (args: string[]) => args[1] === 'describe-subnets'
    ? JSON.stringify({ Subnets: [{ SubnetId: 'subnet-a', VpcId: 'vpc-1' }] })
    : JSON.stringify({ RouteTables: [{ VpcId: 'vpc-1', Associations: [{ SubnetId: 'subnet-a' }], Routes: routes }] });
  await checkNoEgressSubnets(cliWith([{ GatewayId: 'local' }, { GatewayId: 'vpce-1' }]), ['subnet-a']);
  await assert2.rejects(checkNoEgressSubnets(cliWith([{ GatewayId: 'igw-1', DestinationCidrBlock: '0.0.0.0/0' }]), ['subnet-a']), /igw-1/);
  await assert2.rejects(checkNoEgressSubnets(cliWith([{ NatGatewayId: 'nat-1' }]), ['subnet-a']), /nat-1/);
});

t2('Property Manager accepts a peering-only agent route table and still refuses an added NAT or IGW route', async () => {
  const cliWith = (routes: object[]) => async (args: string[]) => args[1] === 'describe-subnets'
    ? JSON.stringify({ Subnets: [{ SubnetId: 'subnet-a', VpcId: 'vpc-1' }] })
    : JSON.stringify({ RouteTables: [{ VpcId: 'vpc-1', Associations: [{ SubnetId: 'subnet-a' }], Routes: routes }] });
  const peering = [
    { GatewayId: 'local', DestinationCidrBlock: '10.99.0.0/16' },
    { VpcPeeringConnectionId: 'pcx-0example', DestinationCidrBlock: '10.0.1.0/24' },
    { VpcPeeringConnectionId: 'pcx-0example', DestinationCidrBlock: '10.0.2.0/24' },
  ];
  await checkNoEgressSubnets(cliWith(peering), ['subnet-a']);
  await assert2.rejects(checkNoEgressSubnets(cliWith([...peering, { NatGatewayId: 'nat-0example', DestinationCidrBlock: '0.0.0.0/0' }]), ['subnet-a']), /nat-0example/);
  await assert2.rejects(checkNoEgressSubnets(cliWith([...peering, { GatewayId: 'igw-0example', DestinationCidrBlock: '0.0.0.0/0' }]), ['subnet-a']), /igw-0example/);
});

t2('a subnet with no explicit association is checked against its own VPC main route table (review F3 on #858)', async () => {
  const calls: string[][] = [];
  const cli = (mainRoutes: object[], otherVpcRoutes: object[] = []) => async (args: string[]) => {
    calls.push(args);
    if (args[1] === 'describe-subnets') return JSON.stringify({ Subnets: [{ SubnetId: 'subnet-a', VpcId: 'vpc-1' }] });
    const filters = args.filter((a) => a.startsWith('Name='));
    if (filters.some((f) => f.includes('association.subnet-id'))) return JSON.stringify({ RouteTables: [] });
    if (filters.some((f) => f === 'Name=vpc-id,Values=vpc-1')) return JSON.stringify({ RouteTables: [{ VpcId: 'vpc-1', Associations: [{ Main: true }], Routes: mainRoutes }] });
    return JSON.stringify({ RouteTables: [{ VpcId: 'vpc-2', Associations: [{ Main: true }], Routes: otherVpcRoutes }] });
  };
  await assert2.rejects(checkNoEgressSubnets(cli([{ GatewayId: 'igw-main', DestinationCidrBlock: '0.0.0.0/0' }]), ['subnet-a']), /igw-main/);
  const mainCall = calls.find((a) => a.some((x) => x.includes('association.main')))!;
  assert2.ok(mainCall.includes('Name=vpc-id,Values=vpc-1'), 'main table lookup is scoped to the subnet VPC');
  // Another VPC's public main table does not refuse this subnet.
  await checkNoEgressSubnets(cli([{ GatewayId: 'local' }], [{ GatewayId: 'igw-other' }]), ['subnet-a']);
  await assert2.rejects(checkNoEgressSubnets(async (args) => (args[1] === 'describe-subnets' ? '{}' : '{}'), ['subnet-gone']), /subnet-gone not found/);
});

import { defaultEcsCli as sdkCli } from './runtime-ecs.js';
t2('the SDK cli serves ec2 describe-route-tables and describe-subnets for the subnet guard (#726)', async () => {
  const sent: Array<{ name: string; input: any }> = [];
  const ec2 = { send: async (cmd: any) => { sent.push({ name: cmd.constructor.name, input: cmd.input }); return { $metadata: {}, RouteTables: [], Subnets: [] }; } } as any;
  const cli = sdkCli('us-east-1', undefined, 5000, ec2);
  await cli(['ec2', 'describe-route-tables', '--filters', 'Name=association.subnet-id,Values=subnet-a,subnet-b', 'Name=vpc-id,Values=vpc-1']);
  assert2.equal(sent[0]!.name, 'DescribeRouteTablesCommand');
  assert2.deepEqual(sent[0]!.input.Filters, [{ Name: 'association.subnet-id', Values: ['subnet-a', 'subnet-b'] }, { Name: 'vpc-id', Values: ['vpc-1'] }]);
  await cli(['ec2', 'describe-subnets', '--subnet-ids', 'subnet-a']);
  assert2.equal(sent[1]!.name, 'DescribeSubnetsCommand');
  assert2.deepEqual(sent[1]!.input.SubnetIds, ['subnet-a']);
});

import { assignPublicIpFromEnv } from './runtime-ecs.js';
t2('FACTORY_ECS_ASSIGN_PUBLIC_IP: only "true" enables a public IP; unset or "false" gives boolean false and DISABLED', async () => {
  assert2.equal(assignPublicIpFromEnv(undefined), false);
  assert2.equal(assignPublicIpFromEnv('false'), false);
  assert2.equal(assignPublicIpFromEnv('TRUE'), false);
  assert2.equal(assignPublicIpFromEnv('true'), true);
  for (const [env, want] of [[undefined, 'DISABLED'], ['false', 'DISABLED'], ['true', 'ENABLED']] as const) {
    const calls: string[][] = [];
    const rt = ecsRuntime({
      cluster: 'c', taskMap: { 'echo-agent': 'fam' }, subnets: ['subnet-1'], securityGroups: ['sg-1'],
      assignPublicIp: assignPublicIpFromEnv(env), subnetGuard: false,
      cli: async (args) => { calls.push(args); return args[1] === 'run-task' ? JSON.stringify({ tasks: [{ taskArn: 'arn:task/x' }] }) : '{}'; },
    });
    await rt.start(echo, {}, { runId: 'run-1', runEnv: { FACTORY_RUN_ID: 'run-1' } });
    const net = JSON.parse(calls.find((a) => a[1] === 'run-task')![calls.find((a) => a[1] === 'run-task')!.indexOf('--network-configuration') + 1]!);
    assert2.equal(net.awsvpcConfiguration.assignPublicIp, want);
  }
});

describe('defaultEcsCli (#726: AWS SDK, no `aws` subprocess)', () => {
  function sdk(reply: (name: string) => unknown) {
    const sent: Array<{ name: string; input: any }> = [];
    const client = {
      send: async (cmd: any, opts?: { abortSignal?: AbortSignal }) => {
        sent.push({ name: cmd.constructor.name, input: cmd.input });
        assert.ok(opts?.abortSignal, 'every call carries a timeout signal');
        const r = reply(cmd.constructor.name);
        if (r instanceof Error) throw r;
        return r;
      },
    } as any;
    return { sent, cli: defaultEcsCli('us-east-1', client) };
  }

  it('run-task maps the CLI flags onto RunTask input and answers JSON', async () => {
    const { sent, cli } = sdk(() => ({ tasks: [{ taskArn: 'arn:task/1' }], failures: [] }));
    const net = { awsvpcConfiguration: { subnets: ['s'], securityGroups: ['g'], assignPublicIp: 'ENABLED' } };
    const out = await cli(['ecs', 'run-task', '--cluster', 'c', '--task-definition', 'fam', '--launch-type', 'FARGATE', '--network-configuration', JSON.stringify(net), '--overrides', '{"containerOverrides":[]}', '--started-by', 'factory:r1', '--client-token', 'r1-0']);
    assert.equal(JSON.parse(out).tasks[0].taskArn, 'arn:task/1');
    assert.equal(sent[0].name, 'RunTaskCommand');
    assert.deepEqual(sent[0].input, { cluster: 'c', taskDefinition: 'fam', launchType: 'FARGATE', networkConfiguration: net, overrides: { containerOverrides: [] }, startedBy: 'factory:r1', clientToken: 'r1-0' });
  });

  it('stop-task maps --task and --reason', async () => {
    const { sent, cli } = sdk(() => ({}));
    await cli(['ecs', 'stop-task', '--cluster', 'c', '--task', 'arn:task/1', '--reason', 'factory scale-to-zero']);
    assert.equal(sent[0].name, 'StopTaskCommand');
    assert.deepEqual(sent[0].input, { cluster: 'c', task: 'arn:task/1', reason: 'factory scale-to-zero' });
  });

  it('describe-tasks passes every handle after --tasks and keeps failures', async () => {
    const { sent, cli } = sdk(() => ({ tasks: [], failures: [{ arn: 'a', reason: 'MISSING' }] }));
    const out = JSON.parse(await cli(['ecs', 'describe-tasks', '--cluster', 'c', '--tasks', 'a', 'b', 'c']));
    assert.equal(sent[0].name, 'DescribeTasksCommand');
    assert.deepEqual(sent[0].input, { cluster: 'c', tasks: ['a', 'b', 'c'] });
    assert.equal(out.failures[0].reason, 'MISSING');
  });

  it('SDK errors keep their message so the role-assume retry and not-found handling still match', async () => {
    const { cli } = sdk(() => new Error('ECS was unable to assume the role'));
    await assert.rejects(cli(['ecs', 'run-task', '--cluster', 'c']), /unable to assume the role/);
  });

  it('refuses calls it does not serve instead of spawning anything, and times out hung ECS calls', async () => {
    const { cli } = sdk(() => ({}));
    await assert.rejects(cli(['ecs', 'list-tasks']), /unsupported AWS call/);
    await assert.rejects(cli(['s3', 'ls']), /unsupported AWS call/);

    const { sent, cli: minimalCli } = sdk(() => ({}));
    await minimalCli(['ecs', 'stop-task', '--cluster', 'c', '--task', 'arn:task/1']);
    assert.deepEqual(sent[0].input, { cluster: 'c', task: 'arn:task/1' });

    const hung = defaultEcsCli('us-east-1', { send: () => new Promise(() => {}) } as any, 10);
    await assert.rejects(hung(['ecs', 'describe-tasks', '--cluster', 'c', '--tasks', 'a']), /timed out/);
  });
});

describe('ecsRuntime concurrent tasks of one agent (#759)', () => {
  it('tracks each task by handle: stopping one never forgets the other', async () => {
    let n = 0;
    const rt = ecsRuntime({
      cluster: 'c',
      taskMap: { 'echo-agent': 'factory-echo-prod' },
      subnets: ['subnet-1'],
      securityGroups: ['sg-1'],
      cli: async (args) => (args[1] === 'run-task' ? JSON.stringify({ tasks: [{ taskArn: `arn:task/${++n}` }] }) : '{}'),
    });
    assert.equal(rt.concurrentRuns, true);
    const first = await rt.start(echo, {}, { runId: 'r1', runEnv: {} });
    const second = await rt.start(echo, {}, { runId: 'r2', runEnv: {} });
    assert.notEqual(first.handle, second.handle);
    await rt.stop(echo, second.handle);
    assert.equal(rt.running('echo-agent'), true, 'the first task is still running');
    await rt.stop(echo, first.handle);
    assert.equal(rt.running('echo-agent'), false);
  });
});
