import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TOPOLOGY, placementFor, type TopologyState } from '@beercanlabs/factory-contract';
import {
  CREATE_AGENT_HREF, EMPTY_CTA, EMPTY_PROMPT, MIN_TARGET_PX, PHONE_MAX_WIDTH_PX, TOUCH_BAR_PX,
  actionFromId, describeDialog, fitCompound, mapTargets,
} from './a11y.js';
import { OverworldHttpError, type OverworldClient } from './client.js';
import { buildingById } from './layout.js';
import { applySnapshot, createWorld } from './movement.js';
import { openBunksDialog, openHoldDialog } from './dialog.js';
import { RENDER_SCALE, SCREEN } from './layout.js';
import { mountOverworld, type OverworldApprovalRecord } from './index.js';

const topology = structuredClone(DEFAULT_TOPOLOGY);
const phone = { width: 390, height: 700 };
const rec = (id: string, st: TopologyState, extra: { name?: string; role?: string } = {}) => ({
  id, name: extra.name ?? id, role: extra.role, placement: placementFor(topology, id, st),
});

function fakeDocument() {
  const listeners = new WeakMap<object, Map<string, Set<(e: any) => void>>>();
  const doc: { createElement: (tag: string) => any; activeElement: any } = { createElement: () => null, activeElement: null };
  const detach = (child: any) => { child?.parentElement?.removeChild?.(child); };
  doc.createElement = (tag: string) => {
    const el: any = {
      tagName: tag.toUpperCase(), style: {}, hidden: false, textContent: '', tabIndex: -1, type: '',
      children: [] as any[], parentElement: null, ownerDocument: doc, attributes: new Map<string, string>(),
      setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); },
      getAttribute(k: string) { return this.attributes.has(k) ? this.attributes.get(k) : null; },
      get firstChild() { return this.children[0] ?? null; },
      appendChild(child: any) { detach(child); child.parentElement = this; this.children.push(child); return child; },
      insertBefore(child: any, before: any) {
        detach(child); child.parentElement = this;
        const i = this.children.indexOf(before);
        if (i < 0) this.children.push(child); else this.children.splice(i, 0, child);
        return child;
      },
      removeChild(child: any) {
        this.children = this.children.filter((c: any) => c !== child);
        if (child.parentElement === this) child.parentElement = null;
        return child;
      },
      remove() { this.parentElement?.removeChild(this); },
      addEventListener(type: string, fn: (e: any) => void) {
        let map = listeners.get(this);
        if (!map) listeners.set(this, (map = new Map()));
        let set = map.get(type);
        if (!set) map.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(type: string, fn: (e: any) => void) { listeners.get(this)?.get(type)?.delete(fn); },
      dispatch(type: string, event: any = {}) {
        for (const fn of [...(listeners.get(this)?.get(type) ?? [])]) fn(event);
      },
      focus() { doc.activeElement = this; },
      setPointerCapture() {},
    };
    return el;
  };
  return doc;
}

function walk(node: any, out: any[] = []): any[] {
  out.push(node);
  for (const child of node.children ?? []) walk(child, out);
  return out;
}

