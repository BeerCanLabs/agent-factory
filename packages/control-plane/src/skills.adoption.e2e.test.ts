// TSK-158 (DESIGN_AUTHORITY.md §6.14 SK1, SK3, SK6, SK7): adoption is a configuration change with its own approval; a
// private skill adopts for its owner when a version is approved and is visible to no one else; removal and retirement.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { VersionedConfigStore, type ConfigBackend, type ConfigRecord } from '@beercanlabs/factory-registrar';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { adoptionStore, loadSkills, recordSkillChecks, skillRegistry } from './skills.js';
import { buildSkillsFor } from './apply.js';

const ADMIN = 'adoption-admin-token';
const HIGGINS_OWNER = 'adoption-higgins-owner-token';
const DONNA_OWNER = 'adoption-donna-owner-token';
const STRANGER = 'adoption-stranger-token';
const REPO = 'https://github.com/BeerCanLabs/skill-x';
const SHA = 'a'.repeat(40);

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

const memoryBackend = (): ConfigBackend => {
  const records: ConfigRecord[] = [];
  // A slow write, so two changes to one agent genuinely overlap unless the control plane serializes them.
  const write = async (r: ConfigRecord) => {
    await new Promise((done) => setTimeout(done, 40));
    records.push(r);
  };
  return { description: 'memory', loadAll: async () => records, write, remove: async () => {} };
};

const publicManifest = (id: string, version: string, routes = ['tavily']) => ({
  id,
  version,
  name: id,
  description: `The ${id} skill.`,
  language: 'python',
  entry: id.replace(/-/g, '_'),
  requires: { routes },
});

const privateManifest = (id: string, version: string, owner: string, extra: Record<string, unknown> = {}) => ({
  ...publicManifest(id, version, ['print']),
  visibility: 'private',
  owner,
  actions: [{ id: 'print-page', route: 'print', method: 'POST', path: '/jobs', hold: true }],
  ...extra,
});

