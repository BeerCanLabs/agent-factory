/**
 * Playable Dale (#620) and live topology-driven agent placement & roaming (#621, GAP-301 / TSK-382):
 * Dale walks with keyboard/click; awake roaming agents wander inside their assigned building without
 * overlapping each other, stationary desk agents, solid scenery, or Dale.
 */
import type { Placement, Topology, TopologyBuildingId } from '@beercanlabs/factory-contract';
import type { OverworldSnapshot } from './client.js';
import {
  SCREEN,
  blocked,
  buildingById,
  buildingInterior,
  bunkSlot,
  deskSeat,
  insideRect,
  overlapsRect,
  type Rect,
} from './layout.js';

export const DALE_SIZE = { w: 6, h: 6 } as const;
export const AGENT_SIZE = DALE_SIZE;
const CELL = 2;
const COLS = SCREEN.width / CELL;
const ROWS = SCREEN.height / CELL;
const SPEED = 1; // pixels per tick

export type WorldAgent = {
  id: string;
  name?: string;
  placement: Placement;
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  pauseTicks: number;
  stuckTicks: number;
  moveCooldown: number;
};

export type World = {
  x: number;
  y: number;
  path: { x: number; y: number }[];
  agents: WorldAgent[];
  topology?: Topology;
  ticks: number;
};

export const daleRect = (x: number, y: number): Rect => ({ x, y, w: DALE_SIZE.w, h: DALE_SIZE.h });
export const agentRect = (x: number, y: number): Rect => ({ x, y, w: AGENT_SIZE.w, h: AGENT_SIZE.h });

/** Dale starts in the plaza with an empty compound until a snapshot arrives. */
export function createWorld(): World {
  return { x: 77, y: 69, path: [], agents: [], ticks: 0 };
}

const isAwake = (a: { placement: Placement }): boolean => a.placement.presence !== 'bunk';

function overlapsAny(r: Rect, list: readonly Rect[]): boolean {
  return list.some((other) => overlapsRect(r, other));
}

function awakeRects(agents: readonly WorldAgent[], ignoreId?: string): Rect[] {
  const rects: Rect[] = [];
  for (const a of agents) {
    if (a.id !== ignoreId && isAwake(a)) rects.push(agentRect(a.x, a.y));
  }
  return rects;
}

/** Blocked for Dale: screen edge, scenery, or any awake agent. */
export function blockedForDale(world: World, r: Rect): boolean {
  return blocked(r) || overlapsAny(r, awakeRects(world.agents));
}

function blockedForAgent(world: World, agent: WorldAgent, r: Rect, extraOccupied: readonly Rect[] = []): boolean {
  if (blocked(r)) return true;
  const interior = buildingInterior(buildingById(agent.placement.building));
  if (!insideRect(r, interior)) return true;
  if (overlapsRect(r, daleRect(world.x, world.y))) return true;
  if (overlapsAny(r, awakeRects(world.agents, agent.id))) return true;
  return overlapsAny(r, extraOccupied);
}

function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function openSpotsInBuilding(
  world: World,
  buildingId: TopologyBuildingId,
  occupied: readonly Rect[],
  stride: number,
  ignoreId?: string,
): { x: number; y: number }[] {
  const b = buildingById(buildingId);
  const interior = buildingInterior(b);
  const dale = daleRect(world.x, world.y);
  const existing = awakeRects(world.agents, ignoreId);
  const spots: { x: number; y: number }[] = [];
  for (let y = interior.y + 1; y + AGENT_SIZE.h <= interior.y + interior.h; y += stride) {
    for (let x = interior.x + 1; x + AGENT_SIZE.w <= interior.x + interior.w; x += stride) {
      const r = agentRect(x, y);
      if (!blocked(r) && !overlapsRect(r, dale) && !overlapsAny(r, existing) && !overlapsAny(r, occupied)) {
        spots.push({ x, y });
      }
    }
  }
  return spots;
}

function findOpenSpot(
  world: World,
  buildingId: TopologyBuildingId,
  occupied: readonly Rect[],
  preferred?: { x: number; y: number },
  seed = 0,
): { x: number; y: number } {
  const interior = buildingInterior(buildingById(buildingId));
  const dale = daleRect(world.x, world.y);
  if (preferred) {
    const r = agentRect(preferred.x, preferred.y);
    if (!blocked(r) && insideRect(r, interior) && !overlapsRect(r, dale) && !overlapsAny(r, occupied)) {
      return preferred;
    }
  }
  for (const stride of [7, 2, 1]) {
    const spots = openSpotsInBuilding(world, buildingId, occupied, stride);
    if (spots.length > 0) return spots[seed % spots.length]!;
  }
  return preferred ?? { x: interior.x + 1, y: interior.y + 1 };
}

