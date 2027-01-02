import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCartridge } from './validate.js';
import { cartridgeSchema, memorySchema, memoryArchetype, secretName, WEBHOOK_SIGNING_PREFIX } from './schema.js';
import './system.test.js';


describe('cartridge connections (§6.11 K1)', () => {
  it('accepts declared provider connections with scopes and rejects unknown keys', () => {
    const ok = cartridgeSchema.safeParse({
      connections: [
        { provider: 'google', scopes: ['https://www.googleapis.com/auth/calendar'] },
        { provider: 'google-service-account', scopes: ['https://www.googleapis.com/auth/devstorage.read_write'] },
      ],
    });
    assert.equal(ok.success, true);
    assert.equal(cartridgeSchema.safeParse({ connections: [{ provider: 'google', refreshToken: 'x' }] }).success, false);
    assert.equal(cartridgeSchema.safeParse({ connections: [{ provider: 'Not A Slug' }] }).success, false);
  });
});

const repoAgents = fileURLToPath(new URL('../../../agents', import.meta.url));

/** A cartridge on disk. AM1: one that declares no memory gets a default archetype unless `bare` (to test the refusal). */
function fixture(files: Record<string, string>, bare = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'cartridge-'));
  const withArchetype = { ...files };
  if (!bare) {
    if (withArchetype['cartridge.yaml'] !== undefined && !/^memory:/m.test(withArchetype['cartridge.yaml'])) {
      withArchetype['cartridge.yaml'] = `${withArchetype['cartridge.yaml'].replace(/\n*$/, '\n')}memory:\n  archetype: purpose-built\n`;
    } else if (withArchetype['cartridge.yaml'] === undefined && withArchetype['memory.yaml'] === undefined) {
      withArchetype['memory.yaml'] = 'archetype: purpose-built\n';
    }
  }
  for (const [name, body] of Object.entries(withArchetype)) {
    writeFileSync(join(dir, name), body);
  }
  return dir;
}

const valid = {
  'soul.md': '# Soul\n\nEcho fixture.\n',
  'surface.yaml': 'triggers:\n  - type: http\n    path: /wake\n',
  'secrets.manifest.yaml': 'requires:\n  - API_KEY\n',
  'artifact.yaml': 'kind: oci\nref: oci://example/echo:latest\n',
  'bench.yaml': 'cases:\n  - id: smoke\n    input: {q: 1}\n    expect: {contains: ["1"]}\n',
};

