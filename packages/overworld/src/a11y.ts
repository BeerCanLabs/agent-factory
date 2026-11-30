/**
 * Phone fit, touch targets, dialog accessibility, and the quiet-compound prompt (#624, GAP-309 / TSK-398).
 * Pure descriptions live here. `attachChrome` paints them into the DOM when the canvas has a parent.
 * Wake and hold decisions stay on the #622 dialog actions, so role gates are unchanged.
 */
import { SCREEN, buildingById } from './layout.js';
import { AGENT_SIZE, type World } from './movement.js';
import { buildDialogView, pendingHoldsOf, sleepingAgentsOf, type DialogAction } from './dialog.js';

export const PHONE_MAX_WIDTH_PX = 480;
export const MIN_TARGET_PX = 44;
/** D-pad is a 3×44 grid plus a little room under the compound. */
export const TOUCH_BAR_PX = MIN_TARGET_PX * 3 + 16;
export const EMPTY_PROMPT = 'The factory is quiet. No agents yet';
export const EMPTY_CTA = 'Create an agent in Console';
/** Console studio is the existing create/register screen (`/?view=studio`). */
export const CREATE_AGENT_HREF = '/?view=studio';

const PX = `${MIN_TARGET_PX}px`;

export type Fit = { phone: boolean; cssWidth: number; cssHeight: number };
export type A11yAction = { id: string; label: string };
export type A11yDialog = { title: string; text: string; actions: A11yAction[] };
export type MapTarget = { kind: 'bunk' | 'agent' | 'hold'; id: string; label: string; x: number; y: number };
export type DirKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';

export function viewportFrom(
  explicit: { width: number; height: number } | undefined,
  win: { innerWidth?: number; innerHeight?: number } | null | undefined,
): { width: number; height: number } | null {
  if (explicit && explicit.width > 0 && explicit.height > 0) return { width: explicit.width, height: explicit.height };
  if (win && typeof win.innerWidth === 'number' && typeof win.innerHeight === 'number' && win.innerWidth > 0 && win.innerHeight > 0) {
    return { width: win.innerWidth, height: win.innerHeight };
  }
  return null;
}

/** Scale the 160×144 compound so the whole bitmap fits the viewport. Phone widths also reserve the touch bar. */
export function fitCompound(viewport: { width: number; height: number }, preferredScale = 4): Fit {
  const phone = viewport.width <= PHONE_MAX_WIDTH_PX;
  const maxW = Math.max(1, viewport.width);
  const maxH = Math.max(1, viewport.height - (phone ? TOUCH_BAR_PX : 0));
  const cap = phone ? Number.POSITIVE_INFINITY : Math.max(1, preferredScale);
  const scale = Math.min(cap, maxW / SCREEN.width, maxH / SCREEN.height);
  return {
    phone,
    cssWidth: Math.max(1, Math.min(maxW, Math.floor(SCREEN.width * scale))),
    cssHeight: Math.max(1, Math.min(maxH, Math.floor(SCREEN.height * scale))),
  };
}

const roleOf = (world: World, id?: string) => {
  const a = id ? world.agents.find((x) => x.id === id) : undefined;
  return { name: a?.name ?? id ?? 'Unknown', role: a?.placement.station?.role ?? a?.role ?? 'agent' };
};

/** Text and actions a hold or bunk dialog exposes to the accessibility tree. The canvas box stays the NES paint. */
export function describeDialog(world: World): A11yDialog | null {
  const d = world.dialog;
  if (!d) return null;
  const view = buildDialogView(world);
  const error = view?.error ? ` ${view.error}` : '';
  if (d.kind === 'hold') {
    const list = pendingHoldsOf(world, d.filterAgentId);
    const cur = list[d.holdIndex];
    const who = roleOf(world, cur?.agentId ?? d.agentId ?? d.filterAgentId);
    return {
      title: view?.title ?? 'HOLD',
      text: `Name: ${who.name}. Role: ${who.role}. Hold id: ${cur?.approvalId ?? 'none'}.${error}`,
      actions: [
        { id: 'approve', label: 'Approve' },
        { id: 'deny', label: 'Deny' },
        { id: 'later', label: 'Later' },
      ],
    };
  }
  if (d.kind === 'bunks') {
    const sleepers = sleepingAgentsOf(world);
    const text = sleepers.length
      ? sleepers.map((a) => `Name: ${a.name ?? a.id}. Role: ${a.placement.station?.role ?? a.role ?? 'agent'}.`).join(' ')
      : 'No sleeping agents.';
    return {
      title: view?.title ?? 'BARRACKS BUNKS',
      text: `${text}${error}`,
      actions: [...sleepers.map((a) => ({ id: `wake:${a.id}`, label: `Wake ${a.name ?? a.id}` })), { id: 'close', label: 'Close' }],
    };
  }
  const who = roleOf(world, d.agentId);
  const lines = view?.lines?.join(' ') ?? '';
  return {
    title: view?.title ?? who.name,
    text: `Name: ${who.name}. Role: ${who.role}. ${lines}${error}`.trim(),
    actions: [{ id: 'close', label: 'Close' }],
  };
}

