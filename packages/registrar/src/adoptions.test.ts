// TSK-157 (§6.14 SK3, SK6, SK7): adoption requests, rejections and revocations kept apart from the configuration, and
// the two queries: which agents use a skill, which skills an agent uses.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdoptionStore, adopters, skillsOf } from './adoptions.js';
import { FileConfigBackend, VersionedConfigStore, type ConfigContent } from './config-store.js';

const SHA = 'a'.repeat(40);
const meta = { updatedBy: 'admin', reason: 'test' };
const tmp = () => mkdtempSync(join(tmpdir(), 'registrar-adoptions-'));
const content = (agentId: string, skills: ConfigContent['skills'] = []): ConfigContent => ({ agentId, source: { repo: `https://github.com/x/${agentId}`, commit: SHA }, skills, policy: null });
const prov = (id: string, version: string, auto = false) => ({
  id,
  version,
  requestedBy: 'token:ops',
  requestedAt: '2026-10-10T01:00:00.000Z',
  approvedBy: 'cloudflare:dale@example.com',
  approvedAt: '2026-10-10T02:00:00.000Z',
  ...(auto ? { auto: true as const } : {}),
});

describe('adoption store', () => {
  it('records a request, writes <agent>/<skill>.json and reloads it', () => {
    const dir = tmp();
    try {
      const store = new AdoptionStore(dir);
      const r = store.request({ agentId: 'higgins', skillId: 'tavily-search', version: '0.1.0', requestedBy: 'token:ops', reason: 'search', accessAdded: { routes: ['tavily'], models: [], credentials: [], connections: [] } }, new Date('2026-10-10T01:00:00Z'));
      assert.deepEqual([r.state, r.requestedAt], ['requested', '2026-10-10T01:00:00.000Z']);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'higgins', 'tavily-search.json'), 'utf8')), r);
      assert.deepEqual(new AdoptionStore(dir).get('higgins', 'tavily-search'), r);
      assert.equal(store.get('higgins', 'print'), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses ids that cannot name a file', () => {
    const store = new AdoptionStore();
    assert.throws(() => store.request({ agentId: '../x', skillId: 'print', version: '1.0.0', requestedBy: 'a' }), /cannot name an adoption/);
    assert.throws(() => store.request({ agentId: 'ada', skillId: 'Bad Skill', version: '1.0.0', requestedBy: 'a' }), /cannot name an adoption/);
  });

  it('rejects only a pending request, and a newer request replaces a rejection', () => {
    const store = new AdoptionStore();
    assert.equal(store.reject('ada', 'print', 'admin'), undefined);
    store.request({ agentId: 'ada', skillId: 'print', version: '1.0.0', requestedBy: 'a' });
    const rej = store.reject('ada', 'print', 'admin', 'no', new Date('2026-10-10T03:00:00Z'))!;
    assert.deepEqual([rej.state, rej.decidedBy, rej.decisionReason], ['rejected', 'admin', 'no']);
    assert.equal(store.reject('ada', 'print', 'admin'), undefined);
    assert.equal(store.request({ agentId: 'ada', skillId: 'print', version: '1.1.0', requestedBy: 'a' }).state, 'requested');
    assert.equal(store.get('ada', 'print')!.version, '1.1.0');
  });

  it('a revoked adoption blocks automatic adoption until a new request replaces it (SK6)', () => {
    const dir = tmp();
    try {
      const store = new AdoptionStore(dir);
      assert.equal(store.blocksAutoAdopt('higgins', 'print'), false);
      store.revoke('higgins', 'print', '0.1.1', 'cloudflare:dale@example.com', 'wrong printer');
      assert.equal(store.blocksAutoAdopt('higgins', 'print'), true);
      assert.equal(new AdoptionStore(dir).blocksAutoAdopt('higgins', 'print'), true, 'survives a restart');
      store.request({ agentId: 'higgins', skillId: 'print', version: '0.2.0', requestedBy: 'cloudflare:dale@example.com' });
      assert.equal(store.blocksAutoAdopt('higgins', 'print'), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears a record and its file, and says whether there was one', () => {
    const dir = tmp();
    try {
      const store = new AdoptionStore(dir);
      store.request({ agentId: 'ada', skillId: 'print', version: '1.0.0', requestedBy: 'a' });
      assert.equal(store.clear('ada', 'print'), true);
      assert.equal(existsSync(join(dir, 'ada', 'print.json')), false);
      assert.equal(store.get('ada', 'print'), undefined);
      assert.equal(store.clear('ada', 'print'), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips a record whose file name does not match, and reports it', () => {
    const dir = tmp();
    try {
      mkdirSync(join(dir, 'ada'));
      writeFileSync(join(dir, 'ada', 'print.json'), JSON.stringify({ agentId: 'ada', skillId: 'other', version: '1.0.0', state: 'requested', requestedBy: 'a', requestedAt: 'x' }));
      writeFileSync(join(dir, 'ada', 'broken.json'), '{');
      const warned: string[] = [];
      const store = new AdoptionStore(dir, (m) => warned.push(m));
      assert.deepEqual(store.forAgent('ada'), []);
      assert.equal(warned.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R2 a record with an unknown state or a missing field decides nothing, and keeps the skill from being adopted by itself', () => {
    const dir = tmp();
    try {
      mkdirSync(join(dir, 'ada'));
      const ok = { agentId: 'ada', version: '1.0.0', requestedBy: 'a', requestedAt: 'x' };
      writeFileSync(join(dir, 'ada', 'print.json'), JSON.stringify({ ...ok, skillId: 'print', state: 'approvd' }));
      writeFileSync(join(dir, 'ada', 'notes.json'), JSON.stringify({ ...ok, skillId: 'notes', state: 'revoked', requestedBy: '' }));
      writeFileSync(join(dir, 'ada', 'fine.json'), JSON.stringify({ ...ok, skillId: 'fine', state: 'revoked' }));
      const warned: string[] = [];
      const store = new AdoptionStore(dir, (m) => warned.push(m));
      assert.deepEqual(store.forAgent('ada').map((r) => r.skillId), ['fine']);
      assert.equal(store.blocksAutoAdopt('ada', 'print'), true, 'it may have been a revocation');
      assert.equal(warned.length, 2);
      assert.throws(() => store.request({ agentId: 'ada', skillId: 'print', version: '1.0.0', requestedBy: 'a' }), /changes are refused/);
      assert.match(readFileSync(join(dir, 'ada', 'print.json'), 'utf8'), /approvd/, 'the file is kept');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('which agents use a skill, and which skills an agent uses (SK7)', () => {
  async function fixture() {
    const dir = tmp();
    const configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    const adoptions = new AdoptionStore(join(dir, 'adoptions'));
    return { dir, configs, adoptions };
  }

  it('lists approved adopters from configurations and pending requests, narrowed by version, sorted by agent', async () => {
    const { dir, configs, adoptions } = await fixture();
    try {
      await configs.put(content('higgins', [{ id: 'tavily-search', version: '0.1.0' }, { id: 'print', version: '0.1.1' }]), { ...meta, skillAdoptions: [prov('tavily-search', '0.1.0'), prov('print', '0.1.1', true)] });
      await configs.put(content('donna', [{ id: 'tavily-search', version: '0.1.0' }]), meta);
      await configs.put(content('castle'), meta);
      adoptions.request({ agentId: 'castle', skillId: 'tavily-search', version: '0.1.0', requestedBy: 'token:ops' }, new Date('2026-10-10T04:00:00Z'));
      adoptions.request({ agentId: 'nick', skillId: 'tavily-search', version: '0.2.0', requestedBy: 'token:ops' });
      adoptions.reject('nick', 'tavily-search', 'admin');

      const all = adopters(configs, adoptions, 'tavily-search');
      assert.deepEqual(all.map((a) => [a.agentId, a.version, a.state]), [['castle', '0.1.0', 'requested'], ['donna', '0.1.0', 'approved'], ['higgins', '0.1.0', 'approved']]);
      assert.deepEqual(all[2], { agentId: 'higgins', version: '0.1.0', state: 'approved', requestedBy: 'token:ops', approvedBy: 'cloudflare:dale@example.com', since: '2026-10-10T02:00:00.000Z' });
      assert.deepEqual(all[1], { agentId: 'donna', version: '0.1.0', state: 'approved' }, 'adopted before provenance was recorded');
      assert.deepEqual(adopters(configs, adoptions, 'tavily-search', '0.2.0'), []);
      assert.equal(adopters(configs, adoptions, 'print')[0].auto, true);
      assert.deepEqual(adopters(configs, adoptions, 'nobody'), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists an agent’s adopted skills, pending requests and revocations', async () => {
    const { dir, configs, adoptions } = await fixture();
    try {
      await configs.put(content('higgins', [{ id: 'print', version: '0.1.1' }]), { ...meta, skillAdoptions: [prov('print', '0.1.1', true)] });
      adoptions.request({ agentId: 'higgins', skillId: 'tavily-search', version: '0.1.0', requestedBy: 'token:ops' });
      adoptions.revoke('higgins', 'discord-progress', '0.1.1', 'admin');
      adoptions.request({ agentId: 'higgins', skillId: 'factory-schedules', version: '0.1.1', requestedBy: 'token:ops' });
      adoptions.reject('higgins', 'factory-schedules', 'admin');

      const s = skillsOf(configs, adoptions, 'higgins');
      assert.deepEqual(s.adopted, [{ id: 'print', version: '0.1.1', requestedBy: 'token:ops', approvedBy: 'cloudflare:dale@example.com', approvedAt: '2026-10-10T02:00:00.000Z', auto: true }]);
      assert.deepEqual(s.requests.map((r) => r.skillId), ['tavily-search']);
      assert.deepEqual(s.revoked.map((r) => r.skillId), ['discord-progress']);
      assert.deepEqual(skillsOf(configs, adoptions, 'unknown'), { adopted: [], requests: [], revoked: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('S23 (#369) propagates default holds and enforces monotonic stricter-only overrides', async () => {
    const { defaultSkillActionHolds, effectiveSkillHolds, validateSkillHoldOverrides } = await import('./index.js');
    const manifest = {
      actions: [
        { id: 'send_email', route: 'google-gmail', method: 'POST' as const, path: '/messages/send', hold: true },
        { id: 'search_mail', route: 'google-gmail', method: 'GET' as const, path: '/messages', hold: false },
      ],
    };

    assert.deepEqual(defaultSkillActionHolds(manifest), { send_email: true, search_mail: false });
    assert.deepEqual(effectiveSkillHolds(manifest), { send_email: true, search_mail: false });

    // AC1: loosening send_email (hold: true -> false) is rejected with 422
    const loosened = validateSkillHoldOverrides(manifest, { send_email: false });
    assert.equal(loosened.ok, false);
    if (!loosened.ok) {
      assert.equal(loosened.status, 422);
      assert.equal(loosened.error, 'hold_loosening_forbidden');
      assert.equal(loosened.action, 'send_email');
    }

    // AC1: tightening search_mail (hold: false -> true) succeeds
    const tightened = validateSkillHoldOverrides(manifest, { search_mail: true });
    assert.equal(tightened.ok, true);
    if (tightened.ok) {
      assert.deepEqual(tightened.holds, { send_email: true, search_mail: true });
      assert.deepEqual(tightened.overrides, { search_mail: true });
    }

    // Unknown action is 422; malformed payload is 400
    const unknownAct = validateSkillHoldOverrides(manifest, { delete_all: true });
    assert.equal(unknownAct.ok, false);
    if (!unknownAct.ok) assert.equal(unknownAct.status, 422);

    const nonBool = validateSkillHoldOverrides(manifest, { search_mail: 'yes' });
    assert.equal(nonBool.ok, false);
    if (!nonBool.ok) assert.equal(nonBool.status, 400);

    // Prototype keys cannot pollute or bypass unknown action validation
    const protoAttempt = validateSkillHoldOverrides(manifest, JSON.parse('{"__proto__": false}'));
    assert.equal(protoAttempt.ok, false);
    if (!protoAttempt.ok) assert.equal(protoAttempt.status, 422);

    // Version upgrade: if a newer version sets hold: true on search_mail, effectiveSkillHolds enforces true even if stored had false
    const upgradedManifest = {
      actions: [
        { id: 'send_email', route: 'google-gmail', method: 'POST' as const, path: '/messages/send', hold: true },
        { id: 'search_mail', route: 'google-gmail', method: 'GET' as const, path: '/messages', hold: true },
      ],
    };
    assert.deepEqual(effectiveSkillHolds(upgradedManifest, { send_email: false, search_mail: false }), {
      send_email: true,
      search_mail: true,
    });

    // F3: AdoptionStore.updateHolds updates holds on a pending request while preserving requestedBy and requestedAt
    const dir = tmp();
    try {
      const store = new AdoptionStore(dir);
      const t0 = new Date('2026-11-02T01:02:03.000Z');
      store.request(
        {
          agentId: 'castle',
          skillId: 'tavily-search',
          version: '1.0.0',
          requestedBy: 'cloudflare:owner@bcl.test',
          reason: 'initial request',
          holds: { send_email: true, search_mail: false },
        },
        t0,
      );
      const updated = store.updateHolds('castle', 'tavily-search', { send_email: true, search_mail: true }, 'tightened by admin');
      assert.ok(updated);
      assert.equal(updated.requestedBy, 'cloudflare:owner@bcl.test');
      assert.equal(updated.requestedAt, t0.toISOString());
      assert.equal(updated.reason, 'tightened by admin');
      assert.deepEqual(updated.holds, { send_email: true, search_mail: true });

      // Reload from disk and verify provenance and holds persisted
      const reloaded = new AdoptionStore(dir).get('castle', 'tavily-search');
      assert.equal(reloaded?.requestedBy, 'cloudflare:owner@bcl.test');
      assert.equal(reloaded?.requestedAt, t0.toISOString());
      assert.deepEqual(reloaded?.holds, { send_email: true, search_mail: true });

      // Rejected/missing records return undefined, and reject strips holds (F2)
      const rejected = store.reject('castle', 'tavily-search', 'token:admin');
      assert.ok(rejected);
      assert.equal(rejected.state, 'rejected');
      assert.equal(rejected.holds, undefined);
      const reloadedRejected = new AdoptionStore(dir).get('castle', 'tavily-search');
      assert.equal(reloadedRejected?.state, 'rejected');
      assert.equal(reloadedRejected?.holds, undefined);
      assert.equal(store.updateHolds('castle', 'tavily-search', { send_email: true, search_mail: false }), undefined);
      assert.equal(store.updateHolds('castle', 'print', { send_email: true }), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('redeploy choice on an adoption request (#519)', () => {
  it('stores the flag, reloads it, keeps it when holds change, and shows it to the approver', async () => {
    const dir = tmp();
    try {
      const store = new AdoptionStore(dir);
      const saved = store.request({ agentId: 'higgins', skillId: 'tavily-search', version: '0.1.0', requestedBy: 'token:ops', redeploy: false }, new Date('2026-10-10T01:00:00Z'));
      assert.equal(saved.redeploy, false);
      assert.equal(new AdoptionStore(dir).get('higgins', 'tavily-search')!.redeploy, false);
      const held = store.updateHolds('higgins', 'tavily-search', { search: true });
      assert.equal(held?.redeploy, false);
      assert.equal(new AdoptionStore(dir).get('higgins', 'tavily-search')!.redeploy, false);
      assert.equal(store.request({ agentId: 'donna', skillId: 'print', version: '1.0.0', requestedBy: 'a' }).redeploy, undefined);

      const configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
      const listed = adopters(configs, store, 'tavily-search');
      assert.deepEqual(listed.map((a) => [a.agentId, a.state, a.redeploy]), [['higgins', 'requested', false]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips a record whose redeploy flag is not a boolean', () => {
    const dir = tmp();
    try {
      mkdirSync(join(dir, 'ada'), { recursive: true });
      writeFileSync(join(dir, 'ada', 'print.json'), JSON.stringify({
        agentId: 'ada', skillId: 'print', version: '1.0.0', state: 'requested', requestedBy: 'a', requestedAt: '2026-10-10T01:00:00.000Z', redeploy: 'yes',
      }));
      const warned: string[] = [];
      const store = new AdoptionStore(dir, (message, err) => warned.push(`${message} ${err instanceof Error ? err.message : String(err)}`));
      assert.equal(store.get('ada', 'print'), undefined);
      assert.match(warned.join('\n'), /invalid redeploy/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
