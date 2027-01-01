import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyModelsRemoval,
  effectiveAgentModels,
  PolicyStore,
  validateEnv,
  validatePolicy,
  type AgentPolicy,
} from './index.js';
import { ECS_OVERRIDES_LIMIT, ECS_OVERRIDES_MAX, evaluatePolicyEnvBudget } from '@beercanlabs/factory-contract';

describe('validatePolicy: model fields', () => {
  it('permits valid currentModel, primaryModel, and secondaryModel', () => {
    const raw = {
      routes: ['models'],
      models: ['m1', 'm2', 'm3'],
      currentModel: 'm1',
      primaryModel: 'm1',
      secondaryModel: 'm2',
    };
    const res = validatePolicy(raw);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.policy.currentModel, 'm1');
      assert.equal(res.policy.primaryModel, 'm1');
      assert.equal(res.policy.secondaryModel, 'm2');
    }
  });

  it('deduplicates models preserving order', () => {
    const raw = {
      routes: ['models'],
      models: ['m1', 'm2', 'm1', 'm3', 'm2'],
    };
    const res = validatePolicy(raw);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.policy.models, ['m1', 'm2', 'm3']);
    }
  });

  it('rejects secondaryModel equal to effective primaryModel', () => {
    const raw = {
      routes: ['models'],
      models: ['m1', 'm2'],
      primaryModel: 'm1',
      secondaryModel: 'm1',
    };
    const res = validatePolicy(raw);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error, 'secondaryModel cannot equal primaryModel');
    }
  });

  it('rejects secondaryModel equal to effective primaryModel when primaryModel is defaulted', () => {
    const raw = {
      routes: ['models'],
      models: ['m1', 'm2'],
      secondaryModel: 'm1',
    };
    const res = validatePolicy(raw);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error, 'secondaryModel cannot equal primaryModel');
    }
  });

  it('rejects secondaryModel not present in models', () => {
    const raw = {
      routes: ['models'],
      models: ['m1', 'm2'],
      primaryModel: 'm1',
      secondaryModel: 'm3',
    };
    const res = validatePolicy(raw);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error, 'secondaryModel must be in models');
    }
  });

  it('rejects currentModel not present in models', () => {
    const raw = {
      routes: ['models'],
      models: ['m1', 'm2'],
      currentModel: 'm3',
    };
    const res = validatePolicy(raw);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error, 'currentModel must be in models');
    }
  });

  it('rejects primaryModel not present in models', () => {
    const raw = {
      routes: ['models'],
      models: ['m1', 'm2'],
      primaryModel: 'm3',
    };
    const res = validatePolicy(raw);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error, 'primaryModel must be in models');
    }
  });

  it('accepts currentModel and primaryModel both null when models is non-empty', () => {
    const raw = {
      routes: ['models'],
      models: ['m1'],
      currentModel: null,
      primaryModel: null,
    };
    const res = validatePolicy(raw);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.policy.currentModel, null);
      assert.equal(res.policy.primaryModel, null);
    }
  });

  it('rejects if currentModel is null but primaryModel is not null', () => {
    const raw = {
      routes: ['models'],
      models: ['m1'],
      currentModel: null,
      primaryModel: 'm1',
    };
    const res = validatePolicy(raw);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error, 'currentModel and primaryModel must both be null when either is null');
    }
  });

  it('rejects if primaryModel is null but currentModel is not null', () => {
    const raw = {
      routes: ['models'],
      models: ['m1'],
      currentModel: 'm1',
      primaryModel: null,
    };
    const res = validatePolicy(raw);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error, 'currentModel and primaryModel must both be null when either is null');
    }
  });

  it('rejects secondaryModel if currentModel and primaryModel are null', () => {
    const raw = {
      routes: ['models'],
      models: ['m1', 'm2'],
      currentModel: null,
      primaryModel: null,
      secondaryModel: 'm2',
    };
    const res = validatePolicy(raw);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error, 'secondaryModel must be undefined when currentModel and primaryModel are null');
    }
  });

  it('rejects null currentModel/primaryModel if models is empty or undefined', () => {
    const raw = {
      routes: ['models'],
      models: [],
      currentModel: null,
      primaryModel: null,
    };
    const res = validatePolicy(raw);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error, 'models must be a non-empty array when models are unset');
    }
  });
});

