import { cronMatches, owed, type Owed } from './cron.js';
import type { ScheduleStore, ScheduledAction } from './schedules.js';

/** What the Timekeeper needs to know about a cartridge: its id and its triggers. */
export type CronAgent = { id: string; triggers: ReadonlyArray<{ type: string; schedule?: string }> };

/** What the Timekeeper asks the Landlord to fire. It never starts a run itself. */
export type FireRequest = (
  | { kind: 'cartridge'; agentId: string }
  | { kind: 'schedule'; schedule: ScheduledAction }
) & {
  /** Set when the run is caught up after a gap (R3): the latest minute it came due, and how many times it did. */
  late?: { dueAt: string; count: number };
};

/** A schedule that came due in a gap and is too late to run (R3). */
export type MissedRequest = FireRequest & { late: { dueAt: string; count: number } };

/** Where the last minute the Timekeeper looked at is kept across a restart. */
export type LastTick = { read(): string | undefined; write(minute: string): void };

export type TimekeeperOptions = {
  agents: () => Iterable<CronAgent>;
  schedules: ScheduleStore;
  fire: (request: FireRequest) => void | Promise<void>;
  now?: () => Date;
  /** Without it, only gaps within this process are noticed. */
  lastTick?: LastTick;
  /** How late a missed schedule may still run (default 15 minutes). */
  catchUpMinutes?: number;
  /** Told of every schedule that is too late to run. */
  missed?: (request: MissedRequest) => void;
};

const MINUTE = 60_000;
/** A longer gap than this is looked at only this far back. */
const LOOK_BACK_MINUTES = 35 * 24 * 60;

export type Timekeeper = {
  /** Ask what is due now and call `fire` for each. A `fire` that throws or rejects does not stop the others. */
  tick(): Promise<void>;
  /** Run `tick` every `intervalMs` (default 60 000). Returns the function that stops it. */
  start(intervalMs?: number): () => void;
};

export function createTimekeeper(options: TimekeeperOptions): Timekeeper {
  const now = options.now ?? (() => new Date());

  const fireOne = async (request: FireRequest): Promise<void> => {
    try {
      await options.fire(request);
    } catch (err) {
      const what = request.kind === 'cartridge' ? `cartridge ${request.agentId}` : `schedule ${request.schedule.id}`;
      console.warn(`[timekeeper] fire failed for ${what}:`, err);
    }
  };

  const limitMs = (options.catchUpMinutes ?? 15) * MINUTE;
  const stored = Date.parse(options.lastTick?.read() ?? '');
  let last: number | undefined = Number.isFinite(stored) ? stored : undefined;

  /** Every minute since the last look, oldest first, ending with this one. Empty when this minute was already looked at. */
  const minutesSince = (date: Date): Date[] => {
    const current = Math.floor(date.getTime() / MINUTE) * MINUTE;
    // A clock set back by a lot must not silence every schedule until it catches up again.
    if (last !== undefined && last - current > 5 * MINUTE) last = undefined;
    if (last !== undefined && current <= last) return [];
    const from = last === undefined ? current : Math.max(last + MINUTE, current - LOOK_BACK_MINUTES * MINUTE);
    last = current;
    const minutes: Date[] = [];
    for (let t = from; t < current; t += MINUTE) minutes.push(new Date(t));
    return [...minutes, date];
  };

  const tick = async (): Promise<void> => {
    const minutes = minutesSince(now());
    if (!minutes.length) return;
    const requests: FireRequest[] = [];
    const add = (request: FireRequest, o: Owed) => {
      if (o.outcome === 'on-time') return void requests.push(request);
      const late = { dueAt: new Date(Math.floor(o.at.getTime() / MINUTE) * MINUTE).toISOString(), count: o.count };
      if (o.outcome === 'late') requests.push({ ...request, late });
      else options.missed?.({ ...request, late });
    };
    // 1. Static cartridge crons
    for (const agent of options.agents()) {
      for (const { type, schedule } of agent.triggers) {
        if (type !== 'cron' || schedule === undefined) continue;
        const o = owed(minutes, limitMs, (m) => cronMatches(schedule, m));
        if (o) add({ kind: 'cartridge', agentId: agent.id }, o);
      }
    }
    // 2. Dynamic action schedules
    for (const o of options.schedules.checkOwed(minutes, limitMs)) add({ kind: 'schedule', schedule: o.schedule }, o);
    // Stored before anything starts: a crash from here on loses a run rather than repeating it.
    try {
      options.lastTick?.write(new Date(last!).toISOString());
    } catch (err) {
      console.error('[timekeeper] the last minute looked at could not be stored:', err);
    }
    await Promise.all(requests.map(fireOne));
  };

  const start = (intervalMs = 60_000): (() => void) => {
    // Looked at once now, so a restart does not add a minute to the gap it is making up for.
    if (last !== undefined) void tick();
    const timer = setInterval(() => void tick(), intervalMs);
    return () => clearInterval(timer);
  };

  return { tick, start };
}
