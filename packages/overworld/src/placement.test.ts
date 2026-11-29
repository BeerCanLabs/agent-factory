import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TOPOLOGY, placementFor, type Placement, type Topology } from '@beercanlabs/factory-contract';
import { createOverworldClient, loadOverworldSnapshot, type OverworldAgentRecord } from './client.js';
import {
  BUILDINGS,
  SCREEN,
  blocked,
  buildingById,
  buildingInterior,
  deskSeat,
  insideRect,
  overlapsRect,
} from './layout.js';
import {
  agentRect,
  applySnapshot,
  createWorld,
  daleRect,
  step,
  tick,
  walkTo,
} from './movement.js';
import { BLINK_PERIOD_TICKS, renderFrame, type Painter } from './render.js';

function recorder() {
  const texts: string[] = [];
  const fills: { color: unknown; x: number; y: number; w: number; h: number }[] = [];
  const p: Painter = {
    fillStyle: '',
    font: '',
    textAlign: 'left',
    fillRect(x, y, w, h) {
      fills.push({ color: this.fillStyle, x, y, w, h });
    },
    fillText(t) {
      texts.push(t);
    },
  };
  return { p, texts, fills };
}

const topology: Topology = structuredClone(DEFAULT_TOPOLOGY);

const rec = (id: string, placement: Placement): OverworldAgentRecord => ({ id, name: id, placement });