describe('validateCartridge', () => {
  it('accepts a complete cartridge', () => {
    const dir = fixture(valid);
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('rejects a missing surface.yaml', () => {
    const { 'surface.yaml': _, ...rest } = valid;
    const dir = fixture(rest);
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, false);
      assert.ok(result.issues.some((i) => i.message.includes('missing')));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('rejects plaintext secret values', () => {
    const dir = fixture({
      ...valid,
      'secrets.manifest.yaml': 'requires:\n  - API_KEY\nvalue: sk-live-super-secret\n',
    });
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, false);
      assert.ok(result.issues.some((i) => /plaintext secret/i.test(i.message) || /unrecognized key/i.test(i.message)));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('accepts a discord surface trigger', () => {
    const dir = fixture({
      ...valid,
      'surface.yaml': 'triggers:\n  - type: discord\n',
    });
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('rejects .env in the cartridge', () => {
    const dir = fixture({ ...valid, '.env': 'API_KEY=abc\n' });
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, false);
      assert.ok(result.issues.some((i) => i.message.includes('env files are forbidden')));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('bench suite', () => {
  it('is optional by default', () => {
    const { 'bench.yaml': _, ...rest } = valid;
    const dir = fixture(rest);
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('rejects duplicate case ids and unknown expectation keys when provided', () => {
    const dir = fixture({ ...valid, 'bench.yaml': 'cases:\n  - id: a\n  - id: a\n    expect: {judge: llm}\n' });
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, false);
      assert.ok(result.issues.some((i) => /unique/.test(i.message)));
      assert.ok(result.issues.some((i) => /judge|unrecognized/i.test(i.message)));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('unified cartridge.yaml', () => {
  const unifiedValid = {
    'soul.md': '# Soul\n\nUnified cartridge persona.\n',
    'cartridge.yaml': `schemaVersion: "1.0"
id: test-agent
name: "Test Agent"
role: "Automation"
triggers:
  - type: http
    path: /wake
  - type: cron
    schedule: "0 9 * * 1-5"
secrets:
  requires:
    - API_KEY
    - name: SLACK_TOKEN
      description: "Slack OAuth Bot Token"
persistence:
  prefix: "test-agent-state"
compute:
  kind: oci
  ref: "ghcr.io/org/test-agent:latest"
`,
  };

  it('accepts a valid unified cartridge without bench.yaml', () => {
    const dir = fixture(unifiedValid);
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('accepts a valid unified cartridge with bench.yaml', () => {
    const dir = fixture({
      ...unifiedValid,
      'bench.yaml': 'cases:\n  - id: smoke\n    input: { test: true }\n    expect: { status: DONE }\n',
    });
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('accepts compute with localCommand and no ref (TSK-342)', () => {
    const dir = fixture({
      ...unifiedValid,
      'cartridge.yaml': unifiedValid['cartridge.yaml'].replace(
        'compute:\n  kind: oci\n  ref: "ghcr.io/org/test-agent:latest"',
        'compute:\n  localCommand:\n    - python3\n    - agent.py',
      ),
    });
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('rejects plaintext secrets in cartridge.yaml', () => {
    const dir = fixture({
      ...unifiedValid,
      'cartridge.yaml': `${unifiedValid['cartridge.yaml']}token: "secret-token-value"\n`,
    });
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, false);
      assert.ok(result.issues.some((i) => /plaintext secret|unrecognized key/i.test(i.message)));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('rejects missing soul or prompt in unified cartridge', () => {
    const dir = fixture({ 'cartridge.yaml': unifiedValid['cartridge.yaml'] });
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, false);
      assert.ok(result.issues.some((i) => /missing soul\.md/i.test(i.message)));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('rejects when referenced prompt file does not exist', () => {
    const dir = fixture({
      'cartridge.yaml': `${unifiedValid['cartridge.yaml']}prompt: "./nonexistent.md"\n`,
    });
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, false);
      assert.ok(result.issues.some((i) => /does not exist/i.test(i.message)));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('repo example cartridges', () => {
  const ids = ['examples/echo-agent', 'examples/llm-summarizer', 'examples/starter-python'];

  for (const id of ids) {
    it(`validates agents/${id}`, () => {
      const result = validateCartridge(join(repoAgents, id));
      assert.equal(result.ok, true, `${id}: ${JSON.stringify(result.issues, null, 2)}`);
    });
  }
});

describe('gated vs ungated secrets & capabilities', () => {
  it('classifies legacy 1.0 requires as ungated', async () => {
    const { classifySecrets } = await import('./schema.js');
    const res = classifySecrets({ requires: ['DISCORD_BOT_TOKEN', 'API_KEY'] });
    assert.deepEqual(res.ungated, ['DISCORD_BOT_TOKEN', 'API_KEY']);
    assert.deepEqual(res.gated, []);
    assert.deepEqual(res.all, ['DISCORD_BOT_TOKEN', 'API_KEY']);
  });

  it('classifies explicit ungated and gated secrets', async () => {
    const { classifySecrets } = await import('./schema.js');
    const res = classifySecrets({
      ungated: ['BOOT_CONFIG_SECRET'],
      gated: ['PROD_DB_PASSWORD', 'FINANCIAL_LEDGER_KEY'],
    });
    assert.deepEqual(res.ungated, ['BOOT_CONFIG_SECRET']);
    assert.deepEqual(res.gated, ['PROD_DB_PASSWORD', 'FINANCIAL_LEDGER_KEY']);
    assert.deepEqual(res.all, ['BOOT_CONFIG_SECRET', 'PROD_DB_PASSWORD', 'FINANCIAL_LEDGER_KEY']);
  });

  it('handles item objects with gate: gated in requires', async () => {
    const { classifySecrets } = await import('./schema.js');
    const res = classifySecrets({
      requires: [
        'BOOT_SECRET',
        { name: 'GATED_SECRET', description: 'Gated', gate: 'gated' },
        { name: 'NORMAL_SECRET', description: 'Ungated', gate: 'ungated' },
      ],
    });
    assert.deepEqual(res.ungated, ['BOOT_SECRET', 'NORMAL_SECRET']);
    assert.deepEqual(res.gated, ['GATED_SECRET']);
  });

  it('validates a cartridge with gated secrets in cartridge.yaml', () => {
    const dir = fixture({
      'cartridge.yaml': `
schemaVersion: "1.0"
id: "gated-agent"
name: "Gated Agent"
role: "Security Tester"
triggers:
  - type: http
    path: /wake
secrets:
  ungated:
    - PUBLIC_API_KEY
  gated:
    - HIGH_SECURITY_KEY
compute:
  kind: managed
  ref: "managed:gated-agent"
`,
      'soul.md': '# Gated Agent\n',
    });
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('validates a cartridge with gated skills/capabilities', () => {
    const dir = fixture({
      'cartridge.yaml': `
schemaVersion: "1.0"
id: "skilled-agent"
name: "Skilled Agent"
role: "Worker"
triggers:
  - type: http
    path: /wake
skills:
  - id: safe-tool
    gate: ungated
  - id: dangerous-tool
    gate: gated
compute:
  kind: managed
  ref: "managed:skilled-agent"
`,
      'soul.md': '# Skilled Agent\n',
    });
    try {
      const result = validateCartridge(dir);
      assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});


describe('typed credential declarations (§6.11 K5.1)', () => {
  it('accepts an optional source and description on secrets.requires entries, and plain names still validate', async () => {
    const { cartridgeSchema } = await import('./schema.js');
    const base = { schemaVersion: '1.0', id: 'typed', triggers: [{ type: 'http', path: '/wake' }] };
    assert.equal(cartridgeSchema.safeParse({ ...base, secrets: { requires: ['DISCORD_BOT_TOKEN', { name: 'API_KEY' }] } }).success, true);
    const typed = cartridgeSchema.safeParse({
      ...base,
      secrets: { requires: [{ name: 'DISCORD_BOT_TOKEN', source: 'discord', description: 'Bot login' }] },
    });
    assert.equal(typed.success, true);
    assert.equal(cartridgeSchema.safeParse({ ...base, secrets: { requires: [{ name: 'X_TOKEN', source: 'Not A Slug' }] } }).success, false);
  });

  it('secretDeclarations lists each declared secret once, with source and description', async () => {
    const { secretDeclarations } = await import('./schema.js');
    const out = secretDeclarations({
      requires: ['GITHUB_TOKEN', { name: 'DISCORD_BOT_TOKEN', source: 'discord', description: 'Bot login' }, 'not valid'],
      gated: [{ name: 'GITHUB_TOKEN', source: 'github', gate: 'gated' }],
    });
    assert.deepEqual(out, [
      { name: 'GITHUB_TOKEN', source: 'github' },
      { name: 'DISCORD_BOT_TOKEN', source: 'discord', description: 'Bot login' },
    ]);
    assert.deepEqual(secretDeclarations(undefined), []);
  });
});

describe('skills & triad governance declarations', () => {
  it('validates enriched skills with system, secretRef, hold, and injection', async () => {
    const { cartridgeSchema } = await import('./schema.js');
    const base = {
      schemaVersion: '1.0',
      id: 'triad-agent',
      triggers: [{ type: 'http', path: '/wake' }],
    };
    const res = cartridgeSchema.safeParse({
      ...base,
      skills: [
        {
          id: 'feature-request',
          name: 'Feature Request Filing',
          description: 'Structured GitHub issue creation',
          system: 'GitHub Issues',
          secretRef: 'GITHUB_TOKEN',
          hold: 'none',
          injection: 'gatekeeper-egress',
        },
        {
          id: 'email-triage',
          name: 'Email Triage & Send',
          description: 'Draft and send emails',
          system: 'Microsoft Graph API',
          secretRef: 'HOTMAIL_OAUTH',
          hold: 'Required for sending; drafting is autonomous',
        },
        {
          id: 'legacy-skill',
          description: 'Compact format skill without triad metadata',
        },
      ],
    });
    assert.equal(res.success, true);
  });
});

describe('memory archetype declarations (§GAP-115, §TSK-029)', () => {
  it('accepts valid memory archetypes (ephemeral, episodic, workspace)', () => {
    assert.equal(memoryArchetype.safeParse('ephemeral').success, true);
    assert.equal(memoryArchetype.safeParse('episodic').success, true);
    assert.equal(memoryArchetype.safeParse('workspace').success, true);

    // Rejects unknown or obsolete archetype names
    assert.equal(memoryArchetype.safeParse('infinite').success, false);
    assert.equal(memoryArchetype.safeParse('type1').success, false);
    assert.equal(memoryArchetype.safeParse('durable').success, false);
    assert.equal(memoryArchetype.safeParse('').success, false);
  });

  it('validates memory configurations with archetypes and bounds', () => {
    const ephemeral = memorySchema.safeParse({ archetype: 'ephemeral' });
    assert.equal(ephemeral.success, true);

    const episodic = memorySchema.safeParse({
      archetype: 'episodic',
      retentionDays: 30,
      maxMessages: 20,
      maxChars: 24000,
    });
    assert.equal(episodic.success, true);

    const workspace = memorySchema.safeParse({
      archetype: 'workspace',
      prefix: 'proj-',
      retentionDays: 90,
      enabled: true,
    });
    assert.equal(workspace.success, true);
  });

  it('rejects invalid memory bounds and unknown properties', () => {
    // Non-positive integers
    assert.equal(memorySchema.safeParse({ archetype: 'episodic', retentionDays: 0 }).success, false);
    assert.equal(memorySchema.safeParse({ archetype: 'episodic', retentionDays: -5 }).success, false);
    assert.equal(memorySchema.safeParse({ archetype: 'episodic', maxMessages: 0 }).success, false);
    assert.equal(memorySchema.safeParse({ archetype: 'episodic', maxChars: -100 }).success, false);

    // Non-integers
    assert.equal(memorySchema.safeParse({ archetype: 'episodic', retentionDays: 14.5 }).success, false);

    // Empty prefix
    assert.equal(memorySchema.safeParse({ archetype: 'workspace', prefix: '' }).success, false);

    // Unknown properties (strict)
    assert.equal(memorySchema.safeParse({ archetype: 'episodic', syncMode: 's3' }).success, false);
  });

  it('validates memory block in unified cartridgeSchema', () => {
    const base = {
      schemaVersion: '1.0',
      id: 'memory-agent',
      triggers: [{ type: 'http', path: '/wake' }],
    };

    const validCartridge = cartridgeSchema.safeParse({
      ...base,
      memory: {
        archetype: 'episodic',
        retentionDays: 30,
        maxMessages: 20,
        maxChars: 24000,
      },
    });
    assert.equal(validCartridge.success, true);

    const invalidCartridge = cartridgeSchema.safeParse({
      ...base,
      memory: {
        archetype: 'unknown-archetype',
      },
    });
    assert.equal(invalidCartridge.success, false);
  });
});


describe('AM1 every cartridge declares its archetype', () => {
  it('refuses a cartridge.yaml or a multi-file cartridge without memory.archetype', () => {
    const unified = fixture({ 'cartridge.yaml': 'schemaVersion: "1.0"\nid: x\nname: X\nprompt: soul.md\n', 'soul.md': '# X\n' }, true);
    const legacy = fixture({ ...valid }, true);
    try {
      for (const dir of [unified, legacy]) {
        const r = validateCartridge(dir);
        assert.equal(r.ok, false);
        assert.ok(r.issues.some((i) => i.message.includes('memory.archetype is required')), JSON.stringify(r.issues));
      }
    } finally {
      rmSync(unified, { recursive: true, force: true });
      rmSync(legacy, { recursive: true, force: true });
    }
  });

  it('AM1 accepts the archetype under persistence (the alias of memory)', () => {
    const dir = fixture({ 'cartridge.yaml': 'schemaVersion: "1.0"\nid: x\nname: X\nprompt: soul.md\npersistence:\n  enabled: true\n  archetype: purpose-built\n', 'soul.md': '# X\n' }, true);
    try {
      const r = validateCartridge(dir);
      assert.equal(r.ok, true, JSON.stringify(r.issues));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AM1 accepts a cartridge.yaml whose archetype is declared in memory.yaml beside it', () => {
    const dir = fixture({ 'cartridge.yaml': 'schemaVersion: "1.0"\nid: x\nname: X\nprompt: soul.md\n', 'soul.md': '# X\n', 'memory.yaml': 'archetype: team-member\n' }, true);
    try {
      const r = validateCartridge(dir);
      assert.equal(r.ok, true, JSON.stringify(r.issues));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts the three archetypes and resolves the pre-AM1 names as aliases', async () => {
    const { canonicalArchetype } = await import('./schema.js');
    for (const a of ['purpose-built', 'personal-assistant', 'team-member']) assert.equal(memoryArchetype.safeParse(a).success, true);
    assert.equal(canonicalArchetype('ephemeral'), 'purpose-built');
    assert.equal(canonicalArchetype('episodic'), 'personal-assistant');
    assert.equal(canonicalArchetype('workspace'), 'team-member');
    assert.equal(canonicalArchetype('chatbot'), undefined);
  });
});

describe('D11 / D30 / S2b agent kind (personal vs team)', () => {
  it('accepts personal and team kinds, optional accountableLead on team, and rejects invalid kind or accountableLead on personal', async () => {
    const { parseAgentKind } = await import('./schema.js');
    assert.equal(parseAgentKind('personal'), 'personal');
    assert.equal(parseAgentKind('team'), 'team');
    assert.equal(parseAgentKind('shared'), undefined);
    assert.equal(parseAgentKind(undefined), undefined);

    assert.equal(cartridgeSchema.safeParse({ kind: 'personal' }).success, true);
    assert.equal(cartridgeSchema.safeParse({ kind: 'team', accountableLead: 'user:sarah' }).success, true);
    assert.equal(cartridgeSchema.safeParse({ kind: 'team' }).success, true);
    assert.equal(cartridgeSchema.safeParse({ kind: 'shared' }).success, false);
    assert.equal(cartridgeSchema.safeParse({ kind: 'personal', accountableLead: 'user:sarah' }).success, false);
    assert.equal(cartridgeSchema.safeParse({ accountableLead: 'user:sarah' }).success, false);
  });
});


describe('S1 the names of configured webhook signing secrets are the factory\'s own (GAP-555)', () => {
  it('nothing may declare one', () => {
    assert.equal(secretName.safeParse(`${WEBHOOK_SIGNING_PREFIX}NOVA_CI_HOOK`).success, false);
    for (const name of ['OPS_WEBHOOK_SECRET', 'MY_WEBHOOK_SIGNING_KEY']) assert.equal(secretName.safeParse(name).success, true, name);
  });
});
