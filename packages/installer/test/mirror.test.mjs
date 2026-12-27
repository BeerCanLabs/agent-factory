import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

process.env.FACTORY_INSTALLER_HOME = join(mkdtempSync(join(tmpdir(), 'fi-mir-')), 'config');
const m = await import('../src/mirror.mjs');
const { toTfvars, validate } = await import('../src/config.mjs');

const D = (c) => `sha256:${c.repeat(64)}`;
const PUB = 'public.ecr.aws/d2o8s4j6';
const rec = (images = {}) => ({
  schema_version: 1, deployment_id: 'acme', cloud: 'aws', aws: { account_id: '123456789012', region: 'us-east-1', profile: 'acme' },
  network: { base_domain: 'acme.test', egress_mode: 'dual_homed', auth_hostname: 'auth.acme.test', api_hostname: 'api.acme.test', ingress_sources: { mode: 'open', cidrs: [] } },
  identity: { admin_emails: ['a@acme.test'], certificate_arn: 'arn:aws:acm:us-east-1:123456789012:certificate/x' },
  images,
});
const release = () => ({
  control_plane_image: `${PUB}/factory-control-plane@${D('a')}`,
  console_image: `${PUB}/factory-console@${D('b')}`,
  gatekeeper_egress_image: `${PUB}/factory-gatekeeper-egress@${D('c')}`,
  gatekeeper_ingress_image: `${PUB}/factory-gatekeeper-ingress@${D('d')}`,
  shared_runtime_image: `${PUB}/factory-agent-runtime:bdad8c3`, shared_runtime_digest: D('f'),
  shared_runtime_commit: 'b'.repeat(40), shared_runtime_repo: 'https://github.com/BeerCanLabs/agent-factory',
});
const OTEL = m.DEFAULT_OTEL_COLLECTOR.split('@')[1];
const PRIV = '123456789012.dkr.ecr.us-east-1.amazonaws.com';

test('every release image maps to the private registry with the same digest or tag; the OTel sidecar comes along', () => {
  const r = rec(release());
  const t = Object.fromEntries(m.mirrorTargets(r).map((x) => [x.key, x]));
  assert.equal(t.control_plane_image.dst, `${PRIV}/factory-control-plane@${D('a')}`);
  assert.equal(t.console_image.dst, `${PRIV}/factory-console@${D('b')}`);
  assert.equal(t.gatekeeper_egress_image.dst, `${PRIV}/factory-gatekeeper-egress@${D('c')}`);
  assert.equal(t.gatekeeper_ingress_image.dst, `${PRIV}/factory-gatekeeper-ingress@${D('d')}`);
  assert.equal(t.shared_runtime_image.dst, `${PRIV}/factory-agent-runtime:bdad8c3`);
  assert.equal(t.otel_collector_image.src, m.DEFAULT_OTEL_COLLECTOR);
  assert.equal(t.otel_collector_image.dst, `${PRIV}/factory-otel-collector@${OTEL}`);
  assert.ok(Object.values(t).every((x) => x.mirrored));
});

test('an image already in the private registry is left as it is and is not copied', () => {
  const r = rec({ ...release(), control_plane_image: `${PRIV}/factory-control-plane@${D('9')}` });
  const t = m.mirrorTarget(r, 'control_plane_image');
  assert.equal(t.mirrored, false);
  assert.equal(t.dst, `${PRIV}/factory-control-plane@${D('9')}`);
});

test('terraform gets only private image URIs, digests intact, and the record still validates', () => {
  const r = rec(release());
  assert.deepEqual(validate(r), []);
  const v = toTfvars(r);
  for (const k of ['control_plane_image', 'console_image', 'gatekeeper_egress_image', 'gatekeeper_ingress_image', 'shared_runtime_image', 'otel_collector_image']) {
    assert.ok(v[k].startsWith(`${PRIV}/`), `${k} is ${v[k]}`);
    assert.ok(!v[k].includes('public.ecr.aws'), k);
  }
  assert.equal(v.control_plane_image.split('@')[1], D('a'), 'the digest is the release digest');
  assert.match(v.shared_runtime_image, /\/factory-agent-runtime:[A-Za-z0-9_.-]+$/, 'satisfies the landing zone validation');
  assert.equal(v.shared_runtime_commit, 'b'.repeat(40));
  // a record with no images still gets the OTel sidecar from the private registry
  assert.equal(toTfvars(rec()).otel_collector_image, `${PRIV}/factory-otel-collector@${OTEL}`);
  assert.equal(toTfvars(rec()).control_plane_image, undefined);
});

