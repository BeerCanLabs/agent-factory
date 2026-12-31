import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { main, parseAddonApproval, parseSkillAdoptionArgs } from './main.js';
import { FileStore } from './credentials.js';

const MAIN = fileURLToPath(new URL('./main.ts', import.meta.url));

/** Runs the real entry point with its own HOME, as the installer does. */
async function factory(home: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  const store = new FileStore(join(home, '.config', 'factory-cli', 'credentials.json'));
  let out = '';
  let err = '';
  const origEnv = { ...process.env };
  try {
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = join(home, '.config');
    for (const [k, v] of Object.entries(env)) {
      process.env[k] = v;
    }
    const code = await main(args, {
      store,
      streams: {
        stdout: {
          write: (s: string, cb?: () => void) => {
            out += s;
            cb?.();
            return true;
          },
        },
        stderr: {
          write: (s: string, cb?: () => void) => {
            err += s;
            cb?.();
            return true;
          },
        },
      },
    });
    return { code, out, err };
  } catch (e: unknown) {
    return { code: 1, out, err: err + (e instanceof Error ? e.message : String(e)) + '\n' };
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
  }
}

describe('§6.17 CL10 factory config, which the ops repository\'s installer uses', () => {
  it('CL10 sets and shows the address, sign-in method, theme and manager', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cli-main-'));
    assert.match((await factory(home, ['config', 'get'])).out, /address  \(not set\)/);
    for (const [k, v] of [['address', 'agent-factory.example.com'], ['auth', 'cloudflare-access'], ['theme', 'light'], ['manager', 'chief']]) {
      const r = await factory(home, ['config', 'set', k, v]);
      assert.equal(r.code, 0, `${k}: ${r.err}`);
    }
    const got = (await factory(home, ['config', 'get'])).out;
    assert.match(got, /address  https:\/\/agent-factory\.example\.com\n/);
    assert.match(got, /auth     cloudflare-access/);
    assert.match(got, /theme    light/);
    assert.match(got, /manager  chief/);
    assert.deepEqual(JSON.parse(await readFile(join(home, '.config', 'factory-cli', 'config.json'), 'utf8')), { instance: 'https://agent-factory.example.com', auth: 'cloudflare-access', theme: 'light', manager: 'chief' });
  });

  it('CL10 refuses values that are not usable and changes nothing', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cli-main-'));
    for (const args of [['address', 'http://remote.example.com'], ['address', 'https://u:p@x.example.com'], ['auth', 'saml'], ['theme', 'neon'], ['manager', '../x'], ['colour', 'red']]) {
      const r = await factory(home, ['config', 'set', ...args]);
      assert.equal(r.code, 1, args.join(' '));
      assert.ok(r.err.length > 0);
    }
    assert.match((await factory(home, ['config', 'get'])).out, /address  \(not set\)/);
  });

  it('CL10 moving to a different address signs out of the old one and forgets how it signed in', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cli-main-'));
    await factory(home, ['config', 'set', 'address', 'old.example.com']);
    await factory(home, ['config', 'set', 'auth', 'cloudflare-access']);
    const creds = join(home, '.config', 'factory-cli', 'credentials.json');
    await mkdir(join(home, '.config', 'factory-cli'), { recursive: true });
    await writeFile(creds, JSON.stringify({ 'https://old.example.com': 'saved-token', 'https://keep.example.com': 'other' }));
    const cf = join(home, '.cloudflared');
    await mkdir(cf);
    await writeFile(join(cf, 'old.example.com-abc123-token'), 'x');

    await factory(home, ['config', 'set', 'address', 'new.example.com']);
    assert.deepEqual(JSON.parse(await readFile(creds, 'utf8')), { 'https://keep.example.com': 'other' }, 'only the old address\'s sign-in goes');
    assert.match((await factory(home, ['config', 'get'])).out, /auth     auto/);
    const { readdir } = await import('node:fs/promises');
    assert.deepEqual(await readdir(cf), [], 'cloudflared\'s copy goes too');

    // Setting the same address again changes nothing.
    await factory(home, ['config', 'set', 'auth', 'oidc']);
    await factory(home, ['config', 'set', 'address', 'new.example.com']);
    assert.match((await factory(home, ['config', 'get'])).out, /auth     oidc/);
  });

  it('CL10 --version and an unknown command', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cli-main-'));
    assert.match((await factory(home, ['--version'])).out, /^\d+\.\d+\.\d+\n$/);
    const bad = await factory(home, ['frobnicate']);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /unknown command "frobnicate"/);
  });
});