describe('effectiveAgentModels', () => {
  it('returns defaultModel when policy.models is undefined', () => {
    const res = effectiveAgentModels({ routes: [] }, 'claude-haiku-4-5');
    assert.deepEqual(res, {
      approvedModels: ['claude-haiku-4-5'],
      usesDefault: true,
      currentModel: 'claude-haiku-4-5',
      primaryModel: 'claude-haiku-4-5',
      secondaryModel: undefined,
    });
  });

  it('returns empty when policy.models is empty array', () => {
    const res = effectiveAgentModels({ routes: [], models: [] }, 'claude-haiku-4-5');
    assert.deepEqual(res, {
      approvedModels: [],
      usesDefault: false,
      currentModel: null,
      primaryModel: null,
      secondaryModel: undefined,
    });
  });

  it('defaults primaryModel to models[0] and currentModel to primaryModel on legacy policy', () => {
    const res = effectiveAgentModels({ routes: [], models: ['m1', 'm2'] }, 'claude-haiku-4-5');
    assert.deepEqual(res, {
      approvedModels: ['m1', 'm2'],
      usesDefault: false,
      currentModel: 'm1',
      primaryModel: 'm1',
      secondaryModel: undefined,
    });
  });

  it('returns explicit slots when set', () => {
    const res = effectiveAgentModels({
      routes: [],
      models: ['m1', 'm2', 'm3'],
      currentModel: 'm3',
      primaryModel: 'm1',
      secondaryModel: 'm2',
    });
    assert.deepEqual(res, {
      approvedModels: ['m1', 'm2', 'm3'],
      usesDefault: false,
      currentModel: 'm3',
      primaryModel: 'm1',
      secondaryModel: 'm2',
    });
  });
});

