// TSK-264 (DESIGN_AUTHORITY.md CF1): an agent's soul, roles and memory settings are an optional section of its
// configuration record. They are strict on input, never change the hash of a record that has none, and never carry a
// prototype key.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applySettingsChange, changedParts, parseFacts, parseMemory, parseRoles, parseSoul, parseTriggers, MAX_FACT_CHARS, MAX_FACTS, MAX_SOUL_CHARS } from './agent-settings.js';
import { configHash, type ConfigContent } from './config-store.js';

const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

describe('CF1 a record with no settings keeps the hash it had before settings existed', () => {
  // Captured from the code before this change, so a change to the hash of any existing record (and so any config version
  // or image tag) fails here.
  const donna: ConfigContent = {
    agentId: 'donna',
    source: { repo: 'https://github.com/beercanlabs/SM-donna', commit: 'a'.repeat(40) },
    skills: [{ id: 'print', version: '0.1.1' }],
    policy: { routes: ['google-calendar'], budgetUsd: { perDay: 5 } },
    owners: ['cloudflare:dale@example.com'],
  };
  it('the hash of existing content is unchanged', () => {
    assert.equal(configHash(donna), '06a2c75b6cde2e292d44b2729241564f17d5da9062ac9faf4ed9dd630c04120e');
    assert.equal(configHash({ agentId: 'x', source: {}, skills: [], policy: null }), '147faf14dcac5bdd8f8e68d7f917fffd5c2e303754df19093cb4df2c68429be5');
  });
  it('an empty section hashes as no section, and a section changes the hash', () => {
    assert.equal(configHash({ ...donna, agent: {} }), configHash(donna));
    assert.notEqual(configHash({ ...donna, agent: { soul: 'x' } }), configHash(donna));
    assert.notEqual(configHash({ ...donna, agent: { soul: 'x' } }), configHash({ ...donna, agent: { soul: 'y' } }));
    assert.notEqual(configHash({ ...donna, agent: { memory: { archetype: 'team-member' } } }), configHash({ ...donna, agent: { memory: { archetype: 'purpose-built' } } }));
  });
  it('the hash does not depend on key order', () => {
    const a = configHash({ ...donna, agent: { roles: [{ name: 'Family', skills: { gmail: { allow: [], deny: ['*'] }, print: { allow: ['*'], deny: [] } } }] } });
    const b = configHash({ ...donna, agent: { roles: [{ skills: { print: { deny: [], allow: ['*'] }, gmail: { deny: ['*'], allow: [] } }, name: 'Family' }] } });
    assert.equal(a, b);
  });
});

describe('CF1 roles are refused when badly formed, never silently dropped', () => {
  const good = [{ name: 'Family', description: 'Immediate family', skills: { 'google-calendar': { allow: ['*'] }, gmail: { deny: ['*'] } } }];
  it('accepts roles and reads them sorted, with allow and deny lists', () => {
    const r = parseRoles([...good, { name: 'Cousin', skills: { print: { allow: ['print:send'] } } }]);
    assert.ok(r.ok);
    assert.deepEqual(plain(r.roles.map((x) => x.name)), ['Cousin', 'Family']);
    assert.deepEqual(plain(r.roles[1].skills.gmail), { allow: [], deny: ['*'] });
  });
  const bad: Array<[string, unknown, RegExp]> = [
    ['not a list', { Family: {} }, /list of at most/],
    ['a bad name', [{ name: 'Fam ily', skills: { a: { allow: ['*'] } } }], /needs a name/],
    ['two names that differ only in case', [{ name: 'Family', skills: { a: { allow: ['*'] } } }, { name: 'family', skills: { a: { allow: ['*'] } } }], /defined twice/],
    ['a skill that is not an id', [{ name: 'F', skills: { '../x': { allow: ['*'] } } }], /not a skill id/],
    ['the prototype key', [{ name: 'F', skills: JSON.parse('{"__proto__":{"allow":["*"]}}') }], /not a skill id/],
    ['a rule that says nothing', [{ name: 'F', skills: { a: {} } }], /allows and denies nothing/],
    ['actions that are not names', [{ name: 'F', skills: { a: { allow: ['a b'] } } }], /not a plain name/],
    ['no skills map', [{ name: 'F' }], /needs a skills map/],
    ['too many roles', Array.from({ length: 51 }, (_, i) => ({ name: `R${i}`, skills: { a: { allow: ['*'] } } })), /at most 50/],
  ];
  for (const [what, input, why] of bad) {
    it(`refuses ${what}`, () => {
      const r = parseRoles(input);
      assert.ok(!r.ok);
      assert.match(r.error, why);
    });
  }
});

