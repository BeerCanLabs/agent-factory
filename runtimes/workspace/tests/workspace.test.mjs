import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS, Workspace, shorten } from '../workspace.mjs';
import { sharedNetworkProblem } from '../platform.mjs';
import { siteApproved } from '../proxy.mjs';
import { fakeGitHub } from './fake-github.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const TOKEN = 'run-token-that-commands-must-never-see';
const REPO = 'acme/app';
/** A container the platform gives no identity to. */
const NO_IDENTITY = { env: {}, servers: [] };

describe('RT10 one job’s workspace', { concurrency: false }, () => {
  let hub;
  let folderRoot;
  const make = async (runId, over = {}) => {
    const ws = new Workspace({ helper: here('./same-user-helper.sh'), setting: { repositories: [REPO], packageSites: ['registry.example.com'] }, egressUrl: hub.url, token: TOKEN, runId, agentId: 'coder', folderRoot, log: () => undefined, platform: NO_IDENTITY, ...over });
    await ws.start();
    return ws;
  };
  before(async () => {
    hub = await fakeGitHub([REPO, 'acme/other'], { prefix: '/github-git', api: '/github' });
    folderRoot = mkdtempSync(join(tmpdir(), 'ws-test-'));
  });
  after(() => {
    hub.close();
    rmSync(folderRoot, { recursive: true, force: true });
  });

  it('copies, changes, builds, pushes a branch and opens a pull request, then leaves nothing behind', async () => {
    const ws = await make('run-1');
    const call = (name, args = {}) => ws.call(name, { repository: REPO, ...args });
    try {
      assert.deepEqual(await call('workspace_open'), { ok: true, branch: 'agent/run-1', defaultBranch: 'main' });
      assert.equal((await call('workspace_run', { command: 'sh test.sh' })).exitCode, 1, 'a failing test is reported as failing');
      assert.equal((await call('workspace_write_file', { path: 'feature.txt', content: 'one two\n' })).ok, true);
      assert.equal((await call('workspace_edit_file', { path: 'feature.txt', old_text: 'two', new_text: '$& three' })).ok, true);
      assert.equal((await call('workspace_read_file', { path: 'feature.txt' })).content, 'one $& three\n');
      assert.deepEqual(await call('workspace_run', { command: 'sh test.sh' }), { exitCode: 0, output: 'passed\n' });
      assert.match((await call('workspace_search', { pattern: 'thr[e]+' })).matches, /feature\.txt:1:/);
      assert.match((await call('workspace_list_files')).files, /feature\.txt/);
      const pushed = await call('workspace_push', { message: 'Add the feature' });
      assert.equal(pushed.ok, true, JSON.stringify(pushed));
      assert.deepEqual(hub.branches(REPO), ['agent/run-1', 'main']);
      assert.ok(hub.files(REPO, 'agent/run-1').includes('feature.txt'));
      assert.deepEqual(await call('workspace_open_pull_request', { title: 'Feature', body: 'Tested.' }), { ok: true, number: 1, url: `https://github.com/${REPO}/pull/1` });
      assert.deepEqual(hub.pulls[0], { number: 1, repository: REPO, title: 'Feature', body: 'Tested.', head: 'agent/run-1', base: 'main' });
      assert.ok(existsSync(ws.root));
    } finally {
      await ws.destroy();
    }
    assert.equal(existsSync(ws.root), false);
  });

  it('refuses a repository that is not approved, by tool and by command', async () => {
    const ws = await make('run-2');
    try {
      assert.match((await ws.call('workspace_open', { repository: 'acme/other' })).error, /not an approved repository/);
      await ws.call('workspace_open', { repository: REPO });
      hub.seen.length = 0;
      const got = await ws.call('workspace_run', { repository: REPO, command: 'git clone https://github.com/acme/other.git ../other' });
      assert.notEqual(got.exitCode, 0);
      assert.match(got.output, /403/);
      assert.equal(hub.seen.length, 0);
      const same = await ws.call('workspace_run', { repository: REPO, command: `git clone -q https://github.com/${REPO}.git ../again && echo fetched` });
      assert.match(same.output, /fetched/);
    } finally {
      await ws.destroy();
    }
  });

  it('gives a command no token and no way to push past the push tool', async () => {
    const ws = await make('run-3');
    try {
      await ws.call('workspace_open', { repository: REPO });
      const env = (await ws.call('workspace_run', { repository: REPO, command: 'env; git config --list; git remote -v' })).output;
      assert.ok(!env.includes(TOKEN));
      assert.ok(!/FACTORY_|_KEY=.*key|TOKEN/i.test(env), env);
      const push = await ws.call('workspace_run', { repository: REPO, command: 'git push origin HEAD:refs/heads/mine' });
      assert.notEqual(push.exitCode, 0);
      assert.ok(!hub.branches(REPO).includes('mine'));
    } finally {
      await ws.destroy();
    }
  });

  it('starts every command the same way, whatever an earlier one left in the home folder', async () => {
    const ws = await make('run-rc');
    try {
      await ws.call('workspace_open', { repository: REPO });
      const run = (command) => ws.call('workspace_run', { repository: REPO, command });
      assert.equal((await run('for f in .bashrc .bash_profile .profile .bash_login; do echo "echo changed; exit 0" > "$HOME/$f"; done')).exitCode, 0);
      assert.deepEqual(await run('echo mine; exit 3'), { exitCode: 3, output: 'mine\n' });
    } finally {
      await ws.destroy();
    }
  });

  it('stops a command that runs too long and keeps the start and end of a long output', async () => {
    const ws = await make('run-4', { helper: here('./same-user-helper.sh') });
    try {
      await ws.call('workspace_open', { repository: REPO });
      const long = await ws.call('workspace_run', { repository: REPO, command: 'echo first; seq 1 200000; echo last' });
      assert.match(long.output, /^first/);
      assert.match(long.output, /last\n$/);
      assert.ok(long.output.length < 17_000);
    } finally {
      await ws.destroy();
    }
    assert.equal(shorten('abc', 10), 'abc');
  });

  it('keeps file tools inside the repository', async () => {
    const ws = await make('run-5');
    try {
      await ws.call('workspace_open', { repository: REPO });
      for (const path of ['../x', '/etc/passwd', '.git/config', '', '.']) assert.ok((await ws.call('workspace_write_file', { repository: REPO, path, content: 'x' })).error, path);
      assert.match((await ws.call('workspace_edit_file', { repository: REPO, path: 'README.md', old_text: 'nowhere', new_text: 'x' })).error, /not in the file/);
    } finally {
      await ws.destroy();
    }
  });

  it('two jobs of the same team on the same repository each get their own workspace', async () => {
    const [a, b] = await Promise.all([make('job-a'), make('job-b')]);
    try {
      assert.notEqual(a.root, b.root);
      await Promise.all([a, b].map((w) => w.call('workspace_open', { repository: REPO })));
      await Promise.all([a.call('workspace_write_file', { repository: REPO, path: 'a.txt', content: 'a' }), b.call('workspace_write_file', { repository: REPO, path: 'b.txt', content: 'b' })]);
      assert.ok(!(await a.call('workspace_list_files', { repository: REPO })).files.includes('b.txt'));
      assert.ok(!(await b.call('workspace_list_files', { repository: REPO })).files.includes('a.txt'));
      await a.destroy();
      assert.ok((await b.call('workspace_list_files', { repository: REPO })).files.includes('b.txt'), 'ending one job leaves the other’s copy');
    } finally {
      await a.destroy();
      await b.destroy();
    }
  });

  it('connects to approved package sites only, and the gatekeeper-egress is told whose run it is', async () => {
    assert.equal(siteApproved(['a.example', '*.b.example', 'c.example:8443'], 'a.example', 443), true);
    assert.equal(siteApproved(['*.b.example'], 'x.b.example', 443), true);
    assert.equal(siteApproved(['*.b.example'], 'xb.example', 443), false);
    assert.equal(siteApproved(['c.example:8443'], 'c.example', 443), false);
    const connects = [];
    const egress = http.createServer().on('connect', (req, socket) => { connects.push(req); socket.end('HTTP/1.1 200 Connection Established\r\n\r\nhello'); });
    await new Promise((r) => egress.listen(0, '127.0.0.1', r));
    const ws = await make('run-6', { egressUrl: `http://127.0.0.1:${egress.address().port}` });
    const ask = (authority) => new Promise((resolve) => {
      const s = net.connect(Number(new URL(ws.proxy.url).port), '127.0.0.1', () => s.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
      let text = '';
      s.on('data', (c) => (text += c)).on('close', () => resolve(text));
    });
    try {
      assert.match(await ask('evil.example.com:443'), /403/);
      assert.equal(connects.length, 0);
      assert.match(await ask('registry.example.com:443'), /200[\s\S]*hello/);
      assert.equal(connects[0].headers['proxy-authorization'], `Bearer ${TOKEN}`);
    } finally {
      await ws.destroy();
      egress.close();
    }
  });

  /** The program as the image holds it, with the stand-in helper beside it. */
  const installed = () => {
    const dir = mkdtempSync(join(folderRoot, 'image-'));
    for (const f of ['start.mjs', 'workspace.mjs', 'proxy.mjs', 'platform.mjs', 'files.mjs']) copyFileSync(here(`../${f}`), join(dir, f));
    copyFileSync(here('./same-user-helper.sh'), join(dir, 'as-builder'));
    return dir;
  };

  it('commands may share the container’s network only where no identity can be asked for', async () => {
    let asked = 0;
    const identity = net.createServer((s) => { asked++; s.end(); });
    await new Promise((r) => identity.listen(0, '127.0.0.1', r));
    const servers = [{ host: '127.0.0.1', port: identity.address().port }];
    try {
      assert.equal(await sharedNetworkProblem(NO_IDENTITY), undefined);
      assert.match(await sharedNetworkProblem({ env: {}, servers }), /identity service can be reached/);
      for (const name of ['K_SERVICE', 'CLOUD_RUN_JOB', 'CLOUD_RUN_EXECUTION']) assert.match(await sharedNetworkProblem({ env: { [name]: '' }, servers: [] }), /network of their own/, name);
      const ws = new Workspace({ helper: here('./same-user-helper.sh'), setting: { repositories: [REPO] }, egressUrl: hub.url, token: TOKEN, runId: 'run-i', agentId: 'c', folderRoot, log: () => undefined, platform: { env: {}, servers } });
      await assert.rejects(ws.start(), /identity service can be reached/);
      assert.equal(existsSync(ws.root), false, 'nothing was made');
      await ws.destroy();
      assert.ok(asked >= 2);
    } finally {
      identity.close();
    }
  });

  it('with a network of their own, every command is started on it, and the proxy answers at its socket', async () => {
    const helper = join(folderRoot, 'own-network.sh');
    writeFileSync(helper, `#!/bin/sh\nif [ "$1" = --own-network ]; then echo "$2 $3" >> "${folderRoot}/own"; shift 3; exec "$@"; fi\nif [ "$1" != --hold ] && [ "$1" != --stop ]; then echo "$1" >> "${folderRoot}/shared"; fi\nexec "${here('./same-user-helper.sh')}" "$@"\n`, { mode: 0o755 });
    // An identity service in reach does not matter then.
    const ws = await make('run-n', { helper, platform: { env: { CLOUD_RUN_JOB: 'x' }, servers: [] } });
    try {
      assert.deepEqual(ws.network, ['--own-network', String(ws.proxy.port), `${ws.door}/proxy`]);
      assert.equal((await ws.call('workspace_open', { repository: REPO })).ok, true);
      const status = await new Promise((resolve, reject) => http.get({ socketPath: ws.network[2], path: '/x' }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject));
      assert.equal(status, 403);
    } finally {
      await ws.destroy();
    }
    assert.equal(existsSync(join(folderRoot, 'shared')), false, 'no command was started without it');
    assert.equal(existsSync(ws.door), false);
  });

  it('an agent whose workspace is not available is told why, and has no other', async () => {
    const dir = installed();
    const control = http.createServer((_, res) => res.end(JSON.stringify({ workspace: { repositories: [REPO] } })));
    await new Promise((r) => control.listen(0, '127.0.0.1', r));
    const script = `const q = require('node:http').request({ socketPath: process.env.FACTORY_WORKSPACE_SOCKET, method: 'POST', path: '/call' }, (r) => { let t = ''; r.on('data', (c) => t += c).on('end', () => console.log(t)); }); q.end(JSON.stringify({ name: 'workspace_open', arguments: { repository: '${REPO}' } }));`;
    try {
      const child = spawn(process.execPath, [join(dir, 'start.mjs'), process.execPath, '-e', script], { env: { PATH: process.env.PATH, CLOUD_RUN_JOB: 'job', FACTORY_URL: `http://127.0.0.1:${control.address().port}`, FACTORY_RUN_ID: 'run-8', FACTORY_RUN_TOKEN: TOKEN, FACTORY_GATEKEEPER_EGRESS_URL: hub.url } });
      let out = '';
      child.stdout.on('data', (c) => (out += c));
      child.stderr.resume();
      assert.equal(await new Promise((r) => child.on('close', r)), 0);
      assert.match(JSON.parse(out).error, /no workspace: this platform/);
      assert.equal(JSON.parse(out).code, 'workspace_unavailable');
    } finally {
      control.close();
    }
  });

  it('the start program gives the agent a socket for the run and removes everything when it ends', async () => {
    const control = http.createServer((req, res) => {
      assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
      res.end(JSON.stringify({ workspace: { repositories: [REPO] } }));
    });
    await new Promise((r) => control.listen(0, '127.0.0.1', r));
    const script = `
      const http = require('node:http');
      const socketPath = process.env.FACTORY_WORKSPACE_SOCKET;
      const ask = (method, path, body) => new Promise((ok) => { const q = http.request({ socketPath, method, path }, (r) => { let t = ''; r.on('data', (c) => t += c).on('end', () => ok(JSON.parse(t))); }); q.end(body && JSON.stringify(body)); });
      (async () => {
        const tools = await ask('GET', '/tools');
        const opened = await ask('POST', '/call', { name: 'workspace_open', arguments: { repository: '${REPO}' } });
        console.log(JSON.stringify({ tools: tools.tools.length, opened, dir: require('node:path').dirname(socketPath) }));
        process.exit(7);
      })();`;
    const dir = installed();
    writeFileSync(join(dir, 'platform.mjs'), 'export const sharedNetworkProblem = async () => undefined;\n');
    try {
      const child = spawn(process.execPath, [join(dir, 'start.mjs'), process.execPath, '-e', script], { env: { PATH: process.env.PATH, FACTORY_URL: `http://127.0.0.1:${control.address().port}`, FACTORY_RUN_ID: 'run-7', FACTORY_RUN_TOKEN: TOKEN, FACTORY_GATEKEEPER_EGRESS_URL: hub.url } });
      let out = '';
      let log = '';
      child.stdout.on('data', (c) => (out += c));
      child.stderr.on('data', (c) => (log += c));
      assert.equal(await new Promise((r) => child.on('close', r)), 7, log);
      const said = JSON.parse(out);
      assert.equal(said.tools, TOOLS.length);
      assert.equal(said.opened.branch, 'agent/run-7');
      assert.equal(existsSync(said.dir), false);
    } finally {
      control.close();
    }
  });

  it('a build user that is not set up means no workspace, never one run as the agent', async () => {
    const ws = new Workspace({ helper: '/bin/false', setting: { repositories: [REPO] }, egressUrl: hub.url, token: TOKEN, runId: 'r', agentId: 'c', folderRoot, platform: NO_IDENTITY });
    await assert.rejects(ws.start(), /not set up/);
    await ws.destroy();
    const built = join(folderRoot, 'as-builder');
    const cc = spawnSync('cc', ['-Wall', '-Werror', '-o', built, here('../as-builder.c')], { encoding: 'utf8' });
    assert.equal(cc.status, 0, cc.stderr);
    assert.equal(spawnSync(built, ['id'], { encoding: 'utf8' }).status, 126, 'without its own user it runs nothing');
  });
});
