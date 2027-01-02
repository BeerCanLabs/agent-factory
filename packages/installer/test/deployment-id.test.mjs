import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const home = mkdtempSync(join(tmpdir(), 'fi-depid-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
process.env.PATH = '/nonexistent';
const { slugifyDeploymentId, isDeploymentId } = await import('../src/config.mjs');
const { run } = await import('../src/index.mjs');
const sink = () => { const s = new PassThrough(); s.text = ''; s.on('data', (d) => (s.text += d)); return s; };

function drive(answers) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const out = sink();
  out.on('data', (d) => { if (/: $/.test(String(d)) && answers.length) stdin.write(`${answers.shift()}\n`); });
  return { stdin, out };
}

const rest = [
  'aws',
  'starter',
  'no',
  '123456789012', 'us-east-1', 'acme',
  'example.org',
  'yes',
  'admin@example.org',
  'arn:aws:acm:us-east-1:123456789012:certificate/y',
  'continue',
];

test('slugifyDeploymentId turns human names into deployment ids', () => {
  assert.equal(slugifyDeploymentId('Demo 4'), 'demo-4');
  assert.equal(slugifyDeploymentId('My_Factory'), 'my-factory');
  assert.equal(slugifyDeploymentId('My Factory!'), 'my-factory');
  assert.equal(slugifyDeploymentId('  --Prod--  '), 'prod');
  assert.equal(slugifyDeploymentId('!!!'), '');
  assert.equal(isDeploymentId('demo-4'), true);
  assert.equal(isDeploymentId(''), false);
  assert.equal(isDeploymentId('a'), false);
});

test('prompt #1 slugifies a human installation name and notes the slug', async () => {
  const { stdin, out } = drive(['Demo 4', ...rest]);
  await assert.rejects(run(['install', '--skip-first-admin'], { stdout: out, stdin }), /not installed|dns/i);
  assert.match(out.text, /Using installation name "demo-4"/);
  assert.doesNotMatch(out.text, /deployment record invalid/);
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'demo-4.json'), 'utf8'));
  assert.equal(rec.deployment_id, 'demo-4');
  assert.equal(rec.environment, 'demo-4');
});

test('prompt #1 slugifies underscores in the installation name', async () => {
  const { stdin, out } = drive(['My_Factory', ...rest]);
  await assert.rejects(run(['install', '--skip-first-admin'], { stdout: out, stdin }), /not installed|dns/i);
  assert.match(out.text, /Using installation name "my-factory"/);
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'my-factory.json'), 'utf8'));
  assert.equal(rec.deployment_id, 'my-factory');
  assert.equal(rec.environment, 'my-factory');
});

test('prompt #1 re-prompts immediately when the slug is empty or symbol-only', async () => {
  const { stdin, out } = drive(['!!!', '!!!', 'prod', ...rest]);
  await assert.rejects(run(['install', '--skip-first-admin'], { stdout: out, stdin }), /not installed|dns/i);
  const prompts = out.text.split('Name for this installation').length - 1;
  assert.ok(prompts >= 3, `expected re-prompt at step 1, saw ${prompts} name prompts`);
  assert.match(out.text, /Use a short name with letters or digits/);
  assert.doesNotMatch(out.text, /deployment record invalid/);
  assert.equal(existsSync(join(home, 'config', 'deployments', 'prod.json')), true);
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'prod.json'), 'utf8'));
  assert.equal(rec.deployment_id, 'prod');
  assert.equal(rec.environment, 'prod');
});
