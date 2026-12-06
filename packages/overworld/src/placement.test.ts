import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TOPOLOGY, placementFor, type Placement, type Topology, type TopologyBuildingId, type TopologyState } from '@beercanlabs/factory-contract';
import { EMPTY_CTA, EMPTY_PROMPT } from './a11y.js';
import { createOverworldClient, loadOverworldSnapshot, type OverworldAgentRecord } from './client.js';
import { BUILDINGS, SCREEN, blocked, buildingById, buildingInterior, deskSeat, insideRect, overlapsRect } from './layout.js';
import { agentRect, applySnapshot, createWorld, daleRect, step, tick, walkTo, type World } from './movement.js';
import { BLINK_PERIOD_TICKS, renderFrame, type Painter } from './render.js';

function recorder() {
  const texts: string[] = [];
  const fills: { color: unknown; x: number; y: number; w: number; h: number }[] = [];
  const p: Painter = {
    fillStyle: '', font: '', textAlign: 'left',
    fillRect(x, y, w, h) { fills.push({ color: this.fillStyle, x, y, w, h }); },
    fillText(t) { texts.push(t); },
  };
  return { p, texts, fills };
}

const topology: Topology = structuredClone(DEFAULT_TOPOLOGY);
const rec = (id: string, placement: Placement): OverworldAgentRecord => ({ id, name: id, placement });
const pFor = (id: string, st: TopologyState) => rec(id, placementFor(topology, id, st));
const byId = (w: World, id: string) => w.agents.find((a) => a.id === id)!;
const pos = (w: World, id: string) => ({ x: byId(w, id).x, y: byId(w, id).y });
const tickN = (w: World, n: number) => { for (let i = 0; i < n; i += 1) tick(w); };
const inBldg = (w: World, id: string, b: TopologyBuildingId) => insideRect(agentRect(pos(w, id).x, pos(w, id).y), buildingInterior(buildingById(b)));

