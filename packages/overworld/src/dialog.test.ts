import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TOPOLOGY, placementFor, type Topology, type TopologyState } from '@beercanlabs/factory-contract';
import { CLOSE_BUTTON_RECT, DIALOG_ROW_RECTS, HOLD_BUTTON_RECTS, RENDER_SCALE, SCREEN, buildingById, createOverworldClient, mountOverworld, step, tick, walkTo, type OverworldAgentRecord, type OverworldApprovalRecord, type Painter } from './index.js';

const topology: Topology = structuredClone(DEFAULT_TOPOLOGY);
const rec = (id: string, st: TopologyState, extra: Partial<OverworldAgentRecord> = {}): OverworldAgentRecord => ({ id, name: extra.name ?? id, placement: placementFor(topology, id, st), ...extra });
const settle = () => new Promise((r) => setTimeout(r, 15));

function harness() {
  const ls = new Map<string, Set<(e: unknown) => void>>(), texts: string[] = [], fills: { x: number; y: number; w: number; h: number }[] = [];
  const p: Painter = { fillStyle: '', font: '', textAlign: 'left', fillRect(x, y, w, h) { fills.push({ x, y, w, h }); }, fillText(t) { texts.push(t); } };
  const canvas = {
    width: 0, height: 0, tabIndex: -1, style: {} as Record<string, string>, focus() {},
    getContext: (k: string) => (k === '2d' ? p : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: SCREEN.width * 4, height: SCREEN.height * 4 }),
    addEventListener(t: string, fn: (e: unknown) => void) { let s = ls.get(t); if (!s) ls.set(t, (s = new Set())); s.add(fn); },
    removeEventListener(t: string, fn: (e: unknown) => void) { ls.get(t)?.delete(fn); },
  } as unknown as HTMLCanvasElement;
  const [prevRaf, prevCancel] = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  let id = 1; const q = new Map<number, FrameRequestCallback>();
  globalThis.requestAnimationFrame = (cb) => (q.set(id, cb), id++);
  globalThis.cancelAnimationFrame = (n) => { q.delete(n); };
  return {
    canvas, texts, fills,
    key: (k: string) => ls.get('keydown')?.forEach((fn) => fn({ key: k, preventDefault() {} })),
    click: (x: number, y: number) => ls.get('pointerdown')?.forEach((fn) => fn({ clientX: x * 4, clientY: y * 4 })),
    frame: (n = 1) => { while (n-- > 0) { texts.length = 0; fills.length = 0; const b = [...q.values()]; q.clear(); b.forEach((cb) => cb(0)); } },
    cleanup: () => { globalThis.requestAnimationFrame = prevRaf; globalThis.cancelAnimationFrame = prevCancel; },
  };
}

function fakeNeck(opts: { agents: () => OverworldAgentRecord[]; approvals?: () => { status: number; body: unknown }; wake?: () => { status: number; body: unknown }; decide?: (id: string, body: unknown) => { status: number; body: unknown } }) {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const reply = (r: { status: number; body: unknown }) => new Response(JSON.stringify(r.body), { status: r.status });
  return {
    calls,
    client: createOverworldClient({
      fetch: async (input, init) => {
        const [url, method] = [String(input), init?.method ?? 'GET'], body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, ...(body !== undefined ? { body } : {}) });
        if (url.endsWith('/topology')) return reply({ status: 200, body: topology });
        if (url.endsWith('/agents')) return reply({ status: 200, body: opts.agents() });
        if (url.endsWith('/approvals?state=pending')) return reply(opts.approvals?.() ?? { status: 200, body: [] });
        if (/\/agents\/[^/]+\/wake$/.test(url) && method === 'POST' && opts.wake) return reply(opts.wake());
        const dec = url.match(/\/approvals\/([^/]+)$/);
        return dec && method === 'POST' && opts.decide ? reply(opts.decide(dec[1]!, body)) : new Response('nope', { status: 404 });
      },
    }),
  };
}

