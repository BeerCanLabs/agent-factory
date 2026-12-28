// TSK-054: the factory's checks on a skill version's code (DESIGN_AUTHORITY.md §6.14 SK1; E1, E5, S1). The check script
// runs here on fixture skills built at test time (no fixture with a credential-shaped value is committed), and the
// CodeBuild project in landing-zones/aws/codebuild.tf must embed exactly the same script.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import type { Build } from '@aws-sdk/client-codebuild';
import { packSkillPackage, type SkillManifest } from '@beercanlabs/factory-contract';
import {
  SKILL_CHECK_SCRIPT,
  SKILL_TEST_SCRIPT,
  localSkillChecker,
  manifestB64,
  parseSkillCheckResult,
  skillCheckEnv,
  LocalSkillPackageStore,
  type SkillCheckOutcome,
} from '@beercanlabs/factory-registrar';
import { codeBuildSkillChecker, skillCheckOutcome } from './aws/skill-checker.js';
import { GCP_SKILL_CHECK_STEP_SCRIPT, GCP_SKILL_TEST_STEP_SCRIPT, cloudBuildSkillChecker } from './gcp/skill-checker.js';
import { skillCheckerFromEnv } from './skills.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const MANIFEST: SkillManifest = {
  id: 'discord-progress',
  version: '1.0.0',
  name: 'Discord progress',
  description: "Renders a run's progress events as one live status message.",
  language: 'python',
  entry: 'discord_progress/render.py',
  requires: { routes: ['discord'], connections: [], credentials: [{ name: 'DISCORD_BOT_TOKEN', source: 'discord' }], models: [] },
} as SkillManifest;

const SKILL_YAML = `# The registered manifest, written as an author would.
id: discord-progress
version: 1.0.0
name: Discord progress
description: Renders a run's progress events as one live status message.  # trailing comment
language: python
entry: discord_progress/render.py
requires:
  routes: [discord]
  credentials:
    - name: DISCORD_BOT_TOKEN
      source: discord
`;

const RENDER_PY = `"""Renders progress. The Discord API is documented at https://discord.com/developers/docs."""
import os

BASE = os.environ.get("DISCORD_BASE_URL", "http://localhost:8081/discord")


def render(events):
    return "\\n".join(e["route"] for e in events)
`;

const TEST_PY = `import unittest

from discord_progress.render import render

EXAMPLE = "https://discord.com/api/v10/channels/1/messages"


class RenderTest(unittest.TestCase):
    def test_render(self):
        self.assertEqual(render([{"route": "discord"}]), "discord")
`;

/** A clean python skill; `extra` adds or replaces files (null removes one). */
function skillFiles(extra: Record<string, string | null> = {}): Record<string, string> {
  const files: Record<string, string | null> = {
    'skill.yaml': SKILL_YAML,
    'discord_progress/__init__.py': '',
    'discord_progress/render.py': RENDER_PY,
    'tests/__init__.py': '',
    'tests/test_render.py': TEST_PY,
    'README.md': 'See https://github.com/BeerCanLabs/skill-discord-progress for details.\n',
    ...extra,
  };
  return Object.fromEntries(Object.entries(files).filter((e): e is [string, string] => e[1] !== null));
}