test('a reference that is not registry/repo@digest or registry/repo:tag is refused by name', () => {
  assert.throws(() => m.parseRef('nginx'), /must be <registry>/);
  assert.throws(() => m.mirrorTarget(rec({ control_plane_image: `${PUB}/x` }), 'control_plane_image'), /must be <registry>/);
});

test('the default OTel image matches the landing zone default, and the mirror covers every repository the module owns for it', () => {
  const vars = readFileSync(new URL('../../../landing-zones/aws/variables.tf', import.meta.url), 'utf8');
  assert.ok(vars.includes(`default = "${m.DEFAULT_OTEL_COLLECTOR}"`));
  const storage = readFileSync(new URL('../../../landing-zones/aws/storage.tf', import.meta.url), 'utf8');
  for (const repo of Object.values(m.MIRRORED)) assert.ok(storage.includes(`"${repo.replace(/^factory-/, '')}"`), repo);
});

// A fake aws + crane: records every call; ECR holds what `copy` puts there.
function fakes({ have = {}, srcDigest = {}, badCopy = false } = {}) {
  const calls = [];
  const ecr = { ...have }; // "repo|digest-or-tag" -> digest
  const runImpl = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    if (cmd === 'aws' && args[1] === 'get-login-password') return { code: 0, out: 'PASSWORD-VALUE\n' };
    if (cmd === 'aws' && args[1] === 'describe-images') {
      const repo = args[args.indexOf('--repository-name') + 1];
      const id = args[args.indexOf('--image-ids') + 1].split('=')[1];
      const d = ecr[`${repo}|${id}`];
      return d ? { code: 0, out: JSON.stringify({ imageDetails: [{ imageDigest: d }] }) } : { code: 254, out: '' };
    }
    if (cmd === 'aws' && args[1] === 'describe-repositories') {
      const n = args[args.indexOf('--repository-names') + 1];
      return Object.keys(ecr).some((k) => k.startsWith(`${n}|`)) || ecr[`repo:${n}`] ? { code: 0, out: JSON.stringify({ repositories: [{ repositoryName: n }] }) } : { code: 254, out: '' };
    }
    if (cmd === 'aws' && args[1] === 'create-repository') { ecr[`repo:${args[args.indexOf('--repository-name') + 1]}`] = 'x'; return { code: 0, out: '{}' }; }
    if (cmd === 'crane' && args[0] === 'auth') return { code: 0, out: '' };
    if (cmd === 'crane' && args[0] === 'digest') return { code: 0, out: `${srcDigest[args[1]] || D('f')}\n` };
    if (cmd === 'crane' && args[0] === 'copy') {
      const dst = args[2];
      const repo = dst.split('/')[1].split(/[@:]/)[0];
      const id = dst.includes('@') ? dst.split('@')[1] : dst.split(':').pop();
      ecr[`${repo}|${id}`] = badCopy ? D('0') : (dst.includes('@') ? dst.split('@')[1] : (srcDigest[args[1]] || D('f')));
      return { code: 0, out: '' };
    }
    if (cmd === 'tar' || cmd === 'crane') return { code: 0, out: '' };
    return { code: 0, out: '{}' };
  };
  return { calls, ecr, runImpl };
}