/** A factory that answers the few routes the commands use, and remembers what it was asked. */
async function fakeServer(roles: string[], opts: { onSkillUpload?: (req: http.IncomingMessage, body: string, attempts: number) => { status: number; body: unknown }; onJson?: (method: string, path: string, body: string) => { status: number; body: unknown } | undefined } = {}) {
  const seen: Array<{ method: string; path: string; token?: string; body: string }> = [];
  let uploadAttempts = 0;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ method: req.method ?? '', path: req.url ?? '', token: req.headers['cf-access-token'] as string | undefined, body });
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.url === '/api/v1/registry/skills' && req.method === 'POST') {
      uploadAttempts++;
      if (opts.onSkillUpload) {
        const out = opts.onSkillUpload(req, body, uploadAttempts);
        return json(out.status, out.body);
      }
      if (req.headers['cf-access-token'] !== 'assertion-1') return json(401, {});
      return json(201, { id: 'e2e-ping', version: '1.0.0', packageHash: '0123456789abcdef' });
    }
    if (req.headers['cf-access-token'] !== 'assertion-1') return json(401, {});
    if (opts.onJson) {
      const out = opts.onJson(req.method ?? '', req.url ?? '', body);
      if (out) return json(out.status, out.body);
    }
    if (req.url === '/api/v1/whoami') return json(200, { actor: 'access:dale@example.com', roles });
    if (req.url === '/api/v1/agents') return json(200, [{ id: 'donna', state: 'SLEEPING' }, { id: 'rosie', state: 'WORKING' }]);
    if (req.url === '/api/v1/readiness') return json(200, { ready: false, rows: [{ id: 'default_model', label: 'Default model set', status: 'red', detail: 'no default model is set', fix: 'Admit a model.' }], unmet: [{ id: 'default_model' }], notDelivered: [] });
    if (req.url === '/api/v1/spend') return json(200, { totalUsd: 12.5, apiKey: 'sk-live-1' });
    if (req.url === '/api/v1/registry/agents/donna/budget' && req.method === 'PUT') return json(200, { ok: true });
    if (req.url === '/api/v1/approvals/12' && req.method === 'POST') return json(200, { ok: true });
    if (req.url === '/api/v1/skills') return json(200, Array.from({ length: 3000 }, (_, i) => ({ id: `skill-${i}`, description: 'x'.repeat(150) })));
    json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe('§6.17 CL11 commands as subcommands, for scripts', () => {
  const env = (url: string) => ({ FACTORY_URL: url, FACTORY_CLI_ACCESS_TOKEN: 'assertion-1' });

  it('CL11 a read prints a table, or the raw answer with --json, and exits 0', async () => {
    const srv = await fakeServer(['viewer']);
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-cmd-'));
      const table = await factory(home, ['agents'], env(srv.url));
      assert.equal(table.code, 0, table.err);
      assert.match(table.out, /ID\s+STATE\ndonna\s+SLEEPING\nrosie\s+WORKING/);
      const json = await factory(home, ['spend', '--json'], env(srv.url));
      assert.deepEqual(JSON.parse(json.out), { totalUsd: 12.5, apiKey: '[hidden]' });
      assert.ok(srv.seen.filter((s) => s.path === '/api/v1/agents').every((s) => s.token === 'assertion-1'));
    } finally {
      await srv.close();
    }
  });

  it('CL4 a change from a script is refused without --yes and sends nothing; with --yes it runs', async () => {
    const srv = await fakeServer(['admin']);
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-cmd-'));
      const refused = await factory(home, ['budget', 'donna', '5', 'daily'], env(srv.url));
      assert.equal(refused.code, 1);
      assert.match(refused.err, /add --yes to run it from a script/);
      assert.ok(!srv.seen.some((s) => s.method === 'PUT'));
      const done = await factory(home, ['budget', 'donna', '5', 'daily', '--yes'], env(srv.url));
      assert.equal(done.code, 0, done.err);
      assert.match(done.out, /^Done: set an agent's spend limit/);
      assert.deepEqual(JSON.parse(srv.seen.find((s) => s.method === 'PUT')!.body), { spendLimitUsd: 5, period: 'daily' });
    } finally {
      await srv.close();
    }
  });

  it('CL3 a person without the role is told so and nothing is sent; not being signed in is an error, not a hang', async () => {
    const srv = await fakeServer(['viewer']);
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-cmd-'));
      const denied = await factory(home, ['budget', 'donna', '5', 'daily', '--yes'], env(srv.url));
      assert.equal(denied.code, 1);
      assert.match(denied.err, /Your roles do not allow \/budget/);
      assert.ok(!srv.seen.some((s) => s.method === 'PUT'));
      const anon = await factory(home, ['agents'], { FACTORY_URL: srv.url });
      assert.equal(anon.code, 1);
      assert.match(anon.err, /not signed in/);
      const usage = await factory(home, ['budget', 'donna'], env(srv.url));
      assert.equal(usage.code, 1);
      assert.match(usage.err, /usage: \/budget/);
    } finally {
      await srv.close();
    }
  });

  it('E5-S5 factory readiness prints the rows from the readiness route for a signed-in person', async () => {
    const srv = await fakeServer(['viewer']);
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-cmd-'));
      const r = await factory(home, ['readiness', '--json'], env(srv.url));
      assert.equal(r.code, 0, r.err);
      assert.equal(JSON.parse(r.out).rows[0].id, 'default_model');
      assert.ok(srv.seen.some((s) => s.path === '/api/v1/readiness' && s.method === 'GET'));
      const text = await factory(home, ['readiness'], env(srv.url));
      assert.equal(text.code, 0, text.err);
      assert.match(text.out, /default_model/);
      const anon = await factory(home, ['readiness'], { FACTORY_URL: srv.url });
      assert.equal(anon.code, 1);
      assert.match(anon.err, /not signed in/);
    } finally {
      await srv.close();
    }
  });

  it('E5-S5 factory --help lists readiness in usage', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cli-cmd-'));
    const help = await factory(home, ['--help']);
    assert.match(help.out, /factory readiness /);
    assert.match(help.out, /\/readiness/);
  });

  it('CL11 --help lists the commands', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cli-cmd-'));
    const help = await factory(home, ['--help']);
    assert.match(help.out, /factory spend --json/);
    assert.match(help.out, /\/budget <agent> <amount> daily\|monthly/);
  });

  it('CL4 an argument that contains quotes and --yes is one argument: it cannot answer the question for the person', async () => {
    const srv = await fakeServer(['admin']);
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-cmd-'));
      for (const note of ['x" --yes "y', 'ok --yes', 'a"b c']) {
        const r = await factory(home, ['approve', '12', note], env(srv.url));
        assert.equal(r.code, 1, `${note}: ${r.out}${r.err}`);
        assert.match(r.err, /add --yes to run it from a script/, note);
      }
      assert.ok(!srv.seen.some((s) => s.method === 'POST'), 'nothing was approved');
      // The person's own --yes still works, and notes arrive whole.
      const ok = await factory(home, ['approve', '12', 'x" and more', '--yes'], env(srv.url));
      assert.equal(ok.code, 0, ok.err);
      assert.deepEqual(JSON.parse(srv.seen.find((s) => s.method === 'POST')!.body), { decision: 'approve', notes: 'x" and more' });
    } finally {
      await srv.close();
    }
  });

  it('CL11 a large --json answer through a real, slow shell pipe arrives whole and valid, and the CLI exits 0', async () => {
    const srv = await fakeServer(['viewer']);
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-cmd-'));
      // A shell pipe, as `factory skills --json | jq` is: the reader is slow, and the pipe holds only 64 KiB.
      const script = `set -o pipefail; "${process.execPath}" --import tsx "${MAIN}" skills --json | (sleep 1; cat)`;
      const child = spawn('bash', ['-c', script], { env: { PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...env(srv.url) }, stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => chunks.push(c));
      const code = await new Promise<number>((r) => child.on('close', (c) => r(c ?? 1)));
      const text = Buffer.concat(chunks).toString('utf8');
      assert.equal(code, 0, 'the CLI\'s own exit status (pipefail)');
      assert.ok(text.length > 200_000, `only ${text.length} bytes arrived`);
      assert.equal((JSON.parse(text) as unknown[]).length, 3000);
    } finally {
      await srv.close();
    }
  });

  it('CL11 a reader that closes early (| head) is not an error and prints no stack trace', async () => {
    const srv = await fakeServer(['viewer']);
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-cmd-'));
      const errFile = join(home, 'stderr.txt');
      const script = `"${process.execPath}" --import tsx "${MAIN}" skills --json 2>"${errFile}" | head -c 10 >/dev/null; cat "${errFile}"`;
      const child = spawn('bash', ['-c', script], { env: { PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...env(srv.url) }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (c: Buffer) => (out += c));
      await new Promise<number>((r) => child.on('close', (c) => r(c ?? 1)));
      assert.doesNotMatch(out, /EPIPE|\n\s+at |Error/, `the CLI crashed when its reader went away: ${out.slice(0, 300)}`);
    } finally {
      await srv.close();
    }
  });

  it('factory skill pack and register (A6)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cli-skill-'));
    const fixtureDir = fileURLToPath(new URL('../../../examples/skills/e2e-ping', import.meta.url));
    const outFile = join(home, 'e2e-ping-1.0.0.tar.gz');
    const res = await factory(home, ['skill', 'pack', fixtureDir, '--out', outFile]);
    assert.equal(res.code, 0, res.err);
    assert.match(res.out, /Packed e2e-ping@1\.0\.0/);
    const { existsSync } = await import('node:fs');
    assert.ok(existsSync(outFile));

    const bad = await factory(home, ['skill', 'pack']);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /usage: factory skill pack <dir>/);
  });

  it('factory skill register with pre-built .tar.gz reports id and version on 201 (F1)', async () => {
    const srv = await fakeServer(['admin']);
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-skill-'));
      const fixtureDir = fileURLToPath(new URL('../../../examples/skills/e2e-ping', import.meta.url));
      const outFile = join(home, 'e2e-ping-1.0.0.tar.gz');
      const packRes = await factory(home, ['skill', 'pack', fixtureDir, '--out', outFile]);
      assert.equal(packRes.code, 0, packRes.err);

      const regRes = await factory(home, ['skill', 'register', outFile], env(srv.url));
      assert.equal(regRes.code, 0, regRes.err);
      assert.match(regRes.out, /Registered e2e-ping@1\.0\.0 \(HTTP 201 Created\)/);
      assert.doesNotMatch(regRes.out, /undefined/);
    } finally {
      await srv.close();
    }
  });

  it('factory skill register against 422 prints formatted reasons (F1)', async () => {
    const srv = await fakeServer(['admin'], {
      onSkillUpload: () => ({
        status: 422,
        body: {
          error: 'skill_refused',
          reasons: ['manifest invalid: missing name', 'signature missing'],
        },
      }),
    });
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-skill-'));
      const fixtureDir = fileURLToPath(new URL('../../../examples/skills/e2e-ping', import.meta.url));
      const regRes = await factory(home, ['skill', 'register', fixtureDir], env(srv.url));
      assert.equal(regRes.code, 1);
      assert.match(regRes.err, /Registration failed \(HTTP 422\):/);
      assert.match(regRes.err, /manifest invalid: missing name/);
      assert.match(regRes.err, /signature missing/);
    } finally {
      await srv.close();
    }
  });

  it('factory skill register handles 401 retry and unauthenticated refusal cleanly (F1)', async () => {
    let attempts = 0;
    const srv = await fakeServer(['admin'], {
      onSkillUpload: (req) => {
        attempts++;
        if (attempts === 1) return { status: 401, body: { error: 'unauthorized' } };
        return { status: 201, body: { id: 'e2e-ping', version: '1.0.0', packageHash: '0123' } };
      },
    });
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-skill-'));
      const fixtureDir = fileURLToPath(new URL('../../../examples/skills/e2e-ping', import.meta.url));
      // First, with valid token on retry:
      const okRes = await factory(home, ['skill', 'register', fixtureDir], env(srv.url));
      assert.equal(okRes.code, 0, okRes.err);
      assert.match(okRes.out, /Registered e2e-ping@1\.0\.0/);

      // Second, not signed in at all (no token in env):
      const failRes = await factory(home, ['skill', 'register', fixtureDir], { FACTORY_URL: srv.url });
      assert.equal(failRes.code, 1);
      assert.match(failRes.err, /not signed in/);
    } finally {
      await srv.close();
    }
  });

  it('factory skill register missing path prints clear error and exits 1 without ENOENT (F1)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cli-skill-'));
    const missing = join(home, 'non-existent-skill.tar.gz');
    const res = await factory(home, ['skill', 'register', missing]);
    assert.equal(res.code, 1);
    assert.match(res.err, /skill source not found: .*non-existent-skill\.tar\.gz/);
    assert.doesNotMatch(res.err, /ENOENT/);

    const noArg = await factory(home, ['skill', 'register']);
    assert.equal(noArg.code, 1);
    assert.match(noArg.err, /usage: factory skill register <dir\|package\.tar\.gz>/);
  });

  it('AS7 factory addon approves, shows and withdraws what an add-on may set up', async () => {
    const approval = { teamPrefix: 'fleet-', newTeamsPerDay: 5, agents: [{ agent: 'cody', serveTeams: true, workflows: [] }, { agent: 'tessa', serveTeams: true, workflows: ['fleet-tessa.yml'] }, { agent: 'thanos', serveTeams: false, workflows: ['fleet-thanos.yml'] }] };
    const flags = ['--prefix', 'fleet-', '--new-per-day', '5', '--serve', 'cody,tessa', '--jobs', 'tessa=fleet-tessa.yml,thanos=fleet-thanos.yml'];
    assert.deepEqual(parseAddonApproval(flags), approval);
    assert.deepEqual(parseAddonApproval(['--prefix', 'a-', '--serve', 'cody', '--hook-teams', 'cody', '--workspace', 'cody']), { teamPrefix: 'a-', agents: [{ agent: 'cody', serveTeams: true, workflows: [], hookTeams: true, workspace: true }] });
    for (const bad of [[], ['--prefix', 'fleet-'], ['--prefix', 'fleet-', '--new-per-day', 'many', '--serve', 'cody'], ['--serve', 'cody'], [...flags, '--ref', 'dev'], [...flags, '--max', '3'], ['--prefix', 'a-', '--jobs', 'tessa'], [...flags, '--new-per-day', '4'], ['--prefix', '--serve', 'cody']]) assert.throws(() => parseAddonApproval(bad), JSON.stringify(bad));

    const path = '/api/v1/addons/fleet/setup-approval';
    let kept: unknown = null;
    let paused = true;
    const srv = await fakeServer(['admin'], {
      onJson: (method, at, body) => {
        if (method === 'POST' && at === `${path}/resume`) paused = false;
        else if (at !== path) return undefined;
        if (method === 'PUT') kept = { ...JSON.parse(body), approvedBy: 'user:root', approvedAt: '2026-12-31T00:00:00Z' };
        if (method === 'DELETE') kept = null;
        return { status: 200, body: { approval: kept, newTeams: { perDay: 5, addedLast24Hours: 5, paused, pausedSince: paused ? '2026-12-31T01:00:00Z' : null }, teamsUsed: 2, teams: [] } };
      },
    });
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-addon-'));
      const made = await factory(home, ['addon', 'approve-setup', 'fleet', ...flags], env(srv.url));
      assert.equal(made.code, 0, made.err);
      assert.deepEqual(JSON.parse(srv.seen.find((s) => s.method === 'PUT')!.body), approval);
      assert.match(made.out, /teams whose ids begin with fleet- \(it has 2\)[\s\S]*thanos: starts fleet-thanos\.yml on the default branch\nApproved by user:root[\s\S]*last 24 hours: 5\. More than 5 pauses it[\s\S]*Paused since 2026-12-31T01:00:00Z[\s\S]*factory addon resume-setup fleet/);
      assert.doesNotMatch((await factory(home, ['addon', 'resume-setup', 'fleet'], env(srv.url))).out, /Paused/);
      assert.match((await factory(home, ['addon', 'setup', 'fleet'], env(srv.url))).out, /tessa: serves its teams; starts fleet-tessa\.yml/);
      assert.match((await factory(home, ['addon', 'withdraw-setup', 'fleet'], env(srv.url))).out, /No approval: fleet can add nothing/);
      assert.equal((await factory(home, ['addon', 'setup', 'absent'], env(srv.url))).code, 1);
      assert.match((await factory(home, ['addon', 'approve-setup'], env(srv.url))).err, /usage: factory addon/);
    } finally {
      await srv.close();
    }
  });

  it('factory skill adopt and approve send redeploy, defaulting to true (#519)', async () => {
    assert.deepEqual(parseSkillAdoptionArgs(['donna', 'conductor', '0.3.1']), { positional: ['donna', 'conductor', '0.3.1'] });
    assert.deepEqual(parseSkillAdoptionArgs(['donna', 'conductor', '--no-redeploy', '--reason', 'batch']), { positional: ['donna', 'conductor'], redeploy: false, reason: 'batch' });
    assert.equal(parseSkillAdoptionArgs(['--redeploy', 'maybe']).error, '--redeploy must be true or false');
    assert.deepEqual(parseSkillAdoptionArgs(['--redeploy=false', 'donna', 'conductor']), { positional: ['donna', 'conductor'], redeploy: false });

    const srv = await fakeServer(['admin'], {
      onJson: (method, path, body) => {
        if (method !== 'POST') return undefined;
        const parsed = body ? JSON.parse(body) as { redeploy?: boolean; skillId?: string; version?: string; reason?: string } : {};
        if (path === '/api/v1/agents/flow/skills') {
          return { status: 201, body: { state: 'requested', skillId: parsed.skillId, version: parsed.version, redeploy: parsed.redeploy } };
        }
        if (path === '/api/v1/agents/flow/skills/conductor/adoption/approve') {
          const redeploy = Object.prototype.hasOwnProperty.call(parsed, 'redeploy') ? parsed.redeploy === true : true;
          return {
            status: 200,
            body: {
              version: '0.3.1',
              configVersion: 42,
              redeploy,
              apply: redeploy ? { status: 'started' } : { status: 'skipped', reason: 'redeploy_declined' },
            },
          };
        }
        return undefined;
      },
    });
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-skill-adopt-'));
      const adopted = await factory(home, ['skill', 'adopt', 'flow', 'conductor', '0.3.1'], env(srv.url));
      assert.equal(adopted.code, 0, adopted.err);
      assert.match(adopted.out, /Requested conductor@0\.3\.1 for flow \(redeploy on approval: yes\)/);
      const request = srv.seen.find((s) => s.path === '/api/v1/agents/flow/skills' && s.method === 'POST');
      assert.deepEqual(JSON.parse(request!.body), { skillId: 'conductor', version: '0.3.1', redeploy: true });

      const opted = await factory(home, ['skill', 'adopt', 'flow', 'conductor', '0.3.1', '--no-redeploy', '--reason', 'batch'], env(srv.url));
      assert.equal(opted.code, 0, opted.err);
      assert.match(opted.out, /redeploy on approval: no/);
      const optedBody = JSON.parse(srv.seen.filter((s) => s.path === '/api/v1/agents/flow/skills').at(-1)!.body);
      assert.deepEqual(optedBody, { skillId: 'conductor', version: '0.3.1', redeploy: false, reason: 'batch' });

      const approved = await factory(home, ['skill', 'approve', 'flow', 'conductor'], env(srv.url));
      assert.equal(approved.code, 0, approved.err);
      assert.deepEqual(JSON.parse(srv.seen.filter((s) => s.path.endsWith('/adoption/approve')).at(-1)!.body), {});
      assert.match(approved.out, /Approved conductor@0\.3\.1 for flow \(configuration v42; redeploy: yes\)\. Apply: started\./);
      const declined = await factory(home, ['skill', 'approve', 'flow', 'conductor', '--redeploy', 'false'], env(srv.url));
      assert.equal(declined.code, 0, declined.err);
      assert.match(declined.out, /redeploy: no\)\. Apply: skipped \(redeploy_declined\)/);

      const usage = await factory(home, ['skill', 'adopt', 'flow'], env(srv.url));
      assert.equal(usage.code, 1);
      assert.match(usage.err, /usage: factory skill adopt/);
    } finally {
      await srv.close();
    }
  });

  it('factory skill approve omits redeploy unless the flag is passed (#519)', async () => {
    const srv = await fakeServer(['admin'], {
      onJson: (method, path, body) => {
        if (method !== 'POST' || path !== '/api/v1/agents/flow/skills/conductor/adoption/approve') return undefined;
        const parsed = body ? JSON.parse(body) as { redeploy?: boolean } : {};
        const explicit = Object.prototype.hasOwnProperty.call(parsed, 'redeploy');
        // A pending request stored redeploy: false. The API keeps that unless the body says otherwise.
        const redeploy = explicit ? parsed.redeploy === true : false;
        return {
          status: 200,
          body: {
            version: '0.3.1',
            configVersion: 7,
            redeploy,
            apply: redeploy ? { status: 'started' } : { status: 'skipped', reason: 'redeploy_declined' },
          },
        };
      },
    });
    try {
      const home = await mkdtemp(join(tmpdir(), 'cli-skill-approve-'));
      const bare = await factory(home, ['skill', 'approve', 'flow', 'conductor'], env(srv.url));
      assert.equal(bare.code, 0, bare.err);
      assert.deepEqual(JSON.parse(srv.seen.filter((s) => s.method === 'POST').at(-1)!.body), {});
      assert.match(bare.out, /redeploy: no/);

      const on = await factory(home, ['skill', 'approve', 'flow', 'conductor', '--redeploy', 'true'], env(srv.url));
      assert.equal(on.code, 0, on.err);
      assert.deepEqual(JSON.parse(srv.seen.filter((s) => s.method === 'POST').at(-1)!.body), { redeploy: true });
      assert.match(on.out, /redeploy: yes/);

      const off = await factory(home, ['skill', 'approve', 'flow', 'conductor', '--no-redeploy'], env(srv.url));
      assert.equal(off.code, 0, off.err);
      assert.deepEqual(JSON.parse(srv.seen.filter((s) => s.method === 'POST').at(-1)!.body), { redeploy: false });
      assert.match(off.out, /redeploy: no/);
    } finally {
      await srv.close();
    }
  });

  it('runs real CLI through symlink with any name (e.g. node_modules/.bin/factory or custom) (G1)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cli-symlink-'));
    try {
      const binDir = join(home, 'node_modules', '.bin');
      await mkdir(binDir, { recursive: true });
      const link1 = join(binDir, 'factory');
      const link2 = join(home, 'custom-factory-tool');
      const { symlinkSync } = await import('node:fs');
      symlinkSync(MAIN, link1);
      symlinkSync(MAIN, link2);

      for (const link of [link1, link2]) {
        const out = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
          execFile(process.execPath, ['--import', 'tsx', link, '--version'], { encoding: 'utf8' }, (error, stdout, stderr) => {
            resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
          });
        });
        assert.equal(out.code, 0, `failed for symlink ${link}: ${out.stderr}`);
        assert.match(out.stdout, /^\d+\.\d+\.\d+\n$/, `output from ${link}`);
      }
    } finally {
      const { rmSync } = await import('node:fs');
      rmSync(home, { recursive: true, force: true });
    }
  });
});
