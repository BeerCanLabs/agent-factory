/** Overworld head (#620). Mounts the compound on a canvas; it holds no factory credentials and talks to no service. */
import { SCREEN } from './layout.js';
import { createWorld, step, tick, walkTo, type World } from './movement.js';
import { renderFrame } from './render.js';

export * from './layout.js';
export * from './movement.js';
export * from './render.js';

const KEYS: Record<string, [number, number]> = {
  w: [0, -1], ArrowUp: [0, -1],
  s: [0, 1], ArrowDown: [0, 1],
  a: [-1, 0], ArrowLeft: [-1, 0],
  d: [1, 0], ArrowRight: [1, 0],
};

/** Paint the compound into `canvas` at an integer `scale`; W/A/S/D or arrows walk Dale, and a click walks him there. */
export function mountOverworld(canvas: HTMLCanvasElement, options: { scale?: number } = {}): { world: World; destroy: () => void } {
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
  let raf = 0;
  const frame = () => {
    for (const k of held) step(world, ...KEYS[k]!);
    tick(world);
    renderFrame(ctx, world);
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  return {
    world,
    destroy: () => {
      cancelAnimationFrame(raf);
      held.clear();
      canvas.removeEventListener('keydown', onDown);
      canvas.removeEventListener('keyup', onUp);
      canvas.removeEventListener('blur', onBlur);
      canvas.removeEventListener('pointerdown', onClick);
      win?.removeEventListener('blur', onBlur);
    },
  };
}
