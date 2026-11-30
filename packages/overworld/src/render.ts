/** Game Boy Color style painter for the compound (#620) and live topology-placed agents (#621, GAP-301 / TSK-382). */
import { DIALOG_FRAME, DIALOG_ROW_RECTS, buildDialogView } from './dialog.js';
import { BUILDINGS, PLAZA, SCREEN, SOLIDS, type Rect } from './layout.js';
import { AGENT_SIZE, DALE_SIZE, type World, type WorldAgent } from './movement.js';

/** The slice of the 2D canvas context the painter uses, so tests can pass a recorder. */
export type Painter = {
  fillStyle: string | CanvasGradient | CanvasPattern;
  font: string;
  textAlign: CanvasTextAlign;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
};

export const EMPTY_PROMPT = 'The factory is quiet. No agents yet';
export const EMPTY_CTA = 'Create an agent in Console';

export const PALETTE = { grass: '#8bac0f', path: '#c4cfa1', wall: '#306230', floor: '#e0f8d0', furniture: '#9b7653', ink: '#0f380f', dale: '#d4a017', daleHair: '#5a3a1a' } as const;
const AGENT_PALETTE = {
  bunk: ['#4a6b53', '#2d4a3e'],
  stationary: ['#2e6f95', '#1d3557'],
  roaming: ['#3b82c4', '#1b3b5a'],
  budgetAlert: '#b45309',
  errorAlert: '#c0392b',
  holdAlert: '#8a5a00',
} as const;

export const BLINK_PERIOD_TICKS = 20;

const rect = (p: Painter, color: string, r: Rect) => {
  p.fillStyle = color;
  p.fillRect(r.x, r.y, r.w, r.h);
};

function drawAgent(p: Painter, agent: WorldAgent, blinkOn: boolean): void {
  const x = Math.round(agent.x);
  const y = Math.round(agent.y);
  const [body, cap] = AGENT_PALETTE[agent.placement.presence];
  rect(p, body, { x, y, w: AGENT_SIZE.w, h: AGENT_SIZE.h });
  rect(p, cap, { x, y, w: AGENT_SIZE.w, h: 2 });

  const cx = Math.max(8, Math.min(SCREEN.width - 8, Math.round(x + AGENT_SIZE.w / 2)));
  const my = Math.max(7, y - 2);
  if (agent.placement.indicator) {
    if (!blinkOn) return;
    p.fillStyle = agent.placement.indicator === '$!' ? AGENT_PALETTE.budgetAlert : AGENT_PALETTE.errorAlert;
    p.fillText(agent.placement.indicator, cx, my);
  } else if (agent.placement.state === 'hold') {
    p.fillStyle = AGENT_PALETTE.holdAlert;
    p.fillText('HOLD', cx, my);
  }
}

function renderDialog(p: Painter, world: World): void {
  const view = buildDialogView(world);
  if (!view) return;
  const f = DIALOG_FRAME;
  rect(p, PALETTE.ink, f);
  rect(p, PALETTE.floor, { x: f.x + 2, y: f.y + 2, w: f.w - 4, h: f.h - 4 });
  rect(p, PALETTE.wall, { x: f.x + 3, y: f.y + 3, w: f.w - 6, h: f.h - 6 });
  rect(p, PALETTE.floor, { x: f.x + 4, y: f.y + 4, w: f.w - 8, h: f.h - 8 });
  rect(p, PALETTE.wall, { x: f.x + 4, y: f.y + 4, w: f.w - 8, h: 10 });
  p.font = '6px monospace';
  p.textAlign = 'left';
  p.fillStyle = PALETTE.floor;
  p.fillText(view.title, f.x + 7, f.y + 11);
  if (view.rows) {
    view.rows.forEach((row, i) => {
      const r = DIALOG_ROW_RECTS[i]!;
      if (row.selected) rect(p, PALETTE.ink, r);
      p.fillStyle = row.selected ? PALETTE.floor : PALETTE.ink;
      p.fillText(`${row.selected ? '>' : ' '}${row.label}`, r.x + 2, r.y + 7);
    });
    const selIdx = view.rows.findIndex((r) => r.selected);
    if (view.scrollUp) { p.fillStyle = selIdx === 0 ? PALETTE.floor : PALETTE.ink; p.fillText('^', f.x + f.w - 11, DIALOG_ROW_RECTS[0]!.y + 7); }
    if (view.scrollDown) { p.fillStyle = selIdx === DIALOG_ROW_RECTS.length - 1 ? PALETTE.floor : PALETTE.ink; p.fillText('v', f.x + f.w - 11, DIALOG_ROW_RECTS[DIALOG_ROW_RECTS.length - 1]!.y + 7); }
  } else if (view.lines) {
    p.fillStyle = PALETTE.ink;
    view.lines.forEach((line, i) => p.fillText(line, f.x + 7, f.y + 23 + i * 10));
  }
  if (view.error) { p.fillStyle = AGENT_PALETTE.errorAlert; p.fillText(view.error, f.x + 7, f.y + 65); }
  for (const btn of view.buttons) {
    rect(p, PALETTE.ink, btn.rect);
    if (!btn.selected) rect(p, PALETTE.path, { x: btn.rect.x + 1, y: btn.rect.y + 1, w: btn.rect.w - 2, h: btn.rect.h - 2 });
    p.fillStyle = btn.selected ? PALETTE.floor : PALETTE.ink;
    p.textAlign = 'center';
    p.fillText(btn.selected ? `>${btn.label}` : btn.label, btn.rect.x + Math.floor(btn.rect.w / 2), btn.rect.y + 8);
  }
}

