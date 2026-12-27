import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { ModelCatalogError, ModelStore } from './models.js';

describe('ModelStore', () => {
  it('bootstraps from seed when storage file does not exist', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'modelstore-test-'));
    const file = join(tmp, 'catalog.json');
    try {
      const seed = {
        'claude-haiku-4-5': {
          provider: 'bedrockConverse',
          id: 'us.anthropic.claude-haiku-4-5',
          price: { inputPerMTok: 0.8, outputPerMTok: 4.0 },
        },
      };

      const store = new ModelStore(file, seed);
      const offered = store.listOffered();
      assert.equal(offered.length, 1);
      assert.equal(offered[0].name, 'claude-haiku-4-5');
      assert.equal(offered[0].provider, 'bedrockConverse');
      assert.deepEqual(offered[0].price, { inputPerMTok: 0.8, outputPerMTok: 4.0 });

      // Re-load from same file without seed
      const reloaded = new ModelStore(file);
      assert.equal(reloaded.listOffered().length, 1);
      assert.equal(reloaded.getOffered('claude-haiku-4-5')?.provider, 'bedrockConverse');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps a seeded Bedrock service tier and resyncs it from the landing zone (#557)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'modelstore-test-'));
    const file = join(tmp, 'catalog.json');
    try {
      const seed = {
        'kimi-k2.5-flex': { provider: 'bedrock-converse', id: 'moonshotai.kimi-k2.5', region: 'us-east-1', serviceTier: 'flex' as const, price: { inputPerMTok: 0.3, outputPerMTok: 1.5 } },
      };
      const store = new ModelStore(file, seed);
      assert.equal(store.getOffered('kimi-k2.5-flex')?.serviceTier, 'flex');
      assert.equal(store.toEgressCatalog()['kimi-k2.5-flex'].serviceTier, 'flex');
      // A later landing zone without the tier drops it from the bootstrapped entry.
      const reloaded = new ModelStore(file, { 'kimi-k2.5-flex': { provider: 'bedrock-converse', id: 'moonshotai.kimi-k2.5', region: 'us-east-1' } });
      assert.equal(reloaded.getOffered('kimi-k2.5-flex')?.serviceTier, undefined);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stages discovered models, admits, updates pricing and retires', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'modelstore-test-'));
    const file = join(tmp, 'catalog.json');
    try {
      const store = new ModelStore(file);
      assert.equal(store.listOffered().length, 0);

      // Stage discovered
      store.stageDiscovered([
        {
          vendorId: 'openai',
          rawId: 'gpt-4o-2024-08-06',
          displayName: 'GPT-4o',
          discoveredAt: new Date().toISOString(),
          suggestedFriendlyName: 'gpt-4o',
          suggestedPrice: { inputPerMTok: 2.5, outputPerMTok: 10.0 },
        },
      ]);
      assert.equal(store.listStaged().length, 1);

      // Admit
      const admitted = store.admit({
        name: 'gpt-4o',
        provider: 'openAiCompatible',
        id: 'gpt-4o-2024-08-06',
        vendorId: 'openai',
        price: { inputPerMTok: 2.5, outputPerMTok: 10.0 },
        actor: 'dale@example.com',
      });
      assert.equal(admitted.name, 'gpt-4o');
      assert.equal(store.listOffered().length, 1);
      assert.equal(store.listStaged().length, 0); // Removed from staged on admit

      // Update pricing
      store.updatePricing('gpt-4o', { inputPerMTok: 2.0, outputPerMTok: 8.0 }, 'accountant@example.com');
      const updated = store.getOffered('gpt-4o');
      assert.deepEqual(updated?.price, { inputPerMTok: 2.0, outputPerMTok: 8.0 });
      assert.equal(updated?.updatedBy, 'accountant@example.com');

      // Convert to egress catalog
      const egressCatalog = store.toEgressCatalog();
      assert.deepEqual(egressCatalog['gpt-4o'], {
        provider: 'openAiCompatible',
        id: 'gpt-4o-2024-08-06',
        price: { inputPerMTok: 2.0, outputPerMTok: 8.0 },
      });

      // Retire
      const retired = store.retire('gpt-4o');
      assert.equal(retired, true);
      assert.equal(store.listOffered().length, 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses the same cloud model under a second name and names the entry that has it (GAP-461)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'modelstore-test-'));
    const file = join(tmp, 'catalog.json');
    try {
      const store = new ModelStore(file);
      const base = { provider: 'bedrock-converse', id: 'us.anthropic.claude-sonnet-5-5', region: 'us-east-1', price: { inputPerMTok: 2, outputPerMTok: 10 } };
      store.admit({ name: 'claude-sonnet-5-5', ...base });
      assert.throws(
        () => store.admit({ name: 'claude-sonnet-5-5-bedrock', ...base }),
        (e: unknown) => (e as { status?: number; code?: string; message: string }).status === 409 && (e as { code?: string }).code === 'model_already_admitted' && /'claude-sonnet-5-5'/.test((e as Error).message),
      );
      assert.equal(store.listOffered().length, 1);

      // Re-admitting under its own name still updates it (for example a new price).
      const updated = store.admit({ name: 'claude-sonnet-5-5', ...base, price: { inputPerMTok: 3, outputPerMTok: 15 } });
      assert.deepEqual(updated.price, { inputPerMTok: 3, outputPerMTok: 15 });
      // The same model id in another region is a different offering.
      assert.equal(store.admit({ name: 'claude-sonnet-5-5-west', ...base, region: 'us-west-2' }).name, 'claude-sonnet-5-5-west');
      assert.equal(store.listOffered().length, 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('disambiguates friendly-name collisions using raw id', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'modelstore-test-'));
    const file = join(tmp, 'catalog.json');
    try {
      const store = new ModelStore(file);
      // Admit first gpt-4o
      const m1 = store.admit({
        name: 'gpt-4o',
        provider: 'openai',
        id: 'gpt-4o',
      });
      assert.equal(m1.name, 'gpt-4o');

      // Admit second model with same friendly name but different id (e.g. gpt-4o-2024-08-06)
      const m2 = store.admit({
        name: 'gpt-4o',
        provider: 'openai',
        id: 'gpt-4o-2024-08-06',
        endpoint: 'https://custom.endpoint.com',
      });
      // Should disambiguate using raw id
      assert.equal(m2.name, 'gpt-4o-2024-08-06');
      assert.equal(m2.endpoint, 'https://custom.endpoint.com');

      assert.equal(store.listOffered().length, 2);
      assert.ok(store.getOffered('gpt-4o'));
      assert.ok(store.getOffered('gpt-4o-2024-08-06'));

      const egress = store.toEgressCatalog();
      assert.equal(egress['gpt-4o-2024-08-06'].endpoint, 'https://custom.endpoint.com');

      // Reject if both friendly name and raw id are already in use
      assert.throws(
        () =>
          store.admit({
            name: 'gpt-4o',
            provider: 'other-provider',
            id: 'gpt-4o-2024-08-06',
          }),
        /collides with existing model/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('manages, persists, and retires factory default model', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'modelstore-test-'));
    const file = join(tmp, 'catalog.json');
    try {
      const seed = {
        'claude-haiku-4-5': {
          provider: 'bedrockConverse',
          id: 'us.anthropic.claude-haiku-4-5',
        },
        'gpt-4o': {
          provider: 'openAiCompatible',
          id: 'gpt-4o',
        },
      };

      const store = new ModelStore(file, seed, 'claude-haiku-4-5');
      assert.equal(store.getDefault(), 'claude-haiku-4-5');

      // Cannot set unadmitted model as default
      assert.throws(() => store.setDefault('unknown-model'), /not in the admitted model catalog/);

      // Set gpt-4o as default
      store.setDefault('gpt-4o', 'admin@example.com');
      assert.equal(store.getDefault(), 'gpt-4o');

      // Reloads persisted default model
      const reloaded = new ModelStore(file);
      assert.equal(reloaded.getDefault(), 'gpt-4o');

      // Retiring the active default model clears it
      reloaded.retire('gpt-4o');
      assert.equal(reloaded.getDefault(), undefined);
      assert.equal(new ModelStore(file).getDefault(), undefined);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('ModelStore bootstrap keeps the provider model id, region and endpoint (GAP-174, M3)', () => {
  const SEED = {
    'claude-haiku-4-5': { provider: 'bedrock-converse', id: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', region: 'us-east-1', price: { inputPerMTok: 1, outputPerMTok: 5 } },
    'test-big': { provider: 'openai', id: 'test-big', endpoint: 'http://mock-provider:8080', price: { inputPerMTok: 15, outputPerMTok: 75 } },
  };

  it('seeds every field the gatekeeper-egress needs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'models-seed-'));
    try {
      const store = new ModelStore(join(dir, 'catalog.json'), SEED);
      const out = store.toEgressCatalog();
      assert.deepEqual(out['claude-haiku-4-5'], { provider: 'bedrock-converse', id: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', region: 'us-east-1', price: { inputPerMTok: 1, outputPerMTok: 5 } });
      assert.deepEqual(out['test-big'], { provider: 'openai', id: 'test-big', endpoint: 'http://mock-provider:8080', price: { inputPerMTok: 15, outputPerMTok: 75 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('repairs bootstrap entries an earlier seed stored without them, and leaves admitted models alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'models-resync-'));
    const file = join(dir, 'catalog.json');
    try {
      // What prod held after #178: the friendly name as the Bedrock model id, no region.
      writeFileSync(file, JSON.stringify({
        version: 3,
        defaultModel: 'claude-haiku-5-5',
        models: {
          'claude-haiku-4-5': { name: 'claude-haiku-4-5', provider: 'bedrock-converse', id: 'claude-haiku-4-5', price: { inputPerMTok: 1, outputPerMTok: 5 }, admittedAt: '2026-10-17T00:00:00Z', admittedBy: 'bootstrap' },
          'claude-haiku-5-5': { name: 'claude-haiku-5-5', provider: 'anthropic', id: 'claude-haiku-5-5', vendorId: 'anthropic', admittedAt: '2026-10-17T00:00:00Z', admittedBy: 'cloudflare:admin' },
        },
        staged: [],
      }));
      const store = new ModelStore(file, SEED);
      const out = store.toEgressCatalog();
      assert.equal(out['claude-haiku-4-5'].id, 'us.anthropic.claude-haiku-4-5-20251001-v1:0');
      assert.equal(out['claude-haiku-4-5'].region, 'us-east-1');
      assert.deepEqual(out['claude-haiku-5-5'], { provider: 'anthropic', id: 'claude-haiku-5-5' });
      assert.equal(store.getDefault(), 'claude-haiku-5-5');
      assert.equal('test-big' in out, false, 'a seed never adds models to an existing store');
      const persisted = JSON.parse(readFileSync(file, 'utf8')) as { models: Record<string, { id: string }> };
      assert.equal(persisted.models['claude-haiku-4-5'].id, 'us.anthropic.claude-haiku-4-5-20251001-v1:0', 'the repair is persisted');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('R2: the model catalog file (GAP-526)', () => {
  const price = { inputPerMTok: 1, outputPerMTok: 2 };
  const fresh = () => join(mkdtempSync(join(tmpdir(), 'catalog-')), 'models.json');
  const names = (s: ModelStore) => s.listOffered().map((m) => m.name).sort();
  const quiet = <T>(f: () => T): T => {
    const real = console.error;
    console.error = () => {};
    try {
      return f();
    } finally {
      console.error = real;
    }
  };

  it('d7.3: a save that stops at any point leaves the old catalog or the new one', async () => {
    const file = fresh();
    new ModelStore(file).admit({ name: 'kept', provider: 'openai', id: 'kept', price });
    const child = `
      import { ModelStore } from ${JSON.stringify(new URL('./models.ts', import.meta.url).href)};
      const s = new ModelStore(${JSON.stringify(file)});
      console.log('ready');
      for (let i = 0; ; i++) s.updatePricing('kept', { inputPerMTok: i, outputPerMTok: i });
    `;
    for (const after of [0, 3, 7, 13, 21, 34]) {
      const p = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', child], { stdio: ['ignore', 'pipe', 'inherit'] });
      await new Promise<void>((r) => p.stdout.once('data', () => r()));
      await new Promise((r) => setTimeout(r, after));
      p.kill('SIGKILL');
      await new Promise((r) => p.once('close', r));
      const back = new ModelStore(file);
      assert.deepEqual(names(back), ['kept']);
      assert.equal(typeof back.getOffered('kept')!.price!.inputPerMTok, 'number');
    }
  });

  it('a damaged catalog is kept, its previous copy is served, and changes are refused and undone', () => {
    const file = fresh();
    const s = new ModelStore(file);
    s.admit({ name: 'one', provider: 'openai', id: 'one', price });
    s.admit({ name: 'two', provider: 'openai', id: 'two', price });
    for (const damage of ['{"version":3,"models":{"on', 'null', '{"models":[]}', '']) {
      writeFileSync(file, damage);
      const read = quiet(() => new ModelStore(file, { seeded: { provider: 'openai' } }));
      assert.deepEqual(names(read), ['one'], 'the copy before the last save');
      assert.throws(() => read.admit({ name: 'three', provider: 'openai', id: 'three', price }), (e: ModelCatalogError) => e.status === 503 && e.code === 'model_catalog_damaged');
      assert.deepEqual(names(read), ['one'], 'a refused change is not served either');
      assert.equal(readFileSync(file, 'utf8'), damage);
    }
  });

  it('a damaged catalog with no previous copy is never replaced by the landing zone\'s list', () => {
    const file = fresh();
    writeFileSync(file, '{"version":');
    const s = quiet(() => new ModelStore(file, { seeded: { provider: 'openai' } }, 'seeded'));
    assert.deepEqual(names(s), ['seeded']);
    assert.equal(readFileSync(file, 'utf8'), '{"version":');
  });
});
