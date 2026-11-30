/**
 * Game Boy Color painter for the compound (#620), live topology-placed agents (#621) and in-screen NES dialogs (#622),
 * rebuilt to Dale's approved UX Design prototype (GAP-324 / TSK-413): checkered grass and flowers, sandy paths,
 * pitched-roof buildings with sign plates, tiled floors, bunk beds with sleepers and Zzz, desks, outlined 4-way
 * sprites with name tags, bouncing `!` / `$!` / `ERR` markers, a top HUD with hearts and counters, and NES dialogs.
 *
 * Everything is painted in logical 160x144 units. `DOT` (1/5 unit) is one art pixel, so the canvas backing store is
 * `RENDER_SCALE` times the logical frame and the art stays crisp. Placement rules still live only in the control plane.
 */
import { EMPTY_CTA, EMPTY_PROMPT } from './a11y.js';
import { DIALOG_FRAME, DIALOG_ROW_RECTS, buildDialogView, pendingHoldsOf, sleepingAgentsOf } from './dialog.js';
import { BUILDINGS, HUD_HEIGHT, PLAZA, RENDER_SCALE, SCREEN, bunkSlot, type Building, type Rect } from './layout.js';
import { AGENT_SIZE, DALE_SIZE, type World, type WorldAgent } from './movement.js';

/** The slice of the 2D canvas context the painter uses, so tests can pass a recorder. */
export type Painter = {
  fillStyle: string | CanvasGradient | CanvasPattern;
  font: string;
  textAlign: CanvasTextAlign;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
};

/** One art pixel (`DOT`) is one backing-store pixel (`RENDER_SCALE` lives in layout.ts). */
const DOT = 1 / RENDER_SCALE;

/** The prototype's GBC palette. */
export const GBC = {
  ink: '#101820', white: '#f8f8f0', cream: '#f8f0c8',
  grass1: '#58b848', grass2: '#48a038', grassDark: '#307828', flowerYellow: '#f8d830', flowerRed: '#f04838',
  path1: '#e8d890', path2: '#d8c070', pathSpeck: '#b09048',
  wallLight: '#b8c0c8', wallMid: '#788898', wallDark: '#485868',
  wood1: '#c88848', wood2: '#a86830', stone1: '#8c9cac', stone2: '#748494', tile1: '#d8e8f0', tile2: '#c0d8e4',
  water1: '#3088e0', water2: '#58b0f8', treeDark: '#185020', treeMid: '#287830', treeLight: '#58b848',
  gold: '#f8d830', danger: '#e83838', success: '#40d060', skin: '#f8d0a8', hudBg: '#101820', hudFrame: '#f8f0c8',
  labelBg: 'rgba(16, 24, 32, 0.9)', dialogBg: '#0b0f18', rowActive: '#1a2840', rowIdle: '#121826', rowBorder: '#303c50', sky: '#98e0ff',
} as const;

/** Kept for callers that read the old names; values now come from the prototype palette. */
export const PALETTE = { grass: GBC.grass1, path: GBC.path1, wall: GBC.wallMid, floor: GBC.cream, furniture: GBC.wood2, ink: GBC.ink, dale: '#289838', daleHair: GBC.gold } as const;

type Roof = { roof: string; shade: string; floor: [string, string]; subtitle: string };
const ROOFS: Record<string, Roof> = {
  barracks: { roof: '#4868b8', shade: '#284080', floor: [GBC.wood1, GBC.wood2], subtitle: 'SLEEP & IDLE' },
  factory: { roof: '#c85838', shade: '#903820', floor: [GBC.stone1, GBC.stone2], subtitle: 'WORKING' },
  infirmary: { roof: '#389088', shade: '#206058', floor: [GBC.tile1, GBC.tile2], subtitle: 'UNHEALTHY' },
  treasury: { roof: '#c89828', shade: '#906810', floor: [GBC.wood1, GBC.wood2], subtitle: 'OUT OF BUDGET' },
};

/** Tunic, trim, hair sets; each agent gets a stable one from its id. */
const OUTFITS: readonly [string, string, string][] = [
  ['#e87828', '#f8d830', '#281810'], ['#3868d8', '#98e0ff', '#583010'], ['#c83850', '#f8f0c8', '#101820'],
  ['#8848c8', '#f8d830', '#e8c070'], ['#289888', '#f8f0c8', '#683818'], ['#d8a028', '#5a3a1a', '#281810'],
  ['#5878a8', '#f8d830', '#a8a8b0'], ['#b85828', '#58b848', '#f8e0a0'],
];

export const BLINK_PERIOD_TICKS = 20;
const TILE = 3.2; // 16 art pixels

