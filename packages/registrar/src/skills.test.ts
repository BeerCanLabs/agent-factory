// TSK-127 (GAP-098): the skill registry's records on disk, the skill folder rule and reading skill.yaml at a commit,
// exactly as the control plane did them before the move. The control plane's e2e tests cover the routes.
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SkillManifest } from '@beercanlabs/factory-contract';
import {
  SkillRegistry,
  availableTo,
  canAdopt,
  checkSkillPath,
  compareSemver,
  fetchManifest,
  ownerOf,
  skillVisibleTo,
  summarizeSkill,
  visibilityOf,
  type SkillVersionRecord,
} from './skills.js';
import { SourceError, type SkillSource } from './source.js';

const SHA = 'c'.repeat(40);

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'registrar-skills-'));
}

const manifest = (version: string): SkillManifest =>
  ({
    id: 'discord-progress',
    version,
    name: 'Discord progress',
    description: 'Renders run progress.',
    language: 'node',
    entry: 'src/index.ts',
    requires: { routes: [], connections: [], credentials: [], models: [] },
  }) as unknown as SkillManifest;

const record = (version: string, over: Partial<SkillVersionRecord> = {}): SkillVersionRecord => ({
  id: 'discord-progress',
  version,
  repo: 'https://github.com/x/skill',
  path: '.',
  commit: SHA,
  manifest: manifest(version),
  status: 'pending',
  tests: 'pending-build',
  registeredBy: 'admin',
  registeredAt: '2026-10-08T00:00:00.000Z',
  ...over,
});