export function renderFrame(p: Painter, world: World): void {
  rect(p, PALETTE.grass, { x: 0, y: 0, w: SCREEN.width, h: SCREEN.height });
  // Plaza and the two corridors that join it to the building doors.
  rect(p, PALETTE.path, PLAZA);
  rect(p, PALETTE.path, { x: 0, y: PLAZA.y, w: SCREEN.width, h: PLAZA.h });
  rect(p, PALETTE.path, { x: PLAZA.x, y: 0, w: PLAZA.w, h: SCREEN.height });
  for (const b of BUILDINGS) rect(p, PALETTE.floor, b.bounds);
  // Walls and furniture are the same solids walking sprites collide with.
  for (const s of SOLIDS) rect(p, BUILDINGS.some((b) => b.furniture.includes(s)) ? PALETTE.furniture : PALETTE.wall, s);
  // The Infirmary is marked with a cross.
  const inf = BUILDINGS.find((b) => b.name === 'Infirmary')!;
  rect(p, '#c0392b', { x: inf.bounds.x + 28, y: inf.bounds.y + 14, w: 8, h: 2 });
  rect(p, '#c0392b', { x: inf.bounds.x + 31, y: inf.bounds.y + 11, w: 2, h: 8 });
  p.fillStyle = PALETTE.ink;
  p.font = '6px monospace';
  p.textAlign = 'center';
  for (const b of BUILDINGS) {
    const raw = world.topology?.buildings?.find((tb) => tb?.id === b.id)?.label;
    const label = typeof raw === 'string' && raw.length > 0 ? raw : b.name;
    p.fillText(label.toUpperCase(), b.bounds.x + b.bounds.w / 2, b.bounds.y + 10);
  }
  // prefers-reduced-motion keeps $! / ERR visible and steady (#624).
  const blinkOn = world.reducedMotion === true || Math.floor(world.ticks / BLINK_PERIOD_TICKS) % 2 === 0;
  for (const agent of world.agents) drawAgent(p, agent, blinkOn);
  // Dale is drawn last so he stays on top of the compound. The quiet prompt, when there are no agents, sits over him.
  rect(p, PALETTE.dale, { x: Math.round(world.x), y: Math.round(world.y), w: DALE_SIZE.w, h: DALE_SIZE.h });
  rect(p, PALETTE.daleHair, { x: Math.round(world.x), y: Math.round(world.y), w: DALE_SIZE.w, h: 2 });
  if (world.agents.length === 0 && !world.dialog && world.settled !== false) renderQuiet(p);
  renderDialog(p, world);
}

/** NES one-line prompt when the compound has no agents (#624). */
function renderQuiet(p: Painter): void {
  const box: Rect = { x: 8, y: 56, w: 144, h: 32 };
  rect(p, PALETTE.ink, box);
  rect(p, PALETTE.floor, { x: 10, y: 58, w: 140, h: 28 });
  p.font = '5px monospace';
  p.textAlign = 'center';
  p.fillStyle = PALETTE.ink;
  p.fillText(EMPTY_PROMPT, 80, 70);
  p.fillText(EMPTY_CTA, 80, 82);
}