test('the mirror copies each image by digest, verifies the digest after, and logs in with a throwaway config', async () => {
  const f = fakes();
  const say = [];
  const r = await m.mirrorImages(rec(release()), { say: (l) => say.push(l), runImpl: f.runImpl, crane: 'crane' });
  assert.deepEqual(r.copied.sort(), ['console_image', 'control_plane_image', 'gatekeeper_egress_image', 'gatekeeper_ingress_image', 'otel_collector_image', 'shared_runtime_image']);
  assert.deepEqual(r.skipped, []);
  const copies = f.calls.filter((c) => c.cmd === 'crane' && c.args[0] === 'copy');
  assert.equal(copies.length, 6);
  assert.deepEqual(copies.find((c) => c.args[1].includes('factory-control-plane')).args.slice(1), [`${PUB}/factory-control-plane@${D('a')}`, `${PRIV}/factory-control-plane@${D('a')}`]);
  const login = f.calls.find((c) => c.cmd === 'crane' && c.args[0] === 'auth');
  assert.equal(login.opts.input, 'PASSWORD-VALUE');
  assert.ok(!login.args.join(' ').includes('PASSWORD-VALUE'), 'the password goes in on stdin, never in argv');
  assert.ok(login.args.includes('--password-stdin') && login.args.includes(PRIV));
  const cfg = login.opts.env.DOCKER_CONFIG;
  assert.ok(cfg && !existsSync(cfg), 'the throwaway docker config is removed');
  assert.ok(!say.join('\n').includes('PASSWORD-VALUE'));
});

test('the mirror is idempotent: images already in ECR with the same digest are skipped, so a re-run copies nothing', async () => {
  const f = fakes();
  const r1 = rec(release());
  await m.mirrorImages(r1, { say() {}, runImpl: f.runImpl, crane: 'crane' });
  const before = f.calls.length;
  const again = await m.mirrorImages(r1, { say() {}, runImpl: f.runImpl, crane: 'crane' });
  assert.deepEqual(again.copied, []);
  assert.equal(again.skipped.length, 6);
  assert.equal(f.calls.slice(before).filter((c) => c.cmd === 'crane' && c.args[0] === 'copy').length, 0);
});

test('one image missing: only that one is copied', async () => {
  const f = fakes({ have: {
    [`factory-control-plane|${D('a')}`]: D('a'), [`factory-console|${D('b')}`]: D('b'),
    [`factory-gatekeeper-egress|${D('c')}`]: D('c'), [`factory-gatekeeper-ingress|${D('d')}`]: D('d'),
    [`factory-otel-collector|${OTEL}`]: OTEL,
  } });
  const r = await m.mirrorImages(rec(release()), { say() {}, runImpl: f.runImpl, crane: 'crane' });
  assert.deepEqual(r.copied, ['shared_runtime_image']);
  assert.equal(r.skipped.length, 5);
});

test('BR4 RT1 the shared runtime is copied by the digest the release names, whatever its public tag points at', async () => {
  const f = fakes({ srcDigest: { [`${PUB}/factory-agent-runtime:bdad8c3`]: D('6'), [`${PUB}/factory-agent-runtime@${D('f')}`]: D('f') } });
  await m.mirrorImages(rec(release()), { say() {}, runImpl: f.runImpl, crane: 'crane' });
  const copy = f.calls.find((c) => c.args[0] === 'copy' && c.args[1].includes('factory-agent-runtime'));
  assert.deepEqual(copy.args.slice(1), [`${PUB}/factory-agent-runtime@${D('f')}`, `${PRIV}/factory-agent-runtime:bdad8c3`]);
  assert.ok(!f.calls.some((c) => c.args[0] === 'digest' && c.args[1].includes('factory-agent-runtime')), 'the public tag is never asked');
});

test('BR4 RT1 a runtime tag that holds another image, or a release that names no digest, is refused', async () => {
  const swapped = fakes({ srcDigest: { [`${PUB}/factory-agent-runtime@${D('f')}`]: D('6') } });
  await assert.rejects(m.mirrorImages(rec(release()), { say() {}, runImpl: swapped.runImpl, crane: 'crane' }), /shared_runtime_image did not land with the expected digest/);
  const { shared_runtime_digest: _, ...none } = release();
  const f = fakes();
  await assert.rejects(m.mirrorImages(rec(none), { say() {}, runImpl: f.runImpl, crane: 'crane' }), /shared_runtime_digest/);
  assert.equal(f.calls.filter((c) => c.args[0] === 'copy').length, 0, 'nothing was copied');
});

