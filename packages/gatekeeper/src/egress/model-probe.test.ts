import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { RunTokens } from '@beercanlabs/factory-auth';
import { createGatekeeperEgress, type ControlClient } from './gatekeeper-egress.js';
import type { ChatResult, ModelAdapter } from '@beercanlabs/factory-executive';

const TOKEN = 'egress-service-token';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

function post(port: number, token: string | undefined, body: unknown) {
  return fetch(`http://127.0.0.1:${port}/internal/model-probe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

describe('internal model probe', () => {
  let server: http.Server;
  let port = 0;
  const calls: Array<{ provider: string; model?: string }> = [];

  const fake: ModelAdapter = {
    async complete(entry, req) {
      calls.push({ provider: entry.provider, model: entry.id });
      const result: ChatResult = {
        content: '{"ok":true,"model":"claude-haiku-5-5"}',
        finishReason: 'stop',
        usage: { input: 8, output: 10 },
      };
      return result;
    },
  };

  const control = {
    async runContext() { return null; },
    async requestApproval() { return { approvalId: 'a', state: 'pending' as const }; },
    async consumeApproval() { return false; },
    async ledger() {},
  } satisfies ControlClient;

  before(async () => {
    server = createGatekeeperEgress({
      routes: [],
      prices: {},
      runTokens: new RunTokens('model-probe-test-run-token-key-0123456789ab'),
      control,
      providers: [],
      serviceToken: TOKEN,
      modelCatalog: {
        'claude-haiku-5-5': { provider: 'anthropic', id: 'claude-haiku-5-5' },
        'grok-imagine-image-2.0-grok-sub': { provider: 'xai', id: 'grok-imagine-image' },
      },
      modelAdapters: { anthropic: fake, xai: fake },
    });
    port = await listen(server);
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('refuses a caller without the service token', async () => {
    const res = await post(port, undefined, { model: 'claude-haiku-5-5' });
    assert.equal(res.status, 401);
  });

  it('rejects image generators as not_a_chat_model', async () => {
    const res = await post(port, TOKEN, { model: 'grok-imagine-image-2.0-grok-sub' });
    assert.equal(res.status, 400);
    assert.equal((await res.json() as { error?: string }).error, 'not_a_chat_model');
  });

  it('rejects an unknown catalog model', async () => {
    const res = await post(port, TOKEN, { model: 'claude-sonnet-5-5' });
    assert.equal(res.status, 404);
    assert.equal((await res.json() as { error?: string }).error, 'unknown_model');
  });

  it('runs complete() and returns the visible reply, caps, and usage', async () => {
    const res = await post(port, TOKEN, { model: 'claude-haiku-5-5', kind: 'json' });
    assert.equal(res.status, 200);
    const body = await res.json() as { ok?: boolean; content?: string; maxTokens?: number; capabilities?: { jsonMode?: string } };
    assert.equal(body.ok, true);
    assert.equal(body.content, '{"ok":true,"model":"claude-haiku-5-5"}');
    assert.equal(body.maxTokens, 16384);
    assert.equal(body.capabilities?.jsonMode, 'prompt');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].provider, 'anthropic');
  });
});