const rect = (p: Painter, color: string, r: Rect) => {
  p.fillStyle = color;
  p.fillRect(r.x, r.y, r.w, r.h);
};
const box = (p: Painter, color: string, x: number, y: number, w: number, h: number) => {
  p.fillStyle = color;
  p.fillRect(x, y, w, h);
};
/** A filled box with a one-art-pixel ink outline, clipped to the frame. */
function outlined(p: Painter, fill: string, x: number, y: number, w: number, h: number, edge: string = GBC.ink): void {
  const o = 2 * DOT;
  const x0 = Math.max(0, x - o), y0 = Math.max(0, y - o);
  box(p, edge, x0, y0, Math.min(SCREEN.width, x + w + o) - x0, Math.min(SCREEN.height, y + h + o) - y0);
  box(p, fill, x, y, w, h);
}
const font = (p: Painter, size: number, bold = true) => { p.font = `${bold ? 'bold ' : ''}${size}px monospace`; };
const textWidth = (text: string, size: number) => text.length * size * 0.62;
const clampX = (x: number, w: number) => Math.max(0, Math.min(SCREEN.width - w, x));
const clampY = (y: number, h: number) => Math.max(0, Math.min(SCREEN.height - h, y));

function hash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}
export const outfitOf = (id: string) => OUTFITS[hash(id) % OUTFITS.length]!;

type Facing = 'down' | 'up' | 'left' | 'right';
type Motion = { x: number; y: number; facing: Facing; phase: number; moving: boolean };
const motions = new WeakMap<World, Map<string, Motion>>();
/** Facing and walk phase come from how a sprite moved since the last frame. */
function motionOf(world: World, id: string, x: number, y: number): Motion {
  let byId = motions.get(world);
  if (!byId) motions.set(world, (byId = new Map()));
  const m = byId.get(id) ?? { x, y, facing: 'down' as Facing, phase: 0, moving: false };
  const dx = x - m.x, dy = y - m.y;
  m.moving = Math.abs(dx) + Math.abs(dy) > 0.01;
  if (m.moving) {
    m.facing = Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 'left' : 'right') : dy < 0 ? 'up' : 'down';
    m.phase += 1;
  }
  m.x = x; m.y = y;
  byId.set(id, m);
  return m;
}

// ---------------------------------------------------------------- scenery

function drawGrass(p: Painter, world: World): void {
  box(p, GBC.grass1, 0, 0, SCREEN.width, SCREEN.height);
  const inside = (x: number, y: number) => BUILDINGS.some((b) => x >= b.bounds.x && y >= b.bounds.y && x + TILE <= b.bounds.x + b.bounds.w && y + TILE <= b.bounds.y + b.bounds.h);
  for (let ty = 0, row = 0; ty < SCREEN.height; ty += TILE, row += 1) {
    for (let tx = 0, col = 0; tx < SCREEN.width; tx += TILE, col += 1) {
      if (inside(tx, ty)) continue;
      const w = Math.min(TILE, SCREEN.width - tx), h = Math.min(TILE, SCREEN.height - ty);
      if ((row + col) % 2 === 1) box(p, GBC.grass2, tx, ty, w, h);
      if ((col * 7 + row * 13) % 11 === 0 && w === TILE && h === TILE) {
        box(p, GBC.grassDark, tx + 4 * DOT, ty + 6 * DOT, 2 * DOT, 4 * DOT);
        box(p, GBC.grassDark, tx + 8 * DOT, ty + 8 * DOT, 2 * DOT, 3 * DOT);
      }
    }
  }
  const sway = world.reducedMotion ? 0 : Math.floor(world.ticks / 15) % 2 === 0 ? 0 : DOT;
  const flowers: [number, number, boolean][] = [
    [2, 10, true], [4.5, 30, false], [2.5, 52, true], [154, 12, false], [155.5, 34, true], [153.5, 54, false],
    [3, 90, false], [2, 112, true], [4, 132, false], [154.5, 92, true], [153, 116, false], [155.5, 131, true],
    [20, 139, true], [46, 138.5, false], [112, 139, false], [136, 138.5, true], [70, 2 + HUD_HEIGHT, true], [89, 1.5 + HUD_HEIGHT, false],
  ];
  for (const [fx, fy, yellow] of flowers) {
    box(p, yellow ? GBC.flowerYellow : GBC.flowerRed, fx + sway, fy, 4 * DOT, 4 * DOT);
    box(p, GBC.white, fx + sway + DOT, fy + DOT, 2 * DOT, 2 * DOT);
  }
}

function drawPath(p: Painter, r: Rect): void {
  box(p, GBC.pathSpeck, Math.max(0, r.x - 2 * DOT), Math.max(0, r.y - 2 * DOT), Math.min(SCREEN.width, r.x + r.w + 2 * DOT) - Math.max(0, r.x - 2 * DOT), Math.min(SCREEN.height, r.y + r.h + 2 * DOT) - Math.max(0, r.y - 2 * DOT));
  rect(p, GBC.path1, r);
  for (let y = r.y + 0.8; y < r.y + r.h - 0.8; y += 2.4) {
    for (let x = r.x + 0.8 + ((Math.round(y * 10) % 2) * 1.4); x < r.x + r.w - 0.8; x += 2.8) box(p, GBC.path2, x, y, 3 * DOT, 2 * DOT);
  }
}

