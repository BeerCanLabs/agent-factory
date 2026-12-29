// DESIGN_AUTHORITY.md §6.8 L3: admission is three builds. What each is given, and that both clouds run the same scripts.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { admissionFailure, buildAgentImage } from './aws/codebuild.js';
import { S3Client } from '@aws-sdk/client-s3';
import { handoffBucket, s3Handoff, s3Link } from './aws/handoff.js';
import * as gcp from './gcp/build-stages.js';
import { buildAgentImage as gcpBuild, STORE_STEP_SCRIPT, type GcpBuild } from './gcp/cloudbuild.js';
import { gcsHandoff, presignGcs, stageAccounts } from './gcp/handoff.js';

const script = (name: string) => readFileSync(new URL(`../../../landing-zones/aws/build-stages/${name}.sh`, import.meta.url), 'utf8');
const C = 'e'.repeat(40);
const D = `sha256:${'d'.repeat(64)}`;
const SOURCE = { repo: 'https://github.com/o/ada', commit: C };
const SKILL = { id: 's', version: '1.0.0', repo: '', path: '.', commit: '0'.repeat(40), packageHash: 'b'.repeat(64) };
const handoff = {
  bucket: 'handoff',
  folder: () => 'agents/one',
  readUrl: async (key: string) => `https://read.example/${key}`,
  writeOnceUrl: async (key: string) => `https://write.example/${key}`,
  put: async () => undefined,
};

describe('L3 admission stages on AWS', () => {
  beforeEach(() => { process.env.FACTORY_ECR_REPO_URI = '123456789012.dkr.ecr.us-east-1.amazonaws.com/factory-dynamic-agents'; });

  function cloud(fail?: { project: string; build: any }) {
    const started: Array<{ project: string; env: Record<string, string> }> = [];
    let pushed = false;
    return {
      started,
      ecr: { send: async (): Promise<any> => { if (!pushed) throw Object.assign(new Error('none'), { name: 'ImageNotFoundException' }); return { imageDetails: [{ imageDigest: D }] }; } },
      client: {
        async send(cmd: any): Promise<any> {
          if (cmd.constructor.name === 'StartBuildCommand') {
            started.push({ project: cmd.input.projectName, env: Object.fromEntries(cmd.input.environmentVariablesOverride.map((v: any) => [v.name, v.value])) });
            return { build: { id: `${cmd.input.projectName}:1` } };
          }
          const project = cmd.input.ids[0].split(':')[0];
          if (fail?.project === project) return { builds: [fail!.build] };
          if (project === 'factory-agent-publisher') pushed = true;
          return { builds: [{ buildStatus: 'SUCCEEDED' }] };
        },
      },
    };
  }

  it('L3 fetch, test and publish run in turn, and the stage that runs submitted code is given two links and nothing else', async () => {
    const c = cloud();
    await buildAgentImage('ada', SOURCE, { ...c, handoff, pollMs: 0, skills: [SKILL] });
    assert.deepEqual(c.started.map((s) => s.project), ['factory-agent-fetcher', 'factory-agent-builder', 'factory-agent-publisher']);
    assert.deepEqual(c.started[1].env, {
      AGENT_ID: 'ada',
      SOURCE_URL: 'https://read.example/agents/one/source.tar.gz',
      IMAGE_UPLOAD_URL: 'https://write.example/agents/one/image.tar.gz',
    });
    for (const i of [0, 2]) assert.deepEqual(Object.keys(c.started[i].env).sort(), ['AGENT_ID', 'GIT_COMMIT', 'HANDOFF', 'IMAGE_TAG', 'REPO_URL', 'SKILLS']);
  });

  it('L3 a refusal ends admission: nothing after it runs', async () => {
    const refused = (project: string, phaseType: string, exit: number) => ({ project, build: { buildStatus: 'FAILED', phases: [{ phaseType, phaseStatus: 'FAILED', contexts: [{ message: `Reason: exit status ${exit}` }] }] } });
    const fetch = cloud(refused('factory-agent-fetcher', 'PRE_BUILD', 6));
    await assert.rejects(buildAgentImage('ada', SOURCE, { ...fetch, handoff, pollMs: 0 }), (e: any) => e.reason === 'hardcoded_secret');
    assert.equal(fetch.started.length, 1);
    const test = cloud(refused('factory-agent-builder', 'BUILD', 4));
    await assert.rejects(buildAgentImage('ada', SOURCE, { ...test, handoff, pollMs: 0 }), (e: any) => e.reason === 'tests_failed');
    assert.equal(test.started.length, 2, 'an agent whose tests failed is never published');
  });

  it('a failure without a reason of its own maps from its stage', () => {
    const b = (phaseType: string) => ({ buildStatus: 'TIMED_OUT' as const, phases: [{ phaseType: phaseType as any, phaseStatus: 'TIMED_OUT' as const }] });
    assert.equal(admissionFailure(b('BUILD'), 'fetch').reason, 'source_unavailable');
    assert.equal(admissionFailure(b('PRE_BUILD'), 'test').reason, 'build_failed');
    assert.equal(admissionFailure(b('BUILD'), 'test').reason, 'tests_failed');
    assert.equal(admissionFailure(b('POST_BUILD'), 'publish').reason, 'push_failed');
  });

  it('signs links as AWS specifies (the documented example), and a storing link works once', async () => {
    const creds = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }; // secret-scan:allow (AWS's published example)
    const url = await s3Link(new S3Client({ region: 'us-east-1', credentials: creds }), { method: 'GET', host: 'examplebucket.s3.amazonaws.com', key: 'test.txt' }, { expiresIn: 86400, signingDate: new Date('2013-05-24T00:00:00Z') });
    assert.equal(new URL(url).searchParams.get('X-Amz-Signature'), 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
    const h = s3Handoff({ bucket: 'b', region: 'us-east-1', client: new S3Client({ region: 'us-east-1', credentials: { ...creds, sessionToken: 'a/b' } }) });
    const once = new URL(await h.writeOnceUrl('agents/x/image.tar.gz'));
    assert.equal(once.searchParams.get('X-Amz-SignedHeaders'), 'host;if-none-match');
    assert.equal(once.searchParams.get('X-Amz-Security-Token'), 'a/b');
    assert.equal(once.pathname, '/agents/x/image.tar.gz');
    assert.equal(handoffBucket({ FACTORY_MIND_BUCKET: 'agent-factory-mind-prod-ab12' }), 'agent-factory-build-handoff-prod-ab12');
    assert.throws(() => handoffBucket({ FACTORY_MIND_BUCKET: 'other' }), /FACTORY_BUILD_HANDOFF_BUCKET/);
  });
});

