/** In-screen 160x144 NES dialogs, hit-testing, and keyboard navigation (#622, GAP-302 / TSK-383). */
import type { OverworldApprovalRecord } from './client.js';
import { buildingById, overlapsRect, type Rect } from './layout.js';
import { DALE_SIZE, agentRect, type World, type WorldAgent } from './movement.js';

export type BunksDialog = { kind: 'bunks'; selectedIndex: number; scrollOffset: number; closeFocused?: boolean; busy?: boolean; error?: string };
export type HoldDialog = { kind: 'hold'; filterAgentId?: string; agentId?: string; approvalId?: string; selectedButton: 0 | 1 | 2; holdIndex: number; busy?: boolean; error?: string };
export type TalkDialog = { kind: 'talk'; agentId: string };
export type InfirmaryDialog = { kind: 'infirmary'; agentId: string; variant: 'budget' | 'error' };
export type OverworldDialog = BunksDialog | HoldDialog | TalkDialog | InfirmaryDialog;
export type DialogAction = { kind: 'none' } | { kind: 'close' } | { kind: 'wake'; agentId: string } | { kind: 'decide'; approvalId?: string; decision: 'approve' | 'reject' };
export type DialogView = { title: string; rows?: { label: string; selected: boolean }[]; lines?: string[]; error?: string; buttons: { label: string; rect: Rect; selected: boolean }[]; scrollUp?: boolean; scrollDown?: boolean };

export const DIALOG_FRAME: Rect = { x: 6, y: 50, w: 148, h: 88 };
export const DIALOG_ROW_RECTS: readonly Rect[] = [0, 1, 2, 3].map((i) => ({ x: 12, y: 66 + i * 10, w: 136, h: 9 }));
export const HOLD_BUTTON_RECTS: readonly [Rect, Rect, Rect] = [{ x: 12, y: 121, w: 42, h: 11 }, { x: 59, y: 121, w: 42, h: 11 }, { x: 106, y: 121, w: 42, h: 11 }];
export const CLOSE_BUTTON_RECT: Rect = HOLD_BUTTON_RECTS[2];

