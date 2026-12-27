import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ScheduleStore, createTimekeeper, type FireRequest, type ScheduledAction } from './index.js';

const at = new Date('2026-09-22T19:00:00Z'); // 15:00 in New York (EDT), 12:00 in Los Angeles (PDT)

const schedule = (over: Partial<ScheduledAction>): ScheduledAction => ({
  id: 's1',
  agentId: 'rosie',
  name: 'noon',
  cron: '0 15 * * *',
  timezone: 'America/New_York',
  prompt: 'p',
  enabled: true,
  createdAt: '2026-09-01T00:00:00.000Z',
  ...over,
});

// The cartridge cron reads a Date in the process's local time, so build the agent's cron from `at` itself.
const localCron = `${at.getMinutes()} ${at.getHours()} * * *`;
const agents = [
  { id: 'matching', triggers: [{ type: 'cron', schedule: localCron }] },
  { id: 'elsewhere', triggers: [{ type: 'cron', schedule: `${(at.getMinutes() + 1) % 60} * * * *` }] },
  { id: 'http-only', triggers: [{ type: 'http', path: '/x' }] },
];

function setup(options: { fire?: (r: FireRequest) => void | Promise<void> } = {}) {
  const fired: FireRequest[] = [];
  const store = new ScheduleStore();
  const timekeeper = createTimekeeper({
    agents: () => agents,
    schedules: store,
    now: () => at,
    fire: async (request) => {
      fired.push(request);
      await options.fire?.(request);
    },
  });
  return { fired, store, timekeeper };
}

describe('createTimekeeper', () => {
  it('fires a matching cartridge cron once, and not an agent whose cron or trigger does not match', async () => {
    const { fired, timekeeper } = setup();
    await timekeeper.tick();
    assert.deepEqual(fired, [{ kind: 'cartridge', agentId: 'matching' }]);
  });

  it('fires a due schedule once and not again that minute', async () => {
    const { fired, store, timekeeper } = setup();
    store.save(schedule({}));
    await timekeeper.tick();
    const schedules = fired.filter((r) => r.kind === 'schedule');
    assert.equal(schedules.length, 1);
    assert.equal(schedules[0].kind === 'schedule' && schedules[0].schedule.id, 's1');
    await timekeeper.tick();
    assert.equal(fired.filter((r) => r.kind === 'schedule').length, 1);
  });

  it('does not fire a disabled schedule or one that is not due in its own time zone', async () => {
    const { fired, store, timekeeper } = setup();
    store.save(schedule({ id: 'off', enabled: false }));
    store.save(schedule({ id: 'la', timezone: 'America/Los_Angeles' })); // 12:00 there
    await timekeeper.tick();
    assert.deepEqual(fired.filter((r) => r.kind === 'schedule'), []);
  });

  it('one failing fire, thrown or rejected, does not stop the others', async () => {
    for (const failure of ['throw', 'reject'] as const) {
      const { fired, store, timekeeper } = setup({
        fire: (r) => {
          if (r.kind !== 'cartridge') return;
          if (failure === 'throw') throw new Error('boom');
          return Promise.reject(new Error('boom'));
        },
      });
      store.save(schedule({}));
      const warn = console.warn;
      console.warn = () => {};
      try {
        await timekeeper.tick();
      } finally {
        console.warn = warn;
      }
      assert.deepEqual(fired.map((r) => r.kind), ['cartridge', 'schedule'], failure);
    }
  });

  it('start runs tick on the interval and returns a function that stops it', async () => {
    const { fired, timekeeper } = setup();
    const stop = timekeeper.start(5);
    await new Promise((resolve) => setTimeout(resolve, 40));
    stop();
    const count = fired.length;
    assert.ok(count >= 1, 'tick ran at least once');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(fired.length, count, 'no tick after stop');
  });
});

