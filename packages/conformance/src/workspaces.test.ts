// DESIGN_AUTHORITY.md §6.18 RT10: a coding agent works in a workspace of its own, through the gatekeeper-egress, with no real key in it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type http from 'node:http';
import type net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunTokens } from '@beercanlabs/factory-auth';
import { createGatekeeperEgress } from '@beercanlabs/factory-gatekeeper';
import { read, repoRoot } from './support.js';

const AT = 'runtimes/workspace';
const REPO = 'acme/app';
const REAL_KEY = 'github-key-only-the-gatekeeper-egress-holds';
const load = (file: string) => import(join(repoRoot, AT, file)) as Promise<any>;

describe('RT10 workspaces', { concurrency: false }, () => {
  it('RT10 the workspace’s own tests pass', () => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ['--test', join(repoRoot, AT, 'tests/workspace.test.mjs')], { encoding: 'utf8', env });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`.slice(-3000));
  });

  // TSK-729. The folder, the branch and the container are per run, so the same holds for two jobs of one team.
  it('RT10 two coding jobs of one agent on one repository, at once: no shared files, two branches, two pull requests, no key inside', async () => {
    const { Workspace } = await load('workspace.mjs');
    const { fakeGitHub } = await load('tests/fake-github.mjs');
    const hub = await fakeGitHub([REPO, 'acme/secret']);
    const folderRoot = mkdtempSync(join(tmpdir(), 'conformance-ws-'));
    const tokens = new RunTokens('conformance-workspace-run-token-key-0123');
    const rows: Array<Record<string, any>> = [];
    const live = new Set(['job-1', 'job-2']);
    const egress = createGatekeeperEgress({
      routes: [
        { id: 'github-git', kind: 'http', upstream: hub.url, credential: { secret: 'GITHUB_TOKEN', header: 'authorization', format: 'x-access-token:{}', encoding: 'basic' } },
        { id: 'github', kind: 'http', upstream: hub.url, credential: { secret: 'GITHUB_TOKEN', header: 'authorization', format: 'token {}' } },
      ],
      prices: {}, runTokens: tokens, contextTtlMs: 0, enforceDeclaredActions: true,
      providers: [{ name: 'test', async get(name: string) { return name === 'GITHUB_TOKEN' ? REAL_KEY : undefined; } }],
      control: {
        async runContext(runId: string) {
          return live.has(runId) ? { run: { runId, agentId: 'coder', state: 'WORKING', live: true }, agentState: 'WORKING', policy: { routes: [], workspace: { repositories: [REPO] } }, spend: { run: 0, day: 0, month: 0 }, grantedActions: [] } : null;
        },
        async requestApproval() { throw new Error('unused'); },
        async holdRequest() { return { approvalId: 'h', state: 'pending' }; },
        async consumeApproval() { return false; },
        async ledger(e: Record<string, any>) { rows.push(e); },
      },
    } as unknown as Parameters<typeof createGatekeeperEgress>[0]) as http.Server;
    await new Promise<void>((r) => egress.listen(0, '127.0.0.1', r));
    const egressUrl = `http://127.0.0.1:${(egress.address() as net.AddressInfo).port}`;
    const helper = join(repoRoot, AT, 'tests/same-user-helper.sh');

    /** One coding job from start to end, as an agent would drive it. */
    const job = async (runId: string, file: string) => {
      const token = await tokens.mint({ runId, agentId: 'coder' });
      const ws = new Workspace({ helper, setting: { repositories: [REPO] }, egressUrl, token, runId, agentId: 'coder', folderRoot, platform: { env: {}, servers: [] } });
      const began = Date.now();
      await ws.start();
      const call = async (name: string, args: object = {}) => {
        const got = await ws.call(name, { repository: REPO, ...args });
        assert.equal(got.error, undefined, `${runId} ${name}: ${JSON.stringify(got)}`);
        return got;
      };
      try {
        await call('workspace_open');
        await call('workspace_write_file', { path: 'feature.txt', content: `${runId}\n` });
        await call('workspace_write_file', { path: file, content: `${runId}\n` });
        const built = await call('workspace_run', { command: 'sleep 1; sh test.sh; ls; cat feature.txt; env; git config --list' });
        assert.equal(built.exitCode, 0, built.output);
        assert.ok(!built.output.includes(REAL_KEY) && !built.output.includes(token), 'no key and no run token in the workspace');
        await call('workspace_push', { message: `Work of ${runId}` });
        // The gatekeeper-egress refuses these whatever the workspace itself would do.
        const direct = (path: string) => fetch(`${egressUrl}${path}`, { headers: { 'x-factory-run-token': token } });
        assert.equal((await direct('/github-git/acme/secret.git/info/refs?service=git-upload-pack')).status, 403);
        const toMain = await ws.proxy.whilePushing((base: string) => ws.call('workspace_run', { repository: REPO, command: `git push ${base}/${REPO}.git HEAD:refs/heads/main` }));
        assert.notEqual(toMain.exitCode, 0, 'the default branch is never pushed to');
        const pull = await call('workspace_open_pull_request', { title: `Work of ${runId}`, body: 'Tested.' });
        return { began, ended: Date.now(), output: built.output as string, pull, root: ws.root as string };
      } finally {
        await ws.destroy();
      }
    };

    try {
      const [one, two] = await Promise.all([job('job-1', 'one.txt'), job('job-2', 'two.txt')]);
      assert.ok(one.began < two.ended && two.began < one.ended, 'they ran at the same time');
      assert.ok(one.output.includes('one.txt') && !one.output.includes('two.txt'));
      assert.ok(two.output.includes('two.txt') && !two.output.includes('one.txt'));
      assert.deepEqual(hub.branches(REPO), ['agent/job-1', 'agent/job-2', 'main']);
      assert.deepEqual(hub.files(REPO, 'main'), ['README.md', 'test.sh']);
      assert.deepEqual(hub.files(REPO, 'agent/job-1'), ['README.md', 'feature.txt', 'one.txt', 'test.sh']);
      assert.deepEqual(hub.files(REPO, 'agent/job-2'), ['README.md', 'feature.txt', 'test.sh', 'two.txt']);
      assert.notEqual(one.pull.number, two.pull.number);
      assert.deepEqual(hub.pulls.map((p: any) => p.head).sort(), ['agent/job-1', 'agent/job-2']);
      for (const r of [one, two]) assert.equal(existsSync(r.root), false, 'the workspace is gone when its job ends');
      assert.ok(hub.seen.every((s: any) => s.headers.authorization && !s.headers['x-factory-run-token']), 'GitHub sees the factory’s credential, never a run token');
      for (const runId of live) assert.ok(rows.some((r) => r.runId === runId && r.action === 'EGRESS'), `${runId} is in the ledger`);
    } finally {
      egress.closeAllConnections();
      egress.close();
      hub.close();
      rmSync(folderRoot, { recursive: true, force: true });
    }
  });

  it('RT10 BR1 the first program alone is root: it keeps two rights, reads no request, and starts the agent and the commands as other users', async () => {
    const docker = read(`${AT}/Dockerfile`);
    assert.match(docker, /find \/ -xdev -type f -perm \/6000 -exec chmod a-s/);
    assert.doesNotMatch(docker, /chmod [2467][0-7]{3}|chmod \S*\+s/, 'no file of the image changes its user when it runs');
    const c = read(`${AT}/as-builder.c`);
    const launch = c.slice(c.indexOf('static int launch('), c.indexOf('int main('));
    assert.match(launch, /limit_to\(1u << CAP_SETUID \| 1u << CAP_SETGID\)/);
    assert.match(c, /who\.uid == AGENT\) return fd;/, 'only the agent’s user is answered');
    assert.equal(launch.match(/accept4?\(/g), null, 'and nobody is answered another way');
    assert.doesNotMatch(launch, /recv|read\(fd/, 'root reads nothing the agent sends');
    assert.equal(launch.match(/fork\(\)/g)?.length, launch.match(/become\((?:AGENT|BUILDER|STOPPER), (?:AGENT|BUILDER)\)/g)?.length, 'every process it starts leaves root first');
    const { WORKSPACE_LAUNCH: at } = await import('@beercanlabs/factory-property-manager');
    assert.ok(docker.includes(`ENTRYPOINT ${JSON.stringify(at.entrypoint).replaceAll(',', ', ')}\nCMD ${JSON.stringify(at.command).replaceAll(',', ', ')}`), 'the image and the factory name the same first program');
    assert.match(read(`${AT}/entry.sh`), /^umask 077$/m);
    assert.match(read('scripts/compose-e2e.sh'), /isolation-check\.mjs/, 'the real image is checked in CI');
    // Whether commands are kept from the platform's identity is decided by what is found, never by a setting.
    assert.doesNotMatch(read(`${AT}/start.mjs`) + read(`${AT}/workspace.mjs`), /platform:|env\.WORKSPACE_/);
    assert.match(docker, /platform\.mjs/);
  });

  it('RT10 the shared runtime runs no command: it only speaks to the workspace beside it', () => {
    const src = read('runtimes/agent-runtime/runtime/workspace.py');
    assert.doesNotMatch(src, /subprocess|os\.(?:system|popen|exec|spawn|fork)/);
  });

  it('RT10 every landing zone can give an agent a workspace, and sets its size', () => {
    for (const f of ['landing-zones/aws/ecs.tf', 'landing-zones/gcp/cloud_run.tf', 'landing-zones/compose/docker-compose.yml']) {
      for (const name of ['FACTORY_WORKSPACE_IMAGE', 'FACTORY_WORKSPACE_CPU', 'FACTORY_WORKSPACE_MEMORY_MIB']) assert.ok(read(f).includes(name), `${f}: ${name}`);
    }
  });
});
