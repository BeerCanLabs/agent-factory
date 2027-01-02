/**
 * A mind's copy in the store, and the only way it is read and written (§6.6 AM3, AM6).
 *
 * The store holds one archive of the whole notebook folder, `volumes/.mind/snapshot.tgz`. A save replaces it only if it is
 * still the version this run loaded. If another run saved in between, both copies are kept: the other run's stays current,
 * and this run's goes to `volumes/.mind/conflicts/`. SQLite makes the copy of each database (its backup call), so a copy
 * is consistent while the agent writes. The factory copies the notebook; it does not read what is in it.
 *
 * The older format is one object per file. A mind without an archive is read from it, and its first save makes the archive.
 * The older objects are left as they were: they are the original, and nothing reads or writes them again. Everything of
 * this format is under `volumes/`.
 *
 * A copy that lost is not left behind (RT9): the next run finds it in `.mind-merge/<name>/`, and the agent, not the factory,
 * brings it together with its notebook and removes that folder. The save that follows records the copy as brought together.
 * The copy itself stays in the store.
 *
 * Closed volumes (AM3) are their own objects, saved before the notebook that no longer holds their turns.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as sqlite from 'node:sqlite';
import { pack, safeName, unpack, type Source } from './archive.js';
import type { MindStore } from './index.js';
import { MIND_MERGE_DIR, VOLUMES_DIR, VOLUME_REQUESTS_DIR, isVolumeName } from './notebook.js';
import { VersionConflictError, openObjects, type ObjectStore } from './objects.js';

const OWN = `${VOLUMES_DIR}/.mind`;
export const SNAPSHOT_KEY = `${OWN}/snapshot.tgz`;
export const CONFLICTS_PREFIX = `${OWN}/conflicts/`;
const META = '.mind-save.json';
/** The files SQLite keeps beside a database for writes not yet in it. A copy made by SQLite needs none of them. */
const SIDECARS = ['-wal', '-shm', '-journal'] as const;
const PARALLEL = 8;

/** `merged`: the copies that lost and are in this notebook, with the version of each that is. */
type Meta = { format: 1; saveId: string; runId?: string; savedAt: string; merged?: Record<string, string> };
/** Copies given to one run to bring together; the rest wait for the next. */
const MERGES_AT_ONCE = 50;

export type SaveOutcome = 'unchanged' | 'saved' | 'conflict';
/** `dropOnConflict`: the caller will load again and redo its change, so its copy need not be kept. */
export type MindOptions = {
  runId?: string;
  objects?: ObjectStore;
  dropOnConflict?: boolean;
  /** The agent runs in this folder, so copies that lost to another save are put there for it to bring together. */
  giveMerges?: boolean;
};

const notebookFile = (key: string) => key !== META && !key.startsWith(`${VOLUMES_DIR}/`) && !key.startsWith(`${VOLUME_REQUESTS_DIR}/`) && !key.startsWith(`${MIND_MERGE_DIR}/`);

async function each<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  const left = [...items];
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, left.length) }, async () => {
      for (let item = left.shift(); item !== undefined; item = left.shift()) await run(item);
    }),
  );
}

const gone = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

/** Every file under `dir`, by relative path, with what says it changed. Temporary folders of a read are not part of it. */
async function walk(dir: string, rel = ''): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const e of await readdir(join(dir, rel), { withFileTypes: true }).catch((err) => (gone(err) ? [] : Promise.reject(err)))) {
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (!rel && (e.name === VOLUME_REQUESTS_DIR || e.name === MIND_MERGE_DIR || e.name.startsWith('.pull-'))) continue;
    if (path === OWN) continue;
    if (e.isDirectory()) for (const [k, v] of await walk(dir, path)) out.set(k, v);
    else if (e.isFile()) {
      const s = await stat(join(dir, path), { bigint: true }).catch((err) => (gone(err) ? undefined : Promise.reject(err)));
      if (s) out.set(path, `${s.ino}:${s.size}:${s.mtimeNs}`);
    }
  }
  return out;
}

/** Every SQLite database starts with this. */
const HEADER = Buffer.from('SQLite format 3\0', 'latin1');

async function isDatabase(file: string): Promise<boolean> {
  const f = await open(file, 'r').catch((err) => (gone(err) ? undefined : Promise.reject(err)));
  if (!f) return false;
  try {
    const { bytesRead, buffer } = await f.read(Buffer.alloc(16), 0, 16, 0);
    return bytesRead === 16 && buffer.equals(HEADER);
  } finally {
    await f.close();
  }
}

/** SQLite's own answer that the file is no database it can read: damaged, or only looking like one. */
const UNREADABLE = new Set([11, 26]);

