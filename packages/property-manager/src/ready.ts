/**
 * Containers that wait for work (§6.18 RT7, §6.14 SK4): started ahead of time, so a run begins without a cold start.
 *
 * `warm`: one agent's own container, kept waiting for that agent. `pool`: the shared runtime with nobody's name on it, for
 * any agent that runs on it; its cloud identity opens nothing at all, and what one run needs is given to it with the run.
 *
 * A waiting container has no run, no run token, no memory and no worker, so it calls no model and has nothing to lose. It
 * holds one secret of its own (kept here only as a hash) and asks the control plane for work with it. When a run starts,
 * exactly one waiting container is given that run's environment, and says so before it begins; from then on it is that
 * run's container like any other, and the secret opens nothing. One run each: a new one takes its place.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { StateFile } from '@beercanlabs/factory-ledger';
import type { AgentRecord } from '@beercanlabs/factory-registrar';
import { agentStanding, bindAgentSecrets, hasWorkspace, secretGeneration, START_ALLOWANCE_MS, SYSTEM, type PropertyManagerState } from './lifecycle.js';
import type { Run } from './runs.js';

export type ReadyKind = 'warm' | 'pool';

/**
 * The compute the pool's containers run on, made like a helper's: no secrets, no memory, no agent. An agent id never starts
 * with a hyphen, so no agent shares it, and the name is one that every cloud takes.
 */
export const READY_POOL_COMPUTE = '-ready-pool';

/** SK4: the pool, as the control plane describes it. */
export type ReadyPool = {
  settings(): { enabled: boolean; size: number };
  /** The shared runtime image now in force. */
  image(): string | undefined;
  /** Makes the pool's compute for this image. */
  prepare(image: string): Promise<void>;
  /** What this run needs beside its own environment. Undefined: it is not one the pool may serve, and it starts its own. */
  job(agent: AgentRecord, run: Run, secrets: Record<string, string>): Record<string, string> | undefined;
};

type ReadyContainer = {
  id: string;
  kind: ReadyKind;
  /** The agent it waits for; for the pool, `READY_POOL_COMPUTE`. */
  agentId: string;
  /** SHA-256 of the container's secret. */
  secretHash: string;
  /** What it was started from. A container of an older build is never given a run. */
  build: string;
  startedAt: string;
  /** When it first asked for work. */
  readyAt?: string;
  handle?: string;
};

type Claim = { env: Record<string, string>; settle: (confirmed: boolean) => void };
type Live = { lastSeen: number; claim?: Claim; wake?: () => void };
type Trouble = { failures: number; until: number };

/** Replaced before a run token given to it at the start would have ended (6 h), with time to start the next one first. */
export const READY_REPLACE_MS = 5 * 3_600_000;
export const READY_MAX_MS = 6 * 3_600_000;
/** How long one question for work is held open. The container asks again at once. */
export const READY_HOLD_MS = 25_000;
/** A waiting container that has not asked for this long is gone. */
export const READY_SILENT_MS = 90_000;
/** How long a run waits for a container that was waiting to take it, before it starts its own. */
export const READY_CONFIRM_MS = 10_000;
const BACKOFF_FIRST_MS = 30_000;
const BACKOFF_MAX_MS = 3_600_000;
/** Waiting this long without trouble forgets earlier failures. */
const SETTLED_MS = 10 * 60_000;

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const sameHash = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export type ReadyOptions = {
  /** Where the list is kept, so a restarted control plane knows the containers that are still waiting. */
  file?: string;
  /** False while another control plane is the writer: nothing is started or stopped. */
  active?: () => boolean;
  isDeploying?: (agentId: string) => boolean;
  now?: () => number;
  /** SK4. Unset: there is no pool. */
  pool?: ReadyPool;
  holdMs?: number;
  confirmMs?: number;
};

export type ReadyAnswer = { status: 200; body: { env: Record<string, string> } | { ok: true } } | { status: 204 } | { status: 401 | 410 };

export class ReadyContainers {
  private readonly containers = new Map<string, ReadyContainer>();
  private readonly live = new Map<string, Live>();
  private readonly trouble = new Map<string, Trouble>();
  /** Containers that took a run a moment ago, in case their confirmation is sent again. */
  private readonly taken = new Map<string, { secretHash: string; at: number }>();
  private readonly file?: StateFile<ReadyContainer[]>;
  private readonly now: () => number;
  /** Seconds from asking for a pool container to it being ready, for the latest ones (RT4). */
  private readonly prepared: number[] = [];
  private pass?: Promise<void>;
  private again = false;

