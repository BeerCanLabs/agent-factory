import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import type { ChainedEvent, LedgerStore } from '@beercanlabs/factory-ledger';
import type { RunProgressEvent } from './run-progress.js';

const execFileAsync = promisify(execFile);

/** Everything the factory announces. Ledger rows are metadata-only, so they are safe to fan out. */
export type FactoryEvent =
  | { kind: 'ledger'; agentId: string; event: ChainedEvent }
  | { kind: 'run'; agentId: string; run: RunSnapshot }
  | { kind: 'progress'; agentId: string; progress: RunProgressEvent };

/**
 * The fields of a run the Inspector announces. Structural, so the package does not import the Landlord's `Run`;
 * a `Run` is assignable to it.
 */
export type RunSnapshot = { runId: string; agentId: string; state: string; trigger: string; updatedAt: string; error?: string };

export class EventHub {
  private readonly subs = new Set<(e: FactoryEvent) => void>();

  subscribe(fn: (e: FactoryEvent) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  publish(e: FactoryEvent) {
    for (const fn of this.subs) {
      try {
        fn(e);
      } catch (err) {
        console.error(`[events] subscriber failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

/** The hub a ledger was tapped into, so request handlers can publish without new state wiring. */
const hubs = new WeakMap<object, EventHub>();

export function hubOf(ledger: object): EventHub | undefined {
  return hubs.get(ledger);
}

/** Publish every appended ledger row to the hub without changing the store's behavior. */
export function tapLedger<T extends LedgerStore>(ledger: T, hub: EventHub): T {
  hubs.set(ledger, hub);
  const append = ledger.append.bind(ledger);
  ledger.append = (event: Record<string, unknown>) => {
    const row = append(event);
    hub.publish({ kind: 'ledger', agentId: row.agentId, event: row });
    return row;
  };
  return ledger;
}

/** A run's error as announced; the run record keeps all of it. A bus refuses a message that is too large. */
const MAX_ERROR = 2000;

export function runEvent(run: RunSnapshot): FactoryEvent {
  return {
    kind: 'run',
    agentId: run.agentId,
    run: { runId: run.runId, agentId: run.agentId, state: run.state, trigger: run.trigger, updatedAt: run.updatedAt, error: run.error?.slice(0, MAX_ERROR) },
  };
}

/** Events worth putting on an enterprise bus: run outcomes and blocks, budget alerts, crashes, approval requests, an add-on stopped for adding too many teams (AS7). */
export function isBusWorthy(e: FactoryEvent): boolean {
  if (e.kind === 'progress') return false;
  if (e.kind === 'run') return !['QUEUED', 'STARTING', 'WORKING'].includes(e.run.state);
  return e.event.type === 'budget.alert' || e.event.type === 'crash' || e.event.action === 'APPROVAL_REQUESTED' || e.event.action === 'ADDON_SETUP_PAUSED';
}

export type BusSink = {
  name: string;
  /** Ship the events. Resolves those the bus did not take (none, when it says nothing); rejects when it took none. */
  send(events: FactoryEvent[]): Promise<FactoryEvent[] | void>;
};

/** Ship in groups of `size`; a group that fails does not stop the next. Rejects only when every group failed. */
async function sendGroups(events: FactoryEvent[], size: number, ship: (group: FactoryEvent[]) => Promise<FactoryEvent[] | void>): Promise<FactoryEvent[]> {
  const failed: FactoryEvent[] = [];
  let error: unknown;
  for (let i = 0; i < events.length; i += size) {
    const group = events.slice(i, i + size);
    try {
      failed.push(...((await ship(group)) ?? []));
    } catch (err) {
      error = err;
      failed.push(...group);
    }
  }
  if (error !== undefined && failed.length === events.length) throw error;
  if (error !== undefined) console.error(`[events] part of a batch failed: ${error instanceof Error ? error.message : String(error)}`);
  return failed;
}

/** NDJSON file (Compose, tests). */
export function fileSink(path: string): BusSink {
  mkdirSync(dirname(path), { recursive: true });
  return {
    name: `file:${path}`,
    async send(events) {
      appendFileSync(path, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    },
  };
}

export type AwsCli = (args: string[]) => Promise<string>;

/** Amazon EventBridge. Source `agent-factory`, detail-type `factory.<kind>`. Up to 10 entries per call. */
export function eventBridgeSink(bus: string, cli?: AwsCli): BusSink {
  const run: AwsCli =
    cli ??
    (async (args) => {
      const region = process.env.AWS_REGION ? ['--region', process.env.AWS_REGION] : [];
      return (await execFileAsync('aws', [...args, ...region, '--output', 'json'], { encoding: 'utf8' })).stdout;
    });
  return {
    name: `eventbridge:${bus}`,
    async send(events) {
      return sendGroups(events, 10, async (group) => {
        const entries = group.map((e) => ({
          EventBusName: bus,
          Source: 'agent-factory',
          DetailType: `factory.${e.kind}`,
          Detail: JSON.stringify(e),
        }));
        const out = JSON.parse((await run(['events', 'put-events', '--entries', JSON.stringify(entries)])) || '{}') as { FailedEntryCount?: number; Entries?: Array<{ ErrorCode?: string }> };
        if (!out.FailedEntryCount) return [];
        const failed = group.filter((_, i) => out.Entries?.[i]?.ErrorCode);
        // Not told which: all of them.
        if (!failed.length) throw new Error(`EventBridge rejected ${out.FailedEntryCount} event(s)`);
        console.error(`[events] EventBridge rejected ${failed.length} event(s): ${[...new Set(out.Entries!.map((e) => e.ErrorCode).filter(Boolean))].join(', ')}`);
        return failed;
      });
    },
  };
}

export type PubSubSinkOptions = {
  projectId?: string;
  fetch?: typeof fetch;
  getAccessToken?: () => Promise<string>;
  apiEndpoint?: string;
};

let cachedPubSubToken: { token: string; expiresAt: number } | undefined;

async function defaultPubSubToken(fetchFn: typeof fetch = fetch): Promise<string> {
  if (process.env.GOOGLE_OAUTH_ACCESS_TOKEN) return process.env.GOOGLE_OAUTH_ACCESS_TOKEN.trim();
  if (cachedPubSubToken && Date.now() < cachedPubSubToken.expiresAt - 60_000) return cachedPubSubToken.token;
  try {
    const res = await fetchFn('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const data = (await res.json()) as { access_token: string; expires_in?: number };
      if (data.access_token) {
        cachedPubSubToken = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 300) * 1000 };
        return data.access_token;
      }
    }
  } catch {
    // Fall back to gcloud CLI on local developer machines
  }
  const { stdout } = await execFileAsync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' });
  return stdout.trim();
}

/** Google Cloud Pub/Sub topic sink. Publishes base64 JSON messages with source/detailType attributes, up to 100 per call. */
export function pubsubSink(topic: string, options?: PubSubSinkOptions): BusSink {
  const fetchFn = options?.fetch ?? fetch;
  const tokenFn = options?.getAccessToken ?? (() => defaultPubSubToken(fetchFn));
  const endpoint = (options?.apiEndpoint ?? process.env.PUBSUB_API_ENDPOINT ?? 'https://pubsub.googleapis.com').replace(/\/$/, '');
  const resolveTopicPath = () => {
    if (topic.startsWith('projects/')) return topic;
    const project = options?.projectId ?? process.env.FACTORY_GCP_PROJECT ?? process.env.FACTORY_SECRETS_GCP_PROJECT;
    if (!project) throw new Error('pubsubSink requires projectId or FACTORY_GCP_PROJECT when topic is not projects/<p>/topics/<t>');
    return `projects/${project}/topics/${topic}`;
  };

  return {
    name: `pubsub:${topic}`,
    async send(events) {
      if (!events.length) return;
      const fullTopic = resolveTopicPath();
      const token = await tokenFn();
      return sendGroups(events, 100, async (group) => {
        const messages = group.map((e) => ({
          data: Buffer.from(JSON.stringify(e), 'utf8').toString('base64'),
          attributes: {
            source: 'agent-factory',
            detailType: `factory.${e.kind}`,
            agentId: e.agentId,
          },
        }));
        const res = await fetchFn(`${endpoint}/v1/${fullTopic}:publish`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ messages }),
        });
        if (!res.ok) {
          throw new Error(`Pub/Sub publish failed (${res.status})`);
        }
      });
    },
  };
}

export function busSinkFromEnv(env: NodeJS.ProcessEnv = process.env, cli?: AwsCli): BusSink | undefined {
  const spec = env.FACTORY_EVENT_BUS;
  if (!spec) return undefined;
  if (spec.startsWith('eventbridge:')) return eventBridgeSink(spec.slice('eventbridge:'.length), cli);
  if (spec.startsWith('pubsub:')) {
    return pubsubSink(spec.slice('pubsub:'.length), {
      projectId: env.FACTORY_GCP_PROJECT ?? env.FACTORY_SECRETS_GCP_PROJECT,
    });
  }
  if (spec.startsWith('file://')) return fileSink(spec.slice('file://'.length));
  throw new Error(`FACTORY_EVENT_BUS must be eventbridge:<bus>, pubsub:<topic> or file://<path>, got ${spec}`);
}

export type BusOptions = {
  flushMs?: number;
  /** How often one event is offered before it is dropped (default 12, about 20 minutes with the waits below). */
  maxAttempts?: number;
  /** Told how many events were dropped, for a metric. */
  onDropped?: (count: number) => void;
  now?: () => number;
};

export type Bus = {
  /** Ship what is due. One at a time: a call during a flush waits for it. */
  flush(): Promise<void>;
  /** Stop listening and forget what is waiting. */
  stop(): void;
  /** Stop listening and offer everything waiting once more, for at most `ms`. For a normal shutdown. */
  close(ms?: number): Promise<void>;
};

const MAX_WAITING = 10_000;
/** The first retry goes with the next flush; after that the wait doubles, up to five minutes. */
const waitMs = (attempts: number) => (attempts <= 1 ? 0 : Math.min(300_000, 1000 * 2 ** (attempts - 2)));

/**
 * Ship bus-worthy events in batches. New events go together; an event the bus did not take is offered again on its own,
 * so it holds up nothing else, and is dropped with a log line after `maxAttempts`.
 */
export function attachBus(hub: EventHub, sink: BusSink, options: number | BusOptions = {}): Bus {
  const { flushMs = 1000, maxAttempts = 12, onDropped, now = Date.now } = typeof options === 'number' ? { flushMs: options } : options;
  type Waiting = { event: FactoryEvent; attempts: number; due: number };
  let waiting: Waiting[] = [];
  let running: Promise<void> | undefined;

  const drop = (gone: Waiting[], why: string) => {
    if (!gone.length) return;
    console.error(`[events] ${sink.name}: dropped ${gone.length} event(s) ${why}: ${[...new Set(gone.map((w) => (w.event.kind === 'run' ? `run ${w.event.run.state}` : w.event.kind)))].join(', ')}`);
    onDropped?.(gone.length);
  };
  const bound = () => drop(waiting.splice(0, Math.max(0, waiting.length - MAX_WAITING)), 'because too many were waiting');

  const off = hub.subscribe((e) => {
    if (!isBusWorthy(e)) return;
    waiting.push({ event: e, attempts: 0, due: 0 });
    bound();
  });

  const offer = async (group: Waiting[]): Promise<boolean> => {
    let refused: ReadonlySet<FactoryEvent>;
    let reached = true;
    try {
      refused = new Set((await sink.send(group.map((w) => w.event))) ?? []);
    } catch (err) {
      reached = false;
      refused = new Set(group.map((w) => w.event));
      console.error(`[events] ${sink.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const again = group.filter((w) => refused.has(w.event));
    for (const w of again) {
      w.attempts += 1;
      w.due = now() + waitMs(w.attempts);
    }
    drop(again.filter((w) => w.attempts >= maxAttempts), `after ${maxAttempts} attempts`);
    waiting = [...again.filter((w) => w.attempts < maxAttempts), ...waiting];
    bound();
    return reached;
  };

  const ship = async (everything: boolean): Promise<void> => {
    const at = now();
    const due = waiting.filter((w) => everything || w.due <= at);
    const dueNow = new Set(due);
    waiting = waiting.filter((w) => !dueNow.has(w));
    const fresh = due.filter((w) => w.attempts === 0);
    const retries = due.filter((w) => w.attempts > 0);
    if (fresh.length) await offer(fresh);
    let unreached = 0;
    while (retries.length) {
      // The bus is away, not refusing one event: leave the rest for the next flush.
      if (unreached === 3) {
        waiting = [...retries, ...waiting];
        break;
      }
      unreached = (await offer([retries.shift()!])) ? 0 : unreached + 1;
    }
  };

  const flush = (everything = false): Promise<void> => {
    if (running) return everything ? running.then(() => flush(true)) : running;
    if (!waiting.length) return Promise.resolve();
    running = ship(everything).finally(() => (running = undefined));
    return running;
  };
  const timer = setInterval(() => void flush(), flushMs);
  timer.unref();
  const stop = () => {
    clearInterval(timer);
    off();
  };
  return {
    flush: () => flush(),
    stop,
    async close(ms = 5000) {
      stop();
      let limit: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([flush(true), new Promise<void>((r) => (limit = setTimeout(r, ms)))]);
      clearTimeout(limit);
      drop(waiting.splice(0), 'at shutdown');
    },
  };
}
