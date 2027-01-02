import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentRecord } from '@beercanlabs/factory-registrar';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { FileMailboxStore, FileRunStore, MemoryRunStore, deliverToMailbox, finishRun, nextFromMailbox, restoreMailboxes, type PropertyManagerState } from './index.js';

const message = (messageId: string, channelId = 'c1') => ({ channelId, messageId, content: messageId });

function fixture() {
  const runs = new MemoryRunStore();
  const state = { runs, agents: new Map(), idleTimers: new Map(), mailboxes: new Map() } as unknown as PropertyManagerState;
  const waiting = () => (state.mailboxes?.get('a')?.messages ?? []).map((m) => (m.payload as { content?: string }).content);
  return { runs, state, waiting };
}

describe('RT3 the mailbox takes each message once', () => {
  it('RT3 a message sent again under the same id is not delivered twice, before or after it is read', () => {
    const { state, waiting } = fixture();
    deliverToMailbox(state, 'a', message('m1'));
    deliverToMailbox(state, 'a', message('m1'));
    assert.deepEqual(waiting(), ['m1']);
    state.mailboxes!.get('a')!.messages.shift();
    deliverToMailbox(state, 'a', message('m1'));
    assert.deepEqual(waiting(), []);
  });

  it('RT3 a message that started a run is not also delivered to it', () => {
    const { runs, state, waiting } = fixture();
    runs.create({ agentId: 'a', state: 'WORKING', actor: 'x', trigger: 'conversation', input: message('m1') });
    deliverToMailbox(state, 'a', message('m1'));
    assert.deepEqual(waiting(), []);
  });

  it('RT3 the same id in another channel, another agent, and messages with no id are all delivered', () => {
    const { state, waiting } = fixture();
    deliverToMailbox(state, 'a', message('m1'));
    deliverToMailbox(state, 'a', message('m1', 'c2'));
    deliverToMailbox(state, 'b', message('m1'));
    deliverToMailbox(state, 'a', { content: 'plain' });
    deliverToMailbox(state, 'a', { content: 'plain' });
    assert.deepEqual(waiting(), ['m1', 'm1', 'plain', 'plain']);
    assert.equal(state.mailboxes!.get('b')!.messages.length, 1);
  });
});