/**
 * Synchronize world agents with a control-plane topology + agent snapshot (#621).
 * Uses each agent record's `placement` directly and never re-derives building or presence from state.
 */
export function applySnapshot(world: World, snapshot: OverworldSnapshot): void {
  world.topology = snapshot.topology;
  const prevById = new Map(world.agents.map((a) => [a.id, a]));
  const placed = new Map<string, WorldAgent>();
  const awakeOccupied: Rect[] = [];
  const dale = daleRect(world.x, world.y);

  const samePlacementSlot = (prev: WorldAgent, next: Placement): boolean =>
    prev.placement.building === next.building &&
    prev.placement.presence === next.presence &&
    prev.placement.station?.desk === next.station?.desk;

  // Pass 1: preserve positions for agents staying in the same building/presence/desk without overlap.
  for (const rec of snapshot.agents) {
    const prev = prevById.get(rec.id);
    if (!prev || !samePlacementSlot(prev, rec.placement)) continue;
    const r = agentRect(prev.x, prev.y);
    if (rec.placement.presence !== 'bunk') {
      if (overlapsRect(r, dale) || overlapsAny(r, awakeOccupied)) continue;
      awakeOccupied.push(r);
    }
    placed.set(rec.id, { ...prev, name: rec.name, placement: rec.placement });
  }

  // Pass 2: place newly-bunked and newly-stationed agents.
  let bunkIdx = 0;
  const deskSlotByBuilding = new Map<TopologyBuildingId, number>();
  for (const existing of placed.values()) {
    if (existing.placement.presence === 'bunk') bunkIdx += 1;
    else if (existing.placement.presence === 'stationary') {
      deskSlotByBuilding.set(existing.placement.building, (deskSlotByBuilding.get(existing.placement.building) ?? 0) + 1);
    }
  }

  for (const rec of snapshot.agents) {
    if (placed.has(rec.id)) continue;
    const p = rec.placement;
    if (p.presence === 'bunk') {
      const pos = bunkSlot(bunkIdx++, p.building, AGENT_SIZE.w, AGENT_SIZE.h);
      placed.set(rec.id, { id: rec.id, name: rec.name, placement: p, ...pos, targetX: pos.x, targetY: pos.y, pauseTicks: 0, stuckTicks: 0, moveCooldown: 0 });
    } else if (p.presence === 'stationary') {
      const slot = deskSlotByBuilding.get(p.building) ?? 0;
      deskSlotByBuilding.set(p.building, slot + 1);
      const seat = deskSeat(buildingById(p.building), slot, AGENT_SIZE.w, AGENT_SIZE.h);
      const pos = findOpenSpot(world, p.building, awakeOccupied, seat, hashSeed(rec.id));
      awakeOccupied.push(agentRect(pos.x, pos.y));
      placed.set(rec.id, { id: rec.id, name: rec.name, placement: p, ...pos, targetX: pos.x, targetY: pos.y, pauseTicks: 0, stuckTicks: 0, moveCooldown: 0 });
    }
  }

  // Pass 3: place newly-roaming agents without overlapping Dale, stationary, or each other.
  for (const rec of snapshot.agents) {
    if (placed.has(rec.id)) continue;
    const pos = findOpenSpot(world, rec.placement.building, awakeOccupied, undefined, hashSeed(rec.id));
    awakeOccupied.push(agentRect(pos.x, pos.y));
    placed.set(rec.id, { id: rec.id, name: rec.name, placement: rec.placement, ...pos, targetX: pos.x, targetY: pos.y, pauseTicks: 0, stuckTicks: 0, moveCooldown: 0 });
  }

  world.agents = snapshot.agents.map((rec) => placed.get(rec.id)!);
}

/** Move Dale by (dx, dy), one axis at a time so he slides along a wall or awake agent. Returns whether he moved. */
export function step(world: World, dx: number, dy: number): boolean {
  let moved = false;
  if (dx !== 0 && !blockedForDale(world, daleRect(world.x + dx, world.y))) {
    world.x += dx;
    moved = true;
  }
  if (dy !== 0 && !blockedForDale(world, daleRect(world.x, world.y + dy))) {
    world.y += dy;
    moved = true;
  }
  return moved;
}

