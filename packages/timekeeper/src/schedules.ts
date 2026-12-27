import { StateFile } from '@beercanlabs/factory-ledger';
import { cronMatches, getZonedTimeParts } from './cron.js';

/** How a schedule came to be: an agent called the API with its run token, or an external principal called the API. */
export type ScheduleOrigin = 'agent' | 'api';

/**
 * Whose authority a schedule's runs carry (DESIGN_AUTHORITY.md E12, GAP-131): an external identity, a Cloudflare
 * principal, or the factory itself. The Timekeeper only stores it; the factory derives it and decides what it allows.
 */
export type ScheduleRequester =
  | { kind: 'identity'; provider: string; id: string }
  | { kind: 'principal'; actor: string }
  | { kind: 'system' };

/**
 * Where a schedule's runs deliver their reply (#776, AM2). `preferred` follows the requester's preferred DM channel at
 * firing time (#779). `channelId` is a Discord snowflake or a Buzz room id; `threadId` is optional.
 */
export type ScheduleSurface = { channel: 'discord' | 'buzz' | 'preferred'; channelId?: string; threadId?: string };

/**
 * The surface a schedule delivers to. A schedule saved before surfaces existed carries only `channelId` and reads as
 * Discord with no migration step; one with neither reads as `preferred`.
 */
export function scheduleSurfaceOf(s: Pick<ScheduledAction, 'channelId' | 'surface'>): ScheduleSurface {
  if (s.surface) return s.surface;
  return s.channelId ? { channel: 'discord', channelId: s.channelId } : { channel: 'preferred' };
}

export type ScheduledAction = {
  id: string;
  agentId: string;
  name: string;
  cron: string;
  timezone?: string; // Default: 'America/Los_Angeles'
  channelId?: string; // Discord channel ID for delivery (legacy; mirrors `surface` when it is Discord)
  /** Where its runs deliver. Absent on a schedule saved before surfaces; read it with `scheduleSurfaceOf`. */
  surface?: ScheduleSurface;
  prompt: string;
  enabled: boolean;
  createdAt: string;
  /** How it was created. Absent on a schedule saved before this was recorded. */
  createdVia?: ScheduleOrigin;
  /** Whose authority its runs carry. Absent on a schedule saved before this was recorded, which reads as `system`. */
  requestedBy?: ScheduleRequester;
  lastRunAt?: string;
  lastRunMinute?: string;
};

export class ScheduleStore {
  private schedules: Map<string, ScheduledAction> = new Map();
  private readonly file?: StateFile<ScheduledAction[]>;

  /** R2: a damaged file is kept, the previous copy is used, and changes are refused until it is repaired. */
  constructor(filePath?: string) {
    if (!filePath) return;
    this.file = new StateFile(filePath, {
      parse: (raw) => {
        if (!Array.isArray(raw)) throw new Error('not a list of schedules');
        return raw as ScheduledAction[];
      },
    });
    for (const item of this.file.read() ?? []) if (item?.id) this.schedules.set(item.id, item);
  }

  /** Why schedules cannot be changed: their file could not be read. */
  get damaged(): string | undefined {
    return this.file?.damaged;
  }

  list(filter?: { agentId?: string }): ScheduledAction[] {
    const all = [...this.schedules.values()];
    if (filter?.agentId) {
      return all.filter((s) => s.agentId === filter.agentId);
    }
    return all;
  }

  get(id: string): ScheduledAction | undefined {
    return this.schedules.get(id);
  }

  /** Throws, changing nothing, when the schedule cannot be stored. */
  save(action: ScheduledAction): void {
    this.replace(new Map(this.schedules).set(action.id, action));
  }

  /** Throws, changing nothing, when the deletion cannot be stored. */
  delete(id: string): boolean {
    const next = new Map(this.schedules);
    if (!next.delete(id)) return false;
    this.replace(next);
    return true;
  }

  private replace(next: Map<string, ScheduledAction>): void {
    this.file?.write([...next.values()]);
    this.schedules = next;
  }

  checkDue(date = new Date()): ScheduledAction[] {
    const due: ScheduledAction[] = [];
    for (const schedule of this.schedules.values()) {
      if (!schedule.enabled) continue;
      const tz = schedule.timezone || 'America/Los_Angeles';
      const zoned = getZonedTimeParts(date, tz);
      const minuteKey = `${zoned.year}-${zoned.month}-${zoned.day} ${zoned.hour}:${zoned.minute}`;

      if (schedule.lastRunMinute === minuteKey) {
        continue; // Already ran this minute
      }

      if (cronMatches(schedule.cron, zoned)) {
        schedule.lastRunMinute = minuteKey;
        schedule.lastRunAt = date.toISOString();
        due.push(schedule);
      }
    }
    if (due.length > 0 && !this.file?.damaged) {
      try {
        this.file?.write([...this.schedules.values()]);
      } catch (err) {
        console.error('[schedules] what ran this minute could not be stored:', err);
      }
    }
    return due;
  }
}
