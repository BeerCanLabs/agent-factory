import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { SystemsStore, importFromEnv } from './systems.js';

const ACTOR = 'migration:landing-zone';
/** The old default: a seeded set of routes, as the deployment carried it in FACTORY_SYSTEMS_IMPORT. */
const OLD_DEFAULT = JSON.stringify([
  { id: 'github', kind: 'http', upstream: 'https://api.github.com', credential: { secret: '{agent}_GITHUB_TOKEN', header: 'authorization', format: 'Bearer {}' } },
  { id: 'notion', kind: 'http', upstream: 'https://api.notion.com', credential: { secret: 'NOTION_API_KEY', header: 'authorization', format: 'Bearer {}' } },
  { id: 'private-service', kind: 'http', upstream: 'https://private.example.com', credential: { secret: 'PRIVATE_TOKEN', header: 'x-api-token' } },
]);
const IDS = ['github', 'notion', 'private-service'];

describe('systems survive the empty default import (E4-S6)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'systems-migration-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const ids = (s: SystemsStore) => s.list().map((x) => x.id).sort();
  const routeIds = (s: SystemsStore) => s.activeRoutes().map((r) => r.id).sort();

  for (const empty of ['', '   ', '[]', undefined]) {
    it(`a store seeded by the old import keeps every system and route when restarted with ${JSON.stringify(empty)}`, async () => {
      const ledger = new MemoryLedger();
      const seeded = await SystemsStore.open(dir, ledger);
      assert.deepEqual((await importFromEnv(seeded, OLD_DEFAULT, ACTOR)).imported, IDS);
      const routesBefore = routeIds(seeded);
      assert.deepEqual(routesBefore, IDS);

      const restarted = await SystemsStore.open(dir, ledger);
      const result = await importFromEnv(restarted, empty, ACTOR);
      assert.deepEqual(result, { imported: [], skipped: [] });
      assert.deepEqual(ids(restarted), IDS);
      assert.deepEqual(routeIds(restarted), routesBefore);
      assert.equal(ledger.events.filter((e) => e.action === 'SYSTEM_IMPORTED').length, 3);
    });
  }

  it('a fresh store with an empty import value has an empty catalog', async () => {
    const fresh = await SystemsStore.open(dir, new MemoryLedger());
    await importFromEnv(fresh, '', ACTOR);
    assert.deepEqual(fresh.list(), []);
    assert.deepEqual(fresh.activeRoutes(), []);
  });

  it('a system an admin removed stays removed after a restart, with the old value or an empty one', async () => {
    const ledger = new MemoryLedger();
    const seeded = await SystemsStore.open(dir, ledger);
    await importFromEnv(seeded, OLD_DEFAULT, ACTOR);
    await seeded.reject('notion', undefined, 'admin', 'removed by an admin');
    assert.deepEqual(routeIds(seeded), ['github', 'private-service']);

    for (const value of ['', OLD_DEFAULT]) {
      const restarted = await SystemsStore.open(dir, ledger);
      await importFromEnv(restarted, value, ACTOR);
      assert.deepEqual(routeIds(restarted), ['github', 'private-service']);
      assert.equal(restarted.get('notion'), null);
    }
  });
});