  constructor(
    private readonly state: PropertyManagerState,
    private readonly opts: ReadyOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    if (opts.file) {
      this.file = new StateFile(opts.file, { parse: (raw) => (Array.isArray(raw) ? (raw as ReadyContainer[]) : []) });
      // One without a handle was being started when the last process ended: it is refused when it asks, and ends itself.
      for (const c of this.file.read() ?? []) if (c.handle) this.add(c);
    }
  }

  get supported(): boolean {
    return this.state.runtime.readyContainers === true && Boolean(this.state.publicUrl);
  }

  /** What an agent's page shows. */
  status(agentId: string): { waiting: boolean; since?: string; retryAt?: string } {
    const c = [...this.containers.values()].find((x) => x.agentId === agentId && x.readyAt);
    const trouble = this.trouble.get(agentId);
    return { waiting: Boolean(c), ...(c?.readyAt ? { since: c.readyAt } : {}), ...(!c && trouble && trouble.until > this.now() ? { retryAt: new Date(trouble.until).toISOString() } : {}) };
  }

  /** What the pool's settings page shows. */
  poolStatus(): { supported: boolean; waiting: number; starting: number; retryAt?: string; secondsToReady?: number } {
    const mine = this.free('pool');
    const waiting = mine.filter((c) => c.readyAt).length;
    const trouble = this.trouble.get(READY_POOL_COMPUTE);
    const times = [...this.prepared].sort((a, b) => a - b);
    return {
      supported: this.supported && this.opts.pool?.image() !== undefined,
      waiting,
      starting: mine.length - waiting,
      ...(trouble && trouble.until > this.now() ? { retryAt: new Date(trouble.until).toISOString() } : {}),
      ...(times.length ? { secondsToReady: Number(times[Math.floor((times.length - 1) / 2)]!.toFixed(1)) } : {}),
    };
  }

  /** The handles of every waiting container, so nothing takes one for a task without a run. */
  handles(): string[] {
    return [...this.containers.values()].flatMap((c) => (c.handle ? [c.handle] : []));
  }

  // ---- the container's side -----------------------------------------------------------------------------------------

  /** A waiting container asks for work, or (`confirm`) says it has taken what it was given. */
  async ask(id: string, secret: string, confirm: boolean, gone?: AbortSignal): Promise<ReadyAnswer> {
    const hash = sha256(secret);
    const c = this.containers.get(id);
    if (!c) {
      const took = confirm ? this.taken.get(id) : undefined;
      return took && sameHash(took.secretHash, hash) ? { status: 200, body: { ok: true } } : { status: 401 };
    }
    if (!sameHash(c.secretHash, hash)) return { status: 401 };
    const live = this.live.get(id)!;
    live.lastSeen = this.now();
    if (confirm) {
      // Too late: the run has started elsewhere. The container must not begin.
      if (!live.claim) return { status: 410 };
      this.drop(id);
      this.taken.set(id, { secretHash: hash, at: this.now() });
      live.claim.settle(true);
      return { status: 200, body: { ok: true } };
    }
    if (!c.readyAt) {
      c.readyAt = new Date(this.now()).toISOString();
      this.save();
      this.note(c, 'READY_CONTAINER_READY');
      if (c.kind === 'pool') this.prepared.splice(0, this.prepared.length, ...this.prepared.slice(-19), this.age(c) / 1000);
      void this.tick();
    }
    if (!live.claim) {
      await new Promise<void>((resolve) => {
        live.wake?.();
        const t = setTimeout(done, this.opts.holdMs ?? READY_HOLD_MS);
        function done() {
          clearTimeout(t);
          gone?.removeEventListener('abort', done);
          if (live.wake === done) live.wake = undefined;
          resolve();
        }
        live.wake = done;
        gone?.addEventListener('abort', done, { once: true });
      });
      live.lastSeen = this.now();
      if (!this.containers.has(id)) return { status: 401 };
    }
    return live.claim ? { status: 200, body: { env: live.claim.env } } : { status: 204 };
  }

  // ---- the run's side ----------------------------------------------------------------------------------------------