describe('adoption: request, approve, remove, retire, and private skills (TSK-158)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let dataDir: string;
  let state: FactoryState;
  let ledger: MemoryLedger;

  const call = async (path: string, method = 'GET', token?: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const actions = (name: string) => ledger.query().filter((e) => e.action === name);
  const skillsOf = (agent: string) => (state.configs!.current(agent)?.skills ?? []).map((s) => `${s.id}@${s.version}`);

  /** Registers a version, passes its checks and approves it as the admin. */
  async function publish(manifest: Record<string, unknown>, token = ADMIN) {
    const reg = await call('/api/v1/registry/skills', 'POST', token, { repo: REPO, path: '.', commit: SHA, manifest });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    recordSkillChecks(state, manifest.id as string, manifest.version as string, { passed: true });
    const approved = await call(`/api/v1/registry/skills/${manifest.id}/versions/${manifest.version}/approve`, 'POST', ADMIN, {});
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    return approved.body;
  }

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cp-adoption-'));
    ledger = new MemoryLedger();
    state = {
      agents: new Map(),
      registryDir: join(dataDir, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'higgins-owner', token: HIGGINS_OWNER, roles: ['viewer'] },
        { name: 'donna-owner', token: DONNA_OWNER, roles: ['viewer'] },
        { name: 'stranger', token: STRANGER, roles: ['viewer'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      gatekeeperEgressHeldSecrets: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      callbacks: { allowHosts: [] } as unknown as FactoryState['callbacks'],
      runTokens: { issue: async () => '', verify: async () => undefined } as unknown as FactoryState['runTokens'],
      secretValues: new Set(),
    } as FactoryState;
    for (const id of ['higgins', 'donna']) {
      state.agents.set(id, { id, name: id, role: 'Agent', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [], dir: `/agents/${id}` } as never);
    }
    state.configs = await VersionedConfigStore.open(memoryBackend());
    await state.configs.put({ agentId: 'higgins', source: {}, skills: [], policy: null, owners: ['token:higgins-owner'] }, { updatedBy: 'test', reason: 'owners' });
    await state.configs.put({ agentId: 'donna', source: {}, skills: [], policy: null, owners: ['token:donna-owner'] }, { updatedBy: 'test', reason: 'owners' });
    loadSkills(state, join(dataDir, 'skills'));
    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  after(() => {
    cp.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  describe('registering a private skill (SK1)', () => {
    it('refuses an unknown owner agent and a registrant who is neither an admin nor that agent’s owner', async () => {
      const unknown = await call('/api/v1/registry/skills', 'POST', ADMIN, { repo: REPO, path: '.', commit: SHA, manifest: privateManifest('print', '0.1.0', 'ghost') });
      assert.equal(unknown.status, 422);
      assert.ok(unknown.body.reasons.some((r: string) => /agent ghost is not registered/.test(r)), JSON.stringify(unknown.body));
      // A8: stranger holds viewer and owns no agents, so skills.register is forbidden (403)
      const strangerRefused = await call('/api/v1/registry/skills', 'POST', STRANGER, { repo: REPO, path: '.', commit: SHA, manifest: privateManifest('print', '0.1.0', 'higgins') });
      assert.equal(strangerRefused.status, 403);
      // Donna's owner holds skills.register (owns donna), but is not an owner of higgins (422)
      const donnaOwnerRefused = await call('/api/v1/registry/skills', 'POST', DONNA_OWNER, { repo: REPO, path: '.', commit: SHA, manifest: privateManifest('print', '0.1.0', 'higgins') });
      assert.equal(donnaOwnerRefused.status, 422);
      assert.ok(donnaOwnerRefused.body.reasons.some((r: string) => /only an admin or an owner of higgins/.test(r)), JSON.stringify(donnaOwnerRefused.body));
    });

    it('accepts the owner of the named agent', async () => {
      const reg = await call('/api/v1/registry/skills', 'POST', HIGGINS_OWNER, { repo: REPO, path: '.', commit: SHA, manifest: privateManifest('print', '0.1.0', 'higgins') });
      assert.equal(reg.status, 201, JSON.stringify(reg.body));
      assert.equal(reg.body.manifest.visibility, 'private');
      assert.equal(reg.body.registeredBy, 'token:higgins-owner');
    });
  });

  describe('a private skill adopts for its owner when a version is approved (SK3)', () => {
    it('approving the version adopts it for higgins only, with the admin as approver, and ledgers it as automatic', async () => {
      recordSkillChecks(state, 'print', '0.1.0', { passed: true });
      const approved = await call('/api/v1/registry/skills/print/versions/0.1.0/approve', 'POST', ADMIN, {});
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      assert.deepEqual(approved.body.adopted, ['higgins']);
      assert.deepEqual(skillsOf('higgins'), ['print@0.1.0']);
      assert.deepEqual(skillsOf('donna'), []);
      const record = state.configs!.current('higgins')!;
      assert.deepEqual(record.skillAdoptions, [{ id: 'print', version: '0.1.0', requestedBy: 'token:higgins-owner', requestedAt: record.skillAdoptions![0].requestedAt, approvedBy: 'token:admin', approvedAt: record.skillAdoptions![0].approvedAt, auto: true }]);
      const row = actions('SKILL_ADOPTED_PRIVATE').at(-1)!;
      assert.deepEqual([row.agentId, row.actor, row.requestId], ['higgins', 'token:admin', 'skill:print@0.1.0']);
      assert.ok(actions('CONFIG_VERSIONED').some((e) => e.agentId === 'higgins' && e.requestId === `config:higgins:v${record.version}`));
    });

    it('is visible to admins and higgins’s owner, and does not exist for anyone else', async () => {
      for (const token of [ADMIN, HIGGINS_OWNER]) {
        const list = await call('/api/v1/skills', 'GET', token);
        assert.deepEqual(list.body.map((s: { id: string }) => s.id), ['print'], token);
        assert.equal(list.body[0].visibility, 'private');
        assert.equal(list.body[0].owner, 'higgins');
        assert.deepEqual(list.body[0].adopters.map((a: { agentId: string }) => a.agentId), ['higgins']);
        assert.equal((await call('/api/v1/skills/print', 'GET', token)).status, 200);
        assert.equal((await call('/api/v1/skills/print/versions/0.1.0', 'GET', token)).status, 200);
        assert.equal((await call('/api/v1/skills/print/adopters', 'GET', token)).status, 200);
      }
      for (const token of [STRANGER, DONNA_OWNER]) {
        assert.deepEqual((await call('/api/v1/skills', 'GET', token)).body, [], token);
        for (const path of ['/api/v1/skills/print', '/api/v1/skills/print/versions/0.1.0', '/api/v1/skills/print/adopters']) {
          assert.equal((await call(path, 'GET', token)).status, 404, `${token} ${path}`);
        }
      }
    });

    it('refuses to give it to another agent, and refuses another version’s visibility or owner', async () => {
      const donna = await call('/api/v1/agents/donna/skills', 'POST', ADMIN, { skillId: 'print', version: '0.1.0' });
      assert.equal(donna.status, 403);
      assert.equal(donna.body.error, 'skill_private');
      const asPublic = await call('/api/v1/registry/skills', 'POST', ADMIN, { repo: REPO, path: '.', commit: SHA, manifest: publicManifest('print', '0.2.0', ['print']) });
      assert.equal(asPublic.status, 422);
      assert.ok(asPublic.body.reasons.some((r: string) => /cannot make it public.*register a new skill/.test(r)), JSON.stringify(asPublic.body));
      const otherOwner = await call('/api/v1/registry/skills', 'POST', ADMIN, { repo: REPO, path: '.', commit: SHA, manifest: privateManifest('print', '0.2.0', 'donna') });
      assert.equal(otherOwner.status, 422);
    });
  });

  describe('a public skill is requested, then decided (SK3)', () => {
    before(async () => {
      await publish(publicManifest('tavily-search', '0.1.0'));
    });

    it('approving a public version adopts it for nobody', async () => {
      assert.deepEqual(skillsOf('higgins'), ['print@0.1.0']);
      const list = await call('/api/v1/skills/tavily-search', 'GET', STRANGER);
      assert.equal(list.status, 200, 'a public skill is visible to every viewer');
      assert.deepEqual(list.body.adopters, []);
    });

    it('lists what an agent could adopt: public skills and its own private ones, not another agent’s', async () => {
      const higgins = await call('/api/v1/agents/higgins/skills', 'GET', HIGGINS_OWNER);
      assert.equal(higgins.status, 200);
      assert.deepEqual(higgins.body.available.map((s: { id: string }) => s.id), ['print', 'tavily-search']);
      const donna = await call('/api/v1/agents/donna/skills', 'GET', DONNA_OWNER);
      assert.deepEqual(donna.body.available.map((s: { id: string }) => s.id), ['tavily-search']);
      // Any viewer may read this route, so it must not name a private skill to someone who may not see it (SK7).
      for (const token of [DONNA_OWNER, STRANGER]) {
        const seen = await call('/api/v1/agents/higgins/skills', 'GET', token);
        assert.equal(seen.status, 200);
        assert.deepEqual(seen.body.adopted, [], `${token} must not learn that higgins runs the private print skill`);
        assert.deepEqual(seen.body.available.map((s: { id: string }) => s.id), ['tavily-search']);
      }
      assert.deepEqual((await call('/api/v1/agents/higgins/skills', 'GET', ADMIN)).body.adopted.map((a: { id: string }) => a.id), ['print']);
      assert.equal((await call('/api/v1/agents/ghost/skills', 'GET', ADMIN)).status, 404);
    });

    it('an owner can ask, a stranger and a viewer cannot, and nothing changes until an admin decides', async () => {
      const ask = { skillId: 'tavily-search', version: '0.1.0', reason: 'real-time search' };
      assert.equal((await call('/api/v1/agents/higgins/skills', 'POST', STRANGER, ask)).status, 403);
      assert.equal((await call('/api/v1/agents/higgins/skills', 'POST', DONNA_OWNER, ask)).status, 403);
      assert.equal((await call('/api/v1/agents/higgins/skills', 'POST')).status, 401);
      const asked = await call('/api/v1/agents/higgins/skills', 'POST', HIGGINS_OWNER, ask);
      assert.equal(asked.status, 201, JSON.stringify(asked.body));
      assert.equal(asked.body.state, 'requested');
      assert.deepEqual(asked.body.accessAdded.routes, ['tavily'], 'the approver sees what the skill would add');
      assert.deepEqual(skillsOf('higgins'), ['print@0.1.0']);
      const versions = state.configs!.history('higgins').length;
      const pending = (await call('/api/v1/skills/tavily-search/adopters', 'GET', ADMIN)).body;
      assert.deepEqual(pending.map((a: { agentId: string; state: string }) => [a.agentId, a.state]), [['higgins', 'requested']]);
      assert.equal(state.configs!.history('higgins').length, versions, 'a request creates no configuration version');
      assert.equal(actions('SKILL_ADOPTION_REQUESTED').at(-1)!.requestId, 'skill:tavily-search@0.1.0');
    });

    it('the owner cannot approve its own agent’s adoption; an admin can, and it lands as a configuration version', async () => {
      const approve = '/api/v1/agents/higgins/skills/tavily-search/adoption/approve';
      assert.equal((await call(approve, 'POST', HIGGINS_OWNER, {})).status, 403);
      assert.equal((await call(approve, 'POST', STRANGER, {})).status, 403);
      const done = await call(approve, 'POST', ADMIN, { reason: 'Approved for Higgins' });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.deepEqual(skillsOf('higgins'), ['print@0.1.0', 'tavily-search@0.1.0']);
      const record = state.configs!.current('higgins')!;
      assert.equal(done.body.configVersion, record.version);
      assert.deepEqual(record.skillAdoptions!.map((a) => [a.id, a.requestedBy, a.approvedBy, a.auto]), [['tavily-search', 'token:higgins-owner', 'token:admin', undefined]]);
      assert.equal(adoptionStore(state).get('higgins', 'tavily-search'), undefined, 'the request is gone');
      assert.equal(actions('SKILL_ADOPTION_APPROVED').at(-1)!.actor, 'token:admin');
      const agent = await call('/api/v1/agents/higgins/skills', 'GET', HIGGINS_OWNER);
      assert.deepEqual(agent.body.adopted.map((a: { id: string }) => a.id), ['print', 'tavily-search']);
    });

    it('refuses what is already adopted, what is unknown or unapproved, and a second approval', async () => {
      const ask = (body: unknown) => call('/api/v1/agents/higgins/skills', 'POST', HIGGINS_OWNER, body);
      assert.equal((await ask({ skillId: 'tavily-search', version: '0.1.0' })).body.error, 'already_adopted');
      assert.equal((await ask({ skillId: 'nope', version: '1.0.0' })).status, 404);
      assert.equal((await ask({ skillId: 'tavily-search', version: '9.9.9' })).status, 404);
      assert.equal((await ask({ skillId: 'Bad Id', version: '1.0.0' })).status, 400);
      await call('/api/v1/registry/skills', 'POST', ADMIN, { repo: REPO, path: '.', commit: SHA, manifest: publicManifest('tavily-search', '0.2.0') });
      assert.equal((await ask({ skillId: 'tavily-search', version: '0.2.0' })).body.error, 'skill_not_approved');
      assert.equal((await call('/api/v1/agents/higgins/skills/tavily-search/adoption/approve', 'POST', ADMIN, {})).body.error, 'no_request');
    });

    it('a rejection changes nothing and ends the request', async () => {
      await call('/api/v1/agents/donna/skills', 'POST', DONNA_OWNER, { skillId: 'tavily-search', version: '0.1.0' });
      const rejected = await call('/api/v1/agents/donna/skills/tavily-search/adoption/reject', 'POST', ADMIN, { reason: 'not yet' });
      assert.equal(rejected.status, 200);
      assert.equal(rejected.body.state, 'rejected');
      assert.deepEqual(skillsOf('donna'), []);
      assert.equal((await call('/api/v1/agents/donna/skills/tavily-search/adoption/approve', 'POST', ADMIN, {})).body.error, 'no_request');
      assert.equal(actions('SKILL_ADOPTION_REJECTED').at(-1)!.agentId, 'donna');
    });

    it('two adoptions approved at once for one agent both land', async () => {
      await publish(publicManifest('factory-schedules', '0.1.0', ['factory']));
      await publish(publicManifest('discord-progress', '0.1.0', ['discord']));
      for (const skillId of ['factory-schedules', 'discord-progress']) {
        assert.equal((await call('/api/v1/agents/donna/skills', 'POST', DONNA_OWNER, { skillId, version: '0.1.0' })).status, 201);
      }
      const both = await Promise.all(['factory-schedules', 'discord-progress'].map((id) => call(`/api/v1/agents/donna/skills/${id}/adoption/approve`, 'POST', ADMIN, {})));
      assert.deepEqual(both.map((r) => r.status), [200, 200], JSON.stringify(both.map((r) => r.body)));
      assert.deepEqual(skillsOf('donna'), ['discord-progress@0.1.0', 'factory-schedules@0.1.0']);
    });

    it('adopts an approved packaged skill and exposes packageHash for builder intake (Sub-slice 2d, A14)', async () => {
      const hash = 'a'.repeat(64);
      const pkgRec = {
        id: 'pkg-tool',
        version: '1.0.0',
        packageHash: hash,
        repo: '',
        commit: hash,
        path: '.',
        manifest: publicManifest('pkg-tool', '1.0.0'),
        status: 'approved' as const,
        tests: 'passed' as const,
        registeredBy: 'token:admin',
        registeredAt: new Date().toISOString(),
      };
      skillRegistry(state).save(pkgRec);

      const ask = { skillId: 'pkg-tool', version: '1.0.0', reason: 'adopt packaged tool' };
      const asked = await call('/api/v1/agents/higgins/skills', 'POST', HIGGINS_OWNER, ask);
      assert.equal(asked.status, 201, JSON.stringify(asked.body));
      assert.equal(asked.body.state, 'requested');

      const approved = await call('/api/v1/agents/higgins/skills/pkg-tool/adoption/approve', 'POST', ADMIN, {});
      assert.equal(approved.status, 200);

      const agent = await call('/api/v1/agents/higgins/skills', 'GET', HIGGINS_OWNER);
      assert.ok(agent.body.adopted.some((a: any) => a.id === 'pkg-tool' && a.version === '1.0.0'));

      const built = buildSkillsFor(state, 'higgins');
      assert.equal(built.ok, true);
      const found = (built as any).skills.find((s: any) => s.id === 'pkg-tool');
      assert.ok(found);
      assert.equal(found.packageHash, hash);

      // Clean up so subsequent tests see higgins in its original state
      await call('/api/v1/agents/higgins/skills/pkg-tool', 'DELETE', HIGGINS_OWNER);
    });
  });

  describe('removing an adoption (SK3, SK6)', () => {
    it('the owner removes a public skill: a new version without it, ledgered; removing again is a 404', async () => {
      const before = state.configs!.current('higgins')!.version;
      const removed = await call('/api/v1/agents/higgins/skills/tavily-search', 'DELETE', HIGGINS_OWNER, { reason: 'no longer needed' });
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.equal(removed.body.configVersion, before + 1);
      assert.deepEqual(skillsOf('higgins'), ['print@0.1.0']);
      assert.equal(actions('SKILL_ADOPTION_REMOVED').at(-1)!.requestId, 'skill:tavily-search@0.1.0');
      assert.equal((await call('/api/v1/agents/higgins/skills/tavily-search', 'DELETE', HIGGINS_OWNER)).status, 404);
      assert.equal((await call('/api/v1/agents/donna/skills/factory-schedules', 'DELETE', HIGGINS_OWNER)).status, 403, 'not the owner of donna');
    });

    it('withdrawing a pending request is a removal that creates no version', async () => {
      await call('/api/v1/agents/higgins/skills', 'POST', HIGGINS_OWNER, { skillId: 'tavily-search', version: '0.1.0' });
      const versions = state.configs!.history('higgins').length;
      const out = await call('/api/v1/agents/higgins/skills/tavily-search', 'DELETE', HIGGINS_OWNER);
      assert.equal(out.status, 200);
      assert.equal(out.body.configVersion, undefined);
      assert.equal(state.configs!.history('higgins').length, versions);
      assert.equal(adoptionStore(state).get('higgins', 'tavily-search'), undefined);
    });

    it('removing a private skill from its owner stops later versions adopting by themselves, until a request is approved (SK6)', async () => {
      assert.equal((await call('/api/v1/agents/higgins/skills/print', 'DELETE', HIGGINS_OWNER)).status, 200);
      assert.deepEqual(skillsOf('higgins'), []);
      assert.equal(adoptionStore(state).blocksAutoAdopt('higgins', 'print'), true);

      await call('/api/v1/registry/skills', 'POST', ADMIN, { repo: REPO, path: '.', commit: SHA, manifest: privateManifest('print', '0.2.0', 'higgins') });
      recordSkillChecks(state, 'print', '0.2.0', { passed: true });
      const approved = await call('/api/v1/registry/skills/print/versions/0.2.0/approve', 'POST', ADMIN, {});
      assert.equal(approved.status, 200);
      assert.deepEqual(approved.body.adopted, [], 'the revocation holds');
      assert.deepEqual(skillsOf('higgins'), []);

      const ask = await call('/api/v1/agents/higgins/skills', 'POST', HIGGINS_OWNER, { skillId: 'print', version: '0.2.0' });
      assert.equal(ask.status, 201);
      assert.equal(adoptionStore(state).blocksAutoAdopt('higgins', 'print'), false);
      assert.equal((await call('/api/v1/agents/higgins/skills/print/adoption/approve', 'POST', ADMIN, {})).status, 200);
      assert.deepEqual(skillsOf('higgins'), ['print@0.2.0']);
    });

    it('a new version of an adopted private skill moves its owner to it', async () => {
      await call('/api/v1/registry/skills', 'POST', ADMIN, { repo: REPO, path: '.', commit: SHA, manifest: privateManifest('print', '0.3.0', 'higgins') });
      recordSkillChecks(state, 'print', '0.3.0', { passed: true });
      const approved = await call('/api/v1/registry/skills/print/versions/0.3.0/approve', 'POST', ADMIN, {});
      assert.deepEqual(approved.body.adopted, ['higgins']);
      assert.deepEqual(skillsOf('higgins'), ['print@0.3.0']);
    });
  });

  describe('retiring a skill (SK6)', () => {
    it('is refused while an agent’s configuration adopts it, naming the agents', async () => {
      const out = await call('/api/v1/registry/skills/discord-progress/retire', 'POST', ADMIN, {});
      assert.equal(out.status, 409);
      assert.equal(out.body.error, 'skill_in_use');
      assert.deepEqual(out.body.agents, ['donna']);
      assert.equal((await call('/api/v1/registry/skills/discord-progress/retire', 'POST', HIGGINS_OWNER, {})).status, 403);
    });

    it('with force pauses the adopters, removes the skill from their configuration and retires every version', async () => {
      const forced = await call('/api/v1/registry/skills/discord-progress/retire', 'POST', ADMIN, { force: true, reason: 'replaced' });
      assert.equal(forced.status, 200, JSON.stringify(forced.body));
      assert.deepEqual([forced.body.retired, forced.body.paused, forced.body.removedFrom], [['0.1.0'], ['donna'], ['donna']]);
      assert.deepEqual(forced.body.pauseFailed, []);
      assert.deepEqual(skillsOf('donna'), ['factory-schedules@0.1.0']);
      assert.equal(state.agents.get('donna')!.state, 'PAUSED');
      assert.equal(actions('SKILL_RETIRED_FORCED').at(-1)!.agentId, 'skill:discord-progress');
      assert.equal((await call('/api/v1/registry/skills/discord-progress/retire', 'POST', ADMIN, {})).body.error, 'already_retired');
    });

    it('a retired skill cannot be adopted, takes no new version and has no latest approved version', async () => {
      const ask = await call('/api/v1/agents/higgins/skills', 'POST', HIGGINS_OWNER, { skillId: 'discord-progress', version: '0.1.0' });
      assert.equal(ask.status, 409);
      assert.equal(ask.body.error, 'skill_retired');
      const reg = await call('/api/v1/registry/skills', 'POST', ADMIN, { repo: REPO, path: '.', commit: SHA, manifest: publicManifest('discord-progress', '0.2.0', ['discord']) });
      assert.equal(reg.status, 422);
      assert.ok(reg.body.reasons.some((r: string) => /is retired/.test(r)), JSON.stringify(reg.body));
      const summary = await call('/api/v1/skills/discord-progress', 'GET', STRANGER);
      assert.deepEqual([summary.body.retired, summary.body.latestApproved], [true, null]);
    });

    it('retiring an unused skill needs no force, and unknown is a 404', async () => {
      const out = await call('/api/v1/registry/skills/tavily-search/retire', 'POST', ADMIN, {});
      assert.equal(out.status, 200, JSON.stringify(out.body));
      assert.deepEqual(out.body.retired, ['0.1.0', '0.2.0']);
      assert.equal(actions('SKILL_RETIRED').at(-1)!.agentId, 'skill:tavily-search');
      assert.equal((await call('/api/v1/registry/skills/nope/retire', 'POST', ADMIN, {})).status, 404);
    });
  });

  describe('changes that overlap (review of #131)', () => {
    const OWNER_ADA = 'adoption-ada-owner-token';
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const pins = (id: string) => ['ada', 'bea', 'cyd', 'dee'].filter((a) => skillsOf(a).some((s) => s.startsWith(`${id}@`)));

    before(async () => {
      for (const id of ['ada', 'bea', 'cyd', 'dee']) {
        state.agents.set(id, { id, name: id, role: 'Agent', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [], dir: `/agents/${id}` } as never);
        await state.configs!.put({ agentId: id, source: {}, skills: [], policy: null, owners: [`token:${id}-owner`] }, { updatedBy: 'test', reason: 'owners' });
      }
      void OWNER_ADA;
    });

    const ask = (agent: string, skillId: string) => call(`/api/v1/agents/${agent}/skills`, 'POST', ADMIN, { skillId, version: '0.1.0' });

    it('a rejection cannot land while the approval of the same request is being written', async () => {
      await publish(publicManifest('slow-one', '0.1.0'));
      assert.equal((await ask('ada', 'slow-one')).status, 201);
      const approve = call('/api/v1/agents/ada/skills/slow-one/adoption/approve', 'POST', ADMIN, {});
      await sleep(15);
      const reject = await call('/api/v1/agents/ada/skills/slow-one/adoption/reject', 'POST', ADMIN, { reason: 'too late' });
      const approved = await approve;
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      assert.equal(reject.status, 409, 'the request was already decided');
      assert.equal(reject.body.error, 'no_request');
      assert.deepEqual(pins('slow-one'), ['ada']);
      assert.equal(actions('SKILL_ADOPTION_REJECTED').filter((e) => e.agentId === 'ada').length, 0, 'the ledger holds one decision, not two');
    });

    it('a forced retire leaves no agent pinned to the skill, whether an approval is already writing or starts just after', async () => {
      // 'racer-c' has no adopter yet, so the retire has no other work: only waiting for the write already under way finds it.
      for (const [name, delay, ada] of [['racer-a', 15, true], ['racer-b', 0, true], ['racer-c', 15, false]] as const) {
        await publish(publicManifest(name, '0.1.0'));
        if (ada) {
          assert.equal((await ask('ada', name)).status, 201);
          assert.equal((await call(`/api/v1/agents/ada/skills/${name}/adoption/approve`, 'POST', ADMIN, {})).status, 200);
        }
        assert.equal((await ask('bea', name)).status, 201);
        const approveBea = call(`/api/v1/agents/bea/skills/${name}/adoption/approve`, 'POST', ADMIN, {});
        await sleep(delay);
        const retire = await call(`/api/v1/registry/skills/${name}/retire`, 'POST', ADMIN, { force: true });
        const bea = await approveBea;
        assert.equal(retire.status, 200, JSON.stringify(retire.body));
        assert.ok([200, 409].includes(bea.status), `${name}: ${bea.status} ${JSON.stringify(bea.body)}`);
        if (bea.status === 409) assert.equal(bea.body.error, 'skill_retired');
        assert.deepEqual(pins(name), [], `${name}: no agent may still run a retired skill`);
        assert.equal((await call(`/api/v1/skills/${name}`, 'GET', ADMIN)).body.retired, true);
      }
    });

    it('once a forced retire is under way no adoption may start, so the adopters it finds are the last', async () => {
      await publish(publicManifest('racer-d', '0.1.0'));
      assert.equal((await ask('cyd', 'racer-d')).status, 201);
      assert.equal((await call('/api/v1/agents/cyd/skills/racer-d/adoption/approve', 'POST', ADMIN, {})).status, 200);
      assert.equal((await ask('dee', 'racer-d')).status, 201);
      const retire = call('/api/v1/registry/skills/racer-d/retire', 'POST', ADMIN, { force: true });
      // The retire pauses its first adopter only after it has marked the skill, and then spends a slow write stripping it.
      for (let i = 0; i < 500 && state.agents.get('cyd')!.state !== 'PAUSED'; i++) await sleep(2);
      assert.equal(state.agents.get('cyd')!.state, 'PAUSED', 'the retire has started');
      const late = await call('/api/v1/agents/dee/skills/racer-d/adoption/approve', 'POST', ADMIN, {});
      assert.equal(late.status, 409, JSON.stringify(late.body));
      assert.equal(late.body.error, 'skill_retired');
      assert.equal((await retire).status, 200);
      assert.deepEqual(pins('racer-d'), []);
    });

    it('a newer request that arrives while an approval is being written is kept, not cleared with it', async () => {
      await publish(publicManifest('multi', '0.1.0'));
      await publish(publicManifest('multi', '0.2.0'));
      assert.equal((await ask('cyd', 'multi')).status, 201);
      const approve = call('/api/v1/agents/cyd/skills/multi/adoption/approve', 'POST', ADMIN, {});
      await sleep(15);
      const newer = await call('/api/v1/agents/cyd/skills', 'POST', ADMIN, { skillId: 'multi', version: '0.2.0' });
      assert.equal((await approve).status, 200);
      assert.equal(newer.status, 201, JSON.stringify(newer.body));
      assert.equal(newer.body.replacedRequest, undefined, 'the first request was decided before the second was made');
      assert.deepEqual(skillsOf('cyd').filter((s) => s.startsWith('multi@')), ['multi@0.1.0']);
      const left = adoptionStore(state).get('cyd', 'multi');
      assert.deepEqual([left?.state, left?.version], ['requested', '0.2.0'], 'the asker’s request is still there');
      assert.deepEqual((await call('/api/v1/skills/multi/adopters', 'GET', ADMIN)).body.map((a: { state: string; version: string }) => [a.state, a.version]).sort(), [['approved', '0.1.0'], ['requested', '0.2.0']]);
    });

    it('SK1 a version nobody has approved is neither offered nor given; one the agent already has is kept and redeployed (GAP-465)', async () => {
      const registry = skillRegistry(state);
      const add = (version: string, status: 'pending' | 'approved') => registry.save({
        id: 'waits', version, packageHash: version.replace(/\D/g, '').padEnd(64, 'a'), repo: '', path: '.', commit: version.replace(/\D/g, '').padEnd(64, 'a'),
        manifest: { ...publicManifest('waits', version) } as never, status, tests: 'passed', registeredBy: 'token:admin', registeredAt: new Date().toISOString(), published: true,
      });
      add('1.0.0', 'pending');
      const early = await call('/api/v1/agents/cyd/skills', 'POST', ADMIN, { skillId: 'waits', version: '1.0.0' });
      assert.deepEqual([early.status, early.body.error], [409, 'skill_not_approved'], JSON.stringify(early.body));
      const offered = async () => (await call('/api/v1/agents/cyd/skills', 'GET', ADMIN)).body.available.filter((s: { id: string }) => s.id === 'waits').map((s: { version: string }) => s.version);
      assert.deepEqual(await offered(), []);

      assert.equal((await call('/api/v1/registry/skills/waits/versions/1.0.0/approve', 'POST', ADMIN, {})).status, 200);
      assert.deepEqual(await offered(), ['1.0.0']);
      assert.equal((await call('/api/v1/agents/cyd/skills', 'POST', ADMIN, { skillId: 'waits', version: '1.0.0' })).status, 201);
      assert.equal((await call('/api/v1/agents/cyd/skills/waits/adoption/approve', 'POST', ADMIN, {})).status, 200);

      // As a version adopted before this rule: in the configuration, checks passed, never approved.
      add('1.0.0', 'pending');
      add('1.1.0', 'pending');
      const built = buildSkillsFor(state, 'cyd');
      assert.ok(built.ok && built.skills.some((s) => s.id === 'waits' && s.version === '1.0.0'), JSON.stringify(built));
      const moved = await call('/api/v1/agents/cyd/skills', 'POST', ADMIN, { skillId: 'waits', version: '1.1.0' });
      assert.equal(moved.body.error, 'skill_not_approved');
    });

    it('an upgrade is a request for a newer approved version, decided like any other, and it replaces the version (the console’s Upgrade button)', async () => {
      // cyd runs multi@0.1.0 and has asked for 0.2.0 (the test above); the console sends exactly these two calls.
      assert.deepEqual(skillsOf('cyd').filter((s) => s.startsWith('multi@')), ['multi@0.1.0']);
      assert.equal(adoptionStore(state).get('cyd', 'multi')?.version, '0.2.0');
      const adopters = (await call('/api/v1/skills/multi/adopters', 'GET', ADMIN)).body as Array<{ agentId: string; version: string; state: string; upgradeAvailable?: boolean }>;
      assert.equal(adopters.find((a) => a.agentId === 'cyd' && a.state === 'approved')!.upgradeAvailable, true, 'the screen is told an update exists');

      const approved = await call('/api/v1/agents/cyd/skills/multi/adoption/approve', 'POST', ADMIN, { reason: 'upgrade' });
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      assert.deepEqual(skillsOf('cyd').filter((s) => s.startsWith('multi@')), ['multi@0.2.0'], 'one version of a skill, the newer');
      assert.equal(adoptionStore(state).get('cyd', 'multi'), undefined);
      const after = (await call('/api/v1/skills/multi/adopters', 'GET', ADMIN)).body as Array<{ agentId: string; version: string; state: string; upgradeAvailable?: boolean }>;
      assert.deepEqual(after.filter((a) => a.agentId === 'cyd').map((a) => [a.version, a.state, a.upgradeAvailable]), [['0.2.0', 'approved', false]]);

      // And the request step is not refused as "already adopted" when only the version differs, but is when it is the same.
      assert.equal((await call('/api/v1/agents/cyd/skills', 'POST', ADMIN, { skillId: 'multi', version: '0.2.0' })).body.error, 'already_adopted');
    });

    it('a second request replaces a pending one and says so', async () => {
      await publish(publicManifest('twice', '0.1.0'));
      const first = await ask('bea', 'twice');
      assert.equal(first.body.replacedRequest, undefined);
      const second = await ask('bea', 'twice');
      assert.equal(second.status, 201);
      assert.deepEqual(second.body.replacedRequest.version, '0.1.0');
      assert.equal(adoptionStore(state).forAgent('bea').filter((r) => r.skillId === 'twice').length, 1);
    });

    it('a malformed body is refused, not read as an empty one', async () => {
      const raw = (path: string, method: string, body: string) =>
        fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` }, body });
      for (const [path, method] of [['/api/v1/registry/skills/twice/retire', 'POST'], ['/api/v1/agents/bea/skills/twice', 'DELETE'], ['/api/v1/agents/bea/skills/twice/adoption/approve', 'POST']] as const) {
        const res = await raw(path, method, '{"force": tru');
        assert.ok(res.status >= 400 && res.status < 600, `${method} ${path}: ${res.status}`);
        assert.notEqual(res.status, 200, `${method} ${path}`);
      }
      assert.deepEqual((await call('/api/v1/skills/twice', 'GET', ADMIN)).body.retired, false, 'a malformed retire did nothing');
      assert.equal(adoptionStore(state).get('bea', 'twice')?.state, 'requested', 'a malformed delete or approve did nothing');
    });
  });

  describe('redeploy on adoption (#519)', () => {
    async function ensureNell() {
      if (state.agents.has('nell')) return;
      state.agents.set('nell', { id: 'nell', name: 'nell', role: 'Agent', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [], dir: '/agents/nell' } as never);
      await state.configs!.put({ agentId: 'nell', source: {}, skills: [], policy: null, owners: ['token:admin'] }, { updatedBy: 'test', reason: 'owners' });
    }

    it('stores the owner’s redeploy choice on the request and does not write a configuration version', async () => {
      await ensureNell();
      await publish(publicManifest('batch-skill', '1.0.0'));
      const versions = state.configs!.history('nell').length;
      const asked = await call('/api/v1/agents/nell/skills', 'POST', ADMIN, { skillId: 'batch-skill', version: '1.0.0', redeploy: false });
      assert.equal(asked.status, 201, JSON.stringify(asked.body));
      assert.equal(asked.body.redeploy, false);
      assert.equal(state.configs!.history('nell').length, versions, 'a request still creates no configuration version');
      const listed = await call('/api/v1/agents/nell/skills', 'GET', ADMIN);
      const pending = (listed.body.requests as Array<{ skillId: string; redeploy?: boolean }>).find((r) => r.skillId === 'batch-skill');
      assert.equal(pending?.redeploy, false);
      const adopters = await call('/api/v1/skills/batch-skill/adopters', 'GET', ADMIN);
      assert.equal((adopters.body as Array<{ state: string; redeploy?: boolean }>).find((a) => a.state === 'requested')?.redeploy, false);
      const bad = await call('/api/v1/agents/nell/skills', 'POST', ADMIN, { skillId: 'batch-skill', version: '1.0.0', redeploy: 'yes' });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.error, 'invalid_redeploy');
      assert.equal(adoptionStore(state).get('nell', 'batch-skill')?.redeploy, false, 'a bad flag does not replace the request');
    });

    it('approving with no flag redeploys by default and reports the apply status', async () => {
      await publish(publicManifest('live-skill', '1.0.0'));
      const asked = await call('/api/v1/agents/nell/skills', 'POST', ADMIN, { skillId: 'live-skill', version: '1.0.0' });
      assert.equal(asked.status, 201);
      assert.equal(asked.body.redeploy, true);
      const approved = await call('/api/v1/agents/nell/skills/live-skill/adoption/approve', 'POST', ADMIN, {});
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      assert.equal(approved.body.redeploy, true);
      assert.equal(typeof approved.body.configVersion, 'number');
      // nell was never deployed, so the existing apply path skips and says why, instead of hiding it.
      assert.deepEqual(approved.body.apply, { status: 'skipped', reason: 'not_deployed' });
      assert.ok(skillsOf('nell').includes('live-skill@1.0.0'));
      assert.equal(state.agents.get('nell')!.state, 'SLEEPING');
    });

    it('an owner opt-out updates the configuration and does not start an apply', async () => {
      const approved = await call('/api/v1/agents/nell/skills/batch-skill/adoption/approve', 'POST', ADMIN, {});
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      assert.equal(approved.body.redeploy, false);
      assert.deepEqual(approved.body.apply, { status: 'skipped', reason: 'redeploy_declined' });
      assert.ok(skillsOf('nell').includes('batch-skill@1.0.0'));
      assert.equal(actions('AGENT_CONFIG_APPLY_STARTED').filter((e) => e.agentId === 'nell').length, 0);
      assert.equal(state.agents.get('nell')!.state, 'SLEEPING');
    });

    it('the approver’s flag overrides the request, either way, and a non-boolean is refused', async () => {
      await publish(publicManifest('override-skill', '1.0.0'));
      assert.equal((await call('/api/v1/agents/nell/skills', 'POST', ADMIN, { skillId: 'override-skill', version: '1.0.0', redeploy: false })).status, 201);
      const forced = await call('/api/v1/agents/nell/skills/override-skill/adoption/approve', 'POST', ADMIN, { redeploy: true });
      assert.equal(forced.status, 200, JSON.stringify(forced.body));
      assert.equal(forced.body.redeploy, true);
      assert.deepEqual(forced.body.apply, { status: 'skipped', reason: 'not_deployed' });

      await publish(publicManifest('hold-skill', '1.0.0'));
      assert.equal((await call('/api/v1/agents/nell/skills', 'POST', ADMIN, { skillId: 'hold-skill', version: '1.0.0', redeploy: true })).status, 201);
      const held = await call('/api/v1/agents/nell/skills/hold-skill/adoption/approve', 'POST', ADMIN, { redeploy: false });
      assert.equal(held.status, 200, JSON.stringify(held.body));
      assert.equal(held.body.redeploy, false);
      assert.deepEqual(held.body.apply, { status: 'skipped', reason: 'redeploy_declined' });
      const bad = await call('/api/v1/agents/nell/skills/hold-skill/adoption/approve', 'POST', ADMIN, { redeploy: 'no' });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.error, 'invalid_redeploy');
    });
  });
});