describe('skill registry store', () => {
  it('writes <id>/<version>.json as two-space JSON and leaves no temp file', () => {
    const dir = tmp();
    try {
      const rec = record('1.0.0');
      new SkillRegistry(dir).save(rec);
      assert.equal(readFileSync(join(dir, 'discord-progress', '1.0.0.json'), 'utf8'), JSON.stringify(rec, null, 2));
      assert.deepEqual(readdirSync(join(dir, 'discord-progress')), ['1.0.0.json']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a new registry over the same directory reads every record back, newest last by semver', () => {
    const dir = tmp();
    try {
      const first = new SkillRegistry(dir);
      first.save(record('1.10.0'));
      first.save(record('1.2.0', { status: 'approved' }));
      first.save(record('1.2.0-rc.1'));
      const again = new SkillRegistry(dir);
      assert.deepEqual(again.ids(), ['discord-progress']);
      assert.deepEqual(again.versions('discord-progress').map((r) => r.version), ['1.2.0-rc.1', '1.2.0', '1.10.0']);
      assert.equal(again.get('discord-progress', '1.2.0')?.status, 'approved');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves copies, so a caller cannot change a stored record', () => {
    const registry = new SkillRegistry();
    registry.save(record('1.0.0'));
    registry.get('discord-progress', '1.0.0')!.status = 'approved';
    assert.equal(registry.get('discord-progress', '1.0.0')?.status, 'pending');
  });

  it('saveIfAbsent saves when absent and returns false when version already exists', () => {
    const dir = tmp();
    try {
      const reg = new SkillRegistry(dir);
      const rec = record('1.0.0');
      assert.equal(reg.saveIfAbsent(rec), true);
      assert.equal(reg.get('discord-progress', '1.0.0')?.version, '1.0.0');
      // Attempting to save again returns false
      assert.equal(reg.saveIfAbsent(rec), false);

      // A different version succeeds
      assert.equal(reg.saveIfAbsent(record('1.1.0')), true);
      assert.equal(reg.get('discord-progress', '1.1.0')?.version, '1.1.0');

      // With validate callback
      const dupRes = reg.saveIfAbsent(record('1.0.0'), () => ({ ok: true }));
      assert.equal(dupRes.saved, false);
      assert.ok(dupRes.reason?.includes('already registered'));

      const failRes = reg.saveIfAbsent(record('2.0.0'), (existing) => {
        return existing[0]?.registeredBy === 'other' ? { ok: true } : { ok: false, reason: 'owner_mismatch' };
      });
      assert.equal(failRes.saved, false);
      assert.equal(failRes.reason, 'owner_mismatch');

      const passRes = reg.saveIfAbsent(record('2.0.0'), (existing) => {
        return existing[0]?.registeredBy === 'admin' ? { ok: true } : { ok: false, reason: 'owner_mismatch' };
      });
      assert.equal(passRes.saved, true);
      assert.equal(reg.get('discord-progress', '2.0.0')?.version, '2.0.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips an unreadable record and says so through warn, keeping the others', () => {
    const dir = tmp();
    const warnings: Array<[string, unknown]> = [];
    try {
      new SkillRegistry(dir).save(record('1.0.0'));
      writeFileSync(join(dir, 'discord-progress', '2.0.0.json'), '{ not json');
      writeFileSync(join(dir, 'discord-progress', '3.0.0.json'), JSON.stringify(record('9.9.9')));
      const again = new SkillRegistry(dir, (message, err) => warnings.push([message, err]));
      assert.deepEqual(again.versions('discord-progress').map((r) => r.version), ['1.0.0']);
      assert.equal(warnings.length, 2);
      assert.match(warnings[0][0], /^skipping unreadable skill record .*2\.0\.0\.json:$/);
      assert.match(warnings[1][0], /3\.0\.0\.json:$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('with no warn given, an unreadable record is logged with a [registrar] prefix', () => {
    const dir = tmp();
    const warn = mock.method(console, 'warn', () => {});
    try {
      new SkillRegistry(dir).save(record('1.0.0'));
      writeFileSync(join(dir, 'discord-progress', '2.0.0.json'), '{ not json');
      new SkillRegistry(dir);
      assert.equal(warn.mock.callCount(), 1);
      assert.match(String(warn.mock.calls[0].arguments[0]), /^\[registrar\] skipping unreadable skill record /);
    } finally {
      warn.mock.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores a folder that is not a skill id, and a missing directory is an empty registry', () => {
    const dir = tmp();
    try {
      mkdirSync(join(dir, 'Not_A_Skill'));
      writeFileSync(join(dir, 'Not_A_Skill', '1.0.0.json'), JSON.stringify(record('1.0.0')));
      assert.deepEqual(new SkillRegistry(dir).ids(), []);
      assert.deepEqual(new SkillRegistry(join(dir, 'nope')).ids(), []);
      assert.equal(existsSync(join(dir, 'nope')), false, 'reading never creates the directory');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('skill summary and semver precedence', () => {
  it('SK5 the latest approved version is the highest approved by semver, not the newest registered', () => {
    const registry = new SkillRegistry();
    registry.save(record('1.0.0', { status: 'approved' }));
    registry.save(record('1.10.0', { status: 'approved' }));
    registry.save(record('2.0.0'));
    const summary = summarizeSkill(registry, 'discord-progress')!;
    assert.equal(summary.latestApproved, '1.10.0');
    assert.deepEqual(summary.versions.map((v) => v.version), ['1.0.0', '1.10.0', '2.0.0']);
    assert.equal(summarizeSkill(registry, 'unknown'), undefined);
  });

  it('orders pre-releases below their release and ignores build metadata', () => {
    assert.equal(compareSemver('1.0.0-rc.1', '1.0.0'), -1);
    assert.equal(compareSemver('1.0.0+a', '1.0.0+b'), 0);
    assert.equal(compareSemver('1.2.0', '1.10.0'), -1);
  });
});

describe('skill folder rule', () => {
  it('accepts the repository root and a relative folder, and refuses anything that leaves the repository', () => {
    assert.equal(checkSkillPath(undefined), '.');
    assert.equal(checkSkillPath('./'), '.');
    assert.equal(checkSkillPath('skills/progress/'), 'skills/progress');
    for (const bad of ['/etc', '../x', 'a/../b', 'a//b', 'a\\b', 'a b', 42]) assert.equal(checkSkillPath(bad), undefined, String(bad));
  });
});

describe('reading skill.yaml at a commit', () => {
  const source = (over: Partial<SkillSource>): SkillSource => ({
    resolveRef: async () => SHA,
    readFile: async () => 'id: x\n',
    ...over,
  });

  it('resolves a branch or tag, reads <path>/skill.yaml and returns the parsed mapping', async () => {
    const seen: string[] = [];
    const out = await fetchManifest(source({ readFile: async (_r, c, f) => (seen.push(`${c.slice(0, 7)} ${f}`), 'id: x\nversion: 1.0.0\n') }), 'https://h/r', 'skills/a', undefined, 'main');
    assert.deepEqual(out, { commit: SHA, raw: { id: 'x', version: '1.0.0' }, reasons: [] });
    assert.deepEqual(seen, ['ccccccc skills/a/skill.yaml']);
  });

  it('gives a reason the caller can act on for each failure', async () => {
    const noRef = await fetchManifest(source({ resolveRef: async () => undefined }), 'https://h/r', '.', undefined, 'nope');
    assert.match(noRef.reasons[0], /^commit: https:\/\/h\/r has no branch or tag named "nope"$/);
    const none = await fetchManifest(source({ readFile: async () => undefined }), 'https://h/r', '.', SHA, undefined);
    assert.match(none.reasons[0], /^skill\.yaml: there is no skill\.yaml at "\." in https:\/\/h\/r at ccccccccccc/);
    const badYaml = await fetchManifest(source({ readFile: async () => 'a: [unclosed' }), 'https://h/r', '.', SHA, undefined);
    assert.match(badYaml.reasons[0], /is not valid YAML/);
    const list = await fetchManifest(source({ readFile: async () => '- a\n- b\n' }), 'https://h/r', '.', SHA, undefined);
    assert.match(list.reasons[0], /is not a mapping of keys to values/);
    const nothing = await fetchManifest(source({}), 'https://h/r', '.', undefined, undefined);
    assert.deepEqual(nothing, { reasons: [] });
  });

  it('maps a source error to its reason, and reports an unreachable repository through warn', async () => {
    const tooLarge = await fetchManifest(source({ readFile: async () => { throw new SourceError('too_large', 'skill.yaml is too large'); } }), 'https://h/r', '.', SHA, undefined);
    assert.match(tooLarge.reasons[0], /^skill\.yaml: /);
    const warnings: string[] = [];
    const unreachable = await fetchManifest(source({ readFile: async () => { throw new Error('boom'); } }), 'https://h/r', '.', SHA, undefined, (m) => warnings.push(m));
    assert.match(unreachable.reasons[0], /^repo: cannot fetch https:\/\/h\/r;/);
    assert.deepEqual(warnings, ['could not read skill source https://h/r:']);
  });
});

// TSK-157 (§6.14 SK1, SK3, SK6, SK7): visibility, owner and retirement in the registry.
const privateRecord = (id: string, owner: string, version = '1.0.0', over: Partial<SkillVersionRecord> = {}): SkillVersionRecord =>
  record(version, { id, manifest: { ...manifest(version), id, visibility: 'private', owner } as unknown as SkillManifest, ...over });

describe('visibility and owner (SK1)', () => {
  it('a record written before visibility existed is a public skill with no owner', () => {
    const legacy = record('1.0.0');
    assert.equal(legacy.manifest.visibility, undefined);
    assert.equal(visibilityOf(legacy), 'public');
    assert.equal(ownerOf(legacy), undefined);
  });

  it('reads visibility and owner from the manifest, and a public skill has no owner even if one is written', () => {
    const p = privateRecord('print', 'higgins');
    assert.equal(visibilityOf(p), 'private');
    assert.equal(ownerOf(p), 'higgins');
    const odd = record('1.0.0', { manifest: { ...manifest('1.0.0'), visibility: 'public', owner: 'higgins' } as unknown as SkillManifest });
    assert.equal(ownerOf(odd), undefined);
  });

  it('shows visibility and owner in the summary', () => {
    const reg = new SkillRegistry();
    reg.save(record('1.0.0', { status: 'approved' }));
    reg.save(privateRecord('print', 'higgins', '1.0.0', { status: 'approved' }));
    assert.deepEqual([summarizeSkill(reg, 'discord-progress')!.visibility, summarizeSkill(reg, 'discord-progress')!.owner], ['public', undefined]);
    const s = summarizeSkill(reg, 'print')!;
    assert.deepEqual([s.visibility, s.owner, s.retired], ['private', 'higgins', false]);
  });

  it('refuses a version that would change the skill’s visibility or owner, and accepts one that keeps them', () => {
    const reg = new SkillRegistry();
    assert.equal(reg.identityIssue({ id: 'print', visibility: 'private', owner: 'higgins' }), undefined);
    reg.save(privateRecord('print', 'higgins'));
    assert.equal(reg.identityIssue({ id: 'print', visibility: 'private', owner: 'higgins' }), undefined);
    assert.match(reg.identityIssue({ id: 'print', visibility: 'private', owner: 'donna' })!, /private to higgins.*private to donna.*register a new skill/);
    assert.match(reg.identityIssue({ id: 'print', visibility: 'public' })!, /cannot make it public/);
    reg.save(record('1.0.0'));
    assert.match(reg.identityIssue({ id: 'discord-progress', visibility: 'private', owner: 'higgins' })!, /is public/);
    assert.equal(reg.identityIssue({ id: 'discord-progress', visibility: 'public' }), undefined);
  });

  it('who can see a private skill: admins and the owners of its owner agent (SK7)', () => {
    const priv = { visibility: 'private' as const, owner: 'higgins' };
    assert.equal(skillVisibleTo({ visibility: 'public' }, { admin: false, ownedAgents: [] }), true);
    assert.equal(skillVisibleTo(priv, { admin: true, ownedAgents: [] }), true);
    assert.equal(skillVisibleTo(priv, { admin: false, ownedAgents: ['higgins'] }), true);
    assert.equal(skillVisibleTo(priv, { admin: false, ownedAgents: ['donna'] }), false);
    assert.equal(skillVisibleTo(priv, { admin: false, ownedAgents: [] }), false);
  });
});

describe('retirement (SK6)', () => {
  it('retires every version, persists it, and a reload still shows it; retiring again changes nothing', () => {
    const dir = tmp();
    try {
      const reg = new SkillRegistry(dir);
      reg.save(record('1.0.0', { status: 'approved' }));
      reg.save(record('1.1.0', { status: 'approved' }));
      const changed = reg.retire('discord-progress', 'admin', 'replaced', new Date('2026-10-10T00:00:00Z'));
      assert.deepEqual(changed.map((r) => r.version), ['1.0.0', '1.1.0']);
      const again = new SkillRegistry(dir);
      assert.deepEqual(again.get('discord-progress', '1.1.0')!.retired, true);
      assert.deepEqual(
        [again.get('discord-progress', '1.1.0')!.retiredBy, again.get('discord-progress', '1.1.0')!.retiredAt, again.get('discord-progress', '1.1.0')!.retiredReason],
        ['admin', '2026-10-10T00:00:00.000Z', 'replaced'],
      );
      assert.deepEqual(again.retire('discord-progress', 'admin'), []);
      assert.deepEqual(new SkillRegistry().retire('nope', 'admin'), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a retired skill has no latest approved version and says so in the summary', () => {
    const reg = new SkillRegistry();
    reg.save(record('1.0.0', { status: 'approved' }));
    assert.equal(summarizeSkill(reg, 'discord-progress')!.latestApproved, '1.0.0');
    reg.retire('discord-progress', 'admin');
    const s = summarizeSkill(reg, 'discord-progress')!;
    assert.equal(s.latestApproved, null);
    assert.equal(s.retired, true);
    assert.equal(s.versions[0].retired, true);
    assert.equal(s.versions[0].status, 'approved');
  });
});

describe('retirement of a skill that is partly retired already (SK6)', () => {
  it('keeps the first retirement’s record, retires only what is not yet retired, and is retired only when every version is', () => {
    const reg = new SkillRegistry();
    reg.save(record('1.0.0', { status: 'approved' }));
    reg.retire('discord-progress', 'first-admin', 'old', new Date('2026-10-10T00:00:00Z'));
    reg.save(record('1.1.0', { status: 'approved' }));
    assert.equal(summarizeSkill(reg, 'discord-progress')!.retired, false, 'a newer version is not retired');
    assert.equal(summarizeSkill(reg, 'discord-progress')!.latestApproved, '1.1.0');
    const changed = reg.retire('discord-progress', 'second-admin', 'again', new Date('2026-10-11T00:00:00Z'));
    assert.deepEqual(changed.map((r) => r.version), ['1.1.0']);
    assert.deepEqual([reg.get('discord-progress', '1.0.0')!.retiredBy, reg.get('discord-progress', '1.0.0')!.retiredReason], ['first-admin', 'old']);
    assert.deepEqual([reg.get('discord-progress', '1.1.0')!.retiredBy, reg.get('discord-progress', '1.1.0')!.retiredReason], ['second-admin', 'again']);
    assert.equal(summarizeSkill(reg, 'discord-progress')!.retired, true);
  });
});

describe('who may adopt what (SK1, SK3)', () => {
  const reg = () => {
    const r = new SkillRegistry();
    r.save(record('1.0.0', { status: 'approved' }));
    r.save(record('1.1.0', { status: 'pending' }));
    r.save(privateRecord('print', 'higgins', '0.1.1', { status: 'approved' }));
    r.save(record('2.0.0', { id: 'old-skill', status: 'approved', manifest: { ...manifest('2.0.0'), id: 'old-skill' } as unknown as SkillManifest }));
    r.retire('old-skill', 'admin');
    return r;
  };

  it('an approved public version can be adopted by any agent', () => {
    const r = reg();
    const c = canAdopt(r, 'donna', 'discord-progress', '1.0.0');
    assert.equal(c.ok, true);
  });

  it('refuses unknown, pending, retired and another agent’s private skill, each with its own reason', () => {
    const r = reg();
    const why = (agent: string, id: string, v: string) => {
      const c = canAdopt(r, agent, id, v);
      return c.ok ? 'ok' : c.error;
    };
    assert.equal(why('donna', 'nope', '1.0.0'), 'not_found');
    assert.equal(why('donna', 'discord-progress', '9.9.9'), 'not_found');
    assert.equal(why('donna', 'discord-progress', '1.1.0'), 'skill_not_approved');
    assert.equal(why('donna', 'old-skill', '2.0.0'), 'skill_retired');
    assert.equal(why('donna', 'print', '0.1.1'), 'skill_private');
    assert.equal(why('higgins', 'print', '0.1.1'), 'ok');
  });

  it('an approved packaged skill can be adopted (A14, Sub-slice 2d)', () => {
    const r = new SkillRegistry();
    r.save(record('1.0.0', {
      id: 'pkg-skill',
      status: 'approved',
      packageHash: 'a'.repeat(64),
      manifest: { ...manifest('1.0.0'), id: 'pkg-skill' } as unknown as SkillManifest,
    }));
    const c = canAdopt(r, 'higgins', 'pkg-skill', '1.0.0');
    assert.equal(c.ok, true);
    if (c.ok) {
      assert.equal(c.record.id, 'pkg-skill');
      assert.equal(c.record.packageHash, 'a'.repeat(64));
    }
  });

  it('lists for an agent the public skills and its own private skills, never another agent’s, never retired or unapproved ones', () => {
    const r = reg();
    assert.deepEqual(availableTo(r, 'higgins').map((s) => [s.id, s.version]), [['discord-progress', '1.0.0'], ['print', '0.1.1']]);
    assert.deepEqual(availableTo(r, 'donna').map((s) => s.id), ['discord-progress']);
  });

  describe('skill human ownership, transfer, and group assignment (H4, H5, A18, A24)', () => {
    it('manages human owner across versions', () => {
      const r = new SkillRegistry();
      r.save(record('1.0.0', { id: 's1', owner: 'alice' }));
      r.save(record('1.1.0', { id: 's1', owner: 'alice' }));

      const summary = summarizeSkill(r, 's1');
      assert.equal(summary?.owner, 'alice');

      r.setOwner('s1', 'bob');
      assert.equal(summarizeSkill(r, 's1')?.owner, 'bob');
      assert.equal(r.get('s1', '1.0.0')?.owner, 'bob');
      assert.equal(r.get('s1', '1.1.0')?.owner, 'bob');
    });

    it('handles transfer request, accept, and cancel (A24)', () => {
      const r = new SkillRegistry();
      r.save(record('1.0.0', { id: 's2', owner: 'alice' }));

      r.requestTransfer('s2', 'bob', 'alice');
      const sPending = summarizeSkill(r, 's2');
      assert.equal(sPending?.transferPending?.recipient, 'bob');
      assert.equal(sPending?.transferPending?.requestedBy, 'alice');

      // Invalid recipient cannot accept
      assert.throws(() => r.acceptTransfer('s2', 'charlie'), /no pending transfer for recipient charlie/);

      // Recipient accepts
      r.acceptTransfer('s2', 'bob');
      const sAccepted = summarizeSkill(r, 's2');
      assert.equal(sAccepted?.owner, 'bob');
      assert.equal(sAccepted?.transferPending, undefined);

      // Cancellation
      r.requestTransfer('s2', 'charlie', 'bob');
      assert.ok(summarizeSkill(r, 's2')?.transferPending);
      r.cancelTransfer('s2');
      assert.equal(summarizeSkill(r, 's2')?.transferPending, undefined);
    });

    it('assigns and unassigns groups (H5, A18)', () => {
      const r = new SkillRegistry();
      r.save(record('1.0.0', { id: 's3', owner: 'alice' }));
      r.save(record('2.0.0', { id: 's3', owner: 'alice' }));

      r.assignGroup('s3', 'platform-devs');
      assert.equal(summarizeSkill(r, 's3')?.groupId, 'platform-devs');
      assert.equal(r.get('s3', '1.0.0')?.groupId, 'platform-devs');
      assert.equal(r.get('s3', '2.0.0')?.groupId, 'platform-devs');

      r.unassignGroup('s3');
      assert.equal(summarizeSkill(r, 's3')?.groupId, undefined);
      assert.equal(r.get('s3', '1.0.0')?.groupId, undefined);
    });

    it('manages publishing, auto-publishing of future versions, and unpublishing (H8, H9, A12, A13)', () => {
      const r = new SkillRegistry();
      r.save(record('1.0.0', { id: 's4', owner: 'alice', tests: 'passed', manifest: { ...record('1.0.0').manifest, visibility: 'private' } }));

      // Initially private and unpublished
      assert.equal(summarizeSkill(r, 's4')?.published, undefined);
      const nonOwnerAdopt1 = canAdopt(r, 'agent-bob', 's4', '1.0.0', { agentOwners: ['bob'] });
      assert.equal(nonOwnerAdopt1.ok, false);

      // SK1 (GAP-465): passed checks are not enough, even for the owner's own agent; a person approves the version.
      const early = canAdopt(r, 'agent-alice', 's4', '1.0.0', { agentOwners: ['alice'] });
      assert.equal(early.ok === false && early.error, 'skill_not_approved');
      const approve = (v: string) => r.save({ ...r.get('s4', v)!, status: 'approved' });
      approve('1.0.0');
      const ownerAdopt = canAdopt(r, 'agent-alice', 's4', '1.0.0', { agentOwners: ['alice'] });
      assert.equal(ownerAdopt.ok, true);

      // Request publish
      r.requestPublish('s4', 'alice', 'ready for team use');
      assert.equal(summarizeSkill(r, 's4')?.publishRequested?.requestedBy, 'alice');
      assert.equal(summarizeSkill(r, 's4')?.publishRequested?.notes, 'ready for team use');

      // Decide publish: approve
      const dec = r.decidePublish('s4', 'approve', 'admin', 'looks good');
      assert.equal(dec.ok, true);
      assert.equal(dec.status, 'published');
      assert.equal(summarizeSkill(r, 's4')?.published, true);
      assert.equal(summarizeSkill(r, 's4')?.publishRequested, undefined);

      // Non-owner can now adopt
      const nonOwnerAdopt2 = canAdopt(r, 'agent-bob', 's4', '1.0.0', { agentOwners: ['bob'] });
      assert.equal(nonOwnerAdopt2.ok, true);

      // H9: New versions of published skill automatically inherit published: true
      r.saveIfAbsent(record('1.1.0', { id: 's4', tests: 'passed', manifest: { ...record('1.1.0').manifest, visibility: 'private' } }));
      assert.equal(r.get('s4', '1.1.0')?.published, true);
      // SK1 (GAP-465) suspends the rest of H9: it is neither offered nor given before a person approves it.
      const later = canAdopt(r, 'agent-bob', 's4', '1.1.0', { agentOwners: ['bob'] });
      assert.equal(later.ok === false && later.error, 'skill_not_approved');
      assert.equal(summarizeSkill(r, 's4')?.latestApproved, '1.0.0');
      assert.deepEqual(availableTo(r, 'agent-bob', { agentOwners: ['bob'] }).map((s) => s.version), ['1.0.0']);
      approve('1.1.0');
      assert.equal(summarizeSkill(r, 's4')?.latestApproved, '1.1.0');
      assert.equal(canAdopt(r, 'agent-bob', 's4', '1.1.0', { agentOwners: ['bob'] }).ok, true);

      // Unpublish
      r.unpublish('s4', 'alice', 'deprecated');
      assert.equal(summarizeSkill(r, 's4')?.published, false);
      assert.equal(summarizeSkill(r, 's4')?.unpublishedReason, 'deprecated');
      assert.equal(canAdopt(r, 'agent-bob', 's4', '1.1.0', { agentOwners: ['bob'] }).ok, false);
      // Owner still adopts
      assert.equal(canAdopt(r, 'agent-alice', 's4', '1.1.0', { agentOwners: ['alice'] }).ok, true);

      // Group adoption: assigned group allows group members to adopt unpublished skill
      r.assignGroup('s4', 'team-alpha');
      assert.equal(canAdopt(r, 'agent-bob', 's4', '1.1.0', { agentOwners: ['bob'], userGroups: ['team-alpha'] }).ok, true);
    });

    it('SK1 an agent keeps the exact unapproved version it already has, and no other (GAP-465)', () => {
      const r = new SkillRegistry();
      for (const v of ['1.0.0', '1.1.0']) r.save(record(v, { id: 's5', owner: 'alice', tests: 'passed' }));
      const ctx = { agentOwners: ['alice'], current: [{ id: 's5', version: '1.0.0' }] };
      assert.equal(canAdopt(r, 'agent-alice', 's5', '1.0.0', ctx).ok, true);
      assert.equal(canAdopt(r, 'agent-alice', 's5', '1.1.0', ctx).ok, false, 'moving on needs approval');
      assert.equal(canAdopt(r, 'agent-bob', 's5', '1.0.0', { ...ctx, agentOwners: ['bob'] }).ok, false, 'having it is not a right to it (A12)');
      r.save({ ...r.get('s5', '1.0.0')!, status: 'rejected' });
      assert.equal(canAdopt(r, 'agent-alice', 's5', '1.0.0', ctx).ok, false, 'a rejected version is not kept');
    });

    it('enforces grant-backed content-owner authority across personal and team agents (D26)', () => {
      const r = new SkillRegistry();
      r.save(record('1.0.0', { id: 'priv-skill', owner: 'user:legacy', tests: 'passed', status: 'approved' }));

      // Grant-backed active content-owner (`user:stephanie`) overrides legacy `rec.owner`
      const resolveActive = () => 'user:stephanie';
      assert.equal(
        canAdopt(r, 'steph-personal', 'priv-skill', '1.0.0', {
          agentOwners: ['user:stephanie'],
          resolveSkillOwner: resolveActive,
        }).ok,
        true,
      );
      assert.equal(
        canAdopt(r, 'steph-team', 'priv-skill', '1.0.0', {
          agentOwners: ['user:stephanie'], // team accountable-lead
          resolveSkillOwner: resolveActive,
        }).ok,
        true,
      );
      assert.equal(
        canAdopt(r, 'other-team', 'priv-skill', '1.0.0', {
          agentOwners: ['user:other-lead'],
          resolveSkillOwner: resolveActive,
        }).ok,
        false,
      );
      // Outgoing owner is superseded by GrantStore active owner
      assert.equal(
        canAdopt(r, 'legacy-personal', 'priv-skill', '1.0.0', {
          agentOwners: ['user:legacy'],
          resolveSkillOwner: resolveActive,
        }).ok,
        false,
      );
      // During pending-revoked transfer (`resolveSkillOwner` returns `null`), private adoption is refused
      assert.equal(
        canAdopt(r, 'steph-personal', 'priv-skill', '1.0.0', {
          agentOwners: ['user:stephanie'],
          resolveSkillOwner: () => null,
        }).ok,
        false,
      );
    });

    it('surfaces declared dataClass and dataCategory on SkillSummary (#770)', () => {
      const r = new SkillRegistry();
      r.save(record('1.0.0', { id: 'gmail', manifest: { ...record('1.0.0').manifest, id: 'gmail', dataClass: 'protected', dataCategory: 'mail' } }));
      r.save(record('1.0.0', { id: 'tavily-search', manifest: { ...record('1.0.0').manifest, id: 'tavily-search', dataClass: 'public' } }));
      assert.equal(summarizeSkill(r, 'gmail')?.dataClass, 'protected');
      assert.equal(summarizeSkill(r, 'gmail')?.dataCategory, 'mail');
      assert.equal(summarizeSkill(r, 'tavily-search')?.dataClass, 'public');
      assert.equal(summarizeSkill(r, 'tavily-search')?.dataCategory, undefined);
    });
  });
});
