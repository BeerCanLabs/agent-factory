import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TOPOLOGY, placementFor, type Topology, type TopologyState } from '@beercanlabs/factory-contract';
import {
  CLOSE_BUTTON_RECT, DIALOG_ROW_RECTS, HOLD_BUTTON_RECTS, SCREEN, buildingById,
  createOverworldClient, mountOverworld, step, tick, walkTo,
  type OverworldAgentRecord, type OverworldApprovalRecord, type Painter,
} from './index.js';

const topology: Topology = structuredClone(DEFAULT_TOPOLOGY);
const rec = (id: string, st: TopologyState, extra: Partial<OverworldAgentRecord> = {}): OverworldAgentRecord =>
  ({ id, name: extra.name ?? id, placement: placementFor(topology, id, st), ...extra });
const settle = () => new Promise((r) => setTimeout(r, 15));

function harness() {
  const ls = new Map<string, Set<(e: unknown) => void>>();
  const texts: string[] = [];
  const fills: { x: number; y: number; w: number; h: number }[] = [];
  const p: Painter = { fillStyle: '', font: '', textAlign: 'left', fillRect(x, y, w, h) { fills.push({ x, y, w, h }); }, fillText(t) { texts.push(t); } };
  const canvas = {
    width: 0, height: 0, tabIndex: -1, style: {} as Record<string, string>, focus() {}, setAttribute() {},
    getContext: (k: string) => (k === '2d' ? p : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: SCREEN.width * 4, height: SCREEN.height * 4 }),
    addEventListener(t: string, fn: (e: unknown) => void) { let s = ls.get(t); if (!s) ls.set(t, (s = new Set())); s.add(fn); },
    removeEventListener(t: string, fn: (e: unknown) => void) { ls.get(t)?.delete(fn); },
  } as unknown as HTMLCanvasElement;
  const [prevRaf, prevCancel] = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  let nextId = 1;
  const q = new Map<number, FrameRequestCallback>();
  globalThis.requestAnimationFrame = (cb) => { const id = nextId++; q.set(id, cb); return id; };
  globalThis.cancelAnimationFrame = (id) => { q.delete(id); };
  return {
    canvas, texts, fills,
    key: (k: string) => { for (const fn of [...(ls.get('keydown') ?? [])]) fn({ key: k, preventDefault() {} }); },
    click: (x: number, y: number) => { for (const fn of [...(ls.get('pointerdown') ?? [])]) fn({ clientX: x * 4, clientY: y * 4 }); },
    frame: (n = 1) => { for (let i = 0; i < n; i += 1) { texts.length = 0; fills.length = 0; const b = [...q.entries()]; q.clear(); for (const [, cb] of b) cb(0); } },
    cleanup: () => { globalThis.requestAnimationFrame = prevRaf; globalThis.cancelAnimationFrame = prevCancel; },
  };
}

function fakeNeck(opts: {
  agents: () => OverworldAgentRecord[];
  approvals?: () => { status: number; body: unknown };
  wake?: () => { status: number; body: unknown };
  decide?: (id: string, body: unknown) => { status: number; body: unknown };
}) {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const reply = (r: { status: number; body: unknown }) => new Response(JSON.stringify(r.body), { status: r.status });
  const client = createOverworldClient({
    baseUrl: 'https://factory.test',
    fetch: async (input, init) => {
      const [url, method] = [String(input), init?.method ?? 'GET'];
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, ...(body !== undefined ? { body } : {}) });
      if (url.endsWith('/topology')) return reply({ status: 200, body: topology });
      if (url.endsWith('/agents')) return reply({ status: 200, body: opts.agents() });
      if (url.endsWith('/approvals?state=pending')) return reply(opts.approvals?.() ?? { status: 200, body: [] });
      if (/\/agents\/[^/]+\/wake$/.test(url) && method === 'POST' && opts.wake) return reply(opts.wake());
      const dec = url.match(/\/approvals\/([^/]+)$/);
      if (dec && method === 'POST' && opts.decide) return reply(opts.decide(dec[1]!, body));
      return new Response('nope', { status: 404 });
    },
  });
  return { client, calls };
}