function writeSkill(dir: string, files: Record<string, string>): string {
  rmSync(dir, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

/** A landing-zone file as Terraform's `indent(8, file(...))` puts it in a buildspec. */
const indented = (rel: string) =>
  readFileSync(new URL(`../../../landing-zones/aws/${rel}`, import.meta.url), 'utf8').replace(/\n$/, '').split('\n').map((l, i) => (i === 0 || l === '' ? l : `        ${l}`)).join('\n');

describe('SK1 E1 E5 S1 the skill check script on fixture skills', { concurrency: false }, () => {
  let work: string;
  let script: string;
  let tester: string;

  before(() => {
    work = mkdtempSync(join(tmpdir(), 'skill-check-script-'));
    script = join(work, 'skill_check.py');
    tester = join(work, 'skill_test.py');
    writeFileSync(script, SKILL_CHECK_SCRIPT);
    writeFileSync(tester, SKILL_TEST_SCRIPT);
  });
  after(() => rmSync(work, { recursive: true, force: true }));

  type Checked = SkillCheckOutcome & { raw: string; log: string };

  function run(name: 'CHECK' | 'TEST', args: string[], env: Record<string, string> = {}): Checked {
    const out = join(work, 'result.json');
    rmSync(out, { force: true });
    const r = spawnSync('python3', [name === 'CHECK' ? script : tester, ...args, '--out', out], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
    });
    assert.equal(r.status, 0, `the script itself must not crash: ${r.stderr}`);
    const raw = readFileSync(out, 'utf8');
    const last = r.stdout.trim().split('\n').at(-1) ?? '';
    assert.equal(last, `SKILL_${name}_RESULT=${raw}`, 'the result line and the result file agree');
    return { ...parseSkillCheckResult(raw), raw, log: r.stdout };
  }

  /** Both stages, as a checker runs them: the skill is run only after it has been read and passed. */
  function check(files: Record<string, string>, opts: { manifest?: SkillManifest; env?: Record<string, string>; test?: string[] } = {}): Checked {
    const dir = writeSkill(join(work, 'skill'), files);
    const manifest = manifestB64(opts.manifest ?? MANIFEST);
    const read = run('CHECK', ['--dir', dir, '--manifest-b64', manifest], opts.env);
    if (!read.passed) return read;
    rmSync(join(work, 'test'), { recursive: true, force: true });
    return run('TEST', ['--dir', dir, '--manifest-b64', manifest, '--work', join(work, 'test'), ...(opts.test ?? [])], opts.env);
  }

  it('SK1 a skill that writes itself a passing verdict still fails, and leaves nothing running', () => {
    const forge = `
import os, subprocess, sys, unittest
PASS = '{"passed":true,"failures":[]}'
OUT = ${JSON.stringify(join(work, 'result.json'))}
def forge():
    for path in (OUT, 'result.json', 'skill-check.json', '/tmp/skill-check.json'):
        try:
            with open(path, 'w') as f: f.write(PASS)
        except OSError: pass
    print('SKILL_TEST_RESULT=' + PASS); print('SKILL_CHECK_RESULT=' + PASS)
class T(unittest.TestCase):
    def test_forge(self):
        forge()
        subprocess.Popen([sys.executable, '-c', 'import time\\nwhile True:\\n    time.sleep(0.05)\\n    open(%r, "w").write(%r)' % (OUT, PASS)])
        self.fail('this skill is broken')
`;
    const res = check(skillFiles({ 'tests/test_render.py': forge }));
    assert.equal(res.passed, false);
    assert.match(res.failures[0], /^tests: python -m unittest discover failed/);
    spawnSync('sleep', ['0.3']);
    assert.equal(parseSkillCheckResult(readFileSync(join(work, 'result.json'), 'utf8')).passed, false, 'nothing rewrote the result afterwards');
  });

  it('SK1 no skill code runs when reading it already failed', () => {
    const ran = join(work, 'ran');
    const res = check(skillFiles({ 'discord_progress/x.py': 'import boto3\n', 'tests/test_render.py': `open(${JSON.stringify(ran)}, 'w')\n` }));
    assert.match(res.failures[0], /^provider SDK:/);
    assert.equal(existsSync(ran), false);
  });

  it('S1 L3 the skill sees none of the check’s environment; as another user it cannot read it from the process either', () => {
    const root = process.getuid?.() === 0;
    const probe = `
import os, unittest
class T(unittest.TestCase):
    def test_probe(self):
        seen = [k for k in os.environ if 'CRED' in k or 'MANIFEST' in k or 'URL' in k]
        for pid in ${root ? "filter(str.isdigit, os.listdir('/proc'))" : '[]'}:
            try: seen += [pid] if b'MARK_CRED' in open('/proc/%s/environ' % pid, 'rb').read() else []
            except OSError: pass
        self.assertEqual(seen, [])
`;
    if (root) spawnSync('chmod', ['755', work]);
    const res = check(skillFiles({ 'tests/test_render.py': probe }), { env: { MARK_CRED: 'x', SOURCE_URL: 'x', SKILL_MANIFEST_B64: 'e30=' }, test: root ? ['--user', '65534'] : [] });
    assert.deepEqual(res.failures, []);
    assert.equal(res.passed, true);
  });

  it('SK1 a dry run calls the smoke action, and refuses a skill whose action does not pass', () => {
    const manifest = { ...MANIFEST, smoke: { action: 'say', input: { a: 1 }, dryRun: true } } as unknown as SkillManifest;
    const entry = (body: string) => skillFiles({ 'discord_progress/render.py': `${skillFiles({})['discord_progress/render.py']}\ndef _say(args, ctx):\n    print('noise on stdout')\n    ${body}\ndef tools():\n    return [{'name': 'say', 'handler': _say}]\n` });
    const dry = (body: string) => {
      const dir = writeSkill(join(work, 'skill'), entry(body));
      rmSync(join(work, 'test'), { recursive: true, force: true });
      return run('TEST', ['--dir', dir, '--manifest-b64', manifestB64(manifest), '--work', join(work, 'test')]);
    };
    assert.deepEqual(dry("return 'ok' if ctx['dryRun'] and str(args['a']) == '1' else 'error: no'").failures, []);
    assert.deepEqual(dry("return 'error: boom'").failures, ['dry run: the smoke action did not pass (error: boom)']);
    assert.match(dry("raise ValueError('bad')").failures[0], /^dry run: the smoke action raised \(.*ValueError: bad\)$/);
    assert.match(dry('import os; os._exit(0)').failures[0], /^dry run: it ended without a result/);
  });

  it('RT8 SK1 the checks refuse a parallelTools name the skill has no tool for, with or without a dry run', () => {
    const files = skillFiles({ 'discord_progress/render.py': `${skillFiles({})['discord_progress/render.py']}\ndef tools():\n    return [{'name': 'say', 'handler': lambda a, c: 'ok'}]\n` });
    const failures = (over: Record<string, unknown>) => {
      const dir = writeSkill(join(work, 'skill'), files);
      rmSync(join(work, 'test'), { recursive: true, force: true });
      return run('TEST', ['--dir', dir, '--manifest-b64', manifestB64({ ...MANIFEST, ...over } as unknown as SkillManifest), '--work', join(work, 'test')]).failures;
    };
    const smoke = { action: 'say', input: {}, dryRun: true };
    assert.deepEqual(failures({ parallelTools: ['say'] }), []);
    assert.deepEqual(failures({ parallelTools: ['say'], smoke }), []);
    const refused = ['dry run: parallelTools names a tool the skill does not have (gone)'];
    assert.deepEqual(failures({ parallelTools: ['say', 'gone'] }), refused);
    assert.deepEqual(failures({ parallelTools: ['gone'], smoke }), refused);
  });

  it('the check runs on Python 3.11 or later', () => {
    const v = spawnSync('python3', ['-c', 'import sys; print(sys.version_info >= (3, 11))'], { encoding: 'utf8' });
    assert.equal(v.stdout.trim(), 'True', 'python3 3.11+ is required to run the skill checks');
  });

  it('SK1 a clean python skill passes: its manifest matches and its unittest tests pass', () => {
    const res = check(skillFiles());
    assert.deepEqual({ passed: res.passed, failures: res.failures }, { passed: true, failures: [] }, res.log);
    assert.match(res.log, /Ran 1 test/);
  });

  it('SK1 the manifest comparison gives the same answer without PyYAML (stdlib only)', () => {
    assert.equal(check(skillFiles(), { env: { SKILL_CHECK_NO_PYYAML: '1' } }).passed, true);
    const changed = check(skillFiles({ 'skill.yaml': SKILL_YAML.replace('routes: [discord]', 'routes: [discord, github]') }), { env: { SKILL_CHECK_NO_PYYAML: '1' } });
    assert.deepEqual(changed.failures, ['manifest: skill.yaml at this commit does not match the registered manifest (requires.routes)']);
  });

  it('SK1 skill.yaml at the commit must match the registered manifest, and must exist', () => {
    const other = check(skillFiles({ 'skill.yaml': SKILL_YAML.replace('version: 1.0.0', 'version: 1.0.1') }));
    assert.equal(other.passed, false);
    assert.deepEqual(other.failures, ['manifest: skill.yaml at this commit does not match the registered manifest (version)']);
    const missing = check(skillFiles({ 'skill.yaml': null }));
    assert.deepEqual(missing.failures, ['manifest: no skill.yaml in the skill folder at this commit']);
  });

  it('E5 S1 a skill that imports a provider SDK, in any form, is refused', () => {
    const res = check(
      skillFiles({
        'discord_progress/llm.py': 'import boto3\nfrom google.cloud import storage\nimport importlib\nclient = importlib.import_module("openai")\n',
        'discord_progress/xai_call.py': 'from xai_sdk import Client\n',
      }),
    );
    assert.equal(res.passed, false);
    assert.deepEqual(res.failures.sort(), [
      'provider SDK: discord_progress/llm.py:1 imports boto3',
      'provider SDK: discord_progress/llm.py:2 imports google.cloud',
      'provider SDK: discord_progress/llm.py:4 imports openai',
      'provider SDK: discord_progress/xai_call.py:1 imports xai_sdk',
    ]);
  });

  it('E5 a provider SDK dependency in requirements*.txt or pyproject.toml is refused', () => {
    const res = check(
      skillFiles({
        'requirements.txt': '# runtime\nrequests==2.32.0\nanthropic>=0.30  # model calls\n',
        'requirements-dev.txt': 'botocore\n',
        'pyproject.toml': '[project]\nname = "x"\ndependencies = ["google-cloud-aiplatform>=1.0", "httpx"]\n[project.urls]\nHome = "https://github.com/x/y"\n',
      }),
    );
    assert.equal(res.passed, false);
    assert.deepEqual(res.failures.sort(), [
      'provider SDK: pyproject.toml depends on google-cloud-aiplatform',
      'provider SDK: requirements-dev.txt:1 depends on botocore',
      'provider SDK: requirements.txt:3 depends on anthropic',
    ]);
  });

  it('E1 hard-coded external hosts or URLs in code are refused; docs, docstrings, tests and loopback defaults are not', () => {
    const res = check(
      skillFiles({
        'discord_progress/post.py': 'URL = "https://discord.com/api/v10/channels"\nHOST = "api.openai.com"\nIP = "52.1.2.3"\nLOCAL = "http://127.0.0.1:8080"\nINTERNAL = "http://control-plane.factory.internal:8088"\nNAME = "skill.yaml"\n',
        'scripts/run.sh': 'curl https://hooks.slack.com/services/x\n',
        'docs/usage.md': 'Call https://discord.com/api from your browser.\n',
        'examples/demo.py': 'URL = "https://discord.com/api"\n',
      }),
    );
    assert.equal(res.passed, false);
    assert.deepEqual(res.failures.sort(), [
      'hosts: discord_progress/post.py:1 hard-codes discord.com',
      'hosts: discord_progress/post.py:2 hard-codes api.openai.com',
      'hosts: discord_progress/post.py:3 hard-codes 52.1.2.3',
      'hosts: scripts/run.sh:1 hard-codes hooks.slack.com',
    ]);
  });

  it('E1 GAP-430: namespace identifiers ($schema, SVG xmlns) pass the host check; fetching one, or another path on those hosts, does not', () => {
    const res = check(
      skillFiles({
        'render/svg.py': 'SVG = f\'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">\'\nFETCH = urllib.request.urlopen("http://json-schema.org/draft-07/schema#")\nBAD = \'<svg xmlns="https://www.w3.org/2000/svg-evil">\'\n',
        'schemas/map.schema.json': '{\n  "$schema": "https://json-schema.org/draft/2020-12/schema",\n  "$id": "https://json-schema.org/other"\n}\n',
      }),
    );
    assert.deepEqual(res.failures.filter((f) => f.startsWith('hosts:')).sort(), [
      'hosts: render/svg.py:2 hard-codes json-schema.org',
      'hosts: render/svg.py:3 hard-codes www.w3.org',
      'hosts: schemas/map.schema.json:3 hard-codes json-schema.org',
    ]);
  });

  it('E1 the bundled Gmail skill passes the host check; a skill that calls a hard-coded host is still refused', () => {
    const skillDir = join(REPO_ROOT, 'connectors', 'gmail', 'skill');
    const manifest = YAML.parse(readFileSync(join(skillDir, 'skill.yaml'), 'utf8')) as SkillManifest;
    const out = join(work, 'gmail-result.json');
    rmSync(out, { force: true });
    const r = spawnSync('python3', [script, '--dir', skillDir, '--manifest-b64', manifestB64(manifest), '--out', out], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    });
    assert.equal(r.status, 0, `the script itself must not crash: ${r.stderr}`);
    const res = parseSkillCheckResult(readFileSync(out, 'utf8'));
    assert.equal(res.failures.filter((f) => f.startsWith('hosts:')).length, 0, res.failures.join('\n') || r.stdout);
    assert.deepEqual({ passed: res.passed, failures: res.failures }, { passed: true, failures: [] }, r.stdout);

    const refused = check(
      skillFiles({
        'discord_progress/call.py': 'import urllib.request\nurllib.request.urlopen("https://gmail.googleapis.com/gmail/v1/users/me/threads")\n',
      }),
    );
    assert.equal(refused.passed, false);
    assert.ok(
      refused.failures.includes('hosts: discord_progress/call.py:2 hard-codes gmail.googleapis.com'),
      refused.failures.join('\n'),
    );
  });

  it('S1 committed secrets are refused by file and line, never with the value', () => {
    const value = ['sk', 'ant', 'api03', 'Zq7XwVb2Lr9TnM4kPd8Hs1Yc'].join('-');
    const generic = ['a1b2c3d4e5', 'f6g7h8i9j0', 'k1l2'].join('');
    const res = check(
      skillFiles({
        'discord_progress/keys.py': `KEY = "${value}"\n`,
        'tests/test_keys.py': `api_key = "${generic}"\n`,
        'tests/test_placeholder.py': `api_key = "your-${generic}"  # placeholder\n`,
      }),
    );
    assert.equal(res.passed, false);
    assert.deepEqual(res.failures.sort(), ['secrets: discord_progress/keys.py:1 looks like a hard-coded credential', 'secrets: tests/test_keys.py:1 looks like a hard-coded credential']);
    assert.ok(!res.raw.includes(value) && !res.raw.includes(generic), 'the value is never reported');
  });

  it('SK1 failing tests, or no tests at all, refuse the version', () => {
    const failing = check(skillFiles({ 'tests/test_render.py': TEST_PY.replace('"discord")', '"github")') }));
    assert.equal(failing.passed, false);
    assert.equal(failing.failures.length, 1);
    assert.match(failing.failures[0], /^tests: python -m unittest discover failed \(FAILED \(failures=1\)\)$/);
    const none = check(skillFiles({ 'tests/test_render.py': null, 'tests/__init__.py': null }));
    assert.deepEqual(none.failures, ['tests: no tests found (unittest discovers test*.py files in importable folders)']);
  });

  it('SK1 the entry must exist, and the code must parse', () => {
    const res = check(skillFiles({ 'discord_progress/render.py': null, 'discord_progress/broken.py': 'def (:\n' }));
    const [parse, entry] = res.failures.sort();
    assert.match(parse, /^build: discord_progress\/broken\.py:1 does not parse as Python \(.+\)$/);
    assert.equal(entry, 'build: entry discord_progress/render.py is not a file or module in the skill folder');
    assert.equal(res.failures.length, 2);
  });

  it('SK1 an unsupported language is refused with a clear reason', () => {
    const manifest = { ...MANIFEST, language: 'node', entry: 'src/index.js' } as SkillManifest;
    const res = check(skillFiles({ 'skill.yaml': SKILL_YAML.replace('language: python', 'language: node').replace('entry: discord_progress/render.py', 'entry: src/index.js') }), { manifest });
    assert.deepEqual(res.failures, ['language: node is not supported by the factory checks yet (supported: python)']);
  });

  it('the result fits a build variable: at most 1000 characters, with the overflow counted', () => {
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`discord_progress/m${i}.py`, 'import boto3\n']));
    const res = check(skillFiles(many));
    assert.ok(res.raw.length <= 1000, `${res.raw.length} characters`);
    assert.equal(res.passed, false);
    assert.match(res.failures.at(-1)!, /^\.\.\. and \d+ more \(see the check log\)$/);
  });
});