describe('CF1 memory and soul', () => {
  it('memory takes one of the three archetypes and two bounded numbers, and nothing else', () => {
    assert.deepEqual(parseMemory({ archetype: 'team-member', maxMessages: 20 }), { ok: true, memory: { archetype: 'team-member', maxMessages: 20 } });
    for (const m of [null, 'x', { archetype: 'ephemeral' }, {}, { archetype: 'team-member', secret: 1 }, { archetype: 'team-member', maxChars: 0 }, { archetype: 'team-member', maxChars: 1.5 }]) {
      assert.equal(parseMemory(m).ok, false, JSON.stringify(m));
    }
  });
  it('soul is non-empty text of bounded size', () => {
    assert.ok(parseSoul('# Soul').ok);
    for (const s of ['', '   ', 3, null, 'a\0b', 'x'.repeat(MAX_SOUL_CHARS + 1)]) assert.equal(parseSoul(s).ok, false, String(s).slice(0, 10));
    assert.ok(parseSoul('x'.repeat(MAX_SOUL_CHARS)).ok);
  });
});

describe('CF1 a change replaces what it names, null removes it, and anything else is refused', () => {
  it('merges onto the current section', () => {
    const a = applySettingsChange(undefined, { soul: 'one' });
    assert.ok(a.ok);
    const b = applySettingsChange(a.settings, { memory: { archetype: 'purpose-built' } });
    assert.ok(b.ok);
    assert.deepEqual(b.settings, { soul: 'one', memory: { archetype: 'purpose-built' } });
    const c = applySettingsChange(b.settings, { soul: null });
    assert.ok(c.ok);
    assert.deepEqual(c.settings, { memory: { archetype: 'purpose-built' } });
    const d = applySettingsChange(c.settings, { memory: null });
    assert.ok(d.ok);
    assert.deepEqual(d.settings, {}, 'nothing left: back to the repository');
  });
  it('refuses unknown keys, an empty change, and a non-object', () => {
    for (const c of [{}, { owners: ['x'] }, { soul: 'a', policy: {} }, null, [], 'x']) assert.equal(applySettingsChange(undefined, c).ok, false, JSON.stringify(c));
  });
  it('does not touch the current section when the change is refused', () => {
    const current = { soul: 'keep' };
    assert.equal(applySettingsChange(current, { soul: 'ok', roles: 'bad' }).ok, false);
    assert.deepEqual(current, { soul: 'keep' });
  });
  it('says which parts changed, by name only', () => {
    assert.deepEqual(changedParts({ soul: 'a' }, { soul: 'b', memory: { archetype: 'team-member' } }), ['soul', 'memory']);
    assert.deepEqual(changedParts(undefined, undefined), []);
    assert.deepEqual(changedParts({ soul: 'a' }, { soul: 'a' }), []);
  });
  it('#961: runtime settings only narrow: background tasks and excluded tools, checked and sorted', () => {
    const a = applySettingsChange(undefined, { runtime: { backgroundTasks: { enabled: false, maxConcurrent: 1 }, excludeTools: ['b_tool', 'a-tool', 'b_tool'] } });
    assert.ok(a.ok);
    assert.deepEqual(a.settings.runtime, { backgroundTasks: { enabled: false, maxConcurrent: 1 }, excludeTools: ['a-tool', 'b_tool'] });
    assert.equal(applySettingsChange(undefined, { runtime: { other: 1 } }).ok, false);
    assert.equal(applySettingsChange(undefined, { runtime: { backgroundTasks: { enabled: 'no' } } }).ok, false);
    assert.equal(applySettingsChange(undefined, { runtime: { backgroundTasks: { maxConcurrent: 9 } } }).ok, false);
    assert.equal(applySettingsChange(undefined, { runtime: { excludeTools: ['bad name'] } }).ok, false);
    const empty = applySettingsChange(undefined, { runtime: {} });
    assert.ok(empty.ok);
    assert.equal('runtime' in empty.settings, false);
    assert.deepEqual(changedParts(undefined, a.settings), ['runtime']);
  });
  it('accepts an IANA timezone and refuses an unknown one', () => {
    const a = applySettingsChange(undefined, { timezone: 'America/Phoenix' });
    assert.ok(a.ok);
    assert.equal(a.settings.timezone, 'America/Phoenix');
    assert.equal(applySettingsChange(undefined, { timezone: 'Not/AZone' }).ok, false);
    const b = applySettingsChange(a.settings, { timezone: null });
    assert.ok(b.ok);
    assert.equal('timezone' in b.settings, false);
    assert.deepEqual(changedParts({ timezone: 'America/Los_Angeles' }, { timezone: 'America/Phoenix' }), ['timezone']);
  });
  it('#552: keeps standing facts in order, trims them, and refuses a bad, duplicate or oversized one', () => {
    const a = applySettingsChange(undefined, { facts: [{ subject: '  Board   president ', fact: ' Bruce is President. ', source: 'Dale' }, { subject: 'VIP', fact: 'John McFarlane' }] });
    assert.ok(a.ok);
    assert.deepEqual(a.settings.facts, [{ subject: 'Board president', fact: 'Bruce is President.', source: 'Dale' }, { subject: 'VIP', fact: 'John McFarlane' }]);
    assert.deepEqual(changedParts(undefined, a.settings), ['facts']);
    for (const bad of [
      'x',
      [{ subject: 'a' }],
      [{ fact: 'b' }],
      [{ subject: 'a', fact: 'b', extra: 1 }],
      [{ subject: 'a', fact: 'b' }, { subject: 'A', fact: 'B' }],
      [{ subject: 'a', fact: 'x'.repeat(MAX_FACT_CHARS + 1) }],
      [{ subject: 'a', fact: 'bell\u0007' }],
      Array.from({ length: MAX_FACTS + 1 }, (_, i) => ({ subject: `s${i}`, fact: 'f' })),
      Array.from({ length: 20 }, (_, i) => ({ subject: `s${i}`, fact: 'f'.repeat(MAX_FACT_CHARS) })),
    ]) assert.equal(parseFacts(bad).ok, false, JSON.stringify(bad).slice(0, 80));
    const blank = applySettingsChange(undefined, { facts: [{ subject: 'a', fact: 'b', source: '  ' }] });
    assert.ok(blank.ok);
    assert.deepEqual(blank.settings.facts, [{ subject: 'a', fact: 'b' }], 'a blank source is no source');
    const b = applySettingsChange(a.settings, { facts: [] });
    assert.ok(b.ok);
    assert.equal('facts' in b.settings, false, 'an empty list removes them');
    const c = applySettingsChange(a.settings, { facts: null });
    assert.ok(c.ok && !('facts' in c.settings));
  });
});