describe('applyModelsRemoval (§6.9 M2 transitions)', () => {
  it('returns unchanged clone if policy has no models', () => {
    const p: AgentPolicy = { routes: ['test'] };
    const res = applyModelsRemoval(p, ['m1']);
    assert.deepEqual(res, p);
  });

  it('removes models and deletes model slots if no models remain (reverts to default)', () => {
    const p: AgentPolicy = {
      routes: ['models'],
      models: ['m1'],
      currentModel: 'm1',
      primaryModel: 'm1',
    };
    const res = applyModelsRemoval(p, ['m1']);
    assert.equal(res.models, undefined);
    assert.equal(res.currentModel, undefined);
    assert.equal(res.primaryModel, undefined);
    assert.equal(res.secondaryModel, undefined);
  });

  it('resolves legacy policy before removing: if current === primary removed with secondary present', () => {
    const p: AgentPolicy = {
      routes: ['models'],
      models: ['m1', 'm2', 'm3'],
      secondaryModel: 'm2',
    };
    // Prior effective: current = m1, primary = m1. Removing m1 promotes m2 to both current and primary, clearing secondary
    const res = applyModelsRemoval(p, ['m1']);
    assert.deepEqual(res.models, ['m2', 'm3']);
    assert.equal(res.currentModel, 'm2');
    assert.equal(res.primaryModel, 'm2');
    assert.equal(res.secondaryModel, undefined);
  });

  it('Case A: current === primary retired, secondary unset -> leaves current and primary null', () => {
    const p: AgentPolicy = {
      routes: ['models'],
      models: ['m1', 'm2'],
      currentModel: 'm1',
      primaryModel: 'm1',
    };
    const res = applyModelsRemoval(p, ['m1']);
    assert.deepEqual(res.models, ['m2']);
    assert.equal(res.currentModel, null);
    assert.equal(res.primaryModel, null);
    assert.equal(res.secondaryModel, undefined);
  });

  it('Case A: current === primary retired, secondary set -> promotes secondary to current and primary, unsets secondary', () => {
    const p: AgentPolicy = {
      routes: ['models'],
      models: ['m1', 'm2', 'm3'],
      currentModel: 'm1',
      primaryModel: 'm1',
      secondaryModel: 'm2',
    };
    const res = applyModelsRemoval(p, ['m1']);
    assert.deepEqual(res.models, ['m2', 'm3']);
    assert.equal(res.currentModel, 'm2');
    assert.equal(res.primaryModel, 'm2');
    assert.equal(res.secondaryModel, undefined);
  });

  it('Case B: current !== primary retired -> current becomes primary, primary and secondary unchanged', () => {
    const p: AgentPolicy = {
      routes: ['models'],
      models: ['m1', 'm2', 'm3'],
      currentModel: 'm2',
      primaryModel: 'm1',
      secondaryModel: 'm3',
    };
    const res = applyModelsRemoval(p, ['m2']);
    assert.deepEqual(res.models, ['m1', 'm3']);
    assert.equal(res.currentModel, 'm1');
    assert.equal(res.primaryModel, 'm1');
    assert.equal(res.secondaryModel, 'm3');
  });

  it('Case C: primary !== current, primary retired -> primary becomes current (secondary unchanged if !== current)', () => {
    const p: AgentPolicy = {
      routes: ['models'],
      models: ['m1', 'm2', 'm3'],
      currentModel: 'm2',
      primaryModel: 'm1',
      secondaryModel: 'm3',
    };
    const res = applyModelsRemoval(p, ['m1']);
    assert.deepEqual(res.models, ['m2', 'm3']);
    assert.equal(res.currentModel, 'm2');
    assert.equal(res.primaryModel, 'm2');
    assert.equal(res.secondaryModel, 'm3');
  });

  it('Case C: primary !== current, primary retired -> primary becomes current, clearing secondary if secondary === current', () => {
    const p: AgentPolicy = {
      routes: ['models'],
      models: ['m1', 'm2'],
      currentModel: 'm2',
      primaryModel: 'm1',
      secondaryModel: 'm2',
    };
    const res = applyModelsRemoval(p, ['m1']);
    assert.deepEqual(res.models, ['m2']);
    assert.equal(res.currentModel, 'm2');
    assert.equal(res.primaryModel, 'm2');
    assert.equal(res.secondaryModel, undefined);
  });

  it('secondary retired -> secondary becomes unset, current and primary unchanged', () => {
    const p: AgentPolicy = {
      routes: ['models'],
      models: ['m1', 'm2', 'm3'],
      currentModel: 'm1',
      primaryModel: 'm1',
      secondaryModel: 'm2',
    };
    const res = applyModelsRemoval(p, ['m2']);
    assert.deepEqual(res.models, ['m1', 'm3']);
    assert.equal(res.currentModel, 'm1');
    assert.equal(res.primaryModel, 'm1');
    assert.equal(res.secondaryModel, undefined);
  });
});