const free = (world: World, cx: number, cy: number) =>
  cx >= 0 && cy >= 0 && cx < COLS && cy < ROWS && !blockedForDale(world, daleRect(cx * CELL, cy * CELL));

/** Click-to-walk: breadth-first search over a 2 px grid; a click on scenery walks to the nearest reachable spot. */
export function walkTo(world: World, px: number, py: number): void {
  const start = { cx: Math.round(world.x / CELL), cy: Math.round(world.y / CELL) };
  const goal = { cx: Math.max(0, Math.min(COLS - 1, Math.round((px - DALE_SIZE.w / 2) / CELL))), cy: Math.max(0, Math.min(ROWS - 1, Math.round((py - DALE_SIZE.h / 2) / CELL))) };
  const key = (cx: number, cy: number) => cy * COLS + cx;
  const from = new Map<number, number>([[key(start.cx, start.cy), -1]]);
  const queue = [start];
  let best = start;
  let bestDist = Math.hypot(start.cx - goal.cx, start.cy - goal.cy);
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i]!;
    const d = Math.hypot(cur.cx - goal.cx, cur.cy - goal.cy);
    if (d < bestDist) {
      best = cur;
      bestDist = d;
    }
    if (d === 0) break;
    for (const [ax, ay] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = cur.cx + ax;
      const ny = cur.cy + ay;
      if (from.has(key(nx, ny)) || !free(world, nx, ny)) continue;
      from.set(key(nx, ny), key(cur.cx, cur.cy));
      queue.push({ cx: nx, cy: ny });
    }
  }
  const path: { x: number; y: number }[] = [];
  for (let k = key(best.cx, best.cy); k !== -1; k = from.get(k) ?? -1) path.unshift({ x: (k % COLS) * CELL, y: Math.floor(k / COLS) * CELL });
  world.path = path.slice(1);
}

function pickRoamingTarget(world: World, agent: WorldAgent): void {
  const seed = (hashSeed(agent.id) + Math.imul(world.ticks + 1, 2654435761) + agent.stuckTicks * 97) >>> 0;
  for (const stride of [4, 2]) {
    const spots = openSpotsInBuilding(world, agent.placement.building, [], stride, agent.id)
      .filter((s) => s.x !== agent.x || s.y !== agent.y);
    if (spots.length > 0) {
      const chosen = spots[seed % spots.length]!;
      agent.targetX = chosen.x;
      agent.targetY = chosen.y;
      return;
    }
  }
  agent.targetX = agent.x;
  agent.targetY = agent.y;
}

function stepRoamingAgent(world: World, agent: WorldAgent): void {
  if (agent.moveCooldown > 0) {
    agent.moveCooldown -= 1;
    return;
  }
  if (agent.pauseTicks > 0) {
    agent.pauseTicks -= 1;
    return;
  }
  if ((agent.x === agent.targetX && agent.y === agent.targetY) || agent.stuckTicks >= 8) {
    const arrived = agent.x === agent.targetX && agent.y === agent.targetY;
    pickRoamingTarget(world, agent);
    agent.stuckTicks = 0;
    if (arrived && (agent.x !== agent.targetX || agent.y !== agent.targetY)) {
      agent.pauseTicks = 8;
      return;
    }
  }
  const dx = Math.sign(agent.targetX - agent.x);
  const dy = Math.sign(agent.targetY - agent.y);
  let moved = false;
  if (dx !== 0 && !blockedForAgent(world, agent, agentRect(agent.x + dx, agent.y))) {
    agent.x += dx;
    moved = true;
  }
  if (dy !== 0 && !blockedForAgent(world, agent, agentRect(agent.x, agent.y + dy))) {
    agent.y += dy;
    moved = true;
  }
  if (moved) {
    agent.moveCooldown = 1;
    agent.stuckTicks = 0;
  } else {
    agent.stuckTicks += 1;
  }
}

/** Advance one tick: move Dale along his click path and gently roam awake roaming agents inside their buildings. */
export function tick(world: World): void {
  world.ticks += 1;
  const next = world.path[0];
  if (next) {
    const dx = Math.sign(next.x - world.x) * Math.min(SPEED, Math.abs(next.x - world.x));
    const dy = Math.sign(next.y - world.y) * Math.min(SPEED, Math.abs(next.y - world.y));
    if (dx === 0 && dy === 0) world.path.shift();
    else if (!step(world, dx, dy)) world.path = [];
  }
  for (const agent of world.agents) {
    if (agent.placement.presence === 'roaming') stepRoamingAgent(world, agent);
  }
}