describe('Overworld controls (#622)', () => {
  it('pauses while open and resumes on close', () => {
    const h = harness();
    try {
      const ctrl = mountOverworld(h.canvas, { initialSnapshot: { topology, agents: [rec('rosie', 'idle', { name: 'Rosie' })] } });
      const r = ctrl.world.agents[0]!, [d0, r0] = [{ x: ctrl.world.x, y: ctrl.world.y }, { x: r.x, y: r.y }];
      h.key('z'); assert.equal(ctrl.world.dialog?.kind, 'bunks');
      assert.equal(step(ctrl.world, 1, 0), false); walkTo(ctrl.world, 140, 72); assert.equal(ctrl.world.path.length, 0);
      tick(ctrl.world); const t0 = ctrl.world.ticks;
      h.key('d'); h.frame(10); assert.equal(ctrl.world.ticks, t0);
      assert.deepEqual([{ x: ctrl.world.x, y: ctrl.world.y }, { x: r.x, y: r.y }], [d0, r0]);
      h.fills.forEach((f) => assert.ok(f.x >= 0 && f.y >= 0 && f.x + f.w <= SCREEN.width * RENDER_SCALE && f.y + f.h <= SCREEN.height * RENDER_SCALE));
      h.key('Escape'); assert.equal(ctrl.world.dialog, null);
      h.key('d'); h.frame(20);
      assert.ok(ctrl.world.ticks > t0 && ctrl.world.x > d0.x && (r.x !== r0.x || r.y !== r0.y));
      ctrl.destroy();
    } finally { h.cleanup(); }
  });

  it('Bunk wake, Hold Approve/Deny/Later/Esc, and 401/403 refusals', async () => {
    const h = harness(); let st: TopologyState = 'sleeping', nickSt: TopologyState = 'hold', appSt = 200, wakeSt = 200, decSt = 200;
    const decs: { id: string; body: unknown }[] = [], errs: unknown[] = [];
    let apps: OverworldApprovalRecord[] = [{ approvalId: 'a1', agentId: 'nick', state: 'pending', kind: 'decision', hold: { requestKey: 'k1', kind: 'decision', title: 'Deploy', summary: 'Ship?' } }, { approvalId: 'a2', agentId: 'donna', state: 'pending', tool: 'send_email', route: 'gmail' }];
    const { client, calls } = fakeNeck({
      agents: () => [rec('higgins', st, { name: 'Higgins' }), rec('nick', nickSt, { name: 'Nick' }), rec('donna', 'hold', { name: 'Donna' })],
      approvals: () => appSt === 403 ? { status: 403, body: { error: 'forbidden' } } : { status: 200, body: apps },
      wake: () => wakeSt === 403 ? { status: 403, body: { error: 'forbidden' } } : ((st = 'idle'), { status: 200, body: { runId: 'r1' } }),
      decide: (id, body) => decSt === 401 ? { status: 401, body: { error: 'unauthorized' } } : (decs.push({ id, body }), apps = apps.filter((a) => a.approvalId !== id), id === 'a1' && (nickSt = 'working'), { status: 200, body: { ok: true } }),
    });
    try {
      const ctrl = mountOverworld(h.canvas, { client, pollMs: 0, onError: (e) => errs.push(e) }); await settle();
      const bunk = buildingById('barracks').furniture[1]!;
      h.click(bunk.x + 4, bunk.y + 4); assert.equal(ctrl.world.dialog?.kind, 'bunks'); h.key('Escape');
      wakeSt = 403; h.key('z'); h.key('Enter'); await settle();
      assert.match(ctrl.world.dialog?.kind === 'bunks' ? ctrl.world.dialog.error ?? '' : '', /not authorized/i);
      assert.equal(ctrl.world.agents[0]!.placement.presence, 'bunk'); h.frame(); assert.ok(h.texts.some((t) => /not authorized/i.test(t))); h.key('Escape');
      wakeSt = 200; ctrl.world.x = bunk.x + bunk.w + 2; ctrl.world.y = bunk.y + 2;
      h.key('e'); h.frame(); assert.ok(h.texts.includes('BARRACKS BUNKS') && h.texts.some((t) => t.includes('HIGGINS') && t.includes('[WAKE]')));
      h.click(DIALOG_ROW_RECTS[0]!.x + 10, DIALOG_ROW_RECTS[0]!.y + 4); await settle();
      assert.equal(ctrl.world.dialog, null); assert.equal(ctrl.world.agents[0]!.placement.state, 'idle');
      assert.deepEqual(calls.find((c) => c.url.endsWith('/agents/higgins/wake'))?.body, { input: {} });
      h.key('b'); h.frame(); assert.ok(h.texts.includes('▶APPROVE') && h.texts.includes('DENY') && h.texts.includes('LATER'));
      h.click(HOLD_BUTTON_RECTS[2].x + 5, HOLD_BUTTON_RECTS[2].y + 5); await settle();
      assert.equal(ctrl.world.dialog, null); assert.equal(decs.length, 0); assert.equal(ctrl.world.approvals.length, 2);
      decSt = 401; h.key('b'); h.key('Enter'); await settle();
      assert.match(ctrl.world.dialog?.kind === 'hold' ? ctrl.world.dialog.error ?? '' : '', /not authorized/i);
      assert.equal(ctrl.world.approvals.length, 2); h.key('Escape');
      decSt = 200; const nick = ctrl.world.agents.find((a) => a.id === 'nick')!;
      h.click(nick.x + 2, nick.y + 2); h.key('Escape'); assert.equal(decs.length, 0);
      h.click(nick.x + 2, nick.y + 2); h.click(HOLD_BUTTON_RECTS[0].x + 5, HOLD_BUTTON_RECTS[0].y + 5); await settle();
      assert.deepEqual(decs[0], { id: 'a1', body: { decision: 'approve' } });
      assert.equal(ctrl.world.agents.find((a) => a.id === 'nick')!.placement.state, 'working');
      h.key('b'); h.key('ArrowRight'); h.key('Enter'); await settle();
      assert.deepEqual(decs[1], { id: 'a2', body: { decision: 'reject' } }); assert.equal(ctrl.world.approvals.length, 0);
      appSt = 403; await ctrl.refresh(); assert.equal(errs.length, 0); h.key('b');
      assert.match(ctrl.world.dialog?.kind === 'hold' ? ctrl.world.dialog.error ?? '' : '', /not authorized/i);
      ctrl.destroy();
    } finally { h.cleanup(); }
  });

  it('opens Talk and read-only Budget/Infirmary boxes', () => {
    const h = harness();
    try {
      const ctrl = mountOverworld(h.canvas, { initialSnapshot: { topology, agents: [rec('finley', 'idle', { name: 'Chuck Finley', state: 'IDLE' }), rec('donna', 'out_of_budget', { name: 'Donna', state: 'OUT_OF_BUDGET', currentSpendUsd: 12.5, spendLimitUsd: 10 }), rec('geordi', 'unhealthy', { name: 'Geordi', state: 'ERROR', error: 'Heartbeat timeout' })] } });
      const [fin, don, geo] = ctrl.world.agents;
      ctrl.world.x = fin!.x; ctrl.world.y = fin!.y + 8;
      h.key(' '); assert.equal(ctrl.world.dialog?.kind, 'talk'); h.frame();
      assert.ok(h.texts.includes('CHUCK FINLEY') && h.texts.some((t) => t.includes('TREASURER')) && h.texts.some((t) => t.includes('IDLE')));
      h.click(CLOSE_BUTTON_RECT.x + 5, CLOSE_BUTTON_RECT.y + 5); assert.equal(ctrl.world.dialog, null);
      h.click(don!.x + 2, don!.y + 2); h.frame();
      assert.ok(h.texts.includes('TREASURY ALERT') && h.texts.some((t) => t.includes('$12.50 / $10.00')) && h.texts.includes('▶CLOSE'));
      h.key('Enter'); h.click(geo!.x + 2, geo!.y + 2); h.frame();
      assert.ok(h.texts.includes('INFIRMARY (READ-ONLY)') && h.texts.some((t) => t.includes('Heartbeat timeout')) && h.texts.includes('▶CLOSE'));
      ctrl.destroy();
    } finally { h.cleanup(); }
  });

  it('regressions: badge click, hold sync, bunks shrink, busy dismiss', async () => {
    const h = harness(); let resolveWake!: () => void; let decidedId: string | undefined;
    let agents: OverworldAgentRecord[] = [rec('nick', 'hold', { name: 'Nick' }), ...Array.from({ length: 6 }, (_, i) => rec(`s${i}`, 'sleeping', { name: `Sleeper${i}` }))];
    let approvals: OverworldApprovalRecord[] = [{ approvalId: 'a1', agentId: 'nick', state: 'pending', tool: 't1' }, { approvalId: 'a2', agentId: 'nick', state: 'pending', tool: 't2' }];
    const { client } = fakeNeck({ agents: () => agents, approvals: () => ({ status: 200, body: approvals }), decide: (id) => ((decidedId = id), { status: 200, body: { ok: true } }) });
    client.wakeAgent = () => new Promise((r) => { resolveWake = () => r({ runId: 'rw' }); });
    try {
      const ctrl = mountOverworld(h.canvas, { client, pollMs: 0 }); await settle();
      const nick = ctrl.world.agents.find((a) => a.id === 'nick')!;
      h.click(nick.x + 3, Math.max(0, nick.y - 6));
      assert.equal(ctrl.world.dialog?.kind, 'hold'); assert.equal(ctrl.world.path.length, 0);
      approvals = [approvals[1]!]; await ctrl.refresh(); h.frame();
      assert.ok(h.texts.includes('HOLD (1/1)'));
      h.click(HOLD_BUTTON_RECTS[0].x + 5, HOLD_BUTTON_RECTS[0].y + 5); await settle();
      assert.equal(decidedId, 'a2');
      h.key('z'); for (let i = 0; i < 5; i += 1) h.key('ArrowDown');
      assert.equal(ctrl.world.dialog?.kind === 'bunks' ? ctrl.world.dialog.scrollOffset : -1, 2);
      agents = [rec('nick', 'idle', { name: 'Nick' }), rec('s0', 'sleeping', { name: 'Sleeper0' }), rec('s1', 'sleeping', { name: 'Sleeper1' })];
      await ctrl.refresh(); h.frame();
      assert.equal(ctrl.world.dialog?.kind === 'bunks' ? ctrl.world.dialog.scrollOffset : -1, 0);
      assert.ok(h.texts.some((t) => t.includes('SLEEPER0')) && h.texts.some((t) => t.includes('SLEEPER1')));
      h.key('Enter'); assert.equal(ctrl.world.dialog?.kind === 'bunks' ? ctrl.world.dialog.busy : false, true);
      h.key('Escape'); assert.equal(ctrl.world.dialog, null);
      const nick2 = ctrl.world.agents.find((a) => a.id === 'nick')!;
      h.click(nick2.x + 2, nick2.y + 2); assert.equal(ctrl.world.dialog?.kind, 'talk');
      resolveWake(); await settle(); assert.equal(ctrl.world.dialog?.kind, 'talk');
      ctrl.destroy();
    } finally { h.cleanup(); }
  });
});