/**
 * A database copied by SQLite itself, whatever is being written to it. False when it is not one SQLite can read: its files
 * are then kept as they are. Any other failure (a full disk, a lock) is thrown: saving the raw files instead could store a
 * torn copy over a good one.
 */
async function databaseCopy(file: string, to: string): Promise<boolean> {
  let db: sqlite.DatabaseSync | undefined;
  try {
    db = new sqlite.DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    // All pages in one step: a copy in several steps starts again each time the agent writes.
    await sqlite.backup(db, to, { rate: -1 });
    return true;
  } catch (err) {
    await rm(to, { force: true });
    if (!UNREADABLE.has(((err as { errcode?: number }).errcode ?? 0) & 0xff)) throw new Error(`SQLite could not copy ${file.split('/').pop()} (busy, or no room): ${err instanceof Error ? err.message : String(err)}`);
    console.error(`[mind] ${file.split('/').pop()}: SQLite cannot read it, saving its files as they are`);
    return false;
  } finally {
    db?.close();
  }
}

export class Mind {
  private readonly objects: ObjectStore;
  /** The snapshot this run's memory comes from: what a save replaces. Null: there was none. */
  private version: string | null = null;
  private loaded = false;
  private readonly volumes = new Map<string, { seen: string; version?: string }>();
  private readonly attempted = new Set<string>();
  private seen = '';
  private content = '';
  private turn: Promise<unknown> = Promise.resolve();
  private merged: Record<string, string> = {};
  /** Even a copy that added nothing is recorded by a save. */
  private mergedUnsaved = false;
  /** Copies given to the agent, by the folder each is in. */
  private readonly given = new Map<string, { key: string; version: string }>();
  /** Set once another run has saved over the copy this one loaded. */
  conflict: { key: string } | undefined;

  constructor(
    store: MindStore,
    prefix: string,
    private readonly dir: string,
    private readonly opts: MindOptions = {},
  ) {
    this.objects = opts.objects ?? openObjects(store, prefix);
  }