function mountPhone(options: Parameters<typeof mountOverworld>[1] = {}) {
  const doc = fakeDocument();
  const parent = doc.createElement('div');
  const texts: string[] = [];
  const canvasListeners = new Map<string, Set<(e: any) => void>>();
  const canvas: any = {
    width: 0, height: 0, tabIndex: -1, style: {} as Record<string, string>, parentElement: parent, ownerDocument: doc,
    focus() {},
    getContext: () => ({ fillStyle: '', font: '', textAlign: 'left', fillRect() {}, fillText(t: string) { texts.push(t); } }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 351 }),
    addEventListener(type: string, fn: (e: any) => void) {
      let set = canvasListeners.get(type);
      if (!set) canvasListeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener(type: string, fn: (e: any) => void) { canvasListeners.get(type)?.delete(fn); },
  };
  parent.children.push(canvas);
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  let id = 1;
  const queued = new Map<number, FrameRequestCallback>();
  globalThis.requestAnimationFrame = (cb) => { queued.set(id, cb); return id++; };
  globalThis.cancelAnimationFrame = (n) => { queued.delete(n); };
  const ctrl = mountOverworld(canvas, { viewport: phone, pollMs: 0, ...options });
  const nodes = () => walk(parent);
  const attr = (name: string, value: string) => nodes().filter((n) => n.getAttribute?.(name) === value);
  return {
    doc, parent, canvas, texts, ctrl, attr, nodes,
    flush(n = 1) { while (n-- > 0) { const batch = [...queued.values()]; queued.clear(); batch.forEach((cb) => cb(0)); } },
    cleanup() { ctrl.destroy(); globalThis.requestAnimationFrame = prevRaf; globalThis.cancelAnimationFrame = prevCancel; },
  };
}