describe('PolicyStore ephemeral policies (E1.4)', () => {
  it('an ephemeral policy is served but never written, and forgetEphemeral never drops a stored one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'policy-ephemeral-'));
    try {
      const store = new PolicyStore(dir);
      store.setEphemeral('juror.helper.1', { routes: ['models'], models: ['m'] });
      assert.deepEqual(store.get('juror.helper.1'), { routes: ['models'], models: ['m'] });
      assert.deepEqual(readdirSync(dir), []);
      // A change while the helper works (a model retired, for one) is not written either, and it still ends with the run.
      store.set('juror.helper.1', { routes: ['models'] });
      assert.deepEqual(store.get('juror.helper.1'), { routes: ['models'] });
      assert.deepEqual(readdirSync(dir), []);
      store.forgetEphemeral('juror.helper.1');
      assert.equal(store.has('juror.helper.1'), false);
      store.set('kept', { routes: [] });
      store.forgetEphemeral('kept');
      assert.equal(store.has('kept'), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GAP-255 policy env', () => {
  const ok = (env: unknown) => validatePolicy({ routes: [], env }).ok;
  it('accepts the SDLC_* settings agentic-sdlc registers', () => {
    assert.ok(ok({ SDLC_FLEET_CONFIG: '{"repos":{}}', SDLC_APPROVALS_URL: 'https://f/api/v1/agents/c/holds', SDLC_APPROVALS_FALLBACK: 'github', SDLC_GLOBAL_STATE_URL: 'https://f/api/v1/fleet/state' }));
  });
  it('is an allow-list: names the factory, runtimes, shim or platform use are refused', () => {
    for (const name of ['FACTORY_URL', 'PATH', 'GITHUB_BASE_URL', 'DISCORD_BASE_URL', 'OPENAI_BASE_URL', 'MEMORY_PREFIX', 'MEMORY_STORE_URI', 'AGENT_ID', 'GIT_SSH_COMMAND', 'BASH_ENV', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'SDLC_', 'lower']) {
      assert.equal(ok({ [name]: 'x' }), false, name);
    }
  });
  it('refuses credential-like names and values, control characters, non-text and oversized env', () => {
    for (const name of ['SDLC_BOT_TOKEN', 'SDLC_DB_PASSWORD', 'SDLC_GH_PAT', 'SDLC_OPENAI_KEY', 'SDLC_DB_PASS', 'SDLC_DSN', 'SDLC_SESSION']) assert.equal(ok({ [name]: 'x' }), false, name);
    const shaped = ['ghp' + '_' + 'A1'.repeat(10), 'eyJ' + 'abcdef.' + 'eyJabcdef.' + 'sig', 'https://u:' + 'pw' + '@db.example', '-----BEGIN ' + 'PRIVATE KEY-----'];
    for (const value of shaped) assert.equal(ok({ SDLC_X: value }), false, value.slice(0, 12));
    // Real-looking tokens are refused wherever they start a word; ordinary repo names that merely contain `sk-` are not.
    const tokens = ['sk' + '-proj' + 'A1b2C3d4E5f6G7h8', 'key=' + 'xai' + '-' + 'Z9y8X7w6V5u4', 'AKIA' + 'ABCDEFGHIJKLMNOP', 'x ' + 'xoxb' + '-1234-5678-abcd', 'github_pat_' + '11ABCDEFG0123456789'];
    for (const value of tokens) assert.equal(ok({ SDLC_X: value }), false, value.slice(0, 12));
    for (const repo of ['BeerCanLabs/task-scheduler', 'acme/risk-analysis', 'acme/kiosk-frontend', 'acme/Disk-Cleanup-tool', 'acme/ASK-everything1']) {
      assert.ok(ok({ SDLC_PLAN_INTAKE_REPO: repo, SDLC_FLEET_CONFIG: JSON.stringify({ repos: { [repo]: {} } }) }), repo);
    }
    for (const value of ['a\u0000b', 'a\nb', 'a\u001bb']) assert.equal(ok({ SDLC_X: value }), false, JSON.stringify(value));
    assert.equal(ok({ SDLC_X: 1 }), false);
    assert.equal(ok([]), false);
    assert.equal(ok({ SDLC_X: 'y'.repeat(6001) }), false);
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`SDLC_V${i}`, 'x']));
    assert.equal(ok(many), false);
  });
  it('counts the size in serialized UTF-8 bytes against the ECS RunTask budget, not characters', () => {
    const { maxEnvSerializedBytes } = evaluatePolicyEnvBudget([], { routes: [] });
    const entryFraming = Buffer.byteLength(JSON.stringify({ name: 'SDLC_X', value: '' }), 'utf8');
    const maxAscii = maxEnvSerializedBytes - entryFraming;
    assert.ok(ok({ SDLC_X: 'y'.repeat(maxAscii) }));
    assert.equal(ok({ SDLC_X: 'y'.repeat(maxAscii + 1) }), false);
    const maxEuros = Math.floor(maxAscii / 3);
    assert.ok(ok({ SDLC_X: '\u20ac'.repeat(maxEuros) }));
    assert.equal(ok({ SDLC_X: '\u20ac'.repeat(maxEuros + 1) }), false);
  });

  it('GAP-300: rejects JSON-escaped SDLC_* values and many-var framing overhead that would break ECS RunTask 8 KiB overrides', () => {
    // Escaped quotes inside a JSON string add 1 byte per `"` even when raw UTF-8 bytes are under 6,000.
    const quotedJson = JSON.stringify(Object.fromEntries(Array.from({ length: 340 }, (_, i) => [`r${i}`, 'main'])));
    assert.ok(Buffer.byteLength(quotedJson, 'utf8') < 6000, 'raw payload is below old 6,000-byte cap');
    const quotedRes = validatePolicy({ routes: [], env: { SDLC_FLEET_CONFIG: quotedJson, SDLC_NOTE: 'secret-sentinel-should-never-appear' } });
    assert.equal(quotedRes.ok, false);
    if (!quotedRes.ok) {
      assert.match(quotedRes.error, new RegExp(`${ECS_OVERRIDES_MAX}-byte ECS RunTask budget \\(${ECS_OVERRIDES_LIMIT}-byte limit\\)`));
      assert.match(quotedRes.error, /largest: SDLC_FLEET_CONFIG/);
      assert.equal(quotedRes.error.includes('secret-sentinel-should-never-appear'), false);
    }

    // 32 small variables under 6,000 raw bytes exceed the ECS budget once per-entry JSON framing is counted.
    const many = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`SDLC_V${String(i).padStart(2, '0')}`, 'x'.repeat(160)]));
    const rawTotal = Object.entries(many).reduce((sum, [k, v]) => sum + k.length + v.length, 0);
    assert.ok(rawTotal < 6000);
    const manyRes = validatePolicy({ routes: [], env: many });
    assert.equal(manyRes.ok, false);
    if (!manyRes.ok) {
      assert.match(manyRes.error, /largest: SDLC_V00/);
    }
  });

  it('GAP-300: reserves non-rebuilt <ROUTE>_BASE_URL and standalone validateEnv headroom', () => {
    const nearLimit = 'a'.repeat(5300);
    assert.equal(validatePolicy({ routes: [], env: { SDLC_X: nearLimit } }).ok, true);
    const withManyRoutes = validatePolicy({
      routes: ['models', 'github-git', 'factory-spend', 'jira', 'linear', 'slack'],
      env: { SDLC_X: nearLimit },
    });
    assert.equal(withManyRoutes.ok, false);
    if (!withManyRoutes.ok) {
      assert.match(withManyRoutes.error, /SDLC_X/);
    }
    const standaloneErr = validateEnv({ SDLC_X: nearLimit });
    assert.ok(standaloneErr);
    assert.match(standaloneErr, /SDLC_X/);
  });
});

describe('add-on grants in a policy (§6.20 AS6, GAP-540)', () => {
  const grant = { fleet: { actions: [{ method: 'GET', path: '/api/products', hold: false }] } };
  it('keeps a well formed grant and refuses one that is not', () => {
    const ok = validatePolicy({ routes: ['models'], addons: grant });
    assert.deepEqual(ok.ok && ok.policy.addons, grant);
    assert.equal(validatePolicy({ routes: ['models'], addons: { fleet: { actions: [{ method: 'GET', path: '/*', hold: false }] } } }).ok, false);
    assert.equal(validatePolicy({ routes: ['models'], addons: { fleet: { actions: [{ method: 'GET', path: '/api' }] } } }).ok, false, 'hold must be said');
  });
  it('an add-on is never granted as a route or a host', () => {
    for (const r of ['addons', 'addon:fleet']) assert.equal(validatePolicy({ routes: ['models', r] }).ok, false, r);
    for (const h of ['factory-addon-fleet', 'factory-addon-fleet.factory.internal', '*.factory-addon-fleet.x']) assert.equal(validatePolicy({ routes: ['models'], hosts: [h] }).ok, false, h);
  });
});