describe('L3 admission stages on Google Cloud', () => {
  it('L3 each stage is a build with its own account, and only the sandbox one runs submitted code', async () => {
    Object.assign(process.env, { FACTORY_GCP_PROJECT: 'example-project', FACTORY_ARTIFACT_REGISTRY: 'us-central1-docker.pkg.dev/example-project/r/dynamic', FACTORY_BUILDER_SA: 'factory-prod-cb@example-project.iam.gserviceaccount.com' });
    const builds: GcpBuild[] = [];
    const client = { async createBuild(r: any) { builds.push(r.build); return [{ metadata: { build: { id: `${builds.length}` } } }]; }, async getBuild() { return [{ status: 'SUCCESS' }]; } } as any;
    const registry = { async request() { if (builds.length < 3) throw Object.assign(new Error('none'), { code: 404 }); return { data: { version: `x/versions/${D}` } }; } };
    await gcpBuild('ada', SOURCE, { client, registry, handoff, pollMs: 0, skills: [SKILL] });
    assert.deepEqual(builds.map((b) => b.serviceAccount!.replace(/.*serviceAccounts\/(.*)@.*/, '$1')), ['factory-prod-cb-source', 'factory-prod-cb-sandbox', 'factory-prod-cb']);
    assert.deepEqual(builds.map((b) => b.steps!.map((s) => s.id)), [['clone', 'scan', 'skills', 'store'], ['source', 'build', 'upload', 'test'], ['image', 'seal', 'push']]);
    const [fetch, test, publish] = builds.map((b) => JSON.stringify(b.steps));
    for (const runs of ['npm ci', 'pytest -q', 'docker build -t agent-image', 'unittest']) {
      assert.ok(test.includes(runs), runs);
      assert.ok(!fetch.includes(runs) && !publish.includes(runs), `${runs} runs only in the sandbox`);
    }
    assert.ok(!/GIT_TOKEN_SECRET_ID|metadata\.google|gs:\/\//.test(test), 'the sandbox names no secret, token or bucket');
    const last = builds[1].steps![3];
    assert.deepEqual(last.env, ['AGENT_ID=ada'], 'the tests are not told the links');
    for (const b of builds) for (const s of b.steps!) assert.ok(!(s.args ?? []).some((a) => a.includes('$')), 'nothing in args reads as a Cloud Build substitution');
  });

  it('L3 the source stage stores its files with the right to add objects alone: no listing, no reading, each written once', async () => {
    Object.assign(process.env, { FACTORY_GCP_PROJECT: 'example-project', FACTORY_ARTIFACT_REGISTRY: 'us-central1-docker.pkg.dev/example-project/r/dynamic', FACTORY_BUILDER_SA: 'factory-prod-cb@example-project.iam.gserviceaccount.com' });
    const builds: GcpBuild[] = [];
    const client = { async createBuild(r: any) { builds.push(r.build); return [{ metadata: { build: { id: '1' } } }]; }, async getBuild() { return [{ status: 'SUCCESS' }]; } } as any;
    const registry = { async request() { if (builds.length < 3) throw Object.assign(new Error('none'), { code: 404 }); return { data: { version: `x/versions/${D}` } }; } };
    await gcpBuild('ada', SOURCE, { client, registry, handoff, pollMs: 0, skills: [SKILL] });
    assert.doesNotMatch(JSON.stringify(builds[0].steps), /gsutil|gcloud/, 'both list the bucket before they write');
    const store = builds[0].steps!.at(-1)!;
    assert.deepEqual(store.env, ['HANDOFF_BUCKET=handoff', 'HANDOFF_FOLDER=agents/one', 'HANDOFF_FILES=source.tar.gz skills.tar.gz']);

    const root = mkdtempSync(join(tmpdir(), 'store-'));
    try {
      writeFileSync(join(root, 'source.tar.gz'), 'the source');
      writeFileSync(join(root, 'skills.tar.gz'), 'the skills');
      // Stands in for the network: records every request, and refuses an object that is already there.
      const fake = `import io, json, urllib.error, urllib.request
asked = []
def urlopen(req, timeout=None):
    if "metadata.google.internal" in req.full_url: return io.BytesIO(b'{"access_token":"t"}')
    asked.append([req.get_method(), req.full_url, req.get_header("Authorization"), req.data.read().decode()])
    print(json.dumps(asked[-1]))
    if "TAKEN" in req.full_url: raise urllib.error.HTTPError(req.full_url, 412, "exists", {}, None)
    return io.BytesIO(b"{}")
urllib.request.urlopen = urlopen
`;
      const runStore = (folder: string) => spawnSync('bash', ['-c', STORE_STEP_SCRIPT.replaceAll('/workspace', root).replace("<<'UP'\n", `<<'UP'\n${fake}`)], {
        encoding: 'utf8', env: { PATH: process.env.PATH, HANDOFF_BUCKET: 'handoff', HANDOFF_FOLDER: folder, HANDOFF_FILES: 'source.tar.gz skills.tar.gz' },
      });
      const ok = runStore('agents/one');
      assert.equal(ok.status, 0, ok.stderr);
      const at = (name: string) => `https://storage.googleapis.com/upload/storage/v1/b/handoff/o?uploadType=media&ifGenerationMatch=0&name=agents%2Fone%2F${name}`;
      assert.deepEqual(ok.stdout.trim().split('\n').map((l) => JSON.parse(l)), [
        ['POST', at('source.tar.gz'), 'Bearer t', 'the source'],
        ['POST', at('skills.tar.gz'), 'Bearer t', 'the skills'],
      ]);
      const taken = runStore('TAKEN');
      assert.equal(taken.status, 1, 'the build stops');
      assert.match(taken.stderr, /storing source\.tar\.gz for the next stage failed \(412\)/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('names the stage accounts after the publisher, and never falls back to the project default', () => {
    assert.deepEqual(stageAccounts({ FACTORY_BUILDER_SA: 'f-cb@p' }), { source: 'f-cb-source@p', sandbox: 'f-cb-sandbox@p', publish: 'f-cb@p' });
    assert.throws(() => stageAccounts({}), /FACTORY_BUILDER_SA/);
    assert.throws(() => stageAccounts({ FACTORY_BUILDER_SA: 'custom@p' }), /FACTORY_SANDBOX_BUILDER_SA/);
  });

  it('signs links through the control plane account, and a storing link works once', async () => {
    let signed = '';
    const url = new URL(await presignGcs({ method: 'PUT', bucket: 'b', key: 'agents/x/image.tar.gz', account: 'cp@p', headers: { 'x-goog-if-generation-match': '0' } }, async (t) => { signed = t; return 'ab12'; }, new Date('2026-01-02T03:04:05Z')));
    assert.equal(url.pathname, '/b/agents/x/image.tar.gz');
    assert.equal(url.searchParams.get('X-Goog-SignedHeaders'), 'host;x-goog-if-generation-match');
    assert.equal(url.searchParams.get('X-Goog-Signature'), 'ab12');
    assert.match(signed, /^GOOG4-RSA-SHA256\n20260102T030405Z\n20260102\/auto\/storage\/goog4_request\n[0-9a-f]{64}$/);
    const asked: string[] = [];
    const h = gcsHandoff({ bucket: 'b', token: async () => 't', account: async () => 'cp@p', fetch: (async (u: string) => { asked.push(u); return new Response(JSON.stringify({ signedBlob: Buffer.from([1, 2]).toString('base64') })); }) as any });
    assert.match(await h.readUrl('k'), /X-Goog-Signature=0102$/);
    assert.deepEqual(asked, ['https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/cp%40p:signBlob']);
  });
});

describe('L3 the stage scripts', () => {
  it('are the same on both clouds', () => {
    for (const [name, text] of [['scan-source', gcp.SCAN_SOURCE], ['build-image', gcp.BUILD_IMAGE], ['test-agent', gcp.TEST_AGENT], ['seal-image', gcp.SEAL_IMAGE]]) {
      assert.equal(text, script(name), `src/gcp/build-stages.ts must hold landing-zones/aws/build-stages/${name}.sh verbatim`);
      assert.doesNotMatch(text, /`|\$\{/);
    }
  });

  /** Runs a script in a repository of `files`; `bin` are stand-ins for tools, `link` makes symbolic links. */
  function run(name: string, files: Record<string, string>, opts: { bin?: Record<string, string>; env?: Record<string, string>; link?: Record<string, string>; git?: boolean } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'stage-'));
    const repo = join(root, 'repo');
    const bin = join(root, 'bin');
    mkdirSync(repo); mkdirSync(bin);
    try {
      for (const [f, body] of Object.entries(files)) { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), body); }
      for (const [f, to] of Object.entries(opts.link ?? {})) symlinkSync(to, join(repo, f));
      for (const [f, body] of Object.entries(opts.bin ?? {})) { writeFileSync(join(bin, f), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, f), 0o755); }
      if (opts.git) spawnSync('bash', ['-c', 'git init -q . && git add -A'], { cwd: repo });
      const r = spawnSync('bash', ['-c', script(name)], { cwd: repo, encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, ROOT: root, AGENT_ID: 'ada', HOME: root, ...opts.env } });
      return { code: r.status, out: r.stdout + r.stderr, ran: existsSync(join(root, 'ran')) ? readFileSync(join(root, 'ran'), 'utf8') : '' };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const YAML = { 'cartridge.yaml': 'id: a\nmemory:\n  archetype: team-member\n' };

  it('L3 fetch reads the source and runs none of it, even through a link', () => {
    const ok = run('scan-source', { ...YAML, 'package.json': '{"scripts":{"test":"node t.js"}}' }, { git: true });
    assert.equal(ok.code, 0, ok.out);
    const evil = "require('fs').writeFileSync(process.env.ROOT + '/ran', 'x'); module.exports = {scripts:{test:'x'}};";
    const linked = run('scan-source', { ...YAML, 'evil.js': evil }, { git: true, link: { 'package.json': 'evil.js' } });
    assert.equal(linked.ran, '', 'the linked file was not executed');
    assert.equal(linked.code, 3);
    assert.equal(run('scan-source', { ...YAML, 'requirements.txt': '' }, { git: true }).code, 3, 'no tests');
    assert.equal(run('scan-source', { 'requirements.txt': '', 'test_a.py': '' }, { git: true }).code, 7, 'no archetype');
    assert.equal(run('scan-source', { ...YAML, 'a.py': `K = "AKIA${'ABCDEFGH23456789'}"\n`, 'requirements.txt': '', 'test_a.py': '' }, { git: true }).code, 6, 'a credential');
  });

  it('L3 the tests see no credential and no link', () => {
    const r = run('test-agent', { 'package.json': '{}' }, {
      bin: { npm: '[ "$1" = test ] && env > "$ROOT/ran"; exit 0' },
      env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/creds', AWS_REGION: 'r', ECS_X: '1', CODEBUILD_BUILD_ID: '1', SOURCE_URL: 'u', IMAGE_UPLOAD_URL: 'u', KEEP: '1' },
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.ran, /^KEEP=1$/m);
    assert.doesNotMatch(r.ran, /AWS_|ECS_|CODEBUILD_|_URL=/);
    assert.equal(run('test-agent', { 'package.json': '{}' }, { bin: { npm: 'exit 1' } }).code, 4);
  });

  it('L3 BR1 an image that would run as root is refused, by number, by name or by default', () => {
    const passwd = 'root:x:0:0::/root:/bin/sh\ntoor:x:0:0::/:/bin/sh\nada:x:1000:1000::/:/bin/sh\n';
    const seal = (user: string) =>
      run('seal-image', { 'image.tar.gz': '', 'etc/passwd': passwd }, {
        env: { TARGET: 'repo:tag', GIT_COMMIT: C, REPO_URL: 'https://github.com/o/ada' },
        bin: { docker: `echo "$*" >> "$ROOT/ran"; case "$*" in *OnBuild*) echo null ;; *Config.User*) echo '${user}' ;; create*) echo c1 ;; cp*) tar -C "$ROOT/repo/etc" -cf - passwd ;; esac; exit 0` },
      });
    for (const user of ['', 'root', '0', '0:1000', '00', 'root:ada', 'toor', 'nobody-here']) {
      const r = seal(user);
      assert.equal(r.code, 8, `USER ${JSON.stringify(user)}: ${r.out}`);
      assert.match(r.out, /root_image/);
      assert.doesNotMatch(r.ran, /^build /m, 'and is not published');
    }
    for (const user of ['ada', '1000', '1000:1000', 'ada:ada']) assert.equal(seal(user).code, 0, user);
    const err = admissionFailure({ buildStatus: 'FAILED', phases: [{ phaseType: 'BUILD', phaseStatus: 'FAILED', contexts: [{ message: 'exit status 8' }] }] }, 'publish');
    assert.equal(err.reason, 'build_failed');
    assert.match(err.message, /runs as root.*USER/);
  });

  it('L3 publish runs nothing of the image: an ONBUILD instruction is refused, and its own build has no network', () => {
    const docker = (onbuild: string) => ({ docker: `echo "$*" >> "$ROOT/ran"; case "$*" in *OnBuild*) echo '${onbuild}' ;; *Config.User*) echo 1000 ;; esac; exit 0` });
    const env = { TARGET: 'repo:tag', GIT_COMMIT: C, REPO_URL: 'https://github.com/o/ada' };
    const ok = run('seal-image', { 'image.tar.gz': '' }, { bin: docker('null'), env });
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.ran, /build --network none --label org\.opencontainers\.image\.revision=e+ .*--build-arg BASE=agent-image:build -t repo:tag skills/);
    const bad = run('seal-image', { 'image.tar.gz': '' }, { bin: docker('["RUN id"]'), env });
    assert.equal(bad.code, 9);
    assert.doesNotMatch(bad.ran, /^build /m);
  });
});
