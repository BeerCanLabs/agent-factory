// E5-S4 (#1163): unit tests of the row evaluator.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import type { FactoryState } from './app.js';
import { evaluateReadiness } from './readiness.js';
import { recordModelProbe } from './model-probe-state.js';

const DAY = 24 * 3600 * 1000;
function st(over: Record<string, unknown> = {}): FactoryState {
  return { agents: new Map(), ledger: new MemoryLedger(), policies: new PolicyStore(), ...over } as unknown as FactoryState;
}
const rowOf = (s: FactoryState, id: string) => evaluateReadiness(s).rows.find((x) => x.id === id)!;
const model = (s: FactoryState, now: number) => evaluateReadiness(s, now).rows.find((r) => r.id === 'model_route')!;

describe('evaluateReadiness', () => {
  it('fresh state lists unmet rows in fix order and is not ready', () => {
    const r = evaluateReadiness(st());
    assert.deepEqual(r.unmet.map((x) => x.id), ['sign_in_provider', 'first_admin', 'default_model', 'model_route', 'factory_manager', 'channels_configured', 'identity_linked']);
    assert.equal(r.ready, false);
    assert.equal(r.rows.some((x) => x.id === 'default_budget'), false);
  });
  it('model route: none, 503, failed, stale, fresh', () => {
    const now = Date.parse('2026-12-17T00:00:00Z');
    const s = st({ defaultModel: 'm' });
    assert.equal(model(s, now).detail, 'not tested');
    recordModelProbe(s.policies, 'm', { ok: false, code: 503 }, new Date(now));
    assert.deepEqual([model(s, now).status, model(s, now).detail], ['red', 'not tested']);
    recordModelProbe(s.policies, 'm', { ok: false, code: 401 }, new Date(now));
    assert.equal(model(s, now).status, 'red');
    recordModelProbe(s.policies, 'm', { ok: true, code: 200 }, new Date(now - 8 * DAY));
    assert.equal(model(s, now).status, 'amber');
    recordModelProbe(s.policies, 'm', { ok: true, code: 200 }, new Date(now - 6 * DAY));
    assert.equal(model(s, now).status, 'green');
  });
  it('ORDER AC4: channels configured and identity linked report the real state', () => {
    assert.equal(rowOf(st(), 'channels_configured').status, 'red');
    assert.equal(rowOf(st(), 'identity_linked').status, 'red');
    assert.equal(rowOf(st({ channels: { list: () => [{ kind: 'slack' }] } }), 'channels_configured').status, 'green');
    const link = (provider: string, actor: string, built_in?: boolean) => ({ provider, id: 'U1', actor, built_in });
    const onlyBuiltIn = st({ identityLinks: { list: () => [link('webui', 'user:ada', true)] } });
    assert.equal(rowOf(onlyBuiltIn, 'identity_linked').status, 'red', 'the console chat link made at sign-in is not a linked channel id');
    const linked = st({ identityLinks: { list: () => [link('slack', 'user:ada')] } });
    assert.equal(rowOf(linked, 'identity_linked').status, 'green');
    assert.equal(rowOf(st({ identityLinks: { list: () => { throw new Error('down'); } } }), 'identity_linked').status, 'red');
  });
  it('R1-F2: channel and identity rows are informational and do not hold ready back', () => {
    const r = evaluateReadiness(st());
    assert.deepEqual(r.rows.filter((x) => x.informational).map((x) => x.id), ['channels_configured', 'identity_linked']);
    const onlyInfo = { ...r, unmet: r.unmet.filter((x) => x.informational) };
    assert.equal(onlyInfo.unmet.length, 2);
  });
  it('R3-F2: ready can be true while informational rows sit in unmet; identity fix does not loop back to Profile alone', () => {
    const r = evaluateReadiness(st());
    assert.equal(r.unmet.filter((x) => !x.informational).length > 0, true);
    const ids = r.rows.map((x) => x.id);
    assert.ok(ids.indexOf('channels_configured') < ids.indexOf('identity_linked'));
    assert.ok(ids.indexOf('identity_linked') < ids.indexOf('ledger_store'));
    assert.match(rowOf(st(), 'identity_linked').fix, /Set up a channel first/);
  });
  it('R3-F1: channels_configured is inferred from linked people until the registry exists', () => {
    const linked = st({ identityLinks: { list: () => [{ provider: 'slack', actor: 'u1', built_in: false }] } as never });
    assert.equal(rowOf(linked, 'channels_configured').status, 'green');
    assert.match(rowOf(st(), 'channels_configured').fix, /inferred/);
  });
  it('ledger row goes red when the ledger cannot be read', () => {
    const bad = { query: () => { throw new Error('down'); } };
    const r = evaluateReadiness(st({ ledger: bad }));
    assert.equal(r.rows.find((x) => x.id === 'ledger_store')?.status, 'red');
  });
  it('deferred rows are listed, not computed', () => {
    const nd = evaluateReadiness(st()).notDelivered;
    assert.deepEqual(nd.map((x) => x.id), ['egress_hosts', 'front_door', 'backups']);
    assert.ok(nd.every((x) => x.status === 'not delivered' && /^#\d+$/.test(x.waitsFor)));
  });
  it('X1207: a Factory Manager with no budget does not keep the factory not-ready', () => {
    const now = Date.parse('2026-12-21T00:00:00Z');
    const policies = new PolicyStore();
    policies.set('factory-manager', { budgetUsd: {}, routes: [] } as never);
    recordModelProbe(policies, 'm', { ok: true, code: 200 }, new Date(now));
    const ready = st({
      idpConfig: { get: () => ({ providers: [{ id: 'google' }] }) },
      grants: { list: () => [{ role: 'admin', state: 'active', subject: 'user:ada' }] },
      defaultModel: 'm',
      agents: new Map([['factory-manager', { id: 'factory-manager' }]]),
      policies,
    });
    const r = evaluateReadiness(ready, now);
    assert.equal(r.rows.some((x) => x.id === 'default_budget'), false);
    assert.equal(r.unmet.some((x) => x.id === 'default_budget'), false);
    assert.deepEqual(r.unmet.map((x) => x.id), ['channels_configured', 'identity_linked']);
    assert.equal(r.ready, true);
    assert.deepEqual(r.rows.filter((x) => x.informational).map((x) => x.id), ['channels_configured', 'identity_linked']);
  });
});

describe('configuredChannels fallback (ORDER, #1256)', () => {
  it('reads none on a fresh factory and falls back to providers with a linked person', async () => {
    const { configuredChannels, hasLinkedPerson } = await import('./channel-state.js');
    assert.deepEqual(configuredChannels({}), []);
    const links = [
      { provider: 'discord', id: '1', actor: 'oidc:a@example.com' },
      { provider: 'webui', id: '2', actor: 'oidc:a@example.com', built_in: true },
      { provider: 'slack', id: '3', actor: 'token:t' },
    ];
    const state = { identityLinks: { list: () => links } } as never;
    assert.deepEqual(configuredChannels(state), ['discord']);
    assert.equal(hasLinkedPerson(state), true);
  });
  it('a registered channel list wins over the fallback', async () => {
    const { configuredChannels } = await import('./channel-state.js');
    assert.deepEqual(configuredChannels({ channels: { list: () => [{ kind: 'slack' }] }, identityLinks: { list: () => [{ provider: 'discord', id: '1', actor: 'oidc:a' }] } } as never), ['slack']);
  });
});
