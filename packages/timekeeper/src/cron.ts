export type ZonedTimeParts = {
  year?: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
};

/** Which values of each field a cron names, looked up instead of read: after a gap it is asked about every minute of it. */
type Compiled = { minute: boolean[]; hour: boolean[]; day: boolean[]; month: boolean[]; weekday: boolean[] };
const compiled = new Map<string, Compiled | null>();

function compile(schedule: string): Compiled | null {
  let c = compiled.get(schedule);
  if (c === undefined) {
    const parts = schedule.trim().split(/\s+/);
    const table = (field: string, size: number) => Array.from({ length: size }, (_, v) => fieldMatches(field, v));
    c = parts.length !== 5 ? null : { minute: table(parts[0], 60), hour: table(parts[1], 24), day: table(parts[2], 32), month: table(parts[3], 13), weekday: table(parts[4], 7) };
    if (c && parts[4] === '7') c.weekday[0] = true;
    if (compiled.size >= 1000) compiled.clear();
    compiled.set(schedule, c);
  }
  return c;
}

/** Minimal 5-field cron: star, comma, range, or star-slash-n on each field. */
export function cronMatches(schedule: string, dateOrParts: Date | ZonedTimeParts = new Date()): boolean {
  const c = compile(schedule);
  if (!c) return false;
  const time = 'minute' in dateOrParts && 'hour' in dateOrParts
    ? dateOrParts
    : {
        minute: dateOrParts.getMinutes(),
        hour: dateOrParts.getHours(),
        day: dateOrParts.getDate(),
        month: dateOrParts.getMonth() + 1,
        weekday: dateOrParts.getDay(),
      };
  return c.minute[time.minute] && c.hour[time.hour] && c.day[time.day] && c.month[time.month] && c.weekday[time.weekday];
}

function fieldMatches(field: string, value: number): boolean {
  if (field === '*') return true;
  if (field.includes(',')) {
    return field.split(',').some((f) => fieldMatches(f.trim(), value));
  }
  if (field.includes('-')) {
    const [start, end] = field.split('-').map(Number);
    return value >= start && value <= end;
  }
  if (field.startsWith('*/')) {
    const n = Number(field.slice(2));
    return n > 0 && value % n === 0;
  }
  return Number(field) === value;
}

/** The agents with a cron trigger that matches `date`, once per matching trigger, as the caller's own records. */
export function agentsDueForCron<T extends { id: string; triggers: ReadonlyArray<{ type: string; schedule?: string }> }>(
  agents: Iterable<T>,
  date = new Date(),
): T[] {
  const due: T[] = [];
  for (const agent of agents) {
    for (const trigger of agent.triggers) {
      if (trigger.type === 'cron' && trigger.schedule !== undefined && cronMatches(trigger.schedule, date)) due.push(agent);
    }
  }
  return due;
}

/** What one schedule owes after a gap (R3). `at` is the latest minute it came due. */
export type Owed = { outcome: 'on-time' | 'late' | 'missed'; at: Date; count: number };

/**
 * What a cron owes at the end of `minutes` (oldest first, the last one being now). Due now: on time, whatever came
 * before. Else due within `limitMs`: late, to run once. Else due earlier in the gap: missed.
 */
export function owed(minutes: readonly Date[], limitMs: number, isDue: (minute: Date, index: number) => boolean): Owed | undefined {
  const now = minutes.at(-1);
  if (!now) return undefined;
  const due = minutes.slice(0, -1).filter(isDue);
  const latest = due.at(-1);
  if (isDue(now, minutes.length - 1)) return latest && now.getTime() - latest.getTime() <= limitMs ? { outcome: 'late', at: now, count: due.length + 1 } : { outcome: 'on-time', at: now, count: 1 };
  if (!latest) return undefined;
  return { outcome: now.getTime() - latest.getTime() <= limitMs ? 'late' : 'missed', at: latest, count: due.length };
}

export const DEFAULT_TIMEZONE = 'America/Los_Angeles';

const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatters = new Map<string, Intl.DateTimeFormat>();

export function getZonedTimeParts(date = new Date(), timeZone = 'America/Los_Angeles'): ZonedTimeParts {
  try {
    const formatter = formatters.get(timeZone) ?? new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
    });
    formatters.set(timeZone, formatter);
    const parts = formatter.formatToParts(date);
    const map: Record<string, string> = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = p.value;
    }
    return {
      year: parseInt(map.year, 10),
      month: parseInt(map.month, 10),
      day: parseInt(map.day, 10),
      hour: parseInt(map.hour, 10),
      minute: parseInt(map.minute, 10),
      weekday: WEEKDAYS[map.weekday] ?? 0,
    };
  } catch {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      weekday: date.getDay(),
    };
  }
}

const CRON_FIELDS: Array<{ name: string; min: number; max: number }> = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
];

/**
 * Checks a 5-field cron against exactly what the scheduler evaluates (`cronMatches`): on each field `*`, a number,
 * a range `a-b`, a step `* /n` (without the space), or a comma list of those, within the field's bounds. Returns the
 * reason it is refused, or `null` when it is valid. Anything the scheduler would silently never match is refused.
 */
export function cronIssue(expr: string): string | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5 || parts[0] === '') return 'cron must have 5 fields: minute hour day-of-month month day-of-week';
  for (let i = 0; i < 5; i++) {
    const { name, min, max } = CRON_FIELDS[i];
    for (const item of parts[i].split(',')) {
      const num = (v: string) => /^\d{1,2}$/.test(v) && Number(v) >= min && Number(v) <= max;
      if (item === '*') continue;
      const step = item.match(/^\*\/(\d{1,2})$/);
      if (step) {
        if (Number(step[1]) < 1 || Number(step[1]) > max) return `${name}: step "${item}" is out of range`;
        continue;
      }
      const range = item.match(/^(\d{1,2})-(\d{1,2})$/);
      if (range) {
        if (!num(range[1]) || !num(range[2]) || Number(range[1]) > Number(range[2])) {
          return `${name}: range "${item}" must be within ${min}-${max}, low to high`;
        }
        continue;
      }
      if (!num(item)) return `${name}: "${item}" is not a value in ${min}-${max}, *, a range a-b or a step */n`;
    }
  }
  return null;
}

/** True when the runtime knows this IANA time zone. */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