test('a copy that does not land with the release digest fails loudly', async () => {
  const f = fakes({ badCopy: true });
  await assert.rejects(m.mirrorImages(rec(release()), { say() {}, runImpl: f.runImpl, crane: 'crane' }), /did not land with the expected digest/);
});

test('nothing is copied when every image is already private; no crane is fetched', async () => {
  const priv = Object.fromEntries(Object.keys(m.MIRRORED).map((k) => [k, `${PRIV}/${m.MIRRORED[k]}@${D('e')}`]));
  priv.shared_runtime_image = `${PRIV}/factory-agent-runtime:abc1234`;
  priv.otel_collector_image = `${PRIV}/factory-otel-collector:v1`;
  const f = fakes();
  const r = await m.mirrorImages(rec(priv), { say() {}, runImpl: f.runImpl });
  assert.deepEqual(r, { copied: [], skipped: [] });
  assert.equal(f.calls.length, 0);
});

test('repositories: only the missing ones are created; hand-made or just-created ones are imported into state once', () => {
  const f = fakes({ have: { 'repo:factory-console': 'x' } });
  assert.deepEqual(m.ensureRepos(rec(), ['factory-console', 'factory-control-plane'], f.runImpl), ['factory-control-plane']);
  const create = f.calls.find((c) => c.args[1] === 'create-repository');
  assert.ok(create.args.includes('scanOnPush=true') && create.args.includes('MUTABLE'));
  // state already holds control-plane; console and the new ones are missing from it
  const tfCalls = [];
  const run2 = (cmd, args, opts) => {
    if (cmd === 'terraform' && args[0] === 'state') return { code: 0, out: 'aws_ecr_repository.repo["control-plane"]\naws_vpc.factory\n' };
    if (cmd === 'terraform') { tfCalls.push(args); return { code: 0, out: '' }; }
    return f.runImpl(cmd, args, opts);
  };
  const un = m.unmanagedRepos(rec(), { tf: 'terraform', dir: '/x', tfEnv: {}, names: ['factory-console', 'factory-control-plane'], runImpl: run2 });
  assert.deepEqual(un, ['factory-console']);
  m.adoptRepos(rec(), un, { tf: 'terraform', dir: '/x', tfEnv: {}, runImpl: run2 });
  assert.deepEqual(tfCalls, [['import', '-input=false', 'aws_ecr_repository.repo["console"]', 'factory-console']]);
});

test('crane: on PATH is used; otherwise the pinned release is downloaded and must match its pinned sha256', async () => {
  assert.equal(await m.ensureCrane({ runImpl: () => ({ code: 0 }), say() {} }), 'crane');
  const home = mkdtempSync(join(tmpdir(), 'crane-'));
  const tgz = gzipSync('not really crane');
  const missing = (cmd) => { if (cmd === 'crane' || cmd.endsWith('/crane')) throw new Error('crane: not installed'); if (cmd === 'tar') writeFileSync(join(home, 'bin', 'crane'), 'x'); return { code: 0 }; };
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => tgz });
  await assert.rejects(m.ensureCrane({ runImpl: missing, fetchImpl, home, platform: 'linux', arch: 'x64', say() {} }), /pinned sha256/);
  const good = { Linux_x86_64: createHash('sha256').update(tgz).digest('hex') };
  const bin = await m.ensureCrane({ runImpl: missing, fetchImpl, home, platform: 'linux', arch: 'x64', sha256: good, say() {} });
  assert.equal(bin, join(home, 'bin', 'crane'));
  await assert.rejects(m.ensureCrane({ runImpl: missing, fetchImpl, home, platform: 'freebsd', arch: 'x64', say() {} }), /no pinned crane build/);
  assert.match(m.CRANE_VERSION, /^v\d+\.\d+\.\d+$/);
  for (const v of Object.values(m.CRANE_SHA256)) assert.match(v, /^[0-9a-f]{64}$/);
});