function drawPlaza(p: Painter, world: World): void {
  drawPath(p, { x: 0, y: PLAZA.y, w: SCREEN.width, h: PLAZA.h });
  drawPath(p, { x: PLAZA.x, y: HUD_HEIGHT, w: PLAZA.w, h: SCREEN.height - HUD_HEIGHT });
  rect(p, GBC.path1, { x: PLAZA.x, y: PLAZA.y, w: PLAZA.w, h: PLAZA.h });
  // A flat stone compass in the plaza, the courtyard's centerpiece (walkable).
  const cx = PLAZA.x + PLAZA.w / 2, cy = PLAZA.y + PLAZA.h / 2;
  outlined(p, GBC.wallLight, cx - 5, cy - 5, 10, 10);
  box(p, GBC.stone2, cx - 4, cy - 4, 8, 8);
  const shimmer = !world.reducedMotion && Math.floor(world.ticks / 10) % 2 === 1;
  box(p, shimmer ? GBC.water2 : GBC.water1, cx - 3, cy - 3, 6, 6);
  box(p, GBC.cream, cx - 2 * DOT, cy - 2.6, 4 * DOT, 5.2);
  box(p, GBC.cream, cx - 2.6, cy - 2 * DOT, 5.2, 4 * DOT);
  box(p, GBC.gold, cx - 3 * DOT, cy - 3 * DOT, 6 * DOT, 6 * DOT);
}

function drawTree(p: Painter, x: number, y: number): void {
  box(p, GBC.ink, x + 4 * DOT, y + 16 * DOT, 12 * DOT, 6 * DOT);
  box(p, '#784820', x + 6 * DOT, y + 16 * DOT, 8 * DOT, 5 * DOT);
  box(p, GBC.ink, x + 2 * DOT, y, 16 * DOT, 16 * DOT);
  box(p, GBC.ink, x, y + 2 * DOT, 20 * DOT, 12 * DOT);
  box(p, GBC.treeDark, x + 2 * DOT, y + 2 * DOT, 16 * DOT, 12 * DOT);
  box(p, GBC.treeMid, x + 4 * DOT, y + 2 * DOT, 12 * DOT, 10 * DOT);
  box(p, GBC.treeLight, x + 4 * DOT, y + 3 * DOT, 7 * DOT, 5 * DOT);
  box(p, GBC.treeLight, x + 12 * DOT, y + 5 * DOT, 3 * DOT, 3 * DOT);
}
const TREES: readonly [number, number][] = [[0, 137.5], [156, 137.5], [62, 137.5], [94, 137.5], [0.2, 40], [155.8, 40], [0.2, 100], [155.8, 100]];

// ---------------------------------------------------------------- buildings

function drawBuilding(p: Painter, world: World, b: Building): void {
  const style = ROOFS[b.id] ?? ROOFS.factory!;
  const { x, y, w, h } = b.bounds;
  const doorOnTop = b.door.y === y;
  outlined(p, GBC.wallMid, x, y, w, h);
  // Brick courses on the walls.
  for (let by = y + 4; by < y + h; by += 1.6) box(p, GBC.wallDark, x, by, w, DOT);
  box(p, GBC.wallLight, x, y + 4, DOT * 2, h - 4);
  // Tiled floor.
  const ix = x + 4, iy = y + 4, iw = w - 8, ih = h - 8;
  for (let fy = iy, r = 0; fy < iy + ih; fy += TILE, r += 1) {
    for (let fx = ix, c = 0; fx < ix + iw; fx += TILE, c += 1) {
      box(p, style.floor[(r + c) % 2]!, fx, fy, Math.min(TILE, ix + iw - fx), Math.min(TILE, iy + ih - fy));
    }
  }
  box(p, 'rgba(16, 24, 32, 0.25)', ix, iy, iw, 4 * DOT);
  // Pitched roof across the top wall, with shingles, eave shade and an ink ridge line.
  box(p, style.roof, x, y, w, 4);
  for (let rx = x + 1.6; rx < x + w - 0.8; rx += 3.2) box(p, style.shade, rx, y + 0.6, 2 * DOT, 2.6);
  box(p, style.shade, x, y + 3, w, DOT * 3);
  box(p, GBC.ink, x, y + 3.6, w, DOT * 2);
  // Door gap, with a mat.
  const d = b.door;
  box(p, GBC.path1, d.x, d.y, d.w, d.h);
  box(p, '#a84828', d.x + 3, doorOnTop ? d.y + d.h : d.y - 1.2, d.w - 6, 1.2);
  if (doorOnTop) box(p, style.shade, d.x - DOT * 2, d.y, DOT * 2, d.h);
  // Sign plate on the roof: name (gold) and what the building holds (cream).
  const raw = world.topology?.buildings?.find((tb) => tb?.id === b.id)?.label;
  const label = (typeof raw === 'string' && raw.length > 0 ? raw : b.name).toUpperCase();
  const signW = Math.min(w - 4, textWidth(label, 2) + textWidth(` ${style.subtitle}`, 1.7) + 2);
  const signX = doorOnTop ? (d.x > x + w / 2 ? x + 2 : x + w - 2 - signW) : x + 2;
  box(p, GBC.ink, signX, y + 0.4, signW, 3);
  box(p, GBC.cream, signX + DOT, y + 0.4 + DOT, signW - 2 * DOT, DOT);
  p.textAlign = 'left';
  font(p, 2);
  p.fillStyle = GBC.gold;
  p.fillText(label, signX + 0.8, y + 2.8);
  font(p, 1.7, false);
  p.fillStyle = GBC.cream;
  p.fillText(`· ${style.subtitle}`, signX + 1.2 + textWidth(label, 2), y + 2.8);
}

