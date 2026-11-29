/** Game Boy Color style painter for the compound (#620) and live topology-placed agents (#621, GAP-301 / TSK-382). */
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

export const PALETTE = {
  grass: '#8bac0f',
  path: '#c4cfa1',
  wall: '#306230',
  floor: '#e0f8d0',
  furniture: '#9b7653',
  ink: '#0f380f',
  dale: '#d4a017',
  daleHair: '#5a3a1a',
  agentSleeping: '#4a6b53',
  agentSleepingCap: '#2d4a3e',
  agentStationary: '#2e6f95',
  agentStationaryHair: '#1d3557',
  agentRoaming: '#3b82c4',
  agentRoamingHair: '#1b3b5a',
  budgetAlert: '#b45309',
  errorAlert: '#c0392b',
  holdAlert: '#8a5a00',
} as const;

export const BLINK_PERIOD_TICKS = 20;

const rect = (p: Painter, color: string, r: Rect) => {
  p.fillStyle = color;
  p.fillRect(r.x, r.y, r.w, r.h);
};

function agentColors(agent: WorldAgent): { body: string; cap: string } {
  if (agent.placement.presence === 'bunk') {
    return { body: PALETTE.agentSleeping, cap: PALETTE.agentSleepingCap };
  }
  if (agent.placement.presence === 'stationary') {
    return { body: PALETTE.agentStationary, cap: PALETTE.agentStationaryHair };
  }
  return { body: PALETTE.agentRoaming, cap: PALETTE.agentRoamingHair };
}

function drawAgent(p: Painter, agent: WorldAgent, blinkOn: boolean): void {
  const x = Math.round(agent.x);
  const y = Math.round(agent.y);
  const { body, cap } = agentColors(agent);
  rect(p, body, { x, y, w: AGENT_SIZE.w, h: AGENT_SIZE.h });
  rect(p, cap, { x, y, w: AGENT_SIZE.w, h: 2 });

  const cx = Math.max(8, Math.min(SCREEN.width - 8, Math.round(x + AGENT_SIZE.w / 2)));
  const my = Math.max(7, y - 2);
  if (agent.placement.indicator) {
    if (!blinkOn) return;
    p.fillStyle = agent.placement.indicator === '$!' ? PALETTE.budgetAlert : PALETTE.errorAlert;
    p.fillText(agent.placement.indicator, cx, my);
  } else if (agent.placement.state === 'hold') {
    p.fillStyle = PALETTE.holdAlert;
    p.fillText('HOLD', cx, my);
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
    const label = world.topology?.buildings.find((tb) => tb.id === b.id)?.label ?? b.name;
    p.fillText(label.toUpperCase(), b.bounds.x + b.bounds.w / 2, b.bounds.y + 10);
  }
  const blinkOn = Math.floor(world.ticks / BLINK_PERIOD_TICKS) % 2 === 0;
  for (const agent of world.agents) drawAgent(p, agent, blinkOn);
  // Dale is drawn last so he stays on top.
  rect(p, PALETTE.dale, { x: Math.round(world.x), y: Math.round(world.y), w: DALE_SIZE.w, h: DALE_SIZE.h });
  rect(p, PALETTE.daleHair, { x: Math.round(world.x), y: Math.round(world.y), w: DALE_SIZE.w, h: 2 });
}
