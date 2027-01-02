import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import {
  SKILL_DATA_CATEGORIES,
  SKILL_DATA_CLASSES,
  effectiveSkillDataClass,
  parallelToolsOf,
  skillActionHoldDefaults,
  skillDesignIssues,
  validateSkillManifest,
  type SkillManifest,
} from './skill.js';

const base = {
  id: 'discord-progress',
  version: '1.0.0',
  name: 'Discord progress',
  description: 'Renders a run’s progress as one live message.',
  language: 'python',
  entry: 'discord_progress',
};

const post = { id: 'post-message', route: 'discord', method: 'POST', path: '/channels/{id}/messages', hold: true };

function parse(over: Record<string, unknown> = {}): SkillManifest {
  const r = validateSkillManifest({ ...base, ...over });
  assert.ok(r.ok, r.ok ? '' : JSON.stringify(r.issues));
  return r.manifest;
}

describe('skill manifest: visibility, owner and actions (SK1, SK2)', () => {
  it('a manifest written before this change still validates: public, no owner, no actions', () => {
    const m = parse({ requires: { routes: ['discord'] } });
    assert.equal(m.visibility, 'public');
    assert.equal(m.owner, undefined);
    assert.deepEqual(m.actions, []);
    assert.deepEqual(skillDesignIssues(m), []);
  });

  it('accepts a private skill with an owner and actions that go through declared routes', () => {
    const m = parse({
      visibility: 'private',
      owner: 'higgins',
      requires: { routes: ['discord'] },
      actions: [post, { id: 'read-channel', route: 'discord', method: 'GET', path: '/channels/{id}', hold: false }],
    });
    assert.equal(m.visibility, 'private');
    assert.equal(m.owner, 'higgins');
    assert.deepEqual(m.actions.map((a) => [a.id, a.hold]), [['post-message', true], ['read-channel', false]]);
    assert.deepEqual(skillDesignIssues(m), []);
  });

  it('refuses an unknown visibility and a malformed owner', () => {
    assert.equal(validateSkillManifest({ ...base, visibility: 'shared' }).ok, false);
    assert.equal(validateSkillManifest({ ...base, visibility: 'private', owner: 'Not An Agent' }).ok, false);
  });

  it('refuses a private skill without an owner and a public skill with one', () => {
    const noOwner = skillDesignIssues(parse({ visibility: 'private' }));
    assert.ok(noOwner.some((i) => i.path === 'owner' && /must name its owner/.test(i.message)));
    const owned = skillDesignIssues(parse({ owner: 'higgins' }));
    assert.ok(owned.some((i) => i.path === 'owner' && /public skill has no owner/.test(i.message)));
  });

  it('refuses an action that declares no hold: there is no default (E9)', () => {
    const { hold: _hold, ...noHold } = post;
    const r = validateSkillManifest({ ...base, requires: { routes: ['discord'] }, actions: [noHold] });
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.issues.some((i) => i.path === 'actions.0.hold' && /no default/.test(i.message)), JSON.stringify(r.issues));
    assert.equal(validateSkillManifest({ ...base, actions: [{ ...post, hold: 'yes' }] }).ok, false);
  });

  it('refuses a malformed action: method, path, id and unknown keys', () => {
    for (const bad of [
      { ...post, method: 'FETCH' },
      { ...post, method: 'post' },
      { ...post, path: 'channels/1' },
      { ...post, path: '//discord.com/api' },
      { ...post, path: '/channels?x=1' },
      { ...post, path: '/a b' },
      { ...post, id: 'Post Message' },
      { ...post, token: 'abc' },
    ]) {
      assert.equal(validateSkillManifest({ ...base, actions: [bad] }).ok, false, JSON.stringify(bad));
    }
  });

  it('refuses an action through a route the skill does not declare', () => {
    const issues = skillDesignIssues(parse({ requires: { routes: ['github'] }, actions: [post] }));
    assert.ok(issues.some((i) => i.path === 'actions.0.route' && /does not declare/.test(i.message)));
  });

  it('refuses an action path that is a URL, and duplicate action ids', () => {
    const url = skillDesignIssues(parse({ requires: { routes: ['discord'] }, actions: [{ ...post, path: '/https://discord.com/x' }] }));
    assert.ok(url.some((i) => i.path === 'actions.0.path' && /URL/.test(i.message)));
    const dup = skillDesignIssues(parse({ requires: { routes: ['discord'] }, actions: [post, { ...post, method: 'PUT' }] }));
    assert.ok(dup.some((i) => i.path === 'actions' && /more than once/.test(i.message)));
  });

  it('SK1 L4 skill manifest smoke check schema and design issues', () => {
    // Optional on raw manifest: legacy/empty smoke still parses
    const mWithoutSmoke = parse({});
    assert.equal(mWithoutSmoke.smoke, undefined);

    // Valid smoke check
    const mWithSmoke = parse({
      smoke: { action: 'ping-pong', input: { count: 1 }, dryRun: true },
    });
    assert.deepEqual(mWithSmoke.smoke, { action: 'ping-pong', input: { count: 1 }, dryRun: true });

    // Invalid smoke check: non-kebab-case action
    assert.equal(validateSkillManifest({ ...base, smoke: { action: 'PingPong' } }).ok, false);

    // Actions declared, but smoke action not in actions
    const undeclaredAction = skillDesignIssues(parse({
      actions: [post],
      requires: { routes: ['discord'] },
      smoke: { action: 'unknown-action' },
    }));
    assert.ok(undeclaredAction.some((i) => i.path === 'smoke.action' && /not declared in actions/.test(i.message)));

    // Smoke action has hold: true but dryRun is not true
    const holdWithoutDryRun = skillDesignIssues(parse({
      actions: [post],
      requires: { routes: ['discord'] },
      smoke: { action: 'post-message' },
    }));
    assert.ok(holdWithoutDryRun.some((i) => i.path === 'smoke.dryRun' && /requires dryRun: true/.test(i.message)));

    // Smoke action has hold: true WITH dryRun: true
    const holdWithDryRun = skillDesignIssues(parse({
      actions: [post],
      requires: { routes: ['discord'] },
      smoke: { action: 'post-message', dryRun: true },
    }));
    assert.deepEqual(holdWithDryRun, []);

    // Smoke action with 0 declared actions is allowed
    const noActionsSmoke = skillDesignIssues(parse({
      smoke: { action: 'ping-pong' },
    }));
    assert.deepEqual(noActionsSmoke, []);
  });

  it('S23 (#369) accepts snake_case and kebab-case action ids and extracts per-action default holds', () => {
    const manifest = parse({
      requires: { routes: ['google-gmail'] },
      actions: [
        { id: 'send_email', route: 'google-gmail', method: 'POST', path: '/gmail/v1/users/{userId}/messages/send', hold: true },
        { id: 'search_mail', route: 'google-gmail', method: 'GET', path: '/gmail/v1/users/{userId}/messages', hold: false },
      ],
      smoke: { action: 'search_mail', input: { q: 'is:unread' } },
    });
    assert.deepEqual(skillDesignIssues(manifest), []);
    assert.deepEqual(skillActionHoldDefaults(manifest), {
      send_email: true,
      search_mail: false,
    });

    for (const badId of ['__proto__', '_send', 'send_', 'send__email', 'send--email', 'Send_Email']) {
      assert.equal(
        validateSkillManifest({ ...base, actions: [{ ...post, id: badId }] }).ok,
        false,
        `expected action id ${badId} to be rejected`,
      );
    }
  });
});