/** Same decisions the keyboard path returns. Does not call the factory. */
export function actionFromId(world: World, id: string): DialogAction {
  const d = world.dialog;
  if (!d) return { kind: 'none' };
  if (id === 'close' || id === 'later') {
    if (d.kind === 'hold') d.selectedButton = 2;
    if (d.kind === 'bunks') d.closeFocused = true;
    return { kind: 'close' };
  }
  if (d.kind === 'hold' && (id === 'approve' || id === 'deny')) {
    if (d.busy) return { kind: 'none' };
    d.selectedButton = id === 'approve' ? 0 : 1;
    const cur = pendingHoldsOf(world, d.filterAgentId)[d.holdIndex];
    return { kind: 'decide', approvalId: cur?.approvalId, decision: id === 'approve' ? 'approve' : 'reject' };
  }
  if (d.kind === 'bunks' && id.startsWith('wake:')) {
    if (d.busy) return { kind: 'none' };
    const agentId = id.slice(5);
    const idx = sleepingAgentsOf(world).findIndex((a) => a.id === agentId);
    if (idx >= 0) { d.selectedIndex = idx; d.closeFocused = false; }
    return { kind: 'wake', agentId };
  }
  return { kind: 'none' };
}

/** 44px hit targets for bunks, agents, and holds, centered on the sprite. */
export function mapTargets(world: World): MapTarget[] {
  const bunks = buildingById('barracks').furniture.map((b, i) => ({
    kind: 'bunk' as const, id: `bunk-${i}`, label: `Bunk ${i + 1}`, x: b.x + b.w / 2, y: b.y + b.h / 2,
  }));
  const agents = world.agents.map((a) => {
    const hold = a.placement.state === 'hold';
    return {
      kind: hold ? 'hold' as const : 'agent' as const,
      id: a.id,
      label: hold ? `Hold for ${a.name ?? a.id}` : (a.name ?? a.id),
      x: a.x + AGENT_SIZE.w / 2,
      y: a.y + AGENT_SIZE.h / 2,
    };
  });
  return [...bunks, ...agents];
}

export type ChromeHooks = {
  onDirection(key: DirKey, down: boolean): void;
  onA(): void;
  onB(): void;
  onAction(id: string): void;
  onDismiss(): void;
  onTarget(target: MapTarget): void;
};

export type OverworldChrome = {
  sync(world: World, fit: Fit): void;
  destroy(): void;
};

const sizeTarget = (el: HTMLElement, exact: boolean) => {
  el.style.minWidth = PX;
  el.style.minHeight = PX;
  el.style.boxSizing = 'border-box';
  el.style.touchAction = 'none';
  el.style.flexShrink = '0';
  el.style.fontFamily = 'monospace';
  if (exact) { el.style.width = PX; el.style.height = PX; }
};

let chromeSeq = 0;

