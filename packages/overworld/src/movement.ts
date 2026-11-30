/**
 * Playable Dale (#620) and live topology-driven agent placement & roaming (#621, GAP-301 / TSK-382):
 * Dale walks with keyboard/click; awake roaming agents wander inside their assigned building without
 * overlapping each other, stationary desk agents, solid scenery, or Dale.
 */
import type { Placement, Topology, TopologyBuildingId } from '@beercanlabs/factory-contract';
import type { OverworldApprovalRecord, OverworldSnapshot } from './client.js';
import type { OverworldDialog } from './dialog.js';
import {
  BUILDINGS,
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
  id: string; name?: string; role?: string; state?: string; error?: string;
  currentSpendUsd?: number; spendLimitUsd?: number | null; placement: Placement;
  x: number; y: number; targetX: number; targetY: number;
  pauseTicks: number; stuckTicks: number; moveCooldown: number;
};

export type World = {
  x: number; y: number; path: { x: number; y: number }[]; agents: WorldAgent[];
  approvals: OverworldApprovalRecord[]; approvalsAuthError?: boolean; dialog: OverworldDialog | null;
  topology?: Topology; ticks: number;
  /** When true, $! and ERR markers stay lit instead of blinking (#624). */
  reducedMotion?: boolean;
  /** False until the first snapshot, so a loading compound is not announced as empty (#624). */
  settled?: boolean;
};

export const daleRect = (x: number, y: number): Rect => ({ x, y, w: DALE_SIZE.w, h: DALE_SIZE.h });
export const agentRect = (x: number, y: number): Rect => ({ x, y, w: AGENT_SIZE.w, h: AGENT_SIZE.h });

/** Dale starts in the plaza with an empty compound until a snapshot arrives. */
export function createWorld(): World {
  return { x: 77, y: 69, path: [], agents: [], approvals: [], dialog: null, ticks: 0 };
}

const VALID_BUILDINGS = new Set<string>(BUILDINGS.map((b) => b.id));
const overlapsAny = (r: Rect, list: readonly Rect[]): boolean => list.some((other) => overlapsRect(r, other));
const agentObstacles = (agents: readonly WorldAgent[], ignoreId?: string): Rect[] =>
  agents.filter((a) => a.id !== ignoreId).map((a) => agentRect(a.x, a.y));

/** Blocked for Dale: screen edge, scenery, or any agent (awake or overflow sleeper). */
export const blockedForDale = (world: World, r: Rect): boolean => blocked(r) || overlapsAny(r, agentObstacles(world.agents));

function blockedForAgent(world: World, agent: WorldAgent, r: Rect): boolean {
  return (
    blocked(r) ||
    !insideRect(r, buildingInterior(buildingById(agent.placement.building))) ||
    overlapsRect(r, daleRect(world.x, world.y)) ||
    overlapsAny(r, agentObstacles(world.agents, agent.id))
  );
}

function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}

function openSpotsInBuilding(world: World, buildingId: TopologyBuildingId, occupied: readonly Rect[], stride: number, ignoreId?: string) {
  const interior = buildingInterior(buildingById(buildingId));
  const dale = daleRect(world.x, world.y);
  const existing = agentObstacles(world.agents, ignoreId);
  const spots: { x: number; y: number }[] = [];
  for (let y = interior.y + 1; y + AGENT_SIZE.h <= interior.y + interior.h; y += stride) {
    for (let x = interior.x + 1; x + AGENT_SIZE.w <= interior.x + interior.w; x += stride) {
      const r = agentRect(x, y);
      if (!blocked(r) && !overlapsRect(r, dale) && !overlapsAny(r, existing) && !overlapsAny(r, occupied)) spots.push({ x, y });
    }
  }
  return spots;
}

function findOpenSpot(world: World, buildingId: TopologyBuildingId, occupied: readonly Rect[], preferred?: { x: number; y: number }, seed = 0) {
  const interior = buildingInterior(buildingById(buildingId));
  const dale = daleRect(world.x, world.y);
  if (preferred) {
    const r = agentRect(preferred.x, preferred.y);
    if (!blocked(r) && insideRect(r, interior) && !overlapsRect(r, dale) && !overlapsAny(r, occupied)) return preferred;
  }
  for (const stride of [7, 2, 1]) {
    const spots = openSpotsInBuilding(world, buildingId, occupied, stride);
    if (spots.length > 0) return spots[seed % spots.length]!;
  }
  return preferred ?? { x: interior.x + 1, y: interior.y + 1 };
}

const makeAgent = (id: string, name: string | undefined, placement: Placement, pos: { x: number; y: number }): WorldAgent => ({
  id, name, placement, x: pos.x, y: pos.y, targetX: pos.x, targetY: pos.y, pauseTicks: 0, stuckTicks: 0, moveCooldown: 0,
});