describe('R3 a missed schedule is caught up or recorded', () => {
  const T0 = Date.parse('2026-09-22T19:00:00Z'); // 15:00 in New York
  const min = (n: number) => new Date(T0 + n * 60_000);

  /** One Timekeeper per process: `restart` keeps only what is stored. */
  function clock(over: Partial<ScheduledAction> = {}, agentList: typeof agents = []) {
    const store = new ScheduleStore();
    store.save(schedule(over));
    let at = min(0);
    let saved: string | undefined;
    const log: string[] = [];
    const show = (r: FireRequest) => `${r.kind === 'schedule' ? r.schedule.id : r.agentId}${r.late ? ` late ${r.late.dueAt.slice(11, 16)} x${r.late.count}` : ''}`;
    const start = () => createTimekeeper({
      agents: () => agentList, schedules: store, now: () => at, lastTick: { read: () => saved, write: (m) => (saved = m) },
      fire: (r) => void log.push(`fire ${show(r)}`), missed: (r) => void log.push(`missed ${show(r)}`),
    });
    let tk = start();
    return {
      log, store, saved: () => saved, set: (v: string) => (saved = v),
      tick: (m: number) => ((at = min(m)), tk.tick()),
      restart: () => (tk = start()),
    };
  }

  it('a 10-minute outage over the due minute fires it once', async () => {
    const c = clock();
    await c.tick(-4);
    c.restart();
    await c.tick(6);
    await c.tick(7);
    c.restart();
    await c.tick(8);
    assert.deepEqual(c.log, ['fire s1 late 19:00 x1']);
  });

  it('an outage longer than the limit is recorded once, not fired', async () => {
    const c = clock();
    await c.tick(-4);
    c.restart();
    await c.tick(16);
    c.restart();
    await c.tick(17);
    assert.deepEqual(c.log, ['missed s1 late 19:00 x1']);
  });

  it('exactly 15 minutes late still runs', async () => {
    const c = clock();
    await c.tick(-1);
    c.restart();
    await c.tick(15);
    assert.deepEqual(c.log, ['fire s1 late 19:00 x1']);
  });

  it('a frequent schedule missed many times runs once', async () => {
    const c = clock({ cron: '*/5 * * * *' });
    await c.tick(1);
    c.restart();
    await c.tick(63);
    assert.deepEqual(c.log, ['fire s1 late 20:00 x12']);
    await c.tick(65);
    assert.equal(c.log.at(-1), 'fire s1', 'and then on time again');
  });

  it('a minute the timer stepped over is caught up; ticking twice in one minute fires once', async () => {
    const c = clock();
    await c.tick(-1);
    await c.tick(1);
    assert.deepEqual(c.log, ['fire s1 late 19:00 x1']);
    const d = clock({}, [agents[0]]);
    await d.tick(0);
    await d.tick(0.5);
    assert.deepEqual(d.log, ['fire matching', 'fire s1']);
  });

  it('cartridge crons are caught up and recorded too', async () => {
    const c = clock({ enabled: false }, [agents[0]]);
    await c.tick(-3);
    c.restart();
    await c.tick(5);
    c.restart();
    await c.tick(24 * 60 + 20);
    assert.deepEqual(c.log, ['fire matching late 19:00 x1', 'missed matching late 19:00 x1']);
  });

  it('nothing is owed on a first start, for a schedule newer than the gap, or before this rule kept a minute', async () => {
    const c = clock();
    await c.tick(5);
    assert.deepEqual(c.log, []);
    const d = clock({ createdAt: min(2).toISOString() });
    await d.tick(-5);
    await d.tick(6);
    assert.deepEqual(d.log, []);
  });

  it('a clock set far back does not silence schedules; the minute is stored before anything starts', async () => {
    const c = clock();
    c.set(min(600).toISOString());
    c.restart();
    await c.tick(0);
    assert.deepEqual(c.log, ['fire s1']);
    assert.equal(c.saved(), min(0).toISOString());
  });

  it('a month-long gap is worked out quickly', async () => {
    const c = clock({ createdAt: '2026-01-01T00:00:00.000Z' });
    for (let i = 0; i < 100; i++) c.store.save(schedule({ id: `d${i}`, cron: '0 9 1 1 *' }));
    await c.tick(-40 * 24 * 60);
    c.restart();
    const t = performance.now();
    await c.tick(20);
    assert.ok(performance.now() - t < 5000, `${performance.now() - t} ms`);
    assert.deepEqual(c.log, ['fire s1', 'missed s1 late 19:00 x35'], 'looked at 35 days back');
  });
});