describe('Overworld live agent placement (#621)', () => {
  it('places all 6 state rules in assigned buildings/presences and renders HOLD, $!, and ERR markers', () => {
    const world = createWorld();
    applySnapshot(world, {
      topology,
      agents: [pFor('higgins', 'sleeping'), pFor('rosie', 'idle'), pFor('alice', 'working'), pFor('nick', 'hold'), pFor('donna', 'out_of_budget'), pFor('geordi', 'unhealthy')],
    });
    const higginsStart = pos(world, 'higgins');
    assert.ok(buildingById('barracks').furniture.some((bunk) => overlapsRect(agentRect(higginsStart.x, higginsStart.y), bunk)));
    assert.ok(inBldg(world, 'rosie', 'barracks') && inBldg(world, 'alice', 'factory') && inBldg(world, 'nick', 'factory'));
    assert.ok(inBldg(world, 'donna', 'treasury') && inBldg(world, 'geordi', 'infirmary'));

    const onFrame = recorder();
    renderFrame(onFrame.p, world);
    for (const m of ['!', '$!', 'ERR']) assert.ok(onFrame.texts.includes(m));
    for (const f of onFrame.fills) assert.ok(f.x >= 0 && f.y >= 0 && f.x + f.w <= SCREEN.width && f.y + f.h <= SCREEN.height);

    const rosieStart = pos(world, 'rosie');
    const aliceStart = pos(world, 'alice');
    tickN(world, BLINK_PERIOD_TICKS);
    assert.deepEqual(pos(world, 'higgins'), higginsStart);
    assert.notDeepEqual(pos(world, 'rosie'), rosieStart);
    assert.notDeepEqual(pos(world, 'alice'), aliceStart);

    const off = recorder();
    renderFrame(off.p, world);
    assert.ok(!off.texts.includes('$!') && !off.texts.includes('ERR') && off.texts.includes('!'));

    tickN(world, BLINK_PERIOD_TICKS);
    const onAgain = recorder();
    renderFrame(onAgain.p, world);
    assert.ok(onAgain.texts.includes('$!') && onAgain.texts.includes('ERR'));
  });

  it('parks stationed agents (Skippy & Chuck Finley) behind desks regardless of state', () => {
    const world = createWorld();
    applySnapshot(world, { topology, agents: [pFor('skippy', 'working'), pFor('finley', 'out_of_budget')] });
    const skippySeat = deskSeat(buildingById('factory'));
    const finleySeat = deskSeat(buildingById('treasury'));
    assert.deepEqual(pos(world, 'skippy'), skippySeat);
    assert.deepEqual(pos(world, 'finley'), finleySeat);
    assert.ok(!blocked(agentRect(skippySeat.x, skippySeat.y)) && !blocked(agentRect(finleySeat.x, finleySeat.y)));

    tickN(world, 120);
    assert.deepEqual(pos(world, 'skippy'), skippySeat);
    assert.deepEqual(pos(world, 'finley'), finleySeat);
    const { p, texts } = recorder();
    renderFrame(p, world);
    assert.ok(texts.includes('$!'));
  });

  it('does not recompute building or presence from state when placement says otherwise', () => {
    const world = createWorld();
    applySnapshot(world, {
      topology,
      agents: [
        rec('maverick', { state: 'working', building: 'infirmary', presence: 'roaming' }),
        rec('clerk', { state: 'sleeping', building: 'treasury', presence: 'stationary', station: { role: 'Clerk', desk: 'treasury-desk' } }),
      ],
    });
    assert.ok(inBldg(world, 'maverick', 'infirmary'));
    assert.deepEqual(pos(world, 'clerk'), deskSeat(buildingById('treasury')));
  });

  it('handles refresh transitions, bunk churn, and stationary churn without collisions', () => {
    const world = createWorld();
    applySnapshot(world, { topology, agents: [pFor('s1', 'sleeping'), pFor('s2', 'sleeping'), pFor('s3', 'sleeping'), pFor('finley', 'idle'), pFor('alice', 'working')] });
    const s1Bunk = pos(world, 's1');
    const s2Bunk = pos(world, 's2');
    const s3Bunk = pos(world, 's3');
    tickN(world, 20);
    const alicePos = pos(world, 'alice');

    applySnapshot(world, {
      topology,
      agents: [
        pFor('s1', 'idle'), pFor('s2', 'sleeping'), pFor('s3', 'sleeping'), pFor('s4', 'sleeping'), pFor('finley', 'idle'),
        rec('deputy', { state: 'idle', building: 'treasury', presence: 'stationary', station: { role: 'Deputy', desk: 'treasury-desk' } }),
        pFor('alice', 'working'),
      ],
    });
    assert.deepEqual(pos(world, 's2'), s2Bunk);
    assert.deepEqual(pos(world, 's3'), s3Bunk);
    assert.deepEqual(pos(world, 's4'), s1Bunk);
    assert.deepEqual(pos(world, 'alice'), alicePos);
    assert.ok(!overlapsRect(agentRect(pos(world, 'finley').x, pos(world, 'finley').y), agentRect(pos(world, 'deputy').x, pos(world, 'deputy').y)));
  });

  it('keeps overflow sleepers distinct inside Barracks and blocks Dale & roaming agents from walking through them', () => {
    const world = createWorld();
    const sleepers = Array.from({ length: 12 }, (_, i) => pFor(`s${i}`, 'sleeping'));
    applySnapshot(world, { topology, agents: [...sleepers, pFor('rosie', 'idle')] });
    const rects = world.agents.map((a) => agentRect(a.x, a.y));
    for (let i = 0; i < rects.length; i += 1) {
      assert.ok(insideRect(rects[i]!, buildingInterior(buildingById('barracks'))));
      for (let j = i + 1; j < rects.length; j += 1) assert.ok(!overlapsRect(rects[i]!, rects[j]!));
    }
    const overflow = world.agents.find((a) => a.placement.presence === 'bunk' && !blocked(agentRect(a.x, a.y)))!;
    world.x = overflow.x - 6;
    world.y = overflow.y;
    assert.equal(step(world, 1, 0), false);
    for (let t = 0; t < 200; t += 1) {
      tick(world);
      const r = agentRect(pos(world, 'rosie').x, pos(world, 'rosie').y);
      for (let i = 0; i < 12; i += 1) assert.ok(!overlapsRect(r, agentRect(world.agents[i]!.x, world.agents[i]!.y)));
    }
  });

  it('keeps awake agents and Dale non-overlapping across 500 ticks and renders empty compound + custom labels', () => {
    const world = createWorld();
    applySnapshot(world, {
      topology,
      agents: [pFor('skippy', 'working'), pFor('finley', 'idle'), pFor('a1', 'working'), pFor('a2', 'hold'), pFor('a3', 'idle'), pFor('a4', 'out_of_budget'), pFor('a5', 'unhealthy')],
    });
    walkTo(world, 120, 40);
    for (let t = 0; t < 500; t += 1) {
      if (t % 50 === 0) step(world, t % 100 === 0 ? 1 : -1, 0);
      tick(world);
      const dale = daleRect(world.x, world.y);
      assert.ok(!blocked(dale));
      for (let i = 0; i < world.agents.length; i += 1) {
        const ri = agentRect(world.agents[i]!.x, world.agents[i]!.y);
        assert.ok(!blocked(ri) && !overlapsRect(ri, dale));
        for (let j = i + 1; j < world.agents.length; j += 1) assert.ok(!overlapsRect(ri, agentRect(world.agents[j]!.x, world.agents[j]!.y)));
      }
    }
    const customTopology: Topology = {
      ...structuredClone(DEFAULT_TOPOLOGY),
      buildings: DEFAULT_TOPOLOGY.buildings.map((b) => (b.id === 'factory' ? { ...b, label: 'Workshop' } : b)),
    };
    applySnapshot(world, { topology: customTopology, agents: [] });
    const { p, texts, fills } = recorder();
    renderFrame(p, world);
    for (const t of ['BARRACKS', EMPTY_CTA, EMPTY_PROMPT, 'INFIRMARY', 'TREASURY', 'WORKSHOP']) assert.ok(texts.includes(t), t);
    assert.ok(!texts.includes('THE FACTORY'), 'the topology label replaces the default name');
    assert.equal(BUILDINGS.length, 4);
    for (const f of fills) assert.ok(f.x >= 0 && f.y >= 0 && f.x + f.w <= SCREEN.width && f.y + f.h <= SCREEN.height);
  });

  it('fetches via OverworldClient and rejects non-2xx, malformed JSON, or invalid placement buildings', async () => {
    const client = createOverworldClient({
      baseUrl: 'https://factory.test/',
      fetch: async (input) =>
        String(input).endsWith('/api/v1/topology')
          ? new Response(JSON.stringify(topology), { status: 200 })
          : new Response(JSON.stringify([{ id: 'skippy', placement: placementFor(topology, 'skippy', 'working') }]), { status: 200 }),
    });
    const snap = await loadOverworldSnapshot(client);
    assert.equal(snap.agents[0]!.placement.presence, 'stationary');
    await assert.rejects(() => createOverworldClient({ fetch: async () => new Response('nope', { status: 503 }) }).fetchTopology(), /503/);
    await assert.rejects(() => createOverworldClient({ fetch: async () => new Response('{bad', { status: 200 }) }).fetchAgents());
    await assert.rejects(() => createOverworldClient({ fetch: async () => new Response('{"buildings":"x"}', { status: 200 }) }).fetchTopology(), /Malformed/);
    await assert.rejects(() =>
      createOverworldClient({
        fetch: async () => new Response(JSON.stringify([{ id: 'x', placement: { state: 'idle', building: 'moon', presence: 'roaming' } }]), { status: 200 }),
      }).fetchAgents(), /missing or invalid placement/);
  });
});