/** Synchronize world agents from a control-plane snapshot (#621), trusting `placement` with zero duplicated rules. */
export function applySnapshot(world: World, snapshot: OverworldSnapshot): void {
  world.topology = snapshot.topology;
  if (snapshot.approvals) { world.approvals = snapshot.approvals.filter((a) => a.state === 'pending'); world.approvalsAuthError = false; }
  const validRecords = snapshot.agents.filter((rec) => VALID_BUILDINGS.has(rec.placement.building));
  const prevById = new Map(world.agents.map((a) => [a.id, a]));
  const placed = new Map<string, WorldAgent>();
  const awakeOccupied: Rect[] = [];
  const bunkOccupied: Rect[] = [];
  const dale = daleRect(world.x, world.y);
  const sameSlot = (a: WorldAgent, b: Placement) =>
    a.placement.building === b.building && a.placement.presence === b.presence && a.placement.station?.desk === b.station?.desk;

  // Pass 1: preserve agents staying in the same building/presence/desk, recording both awake and bunk rects.
  for (const rec of validRecords) {
    const prev = prevById.get(rec.id);
    if (!prev || !sameSlot(prev, rec.placement)) continue;
    const r = agentRect(prev.x, prev.y);
    if (rec.placement.presence === 'bunk') {
      if (overlapsAny(r, bunkOccupied) || (!blocked(r) && (overlapsRect(r, dale) || overlapsAny(r, awakeOccupied)))) continue;
      bunkOccupied.push(r);
    } else {
      if (overlapsRect(r, dale) || overlapsAny(r, awakeOccupied) || overlapsAny(r, bunkOccupied)) continue;
      awakeOccupied.push(r);
    }
    placed.set(rec.id, { ...prev, name: rec.name, placement: rec.placement });
  }

  // Pass 2: place newly-bunked and newly-stationed agents into the first unoccupied slot.
  const placeSlot = (p: Placement, id: string, occupied: Rect[]): { x: number; y: number } => {
    const b = buildingById(p.building);
    if (p.presence === 'bunk') {
      for (let i = 0; i < 48; i += 1) {
        const c = bunkSlot(i, p.building, AGENT_SIZE.w, AGENT_SIZE.h);
        const r = agentRect(c.x, c.y);
        if (!overlapsAny(r, bunkOccupied) && (blocked(r) || (!overlapsRect(r, dale) && !overlapsAny(r, awakeOccupied)))) return c;
      }
      return findOpenSpot(world, p.building, occupied, undefined, hashSeed(id));
    }
    for (let i = 0; i < 16; i += 1) {
      const c = deskSeat(b, i, AGENT_SIZE.w, AGENT_SIZE.h);
      const r = agentRect(c.x, c.y);
      if (!blocked(r) && !overlapsRect(r, dale) && !overlapsAny(r, occupied)) return c;
    }
    return findOpenSpot(world, p.building, occupied, deskSeat(b, 0, AGENT_SIZE.w, AGENT_SIZE.h), hashSeed(id));
  };
  for (const rec of validRecords) {
    if (placed.has(rec.id)) continue;
    const p = rec.placement;
    if (p.presence !== 'bunk' && p.presence !== 'stationary') continue;
    const pos = placeSlot(p, rec.id, [...awakeOccupied, ...bunkOccupied]);
    (p.presence === 'bunk' ? bunkOccupied : awakeOccupied).push(agentRect(pos.x, pos.y));
    placed.set(rec.id, makeAgent(rec.id, rec.name, p, pos));
  }

  // Pass 3: place newly-roaming agents without overlapping Dale, stationary, bunk cots, or each other.
  const allOccupied = [...awakeOccupied, ...bunkOccupied];
  for (const rec of validRecords) {
    if (placed.has(rec.id)) continue;
    const pos = findOpenSpot(world, rec.placement.building, allOccupied, undefined, hashSeed(rec.id));
    allOccupied.push(agentRect(pos.x, pos.y));
    placed.set(rec.id, makeAgent(rec.id, rec.name, rec.placement, pos));
  }

  world.agents = validRecords.map((rec) => {
    const a = { ...placed.get(rec.id)! };
    for (const k of ['role', 'state', 'error', 'currentSpendUsd', 'spendLimitUsd'] as const) {
      if (rec[k] === undefined) delete a[k]; else (a as Record<string, unknown>)[k] = rec[k];
    }
    return a;
  });
}

/** Move Dale by (dx, dy), one axis at a time so he slides along a wall or awake agent. Returns whether he moved. */
export function step(world: World, dx: number, dy: number): boolean {
  if (world.dialog) return false;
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
  if (world.dialog) return;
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
    const spots = openSpotsInBuilding(world, agent.placement.building, [], stride, agent.id).filter((s) => s.x !== agent.x || s.y !== agent.y);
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
  if (agent.moveCooldown > 0) return void (agent.moveCooldown -= 1);
  if (agent.pauseTicks > 0) return void (agent.pauseTicks -= 1);
  const arrived = agent.x === agent.targetX && agent.y === agent.targetY;
  if (arrived || agent.stuckTicks >= 8) {
    pickRoamingTarget(world, agent);
    agent.stuckTicks = 0;
    if (arrived && (agent.x !== agent.targetX || agent.y !== agent.targetY)) return void (agent.pauseTicks = 8);
  }
  const dx = Math.sign(agent.targetX - agent.x);
  const dy = Math.sign(agent.targetY - agent.y);
  let moved = false;
  if (dx !== 0 && !blockedForAgent(world, agent, agentRect(agent.x + dx, agent.y))) { agent.x += dx; moved = true; }
  if (dy !== 0 && !blockedForAgent(world, agent, agentRect(agent.x, agent.y + dy))) { agent.y += dy; moved = true; }
  if (moved) { agent.moveCooldown = 1; agent.stuckTicks = 0; } else { agent.stuckTicks += 1; }
}

/** Advance one tick: move Dale along his click path and gently roam awake roaming agents inside their buildings. */
export function tick(world: World): void {
  if (world.dialog) return;
  world.ticks += 1;
  const next = world.path[0];
  if (next) {
    const dx = Math.sign(next.x - world.x) * Math.min(SPEED, Math.abs(next.x - world.x));
    const dy = Math.sign(next.y - world.y) * Math.min(SPEED, Math.abs(next.y - world.y));
    if (dx === 0 && dy === 0) world.path.shift();
    else if (!step(world, dx, dy)) world.path = [];
  }
  for (const agent of world.agents) if (agent.placement.presence === 'roaming') stepRoamingAgent(world, agent);
}
