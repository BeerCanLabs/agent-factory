/**
 * Overworld head (#620, #621). Mounts the compound on a canvas, optionally polls `GET /api/v1/topology` and
 * `GET /api/v1/agents` through an injected `OverworldClient`, and holds no factory credentials or placement rules.
 */
import { actionFromId, attachChrome, fitCompound, viewportFrom, type DirKey, type Fit, type OverworldChrome } from './a11y.js';
import { isAuthFailure, loadOverworldSnapshot, type OverworldClient, type OverworldSnapshot } from './client.js';
import { closeDialog, findClickTarget, handleDialogKey, hitTestDialog, interactAtDale, openAgentDialog, openBunksDialog, openHoldDialog, type DialogAction } from './dialog.js';
import { SCREEN } from './layout.js';
import { applySnapshot, createWorld, step, tick, walkTo, type World } from './movement.js';
import { renderFrame } from './render.js';

export * from './client.js';
export * from './dialog.js';
export * from './layout.js';
export * from './movement.js';
export * from './render.js';

export type MountOverworldOptions = {
  scale?: number; client?: OverworldClient; pollMs?: number; initialSnapshot?: OverworldSnapshot; onError?: (error: unknown) => void;
  /** CSS viewport. A phone-width viewport fits the whole compound and shows the d-pad. */
  viewport?: { width: number; height: number };
  /** Overrides `prefers-reduced-motion`. */
  reducedMotion?: boolean;
  /** Empty-state link. Defaults to the Console create-agent screen. */
  createAgentHref?: string;
};
export type OverworldController = { world: World; refresh: () => Promise<void>; destroy: () => void };

const KEYS: Record<string, [number, number]> = {
  w: [0, -1], ArrowUp: [0, -1],
  s: [0, 1], ArrowDown: [0, 1],
  a: [-1, 0], ArrowLeft: [-1, 0],
  d: [1, 0], ArrowRight: [1, 0],
};
const DIRS: Record<DirKey, [number, number]> = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };

