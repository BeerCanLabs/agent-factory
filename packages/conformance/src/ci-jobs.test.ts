// DESIGN_AUTHORITY.md §6.18 RT10: an agent starts only CI jobs an admin approved, and reads their results as they are.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { RunTokens } from '@beercanlabs/factory-auth';
import { packSkillPackage } from '@beercanlabs/factory-contract';
import { createGatekeeperEgress } from '../../gatekeeper/src/egress/gatekeeper-egress.js';
import { read, repoRoot } from './support.js';

const SKILL = 'connectors/github-actions/skill';
const KEY = 'real-github-key-5678';
const listen = (s: http.Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

describe('RT10 CI jobs', () => {
  it('RT10 the bundled skill starts an approved job, reports a failure as a failure, and is refused any other', async () => {
    const seen: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
    const hub = http.createServer((req, res) => {
      seen.push({ url: req.url!, headers: req.headers });
      const path = req.url!.split('?')[0];
      req.resume();
      if (path.endsWith('/dispatches')) return void res.end('{"workflow_run_id":7}');
      if (path.endsWith('/runs/7')) return void res.end('{"id":7,"status":"completed","conclusion":"failure"}');
      if (path.endsWith('/runs/7/jobs')) return void res.end('{"jobs":[{"id":9,"name":"unit","conclusion":"failure","steps":[{"name":"Test","conclusion":"failure"}]}]}');
      if (path.endsWith('/jobs/9/logs')) return void res.writeHead(302, { location: '/kept/9' }).end();
      if (path === '/kept/9') return void res.end('##[error]one test failed\n');
      res.writeHead(404).end('{}');
    });
    const upstream = await listen(hub);
    const manifest = await packSkillPackage(join(repoRoot, SKILL));
    assert.ok(manifest.ok, JSON.stringify(manifest));
    const tokens = new RunTokens('ci-conformance-run-token-key-0123456789');
    const egress = createGatekeeperEgress({
      routes: [{ id: 'github', kind: 'http', upstream, credential: { secret: 'GITHUB_TOKEN', header: 'authorization', format: 'Bearer {}' } }] as never,
      prices: {}, runTokens: tokens, contextTtlMs: 0, enforceDeclaredActions: true,
      providers: [{ name: 't', async get(n: string) { return n === 'GITHUB_TOKEN' ? KEY : undefined; } }] as never,
      control: {
        async runContext(runId: string) {
          return {
            run: { runId, agentId: 'coder', state: 'WORKING', live: true }, agentState: 'WORKING', spend: { run: 0, day: 0, month: 0 }, grantedActions: manifest.manifest.actions,
            policy: { routes: ['github'], ciJobs: [{ repository: 'acme/app', workflow: 'test.yml', ref: 'main' }] },
          };
        },
        async requestApproval() { throw new Error('unused'); },
        async holdRequest() { throw new Error('no action of this skill waits for a person'); },
        async consumeApproval() { return false; },
        async ledger() {},
      } as never,
    });
    const url = await listen(egress);
    const token = await tokens.mint({ runId: 'r1', agentId: 'coder' });
    const use = (tool: string, args: object) =>
      new Promise<any>((resolve, reject) => {
        const code = 'import sys,json,github_actions as g;n,a=sys.argv[1:];print(next(t for t in g.tools() if t["name"]==n)["handler"](json.loads(a),{}))';
        const p = spawn('python3', ['-c', code, tool, JSON.stringify({ repository: 'acme/app', ...args })], { cwd: join(repoRoot, SKILL), env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1', GITHUB_BASE_URL: `${url}/github`, FACTORY_RUN_TOKEN: token } });
        let out = '';
        let err = '';
        p.stdout.on('data', (c) => (out += c));
        p.stderr.on('data', (c) => (err += c));
        p.on('close', () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(err || out)); } });
      });
    try {
      assert.equal((await use('start_ci_job', { workflow: 'test.yml', ref: 'main' })).runId, 7);
      const result = await use('get_ci_job', { runId: 7 });
      assert.deepEqual([result.finished, result.passed, result.result, result.jobs[0].failedSteps], [true, false, 'failure', ['Test']]);
      assert.deepEqual((await use('read_ci_log', { jobId: 9 })).errors, ['one test failed']);
      const before = seen.length;
      for (const other of [{ workflow: 'deploy.yml', ref: 'main' }, { workflow: 'test.yml', ref: 'dev' }, { repository: 'acme/other', workflow: 'test.yml', ref: 'main' }]) {
        assert.equal((await use('start_ci_job', other)).error, 'ci_job_not_approved');
      }
      assert.equal(seen.length, before, 'a refused job never reaches GitHub');
      assert.ok(seen.every((s) => !JSON.stringify(s.headers).includes(token)));
    } finally {
      for (const s of [egress, hub]) { s.closeAllConnections(); s.close(); }
    }
  });

  it('RT10 every call of the skill is a declared action, and starting a job is the only one that changes anything', () => {
    const src = read(`${SKILL}/skill.yaml`);
    const methods = [...src.matchAll(/method: (\w+)/g)].map((m) => m[1]);
    assert.deepEqual(methods.filter((m) => m !== 'GET'), ['POST']);
    assert.match(src, /workflows\/\{workflow\}\/dispatches/);
  });
});
