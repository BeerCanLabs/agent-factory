import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TOPOLOGY, placementFor } from '@beercanlabs/factory-contract';
import { mountOverworld, type OverworldClient } from './index.js';

type Listener = (event: unknown) => void;

function createEventTargetStub() {
  const listeners = new Map<string, Set<Listener>>();
  return {
    listeners,
    addEventListener(type: string, fn: Listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: Listener) {
      listeners.get(type)?.delete(fn);
    },
    emit(type: string, event: unknown = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function createMountHarness(withWindow = false) {
  const canvasTarget = createEventTargetStub();
  const windowTarget = withWindow ? createEventTargetStub() : undefined;
  const ctx = {
    fillStyle: '',
    font: '',
    textAlign: 'left' as CanvasTextAlign,
    fillRect() {},
    fillText() {},
  };
  const canvas = {
    width: 0,
    height: 0,
    tabIndex: -1,
    style: {} as Record<string, string>,
    focus() {},
    getContext: (kind: string) => (kind === '2d' ? ctx : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 576 }),
    addEventListener: canvasTarget.addEventListener.bind(canvasTarget),
    removeEventListener: canvasTarget.removeEventListener.bind(canvasTarget),
  } as unknown as HTMLCanvasElement;

  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const hadWindow = 'window' in globalThis;
  const prevWindow = (globalThis as Record<string, unknown>).window;

  let nextId = 1;
  const scheduled = new Map<number, FrameRequestCallback>();
  const cancelled: number[] = [];

  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextId++;
    scheduled.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => {
    cancelled.push(id);
    scheduled.delete(id);
  };
  if (windowTarget) {
    (globalThis as Record<string, unknown>).window = windowTarget;
  }

  const flushFrame = () => {
    const batch = [...scheduled.entries()];
    scheduled.clear();
    for (const [, cb] of batch) cb(0);
  };

  const cleanup = () => {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    if (windowTarget) {
      if (hadWindow) (globalThis as Record<string, unknown>).window = prevWindow;
      else delete (globalThis as Record<string, unknown>).window;
    }
  };

  return { canvas, canvasTarget, windowTarget, scheduled, cancelled, flushFrame, cleanup };
}

describe('mountOverworld (#620)', () => {
  it('canvas blur clears held keys so Dale stops walking without keyup', () => {
    const h = createMountHarness();
    try {
      const ctrl = mountOverworld(h.canvas);
      const startX = ctrl.world.x;

      h.canvasTarget.emit('keydown', { key: 'd', preventDefault() {} });
      h.flushFrame();
      assert.ok(ctrl.world.x > startX, 'Dale should walk right while key is held');

      h.canvasTarget.emit('blur');
      const xAfterBlur = ctrl.world.x;
      h.flushFrame();
      assert.equal(ctrl.world.x, xAfterBlur, 'Dale must stop walking after canvas blur');

      ctrl.destroy();
    } finally {
      h.cleanup();
    }
  });

  it('window blur clears held keys so Dale stops walking on tab switch', () => {
    const h = createMountHarness(true);
    try {
      const ctrl = mountOverworld(h.canvas);
      const startX = ctrl.world.x;

      h.canvasTarget.emit('keydown', { key: 'ArrowRight', preventDefault() {} });
      h.flushFrame();
      assert.ok(ctrl.world.x > startX, 'Dale should walk right while ArrowRight is held');

      h.windowTarget!.emit('blur');
      const xAfterBlur = ctrl.world.x;
      h.flushFrame();
      assert.equal(ctrl.world.x, xAfterBlur, 'Dale must stop walking after window blur');

      ctrl.destroy();
      assert.equal(h.windowTarget!.listenerCount('blur'), 0);
    } finally {
      h.cleanup();
    }
  });

  it('#624 a shell click listener runs while a frame is queued and the loop keeps running', () => {
    const h = createMountHarness();
    try {
      const shell = createEventTargetStub();
      const seen: { ticks: number; frameStillQueued: boolean }[] = [];
      let ctrl!: ReturnType<typeof mountOverworld>;
      shell.addEventListener('click', (event: unknown) => {
        const click = event as { type?: string; target?: unknown };
        assert.equal(click.type, 'click');
        assert.equal(click.target, shell);
        seen.push({ ticks: ctrl.world.ticks, frameStillQueued: h.scheduled.size === 1 });
      });
      ctrl = mountOverworld(h.canvas);
      assert.equal(ctrl.world.ticks, 0);
      assert.equal(h.scheduled.size, 1);
      shell.emit('click', { type: 'click', target: shell });
      assert.deepEqual(seen, [{ ticks: 0, frameStillQueued: true }]);
      h.flushFrame();
      assert.ok(ctrl.world.ticks >= 1);
      assert.equal(h.scheduled.size, 1);
      shell.emit('click', { type: 'click', target: shell });
      assert.equal(seen.length, 2);
      assert.ok(seen[1]!.ticks >= 1);
      assert.equal(seen[1]!.frameStillQueued, true);
      ctrl.destroy();
      assert.equal(h.scheduled.size, 0);
    } finally {
      h.cleanup();
    }
  });

  it('#624 reduced motion is honored and a client snapshot settles the compound', async () => {
    const h = createMountHarness();
    try {
      const held = mountOverworld(h.canvas, { reducedMotion: true });
      assert.equal(held.world.reducedMotion, true);
      assert.equal(held.world.settled, true);
      held.destroy();
      let agents: { id: string; placement: ReturnType<typeof placementFor> }[] = [];
      const client: OverworldClient = {
        async fetchTopology() { return structuredClone(DEFAULT_TOPOLOGY); },
        async fetchAgents() { return agents; },
      };
      const ctrl = mountOverworld(h.canvas, { client, pollMs: 0 });
      assert.equal(ctrl.world.settled, false);
      await ctrl.refresh();
      assert.equal(ctrl.world.settled, true);
      assert.equal(ctrl.world.agents.length, 0);
      agents = [{ id: 'rosie', placement: placementFor(DEFAULT_TOPOLOGY, 'rosie', 'idle') }];
      await ctrl.refresh();
      assert.equal(ctrl.world.agents.length, 1);
      ctrl.destroy();
    } finally {
      h.cleanup();
    }
  });

  it('destroy() clears held keys, cancels animation frame, and removes all listeners', () => {
    const h = createMountHarness(true);
    try {
      const ctrl = mountOverworld(h.canvas);
      const startX = ctrl.world.x;

      h.canvasTarget.emit('keydown', { key: 'd', preventDefault() {} });
      h.flushFrame();
      assert.ok(ctrl.world.x > startX, 'Dale should walk right before destroy');

      const pendingFrames = [...h.scheduled.values()];
      assert.equal(pendingFrames.length, 1);
      const [pendingId] = [...h.scheduled.keys()];
      const xAtDestroy = ctrl.world.x;

      ctrl.destroy();

      assert.ok(h.cancelled.includes(pendingId!), 'destroy() should cancel pending animation frame');
      assert.equal(h.canvasTarget.listenerCount('keydown'), 0);
      assert.equal(h.canvasTarget.listenerCount('keyup'), 0);
      assert.equal(h.canvasTarget.listenerCount('blur'), 0);
      assert.equal(h.canvasTarget.listenerCount('pointerdown'), 0);
      assert.equal(h.windowTarget!.listenerCount('blur'), 0);

      // Even if a previously queued frame callback fires, held was cleared on destroy().
      pendingFrames[0]!(0);
      assert.equal(ctrl.world.x, xAtDestroy, 'held keys must be cleared inside destroy()');
    } finally {
      h.cleanup();
    }
  });

  it('loads topology + agent placements on mount and updates live placement on refresh()', async () => {
    const h = createMountHarness();
    let phase: 'idle' | 'working' = 'idle';
    const client: OverworldClient = {
      async fetchTopology() {
        return structuredClone(DEFAULT_TOPOLOGY);
      },
      async fetchAgents() {
        return [{ id: 'rosie', name: 'Rosie', placement: placementFor(DEFAULT_TOPOLOGY, 'rosie', phase) }];
      },
    };
    try {
      const ctrl = mountOverworld(h.canvas, { client, pollMs: 0 });
      await ctrl.refresh();
      assert.equal(ctrl.world.agents.length, 1);
      assert.equal(ctrl.world.agents[0]!.placement.building, 'barracks');

      phase = 'working';
      await ctrl.refresh();
      assert.equal(ctrl.world.agents[0]!.placement.building, 'factory');

      ctrl.destroy();
    } finally {
      h.cleanup();
    }
  });

  it('polls on pollMs, forwards refresh errors without wiping state, aborts on destroy, and ignores zero-box clicks', async () => {
    const h = createMountHarness();
    h.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 }) as DOMRect;
    let calls = 0;
    let shouldFail = false;
    let aborted = false;
    const errors: unknown[] = [];
    const client: OverworldClient = {
      async fetchTopology(signal) {
        signal?.addEventListener('abort', () => {
          aborted = true;
        });
        if (shouldFail) throw new Error('network down');
        return structuredClone(DEFAULT_TOPOLOGY);
      },
      async fetchAgents() {
        calls += 1;
        return [{ id: 'rosie', placement: placementFor(DEFAULT_TOPOLOGY, 'rosie', 'idle') }];
      },
    };
    try {
      const ctrl = mountOverworld(h.canvas, { client, pollMs: 20, onError: (e) => errors.push(e) });
      await new Promise((r) => setTimeout(r, 70));
      assert.ok(calls >= 2, `expected polling calls >= 2, got ${calls}`);
      assert.equal(ctrl.world.agents.length, 1);

      shouldFail = true;
      await ctrl.refresh();
      assert.equal(errors.length, 1);
      assert.equal(ctrl.world.agents.length, 1, 'failed refresh preserves prior agents');

      // Zero-sized click box must not corrupt Dale position or path.
      h.canvasTarget.emit('pointerdown', { clientX: 10, clientY: 10 });
      assert.equal(Number.isFinite(ctrl.world.x), true);
      assert.equal(ctrl.world.path.length, 0);

      const pending = [...h.scheduled.values()];
      const ticksBefore = ctrl.world.ticks;
      shouldFail = false;
      void ctrl.refresh();
      ctrl.destroy();
      assert.equal(aborted, true, 'destroy() aborts in-flight refresh signal');
      pending[0]?.(0);
      assert.equal(ctrl.world.ticks, ticksBefore, 'frame() after destroy() is a no-op');
    } finally {
      h.cleanup();
    }
  });
});