describe('CF1 a webhook trigger names its signing secret and never holds it (GAP-555)', () => {
  it('accepts one webhook in the shape a cartridge uses, and an empty list or null removes it', () => {
    const triggers = [{ type: 'webhook', secretRef: 'CI_HOOK', path: '/hooks/ci' }];
    const a = applySettingsChange({ soul: 'x' }, { triggers });
    assert.ok(a.ok);
    assert.deepEqual(a.settings, { soul: 'x', triggers });
    for (const none of [null, []]) {
      const b = applySettingsChange(a.settings, { triggers: none });
      assert.ok(b.ok);
      assert.deepEqual(b.settings, { soul: 'x' });
    }
  });

  it('refuses another kind, a second one, a value in place of a name, and anything it does not know', () => {
    const ok = { type: 'webhook', secretRef: 'CI_HOOK' };
    for (const bad of [
      'webhook', {}, [ok, ok], [null], [{ type: 'webhook' }], [{ type: 'cron', schedule: '0 8 * * *' }], [{ type: 'discord', secretRef: 'BOT' }],
      [{ ...ok, secretRef: 'a-secret-value' }], [{ ...ok, secretRef: 'A'.repeat(65) }], [{ ...ok, secretRef: 'WEBHOOK_SIGNING_NOVA' }],
      [{ ...ok, secret: 'value' }], [{ ...ok, path: 'hooks' }], [{ ...ok, path: '/a?b=c' }],
    ]) assert.equal(parseTriggers(bad).ok, false, JSON.stringify(bad).slice(0, 80));
  });
});