const COLS = 30, ROWS = 4;
export const pointInRect = (px: number, py: number, r: Rect) => px >= r.x && px < r.x + r.w && py >= r.y && py < r.y + r.h;
export const sanitizeText = (raw: string, max = COLS) => {
  const s = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 2))}..`;
};
function wrapLines(raw: string, maxLines = 2): string[] {
  const out: string[] = []; let cur = '';
  for (const w of sanitizeText(raw, COLS * maxLines + 12).split(' ').filter(Boolean)) {
    const nxt = cur ? `${cur} ${w}` : w;
    if (nxt.length <= COLS) cur = nxt;
    else { if (cur) out.push(cur); if (out.length >= maxLines) return out; cur = sanitizeText(w); }
  }
  return cur && out.length < maxLines ? [...out, cur] : out;
}

export const sleepingAgentsOf = (w: World) => w.agents.filter((a) => a.placement.presence === 'bunk' || a.placement.state === 'sleeping');
export const pendingHoldsOf = (w: World, agentId?: string) => w.approvals.filter((a) => a.state === 'pending' && (!agentId || a.agentId === agentId));
export const closeDialog = (w: World) => { w.dialog = null; };

function resolveBunks(w: World, d: BunksDialog) {
  const s = sleepingAgentsOf(w);
  if (!s.length) { d.selectedIndex = 0; d.scrollOffset = 0; d.closeFocused = false; return s; }
  d.selectedIndex = Math.max(0, Math.min(d.selectedIndex, s.length - 1));
  d.scrollOffset = Math.max(0, Math.min(d.scrollOffset, Math.max(0, s.length - ROWS)));
  if (d.selectedIndex < d.scrollOffset) d.scrollOffset = d.selectedIndex;
  else if (d.selectedIndex >= d.scrollOffset + ROWS) d.scrollOffset = d.selectedIndex - ROWS + 1;
  return s;
}
function resolveHold(w: World, d: HoldDialog) {
  const m = pendingHoldsOf(w, d.filterAgentId);
  if (!m.length) { d.holdIndex = 0; d.approvalId = undefined; d.agentId = d.filterAgentId; return { m, cur: undefined, idx: 0 }; }
  let idx = d.approvalId ? m.findIndex((x) => x.approvalId === d.approvalId) : -1;
  if (idx < 0) idx = Math.max(0, Math.min(d.holdIndex, m.length - 1));
  const cur = m[idx]!;
  d.holdIndex = idx; d.approvalId = cur.approvalId; d.agentId = cur.agentId;
  return { m, cur, idx };
}

export function openBunksDialog(w: World, focusId?: string): void {
  const idx = focusId ? Math.max(0, sleepingAgentsOf(w).findIndex((a) => a.id === focusId)) : 0;
  w.path = []; w.dialog = { kind: 'bunks', selectedIndex: idx, scrollOffset: Math.max(0, idx - 3) };
  resolveBunks(w, w.dialog);
}
export function openHoldDialog(w: World, agentId?: string): void {
  w.path = [];
  const d: HoldDialog = { kind: 'hold', filterAgentId: agentId, selectedButton: 0, holdIndex: 0 };
  if (w.approvalsAuthError && !resolveHold(w, d).cur) d.error = 'Not authorized to read holds';
  w.dialog = d;
}
export function openAgentDialog(w: World, a: WorldAgent): void {
  w.path = [];
  const { state, indicator, presence } = a.placement;
  if (state === 'hold') return void openHoldDialog(w, a.id);
  if (state === 'out_of_budget' || indicator === '$!') return void (w.dialog = { kind: 'infirmary', agentId: a.id, variant: 'budget' });
  if (state === 'unhealthy' || indicator === 'ERR') return void (w.dialog = { kind: 'infirmary', agentId: a.id, variant: 'error' });
  if (presence === 'bunk' || state === 'sleeping') return void openBunksDialog(w, a.id);
  w.dialog = { kind: 'talk', agentId: a.id };
}

const prio = (a: WorldAgent) => a.placement.state === 'hold' ? 0 : a.placement.state === 'out_of_budget' || a.placement.state === 'unhealthy' ? 1 : a.placement.presence === 'bunk' || a.placement.state === 'sleeping' ? 2 : 3;
function hitsAgent(a: WorldAgent, px: number, py: number) {
  if (pointInRect(px, py, { x: a.x - 2, y: a.y - 2, w: 10, h: 10 })) return true;
  if (!a.placement.indicator && a.placement.state !== 'hold') return false;
  const cx = Math.max(8, Math.min(152, Math.round(a.x + 3))), my = Math.max(7, Math.round(a.y) - 2);
  return pointInRect(px, py, { x: Math.max(0, cx - 8), y: Math.max(0, my - 7), w: 16, h: 8 });
}
export function findClickTarget(w: World, px: number, py: number): { kind: 'agent'; agent: WorldAgent } | { kind: 'bunk' } | null {
  const hit = w.agents.filter((a) => hitsAgent(a, px, py)).sort((a, b) => prio(a) - prio(b))[0];
  return hit ? { kind: 'agent', agent: hit } : buildingById('barracks').furniture.some((b) => pointInRect(px, py, { x: b.x - 1, y: b.y - 1, w: b.w + 2, h: b.h + 2 })) ? { kind: 'bunk' } : null;
}
export function interactAtDale(w: World): boolean {
  const probe: Rect = { x: w.x - 6, y: w.y - 6, w: DALE_SIZE.w + 12, h: DALE_SIZE.h + 12 };
  const near = w.agents.filter((a) => overlapsRect(probe, agentRect(a.x, a.y))).sort((a, b) => Math.hypot(a.x - w.x, a.y - w.y) - Math.hypot(b.x - w.x, b.y - w.y) || prio(a) - prio(b))[0];
  if (near) { openAgentDialog(w, near); return true; }
  return buildingById('barracks').furniture.some((b) => overlapsRect(probe, b)) ? (openBunksDialog(w), true) : false;
}

export function hitTestDialog(w: World, px: number, py: number): DialogAction {
  const d = w.dialog;
  if (!d) return { kind: 'none' };
  if (d.kind === 'hold') {
    if (pointInRect(px, py, HOLD_BUTTON_RECTS[2])) return { kind: 'close' };
    if (d.busy) return { kind: 'none' };
    const { cur } = resolveHold(w, d);
    for (const [i, dec] of [[0, 'approve'], [1, 'reject']] as const) if (pointInRect(px, py, HOLD_BUTTON_RECTS[i])) { d.selectedButton = i; return { kind: 'decide', approvalId: cur?.approvalId, decision: dec }; }
    return { kind: 'none' };
  }
  if (pointInRect(px, py, CLOSE_BUTTON_RECT)) return { kind: 'close' };
  if (d.kind === 'bunks' && !d.busy) {
    const s = resolveBunks(w, d), i = DIALOG_ROW_RECTS.findIndex((r) => pointInRect(px, py, r));
    if (i >= 0 && s[d.scrollOffset + i]) { d.selectedIndex = d.scrollOffset + i; d.closeFocused = false; return { kind: 'wake', agentId: s[d.selectedIndex]!.id }; }
  }
  return { kind: 'none' };
}

export function handleDialogKey(w: World, key: string): DialogAction {
  const d = w.dialog;
  if (!d) return { kind: 'none' };
  if (key === 'Escape') return { kind: 'close' };
  if ((d.kind === 'bunks' || d.kind === 'hold') && d.busy) return { kind: 'none' };
  const ok = key === 'Enter' || key === ' ' || key === 'e';
  if (d.kind === 'bunks') {
    const s = resolveBunks(w, d);
    if (key === 'ArrowUp' || key === 'w') { if (d.closeFocused) d.closeFocused = false; else d.selectedIndex = Math.max(0, d.selectedIndex - 1); resolveBunks(w, d); }
    else if (key === 'ArrowDown' || key === 's') { if (!s.length || d.selectedIndex >= s.length - 1) d.closeFocused = true; else { d.selectedIndex += 1; resolveBunks(w, d); } }
    else if (ok) return !d.closeFocused && s[d.selectedIndex] ? { kind: 'wake', agentId: s[d.selectedIndex]!.id } : { kind: 'close' };
    return { kind: 'none' };
  }
  if (d.kind === 'hold') {
    const { m, cur, idx } = resolveHold(w, d);
    if (key === 'ArrowLeft' || key === 'a') d.selectedButton = ((d.selectedButton + 2) % 3) as 0 | 1 | 2;
    else if (key === 'ArrowRight' || key === 'd' || key === 'Tab') d.selectedButton = ((d.selectedButton + 1) % 3) as 0 | 1 | 2;
    else if ((key === 'ArrowUp' || key === 'w' || key === 'ArrowDown' || key === 's') && m.length > 1) {
      d.holdIndex = (idx + (key === 'ArrowUp' || key === 'w' ? -1 : 1) + m.length) % m.length;
      d.approvalId = m[d.holdIndex]!.approvalId; d.agentId = m[d.holdIndex]!.agentId; d.error = undefined;
    } else if (ok) return d.selectedButton === 2 ? { kind: 'close' } : { kind: 'decide', approvalId: cur?.approvalId, decision: d.selectedButton === 0 ? 'approve' : 'reject' };
    return { kind: 'none' };
  }
  return ok ? { kind: 'close' } : { kind: 'none' };
}

export function buildDialogView(w: World): DialogView | null {
  const d = w.dialog;
  if (!d) return null;
  const up = (s: string, max = COLS) => sanitizeText(s, max).toUpperCase();
  const labelOf = (id?: string) => id ? up(w.agents.find((a) => a.id === id)?.name ?? id, 16) : 'FACTORY';
  const closeBtn = (selected = true) => [{ label: 'CLOSE', rect: CLOSE_BUTTON_RECT, selected }];
  if (d.kind === 'bunks') {
    const s = resolveBunks(w, d), onClose = !s.length || Boolean(d.closeFocused);
    return { title: 'BARRACKS BUNKS', ...(s.length ? { rows: s.slice(d.scrollOffset, d.scrollOffset + ROWS).map((a, i) => ({ label: `${up(a.name ?? a.id, 18)} [WAKE]`, selected: !onClose && d.scrollOffset + i === d.selectedIndex })) } : { lines: ['NO SLEEPING AGENTS'] }), scrollUp: d.scrollOffset > 0, scrollDown: d.scrollOffset + ROWS < s.length, error: d.busy ? 'WAKING...' : d.error ? sanitizeText(d.error) : undefined, buttons: closeBtn(onClose) };
  }
  if (d.kind === 'hold') {
    const { m, cur, idx } = resolveHold(w, d);
    const lines = cur ? [`AGENT: ${labelOf(cur.agentId)}`, ...wrapLines(cur.hold?.title ?? cur.tool ?? cur.route ?? 'APPROVAL NEEDED', 2), ...(cur.hold?.summary ? wrapLines(cur.hold.summary, 1) : [])] : [d.agentId ? `AGENT: ${labelOf(d.agentId)}` : 'NO PENDING HOLDS', ...(d.agentId ? ['WAITING FOR HUMAN HOLD'] : [])];
    return { title: m.length > 0 ? `HOLD (${idx + 1}/${m.length})` : 'HOLD', lines, error: d.busy ? 'SENDING...' : d.error ? sanitizeText(d.error) : undefined, buttons: ['APPROVE', 'DENY', 'LATER'].map((label, i) => ({ label, rect: HOLD_BUTTON_RECTS[i]!, selected: d.selectedButton === i })) };
  }
  const a = w.agents.find((x) => x.id === d.agentId);
  if (d.kind === 'talk') {
    const bldg = w.topology?.buildings.find((b) => b.id === a?.placement.building)?.label ?? a?.placement.building ?? 'COMPOUND';
    return { title: labelOf(d.agentId), lines: [`ROLE: ${up(a?.placement.station?.role ?? a?.role ?? 'AGENT', 22)}`, `STATUS: ${up(a?.state ?? a?.placement.state ?? 'AWAKE', 18)}`, `AT: ${up(bldg, 18)}`], buttons: closeBtn() };
  }
  const [sp, lm] = [a?.currentSpendUsd, a?.spendLimitUsd];
  return d.variant === 'budget'
    ? { title: 'TREASURY ALERT', lines: [`AGENT: ${labelOf(d.agentId)}`, 'STATUS: OUT OF BUDGET ($!)', typeof sp === 'number' && typeof lm === 'number' ? `DAY: $${sp.toFixed(2)} / $${lm.toFixed(2)}` : typeof sp === 'number' ? `DAY SPEND: $${sp.toFixed(2)}` : 'READ-ONLY BUDGET ALERT', 'MANAGE BUDGET IN CONSOLE'], buttons: closeBtn() }
    : { title: 'INFIRMARY (READ-ONLY)', lines: [`AGENT: ${labelOf(d.agentId)}`, `STATUS: ${up(a?.state ?? 'UNHEALTHY', 20)}`, ...wrapLines(a?.error ?? a?.state ?? 'HEALTH CHECK FAILED', 2)], buttons: closeBtn() };
}