function drawBunk(p: Painter, world: World, r: Rect, top: WorldAgent | undefined, bottom: WorldAgent | undefined): void {
  outlined(p, '#683c1c', r.x, r.y, r.w, r.h);
  box(p, '#482810', r.x, r.y, 1.2, r.h);
  box(p, '#482810', r.x + r.w - 1.2, r.y, 1.2, r.h);
  // Ladder up the right post.
  for (let ly = r.y + 1.2; ly < r.y + r.h - 0.6; ly += 1.6) box(p, '#e0b070', r.x + r.w - 1.6, ly, 1.6, 2 * DOT);
  const tier = (ty: number, who?: WorldAgent) => {
    box(p, GBC.white, r.x + 1.2, ty, r.w - 2.8, 7);
    box(p, '#d8e8f8', r.x + 1.6, ty + 0.4, r.w - 3.6, 2);
    box(p, who ? outfitOf(who.id)[0] : '#5878a8', r.x + 1.2, ty + 2.6, r.w - 2.8, 4.4);
    box(p, 'rgba(255,255,255,0.25)', r.x + 1.2, ty + 2.6, r.w - 2.8, 2 * DOT);
    if (who) {
      const hx = r.x + r.w / 2 - 1.8;
      box(p, outfitOf(who.id)[2], hx - DOT, ty + 0.2, 3.6 + 2 * DOT, 1.2);
      box(p, GBC.skin, hx, ty + 0.8, 3.6, 2);
      box(p, GBC.ink, hx + 0.6, ty + 1.8, 2 * DOT, DOT);
      box(p, GBC.ink, hx + 2.4, ty + 1.8, 2 * DOT, DOT);
    }
  };
  tier(r.y + 1, top);
  tier(r.y + r.h - 8, bottom);
  if (top || bottom) {
    const float = world.reducedMotion ? 0 : Math.sin(world.ticks * 0.12) * 0.6;
    const zy = clampY(r.y - 3.4 + float, 2.6);
    box(p, GBC.ink, r.x + 1, zy, 5.6, 2.6);
    font(p, 1.8);
    p.textAlign = 'left';
    p.fillStyle = GBC.sky;
    p.fillText('Zzz', r.x + 1.4, zy + 2);
  }
}