describe('Overworld live agent placement (#621)', () => {
  it('places all 6 state rules in their assigned buildings/presences and renders HOLD, $!, and ERR markers', () => {
    const world = createWorld();
    const agents: OverworldAgentRecord[] = [
      rec('higgins', placementFor(topology, 'higgins', 'sleeping')),
      rec('rosie', placementFor(topology, 'rosie', 'idle')),
      rec('alice', placementFor(topology, 'alice', 'working')),
      rec('nick', placementFor(topology, 'nick', 'hold')),
      rec('donna', placementFor(topology, 'donna', 'out_of_budget')),
      rec('geordi', placementFor(topology, 'geordi', 'unhealthy')),
    ];
    applySnapshot(world, { topology, agents });

    const byId = Object.fromEntries(world.agents.map((a) => [a.id, a]));
    const barracks = buildingById('barracks');
    const factory = buildingById('factory');
    const treasury = buildingById('treasury');
    const infirmary = buildingById('infirmary');

    // Sleeping agent sits inside a Barracks bunk and does not walk.
    const higginsRect = agentRect(byId.higgins!.x, byId.higgins!.y);
    assert.ok(barracks.furniture.some((bunk) => overlapsRect(higginsRect, bunk)));
    const higginsStart = { x: byId.higgins!.x, y: byId.higgins!.y };

    // Idle agent on Barracks floor; working & hold on Factory floor; out_of_budget in Treasury; unhealthy in Infirmary.
    assert.ok(insideRect(agentRect(byId.rosie!.x, byId.rosie!.y), buildingInterior(barracks)));
    assert.ok(insideRect(agentRect(byId.alice!.x, byId.alice!.y), buildingInterior(factory)));
    assert.ok(insideRect(agentRect(byId.nick!.x, byId.nick!.y), buildingInterior(factory)));
    assert.ok(insideRect(agentRect(byId.donna!.x, byId.donna!.y), buildingInterior(treasury)));
    assert.ok(insideRect(agentRect(byId.geordi!.x, byId.geordi!.y), buildingInterior(infirmary)));

    // Blink ON at tick 0 -> HOLD, $!, ERR all visible.
    const onFrame = recorder();
    renderFrame(onFrame.p, world);
    assert.ok(onFrame.texts.includes('HOLD'));
    assert.ok(onFrame.texts.includes('$!'));
    assert.ok(onFrame.texts.includes('ERR'));
    for (const f of onFrame.fills) {
      assert.ok(f.x >= 0 && f.y >= 0 && f.x + f.w <= SCREEN.width && f.y + f.h <= SCREEN.height);
    }

    // Advance ticks: roaming agents move inside their building; sleeping agent stays put; $! & ERR blink off/on.
    const rosieStart = { x: byId.rosie!.x, y: byId.rosie!.y };
    const aliceStart = { x: byId.alice!.x, y: byId.alice!.y };
    for (let i = 0; i < BLINK_PERIOD_TICKS; i += 1) tick(world);

    assert.deepEqual({ x: byId.higgins!.x, y: byId.higgins!.y }, higginsStart);
    assert.notDeepEqual({ x: byId.rosie!.x, y: byId.rosie!.y }, rosieStart);
    assert.notDeepEqual({ x: byId.alice!.x, y: byId.alice!.y }, aliceStart);

    const offFrame = recorder();
    renderFrame(offFrame.p, world);
    assert.ok(!offFrame.texts.includes('$!'), '$! must blink off');
    assert.ok(!offFrame.texts.includes('ERR'), 'ERR must blink off');
    assert.ok(offFrame.texts.includes('HOLD'), 'HOLD marker stays visible');

    for (let i = 0; i < BLINK_PERIOD_TICKS; i += 1) tick(world);
    const onAgain = recorder();
    renderFrame(onAgain.p, world);
    assert.ok(onAgain.texts.includes('$!'), '$! must blink back on');
    assert.ok(onAgain.texts.includes('ERR'), 'ERR must blink back on');
  });

  it('parks stationed agents (Skippy & Chuck Finley) behind their desks regardless of state', () => {
    const world = createWorld();
    const skippy = rec('skippy', placementFor(topology, 'skippy', 'working'));
    const finley = rec('finley', placementFor(topology, 'finley', 'out_of_budget'));
    applySnapshot(world, { topology, agents: [skippy, finley] });

    const byId = Object.fromEntries(world.agents.map((a) => [a.id, a]));
    const skippySeat = deskSeat(buildingById('factory'));
    const finleySeat = deskSeat(buildingById('treasury'));
    assert.deepEqual({ x: byId.skippy!.x, y: byId.skippy!.y }, skippySeat);
    assert.deepEqual({ x: byId.finley!.x, y: byId.finley!.y }, finleySeat);
    assert.ok(!blocked(agentRect(byId.skippy!.x, byId.skippy!.y)));
    assert.ok(!blocked(agentRect(byId.finley!.x, byId.finley!.y)));

    for (let i = 0; i < 120; i += 1) tick(world);
    assert.deepEqual({ x: byId.skippy!.x, y: byId.skippy!.y }, skippySeat, 'Skippy must not wander');
    assert.deepEqual({ x: byId.finley!.x, y: byId.finley!.y }, finleySeat, 'Finley must not wander');

    const { p, texts } = recorder();
    renderFrame(p, world);
    assert.ok(texts.includes('$!'), 'stationed Finley out_of_budget still shows $! at his desk');
  });

  it('does not recompute building or presence from state when placement says otherwise', () => {
    const world = createWorld();
    // Placement deliberately disagrees with DEFAULT_TOPOLOGY.stateRules (`working` -> `infirmary`, `sleeping` -> `treasury`).
    const customWorking = rec('maverick', { state: 'working', building: 'infirmary', presence: 'roaming' });
    const customStationary = rec('clerk', {
      state: 'sleeping',
      building: 'treasury',
      presence: 'stationary',
      station: { role: 'Clerk', desk: 'treasury-desk' },
    });
    applySnapshot(world, { topology, agents: [customWorking, customStationary] });

    const byId = Object.fromEntries(world.agents.map((a) => [a.id, a]));
    assert.ok(insideRect(agentRect(byId.maverick!.x, byId.maverick!.y), buildingInterior(buildingById('infirmary'))));
    assert.ok(insideRect(agentRect(byId.clerk!.x, byId.clerk!.y), buildingInterior(buildingById('treasury'))));
    assert.deepEqual({ x: byId.clerk!.x, y: byId.clerk!.y }, deskSeat(buildingById('treasury')));
  });

  it('moves an agent when placement changes on refresh and keeps smooth motion when unchanged', () => {
    const world = createWorld();
    applySnapshot(world, {
      topology,
      agents: [
        rec('rosie', placementFor(topology, 'rosie', 'idle')),
        rec('alice', placementFor(topology, 'alice', 'working')),
      ],
    });
    for (let i = 0; i < 20; i += 1) tick(world);
    const alicePosBefore = { x: world.agents[1]!.x, y: world.agents[1]!.y };

    // Refresh: rosie transitions idle -> working, alice stays working.
    applySnapshot(world, {
      topology,
      agents: [
        rec('rosie', placementFor(topology, 'rosie', 'working')),
        rec('alice', placementFor(topology, 'alice', 'working')),
      ],
    });
    const byId = Object.fromEntries(world.agents.map((a) => [a.id, a]));
    assert.ok(insideRect(agentRect(byId.rosie!.x, byId.rosie!.y), buildingInterior(buildingById('factory'))));
    assert.deepEqual({ x: byId.alice!.x, y: byId.alice!.y }, alicePosBefore);

    // Refresh: rosie transitions working -> sleeping -> moves to Barracks bunk and stops walking.
    applySnapshot(world, {
      topology,
      agents: [rec('rosie', placementFor(topology, 'rosie', 'sleeping'))],
    });
    assert.equal(world.agents.length, 1);
    assert.ok(buildingById('barracks').furniture.some((bunk) => overlapsRect(agentRect(world.agents[0]!.x, world.agents[0]!.y), bunk)));
  });

  it('keeps awake roaming agents, stationary agents, and Dale non-overlapping across 500 ticks', () => {
    const world = createWorld();
    const agents: OverworldAgentRecord[] = [
      rec('skippy', placementFor(topology, 'skippy', 'working')),
      rec('finley', placementFor(topology, 'finley', 'idle')),
      rec('a1', placementFor(topology, 'a1', 'working')),
      rec('a2', placementFor(topology, 'a2', 'working')),
      rec('a3', placementFor(topology, 'a3', 'hold')),
      rec('a4', placementFor(topology, 'a4', 'idle')),
      rec('a5', placementFor(topology, 'a5', 'idle')),
      rec('a6', placementFor(topology, 'a6', 'out_of_budget')),
      rec('a7', placementFor(topology, 'a7', 'unhealthy')),
      rec('s1', placementFor(topology, 's1', 'sleeping')),
      rec('s2', placementFor(topology, 's2', 'sleeping')),
      rec('s3', placementFor(topology, 's3', 'sleeping')),
      rec('s4', placementFor(topology, 's4', 'sleeping')),
    ];
    applySnapshot(world, { topology, agents });

    // Walk Dale directly into The Factory where 4 awake agents live, and exercise manual steps too.
    walkTo(world, 120, 40);
    for (let t = 0; t < 500; t += 1) {
      if (t % 50 === 0) step(world, t % 100 === 0 ? 1 : -1, 0);
      tick(world);
      const dale = daleRect(world.x, world.y);
      assert.ok(!blocked(dale), `Dale hit scenery at tick ${t}`);

      const awake = world.agents.filter((a) => a.placement.presence !== 'bunk');
      for (let i = 0; i < awake.length; i += 1) {
        const ai = awake[i]!;
        const ri = agentRect(ai.x, ai.y);
        assert.ok(!blocked(ri), `${ai.id} hit scenery at tick ${t}`);
        assert.ok(insideRect(ri, buildingInterior(buildingById(ai.placement.building))), `${ai.id} left its building at tick ${t}`);
        assert.ok(!overlapsRect(ri, dale), `${ai.id} overlapped Dale at tick ${t}`);
        for (let j = i + 1; j < awake.length; j += 1) {
          const aj = awake[j]!;
          assert.ok(!overlapsRect(ri, agentRect(aj.x, aj.y)), `${ai.id} overlapped ${aj.id} at tick ${t}`);
        }
      }

      const sleeping = world.agents.filter((a) => a.placement.presence === 'bunk');
      for (let i = 0; i < sleeping.length; i += 1) {
        for (let j = i + 1; j < sleeping.length; j += 1) {
          assert.ok(
            !overlapsRect(agentRect(sleeping[i]!.x, sleeping[i]!.y), agentRect(sleeping[j]!.x, sleeping[j]!.y)),
            'sleeping agents overlapped in bunks',
          );
        }
      }
    }
  });

  it('renders an empty compound cleanly when 0 agents are returned and honors topology building labels', () => {
    const world = createWorld();
    const customTopology: Topology = {
      ...structuredClone(DEFAULT_TOPOLOGY),
      buildings: DEFAULT_TOPOLOGY.buildings.map((b) => (b.id === 'factory' ? { ...b, label: 'Workshop' } : b)),
    };
    applySnapshot(world, { topology: customTopology, agents: [] });
    assert.equal(world.agents.length, 0);
    const { p, texts, fills } = recorder();
    renderFrame(p, world);
    assert.deepEqual(texts.sort(), ['BARRACKS', 'INFIRMARY', 'TREASURY', 'WORKSHOP']);
    assert.equal(BUILDINGS.length, 4);
    for (const f of fills) assert.ok(f.x >= 0 && f.y >= 0 && f.x + f.w <= SCREEN.width && f.y + f.h <= SCREEN.height);
  });

  it('fetches GET /api/v1/topology and GET /api/v1/agents via OverworldClient', async () => {
    const seenUrls: string[] = [];
    const seenCreds: (RequestCredentials | undefined)[] = [];
    const fakeAgents = [
      { id: 'skippy', name: 'Skippy', state: 'WORKING', placement: placementFor(topology, 'skippy', 'working') },
    ];
    const client = createOverworldClient({
      baseUrl: 'https://factory.test/',
      fetch: async (input, init) => {
        const url = String(input);
        seenUrls.push(url);
        seenCreds.push(init?.credentials);
        if (url.endsWith('/api/v1/topology')) return new Response(JSON.stringify(topology), { status: 200 });
        if (url.endsWith('/api/v1/agents')) return new Response(JSON.stringify(fakeAgents), { status: 200 });
        return new Response('not found', { status: 404 });
      },
    });
    const snap = await loadOverworldSnapshot(client);
    assert.deepEqual(seenUrls.sort(), ['https://factory.test/api/v1/agents', 'https://factory.test/api/v1/topology']);
    assert.deepEqual(seenCreds, ['include', 'include']);
    assert.deepEqual(snap.topology, topology);
    assert.equal(snap.agents.length, 1);
    assert.equal(snap.agents[0]!.placement.presence, 'stationary');
  });
});