describe('Overworld interactive controls & NES dialogs (#622)', () => {
  it('pauses Dale & agents while open and resumes on close', () => {
    const h = harness();
    try {
      const ctrl = mountOverworld(h.canvas, { initialSnapshot: { topology, agents: [rec('rosie', 'idle', { name: 'Rosie' })] } });
      const rosie = ctrl.world.agents[0]!;
      const [d0, r0] = [{ x: ctrl.world.x, y: ctrl.world.y }, { x: rosie.x, y: rosie.y }];
      h.key('z');
      assert.equal(ctrl.world.dialog?.kind, 'bunks');
      assert.equal(step(ctrl.world, 1, 0), false);
      walkTo(ctrl.world, 140, 72);
      assert.equal(ctrl.world.path.length, 0);
      tick(ctrl.world);
      const t0 = ctrl.world.ticks;
      h.key('d'); h.frame(10);
      assert.equal(ctrl.world.ticks, t0);
      assert.deepEqual([{ x: ctrl.world.x, y: ctrl.world.y }, { x: rosie.x, y: rosie.y }], [d0, r0]);
      for (const f of h.fills) assert.ok(f.x >= 0 && f.y >= 0 && f.x + f.w <= SCREEN.width && f.y + f.h <= SCREEN.height);
      h.key('Escape');
      assert.equal(ctrl.world.dialog, null);
      h.key('d'); h.frame(20);
      assert.ok(ctrl.world.ticks > t0 && ctrl.world.x > d0.x && (rosie.x !== r0.x || rosie.y !== r0.y));
      ctrl.destroy();
    } finally { h.cleanup(); }
  });

  it('Bunk list wakes sleeping agent via wake API and refreshes to idle', async () => {
    const h = harness();
    let st: TopologyState = 'sleeping';
    const { client, calls } = fakeNeck({ agents: () => [rec('higgins', st, { name: 'Higgins' })], wake: () => ((st = 'idle'), { status: 200, body: { runId: 'r1' } }) });
    try {
      const ctrl = mountOverworld(h.canvas, { client, pollMs: 0 }); await settle();
      const bunk = buildingById('barracks').furniture[1]!;
      h.click(bunk.x + 4, bunk.y + 4);
      assert.equal(ctrl.world.dialog?.kind, 'bunks');
      h.key('Escape');
      ctrl.world.x = bunk.x + bunk.w + 2; ctrl.world.y = bunk.y + 2;
      h.key('e'); h.frame();
      assert.ok(h.texts.includes('BARRACKS BUNKS') && h.texts.some((t) => t.includes('HIGGINS') && t.includes('[WAKE]')));
      h.click(DIALOG_ROW_RECTS[0]!.x + 10, DIALOG_ROW_RECTS[0]!.y + 4); await settle();
      assert.equal(ctrl.world.dialog, null);
      assert.equal(ctrl.world.agents[0]!.placement.state, 'idle');
      assert.deepEqual(calls.find((c) => c.url.endsWith('/agents/higgins/wake'))?.body, { input: {} });
      ctrl.destroy();
    } finally { h.cleanup(); }
  });

  it('Hold box: Later/Esc leave hold open, Approve/Deny post to /api/v1/approvals/:id', async () => {
    const h = harness();
    const decisions: { id: string; body: unknown }[] = [];
    let approvals: OverworldApprovalRecord[] = [
      { approvalId: 'appr-1', agentId: 'nick', state: 'pending', kind: 'decision', hold: { requestKey: 'k1', kind: 'decision', title: 'Deploy', summary: 'Ship?' } },
      { approvalId: 'appr-2', agentId: 'donna', state: 'pending', tool: 'send_email', route: 'gmail' },
    ];
    let nickState: TopologyState = 'hold';
    const { client } = fakeNeck({
      agents: () => [rec('nick', nickState, { name: 'Nick' }), rec('donna', 'hold', { name: 'Donna' })],
      approvals: () => ({ status: 200, body: approvals }),
      decide: (id, body) => { decisions.push({ id, body }); approvals = approvals.filter((a) => a.approvalId !== id); if (id === 'appr-1') nickState = 'working'; return { status: 200, body: { ok: true } }; },
    });
    try {
      const ctrl = mountOverworld(h.canvas, { client, pollMs: 0 }); await settle();
      h.key('b'); h.frame();
      assert.ok(h.texts.includes('>APPROVE') && h.texts.includes('DENY') && h.texts.includes('LATER'));
      h.click(HOLD_BUTTON_RECTS[2].x + 5, HOLD_BUTTON_RECTS[2].y + 5); await settle();
      assert.equal(ctrl.world.dialog, null);
      assert.equal(decisions.length, 0);
      assert.equal(ctrl.world.approvals.length, 2);

      const nick = ctrl.world.agents.find((a) => a.id === 'nick')!;
      h.click(nick.x + 2, nick.y + 2); h.key('Escape');
      assert.equal(decisions.length, 0);
      h.click(nick.x + 2, nick.y + 2);
      h.click(HOLD_BUTTON_RECTS[0].x + 5, HOLD_BUTTON_RECTS[0].y + 5); await settle();
      assert.deepEqual(decisions[0], { id: 'appr-1', body: { decision: 'approve' } });
      assert.equal(ctrl.world.agents.find((a) => a.id === 'nick')!.placement.state, 'working');

      h.key('b'); h.key('ArrowRight'); h.key('Enter'); await settle();
      assert.deepEqual(decisions[1], { id: 'appr-2', body: { decision: 'reject' } });
      assert.equal(ctrl.world.approvals.length, 0);
      ctrl.destroy();
    } finally { h.cleanup(); }
  });

  it('handles 401/403 refusals in-dialog without optimistic hold or wake mutation', async () => {
    const h = harness();
    let appStatus = 200;
    const errs: unknown[] = [];
    const { client } = fakeNeck({
      agents: () => [rec('higgins', 'sleeping'), rec('nick', 'hold')],
      approvals: () => appStatus === 403 ? { status: 403, body: { error: 'forbidden' } } : { status: 200, body: [{ approvalId: 'a1', agentId: 'nick', state: 'pending', tool: 'deploy' }] },
      wake: () => ({ status: 403, body: { error: 'forbidden' } }),
      decide: () => ({ status: 401, body: { error: 'unauthorized' } }),
    });
    try {
      const ctrl = mountOverworld(h.canvas, { client, pollMs: 0, onError: (e) => errs.push(e) }); await settle();
      h.key('z'); h.key('Enter'); await settle();
      assert.equal(ctrl.world.dialog?.kind, 'bunks');
      assert.match(ctrl.world.dialog?.error ?? '', /not authorized/i);
      assert.equal(ctrl.world.agents.find((a) => a.id === 'higgins')!.placement.presence, 'bunk');
      h.frame(); assert.ok(h.texts.some((t) => /not authorized/i.test(t))); h.key('Escape');

      h.key('b'); h.key('Enter'); await settle();
      assert.equal(ctrl.world.dialog?.kind, 'hold');
      assert.match(ctrl.world.dialog?.error ?? '', /not authorized/i);
      assert.equal(ctrl.world.approvals.length, 1); h.key('Escape');

      appStatus = 403; ctrl.world.approvals = []; await ctrl.refresh();
      assert.equal(errs.length, 0); h.key('b');
      assert.match(ctrl.world.dialog?.kind === 'hold' ? ctrl.world.dialog.error ?? '' : '', /not authorized/i);
      ctrl.destroy();
    } finally { h.cleanup(); }
  });

  it('opens Talk box for awake agents and read-only Budget/Infirmary boxes without fabricated APIs', () => {
    const h = harness();
    try {
      const ctrl = mountOverworld(h.canvas, {
        initialSnapshot: {
          topology,
          agents: [
            rec('finley', 'idle', { name: 'Chuck Finley', state: 'IDLE' }),
            rec('donna', 'out_of_budget', { name: 'Donna', state: 'OUT_OF_BUDGET', currentSpendUsd: 12.5, spendLimitUsd: 10 }),
            rec('geordi', 'unhealthy', { name: 'Geordi', state: 'ERROR', error: 'Heartbeat timeout' }),
          ],
        },
      });
      const [finley, donna, geordi] = ctrl.world.agents;
      ctrl.world.x = finley!.x;
      ctrl.world.y = finley!.y + 8;
      h.key(' ');
      assert.equal(ctrl.world.dialog?.kind, 'talk');
      h.frame();
      assert.ok(h.texts.includes('CHUCK FINLEY') && h.texts.some((t) => t.includes('TREASURER')) && h.texts.some((t) => t.includes('IDLE')));
      h.click(CLOSE_BUTTON_RECT.x + 5, CLOSE_BUTTON_RECT.y + 5);
      assert.equal(ctrl.world.dialog, null);

      h.click(donna!.x + 2, donna!.y + 2);
      h.frame();
      assert.ok(h.texts.includes('TREASURY ALERT') && h.texts.some((t) => t.includes('$12.50 / $10.00')) && h.texts.includes('>CLOSE'));
      h.key('Enter');
      h.click(geordi!.x + 2, geordi!.y + 2);
      h.frame();
      assert.ok(h.texts.includes('INFIRMARY (READ-ONLY)') && h.texts.some((t) => t.includes('Heartbeat timeout')) && h.texts.includes('>CLOSE'));
      ctrl.destroy();
    } finally { h.cleanup(); }
  });
});