/** Insert the touch bar, dialog, empty-state link, and map targets around `canvas`. Returns null when there is no parent to attach to. */
export function attachChrome(canvas: HTMLCanvasElement, hooks: ChromeHooks, createAgentHref = CREATE_AGENT_HREF): OverworldChrome | null {
  const doc = canvas.ownerDocument;
  const parent = canvas.parentElement;
  if (!doc || typeof doc.createElement !== 'function' || !parent || typeof parent.insertBefore !== 'function') return null;
  const id = ++chromeSeq;

  const stage = doc.createElement('div');
  stage.setAttribute('data-overworld', 'stage');
  stage.style.display = 'flex';
  stage.style.flexDirection = 'column';
  stage.style.alignItems = 'center';
  stage.style.boxSizing = 'border-box';
  stage.style.width = '100%';
  stage.style.maxWidth = '100%';
  stage.style.maxHeight = '100dvh';
  stage.style.gap = '8px';
  parent.insertBefore(stage, canvas);

  const screen = doc.createElement('div');
  screen.setAttribute('data-overworld', 'screen');
  screen.style.position = 'relative';
  screen.style.maxWidth = '100%';
  stage.appendChild(screen);
  screen.appendChild(canvas);
  canvas.style.display = 'block';
  canvas.style.maxWidth = '100%';

  const targets = doc.createElement('div');
  targets.setAttribute('data-overworld', 'targets');
  targets.style.position = 'absolute';
  targets.style.inset = '0';
  targets.style.pointerEvents = 'none';
  screen.appendChild(targets);

  const empty = doc.createElement('div');
  empty.setAttribute('data-overworld', 'empty');
  empty.setAttribute('role', 'status');
  empty.style.position = 'absolute';
  empty.style.left = '50%';
  empty.style.top = '50%';
  empty.style.transform = 'translate(-50%, -50%)';
  empty.style.boxSizing = 'border-box';
  empty.style.maxWidth = '92%';
  empty.style.background = '#0f380f';
  empty.style.color = '#e0f8d0';
  empty.style.border = '4px double #e0f8d0';
  empty.style.padding = '8px';
  empty.style.fontFamily = 'monospace';
  empty.style.textAlign = 'center';
  const prompt = doc.createElement('p');
  prompt.textContent = EMPTY_PROMPT;
  prompt.style.margin = '0 0 8px';
  const link = doc.createElement('a');
  link.setAttribute('href', createAgentHref);
  link.textContent = EMPTY_CTA;
  link.style.color = '#e0f8d0';
  link.style.display = 'inline-flex';
  link.style.alignItems = 'center';
  link.style.justifyContent = 'center';
  sizeTarget(link, false);
  empty.appendChild(prompt);
  empty.appendChild(link);
  screen.appendChild(empty);

  const dialog = doc.createElement('div');
  dialog.setAttribute('data-overworld', 'dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.tabIndex = -1;
  // GAP-326: the NES box is painted inside the game screen (Dale, UX Design: holds pop up in-screen, never below the
  // game). This mirror keeps the same text and actions in the accessibility tree but is visually hidden.
  dialog.style.position = 'absolute';
  dialog.style.width = '1px';
  dialog.style.height = '1px';
  dialog.style.overflow = 'hidden';
  dialog.style.clipPath = 'inset(50%)';
  dialog.style.whiteSpace = 'nowrap';
  dialog.style.margin = '-1px';
  dialog.style.padding = '0';
  dialog.style.border = '0';
  dialog.style.fontFamily = 'monospace';
  dialog.style.display = 'none';
  dialog.style.flexDirection = 'column';
  dialog.style.gap = '8px';
  const title = doc.createElement('h2');
  title.id = `overworld-dialog-title-${id}`;
  title.style.margin = '0';
  title.style.fontSize = '14px';
  const body = doc.createElement('p');
  body.id = `overworld-dialog-text-${id}`;
  body.style.margin = '0';
  const actions = doc.createElement('div');
  actions.style.display = 'flex';
  actions.style.flexWrap = 'wrap';
  actions.style.gap = '8px';
  dialog.appendChild(title);
  dialog.appendChild(body);
  dialog.appendChild(actions);
  dialog.setAttribute('aria-labelledby', title.id);
  dialog.setAttribute('aria-describedby', body.id);
  stage.appendChild(dialog);

  let buttons: HTMLButtonElement[] = [];
  dialog.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault?.(); hooks.onDismiss(); return; }
    const i = buttons.indexOf(e.target as HTMLButtonElement);
    if (i < 0) return;
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowDown' && e.key !== 'ArrowLeft' && e.key !== 'ArrowUp') return;
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
    buttons[(i + dir + buttons.length) % buttons.length]?.focus();
    // The mirror is visually hidden (GAP-326), so the painted ▶ cursor follows the same arrow key.
    hooks.onDirection(e.key as DirKey, true);
    e.preventDefault?.();
  });

  const touch = doc.createElement('div');
  touch.setAttribute('data-overworld', 'touch');
  touch.style.justifyContent = 'space-between';
  touch.style.alignItems = 'center';
  touch.style.width = '100%';
  touch.style.boxSizing = 'border-box';
  touch.style.display = 'none';
  const pad = doc.createElement('div');
  pad.style.display = 'grid';
  pad.style.gridTemplateColumns = `repeat(3, ${PX})`;
  pad.style.gridTemplateRows = `repeat(3, ${PX})`;
  const dirs: (DirKey | null)[] = [null, 'ArrowUp', null, 'ArrowLeft', null, 'ArrowRight', null, 'ArrowDown', null];
  const glyphs: Record<DirKey, string> = { ArrowUp: '▲', ArrowDown: '▼', ArrowLeft: '◀', ArrowRight: '▶' };
  const names: Record<DirKey, string> = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right' };
  for (const key of dirs) {
    if (!key) { pad.appendChild(doc.createElement('span')); continue; }
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.textContent = glyphs[key];
    btn.setAttribute('aria-label', names[key]);
    btn.setAttribute('data-control', key === 'ArrowUp' ? 'up' : key === 'ArrowDown' ? 'down' : key === 'ArrowLeft' ? 'left' : 'right');
    sizeTarget(btn, true);
    const stop = () => hooks.onDirection(key, false);
    btn.addEventListener('pointerdown', (e: PointerEvent) => { e.preventDefault?.(); btn.setPointerCapture?.(e.pointerId); hooks.onDirection(key, true); });
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointercancel', stop);
    btn.addEventListener('pointerleave', stop);
    pad.appendChild(btn);
  }
  const ab = doc.createElement('div');
  ab.style.display = 'flex';
  ab.style.gap = '10px';
  ab.style.alignItems = 'flex-end';
  const makeAB = (which: 'a' | 'b', label: string, aria: string, onClick: () => void) => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.setAttribute('aria-label', aria);
    btn.setAttribute('data-control', which);
    sizeTarget(btn, true);
    if (which === 'a') btn.style.marginBottom = '14px';
    btn.addEventListener('click', onClick);
    return btn;
  };
  ab.appendChild(makeAB('b', 'B', 'B, open holds', () => hooks.onB()));
  ab.appendChild(makeAB('a', 'A', 'A, talk or open bunks', () => hooks.onA()));
  touch.appendChild(pad);
  touch.appendChild(ab);
  stage.appendChild(touch);

  let dialogSig = '';
  const targetButtons = new Map<string, HTMLButtonElement>();
  const targetKey = (t: MapTarget) => `${t.kind}:${t.id}:${t.label}`;
  const show = (el: HTMLElement, on: boolean, display: string) => { el.hidden = !on; el.style.display = on ? display : 'none'; };
  const placeTarget = (btn: HTMLButtonElement, t: MapTarget) => {
    btn.style.left = `${(t.x / SCREEN.width) * 100}%`;
    btn.style.top = `${(t.y / SCREEN.height) * 100}%`;
  };

  return {
    sync(world, fit) {
      screen.style.width = `${fit.cssWidth}px`;
      screen.style.height = `${fit.cssHeight}px`;
      show(touch, fit.phone, 'flex');
      show(empty, world.agents.length === 0 && !world.dialog && world.settled !== false, 'block');
      const desc = describeDialog(world);
      const next = desc ? `${desc.title}\n${desc.text}\n${desc.actions.map((a) => `${a.id}:${a.label}`).join('|')}` : '';
      if (next !== dialogSig) {
        const wasClosed = dialogSig === '';
        dialogSig = next;
        title.textContent = desc?.title ?? '';
        body.textContent = desc?.text ?? '';
        while (actions.firstChild) actions.removeChild(actions.firstChild);
        buttons = [];
        for (const action of desc?.actions ?? []) {
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.textContent = action.label;
          btn.setAttribute('data-action', action.id);
          sizeTarget(btn, false);
          btn.addEventListener('click', () => hooks.onAction(action.id));
          actions.appendChild(btn);
          buttons.push(btn);
        }
        show(dialog, Boolean(desc), 'flex');
        if (desc && wasClosed) buttons[0]?.focus();
      } else show(dialog, Boolean(desc), 'flex');
      show(targets, fit.phone, 'block');
      if (!fit.phone) {
        for (const btn of targetButtons.values()) btn.remove();
        targetButtons.clear();
        return;
      }
      // Keep the same button nodes across frames. Replacing them every frame drops a tap whose pointerdown and pointerup land on different nodes.
      const list = mapTargets(world);
      const live = new Set(list.map(targetKey));
      for (const t of list) {
        const key = targetKey(t);
        let btn = targetButtons.get(key);
        if (!btn) {
          btn = doc.createElement('button');
          btn.type = 'button';
          btn.textContent = t.label;
          btn.setAttribute('aria-label', t.label);
          btn.setAttribute('data-target', t.kind);
          btn.setAttribute('data-target-id', t.id);
          sizeTarget(btn, true);
          btn.style.position = 'absolute';
          btn.style.transform = 'translate(-50%, -50%)';
          btn.style.pointerEvents = 'auto';
          btn.style.background = 'transparent';
          btn.addEventListener('click', () => {
            const current = mapTargets(world).find((item) => targetKey(item) === key);
            if (current) hooks.onTarget(current);
          });
          targetButtons.set(key, btn);
          targets.appendChild(btn);
        }
        placeTarget(btn, t);
      }
      for (const key of [...targetButtons.keys()]) {
        if (!live.has(key)) { targetButtons.get(key)!.remove(); targetButtons.delete(key); }
      }
    },
    destroy() {
      const host = stage.parentElement;
      if (host) host.insertBefore(canvas, stage);
      stage.remove();
    },
  };
}
