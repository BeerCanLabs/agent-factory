import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TOPOLOGY, TOPOLOGY_STATES, placementFor, validateTopology, type Topology } from './topology.js';

const clone = (): Topology => JSON.parse(JSON.stringify(DEFAULT_TOPOLOGY));

describe('topology contract (#638)', () => {
  it('the default topology is valid and names the four buildings and six states', () => {
    const t = validateTopology(DEFAULT_TOPOLOGY);
    assert.deepEqual(t.buildings.map((b) => b.label), ['Barracks', 'The Factory', 'Treasury', 'Infirmary']);
    assert.deepEqual(Object.keys(t.stateRules).sort(), [...TOPOLOGY_STATES].sort());
  });

  it('places an ordinary agent by the six signed-off rules', () => {
    const at = (s: (typeof TOPOLOGY_STATES)[number]) => placementFor(DEFAULT_TOPOLOGY, 'higgins', s);
    assert.deepEqual(at('sleeping'), { state: 'sleeping', building: 'barracks', presence: 'bunk' });
    assert.deepEqual(at('idle'), { state: 'idle', building: 'barracks', presence: 'roaming' });
    assert.deepEqual(at('working'), { state: 'working', building: 'factory', presence: 'roaming' });
    assert.deepEqual(at('hold'), { state: 'hold', building: 'factory', presence: 'roaming' });
    assert.deepEqual(at('out_of_budget'), { state: 'out_of_budget', building: 'treasury', presence: 'roaming', indicator: '$!' });
    assert.deepEqual(at('unhealthy'), { state: 'unhealthy', building: 'infirmary', presence: 'roaming', indicator: 'ERR' });
  });

  it('a station overrides the location and keeps the metadata', () => {
    assert.deepEqual(placementFor(DEFAULT_TOPOLOGY, 'skippy', 'working'), {
      state: 'working',
      building: 'factory',
      presence: 'stationary',
      station: { role: 'Factory Manager', desk: 'factory-desk' },
    });
    assert.equal(placementFor(DEFAULT_TOPOLOGY, 'finley', 'sleeping').building, 'treasury');
  });

  it('a stationed agent that is out of budget or unhealthy stays at the desk with the indicator (assumption A2)', () => {
    const budget = placementFor(DEFAULT_TOPOLOGY, 'finley', 'out_of_budget');
    assert.equal(budget.building, 'treasury');
    assert.equal(budget.presence, 'stationary');
    assert.equal(budget.indicator, '$!');
    const sick = placementFor(DEFAULT_TOPOLOGY, 'skippy', 'unhealthy');
    assert.equal(sick.building, 'factory');
    assert.equal(sick.indicator, 'ERR');
  });

  it('rejects a topology that is missing a state rule, names an unlisted building, or doubles a station', () => {
    const missing = clone();
    delete (missing.stateRules as Partial<Topology['stateRules']>).hold;
    assert.throws(() => validateTopology(missing), /hold/);
    const unlisted = clone();
    unlisted.buildings = unlisted.buildings.filter((b) => b.id !== 'infirmary');
    assert.throws(() => validateTopology(unlisted), /unlisted building infirmary/);
    const doubled = clone();
    doubled.stations.push({ ...doubled.stations[0]! });
    assert.throws(() => validateTopology(doubled), /two stations/);
    assert.throws(() => validateTopology({ ...clone(), extra: true }));
  });
});