  /** Gives the run to one waiting container. Undefined: there is none for it, and the run starts its own. */
  async take(agent: AgentRecord, run: Run, runEnv: Record<string, string>, secrets: Record<string, string>): Promise<{ handle: string; from: ReadyKind } | undefined> {
    // An activation check has no memory and may run beside the agent's own run.
    if (!this.supported || run.trigger === 'smoke' || agent.ephemeral) return undefined;
    // An agent's own waiting container can open the agent's own memory; a team's run may use only its team's folder.
    let c = run.teamId ? undefined : this.pick('warm', agent.id, this.warmBuild(agent));
    let env = runEnv;
    if (!c) {
      const pool = this.opts.pool;
      const job = pool?.settings().enabled ? pool.job(agent, run, secrets) : undefined;
      if (!job) return undefined;
      env = { ...runEnv, ...job };
      c = this.pick('pool', READY_POOL_COMPUTE, sha256(pool!.image() ?? ''));
    }
    if (!c?.handle) return undefined;
    const live = this.live.get(c.id)!;
    const confirmed = await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => settle(false), this.opts.confirmMs ?? READY_CONFIRM_MS);
      const settle = (ok: boolean) => {
        clearTimeout(t);
        resolve(ok);
      };
      // Set before anything is awaited, so no other run can choose the same container.
      live.claim = { env: { ...env }, settle };
      live.wake?.();
    });
    if (!confirmed) {
      await this.stop(c, 'NO_ANSWER');
      this.failed(c.agentId);
      return undefined;
    }
    this.trouble.delete(c.agentId);
    this.note(c, 'READY_CONTAINER_TAKEN', run);
    void this.tick();
    return { handle: c.handle, from: c.kind };
  }

  private pick(kind: ReadyKind, agentId: string, build: string): ReadyContainer | undefined {
    return this.free(kind)
      .filter((c) => c.agentId === agentId && c.readyAt && c.handle && c.build === build && this.age(c) < READY_MAX_MS && this.heard(c))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  }

  /** Those of one kind that no run has been given. */
  private free(kind: ReadyKind): ReadyContainer[] {
    return [...this.containers.values()].filter((c) => c.kind === kind && !this.live.get(c.id)!.claim);
  }

  // ---- keeping them ready -------------------------------------------------------------------------------------------

  /** Starts, replaces and stops containers until what is waiting is what is wanted. Safe to call at any time. */
  tick(): Promise<void> {
    if (this.pass) {
      this.again = true;
      return this.pass;
    }
    this.pass = (async () => {
      do {
        this.again = false;
        await this.once();
      } while (this.again);
    })()
      .catch((err) => console.error(`[property-manager] waiting containers: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => (this.pass = undefined));
    return this.pass;
  }

  private async once(): Promise<void> {
    if (this.opts.active?.() === false) return;
    for (const [id, t] of this.taken) if (this.now() - t.at > START_ALLOWANCE_MS) this.taken.delete(id);
    await Promise.all([this.keepWarm(), this.keepPool()]);
  }

  /** SK4: as many waiting as the setting says, each replaced before it is too old. */
  private async keepPool(): Promise<void> {
    const { pool } = this.opts;
    const image = this.supported ? pool?.image() : undefined;
    const { enabled, size } = pool?.settings() ?? { enabled: false, size: 0 };
    const want = enabled && image ? size : 0;
    const build = sha256(image ?? '');
    await Promise.all(
      this.free('pool').map(async (c) => {
        if (!want) return this.stop(c, 'TURNED_OFF');
        if (!this.heard(c)) {
          await this.stop(c, c.readyAt ? 'LOST' : 'NEVER_READY');
          this.failed(READY_POOL_COMPUTE);
        } else if (c.build !== build) await this.stop(c, 'NEW_VERSION');
        else if (this.age(c) >= READY_MAX_MS) await this.stop(c, 'REPLACED');
        else if (c.readyAt && this.now() - Date.parse(c.readyAt) > SETTLED_MS) this.trouble.delete(READY_POOL_COMPUTE);
      }),
    );
    if (!want) return;
    const mine = this.free('pool').sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const old = mine.filter((c) => this.age(c) >= READY_REPLACE_MS);
    const fresh = mine.filter((c) => !old.includes(c));
    // An old one goes when a new one is ready in its place.
    const spare = old.length + fresh.filter((c) => c.readyAt).length - want;
    await Promise.all(old.slice(0, Math.max(0, spare)).map((c) => this.stop(c, 'REPLACED')));
    const extra = [...fresh.filter((c) => !c.readyAt), ...fresh.filter((c) => c.readyAt)].slice(0, Math.max(0, fresh.length - want));
    await Promise.all(extra.map((c) => this.stop(c, 'TURNED_OFF')));
    if ((this.trouble.get(READY_POOL_COMPUTE)?.until ?? 0) > this.now() || fresh.length >= want) return;
    try {
      await pool!.prepare(image!);
    } catch (err) {
      console.error(`[property-manager] the ready pool cannot be made: ${err instanceof Error ? err.message : String(err)}`);
      return this.failed(READY_POOL_COMPUTE);
    }
    const agent = { id: READY_POOL_COMPUTE, computeId: READY_POOL_COMPUTE, name: 'Ready pool', provider: 'cloud', artifact: image, createdFrom: 'configuration' } as AgentRecord;
    await Promise.all(Array.from({ length: want - fresh.length }, () => this.launch('pool', agent, build, {})));
  }

  private async keepWarm(): Promise<void> {
    // Containers no longer wanted go first, all at once: a paused agent must not wait for another agent's start.
    const wanted = new Map<string, AgentRecord>();
    const refused = new Map<string, string>();
    for (const agent of this.state.agents.values()) {
      if (!this.state.policies.has(agent.id) || this.state.policies.get(agent.id).alwaysWarm !== true) continue;
      const why = this.refusal(agent);
      if (why) refused.set(agent.id, why);
      else wanted.set(agent.id, agent);
    }
    const free = () => this.free('warm');
    await Promise.all(free().filter((c) => !wanted.has(c.agentId)).map((c) => this.stop(c, refused.get(c.agentId) ?? 'TURNED_OFF')));
    await Promise.all(
      [...wanted.values()].map(async (agent) => {
        const build = this.warmBuild(agent);
        const mine = free().filter((c) => c.agentId === agent.id);
        for (const c of mine) {
          if (!this.heard(c)) {
            await this.stop(c, c.readyAt ? 'LOST' : 'NEVER_READY');
            this.failed(agent.id);
          } else if (c.build !== build) await this.stop(c, 'NEW_VERSION');
          else if (this.age(c) >= READY_MAX_MS) await this.stop(c, 'REPLACED');
          else if (c.readyAt && this.now() - Date.parse(c.readyAt) > SETTLED_MS) this.trouble.delete(agent.id);
        }
        const kept = free().filter((c) => c.agentId === agent.id);
        const fresh = kept.filter((c) => this.age(c) < READY_REPLACE_MS);
        // The next one is ready before the old one goes, so there is no moment without.
        if (fresh.some((c) => c.readyAt)) for (const old of kept) if (!fresh.includes(old)) await this.stop(old, 'REPLACED');
        if (!fresh.length && (this.trouble.get(agent.id)?.until ?? 0) <= this.now()) await this.start(agent, build);
      }),
    );
  }

  /** Why an agent that is set to stay warm has nothing waiting now. */
  private refusal(agent: AgentRecord): string | undefined {
    if (!this.supported) return 'NOT_SUPPORTED';
    if (agent.ephemeral) return 'TURNED_OFF';
    // RT10: its runs need a container with the workspace, which a waiting one does not have.
    if (hasWorkspace(this.state, agent)) return 'HAS_WORKSPACE';
    if (agent.state === 'PAUSED' || agent.state === 'ISOLATED') return agent.state;
    if (!['SLEEPING', 'IDLE', 'WORKING', 'ERROR'].includes(agent.state) || this.opts.isDeploying?.(agent.id)) return 'NOT_RUNNING';
    if (agentStanding(this.state, agent)?.inGoodStanding === false) return 'OUT_OF_BUDGET';
    return undefined;
  }

  /** Changes when the agent's image, its skills or the credentials given to its container do. */
  private warmBuild(agent: AgentRecord): string {
    const names = [...(agent.ungated ?? agent.requires ?? [])].sort();
    return sha256(JSON.stringify([agent.artifact ?? null, agent.deployedCommit ?? null, agent.deployedRuntime ?? null, agent.deployedSkills ?? null, agent.memoryPrefix ?? null, names.map((n) => [n, secretGeneration(this.state, n)])]));
  }

  private async start(agent: AgentRecord, build: string): Promise<void> {
    const bound = await bindAgentSecrets(this.state, agent.ungated ?? agent.requires);
    // The same check a run gets (S1). It is tried again later, like any failed start.
    if (!bound.ok) return this.failed(agent.id);
    await this.launch('warm', agent, build, bound.env);
  }

  private async launch(kind: ReadyKind, agent: AgentRecord, build: string, secrets: Record<string, string>): Promise<void> {
    const secret = randomBytes(32).toString('hex');
    this.state.secretValues.add(secret);
    const c: ReadyContainer = { id: randomBytes(12).toString('hex'), kind, agentId: agent.id, secretHash: sha256(secret), build, startedAt: new Date(this.now()).toISOString() };
    this.add(c);
    try {
      const { handle } = await this.state.runtime.start(agent, secrets, {
        runId: `ready-${c.id}`,
        ready: c.kind,
        abandoned: () => !this.containers.has(c.id),
        // No run token, and no memory until there is a run: also for an image whose start-up program does not know how to wait.
        runEnv: { FACTORY_URL: this.state.publicUrl!, FACTORY_READY_ID: c.id, FACTORY_READY_SECRET: secret, FACTORY_MEMORY: 'false' },
      });
      if (!handle) throw new Error('the runtime gave no handle');
      c.handle = handle;
      // Paused while it was starting.
      if (!this.containers.has(c.id)) return await this.end(c);
      this.save();
      this.note(c, 'READY_CONTAINER_STARTED');
    } catch (err) {
      if (!this.containers.has(c.id)) return;
      this.drop(c.id);
      const message = (err instanceof Error ? err.message : String(err)).split(secret).join('[redacted]');
      console.error(`[property-manager] a waiting container for ${kind === 'pool' ? 'the ready pool' : agent.id} did not start: ${message}`);
      this.note(c, 'READY_CONTAINER_FAILED');
      this.failed(agent.id);
    }
  }

  private async stop(c: ReadyContainer, why: string): Promise<void> {
    if (!this.containers.has(c.id)) return;
    this.drop(c.id);
    this.note(c, `READY_CONTAINER_STOPPED:${why}`);
    // Still being started: `start` stops it when it has a handle.
    if (c.handle) await this.end(c);
  }

  private async end(c: ReadyContainer): Promise<void> {
    const agent = this.state.agents.get(c.agentId) ?? ({ id: c.agentId } as AgentRecord);
    await this.state.runtime.stop(agent, c.handle).catch((err) => console.warn(`[property-manager] could not stop waiting container ${c.id}: ${err instanceof Error ? err.message : String(err)}`));
  }

  private failed(key: string): void {
    const failures = (this.trouble.get(key)?.failures ?? 0) + 1;
    this.trouble.set(key, { failures, until: this.now() + Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** (failures - 1)) });
  }

  private age(c: ReadyContainer): number {
    return this.now() - Date.parse(c.startedAt);
  }

  private heard(c: ReadyContainer): boolean {
    const live = this.live.get(c.id)!;
    return Boolean(live.wake) || this.now() - live.lastSeen < (c.readyAt ? READY_SILENT_MS : START_ALLOWANCE_MS);
  }

  private add(c: ReadyContainer): void {
    this.containers.set(c.id, c);
    this.live.set(c.id, { lastSeen: this.now() });
    this.save();
  }

  private drop(id: string): void {
    this.containers.delete(id);
    const live = this.live.get(id);
    this.live.delete(id);
    live?.wake?.();
    this.save();
  }

  private save(): void {
    try {
      this.file?.write([...this.containers.values()]);
    } catch (err) {
      console.error(`[property-manager] the list of waiting containers was not saved: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private note(c: ReadyContainer, action: string, run?: Run): void {
    this.state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: run?.agentId ?? (c.kind === 'pool' ? 'factory' : c.agentId),
      ...(run ? { runId: run.runId, ...(run.trigger ? { trigger: run.trigger } : {}) } : {}),
      type: 'action',
      action,
      actor: SYSTEM.runtime,
      requestId: `ready:${c.id}`,
    });
  }
}
