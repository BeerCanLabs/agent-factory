/** Game Boy Color style painter for the compound (#620). One call draws one frame of the whole screen. */
import { BUILDINGS, PLAZA, SCREEN, SOLIDS, type Rect } from './layout.js';
import { DALE_SIZE, type World } from './movement.js';

/** The slice of the 2D canvas context the painter uses, so tests can pass a recorder. */
export type Painter = {
  fillStyle: string | CanvasGradient | CanvasPattern;
  font: string;
  textAlign: CanvasTextAlign;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
};

export const PALETTE = { grass: '#8bac0f', path: '#c4cfa1', wall: '#306230', floor: '#e0f8d0', furniture: '#9b7653', ink: '#0f380f', dale: '#d4a017', daleHair: '#5a3a1a' } as const;

const rect = (p: Painter, color: string, r: Rect) => {
  p.fillStyle = color;
  p.fillRect(r.x, r.y, r.w, r.h);
};

export function renderFrame(p: Painter, world: World): void {
  rect(p, PALETTE.grass, { x: 0, y: 0, w: SCREEN.width, h: SCREEN.height });
  // Plaza and the two corridors that join it to the building doors.
  rect(p, PALETTE.path, PLAZA);
  rect(p, PALETTE.path, { x: 0, y: PLAZA.y, w: SCREEN.width, h: PLAZA.h });
  rect(p, PALETTE.path, { x: PLAZA.x, y: 0, w: PLAZA.w, h: SCREEN.height });
  for (const b of BUILDINGS) rect(p, PALETTE.floor, b.bounds);
  // Walls and furniture are the same solids Dale collides with.
  for (const s of SOLIDS) rect(p, BUILDINGS.some((b) => b.furniture.includes(s)) ? PALETTE.furniture : PALETTE.wall, s);
  // The Infirmary is marked with a cross.
  const inf = BUILDINGS.find((b) => b.name === 'Infirmary')!;
  rect(p, '#c0392b', { x: inf.bounds.x + 28, y: inf.bounds.y + 14, w: 8, h: 2 });
  rect(p, '#c0392b', { x: inf.bounds.x + 31, y: inf.bounds.y + 11, w: 2, h: 8 });
  p.fillStyle = PALETTE.ink;
  p.font = '6px monospace';
  p.textAlign = 'center';
  for (const b of BUILDINGS) p.fillText(b.name.toUpperCase(), b.bounds.x + b.bounds.w / 2, b.bounds.y + 10);
  // Dale.
  rect(p, PALETTE.dale, { x: Math.round(world.x), y: Math.round(world.y), w: DALE_SIZE.w, h: DALE_SIZE.h });
  rect(p, PALETTE.daleHair, { x: Math.round(world.x), y: Math.round(world.y), w: DALE_SIZE.w, h: 2 });
}
