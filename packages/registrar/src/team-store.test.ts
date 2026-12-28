import { strict as assert } from 'node:assert';
import { after, describe, it } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamStore, TeamStoreError } from './team-store.js';

const root = mkdtempSync(join(tmpdir(), 'team-store-'));
after(() => rmSync(root, { recursive: true, force: true }));
const code = (want: string) => (err: unknown) => err instanceof TeamStoreError && err.code === want;

describe('RT9 the factory’s teams', () => {
  it('are kept across a restart, with one team to a channel', () => {
    const dir = mkdtempSync(join(root, 'd-'));
    const store = new TeamStore(dir);
    store.create({ id: 'east', name: 'East', members: ['user:a', 'group:claims'], channels: ['discord:1'] });
    assert.throws(() => store.create({ id: 'west', name: 'West', channels: ['discord:1'] }), code('channel_taken'));
    store.create({ id: 'west', name: 'West' });
    assert.throws(() => store.update('west', { channels: ['discord:1'] }), code('channel_taken'));
    const again = new TeamStore(dir);
    assert.deepEqual(again.list().map((t) => t.id), ['east', 'west']);
    assert.deepEqual(again.get('east')?.members, ['group:claims', 'user:a']);
    assert.equal(again.ofChannel('discord:1'), 'east');
  });

  it('a deleted team can do nothing and its id, which names its memory, is never used again', () => {
    const dir = mkdtempSync(join(root, 'd-'));
    new TeamStore(dir).create({ id: 'east', name: 'East', members: ['user:a'], channels: ['discord:1'] });
    assert.equal(new TeamStore(dir).delete('east'), true);
    const store = new TeamStore(dir);
    assert.equal(store.has('east'), false);
    assert.equal(store.ofChannel('discord:1'), undefined);
    assert.throws(() => store.create({ id: 'east', name: 'Other' }), code('team_id_used'));
    assert.throws(() => store.update('east', { name: 'x' }), code('team_not_found'));
  });

  it('refuses what is no team, and keeps the id of a file it cannot read', () => {
    const dir = mkdtempSync(join(root, 'd-'));
    writeFileSync(join(dir, 'broken.json'), '{');
    const store = new TeamStore(dir);
    assert.throws(() => store.create({ id: 'broken', name: 'x' }), code('team_id_used'));
    assert.equal(readFileSync(join(dir, 'broken.json'), 'utf8'), '{');
    for (const bad of [{ id: '../x', name: 'x' }, { id: 'A', name: 'x' }, { id: 'ok', name: '' }, { id: 'ok', name: 'x', members: ['everyone'] }, { id: 'ok', name: 'x', channels: ['mail:1'] }]) assert.throws(() => store.create(bad), code('invalid_team'), JSON.stringify(bad));
  });
});