function drawFurniture(p: Painter, world: World, b: Building, sleepers: Map<string, WorldAgent>): void {
  const blinkFast = !world.reducedMotion && Math.floor(world.ticks / 12) % 2 === 0;
  if (b.id === 'barracks') {
    b.furniture.forEach((bunk, i) => {
      const at = (slot: number) => {
        const s = bunkSlot(slot);
        return sleepers.get(`${Math.round(s.x)},${Math.round(s.y)}`);
      };
      drawBunk(p, world, bunk, at(i), at(i + b.furniture.length));
    });
    return;
  }
  if (b.id === 'factory') {
    // Conveyor along the back wall, the forge glow, then the Factory Manager's desk and terminal.
    const ix = b.bounds.x + 4, iy = b.bounds.y + 4;
    box(p, '#303840', ix, iy + 0.4, b.bounds.w - 8, 2.4);
    for (let cx = ix + ((world.reducedMotion ? 0 : world.ticks / 6) % 3.2); cx < ix + b.bounds.w - 8 - 1; cx += 3.2) box(p, '#687888', cx, iy + 1, 1, 1.2);
    outlined(p, '#485060', b.bounds.x + b.bounds.w - 14, iy + 0.4, 9, 4.4);
    box(p, blinkFast ? '#f86820' : '#f8c030', b.bounds.x + b.bounds.w - 13, iy + 1.2, 7, 2.8);
    box(p, '#fff090', b.bounds.x + b.bounds.w - 11.4, iy + 1.8, 3.8, 1.4);
    for (const d of b.furniture) {
      outlined(p, '#506070', d.x, d.y, d.w, d.h);
      box(p, '#788ca0', d.x, d.y, d.w, 1.4);
      box(p, '#182840', d.x + 2.4, d.y + 0.4, 5, 3.6);
      box(p, blinkFast ? '#48c8ff' : '#98f0ff', d.x + 3, d.y + 1, 3.8, 2);
      box(p, GBC.cream, d.x + d.w - 6, d.y + 0.8, 3, 2);
      box(p, '#40d060', d.x + d.w - 2, d.y + 4, DOT * 3, DOT * 3);
    }
    return;
  }
  if (b.id === 'treasury') {
    const iy = b.bounds.y + b.bounds.h - 4;
    for (let i = 0; i < 3; i += 1) {
      const cx = b.bounds.x + 6 + i * 8;
      outlined(p, '#a86020', cx, iy - 5, 6.4, 4.2);
      box(p, GBC.gold, cx, iy - 3.6, 6.4, 0.8);
      box(p, GBC.gold, cx + 2.6, iy - 3.8, 1.2, 1.4);
      box(p, GBC.ink, cx + 3, iy - 3.4, 2 * DOT, 3 * DOT);
    }
    for (const d of b.furniture) {
      outlined(p, '#804820', d.x, d.y, d.w, d.h);
      box(p, '#a86830', d.x, d.y, d.w, 1.4);
      box(p, GBC.cream, d.x + 2, d.y + 0.6, 5.6, 2);
      box(p, GBC.ink, d.x + 2.8, d.y + 1.2, 3.6, 2 * DOT);
      box(p, GBC.gold, d.x + d.w - 4.4, d.y + 0.8, 2.4, 1.6);
      box(p, '#c89828', d.x + d.w - 4.4, d.y + 2.4, 2.4, 0.6);
    }
    return;
  }
  if (b.id === 'infirmary') {
    const cx = b.bounds.x + b.bounds.w / 2, cy = b.bounds.y + 22;
    box(p, GBC.white, cx - 3.2, cy - 3.2, 6.4, 6.4);
    box(p, GBC.danger, cx - 1, cy - 2.4, 2, 4.8);
    box(p, GBC.danger, cx - 2.4, cy - 1, 4.8, 2);
    for (const c of b.furniture) {
      outlined(p, GBC.white, c.x, c.y, c.w, c.h);
      box(p, '#b8e0f0', c.x + 0.8, c.y + 0.8, 2.8, c.h - 1.6);
      box(p, '#60b8b0', c.x + 4.4, c.y + 0.6, c.w - 5.2, c.h - 1.2);
    }
  }
}

// ---------------------------------------------------------------- sprites

/** The prototype's outlined 20x30-art-pixel sprite, anchored to a 6x6 logical body box. */
function drawSprite(p: Painter, x: number, y: number, outfit: readonly [string, string, string], m: Motion, opts: { player?: boolean; still?: boolean; celebrate?: boolean } = {}): void {
  const [tunic, trim, hair] = outfit;
  const step = opts.still || !m.moving ? 0 : Math.sin(m.phase * 0.35);
  const bob = Math.abs(step) > 0.5 ? -DOT : 0;
  const cx = x + AGENT_SIZE.w / 2;
  const base = y + 16 * DOT; // sprite-space origin: head top is base - 16 art pixels
  const cy = base + bob;
  const d = (dx: number, dy: number, w: number, h: number, c: string, ox = cx, oy = cy) => box(p, c, ox + dx * DOT, oy + dy * DOT, w * DOT, h * DOT);
  d(-7, 10, 14, 4, 'rgba(16, 24, 32, 0.38)', cx, base);
  d(-8, -15, 16, 25, GBC.ink);
  d(-10, -3, 20, 10, GBC.ink);
  d(-6, step > 0.2 ? 8 : 7, 5, 4, '#482818');
  d(1, step < -0.2 ? 8 : 7, 5, 4, '#482818');
  d(-6, -2, 12, 10, tunic);
  d(-6, 4, 12, 2, trim);
  d(-1, 4, 2, 2, GBC.white);
  d(-8, -1, 2, 6, tunic);
  d(6, -1, 2, 6, tunic);
  d(-8, 4, 2, 2, GBC.skin);
  d(6, 4, 2, 2, GBC.skin);
  if (opts.player) {
    const sx = m.facing === 'left' ? -11 : 7;
    const sy = opts.celebrate ? -8 : 0;
    d(sx - 2, sy - 2, 9, 11, GBC.ink);
    d(sx, sy, 5, 7, GBC.gold);
    d(sx + 1, sy + 1, 3, 5, '#3078d0');
    d(sx + 2, sy + 2, 1, 3, GBC.gold);
  }
  d(-6, -12, 12, 10, GBC.skin);
  if (opts.player) {
    d(-7, -16, 14, 5, '#289838');
    d(-9, -14, 4, 4, '#187828');
    d(-6, -12, 12, 2, GBC.gold);
    if (m.facing === 'up') d(-6, -12, 12, 8, '#289838');
  } else {
    d(-6, -14, 12, 4, hair);
    d(-7, -12, 2, 5, hair);
    d(5, -12, 2, 5, hair);
    if (m.facing === 'up') d(-6, -12, 12, 8, hair);
  }
  if (m.facing !== 'up') {
    const e = m.facing === 'left' ? -2 : m.facing === 'right' ? 2 : 0;
    d(-4 + e, -8, 2, 3, GBC.ink);
    d(2 + e, -8, 2, 3, GBC.ink);
  }
}

