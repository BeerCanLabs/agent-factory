/** Playable Dale (#620): keyboard steps and click-to-walk, always on the one screen and never through solid scenery. */
import { SCREEN, blocked, type Rect } from './layout.js';

export const DALE_SIZE = { w: 6, h: 6 } as const;
const CELL = 2;
const COLS = SCREEN.width / CELL;
const ROWS = SCREEN.height / CELL;
const SPEED = 1; // pixels per tick

export type World = { x: number; y: number; path: { x: number; y: number }[] };

export const daleRect = (x: number, y: number): Rect => ({ x, y, w: DALE_SIZE.w, h: DALE_SIZE.h });

/** Dale starts in the plaza. */
export function createWorld(): World {
  return { x: 77, y: 69, path: [] };
}

/** Move by (dx, dy), one axis at a time so Dale slides along a wall. Returns whether he moved. */
export function step(world: World, dx: number, dy: number): boolean {
  let moved = false;
  if (dx !== 0 && !blocked(daleRect(world.x + dx, world.y))) {
    world.x += dx;
    moved = true;
  }
  if (dy !== 0 && !blocked(daleRect(world.x, world.y + dy))) {
    world.y += dy;
    moved = true;
  }
  return moved;
}

const free = (cx: number, cy: number) => cx >= 0 && cy >= 0 && cx < COLS && cy < ROWS && !blocked(daleRect(cx * CELL, cy * CELL));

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
      if (from.has(key(nx, ny)) || !free(nx, ny)) continue;
      from.set(key(nx, ny), key(cur.cx, cur.cy));
      queue.push({ cx: nx, cy: ny });
    }
  }
  const path: { x: number; y: number }[] = [];
  for (let k = key(best.cx, best.cy); k !== -1; k = from.get(k) ?? -1) path.unshift({ x: (k % COLS) * CELL, y: Math.floor(k / COLS) * CELL });
  world.path = path.slice(1);
}

/** Advance one tick along the click path. */
export function tick(world: World): void {
  const next = world.path[0];
  if (!next) return;
  const dx = Math.sign(next.x - world.x) * Math.min(SPEED, Math.abs(next.x - world.x));
  const dy = Math.sign(next.y - world.y) * Math.min(SPEED, Math.abs(next.y - world.y));
  if (dx === 0 && dy === 0) world.path.shift();
  else if (!step(world, dx, dy)) world.path = [];
}
