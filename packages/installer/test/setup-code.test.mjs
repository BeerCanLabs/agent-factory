import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

const sc = await import('../src/setup-code.mjs');
const fa = await import('../src/first-admin.mjs');

const NOW = Date.parse('2026-12-10T00:00:00Z');
const awsRec = () => ({ deployment_id: 'acme-prod', cloud: 'aws', environment: 'prod', aws: { account_id: '123456789012', region: 'us-east-1', profile: 'acme' }, network: {}, identity: { admin_emails: ['admin@acme.test'] } });

test('setup code: 4 groups of 5 Crockford characters, 24 h by default, digest over the normalized code', () => {
  const m = sc.mintSetupCode({ now: NOW });
  assert.match(m.code, /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
  assert.equal(Date.parse(m.expiresAt) - NOW, 24 * 3_600_000);
  assert.equal(m.sha256, createHash('sha256').update(m.code.replace(/-/g, '')).digest('hex'));
  assert.notEqual(sc.mintSetupCode({ now: NOW }).code, m.code);
  // Case, spaces, hyphens and the Crockford look-alikes do not matter.
  const loose = m.code.toLowerCase().replace(/-/g, ' ').replace(/1/g, 'l').replace(/0/g, 'o');
  assert.equal(sc.setupCodeSha256(loose), m.sha256);
  assert.equal(sc.normalizeSetupCode('short'), undefined);
  assert.equal(sc.normalizeSetupCode('UUUUU-UUUUU-UUUUU-UUUUU'), undefined);
  const rec = JSON.parse(sc.digestRecord(m));
  assert.deepEqual(Object.keys(rec).sort(), ['expiresAt', 'issueId', 'issuedAt', 'sha256', 'v']);
  assert.equal(JSON.stringify(rec).includes(m.code.replace(/-/g, '')), false);
});

test('setup code TTL: identity.setup_code_ttl_hours from 1 to 168, default 24', () => {
  assert.equal(sc.setupCodeTtlHours({}), 24);
  assert.equal(sc.setupCodeTtlHours({ identity: { setup_code_ttl_hours: 72 } }), 72);
  assert.throws(() => sc.setupCodeTtlHours({ identity: { setup_code_ttl_hours: 0 } }), /1 to 168/);
  assert.throws(() => sc.setupCodeTtlHours({ identity: { setup_code_ttl_hours: 169 } }), /1 to 168/);
  assert.throws(() => sc.setupCodeTtlHours({ identity: { setup_code_ttl_hours: 1.5 } }), /whole number/);
});

test('writeSetupCode (AWS): digest first, then the code; values only through a removed 0600 file, never argv', () => {
  const m = sc.mintSetupCode({ now: NOW });
  const calls = [];
  const runImpl = (cmd, args) => {
    const f = args.find((a) => a.startsWith('file://'));
    const content = f ? readFileSync(f.slice(7), 'utf8') : undefined;
    calls.push({ cmd, args, content, file: f?.slice(7) });
    if (args[1] === 'describe-secret') return { code: 254, out: '', err: 'An error occurred (ResourceNotFoundException)' };
    return { code: 0, out: '{"ARN":"arn:x"}', err: '' };
  };
  sc.writeSetupCode(awsRec(), m, { runImpl });
  const writes = calls.filter((c) => c.args[1] === 'create-secret');
  assert.deepEqual(writes.map((c) => JSON.parse(c.content).Name), ['factory/prod/SETUP_CODE_DIGEST', 'factory/prod/SETUP_CODE']);
  assert.equal(JSON.parse(writes[1].content).SecretString, m.code);
  assert.equal(JSON.parse(JSON.parse(writes[0].content).SecretString).sha256, m.sha256);
  for (const c of calls) {
    assert.equal(c.args.join(' ').includes(m.code), false, 'the code never appears in argv');
    if (c.file) assert.equal(existsSync(c.file), false, 'the temp file is removed');
  }
});

test('writeSetupCode (AWS) on reissue overwrites the existing secrets with put-secret-value', () => {
  const m = sc.mintSetupCode({ now: NOW });
  const ops = [];
  sc.writeSetupCode(awsRec(), m, { runImpl: (cmd, args) => { ops.push(args[1]); return args[1] === 'describe-secret' ? { code: 0, out: '{"ARN":"arn:x"}', err: '' } : { code: 0, out: '{}', err: '' }; } });
  assert.deepEqual(ops, ['describe-secret', 'put-secret-value', 'describe-secret', 'put-secret-value']);
});

test('writeSetupCode (GCP): gcloud secrets with the deployment prefix, values from a file', () => {
  const m = sc.mintSetupCode({ now: NOW });
  const calls = [];
  const rec = { deployment_id: 'g', cloud: 'gcp', environment: 'rehearsal', gcp: { project_id: 'proj' } };
  sc.writeSetupCode(rec, m, { runImpl: (cmd, args) => { const f = args.find((a) => a.startsWith('--data-file=')); calls.push({ args, content: f ? readFileSync(f.slice(12), 'utf8') : undefined }); return { code: args[1] === 'describe' ? 1 : 0, out: '', err: '' }; } });
  const adds = calls.filter((c) => c.args[1] === 'versions');
  assert.deepEqual(adds.map((c) => c.args[3]), ['factory-rehearsal-SETUP_CODE_DIGEST', 'factory-rehearsal-SETUP_CODE']);
  assert.equal(adds[1].content, m.code);
  for (const c of calls) assert.equal(c.args.join(' ').includes(m.code), false);
});

test('the installer prints only the command that reads the code', () => {
  const c = sc.setupCodeReadCommands(awsRec());
  assert.equal(c.factory, 'factory setup code --deployment acme-prod');
  assert.equal(c.cloud, 'aws secretsmanager get-secret-value --secret-id factory/prod/SETUP_CODE --query SecretString --output text --profile acme --region us-east-1');
  assert.match(sc.setupCodeReadCommands({ deployment_id: 'g', cloud: 'gcp', environment: 'prod', gcp: { project_id: 'p' } }).cloud, /gcloud secrets versions access latest --secret=factory-prod-SETUP_CODE --project=p/);
});

test('a setup code minted for the secret store adds no Terraform variables (reissue needs no redeploy)', () => {
  const rec = awsRec();
  const m = sc.mintSetupCode({ now: Date.now() });
  fa.recordMinted(rec, m, { via: 'secret' });
  sc.recordSetupCode(rec, m);
  assert.equal(rec.identity.first_admin.via, 'secret');
  assert.deepEqual(fa.bootstrapTfvars(rec), {});
  assert.deepEqual(Object.keys(rec.identity.setup_code).sort(), ['expires_at', 'issue_id', 'issued_at']);
  assert.equal(JSON.stringify(rec).includes(m.code), false);
});

test('#942: a setup code needs no admin email or provider up front; status points at the console setup page', async () => {
  const rec = { deployment_id: 'acme-prod', network: { api_hostname: 'api.acme.test', auth_hostname: 'auth.acme.test', console_hostname: 'factory.acme.test', egress_mode: 'dual_homed' }, identity: {} };
  assert.equal(fa.needsSetupCode(rec), true);
  assert.equal(fa.needsSetupCode(rec, { skip: true }), false);
  assert.equal(fa.setupPageUrl(rec), 'https://factory.acme.test/');
  const minted = sc.mintSetupCode({ now: Date.now() });
  fa.recordMinted(rec, minted, { via: 'secret' });
  const lines = await fa.statusLines(rec, { fetchImpl: async () => ({ status: 200 }) });
  const detail = lines.find((l) => l.name === 'first admin').detail;
  assert.match(detail, /setup code issued, setup not finished; open https:\/\/factory\.acme\.test\//);
  assert.ok(!detail.includes(minted.code));
  fa.recordDone(rec, { outcome: 'console' });
  assert.equal(fa.needsSetupCode(rec), false);
  assert.match((await fa.statusLines(rec, { fetchImpl: async () => ({ status: 200 }) })).find((l) => l.name === 'first admin').detail, /set up in the console/);
});

test('installer-minted codes record install installer in the digest (R3-F1)', () => {
  const m = sc.mintInstallerCode({ now: NOW });
  assert.equal(m.install, 'installer');
  assert.equal(JSON.parse(sc.digestRecord(m)).install, 'installer');
  assert.equal(m.expiresAt, sc.mintSetupCode({ now: NOW }).expiresAt);
});
