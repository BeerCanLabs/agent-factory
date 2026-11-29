import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_UNKNOWN_ROUTES_HEADROOM_BYTES,
  ECS_OVERRIDES_LIMIT,
  ECS_OVERRIDES_MAX,
  FACTORY_FIXED_ENV_HEADROOM_BYTES,
  MIN_KNOWN_ROUTES_HEADROOM_BYTES,
  ecsEnvEntryBytes,
  estimateFactoryEcsHeadroomBytes,
  estimateNonRebuiltRoutesBytes,
  evaluatePolicyEnvBudget,
  serializeEcsOverrides,
} from './ecs-env-budget.js';

describe('ecs-env-budget (GAP-300 / TSK-381)', () => {
  it('measures exact UTF-8 byte length of serialized containerOverrides and individual entries', () => {
    const env = {
      SDLC_A: '{"k":"v"}',
      SDLC_EURO: '€'.repeat(10),
    };
    const { json, bytes } = serializeEcsOverrides('agent-container', env);
    assert.equal(bytes, Buffer.byteLength(json, 'utf8'));
    assert.ok(bytes > json.length, 'UTF-8 multi-byte characters count as 3 bytes, not 1 JS char');

    const wrapper = Buffer.byteLength(JSON.stringify({ containerOverrides: [{ name: 'agent-container', environment: [] }] }), 'utf8');
    const sumEntries = ecsEnvEntryBytes('SDLC_A', env.SDLC_A) + ecsEnvEntryBytes('SDLC_EURO', env.SDLC_EURO) + 1;
    assert.equal(bytes, wrapper + sumEntries);
  });

  it('counts JSON escaping overhead for quotes and backslashes inside SDLC_* values', () => {
    const plain = 'a'.repeat(4000);
    const quoted = JSON.stringify(Object.fromEntries(Array.from({ length: 160 }, (_, i) => [`repo_${i}`, 'main'])));
    assert.ok(Buffer.byteLength(quoted, 'utf8') < plain.length);
    const evalPlain = evaluatePolicyEnvBudget([['SDLC_FLEET_CONFIG', plain]], { routes: [] });
    const evalQuoted = evaluatePolicyEnvBudget([['SDLC_FLEET_CONFIG', quoted]], { routes: [] });
    // Quoted JSON gains 1 byte per escaped quote (`\"`) and backslash (`\\`), closing the raw-vs-serialized gap.
    const expectedEscapes = (quoted.match(/["\\]/g) ?? []).length;
    assert.equal(
      evalQuoted.serializedEntriesBytes - evalQuoted.rawBytes,
      22 + expectedEscapes,
    );
    assert.equal(evalPlain.serializedEntriesBytes - evalPlain.rawBytes, 22);
  });

  it('accounts for per-variable JSON framing overhead across many small variables', () => {
    const entries = Array.from({ length: 32 }, (_, i) => [`SDLC_V${String(i).padStart(2, '0')}`, 'x'.repeat(170)] as const);
    const ev = evaluatePolicyEnvBudget(entries, { routes: [] });
    // Raw bytes: 32 * (8 + 170) = 5696 (under the old 6000 cap), but 32 entries add 32*22 + 31 commas = 735 framing bytes.
    assert.equal(ev.rawBytes, 5696);
    assert.equal(ev.serializedEntriesBytes, 5696 + 32 * 22 + 31);
    assert.equal(ev.overBudget, true);
    assert.equal(ev.projectedOverridesBytes > ECS_OVERRIDES_MAX, true);
  });

  it('reserves non-rebuilt <ROUTE>_BASE_URL headroom above the minimum baseline when routes grow', () => {
    assert.equal(estimateNonRebuiltRoutesBytes(undefined), DEFAULT_UNKNOWN_ROUTES_HEADROOM_BYTES);
    assert.equal(estimateNonRebuiltRoutesBytes([]), MIN_KNOWN_ROUTES_HEADROOM_BYTES);
    assert.equal(estimateNonRebuiltRoutesBytes(['github', 'notion']), MIN_KNOWN_ROUTES_HEADROOM_BYTES);

    const manyCustomRoutes = ['models', 'github-git', 'factory-spend', 'jira', 'linear', 'slack'];
    const customBytes = estimateNonRebuiltRoutesBytes(manyCustomRoutes);
    assert.ok(customBytes > DEFAULT_UNKNOWN_ROUTES_HEADROOM_BYTES);
    assert.equal(
      estimateFactoryEcsHeadroomBytes({ routes: manyCustomRoutes }),
      FACTORY_FIXED_ENV_HEADROOM_BYTES + customBytes,
    );
  });

  it('sorts largest entries by serialized byte size descending without exposing values', () => {
    const ev = evaluatePolicyEnvBudget(
      [
        ['SDLC_SMALL', 'abc'],
        ['SDLC_QUOTES', '"'.repeat(200)],
        ['SDLC_RAW_LONG', 'a'.repeat(300)],
        ['SDLC_TINY', 'x'],
      ],
      { routes: [] },
    );
    assert.equal(ev.limitBytes, ECS_OVERRIDES_LIMIT);
    assert.equal(ev.budgetBytes, ECS_OVERRIDES_MAX);
    // SDLC_QUOTES: 200 raw -> 400 serialized value + 33 framing = 433; SDLC_RAW_LONG: 300 + 35 framing = 335.
    assert.deepEqual(
      ev.largest.map((l) => l.name),
      ['SDLC_QUOTES', 'SDLC_RAW_LONG', 'SDLC_SMALL'],
    );
  });
});