/** Paint the compound into `canvas`. The frame is scheduled with requestAnimationFrame so the shell stays interactive. */
export function mountOverworld(canvas: HTMLCanvasElement, options: MountOverworldOptions = {}): OverworldController {
  const preferred = Math.max(1, Math.floor(options.scale ?? 4));
  canvas.width = SCREEN.width;
  canvas.height = SCREEN.height;
  canvas.style.imageRendering = 'pixelated';
  canvas.tabIndex = 0;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas is not available');
  const world = createWorld();
  if (options.initialSnapshot) applySnapshot(world, options.initialSnapshot);
  world.reducedMotion = options.reducedMotion === true;
  world.settled = !options.client || Boolean(options.initialSnapshot);

  let destroyed = false;
  let refreshSeq = 0;
  let afterSnapshot = () => {};
  let actionSeq = 0;
  let activeAbort: AbortController | undefined;
  let actionAbort: AbortController | undefined;
  const refresh = async (): Promise<void> => {
    if (!options.client || destroyed) return;
    activeAbort?.abort();
    const controller = new AbortController();
    activeAbort = controller;
    const seq = ++refreshSeq;
    try {
      const appP = options.client.fetchApprovals?.(controller.signal).then((approvals) => ({ approvals }), (err: unknown) => ({ err }));
      const [snapshot, app] = await Promise.all([loadOverworldSnapshot(options.client, controller.signal), appP]);
      if (!destroyed && !controller.signal.aborted && seq === refreshSeq) {
        applySnapshot(world, { ...snapshot, ...(app && 'approvals' in app ? { approvals: app.approvals } : {}) });
        world.settled = true;
        afterSnapshot();
        if (app && 'err' in app) {
          if (isAuthFailure(app.err)) { world.approvals = []; world.approvalsAuthError = true; }
          else options.onError?.(app.err);
        }
      }
    } catch (error) {
      if (!destroyed && !controller.signal.aborted && seq === refreshSeq) options.onError?.(error);
    } finally {
      if (activeAbort === controller) activeAbort = undefined;
    }
  };

  const runAction = async (action: DialogAction): Promise<void> => {
    if (destroyed || action.kind === 'none') return;
    if (action.kind === 'close') return void closeDialog(world);
    const dlg = world.dialog;
    if (!dlg || (dlg.kind !== 'bunks' && dlg.kind !== 'hold')) return;
    const call =
      action.kind === 'wake'
        ? options.client?.wakeAgent ? (s: AbortSignal) => options.client!.wakeAgent!(action.agentId, {}, s) : 'Wake unavailable'
        : !action.approvalId
          ? world.approvalsAuthError ? 'Not authorized to decide' : 'No pending hold'
          : options.client?.decideHold ? (s: AbortSignal) => options.client!.decideHold!(action.approvalId!, action.decision, undefined, undefined, s) : 'Hold unavailable';
    if (typeof call === 'string') return void (dlg.error = call);
    dlg.busy = true; dlg.error = undefined;
    actionAbort?.abort();
    const actCtrl = new AbortController();
    actionAbort = actCtrl;
    const seq = ++actionSeq;
    try {
      await call(actCtrl.signal);
      if (destroyed || actCtrl.signal.aborted || seq !== actionSeq) return;
      if (action.kind === 'decide') world.approvals = world.approvals.filter((a) => a.approvalId !== action.approvalId);
      await refresh();
      if (!destroyed && !actCtrl.signal.aborted && seq === actionSeq && world.dialog === dlg) closeDialog(world);
    } catch (err) {
      if (destroyed || actCtrl.signal.aborted || seq !== actionSeq || world.dialog !== dlg) return;
      dlg.busy = false;
      dlg.error = isAuthFailure(err) ? 'Not authorized' : err instanceof Error ? err.message : String(err);
    } finally {
      if (actionAbort === actCtrl) actionAbort = undefined;
    }
  };

  const held = new Set<string>();
  const heldTouch = new Map<DirKey, [number, number]>();
  let chrome: OverworldChrome | null = null;
  let lastFit: Fit = { phone: false, cssWidth: SCREEN.width * preferred, cssHeight: SCREEN.height * preferred };
  const publish = () => chrome?.sync(world, lastFit);
  afterSnapshot = publish;
  const applyFit = () => {
    const vp = viewportFrom(options.viewport, typeof window !== 'undefined' ? window : undefined);
    lastFit = vp ? fitCompound(vp, preferred) : { phone: false, cssWidth: SCREEN.width * preferred, cssHeight: SCREEN.height * preferred };
    canvas.style.width = `${lastFit.cssWidth}px`;
    canvas.style.height = `${lastFit.cssHeight}px`;
    publish();
  };
  const stopWalking = () => { held.clear(); heldTouch.clear(); };
  chrome = attachChrome(canvas, {
    onDirection(key, down) {
      if (world.dialog) {
        stopWalking();
        if (down) void runAction(handleDialogKey(world, key)).finally(publish);
        return;
      }
      if (down) { heldTouch.set(key, DIRS[key]); world.path = []; }
      else heldTouch.delete(key);
    },
    onA() {
      stopWalking();
      if (world.dialog) void runAction(handleDialogKey(world, 'e')).finally(publish);
      else interactAtDale(world);
      publish();
    },
    onB() {
      if (world.dialog) return;
      stopWalking();
      openHoldDialog(world);
      publish();
    },
    onAction(id) { void runAction(actionFromId(world, id)).finally(publish); },
    onDismiss() { stopWalking(); void runAction({ kind: 'close' }); publish(); },
    onTarget(target) {
      stopWalking();
      if (target.kind === 'bunk') openBunksDialog(world);
      else {
        const agent = world.agents.find((a) => a.id === target.id);
        if (agent) openAgentDialog(world, agent);
      }
      publish();
    },
  }, options.createAgentHref);
  applyFit();
  const keyOf = (e: KeyboardEvent) => (e.key.length === 1 ? e.key.toLowerCase() : e.key);
  const onDown = (e: KeyboardEvent) => {
    const k = keyOf(e);
    if (world.dialog) {
      stopWalking();
      if (k === 'Escape' || k === 'Enter' || k === ' ' || k === 'Tab' || k.startsWith('Arrow') || KEYS[k] || k === 'e') e.preventDefault?.();
      return void runAction(handleDialogKey(world, k));
    }
    if (k === 'z' || k === 'b' || ((k === ' ' || k === 'e') && interactAtDale(world))) {
      stopWalking();
      if (k === 'z') openBunksDialog(world); else if (k === 'b') openHoldDialog(world);
      return void e.preventDefault?.();
    }
    if (KEYS[k]) { held.add(k); world.path = []; e.preventDefault(); }
  };
  const onUp = (e: KeyboardEvent) => held.delete(keyOf(e));
  const onBlur = () => stopWalking();
  const onClick = (e: PointerEvent) => {
    const box = canvas.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0)) return;
    const [px, py] = [((e.clientX - box.left) / box.width) * SCREEN.width, ((e.clientY - box.top) / box.height) * SCREEN.height];
    canvas.focus();
    if (world.dialog) { stopWalking(); return void runAction(hitTestDialog(world, px, py)); }
    const target = findClickTarget(world, px, py);
    if (target) { stopWalking(); return void (target.kind === 'agent' ? openAgentDialog(world, target.agent) : openBunksDialog(world)); }
    walkTo(world, px, py);
  };
  const win =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function' && typeof window.removeEventListener === 'function'
      ? window
      : undefined;
  canvas.addEventListener('keydown', onDown);
  canvas.addEventListener('keyup', onUp);
  canvas.addEventListener('blur', onBlur);
  canvas.addEventListener('pointerdown', onClick);
  win?.addEventListener('blur', onBlur);
  const onResize = () => { if (!options.viewport) applyFit(); };
  if (!options.viewport) win?.addEventListener('resize', onResize);
  let motionQuery: MediaQueryList | undefined;
  let onMotion: (() => void) | undefined;
  if (options.reducedMotion === undefined && typeof matchMedia === 'function') {
    motionQuery = matchMedia('(prefers-reduced-motion: reduce)');
    world.reducedMotion = motionQuery.matches;
    onMotion = () => { world.reducedMotion = motionQuery?.matches === true; };
    motionQuery.addEventListener?.('change', onMotion);
  }

  let pollTimer: ReturnType<typeof setInterval> | undefined;
  if (options.client) {
    void refresh();
    const pollMs = options.pollMs ?? 5000;
    if (Number.isFinite(pollMs) && pollMs > 0) {
      pollTimer = setInterval(() => {
        void refresh();
      }, pollMs);
      if (typeof pollTimer === 'object' && 'unref' in pollTimer && typeof pollTimer.unref === 'function') {
        pollTimer.unref();
      }
    }
  }

  let raf = 0;
  // One rAF callback per frame. It returns to the browser so a Lens tab or holds badge can run without stopping the loop.
  const frame = () => {
    if (destroyed) return;
    for (const k of held) step(world, ...KEYS[k]!);
    for (const v of heldTouch.values()) step(world, v[0], v[1]);
    tick(world);
    renderFrame(ctx, world);
    publish();
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  return {
    world,
    refresh,
    destroy: () => {
      destroyed = true;
      actionSeq += 1;
      actionAbort?.abort();
      actionAbort = undefined;
      activeAbort?.abort();
      activeAbort = undefined;
      cancelAnimationFrame(raf);
      if (pollTimer !== undefined) clearInterval(pollTimer);
      stopWalking();
      if (onMotion) motionQuery?.removeEventListener?.('change', onMotion);
      chrome?.destroy();
      chrome = null;
      canvas.removeEventListener('keydown', onDown);
      canvas.removeEventListener('keyup', onUp);
      canvas.removeEventListener('blur', onBlur);
      canvas.removeEventListener('pointerdown', onClick);
      win?.removeEventListener('blur', onBlur);
      win?.removeEventListener('resize', onResize);
    },
  };
}