describe('AM7 an accepted message survives a restart', () => {
  const text = (m: { payload: unknown } | undefined) => (m?.payload as { content?: string } | undefined)?.content;

  /** A factory over folders that outlive it. Calling it again is the restart. */
  function world(teams?: string[]) {
    const dir = mkdtempSync(join(tmpdir(), 'mailbox-'));
    const started: string[] = [];
    const boot = async () => {
      const agent = { id: 'a', name: 'A', role: 'x', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], triggers: [], dir: '/tmp', warmDownSeconds: 300 } as unknown as AgentRecord;
      const state = {
        runs: new FileRunStore(join(dir, 'runs')), agents: new Map([['a', agent]]), idleTimers: new Map(), idleMs: 0, mailboxes: new Map(), ledger: new MemoryLedger(),
        mailboxStore: new FileMailboxStore(join(dir, 'mailboxes')), secretValues: new Set(), providers: [], spend: new SpendTracker(new MemoryLedger()),
        policies: { has: () => Boolean(teams), get: () => ({ teams }) }, registry: { update: () => undefined },
        runtime: { running: () => false, stop: async () => 0, deliver: async () => undefined, start: async (_a: unknown, _s: unknown, c: { runId: string }) => (started.push(c.runId), { handle: `h-${c.runId}` }) },
      } as unknown as PropertyManagerState;
      await restoreMailboxes(state);
      return state;
    };
    const live = (state: PropertyManagerState) => state.runs.create({ agentId: 'a', state: 'WORKING', actor: 'x', trigger: 'conversation', taskHandle: 'h', input: { content: 'first' } });
    const files = () => readdirSync(join(dir, 'mailboxes')).filter((f) => f.endsWith('.json'));
    const end = (state: PropertyManagerState) => {
      for (const t of state.idleTimers.values()) clearTimeout(t);
    };
    return { dir, boot, live, files, started, end, done: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it('AM7 the run that is still alive gets it once after the restart', async () => {
    const w = world();
    const before = await w.boot();
    const run = w.live(before);
    deliverToMailbox(before, 'a', message('m1'));
    w.end(before);
    const after = await w.boot();
    assert.equal(w.started.length, 0, 'no second run beside the live one');
    assert.equal(text(nextFromMailbox(after, run)), 'm1');
    assert.equal(nextFromMailbox(after, run), undefined);
    w.end(after);
    assert.equal(nextFromMailbox(await w.boot(), run), undefined, 'confirmed, so gone');
    w.done();
  });

  it('AM7 RT9 each conversation of an agent that serves teams keeps its own messages over a restart', async () => {
    const w = world(['east', 'west']);
    const before = await w.boot();
    const [one, two] = ['east', 'west'].map((teamId) => before.runs.create({ agentId: 'a', state: 'WORKING', actor: 'x', trigger: 'conversation', taskHandle: 'h', teamId, lane: `c-${teamId}`, input: { content: 'first' } }));
    deliverToMailbox(before, 'a', message('m1'), { agentId: 'a', teamId: 'east', lane: 'c-east' });
    deliverToMailbox(before, 'a', message('m2'), { agentId: 'a', teamId: 'west', lane: 'c-west' });
    w.end(before);
    const after = await w.boot();
    assert.equal(w.started.length, 0);
    assert.equal(text(nextFromMailbox(after, two)), 'm2');
    assert.equal(nextFromMailbox(after, two), undefined);
    assert.equal(text(nextFromMailbox(after, one)), 'm1');
    w.end(after);
    w.done();
  });

  it('AM7 with no run left, the agent is woken for it, once', async () => {
    const w = world();
    const before = await w.boot();
    const run = w.live(before);
    deliverToMailbox(before, 'a', message('m1'));
    before.runs.update(run.runId, { state: 'DONE' });
    w.end(before);
    const after = await w.boot();
    assert.equal(w.started.length, 1);
    assert.equal(text({ payload: after.runs.get(w.started[0])!.input }), 'm1');
    w.end(after);
    w.end(await w.boot());
    assert.equal(w.started.length, 1);
    w.done();
  });

  it('AM7 a message the ingress sends again after the restart is still taken once', async () => {
    const w = world();
    const before = await w.boot();
    const run = w.live(before);
    deliverToMailbox(before, 'a', message('m1'));
    assert.equal(text(nextFromMailbox(before, run)), 'm1');
    w.end(before);
    const after = await w.boot();
    deliverToMailbox(after, 'a', message('m1'));
    assert.equal(nextFromMailbox(after, run), undefined);
    w.end(after);
    w.done();
  });

  it('AM7 a message given to a waiting run is kept until the run asks for the next one', async () => {
    const w = world();
    const state = await w.boot();
    const run = w.live(state);
    assert.equal(nextFromMailbox(state, run), undefined);
    const got: string[] = [];
    state.mailboxes!.get('a')!.waiters.push((m) => void got.push(text(m)!));
    deliverToMailbox(state, 'a', message('m1'));
    assert.deepEqual(got, ['m1']);
    assert.equal(state.mailboxStore!.load()[0].messages.length, 1);
    nextFromMailbox(state, run);
    assert.equal(state.mailboxStore!.load()[0].messages.length, 0);
    w.end(state);
    w.done();
  });

  it('AM7 a run that dies with a message gives it to one more run, never to run after run; one that ends well has handled it', async () => {
    const w = world();
    const state = await w.boot();
    let run = w.live(state);
    deliverToMailbox(state, 'a', message('m1'));
    nextFromMailbox(state, run);
    await finishRun(state, run.runId, 'FAILED', { actor: 'x' });
    assert.equal(w.started.length, 1, 'given to a new run');
    await finishRun(state, w.started[0], 'FAILED', { actor: 'x' });
    assert.equal(w.started.length, 1, 'and not again');

    run = w.live(state);
    deliverToMailbox(state, 'a', message('m2'));
    nextFromMailbox(state, run);
    await finishRun(state, run.runId, 'DONE', { actor: 'x' });
    assert.equal(w.started.length, 1);
    w.end(state);
    w.done();
  });

  it('AM7 it is private to the control plane, and goes when its agent is gone', async () => {
    const w = world();
    const state = await w.boot();
    w.live(state);
    deliverToMailbox(state, 'a', message('m1'));
    w.end(state);
    const at = join(w.dir, 'mailboxes', w.files()[0]);
    assert.equal(statSync(at).mode & 0o077, 0);
    assert.equal(statSync(join(w.dir, 'mailboxes')).mode & 0o077, 0);
    new FileMailboxStore(join(w.dir, 'mailboxes')).save({ agentId: 'gone/../x', messages: [{ id: '1', timestamp: '', payload: {} }], seen: [] });
    writeFileSync(join(w.dir, 'mailboxes', 'broken.json'), '{');
    assert.equal(w.files().length, 3);
    w.end(await w.boot());
    for (const f of readdirSync(join(w.dir, 'mailboxes')).filter((n) => n.endsWith('.prev'))) assert.equal(statSync(join(w.dir, 'mailboxes', f)).mode & 0o077, 0);
    assert.equal(w.files().length, 2, 'the unknown agent\'s is removed, the unreadable one is left');
    w.done();
  });
});