  /** Reads the whole mind into the folder. Throws, leaving the folder as it was, when it cannot be read completely (AM3). */
  async load(signal?: AbortSignal): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const listing = await this.objects.list('', signal);
    let found = false;
    await this.place(async (put) => {
      if (listing.has(SNAPSHOT_KEY)) {
        const got = await this.objects.get(SNAPSHOT_KEY, signal);
        const all = await unpack(got.body);
        const meta = JSON.parse(all.find((e) => e.name === META)?.body.toString('utf8') ?? 'null') as Meta | null;
        if (meta?.format !== 1) throw new Error('mind archive is of a format this version cannot read');
        this.version = got.version;
        this.merged = meta.merged ?? {};
        for (const e of all) if (e.name !== META) await put(e.name, e.body);
        return;
      }
      const older = [...listing.keys()].filter(notebookFile);
      found = older.length > 0;
      await each(older, async (key) => {
        if (!safeName(key)) throw new Error(`mind holds a file name it should not: ${JSON.stringify(key)}`);
        await put(key, (await this.objects.get(key, signal)).body);
      });
    });
    for (const key of listing.keys()) if (key.startsWith(`${VOLUMES_DIR}/`) && !key.startsWith(`${OWN}/`)) this.volumes.set(key, { seen: '' });
    // Only what changes from here needs a save, but a mind in the older format gets its archive from the first one, whatever changes.
    if (!found) this.seen = await this.fingerprint();
    if (this.opts.giveMerges) await this.giveMerges(listing, signal);
    this.loaded = true;
  }

  /** RT9: a copy that cannot be read stays in the store and is offered to the next run: it never stops this one. */
  private async giveMerges(listing: Map<string, string>, signal?: AbortSignal): Promise<void> {
    await rm(join(this.dir, MIND_MERGE_DIR), { recursive: true, force: true });
    this.given.clear();
    const waiting = [...listing]
      .filter(([key, version]) => key.startsWith(CONFLICTS_PREFIX) && /^[A-Za-z0-9][A-Za-z0-9._-]*\.tgz$/.test(key.slice(CONFLICTS_PREFIX.length)) && this.merged[key] !== version)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    if (waiting.length > MERGES_AT_ONCE) console.error(`[mind] ${waiting.length} copies wait to be brought together: the oldest ${MERGES_AT_ONCE} now`);
    for (const [key, version] of waiting.slice(0, MERGES_AT_ONCE)) {
      const name = key.slice(CONFLICTS_PREFIX.length, -'.tgz'.length);
      const to = join(this.dir, MIND_MERGE_DIR, name);
      try {
        const all = await unpack((await this.objects.get(key, signal)).body);
        await mkdir(to, { recursive: true });
        for (const e of all) {
          if (e.name === META) continue;
          await mkdir(dirname(join(to, e.name)), { recursive: true });
          await writeFile(join(to, e.name), e.body);
        }
        this.given.set(name, { key, version });
      } catch (err) {
        await rm(to, { recursive: true, force: true });
        console.error(`[mind] a copy kept beside this memory could not be read, it is kept: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** The copies the agent is done with. Asked before the notebook is copied, so what is saved holds them. */
  private async takeMerged(): Promise<void> {
    for (const [name, { key, version }] of this.given) {
      if (await stat(join(this.dir, MIND_MERGE_DIR, name)).then(() => true, (err) => (gone(err) ? false : Promise.reject(err)))) continue;
      this.merged[key] = version;
      this.given.delete(name);
      this.mergedUnsaved = true;
    }
  }

  /** Saves the folder if anything in it changed. A run that lost to another keeps saving, to its own copy beside the current one. */
  save(opts: { signal?: AbortSignal } = {}): Promise<SaveOutcome> {
    // One at a time, even when a caller stopped waiting for the one before.
    const mine = this.turn.then(() => this.saveNow(opts));
    this.turn = mine.catch(() => undefined);
    return mine;
  }

  private async saveNow({ signal }: { signal?: AbortSignal }): Promise<SaveOutcome> {
    if (!this.loaded) throw new Error('mind was not read: nothing may be written (AM3)');
    signal?.throwIfAborted();
    const seen = await this.fingerprint();
    let outcome: SaveOutcome = 'unchanged';
    await this.takeMerged();
    if (seen !== this.seen || this.mergedUnsaved) {
      const scratch = mkdtempSync(join(tmpdir(), 'mind-save-'));
      try {
        const all = await walk(this.dir);
        await this.saveVolumes(all, scratch, signal);
        outcome = await this.replace(this.copies([...all.keys()].filter(notebookFile), scratch), signal);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
      this.seen = seen;
      this.mergedUnsaved = false;
    }
    return outcome;
  }

  /** AM3: fetch one closed volume from cold storage into `volumes/<name>/`. */
  async fetchVolume(name: string, signal?: AbortSignal): Promise<void> {
    if (!isVolumeName(name)) throw new Error(`invalid volume name: ${name}`);
    const keys = [...(await this.objects.list(`${VOLUMES_DIR}/${name}/`, signal)).keys()].filter(safeName);
    if (!keys.length) throw new Error(`no volume ${name}`);
    try {
      await each(keys, async (key) => {
        const { body } = await this.objects.get(key, signal);
        const to = join(this.dir, ...key.split('/'));
        await mkdir(dirname(to), { recursive: true });
        await writeFile(to, body);
      });
    } catch (err) {
      await rm(join(this.dir, VOLUMES_DIR, name), { recursive: true, force: true }); // never half a volume
      throw err;
    }
    const now = await walk(this.dir, `${VOLUMES_DIR}/${name}`);
    for (const key of keys) this.volumes.set(key, { seen: now.get(key) ?? '' });
  }

  private label(what: string): string {
    return `${new Date().toISOString().replace(/[:.]/g, '-')}-${what.replace(/[^A-Za-z0-9._-]/g, '_')}.tgz`;
  }

  /** What says something in the folder changed. SQLite's shared-memory file changes when a database is only read. */
  private async fingerprint(): Promise<string> {
    return [...(await walk(this.dir))].filter(([k]) => !k.endsWith('-shm')).map(([k, v]) => `${k}\0${v}`).sort().join('\n');
  }

  /** `fill` writes every file beside the notebook (the same file system); then, and only then, they are moved into place. */
  private async place(fill: (put: (name: string, body: Buffer) => Promise<void>) => Promise<void>): Promise<void> {
    const staged = mkdtempSync(join(this.dir, '.pull-'));
    try {
      const names = new Set<string>();
      await fill(async (name, body) => {
        await mkdir(dirname(join(staged, name)), { recursive: true });
        await writeFile(join(staged, name), body);
        names.add(name);
      });
      for (const name of names) {
        // A journal left from an earlier copy would be replayed into this one.
        for (const s of SIDECARS) if (!names.has(name + s)) await rm(join(this.dir, name + s), { force: true });
        await mkdir(dirname(join(this.dir, name)), { recursive: true });
        await rename(join(staged, name), join(this.dir, name));
      }
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  }

  /** The named files, one at a time. A database's copy is on disk only until the next one is asked for. */
  private async *copies(names: string[], scratch: string): AsyncGenerator<Source> {
    const whole = new Set<string>();
    for (const name of [...names].sort()) {
      if (SIDECARS.some((s) => name.endsWith(s) && whole.has(name.slice(0, -s.length)))) continue;
      const file = join(this.dir, name);
      const copy = join(scratch, randomUUID());
      const read = () => readFile(file).catch((err) => (gone(err) ? undefined : Promise.reject(err)));
      let body = (await isDatabase(file)) ? undefined : await read();
      // What was read is looked at too: the agent may have made it a database since the check, and a raw copy may be half
      // written, with a journal that undoes it.
      if (!body || body.subarray(0, HEADER.length).equals(HEADER)) {
        if ((await isDatabase(file)) && (await databaseCopy(file, copy))) {
          whole.add(name);
          yield { name, file: copy };
          await rm(copy, { force: true });
          continue;
        }
        body = await read();
      }
      if (body) yield { name, body };
    }
  }

  private async replace(entries: AsyncIterable<Source>, signal?: AbortSignal): Promise<SaveOutcome> {
    const saveId = randomUUID();
    const meta: Meta = { format: 1, saveId, ...(this.opts.runId ? { runId: this.opts.runId } : {}), savedAt: new Date().toISOString(), ...(Object.keys(this.merged).length ? { merged: { ...this.merged } } : {}) };
    const { archive: body, sum } = await pack(
      (async function* () {
        yield { name: META, body: Buffer.from(JSON.stringify(meta)) };
        yield* entries;
      })(),
      (name) => name !== META,
    );
    if (sum === this.content && !this.mergedUnsaved) return 'unchanged';
    const outcome = await this.send(saveId, body, signal);
    this.content = sum;
    return outcome;
  }

  private async send(saveId: string, body: Buffer, signal?: AbortSignal): Promise<SaveOutcome> {
    if (this.conflict) {
      await this.objects.put(this.conflict.key, body, { signal });
      return 'conflict';
    }
    for (let attempt = 0; ; attempt++) {
      this.attempted.add(saveId);
      try {
        this.version = (await this.objects.put(SNAPSHOT_KEY, body, { ifVersion: this.version, signal })).version;
        return 'saved';
      } catch (err) {
        if (!(err instanceof VersionConflictError)) throw err;
        // The answer to an earlier write of this run can have been lost although the write arrived: that is no conflict.
        const now = await this.current(signal);
        if (now && this.attempted.has(now.saveId) && attempt < 3) {
          this.version = now.version;
          if (now.saveId === saveId) return 'saved';
          continue;
        }
        const key = `${CONFLICTS_PREFIX}${this.label(this.opts.runId ?? 'unknown-run')}`;
        if (this.opts.dropOnConflict) return 'conflict';
        await this.objects.put(key, body, { signal });
        this.conflict = { key };
        console.error('[mind] another run saved this memory after this one loaded it: both copies are kept, the other stays current');
        return 'conflict';
      }
    }
  }

  private async current(signal?: AbortSignal): Promise<{ version: string; saveId: string } | undefined> {
    if (!(await this.objects.list(SNAPSHOT_KEY, signal)).has(SNAPSHOT_KEY)) return undefined;
    const got = await this.objects.get(SNAPSHOT_KEY, signal);
    const meta = (await unpack(got.body)).find((e) => e.name === META);
    return { version: got.version, saveId: meta ? (JSON.parse(meta.body.toString('utf8')) as Meta).saveId : '' };
  }

  private async saveVolumes(all: Map<string, string>, scratch: string, signal?: AbortSignal): Promise<void> {
    for (const [key, seen] of all) {
      if (!key.startsWith(`${VOLUMES_DIR}/`)) continue;
      const known = this.volumes.get(key);
      if (known && (known.seen === seen || known.seen === '')) continue;
      let body: Buffer | undefined;
      for await (const copy of this.copies([key], scratch)) body = 'body' in copy ? copy.body : await readFile(copy.file);
      if (!body) continue;
      try {
        const put = await this.objects.put(key, body, { ifVersion: known?.version ?? null, signal });
        this.volumes.set(key, { seen, version: put.version });
      } catch (err) {
        if (!(err instanceof VersionConflictError)) throw err;
        const theirs = (await this.objects.list(key, signal)).get(key);
        if (theirs !== this.objects.tagOf(body)) await this.objects.put(`${CONFLICTS_PREFIX}${this.opts.runId ?? 'unknown-run'}/${key}`, body, { signal });
        this.volumes.set(key, { seen });
      }
    }
  }

}

/** Reads a mind into `dir`. The result is what later saves go through. */
export async function openMind(store: MindStore, prefix: string, dir: string, opts: MindOptions = {}): Promise<Mind> {
  const mind = new Mind(store, prefix, dir, opts);
  await mind.load();
  return mind;
}

