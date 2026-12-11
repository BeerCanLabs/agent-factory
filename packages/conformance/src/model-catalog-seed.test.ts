// A new factory install ships with no starter or pre-admitted models: the model catalog starts empty and the admin
// sets up providers and models on first login (epic #1002). An operator may still pass a catalog explicitly.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { read, repoRoot } from './support.js';

function variableBlock(tf: string, name: string): string {
  const start = tf.indexOf(`variable "${name}"`);
  assert.ok(start >= 0, `variable "${name}" not found`);
  const next = tf.indexOf('\nvariable ', start + 20);
  return tf.slice(start, next < 0 ? undefined : next);
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

describe('a default install has no seeded models', () => {
  it('the AWS landing zone model_catalog default is empty', () => {
    const block = variableBlock(read('landing-zones/aws/variables.tf'), 'model_catalog');
    assert.match(block, /^\s*default\s*=\s*\{\s*\}\s*$/m, 'AWS model_catalog must default to {}');
  });

  it('the GCP landing zone model_catalog default is empty', () => {
    const block = variableBlock(read('landing-zones/gcp/variables.tf'), 'model_catalog');
    const raw = block.match(/default\s*=\s*"((?:\\.|[^"\\])*)"/)?.[1];
    assert.ok(raw !== undefined, 'GCP model_catalog default string not found');
    assert.deepEqual(JSON.parse(raw.replace(/\\"/g, '"')), {});
  });

  it('no landing zone default_model seed is set', () => {
    for (const f of ['landing-zones/aws/variables.tf', 'landing-zones/gcp/variables.tf']) {
      const block = variableBlock(read(f), 'default_model');
      assert.match(block, /^\s*default\s*=\s*""\s*$/m, `${f}: default_model must default to empty`);
    }
  });

  it('no landing zone example tfvars seeds a model catalog', () => {
    const files = walk(join(repoRoot, 'landing-zones')).filter((f) => /\.tfvars(\.example|\.json)?$/.test(f));
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      const m = text.match(/"?model_catalog"?\s*[:=]\s*(\{[\s\S]*?\}|"(?:\\.|[^"\\])*")/);
      if (!m) continue;
      const body = m[1].startsWith('"') ? JSON.parse(JSON.parse(m[1])) : m[1];
      const empty = typeof body === 'string' ? Object.keys(body).length === 0 : body.replace(/\s/g, '') === '{}';
      assert.ok(empty, `${relative(repoRoot, f)} seeds model_catalog`);
    }
  });

  it('the installer never writes a model catalog into a deployment record', () => {
    const files = [...walk(join(repoRoot, 'packages/installer')), ...walk(join(repoRoot, 'landing-zones/gcp/installer'))]
      .filter((f) => /\.(mjs|js|ts|json)$/.test(f) && !/\.test\./.test(f));
    for (const f of files) {
      assert.ok(!/model_catalog|FACTORY_MODEL_CATALOG/.test(readFileSync(f, 'utf8')), `${relative(repoRoot, f)} sets a model catalog`);
    }
  });
});