function nameTag(p: Painter, text: string, cx: number, y: number, color: string): void {
  const size = 1.8;
  const w = textWidth(text, size) + 1.2, h = 2.6;
  const x = clampX(cx - w / 2, w), ty = clampY(y, h);
  box(p, GBC.labelBg, x, ty, w, h);
  font(p, size);
  p.textAlign = 'center';
  p.fillStyle = color;
  p.fillText(text, x + w / 2, ty + 2);
}

/** A bouncing marker box over a sprite's head (`!`, `$!`, `ERR`, `[A] TALK`). */
function marker(p: Painter, world: World, text: string, cx: number, top: number, fill: string, color: string, bounce = true): void {
  const size = text.length > 2 ? 1.9 : 2.3;
  const w = Math.max(3.6, textWidth(text, size) + 1.4), h = 3.2;
  const b = bounce && !world.reducedMotion ? Math.sin(world.ticks * 0.2) * 0.6 : 0;
  const x = clampX(cx - w / 2, w), y = clampY(top - h - 0.8 + b, h);
  outlined(p, fill, x, y, w, h);
  font(p, size);
  p.textAlign = 'center';
  p.fillStyle = color;
  p.fillText(text, x + w / 2, y + h - 0.8);
}

function drawAgent(p: Painter, world: World, agent: WorldAgent, blinkOn: boolean, talkTarget: boolean): void {
  const m = motionOf(world, agent.id, agent.x, agent.y);
  const stationary = agent.placement.presence === 'stationary';
  drawSprite(p, agent.x, agent.y, outfitOf(agent.id), stationary ? { ...m, facing: 'down', moving: false } : m, { still: stationary || world.reducedMotion });
  const cx = agent.x + AGENT_SIZE.w / 2;
  const name = agent.name ?? agent.id;
  nameTag(p, stationary ? `★ ${name}` : name, cx, agent.y + AGENT_SIZE.h + 0.4, stationary ? GBC.gold : GBC.white);
  if (agent.placement.indicator) {
    if (!blinkOn) return;
    if (agent.placement.indicator === '$!') marker(p, world, '$!', cx, agent.y, GBC.danger, GBC.gold);
    else marker(p, world, agent.placement.indicator, cx, agent.y, GBC.danger, GBC.white);
  } else if (agent.placement.state === 'hold') {
    marker(p, world, '!', cx, agent.y, GBC.danger, GBC.gold);
  } else if (talkTarget) {
    marker(p, world, '[A] TALK', cx, agent.y, GBC.hudBg, GBC.gold, false);
  } else if (agent.placement.state === 'working' && !stationary) {
    const lift = !world.reducedMotion && Math.floor(world.ticks / 12) % 2 === 1 ? 0.4 : 0;
    box(p, GBC.success, cx + 1.6, Math.max(0, agent.y - 1.6 - lift), 0.8, 0.8);
  }
}

// ---------------------------------------------------------------- HUD

function heart(p: Painter, x: number, y: number, filled: boolean): void {
  const c = filled ? GBC.danger : '#404858';
  const d = (dx: number, dy: number, w: number, h: number, col = c) => box(p, col, x + dx * DOT, y + dy * DOT, w * DOT, h * DOT);
  d(1, 0, 4, 4); d(7, 0, 4, 4); d(0, 2, 12, 4); d(2, 6, 8, 3); d(4, 9, 4, 2);
  if (filled) d(2, 2, 2, 2, GBC.white);
}

