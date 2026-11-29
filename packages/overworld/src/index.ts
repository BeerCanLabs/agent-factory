/**
 * Overworld head (#620, #621). Mounts the compound on a canvas, optionally polls `GET /api/v1/topology` and
 * `GET /api/v1/agents` through an injected `OverworldClient`, and holds no factory credentials or placement rules.
 */
import { loadOverworldSnapshot, type OverworldClient, type OverworldSnapshot } from './client.js';
import { SCREEN } from './layout.js';
import { applySnapshot, createWorld, step, tick, walkTo, type World } from './movement.js';
import { renderFrame } from './render.js';

export * from './client.js';
export * from './layout.js';
export * from './movement.js';
export * from './render.js';

export type MountOverworldOptions = {
  scale?: number; client?: OverworldClient; pollMs?: number; initialSnapshot?: OverworldSnapshot; onError?: (error: unknown) => void;
};
export type OverworldController = { world: World; refresh: () => Promise<void>; destroy: () => void };

const KEYS: Record<string, [number, number]> = {
  w: [0, -1], ArrowUp: [0, -1],
  s: [0, 1], ArrowDown: [0, 1],
  a: [-1, 0], ArrowLeft: [-1, 0],
  d: [1, 0], ArrowRight: [1, 0],
};

/** Paint the compound into `canvas` at an integer `scale`; W/A/S/D or arrows walk Dale, and a click walks him there. */
export function mountOverworld(canvas: HTMLCanvasElement, options: MountOverworldOptions = {}): OverworldController {
  const scale = Math.max(1, Math.floor(options.scale ?? 4));
  canvas.width = SCREEN.width;
  canvas.height = SCREEN.height;
  canvas.style.width = `${SCREEN.width * scale}px`;
  canvas.style.height = `${SCREEN.height * scale}px`;
  canvas.style.imageRendering = 'pixelated';
  canvas.tabIndex = 0;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas is not available');
  const world = createWorld();
  if (options.initialSnapshot) applySnapshot(world, options.initialSnapshot);

  let destroyed = false;
  let refreshSeq = 0;
  let activeAbort: AbortController | undefined;
  const refresh = async (): Promise<void> => {
    if (!options.client || destroyed) return;
    activeAbort?.abort();
    const controller = new AbortController();
    activeAbort = controller;
    const seq = ++refreshSeq;
    try {
      const snapshot = await loadOverworldSnapshot(options.client, controller.signal);
      if (!destroyed && !controller.signal.aborted && seq === refreshSeq) applySnapshot(world, snapshot);
    } catch (error) {
      if (!destroyed && !controller.signal.aborted && seq === refreshSeq) options.onError?.(error);
    } finally {
      if (activeAbort === controller) activeAbort = undefined;
    }
  };

  const held = new Set<string>();
  const keyOf = (e: KeyboardEvent) => (e.key.length === 1 ? e.key.toLowerCase() : e.key);
  const onDown = (e: KeyboardEvent) => {
    if (KEYS[keyOf(e)]) {
      held.add(keyOf(e));
      world.path = [];
      e.preventDefault();
    }
  };
  const onUp = (e: KeyboardEvent) => held.delete(keyOf(e));
  const onBlur = () => held.clear();
  const onClick = (e: PointerEvent) => {
    const box = canvas.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0)) return;
    walkTo(world, ((e.clientX - box.left) / box.width) * SCREEN.width, ((e.clientY - box.top) / box.height) * SCREEN.height);
    canvas.focus();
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
  const frame = () => {
    if (destroyed) return;
    for (const k of held) step(world, ...KEYS[k]!);
    tick(world);
    renderFrame(ctx, world);
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  return {
    world,
    refresh,
    destroy: () => {
      destroyed = true;
      activeAbort?.abort();
      activeAbort = undefined;
      cancelAnimationFrame(raf);
      if (pollTimer !== undefined) clearInterval(pollTimer);
      held.clear();
      canvas.removeEventListener('keydown', onDown);
      canvas.removeEventListener('keyup', onUp);
      canvas.removeEventListener('blur', onBlur);
      canvas.removeEventListener('pointerdown', onClick);
      win?.removeEventListener('blur', onBlur);
    },
  };
}