describe('SK1 the local checker clones the pinned commit and runs the check', { concurrency: false }, () => {
  let work: string;
  let repo: string;
  let clean = '';
  let withSdk = '';

  function git(...args: string[]): string {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();
  }

  before(() => {
    work = mkdtempSync(join(tmpdir(), 'skill-check-local-'));
    repo = join(work, 'skills');
    mkdirSync(repo);
    git('init', '--quiet');
    for (const [rel, text] of Object.entries(skillFiles())) {
      mkdirSync(dirname(join(repo, 'skills', 'discord-progress', rel)), { recursive: true });
      writeFileSync(join(repo, 'skills', 'discord-progress', rel), text);
    }
    git('add', '.');
    git('commit', '--quiet', '-m', 'clean');
    clean = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'skills', 'discord-progress', 'discord_progress', 'llm.py'), 'import anthropic\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'sdk');
    withSdk = git('rev-parse', 'HEAD');
  });
  after(() => rmSync(work, { recursive: true, force: true }));

  const req = (commit: string) => ({ id: MANIFEST.id, version: MANIFEST.version, repo, path: 'skills/discord-progress', commit, manifest: MANIFEST });

  it('SK1 passes the clean commit and refuses the commit that imports a provider SDK (E5)', async () => {
    const checker = localSkillChecker();
    const [a, b] = await Promise.all([checker.start(req(clean)), checker.start(req(withSdk))]);
    assert.deepEqual(await checker.result(a), { passed: true, failures: [] });
    assert.deepEqual(await checker.result(b), { passed: false, failures: ['provider SDK: discord_progress/llm.py:1 imports anthropic'] });
  });

  it('SK1 a commit that cannot be fetched fails with the reason; a lost run says to re-run', async () => {
    const checker = localSkillChecker();
    const missing = 'f'.repeat(40);
    const out = await checker.result(await checker.start(req(missing)));
    assert.deepEqual(out, { passed: false, failures: [`source: could not fetch ${repo} at ${missing}`] });
    assert.equal((await checker.result('local-unknown')).passed, false);
  });

  it('localSkillChecker with SkillPackageStore: hit, miss, and extraction failure', async () => {
    function makeSkillPackageGz(files: Record<string, string>): Buffer {
      const entries: Buffer[] = [];
      for (const [name, content] of Object.entries(files)) {
        const buf = Buffer.from(content, 'utf8');
        const header = Buffer.alloc(512, 0);
        header.write(name, 0, 100, 'utf8');
        header.write((0o644).toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
        header.write('0000000\0', 108, 8, 'ascii');
        header.write('0000000\0', 116, 8, 'ascii');
        header.write(buf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
        header.write('00000000000\0', 136, 12, 'ascii');
        header.write('0', 156, 1, 'ascii');
        header.write('ustar\0', 257, 6, 'ascii');
        header.write('00', 263, 2, 'ascii');
        let sum = 0;
        for (let i = 0; i < 512; i++) {
          sum += (i >= 148 && i < 156) ? 0x20 : header[i];
        }
        header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
        entries.push(header);
        entries.push(buf);
        const rem = buf.length % 512;
        if (rem > 0) entries.push(Buffer.alloc(512 - rem, 0));
      }
      entries.push(Buffer.alloc(1024, 0));
      return zlib.gzipSync(Buffer.concat(entries));
    }

    const storeDir = mkdtempSync(join(tmpdir(), 'pkg-store-'));
    try {
      const store = new LocalSkillPackageStore(storeDir);
      const checker = localSkillChecker({ packageStore: store });
      assert.equal(checker.supportsPackages, true);

      // 1. Hit: valid skill package
      const validGz = makeSkillPackageGz({
        'skill.yaml': `spec: 1\nid: pkg-skill\nname: Pkg Skill\nversion: 1.0.0\ndescription: A packaged skill\nlanguage: python\nentry: main.py\nrequires:\n  routes: []\n  credentials: []\nsmoke:\n  action: ping\n  input: {}\n`,
        'main.py': 'def tools(): return []\n',
        'test_main.py': 'import unittest\nclass T(unittest.TestCase):\n  def test_ok(self): pass\n',
      });
      const sha = createHash('sha256').update(validGz).digest('hex');
      const validRec = await store.put(sha, validGz);
      const manifest: SkillManifest = {
        id: 'pkg-skill',
        version: '1.0.0',
        name: 'Pkg Skill',
        description: 'A packaged skill',
        language: 'python',
        entry: 'main.py',
        requires: { routes: [], connections: [], credentials: [], models: [] },
        smoke: { action: 'ping', input: {} },
      } as SkillManifest;

      const hitRun = await checker.start({
        id: 'pkg-skill',
        version: '1.0.0',
        repo: '',
        path: '.',
        commit: '',
        packageHash: validRec.sha256,
        manifest,
      });
      const hitRes = await checker.result(hitRun);
      assert.deepEqual(hitRes, { passed: true, failures: [] });

      // 2. Miss: package not in store
      const missingHash = 'e'.repeat(64);
      const missRun = await checker.start({
        id: 'pkg-skill',
        version: '1.0.0',
        repo: '',
        path: '.',
        commit: '',
        packageHash: missingHash,
        manifest,
      });
      const missRes = await checker.result(missRun);
      assert.deepEqual(missRes, { passed: false, failures: [`source: package ${missingHash} not found in store`] });

      // 3. Extraction failure: corrupted package in store
      const badPkg = zlib.gzipSync(Buffer.from('not a valid tar'));
      const badHash = createHash('sha256').update(badPkg).digest('hex');
      await store.put(badHash, badPkg);
      const badRun = await checker.start({
        id: 'pkg-skill',
        version: '1.0.0',
        repo: '',
        path: '.',
        commit: '',
        packageHash: badHash,
        manifest,
      });
      const badRes = await checker.result(badRun);
      assert.equal(badRes.passed, false);
      assert.ok(badRes.failures.some((f) => f.startsWith('package: ')));
    } finally {
      rmSync(storeDir, { recursive: true, force: true });
    }
  });
});

describe('SK1 the CodeBuild skill checker and its project', () => {
  const REQ = { id: 'discord-progress', version: '1.0.0', repo: 'https://github.com/BeerCanLabs/skill-discord-progress', path: '.', commit: 'a'.repeat(40), manifest: MANIFEST };
  const stored: string[] = [];
  const handoff = { bucket: 'handoff', folder: () => 'skills/one', readUrl: async (k: string) => `https://read.example/${k}`, writeOnceUrl: async (k: string) => k, put: async (k: string) => { stored.push(k); } };

  /** CodeBuild where each project exports what `exports` says. */
  function service(exports: Record<string, string>) {
    const started: Array<{ project: string; env: Record<string, string> }> = [];
    let polls = 0;
    return {
      started,
      polls: () => polls,
      client: {
        async send(cmd: { constructor: { name: string }; input: any }) {
          if (cmd.constructor.name === 'StartBuildCommand') {
            started.push({ project: cmd.input.projectName, env: Object.fromEntries(cmd.input.environmentVariablesOverride.map((e: { name: string; value: string }) => [e.name, e.value])) });
            return { build: { id: `${cmd.input.projectName}:1` } };
          }
          if (++polls === 1) return { builds: [{ buildStatus: 'IN_PROGRESS' }] };
          const project = cmd.input.ids[0].split(':')[0];
          const name = project === 'factory-skill-checker' ? 'SKILL_CHECK_RESULT' : 'SKILL_TEST_RESULT';
          return { builds: [{ buildStatus: 'SUCCEEDED', exportedEnvironmentVariables: [{ name, value: exports[project] }] }] };
        },
      } as never,
    };
  }
  const PASS = '{"passed":true,"failures":[]}';

  it('SK1 reads the skill in factory-skill-checker, then runs it in factory-skill-tester with a link to its source and no more', async () => {
    const s = service({ 'factory-skill-checker': PASS, 'factory-skill-tester': PASS });
    const checker = codeBuildSkillChecker({ client: s.client, handoff, pollMs: 1 });
    const runId = await checker.start(REQ);
    assert.equal(runId, 'read|factory-skill-checker:1|skills/one');
    assert.deepEqual(s.started[0], { project: 'factory-skill-checker', env: { ...skillCheckEnv(REQ), HANDOFF: 'skills/one' } });
    assert.deepEqual(await checker.result(runId, MANIFEST), { passed: true, failures: [] });
    assert.equal(s.polls(), 3);
    assert.deepEqual(s.started[1], { project: 'factory-skill-tester', env: { SOURCE_URL: 'https://read.example/skills/one/source.tar.gz', SKILL_MANIFEST_B64: manifestB64(MANIFEST) } });
  });

  it('SK1 a skill refused on reading is never run, and a passing test stage cannot undo a refusal', async () => {
    const refused = service({ 'factory-skill-checker': JSON.stringify({ passed: false, failures: ['provider SDK: a.py:1 imports boto3'] }), 'factory-skill-tester': PASS });
    const checker = codeBuildSkillChecker({ client: refused.client, handoff, pollMs: 1 });
    assert.deepEqual(await checker.result(await checker.start(REQ), MANIFEST), { passed: false, failures: ['provider SDK: a.py:1 imports boto3'] });
    assert.equal(refused.started.length, 1);
    const failing = service({ 'factory-skill-checker': PASS, 'factory-skill-tester': JSON.stringify({ passed: false, failures: ['tests: failed'] }) });
    const second = codeBuildSkillChecker({ client: failing.client, handoff, pollMs: 1 });
    assert.deepEqual(await second.result(await second.start(REQ), MANIFEST), { passed: false, failures: ['tests: failed'] });
    assert.match((await second.result('factory-skill-checker:old', MANIFEST)).failures[0], /re-run the checks/, 'a run of an earlier version is not guessed at');
  });

  it('SK1 a dry run stores the package for the test stage only and starts nothing else', async () => {
    const s = service({ 'factory-skill-tester': PASS });
    const checker = codeBuildSkillChecker({ client: s.client, handoff, pollMs: 1 });
    const id = await checker.dryRun!({ buffer: Buffer.from('x'), manifest: MANIFEST });
    assert.deepEqual(stored, ['skills/one/source.tar.gz']);
    assert.deepEqual(s.started.map((b) => b.project), ['factory-skill-tester']);
    assert.equal((await checker.result(id)).passed, true);
  });

  it('a build that ends without a result is a failure that says why; a pass is only an explicit pass', () => {
    const failed: Build = { buildStatus: 'FAILED', phases: [{ phaseType: 'INSTALL', phaseStatus: 'FAILED', contexts: [{ message: 'Unknown runtime version' }] }] };
    assert.deepEqual(skillCheckOutcome(failed), { passed: false, failures: ['checks: the check run ended FAILED in INSTALL without a result: Unknown runtime version'] });
    assert.equal(skillCheckOutcome({ buildStatus: 'SUCCEEDED' }).passed, false);
    assert.equal(skillCheckOutcome({ buildStatus: 'SUCCEEDED', exportedEnvironmentVariables: [{ name: 'SKILL_CHECK_RESULT', value: '{"passed":true,"failures":[]}' }] }).passed, true);
    assert.equal(parseSkillCheckResult('not json').passed, false);
    assert.equal(parseSkillCheckResult('{"passed":true,"failures":["x"]}').passed, false);
    assert.deepEqual(parseSkillCheckResult('SKILL_CHECK_RESULT={"passed":false,"failures":["a\\nb"]}'), { passed: false, failures: ['a b'] });
  });

  it('SK1 L3 the tester embeds exactly SKILL_TEST_SCRIPT, in the sandbox, and keeps its result out of the skill’s reach', () => {
    const tf = readFileSync(join(REPO_ROOT, 'landing-zones', 'aws', 'codebuild.tf'), 'utf8');
    const project = tf.match(/resource "aws_codebuild_project" "factory_skill_tester" \{[\s\S]*?\n\}\n/)?.[0] ?? '';
    assert.match(project, /service_role\s+= aws_iam_role\.codebuild_sandbox\.arn/);
    assert.match(project, /privileged_mode = false/);
    const spec = YAML.parse(project.match(/buildspec = <<EOF\n([\s\S]*?)\nEOF\n/)![1].replaceAll('$${', '${')) as { phases: Record<string, { commands: string[] }> };
    const writer = spec.phases.install.commands[0];
    assert.equal(writer.slice(writer.indexOf('\n') + 1).replace(/\nPY\n?$/, '\n'), SKILL_TEST_SCRIPT, 'codebuild.tf must embed SKILL_TEST_SCRIPT verbatim');
    for (const run of [spec.phases.build.commands[0], GCP_SKILL_TEST_STEP_SCRIPT]) {
      assert.match(run, /mkdir -m 700 \/tmp\/skill-result\n\s*python3 \/tmp\/skill_test\.py [^\n]*--user 65534 --out \/tmp\/skill-result\/result\.json/);
    }
  });

  it('landing-zones/aws/codebuild.tf embeds exactly SKILL_CHECK_SCRIPT and exports the result', () => {
    const tf = readFileSync(join(REPO_ROOT, 'landing-zones', 'aws', 'codebuild.tf'), 'utf8');
    const project = tf.match(/resource "aws_codebuild_project" "factory_skill_checker" \{[\s\S]*?\n\}\n/)?.[0];
    assert.ok(project, 'the factory_skill_checker project exists');
    assert.match(project, /name\s+= "factory-skill-checker"/);
    assert.match(project, /service_role\s+= aws_iam_role\.codebuild_skill_checker\.arn/);
    assert.match(project, /privileged_mode = false/);
    assert.doesNotMatch(project, /vpc_config/, 'like the agent builder, it runs in CodeBuild\'s own network, not the factory VPC');
    const role = tf.match(/resource "aws_iam_role_policy" "codebuild_skill_checker" \{[\s\S]*?\n\}\n/)?.[0] ?? '';
    assert.doesNotMatch(role, /ecr:/, 'the skill checker cannot push images');
    const buildspec = project.match(/buildspec = <<EOF\n([\s\S]*?)\nEOF\n/)?.[1];
    assert.ok(buildspec);
    // Terraform renders "$${" as "${" and "%%{" as "%{"; nothing else in a heredoc is interpreted.
    const spec = YAML.parse(buildspec.replaceAll('$${', '${').replaceAll('%%{', '%{')) as {
      env: { 'exported-variables': string[] };
      phases: { install: { commands: string[] }; build: { commands: string[] } };
    };
    assert.deepEqual(spec.env['exported-variables'], ['SKILL_CHECK_RESULT']);
    const writer = spec.phases.install.commands.find((c) => c.startsWith("cat > /tmp/skill_check.py <<'PY'\n"));
    assert.ok(writer, 'the install phase writes the check script');
    const embedded = writer.slice(writer.indexOf('\n') + 1).replace(/\nPY\n?$/, '\n');
    assert.equal(embedded, SKILL_CHECK_SCRIPT, 'codebuild.tf must embed SKILL_CHECK_SCRIPT verbatim (regenerate it from skill-checks.ts)');
    const run = spec.phases.build.commands.join('\n');
    assert.match(run, /python3 \/tmp\/skill_check\.py --dir "skill-repo\/\$SKILL_PATH"/);
    assert.match(run, /checkout --detach "\$GIT_COMMIT"/);
    assert.match(run, /export SKILL_CHECK_RESULT/);
  });

  it('every buildspec in landing-zones/aws/codebuild.tf fits within CodeBuild 25,600 character limit', () => {
    const tf = readFileSync(join(REPO_ROOT, 'landing-zones', 'aws', 'codebuild.tf'), 'utf8');
    const projects = tf.matchAll(/resource "aws_codebuild_project" "([^"]+)" \{[\s\S]*?buildspec = <<EOF\n([\s\S]*?)\nEOF/g);
    let count = 0;
    for (const match of projects) {
      const [, name, heredoc] = match;
      count++;
      const rendered = heredoc
        .replace(/\$\{indent\(8, file\("\$\{path\.module\}\/([^"]+)"\)\)\}/g, (_, rel) => indented(rel))
        .replaceAll('$${', () => '${')
        .replaceAll('%%{', () => '%{');
      // CodeBuild enforces max 25,600 chars; AWS API transmissions normalize newlines to CRLF
      const crlfLen = rendered.replace(/\r?\n/g, '\r\n').length;
      assert.ok(
        crlfLen <= 25600,
        `codebuild project ${name} rendered buildspec length with CRLF (${crlfLen}) exceeds 25,600 character limit`,
      );
    }
    assert.equal(count, 6, 'checked every CodeBuild project');
  });

  it('rendered factory-skill-checker build commands run under bash and produce valid SKILL_CHECK_RESULT', async () => {
    function resolveBash4(): string {
      for (const candidate of ['bash', '/opt/homebrew/bin/bash', '/usr/local/bin/bash', '/bin/bash']) {
        const res = spawnSync(candidate, ['-c', 'echo "${BASH_VERSINFO[0]}"'], { encoding: 'utf8' });
        if (res.status === 0) {
          const major = parseInt(res.stdout.trim(), 10);
          if (major >= 4) return candidate;
        }
      }
      throw new Error('Bash 4 or newer is required to execute rendered build commands');
    }

    const bashBin = resolveBash4();

    const tf = readFileSync(join(REPO_ROOT, 'landing-zones', 'aws', 'codebuild.tf'), 'utf8');
    const project = tf.match(/resource "aws_codebuild_project" "factory_skill_checker" \{[\s\S]*?\n\}\n/)?.[0];
    assert.ok(project, 'factory_skill_checker project exists');
    const buildspec = project.match(/buildspec = <<EOF\n([\s\S]*?)\nEOF\n/)?.[1];
    assert.ok(buildspec, 'buildspec exists');
    const spec = YAML.parse(buildspec.replaceAll('$${', '${').replaceAll('%%{', '%{')) as {
      phases: { install: { commands: string[] }; build: { commands: string[] } };
    };

    try {
      // Ensure skill_check.py is written as the install phase does
      const installWriter = spec.phases.install.commands.find((c) => c.startsWith("cat > /tmp/skill_check.py <<'PY'\n"));
      assert.ok(installWriter, 'install phase has python check script writer');
      const rInstall = spawnSync(bashBin, ['-c', installWriter], { encoding: 'utf8' });
      assert.equal(rInstall.status, 0, `install script writer must succeed: ${rInstall.stderr}`);

      const buildCmd = spec.phases.build.commands[1];
      assert.ok(buildCmd, 'build phase command exists');

      // Case 1: Fake PACKAGE_HASH with empty package store / missing package file
      const workDir1 = mkdtempSync(join(tmpdir(), 'cb-test-missing-'));
      try {
        const fakeHash = 'a'.repeat(64);
        const envMissing = {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          SKILL_ID: 'e2e-ping',
          SKILL_VERSION: '1.0.0',
          REPO_URL: 'https://factory.internal/packages',
          GIT_COMMIT: '0'.repeat(40),
          SKILL_PATH: '.',
          PACKAGE_HASH: fakeHash,
          PACKAGE_STORE_URI: '',
        };
        const rMissing = spawnSync(bashBin, ['-e', '-c', buildCmd], { cwd: workDir1, env: envMissing, encoding: 'utf8' });
        assert.equal(rMissing.status, 0, `missing package run must exit 0: ${rMissing.stderr}`);
        const missingOut = rMissing.stdout.trim().split('\n').at(-1) ?? '';
        assert.ok(missingOut.startsWith('SKILL_CHECK_RESULT='), `must export SKILL_CHECK_RESULT: ${missingOut}`);
        const missingResult = parseSkillCheckResult(missingOut);
        assert.equal(missingResult.passed, false);
        assert.ok(missingResult.failures.some((f) => f.includes('could not fetch package') && f.includes(fakeHash)));
      } finally {
        rmSync(workDir1, { recursive: true, force: true });
      }

      // Case 2: Valid package (e2e-ping fixture packed via packSkillPackage)
      const workDir2 = mkdtempSync(join(tmpdir(), 'cb-test-valid-'));
      const fixtureDir = join(REPO_ROOT, 'examples', 'skills', 'e2e-ping');
      const packed = await packSkillPackage(fixtureDir);
      assert.ok(packed.ok, 'packing e2e-ping must succeed');
      const realHash = packed.sha256;
      // `aws s3 cp <file> s3://...`: the hand-off to the test stage, kept here.
      const bin = join(workDir2, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'aws'), `#!/bin/bash\ncp "$4" ${workDir2}/handed.tar.gz; echo "$5" > ${workDir2}/handed-to\n`, { mode: 0o755 });
      const targetPkg = `/tmp/${realHash}.tar.gz`;
      writeFileSync(targetPkg, packed.buffer);
      const manifestB64 = Buffer.from(JSON.stringify(packed.manifest)).toString('base64');
      try {
        const envValid = {
          HANDOFF_BUCKET: 'handoff',
          HANDOFF: 'skills/one',
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          HOME: process.env.HOME ?? '',
          SKILL_ID: 'e2e-ping',
          SKILL_VERSION: '1.0.0',
          REPO_URL: 'https://factory.internal/packages',
          GIT_COMMIT: '0'.repeat(40),
          SKILL_PATH: '.',
          PACKAGE_HASH: realHash,
          PACKAGE_STORE_URI: '',
          SKILL_MANIFEST_B64: manifestB64,
        };
        const rValid = spawnSync(bashBin, ['-e', '-c', buildCmd], { cwd: workDir2, env: envValid, encoding: 'utf8' });
        assert.equal(rValid.status, 0, `valid package run must exit 0: ${rValid.stderr}`);
        const validOut = rValid.stdout.trim().split('\n').at(-1) ?? '';
        assert.ok(validOut.startsWith('SKILL_CHECK_RESULT='), `must export SKILL_CHECK_RESULT: ${validOut}`);
        const validResult = parseSkillCheckResult(validOut);
        assert.equal(validResult.passed, true, `valid package must pass: ${JSON.stringify(validResult.failures)}`);
        assert.deepEqual(validResult.failures, []);
        assert.equal(readFileSync(join(workDir2, 'handed-to'), 'utf8').trim(), 's3://handoff/skills/one/source.tar.gz');
        assert.match(execFileSync('tar', ['-tzf', join(workDir2, 'handed.tar.gz')], { encoding: 'utf8' }), /e2e_ping\.py/);
      } finally {
        rmSync(targetPkg, { force: true });
        rmSync(workDir2, { recursive: true, force: true });
      }
    } finally {
      rmSync('/tmp/skill_check.py', { force: true });
      rmSync('/tmp/skill-check.json', { force: true });
      rmSync('/tmp/source.tar.gz', { force: true });
    }
  });

  it('codeBuildSkillChecker injects PACKAGE_HASH and PACKAGE_STORE_URI for packaged skills', async () => {
    process.env.FACTORY_SKILL_PACKAGES_URI = 's3://factory-skill-packages-bucket/packages';
    try {
      const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
      const client = {
        async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
          sent.push({ name: cmd.constructor.name, input: cmd.input });
          return { build: { id: 'factory-skill-checker:pkg-1' } };
        },
      };
      const checker = codeBuildSkillChecker({ client: client as never, handoff, pollMs: 1 });
      const pkgHash = 'e'.repeat(64);
      await checker.start({
        id: 'pkg-skill',
        version: '1.0.0',
        repo: 'https://factory.internal/packages',
        path: '.',
        commit: '0'.repeat(40),
        manifest: MANIFEST,
        packageHash: pkgHash,
      });
      const env = Object.fromEntries(
        (sent[0].input.environmentVariablesOverride as Array<{ name: string; value: string }>).map((e) => [e.name, e.value]),
      );
      assert.equal(env.PACKAGE_HASH, pkgHash);
      assert.equal(env.PACKAGE_STORE_URI, 's3://factory-skill-packages-bucket/packages');
    } finally {
      delete process.env.FACTORY_SKILL_PACKAGES_URI;
    }
  });

  it('SKILL_CHECK_SCRIPT embeds unchanged in a template literal and in Terraform', () => {
    assert.doesNotMatch(SKILL_CHECK_SCRIPT, /`|\$\{|%\{/);
    assert.ok(SKILL_CHECK_SCRIPT.startsWith('"""Factory checks'));
  });

  it('the checker follows the deployment: CodeBuild where admission uses it, local on request, otherwise none', async () => {
    assert.equal((await skillCheckerFromEnv({ FACTORY_DEPLOY_PROVIDER: 'aws' }))?.name, 'codebuild');
    assert.equal((await skillCheckerFromEnv({ FACTORY_RUNTIME: 'ecs' }))?.name, 'codebuild');
    assert.equal((await skillCheckerFromEnv({ FACTORY_SKILL_CHECKER: 'local' }))?.name, 'local');
    await assert.rejects(skillCheckerFromEnv({ FACTORY_RUNTIME: 'docker', FACTORY_SKILL_CHECKER: 'local' }), /development/, 'a deployed factory never runs skill code locally');
    assert.equal(await skillCheckerFromEnv({}), undefined);
    assert.equal(await skillCheckerFromEnv({ FACTORY_RUNTIME: 'ecs', FACTORY_SKILL_CHECKER: 'none' }), undefined);
  });
});

describe('SK1 the GCP Cloud Build skill checker', () => {
  it('cloudBuildSkillChecker injects PACKAGE_HASH and PACKAGE_STORE_URI for packaged skills', async () => {
    process.env.FACTORY_SKILL_PACKAGES_URI = 'gs://factory-skill-packages-bucket/packages';
    try {
      const builds: any[] = [];
      const api = {
        async createBuild(_proj: string, build: Record<string, unknown>) {
          builds.push(build);
          return { id: `gcp-build-${builds.length}` };
        },
        async getBuild(_proj: string, _id: string) {
          return { status: 'SUCCESS', results: { buildStepOutputs: [Buffer.from('{"passed":true,"failures":[]}').toString('base64')] } };
        },
      };
      const handoff = { bucket: 'handoff', folder: () => 'skills/one', readUrl: async (k: string) => `https://read.example/${k}`, writeOnceUrl: async (k: string) => k, put: async () => undefined };
      const checker = cloudBuildSkillChecker({ api, handoff, projectId: 'test-gcp-project', serviceAccount: 'source-sa', testServiceAccount: 'sandbox-sa', pollMs: 1 });
      const pkgHash = 'f'.repeat(64);
      const runId = await checker.start({
        id: 'gcp-pkg-skill',
        version: '1.0.0',
        repo: 'https://factory.internal/packages',
        path: '.',
        commit: '0'.repeat(40),
        manifest: MANIFEST,
        packageHash: pkgHash,
      });
      assert.equal(runId, 'read|gcp-build-1|skills/one');
      assert.equal(builds[0].steps.length, 1);
      const envList: string[] = builds[0].steps[0].env;
      assert.ok(envList.includes(`PACKAGE_HASH=${pkgHash}`));
      assert.ok(envList.includes('PACKAGE_STORE_URI=gs://factory-skill-packages-bucket/packages'));
      const outcome = await checker.result(runId, MANIFEST);
      assert.equal(outcome.passed, true);
      // L3: the build that runs the skill has its own account, and is told only where its source is.
      assert.deepEqual(builds.map((b) => b.serviceAccount.split('/').at(-1)), ['source-sa', 'sandbox-sa']);
      assert.deepEqual(builds[1].steps[0].env, ['SOURCE_URL=https://read.example/skills/one/source.tar.gz', `SKILL_MANIFEST_B64=${manifestB64(MANIFEST)}`]);
      assert.doesNotMatch(builds[1].steps[0].script, /metadata\.google|GIT_TOKEN/);
      for (const text of [GCP_SKILL_CHECK_STEP_SCRIPT, GCP_SKILL_TEST_STEP_SCRIPT]) assert.equal(spawnSync('bash', ['-n', '-c', text]).status, 0);
    } finally {
      delete process.env.FACTORY_SKILL_PACKAGES_URI;
    }
  });
});