function drawHud(p: Painter, world: World): void {
  box(p, GBC.hudBg, 0, 0, SCREEN.width, HUD_HEIGHT);
  box(p, GBC.hudFrame, 0, HUD_HEIGHT - 2 * DOT, SCREEN.width, 2 * DOT);
  const frame = (x: number, w: number) => {
    box(p, GBC.hudFrame, x, 1, w, 2 * DOT);
    box(p, GBC.hudFrame, x, 1 + 4.4, w, 2 * DOT);
    box(p, GBC.hudFrame, x, 1, 2 * DOT, 4.8);
    box(p, GBC.hudFrame, x + w - 2 * DOT, 1, 2 * DOT, 4.8);
  };
  p.textAlign = 'left';
  font(p, 2);
  frame(2, 18.8);
  p.fillStyle = GBC.gold; p.fillText('B', 3.2, 3.4);
  p.fillStyle = GBC.white; p.fillText('HOLDS', 6.4, 4.8);
  frame(22.4, 18.8);
  p.fillStyle = GBC.gold; p.fillText('Z', 23.6, 3.4);
  p.fillStyle = GBC.white; p.fillText('BUNKS', 26.8, 4.8);
  const hurt = world.agents.filter((a) => a.placement.state === 'unhealthy' || a.placement.state === 'out_of_budget').length;
  const hearts = Math.max(world.agents.length ? 1 : 5, 5 - hurt);
  p.fillStyle = GBC.cream; p.fillText('FACTORY HP', 44.8, 3);
  for (let i = 0; i < 5; i += 1) heart(p, 44.8 + i * 3, 3.6, i < hearts);
  const holds = pendingHoldsOf(world).length || world.agents.filter((a) => a.placement.state === 'hold').length;
  box(p, holds > 0 ? GBC.danger : GBC.success, 64, 1.4, 23.6, 4.2);
  font(p, 2.1);
  p.fillStyle = GBC.white; p.fillText(holds > 0 ? `! HOLDS: ${holds}` : 'NO HOLDS', 66.4, 4.6);
  font(p, 2);
  p.fillStyle = GBC.sky; p.fillText(`SLEEP:${sleepingAgentsOf(world).length}`, 90.8, 4.6);
  p.fillStyle = GBC.gold; p.fillText(`$:${world.agents.filter((a) => a.placement.state === 'out_of_budget').length}`, 106.4, 4.6);
  p.fillStyle = '#ff8888'; p.fillText(`ERR:${world.agents.filter((a) => a.placement.state === 'unhealthy').length}`, 116.8, 4.6);
  font(p, 1.8, false);
  p.fillStyle = GBC.cream; p.fillText('CLICK AGENTS OR BUNKS', 130, 4.6);
}

// ---------------------------------------------------------------- dialogs

function renderDialog(p: Painter, world: World): void {
  const view = buildDialogView(world);
  if (!view) return;
  const f = DIALOG_FRAME;
  const accent = world.dialog?.kind === 'hold' ? GBC.gold : world.dialog?.kind === 'infirmary' ? GBC.danger : '#4888d8';
  // NES double border: ink, cream, ink, accent, then the dark panel.
  rect(p, GBC.ink, f);
  box(p, GBC.cream, f.x + 0.6, f.y + 0.6, f.w - 1.2, f.h - 1.2);
  box(p, GBC.ink, f.x + 1.2, f.y + 1.2, f.w - 2.4, f.h - 2.4);
  box(p, accent, f.x + 1.6, f.y + 1.6, f.w - 3.2, f.h - 3.2);
  box(p, GBC.dialogBg, f.x + 2, f.y + 2, f.w - 4, f.h - 4);
  box(p, GBC.rowBorder, f.x + 4, f.y + 13, f.w - 8, 0.4);
  p.textAlign = 'left';
  font(p, 2.6);
  p.fillStyle = GBC.sky;
  p.fillText(view.title, f.x + 5, f.y + 10);
  font(p, 2.6);
  if (view.rows) {
    view.rows.forEach((row, i) => {
      const r = DIALOG_ROW_RECTS[i]!;
      outlined(p, row.selected ? GBC.rowActive : GBC.rowIdle, r.x, r.y, r.w, r.h, row.selected ? GBC.gold : GBC.rowBorder);
      p.textAlign = 'left';
      p.fillStyle = row.selected ? GBC.gold : GBC.white;
      p.fillText(row.selected ? `▶${row.label}` : row.label, r.x + (row.selected ? 1 : 4.2), r.y + 6.4);
    });
    p.fillStyle = GBC.gold;
    if (view.scrollUp) p.fillText('▲', f.x + f.w - 8, DIALOG_ROW_RECTS[0]!.y + 6.4);
    if (view.scrollDown) p.fillText('▼', f.x + f.w - 8, DIALOG_ROW_RECTS[DIALOG_ROW_RECTS.length - 1]!.y + 6.4);
  } else if (view.lines) {
    font(p, 2.8);
    p.fillStyle = GBC.white;
    view.lines.forEach((line, i) => p.fillText(line, f.x + 6, f.y + 22 + i * 9));
  }
  if (view.error) { font(p, 2.6); p.fillStyle = '#ff8888'; p.fillText(view.error, f.x + 6, f.y + 66); }
  font(p, 2.6);
  for (const btn of view.buttons) {
    outlined(p, btn.selected ? GBC.rowActive : GBC.rowIdle, btn.rect.x, btn.rect.y, btn.rect.w, btn.rect.h, btn.selected ? GBC.gold : GBC.cream);
    p.fillStyle = btn.selected ? GBC.gold : GBC.cream;
    p.textAlign = 'center';
    p.fillText(btn.selected ? `▶${btn.label}` : btn.label, btn.rect.x + btn.rect.w / 2, btn.rect.y + 7.6);
  }
}

