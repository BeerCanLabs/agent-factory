/**
 * In-screen 160x144 NES-style dialog state, hit-testing, and keyboard navigation (#622, GAP-302 / TSK-383).
 */
import type { OverworldApprovalRecord } from './client.js';
import { buildingById, overlapsRect, type Rect } from './layout.js';
import { DALE_SIZE, agentRect, type World, type WorldAgent } from './movement.js';

export type BunksDialog = { kind: 'bunks'; selectedIndex: number; scrollOffset: number; busy?: boolean; error?: string };
export type HoldDialog = { kind: 'hold'; filterAgentId?: string; agentId?: string; approvalId?: string; selectedButton: 0 | 1 | 2; holdIndex: number; busy?: boolean; error?: string };
export type TalkDialog = { kind: 'talk'; agentId: string };
export type InfirmaryDialog = { kind: 'infirmary'; agentId: string; variant: 'budget' | 'error' };
export type OverworldDialog = BunksDialog | HoldDialog | TalkDialog | InfirmaryDialog;

export type DialogAction =
  | { kind: 'none' }
  | { kind: 'close' }
  | { kind: 'wake'; agentId: string }
  | { kind: 'decide'; approvalId?: string; decision: 'approve' | 'reject' };

export type DialogView = {
  title: string; rows?: { label: string; selected: boolean }[]; lines?: string[]; error?: string;
  buttons: { label: string; rect: Rect; selected: boolean }[]; scrollUp?: boolean; scrollDown?: boolean;
};

export const DIALOG_FRAME: Rect = { x: 6, y: 50, w: 148, h: 88 };
export const DIALOG_ROW_RECTS: readonly Rect[] = [0, 1, 2, 3].map((i) => ({ x: 12, y: 66 + i * 10, w: 136, h: 9 }));
export const HOLD_BUTTON_RECTS: readonly [Rect, Rect, Rect] = [
  { x: 12, y: 121, w: 42, h: 11 }, { x: 59, y: 121, w: 42, h: 11 }, { x: 106, y: 121, w: 42, h: 11 },
];
export const CLOSE_BUTTON_RECT: Rect = HOLD_BUTTON_RECTS[2];

