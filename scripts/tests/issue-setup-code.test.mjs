import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { issue, parseArgs, liveUsed } from '../issue-setup-code.mjs';

const base = { deployment: 'factory-prod', environment: 'prod', region: 'us-east-1', install: 'terraform' };
const stub = (digest) => { const s = { writes: [], digest, readDigest: () => s.digest, write: (m) => s.writes.push(m) }; return s; };

test('no existing code: a code and digest are stored and the code is returned once', async () => {
  const s = stub(undefined);
  const r = await issue(base, { store: s });
  assert.equal(s.writes.length, 1);
  assert.match(r.code, /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
  assert.equal(s.writes[0].code, r.code);
  assert.equal(s.writes[0].sha256, createHash('sha256').update(r.code.replace(/-/g, '')).digest('hex'));
});

test('code already used: refuses without --reissue and names the flag; nothing written', async () => {
  const s = stub(undefined);
  const fetchImpl = async () => ({ status: 200, json: async () => ({ state: 'locked' }) });
  await assert.rejects(issue({ ...base, 'api-host': 'api.example.com' }, { store: s, fetchImpl }), /already used.*--reissue/);
  assert.equal(s.writes.length, 0);
});

test('a code exists, not reissued: refuses and names the flag', async () => {
  const s = stub('{"v":1}');
  await assert.rejects(issue(base, { store: s }), /--reissue/);
  assert.equal(s.writes.length, 0);
});

test('--reissue replaces a used code', async () => {
  const s = stub('{"v":1}');
  const fetchImpl = async () => ({ status: 200, json: async () => ({ state: 'locked' }) });
  const r = await issue({ ...base, reissue: true, 'api-host': 'api.example.com' }, { store: s, fetchImpl });
  assert.equal(s.writes.length, 1);
  assert.ok(r.code);
});

test('args, ttl bounds and unreachable factory', async () => {
  assert.deepEqual(parseArgs(['--deployment', 'd', '--reissue']), { deployment: 'd', reissue: true });
  assert.throws(() => parseArgs(['--nope']), /unknown flag/);
  await assert.rejects(issue({ ...base, 'ttl-hours': '0' }, { store: stub(undefined) }), /1 to 168/);
  await assert.rejects(issue({ environment: 'prod', region: 'r' }, { store: stub(undefined) }), /missing --deployment/);
  assert.equal(await liveUsed('api.example.com', async () => { throw new Error('down'); }), undefined);
});

test('output file block holds no account id, hostname or ARN', () => {
  const out = readFileSync(new URL('../../landing-zones/aws/outputs.tf', import.meta.url), 'utf8');
  const block = out.slice(out.indexOf('output "setup_code_command"'));
  assert.ok(block.length > 20);
  assert.doesNotMatch(block, /\b\d{12}\b|arn:aws|https?:\/\/|[a-z0-9-]+\.(com|net|org|io)\b/);
});

test('--install is required, so a compose operator cannot silently record terraform', async () => {
  const { install, ...noInstall } = base;
  await assert.rejects(issue(noInstall, { store: stub(undefined) }), /--install .*required/);
});

test('the digest carries install terraform and compose with --install compose', async () => {
  const { digestRecord } = await import('../../packages/installer/src/setup-code.mjs');
  const a = stub(undefined);
  await issue(base, { store: a });
  assert.equal(a.writes[0].install, 'terraform');
  assert.equal(JSON.parse(digestRecord(a.writes[0])).install, 'terraform');
  const b = stub(undefined);
  await issue({ ...base, install: 'compose' }, { store: b });
  assert.equal(JSON.parse(digestRecord(b.writes[0])).install, 'compose');
  await assert.rejects(issue({ ...base, install: 'x' }, { store: stub(undefined) }), /--install/);
  assert.equal(parseArgs(['--install', 'compose']).install, 'compose');
});

test('a missing --install tells a legacy Terraform operator to apply first (R3-F2)', async () => {
  const { install, ...noInstall } = base;
  await assert.rejects(issue(noInstall, { store: stub(undefined) }), /terraform apply first/);
});