// ---------------------------------------------------------------- frame

export function renderFrame(p: Painter, world: World): void {
  drawGrass(p, world);
  drawPlaza(p, world);
  for (const [tx, ty] of TREES) drawTree(p, tx, ty);
  // Sleepers are drawn in their bunks, keyed by the slot pixel they were placed at.
  const sleepers = new Map<string, WorldAgent>();
  for (const a of world.agents) if (a.placement.presence === 'bunk' && a.placement.building === 'barracks') sleepers.set(`${Math.round(a.x)},${Math.round(a.y)}`, a);
  for (const b of BUILDINGS) {
    drawBuilding(p, world, b);
    drawFurniture(p, world, b, sleepers);
  }
  const bunkSet = new Set(sleepers.values());
  // prefers-reduced-motion keeps $! / ERR visible and steady (#624).
  const blinkOn = world.reducedMotion === true || Math.floor(world.ticks / BLINK_PERIOD_TICKS) % 2 === 0;
  // The closest awake agent within reach gets the [A] TALK cue, as in the prototype.
  let talk: WorldAgent | undefined;
  let best = 14;
  if (!world.dialog) {
    for (const a of world.agents) {
      if (bunkSet.has(a)) continue;
      const dist = Math.hypot(a.x - world.x, a.y - world.y);
      if (dist < best) { best = dist; talk = a; }
    }
  }
  // Y-sorted sprites, Dale included, so nearer sprites overlap farther ones.
  const sprites: { y: number; draw: () => void }[] = [];
  for (const agent of world.agents) {
    if (bunkSet.has(agent)) continue;
    sprites.push({ y: agent.y, draw: () => drawAgent(p, world, agent, blinkOn, agent === talk) });
  }
  sprites.push({
    y: world.y,
    draw: () => {
      const m = motionOf(world, '\u0000dale', world.x, world.y);
      drawSprite(p, world.x, world.y, ['#289838', GBC.gold, '#289838'], m, { player: true, still: world.reducedMotion });
      nameTag(p, 'Dale', world.x + DALE_SIZE.w / 2, world.y + DALE_SIZE.h + 0.4, GBC.gold);
    },
  });
  sprites.sort((a, b) => a.y - b.y);
  for (const s of sprites) s.draw();
  // Bunk prompt when Dale stands by the beds.
  const nearBunks = !world.dialog && BUILDINGS[0]!.furniture.some((r) => world.x + DALE_SIZE.w >= r.x - 4 && world.x <= r.x + r.w + 4 && world.y + DALE_SIZE.h >= r.y - 4 && world.y <= r.y + r.h + 6);
  if (nearBunks) marker(p, world, '[A] BUNK BEDS', 33, 22, GBC.hudBg, GBC.gold, false);
  drawHud(p, world);
  // GBC LCD grid (on by default in the prototype).
  for (let sy = HUD_HEIGHT; sy < SCREEN.height; sy += 0.8) box(p, 'rgba(0, 0, 0, 0.06)', 0, sy, SCREEN.width, DOT);
  if (world.agents.length === 0 && !world.dialog && world.settled !== false) renderQuiet(p);
  renderDialog(p, world);
}

/** NES one-line prompt when the compound has no agents (#624). */
function renderQuiet(p: Painter): void {
  const b: Rect = { x: 14, y: 54, w: 132, h: 36 };
  rect(p, GBC.ink, b);
  box(p, GBC.cream, b.x + 0.6, b.y + 0.6, b.w - 1.2, b.h - 1.2);
  box(p, GBC.ink, b.x + 1.2, b.y + 1.2, b.w - 2.4, b.h - 2.4);
  box(p, GBC.dialogBg, b.x + 1.8, b.y + 1.8, b.w - 3.6, b.h - 3.6);
  font(p, 2.6);
  p.textAlign = 'center';
  p.fillStyle = GBC.white;
  p.fillText(EMPTY_PROMPT, 80, 69);
  p.fillStyle = GBC.gold;
  p.fillText(EMPTY_CTA, 80, 80);
}