describe('RT8 SK2 tools that may run together', () => {
  const read = { id: 'find', route: 'discord', method: 'GET', path: '/find', hold: false };
  const requires = { routes: ['discord'] };
  const refusals = (over: Record<string, unknown>) => skillDesignIssues(parse({ requires, ...over })).filter((i) => i.path === 'parallelTools').map((i) => i.message);

  it('a skill whose every action is a read may name them; without the list nothing runs together', () => {
    const skill = parse({ requires, actions: [read, { ...read, id: 'peek', method: 'HEAD' }], parallelTools: ['find_event'] });
    assert.deepEqual(skillDesignIssues(skill), []);
    assert.deepEqual(parallelToolsOf(skill), ['find_event']);
    assert.deepEqual(parallelToolsOf(parse({ requires, actions: [read] })), []);
    assert.deepEqual(parallelToolsOf(undefined), []);
  });

  it('refuses a skill that declares any write, or no actions, and never reports its list', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const over = { actions: [read, { ...read, id: 'change', method }], parallelTools: ['find_event'] };
      assert.match(refusals(over)[0], new RegExp(`"change" is ${method}`));
      assert.deepEqual(parallelToolsOf(parse({ requires, ...over })), []);
    }
    assert.match(refusals({ parallelTools: ['find_event'] })[0], /declares none/);
  });

  it('refuses a name twice and a name no tool can have', () => {
    assert.match(refusals({ actions: [read], parallelTools: ['a', 'a'] })[0], /more than once/);
    assert.equal(validateSkillManifest({ ...base, actions: [], parallelTools: ['no spaces'] }).ok, false);
  });
});