describe('Overworld phone, accessibility, and empty compound (#624)', () => {
  it('fits the whole 160x144 compound on a phone-width viewport and keeps desktop at the preferred scale', () => {
    const fit = fitCompound(phone, 4);
    assert.equal(fit.phone, true);
    assert.ok(fit.cssWidth <= phone.width && fit.cssWidth > 0);
    assert.ok(fit.cssHeight <= phone.height - TOUCH_BAR_PX && fit.cssHeight > 0);
    assert.ok(Math.abs(fit.cssWidth / SCREEN.width - fit.cssHeight / SCREEN.height) < 0.02);
    const desk = fitCompound({ width: 1280, height: 800 }, 4);
    assert.equal(desk.phone, false);
    assert.equal(desk.cssWidth, SCREEN.width * 4);
    assert.equal(desk.cssHeight, SCREEN.height * 4);
    assert.ok(PHONE_MAX_WIDTH_PX < 1280);
  });

  it('exposes hold and bunk dialog text and actions, and keeps decisions on the #622 action path', () => {
    const world = createWorld();
    const approvals: OverworldApprovalRecord[] = [{ approvalId: 'a1', agentId: 'nick', state: 'pending', hold: { requestKey: 'k', kind: 'decision', title: 'Deploy', summary: 'Ship' } }];
    applySnapshot(world, { topology, agents: [rec('nick', 'hold', { name: 'Nick', role: 'scout' }), rec('higgins', 'sleeping', { name: 'Higgins', role: 'butler' })], approvals });
    openHoldDialog(world);
    const hold = describeDialog(world);
    assert.ok(hold);
    assert.match(hold.text, /Name: Nick/);
    assert.match(hold.text, /Role: scout/);
    assert.match(hold.text, /Hold id: a1/);
    assert.deepEqual(hold.actions.map((a) => a.label), ['Approve', 'Deny', 'Later']);
    assert.deepEqual(actionFromId(world, 'deny'), { kind: 'decide', approvalId: 'a1', decision: 'reject' });
    openBunksDialog(world);
    const bunks = describeDialog(world);
    assert.ok(bunks);
    assert.match(bunks.text, /Name: Higgins/);
    assert.match(bunks.text, /Role: butler/);
    assert.ok(bunks.actions.some((a) => a.label === 'Wake Higgins'));
    assert.deepEqual(actionFromId(world, 'wake:higgins'), { kind: 'wake', agentId: 'higgins' });
    const targets = mapTargets(world);
    assert.ok(targets.some((t) => t.kind === 'bunk') && targets.some((t) => t.kind === 'hold' && t.id === 'nick'));
  });

  it('shows a d-pad and A/B at 44px, walks, talks, and opens holds on a phone', () => {
    const h = mountPhone({ initialSnapshot: { topology, agents: [rec('higgins', 'sleeping', { name: 'Higgins' })] } });
    try {
      assert.equal(h.canvas.width, SCREEN.width * RENDER_SCALE);
      assert.equal(h.canvas.height, SCREEN.height * RENDER_SCALE);
      const cssW = Number.parseInt(h.canvas.style.width, 10);
      const cssH = Number.parseInt(h.canvas.style.height, 10);
      assert.ok(cssW <= phone.width && cssH <= phone.height - TOUCH_BAR_PX);
      const touch = h.attr('data-overworld', 'touch')[0];
      assert.equal(touch.style.display, 'flex');
      for (const id of ['up', 'down', 'left', 'right', 'a', 'b']) {
        const btn = h.attr('data-control', id)[0];
        assert.ok(btn, id);
        assert.equal(btn.style.minWidth, `${MIN_TARGET_PX}px`);
        assert.equal(btn.style.minHeight, `${MIN_TARGET_PX}px`);
      }
      const right = h.attr('data-control', 'right')[0];
      const x0 = h.ctrl.world.x;
      right.dispatch('pointerdown', { preventDefault() {}, pointerId: 1 });
      h.flush();
      assert.ok(h.ctrl.world.x > x0);
      right.dispatch('pointerup', {});
      const stopped = h.ctrl.world.x;
      h.flush();
      assert.equal(h.ctrl.world.x, stopped);

      const bunk = buildingById('barracks').furniture[0]!;
      h.ctrl.world.x = bunk.x + bunk.w + 1;
      h.ctrl.world.y = bunk.y;
      h.attr('data-control', 'a')[0].dispatch('click', {});
      assert.equal(h.ctrl.world.dialog?.kind, 'bunks');
      const wake = h.nodes().find((n) => n.textContent === 'Wake Higgins');
      assert.ok(wake);
      assert.equal(wake.style.minHeight, `${MIN_TARGET_PX}px`);
      h.attr('data-overworld', 'dialog')[0].dispatch('keydown', { key: 'Escape', target: wake, preventDefault() {} });
      assert.equal(h.ctrl.world.dialog, null);

      h.attr('data-control', 'b')[0].dispatch('click', {});
      const described = h.nodes().find((n) => typeof n.textContent === 'string' && n.textContent.includes('Hold id:'));
      assert.ok(described);
      const dialog = h.attr('data-overworld', 'dialog')[0];
      const later = h.nodes().find((n) => n.textContent === 'Later');
      const approve = h.nodes().find((n) => n.textContent === 'Approve');
      const deny = h.nodes().find((n) => n.textContent === 'Deny');
      dialog.dispatch('keydown', { key: 'ArrowRight', target: approve, preventDefault() {} });
      assert.equal(h.doc.activeElement, deny);
      later.dispatch('click', {});
      assert.equal(h.ctrl.world.dialog, null);

      const bunkHit = h.attr('data-target', 'bunk')[0];
      assert.equal(bunkHit.style.minWidth, `${MIN_TARGET_PX}px`);
      h.flush();
      assert.ok(bunkHit.parentElement, 'a bunk target stays the same node across frames so a tap can finish');
      bunkHit.dispatch('click', {});
      assert.equal(h.ctrl.world.dialog?.kind, 'bunks');
    } finally { h.cleanup(); }
  });

  it('hides the touch bar above phone width', () => {
    const h = mountPhone({ viewport: { width: 1280, height: 800 } });
    try {
      assert.equal(h.attr('data-overworld', 'touch')[0].style.display, 'none');
      assert.equal(h.canvas.style.width, `${SCREEN.width * RENDER_SCALE}px`);
    } finally { h.cleanup(); }
  });

  it('shows the quiet compound prompt and a Console create-agent link when there are no agents', () => {
    const h = mountPhone({ initialSnapshot: { topology, agents: [] } });
    try {
      h.flush();
      const empty = h.attr('data-overworld', 'empty')[0];
      assert.equal(empty.hidden, false);
      assert.ok(h.nodes().some((n) => n.textContent === EMPTY_PROMPT));
      const link = h.nodes().find((n) => n.tagName === 'A');
      assert.equal(link.getAttribute('href'), CREATE_AGENT_HREF);
      assert.equal(link.textContent, EMPTY_CTA);
      assert.equal(link.style.minHeight, `${MIN_TARGET_PX}px`);
      assert.ok(h.texts.includes(EMPTY_PROMPT));
    } finally { h.cleanup(); }
  });

  it('a dialog Approve hit still goes through the role gate', async () => {
    const approvals: OverworldApprovalRecord[] = [{ approvalId: 'a1', agentId: 'nick', state: 'pending', hold: { requestKey: 'k', kind: 'decision', title: 'Deploy', summary: 'Ship' } }];
    const client: OverworldClient = {
      async fetchTopology() { return topology; },
      async fetchAgents() { return [rec('nick', 'hold', { name: 'Nick', role: 'scout' })]; },
      async fetchApprovals() { return approvals; },
      async decideHold() { throw new OverworldHttpError('forbidden', 403); },
    };
    const h = mountPhone({ client, initialSnapshot: { topology, agents: [rec('nick', 'hold', { name: 'Nick', role: 'scout' })], approvals } });
    try {
      await h.ctrl.refresh();
      h.attr('data-control', 'b')[0].dispatch('click', {});
      const approve = h.nodes().find((n) => n.textContent === 'Approve');
      approve.dispatch('click', {});
      await new Promise((r) => setTimeout(r, 20));
      const text = h.nodes().map((n) => n.textContent).join('\n');
      assert.match(text, /Not authorized/);
      assert.match(text, /Name: Nick/);
      assert.match(text, /Role: scout/);
      assert.match(text, /Hold id: a1/);
      assert.equal(h.ctrl.world.approvals.length, 1);
      assert.equal(h.ctrl.world.dialog?.kind, 'hold');
    } finally { h.cleanup(); }
  });

  it('a shell click listener runs while a frame is queued and the loop keeps running', () => {
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancel = globalThis.cancelAnimationFrame;
    const queued = new Map<number, FrameRequestCallback>();
    let n = 1;
    globalThis.requestAnimationFrame = (cb) => { queued.set(n, cb); return n++; };
    globalThis.cancelAnimationFrame = (id) => { queued.delete(id); };
    const canvas = {
      width: 0, height: 0, tabIndex: -1, style: {} as Record<string, string>, focus() {},
      getContext: () => ({ fillStyle: '', font: '', textAlign: 'left' as CanvasTextAlign, fillRect() {}, fillText() {} }),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 576 }),
      addEventListener() {}, removeEventListener() {},
    } as unknown as HTMLCanvasElement;
    const listeners = new Set<(event: { type: string; target: unknown }) => void>();
    const shell = {
      addEventListener(_type: string, fn: (event: { type: string; target: unknown }) => void) { listeners.add(fn); },
      emit(event: { type: string; target: unknown }) { for (const fn of listeners) fn(event); },
    };
    const seen: { ticks: number; frameStillQueued: boolean }[] = [];
    let ctrl!: ReturnType<typeof mountOverworld>;
    shell.addEventListener('click', (event) => {
      assert.equal(event.type, 'click');
      assert.equal(event.target, shell);
      seen.push({ ticks: ctrl.world.ticks, frameStillQueued: queued.size === 1 });
    });
    try {
      ctrl = mountOverworld(canvas);
      assert.equal(ctrl.world.ticks, 0);
      assert.equal(queued.size, 1);
      shell.emit({ type: 'click', target: shell });
      assert.deepEqual(seen, [{ ticks: 0, frameStillQueued: true }]);
      const [cb] = [...queued.values()];
      queued.clear();
      cb!(0);
      assert.ok(ctrl.world.ticks >= 1);
      assert.equal(queued.size, 1);
      shell.emit({ type: 'click', target: shell });
      assert.equal(seen.length, 2);
      assert.ok(seen[1]!.ticks >= 1);
      assert.equal(seen[1]!.frameStillQueued, true);
      ctrl.destroy();
      assert.equal(queued.size, 0);
    } finally {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancel;
    }
  });
});
