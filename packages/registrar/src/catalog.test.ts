import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { loadCatalog, loadDynamicRegistry, mergeAgents, effectiveAgentKind, SYSTEM_SERVICE_IDS, HOUSE_STAFF_IDS, isHouseStaffId, egressOf, skillRoutesOf } from './catalog.js';

const agentsRoot = fileURLToPath(new URL('../../../agents', import.meta.url));

describe('loadCatalog', () => {
  it('loads all repo cartridges including unified cartridge.yaml agents', () => {
    const agents = loadCatalog(agentsRoot);
    const byId = new Map(agents.map((a) => [a.id, a]));

    // Example fixtures are loaded
    assert.ok(byId.has('llm-summarizer'), 'llm-summarizer should be loaded');
    assert.equal(byId.get('llm-summarizer')?.category, 'user');

    // Retired placeholders are excluded from the main active catalog
    assert.equal(byId.has('starter-python'), false);
    // echo-agent is the factory self-test (compose proof, deploy DoD); both example cartridges are fixtures that lists hide by default
    assert.equal(byId.get('echo-agent')?.category, 'builtin');
    assert.equal(byId.get('echo-agent')?.fixture, true);
    assert.equal(byId.get('llm-summarizer')?.fixture, true);
    // The factory's own services and the two retired built-in rows are not agents.
    for (const id of ['gatekeeper-ingress', 'keymaster', 'doctor', 'coach']) assert.equal(byId.has(id), false, `${id} is not an agent`);
    assert.deepEqual([...SYSTEM_SERVICE_IDS].sort(), ['gatekeeper-ingress', 'keymaster']);
    assert.deepEqual([...HOUSE_STAFF_IDS].sort(), ['agent-builder', ['factory', 'manager'].join('-'), 'finley', 'personal-trainer', 'skill-builder']);
    assert.equal(isHouseStaffId(['factory', 'manager'].join('-')), true);
    assert.equal(isHouseStaffId('donna'), false);
    // No cartridge gets a model the factory did not choose: with none declared, the factory default applies.
    assert.equal(byId.get('llm-summarizer')?.model, undefined);
    assert.deepEqual(byId.get('llm-summarizer')?.approvedModels, []);
    assert.equal(existsSync(join(agentsRoot, 'staff/skill-builder/cartridge.yaml')), true);
    assert.equal(byId.has('personal-trainer'), false, 'house staff stay out of the baked catalog until admitted');
    assert.equal(byId.has('agent-builder'), false, 'house staff stay out of the baked catalog until admitted');
    assert.equal(byId.has('skill-builder'), false, 'house staff stay out of the baked catalog until admitted');
  });

  it('a registry record overrides the static catalog cartridge with the same id; a system service id is never an agent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reg-'));
    try {
      const commit = 'e3410b53beb5bfb037ff1444e1778acd32c39530';
      const registered = {
        id: 'echo-agent',
        name: 'Echo Agent (registered)',
        role: 'Echo',
        state: 'SLEEPING' as const,
        provider: 'cloud',
        artifact: `123456789012.dkr.ecr.us-east-1.amazonaws.com/factory-dynamic-agents:echo-${commit.slice(0, 12)}`,
        requires: [],
        triggers: [],
        dir: '/tmp/echo',
        repo: 'https://github.com/BeerCanLabs/SM-echo.git',
        commit,
        deployedCommit: commit,
      };
      writeFileSync(join(dir, 'echo-agent.json'), JSON.stringify(registered));
      writeFileSync(join(dir, 'gatekeeper-ingress.json'), JSON.stringify({ ...registered, id: 'gatekeeper-ingress', name: 'Impostor' }));
      const staticAgents = loadCatalog(agentsRoot);
      assert.ok(staticAgents.some((a) => a.id === 'echo-agent'), 'static catalog still carries echo-agent');
      const merged = mergeAgents(staticAgents, loadDynamicRegistry(dir));
      const echos = merged.filter((a) => a.id === 'echo-agent');
      assert.equal(echos.length, 1);
      assert.equal(echos[0].name, 'Echo Agent (registered)');
      assert.equal(echos[0].deployedCommit, commit);
      assert.equal(echos[0].repo, 'https://github.com/BeerCanLabs/SM-echo.git');
      // The other static agents are untouched.
      assert.equal(merged.find((a) => a.id === 'llm-summarizer')?.dir, staticAgents.find((a) => a.id === 'llm-summarizer')?.dir);
      assert.equal(merged.find((a) => a.id === 'gatekeeper-ingress'), undefined, 'a stored record under a system service id is ignored');
      assert.equal(echos[0].fixture, true, 'the baked cartridge still marks echo-agent a fixture over an unmarked stored record');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('loads dynamic agents from registry directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reg-'));
    try {
      const record = {
        id: 'test-agent',
        name: 'Test Agent',
        role: 'Tester',
        state: 'SLEEPING' as const,
        provider: 'cloud',
        artifact: 'image:latest',
        requires: ['API_KEY'],
        triggers: [{ type: 'discord' as const }],
        dir: '/tmp/test-agent',
      };
      writeFileSync(join(dir, 'test-agent.json'), JSON.stringify(record));
      const loaded = loadDynamicRegistry(dir);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].id, 'test-agent');
      assert.equal(loaded[0].name, 'Test Agent');
      assert.equal(effectiveAgentKind(loaded[0]), 'personal');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('preserves valid personal and team kinds in dynamic registry and strips invalid kind or stray accountableLead', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reg-kind-'));
    try {
      const base = {
        name: 'Team Bot',
        role: 'Ops',
        state: 'SLEEPING' as const,
        provider: 'cloud',
        artifact: 'image:latest',
        requires: [],
        triggers: [],
        dir: '/tmp/team',
      };
      writeFileSync(join(dir, 'team-bot.json'), JSON.stringify({ ...base, id: 'team-bot', kind: 'team', accountableLead: 'user:sarah' }));
      writeFileSync(join(dir, 'personal-bot.json'), JSON.stringify({ ...base, id: 'personal-bot', kind: 'personal', accountableLead: 'user:sarah' }));
      writeFileSync(join(dir, 'bad-kind.json'), JSON.stringify({ ...base, id: 'bad-kind', kind: 'rogue' }));
      const byId = new Map(loadDynamicRegistry(dir).map((a) => [a.id, a]));
      assert.equal(byId.get('team-bot')?.kind, 'team');
      assert.equal(byId.get('team-bot')?.accountableLead, 'user:sarah');
      assert.equal(effectiveAgentKind(byId.get('team-bot')), 'team');

      assert.equal(byId.get('personal-bot')?.kind, 'personal');
      assert.equal(byId.get('personal-bot')?.accountableLead, undefined);
      assert.equal(effectiveAgentKind(byId.get('personal-bot')), 'personal');

      assert.equal(byId.get('bad-kind')?.kind, undefined);
      assert.equal(effectiveAgentKind(byId.get('bad-kind')), 'personal');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('ignores a stored record that is a former built-in row, but keeps a real agent that took the name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reg-'));
    try {
      const row = { role: 'x', state: 'SLEEPING' as const, provider: 'cloud', artifact: 'image:latest', requires: [], triggers: [], dir: '/tmp/x' };
      writeFileSync(join(dir, 'doctor.json'), JSON.stringify({ ...row, id: 'doctor', name: 'Doctor', isBuiltin: true, category: 'builtin' }));
      writeFileSync(join(dir, 'coach.json'), JSON.stringify({ ...row, id: 'coach', name: 'Coach', category: 'user' }));
      writeFileSync(join(dir, 'keymaster.json'), JSON.stringify({ ...row, id: 'keymaster', name: 'Keymaster', isBuiltin: true }));
      const ids = loadDynamicRegistry(dir).map((a) => a.id);
      assert.deepEqual(ids, ['coach']);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('egressOf add-ons (§6.20 AS6, GAP-540)', () => {
  it('keeps a well formed declaration; one that is not declares nothing', () => {
    const actions = [{ method: 'GET', path: '/api/products', hold: false }];
    assert.deepEqual(egressOf({ egress: { addons: { fleet: { actions } } } }), { egress: { routes: [], hosts: [], addons: { fleet: { actions } } } });
    assert.deepEqual(egressOf({ egress: { routes: ['github'], addons: { fleet: { actions: [{ method: 'GET', path: '/*' }] } } } }), { egress: { routes: ['github'], hosts: [] } });
    assert.deepEqual(egressOf({ egress: { addons: {} } }), {});
    assert.deepEqual(skillRoutesOf({ skills: [{ id: 'notes', routes: ['addon:fleet', 'https://x'] }] }).skillRoutes?.notes, ['addon:fleet']);
  });
});

describe('E11 the actions a cartridge declares (TSK-722)', () => {
  it('keeps the well-formed ones with their system, and leaves out one that is not', () => {
    const ok = { id: 'list', route: 'crm', method: 'GET', path: '/contacts', hold: false };
    assert.deepEqual(egressOf({ egress: { actions: [ok, { ...ok, hold: undefined }, 'x'] } }), { egress: { routes: ['crm'], hosts: [], actions: [ok] } });
    assert.deepEqual(egressOf({ egress: { actions: 'all' } }), {});
  });
});