describe('skill data classification for personal assistants (#770)', () => {
  it('AC1/AC2: validates dataClass and dataCategory and defaults omitted dataClass to protected on personal-assistant', () => {
    assert.deepEqual([...SKILL_DATA_CLASSES], ['protected', 'public']);
    assert.deepEqual([...SKILL_DATA_CATEGORIES], ['mail', 'calendar', 'files', 'health', 'finance', 'contacts', 'conversations']);

    const prot = parse({ dataClass: 'protected', dataCategory: 'mail' });
    assert.equal(prot.dataClass, 'protected');
    assert.equal(prot.dataCategory, 'mail');
    assert.deepEqual(skillDesignIssues(prot), []);
    assert.equal(effectiveSkillDataClass(prot, 'personal-assistant'), 'protected');

    const pub = parse({ dataClass: 'public' });
    assert.equal(pub.dataClass, 'public');
    assert.deepEqual(skillDesignIssues(pub), []);
    assert.equal(effectiveSkillDataClass(pub, 'personal-assistant'), 'public');

    const unmarked = parse({});
    assert.equal(unmarked.dataClass, undefined);
    assert.equal(effectiveSkillDataClass(unmarked, 'personal-assistant'), 'protected');
    assert.equal(effectiveSkillDataClass(unmarked, 'episodic'), 'protected');
    assert.equal(effectiveSkillDataClass(undefined, 'personal-assistant'), 'protected');
    assert.equal(effectiveSkillDataClass(unmarked, 'purpose-built'), 'public');

    assert.equal(validateSkillManifest({ ...base, dataClass: 'internal' }).ok, false);
    assert.equal(validateSkillManifest({ ...base, dataCategory: 'secrets' }).ok, false);

    const conflict = skillDesignIssues(parse({ dataClass: 'public', dataCategory: 'mail' }));
    assert.ok(conflict.some((i) => i.path === 'dataCategory' && /public skill/.test(i.message)));
  });

  it('AC4: verifies Donna reference skill set and repo example skill manifests', () => {
    const referenceCatalog: Array<{ yaml: string; expectedClass: 'protected' | 'public'; expectedCategory?: string }> = [
      {
        yaml: 'id: gmail\nversion: 1.0.0\nname: Gmail\ndescription: Mail\nlanguage: python\nentry: gmail_skill\ndataClass: protected\ndataCategory: mail\nrequires:\n  routes: [google-gmail]\nsmoke:\n  action: search-email-threads\n  input: {}\n',
        expectedClass: 'protected',
        expectedCategory: 'mail',
      },
      {
        yaml: 'id: calendar-google\nversion: 1.0.1\nname: Google Calendar\ndescription: Calendar\nlanguage: python\nentry: calendar_google\ndataClass: protected\ndataCategory: calendar\nrequires:\n  routes: [google-calendar]\nsmoke:\n  action: list-calendar-events\n  input: {}\n',
        expectedClass: 'protected',
        expectedCategory: 'calendar',
      },
      {
        yaml: 'id: google-drive\nversion: 1.0.0\nname: Google Drive\ndescription: Drive files\nlanguage: python\nentry: google_drive\ndataClass: protected\ndataCategory: files\nrequires:\n  routes: [google-drive]\nsmoke:\n  action: search-drive-files\n  input: {}\n',
        expectedClass: 'protected',
        expectedCategory: 'files',
      },
      {
        yaml: 'id: google-health\nversion: 1.0.1\nname: Google Health\ndescription: Health\nlanguage: python\nentry: google_health\ndataClass: protected\ndataCategory: health\nrequires:\n  routes: [google-health]\nsmoke:\n  action: get-daily-activity\n  input: {}\n',
        expectedClass: 'protected',
        expectedCategory: 'health',
      },
      {
        yaml: 'id: planning-center\nversion: 1.0.0\nname: Planning Center\ndescription: Church scheduling\nlanguage: python\nentry: planning_center\ndataClass: protected\nrequires:\n  routes: [planning-center]\nsmoke:\n  action: list-volunteer-schedules\n  input: {}\n',
        expectedClass: 'protected',
      },
      {
        yaml: 'id: print\nversion: 1.0.1\nname: Print\ndescription: Print\nlanguage: python\nentry: print_skill\ndataClass: protected\nrequires:\n  routes: [print]\nsmoke:\n  action: check-printer-health\n  input: {}\n  dryRun: true\n',
        expectedClass: 'protected',
      },
      {
        yaml: 'id: tavily-search\nversion: 1.0.0\nname: Tavily Search\ndescription: Web search\nlanguage: python\nentry: tavily_search\ndataClass: public\nrequires:\n  routes: [tavily]\nsmoke:\n  action: web-search\n  input: {}\n',
        expectedClass: 'public',
      },
      {
        yaml: 'id: action-scheduling\nversion: 1.1.0\nname: Factory schedules\ndescription: Schedules\nlanguage: python\nentry: factory_schedules\ndataClass: public\nrequires:\n  routes: []\nsmoke:\n  action: schedule-list\n  input: {}\n',
        expectedClass: 'public',
      },
    ];

    for (const entry of referenceCatalog) {
      const parsed = validateSkillManifest(parseYaml(entry.yaml));
      assert.ok(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.issues));
      assert.deepEqual(skillDesignIssues(parsed.manifest), []);
      assert.equal(effectiveSkillDataClass(parsed.manifest, 'personal-assistant'), entry.expectedClass, parsed.manifest.id);
      assert.equal(parsed.manifest.dataCategory, entry.expectedCategory, parsed.manifest.id);
    }

    const pingYaml = parseYaml(readFileSync(fileURLToPath(new URL('../../../examples/skills/e2e-ping/skill.yaml', import.meta.url)), 'utf8')) as Record<string, unknown>;
    const { spec: _s1, ...pingBody } = pingYaml;
    const pingParsed = validateSkillManifest(pingBody);
    assert.ok(pingParsed.ok);
    assert.equal(effectiveSkillDataClass(pingParsed.manifest, 'personal-assistant'), 'public');

    const connectYaml = parseYaml(readFileSync(fileURLToPath(new URL('../../../examples/skills/agent-connect/skill.yaml', import.meta.url)), 'utf8')) as Record<string, unknown>;
    const { spec: _s2, ...connectBody } = connectYaml;
    const connectParsed = validateSkillManifest(connectBody);
    assert.ok(connectParsed.ok);
    assert.equal(effectiveSkillDataClass(connectParsed.manifest, 'personal-assistant'), 'protected');
  });
});

describe('§6.20 AS6 a skill that calls an add-on (GAP-540)', () => {
  const act = { id: 'review', route: 'addon:fleet', method: 'POST', path: '/api/reviews/{id}', hold: false };
  it('declares its actions on the add-on\'s route, under the add-on action rules', () => {
    assert.deepEqual(skillDesignIssues(parse({ requires: { routes: ['addon:fleet'] }, actions: [act] })), []);
    assert.ok(skillDesignIssues(parse({ requires: { routes: ['addon:fleet'] }, actions: [{ ...act, path: '/api/*' }] })).some((i) => /AS6/.test(i.message)));
    const undeclared = validateSkillManifest({ ...base, requires: { routes: ['discord'] }, actions: [act] });
    assert.ok(!undeclared.ok || skillDesignIssues(undeclared.manifest).length, 'the route must be required');
    const reserved = validateSkillManifest({ ...base, requires: { routes: ['addon:api'] } });
    assert.ok(!reserved.ok || skillDesignIssues(reserved.manifest).length, 'a reserved name is no add-on');
  });
});