const MAX_COLS = 30;
export const pointInRect = (px: number, py: number, r: Rect) => px >= r.x && px < r.x + r.w && py >= r.y && py < r.y + r.h;
export const sanitizeText = (raw: string, max = MAX_COLS) => {
  const s = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 2))}..`;
};

function wrapLines(raw: string, maxLines = 2): string[] {
  const out: string[] = [];
  let cur = '';
  for (const w of sanitizeText(raw, MAX_COLS * maxLines + 12).split(' ').filter(Boolean)) {
    const nxt = cur ? `${cur} ${w}` : w;
    if (nxt.length <= MAX_COLS) cur = nxt;
    else { if (cur) out.push(cur); if (out.length >= maxLines) return out; cur = sanitizeText(w); }
  }
  return cur && out.length < maxLines ? [...out, cur] : out;
}

export const sleepingAgentsOf = (w: World) => w.agents.filter((a) => a.placement.presence === 'bunk' || a.placement.state === 'sleeping');
export const pendingHoldsOf = (w: World, agentId?: string) => w.approvals.filter((a) => a.state === 'pending' && (!agentId || a.agentId === agentId));
export const closeDialog = (w: World) => { w.dialog = null; };

export function openBunksDialog(world: World, focusId?: string): void {
  const idx = focusId ? Math.max(0, sleepingAgentsOf(world).findIndex((a) => a.id === focusId)) : 0;
  world.path = [];
  world.dialog = { kind: 'bunks', selectedIndex: idx, scrollOffset: Math.max(0, idx - 3) };
}

export function openHoldDialog(world: World, agentId?: string): void {
  const first = pendingHoldsOf(world, agentId)[0];
  world.path = [];
  world.dialog = {
    kind: 'hold', filterAgentId: agentId, agentId: first?.agentId ?? agentId, approvalId: first?.approvalId,
    selectedButton: 0, holdIndex: 0, ...(world.approvalsAuthError && !first ? { error: 'Not authorized to read holds' } : {}),
  };
}

export function openAgentDialog(world: World, agent: WorldAgent): void {
  world.path = [];
  const { state, indicator, presence } = agent.placement;
  if (state === 'hold') return void openHoldDialog(world, agent.id);
  if (state === 'out_of_budget' || indicator === '$!') return void (world.dialog = { kind: 'infirmary', agentId: agent.id, variant: 'budget' });
  if (state === 'unhealthy' || indicator === 'ERR') return void (world.dialog = { kind: 'infirmary', agentId: agent.id, variant: 'error' });
  if (presence === 'bunk' || state === 'sleeping') return void openBunksDialog(world, agent.id);
  world.dialog = { kind: 'talk', agentId: agent.id };
}

const prio = (a: WorldAgent) =>
  a.placement.state === 'hold' ? 0 : a.placement.state === 'out_of_budget' || a.placement.state === 'unhealthy' ? 1 : a.placement.presence === 'bunk' || a.placement.state === 'sleeping' ? 2 : 3;

export function findClickTarget(world: World, px: number, py: number): { kind: 'agent'; agent: WorldAgent } | { kind: 'bunk' } | null {
  const hit = world.agents.filter((a) => pointInRect(px, py, { x: a.x - 2, y: a.y - 2, w: 10, h: 10 })).sort((a, b) => prio(a) - prio(b))[0];
  if (hit) return { kind: 'agent', agent: hit };
  return buildingById('barracks').furniture.some((b) => pointInRect(px, py, { x: b.x - 1, y: b.y - 1, w: b.w + 2, h: b.h + 2 })) ? { kind: 'bunk' } : null;
}

export function interactAtDale(world: World): boolean {
  const probe: Rect = { x: world.x - 6, y: world.y - 6, w: DALE_SIZE.w + 12, h: DALE_SIZE.h + 12 };
  const near = world.agents.filter((a) => overlapsRect(probe, agentRect(a.x, a.y)))
    .sort((a, b) => Math.hypot(a.x - world.x, a.y - world.y) - Math.hypot(b.x - world.x, b.y - world.y) || prio(a) - prio(b))[0];
  if (near) { openAgentDialog(world, near); return true; }
  if (buildingById('barracks').furniture.some((b) => overlapsRect(probe, b))) { openBunksDialog(world); return true; }
  return false;
}

export function hitTestDialog(world: World, px: number, py: number): DialogAction {
  const dlg = world.dialog;
  if (!dlg) return { kind: 'none' };
  if (dlg.kind === 'hold') {
    if (pointInRect(px, py, HOLD_BUTTON_RECTS[2])) return { kind: 'close' };
    if (dlg.busy) return { kind: 'none' };
    for (const [i, d] of [[0, 'approve'], [1, 'reject']] as const) {
      if (pointInRect(px, py, HOLD_BUTTON_RECTS[i])) { dlg.selectedButton = i; return { kind: 'decide', approvalId: dlg.approvalId, decision: d }; }
    }
    return { kind: 'none' };
  }
  if (pointInRect(px, py, CLOSE_BUTTON_RECT)) return { kind: 'close' };
  if (dlg.kind === 'bunks' && !dlg.busy) {
    const sleepers = sleepingAgentsOf(world);
    const i = DIALOG_ROW_RECTS.findIndex((r) => pointInRect(px, py, r));
    if (i >= 0 && sleepers[dlg.scrollOffset + i]) {
      dlg.selectedIndex = dlg.scrollOffset + i;
      return { kind: 'wake', agentId: sleepers[dlg.selectedIndex]!.id };
    }
  }
  return { kind: 'none' };
}

export function handleDialogKey(world: World, key: string): DialogAction {
  const dlg = world.dialog;
  if (!dlg) return { kind: 'none' };
  if (key === 'Escape') return { kind: 'close' };
  if ((dlg.kind === 'bunks' || dlg.kind === 'hold') && dlg.busy) return { kind: 'none' };
  const ok = key === 'Enter' || key === ' ' || key === 'e';
  if (dlg.kind === 'bunks') {
    const sleepers = sleepingAgentsOf(world);
    if (key === 'ArrowUp' || key === 'w') { dlg.selectedIndex = Math.max(0, dlg.selectedIndex - 1); dlg.scrollOffset = Math.min(dlg.scrollOffset, dlg.selectedIndex); }
    else if (key === 'ArrowDown' || key === 's') { dlg.selectedIndex = Math.min(sleepers.length, dlg.selectedIndex + 1); if (dlg.selectedIndex < sleepers.length) dlg.scrollOffset = Math.max(dlg.scrollOffset, dlg.selectedIndex - 3); }
    else if (ok) return sleepers[dlg.selectedIndex] ? { kind: 'wake', agentId: sleepers[dlg.selectedIndex]!.id } : { kind: 'close' };
    return { kind: 'none' };
  }
  if (dlg.kind === 'hold') {
    if (key === 'ArrowLeft' || key === 'a') dlg.selectedButton = ((dlg.selectedButton + 2) % 3) as 0 | 1 | 2;
    else if (key === 'ArrowRight' || key === 'd' || key === 'Tab') dlg.selectedButton = ((dlg.selectedButton + 1) % 3) as 0 | 1 | 2;
    else if (key === 'ArrowUp' || key === 'w' || key === 'ArrowDown' || key === 's') {
      const m = pendingHoldsOf(world, dlg.filterAgentId);
      if (m.length > 1) {
        dlg.holdIndex = (dlg.holdIndex + (key === 'ArrowUp' || key === 'w' ? -1 : 1) + m.length) % m.length;
        dlg.approvalId = m[dlg.holdIndex]!.approvalId; dlg.agentId = m[dlg.holdIndex]!.agentId; dlg.error = undefined;
      }
    } else if (ok) return dlg.selectedButton === 2 ? { kind: 'close' } : { kind: 'decide', approvalId: dlg.approvalId, decision: dlg.selectedButton === 0 ? 'approve' : 'reject' };
    return { kind: 'none' };
  }
  return ok ? { kind: 'close' } : { kind: 'none' };
}

export function buildDialogView(world: World): DialogView | null {
  const dlg = world.dialog;
  if (!dlg) return null;
  const labelOf = (id?: string) => id ? sanitizeText(world.agents.find((a) => a.id === id)?.name ?? id, 16).toUpperCase() : 'FACTORY';
  const closeBtn = (selected = true) => [{ label: 'CLOSE', rect: CLOSE_BUTTON_RECT, selected }];
  if (dlg.kind === 'bunks') {
    const sleepers = sleepingAgentsOf(world);
    const vis = sleepers.slice(dlg.scrollOffset, dlg.scrollOffset + 4);
    return {
      title: 'BARRACKS BUNKS',
      ...(sleepers.length ? { rows: vis.map((a, i) => ({ label: `${sanitizeText(a.name ?? a.id, 18).toUpperCase()} [WAKE]`, selected: dlg.scrollOffset + i === dlg.selectedIndex })) } : { lines: ['NO SLEEPING AGENTS'] }),
      scrollUp: dlg.scrollOffset > 0, scrollDown: dlg.scrollOffset + 4 < sleepers.length,
      error: dlg.busy ? 'WAKING AGENT...' : dlg.error ? sanitizeText(dlg.error) : undefined,
      buttons: closeBtn(sleepers.length === 0 || dlg.selectedIndex >= sleepers.length),
    };
  }
  if (dlg.kind === 'hold') {
    const m = pendingHoldsOf(world, dlg.filterAgentId);
    const cur = m.find((x) => x.approvalId === dlg.approvalId) ?? m[0];
    const lines = cur
      ? [`AGENT: ${labelOf(cur.agentId)}`, ...wrapLines(cur.hold?.title ?? cur.tool ?? cur.route ?? 'APPROVAL NEEDED', 2), ...(cur.hold?.summary ? wrapLines(cur.hold.summary, 1) : [])]
      : [dlg.agentId ? `AGENT: ${labelOf(dlg.agentId)}` : 'NO PENDING HOLDS', ...(dlg.agentId ? ['WAITING FOR HUMAN HOLD'] : [])];
    return {
      title: m.length > 1 ? `HOLD (${dlg.holdIndex + 1}/${m.length})` : 'HOLD', lines,
      error: dlg.busy ? 'SENDING DECISION...' : dlg.error ? sanitizeText(dlg.error) : undefined,
      buttons: ['APPROVE', 'DENY', 'LATER'].map((label, i) => ({ label, rect: HOLD_BUTTON_RECTS[i]!, selected: dlg.selectedButton === i })),
    };
  }
  const a = world.agents.find((x) => x.id === dlg.agentId);
  if (dlg.kind === 'talk') {
    const bldg = world.topology?.buildings.find((b) => b.id === a?.placement.building)?.label ?? a?.placement.building ?? 'COMPOUND';
    return {
      title: labelOf(dlg.agentId),
      lines: [`ROLE: ${sanitizeText(a?.placement.station?.role ?? a?.role ?? 'AGENT', 22).toUpperCase()}`, `STATUS: ${sanitizeText(a?.state ?? a?.placement.state ?? 'AWAKE', 18).toUpperCase()}`, `AT: ${sanitizeText(bldg, 18).toUpperCase()}`],
      buttons: closeBtn(),
    };
  }
  const [sp, lm] = [a?.currentSpendUsd, a?.spendLimitUsd];
  return dlg.variant === 'budget'
    ? { title: 'TREASURY ALERT', lines: [`AGENT: ${labelOf(dlg.agentId)}`, 'STATUS: OUT OF BUDGET ($!)', typeof sp === 'number' && typeof lm === 'number' ? `DAY: $${sp.toFixed(2)} / $${lm.toFixed(2)}` : typeof sp === 'number' ? `DAY SPEND: $${sp.toFixed(2)}` : 'READ-ONLY BUDGET ALERT', 'MANAGE BUDGET IN CONSOLE'], buttons: closeBtn() }
    : { title: 'INFIRMARY (READ-ONLY)', lines: [`AGENT: ${labelOf(dlg.agentId)}`, `STATUS: ${sanitizeText(a?.state ?? 'UNHEALTHY', 20).toUpperCase()}`, ...wrapLines(a?.error ?? a?.state ?? 'HEALTH CHECK FAILED', 2)], buttons: closeBtn() };
}
