import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TOPOLOGY, placementFor } from '@beercanlabs/factory-contract';
import { OverworldHttpError, type OverworldApprovalRecord } from './client.js';
import { bearerFromBff, createLensNeckClient, mountLensOverworld, openQueriedHold, parseHoldQuery } from './lens.js';
import { createWorld } from './movement.js';

const NECK = 'https://neck.agents.example.org';
const HOLD: OverworldApprovalRecord = {
  approvalId: 'HLD-409',
  agentId: 'rosie',
  state: 'pending',
  hold: { requestKey: 'rk', kind: 'held', title: 'Post the note', summary: 'Needs a person' },
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function neckFetch(approvals: OverworldApprovalRecord[] = [HOLD]) {
  const seen: { url: string; credentials?: RequestCredentials; headers: Record<string, string> }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    seen.push({
      url: String(input),
      credentials: init?.credentials,
      headers: Object.fromEntries(headers.entries()),
    });
    const url = String(input);
    if (url.endsWith('/api/v1/topology')) return jsonResponse(DEFAULT_TOPOLOGY);
    if (url.endsWith('/api/v1/agents')) {
      return jsonResponse([{ id: 'rosie', placement: placementFor(DEFAULT_TOPOLOGY, 'rosie', 'idle') }]);
    }
    if (url.includes('/api/v1/approvals')) return jsonResponse(approvals);
    return jsonResponse({ ok: true });
  };
  return { fetchImpl, seen };
}

function canvasHarness() {
  const scheduled = new Map<number, FrameRequestCallback>();
  let next = 1;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    const id = next++;
    scheduled.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    scheduled.delete(id);
  };
  const canvas = {
    width: 0,
    height: 0,
    tabIndex: -1,
    style: {} as Record<string, string>,
    focus() {},
    getContext: () => ({ fillStyle: '', font: '', textAlign: 'left', fillRect() {}, fillText() {} }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 576 }),
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLCanvasElement;
  return {
    canvas,
    scheduled,
    cleanup() {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancel;
    },
  };
}

describe('Lens Overworld neck and hold (#623)', () => {
  it('calls only the configured neck with the BFF bearer and no cookie', async () => {
    const prev = process.env.FACTORY_TOKEN;
    process.env.FACTORY_TOKEN = 'privileged-factory-credential'; // secret-scan:allow (test fixture)
    try {
      assert.throws(
        () => createLensNeckClient({ bearer: 'privileged-factory-credential', apiOrigin: NECK, forbiddenBearer: process.env.FACTORY_TOKEN }),
        /privileged factory credential/,
      );
      assert.throws(() => createLensNeckClient({ bearer: 'atk' }), /not configured/);
      const { fetchImpl, seen } = neckFetch();
      const client = createLensNeckClient({ bearer: 'bff-access-token', apiOrigin: NECK, fetch: fetchImpl });
      await client.fetchAgents();
      await client.fetchTopology();
      await client.decideHold!('HLD-409', 'approve');
      assert.equal(seen.length, 3);
      for (const call of seen) {
        assert.ok(call.url.startsWith(`${NECK}/`), call.url);
        assert.equal(call.credentials, 'omit');
        assert.equal(call.headers.authorization, 'Bearer bff-access-token');
        assert.equal(call.headers.cookie, undefined);
        assert.equal(JSON.stringify(call).includes('privileged-factory-credential'), false);
        assert.equal(JSON.stringify(call).includes('factory-dashboard'), false);
      }
      assert.equal(seen[2]!.url, `${NECK}/api/v1/approvals/HLD-409`);
    } finally {
      if (prev === undefined) delete process.env.FACTORY_TOKEN;
      else process.env.FACTORY_TOKEN = prev;
    }
  });

  it('reads the bearer from the BFF and refuses a refresh token in the browser', async () => {
    const session = await bearerFromBff(async () => jsonResponse({ access_token: 'atk', token_type: 'Bearer', api: NECK }));
    assert.deepEqual(session, { accessToken: 'atk', apiOrigin: NECK });
    await assert.rejects(
      () => bearerFromBff(async () => jsonResponse({ access_token: 'atk', token_type: 'Bearer', refresh_token: 'rt' })),
      /refresh token/,
    );
    await assert.rejects(
      () => bearerFromBff(async () => new Response('{}', { status: 401 })),
      (err: unknown) => err instanceof OverworldHttpError && err.status === 401,
    );
  });

  it('opens ?hold=HLD-409 in the NES hold popup', async () => {
    assert.equal(parseHoldQuery('?hold=HLD-409'), 'HLD-409');
    assert.equal(parseHoldQuery('?hold=https://evil.example'), undefined);
    const h = canvasHarness();
    try {
      const { fetchImpl } = neckFetch();
      const client = createLensNeckClient({ bearer: 'bff-access-token', apiOrigin: NECK, fetch: fetchImpl });
      const mounted = await mountLensOverworld(h.canvas, { client, holdId: 'HLD-409' });
      assert.equal(mounted.paused, false);
      assert.equal(mounted.overlay, null);
      assert.equal(mounted.world.dialog?.kind, 'hold');
      assert.equal(mounted.world.dialog?.kind === 'hold' && mounted.world.dialog.approvalId, 'HLD-409');
      mounted.destroy();
    } finally {
      h.cleanup();
    }
  });

  it('pauses on a 401 and shows the session-expired overlay', async () => {
    const h = canvasHarness();
    try {
      const fetchImpl: typeof fetch = async () => jsonResponse({ error: 'unauthorized' }, 401);
      const client = createLensNeckClient({ bearer: 'bff-access-token', apiOrigin: NECK, fetch: fetchImpl });
      let expired = 0;
      const mounted = await mountLensOverworld(h.canvas, { client, holdId: 'HLD-409', onSessionExpired: () => expired++ });
      assert.equal(mounted.paused, true);
      assert.equal(mounted.overlay, 'session-expired');
      assert.equal(expired, 1);
      assert.equal(mounted.world.dialog, null);
      assert.equal(h.scheduled.size, 0);
    } finally {
      h.cleanup();
    }
  });

  it('selects a pending hold already on the world', () => {
    const world = createWorld();
    world.approvals = [HOLD];
    assert.equal(openQueriedHold(world, 'HLD-409'), true);
    assert.equal(world.dialog?.kind, 'hold');
  });
});
