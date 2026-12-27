/**
 * A mind's copy in the store, and the only way it is read and written (§6.6 AM3, AM6).
 *
 * The store holds one archive of the whole notebook folder, `volumes/.mind/snapshot.tgz`. A save replaces it only if it is
 * still the version this run loaded. If another run saved in between, both copies are kept: the other run's stays current,
 * and this run's goes to `volumes/.mind/conflicts/`. SQLite makes the copy of each database (its backup call), so a copy
 * is consistent while the agent writes. The factory copies the notebook; it does not read what is in it.
 *
 * The older format is one object per file. It is read once, kept as `volumes/.mind/original.tgz`, and for one release still
 * written after a save, so an agent put back on an earlier image finds its recent memory. An earlier image writes only that
 * format: files it changed are recognised by their tags, and then they are the newer memory. Everything of this format is
 * under `volumes/`, which an earlier image neither reads on a wake nor deletes.
 *
 * Closed volumes (AM3) are their own objects, saved before the notebook that no longer holds their turns.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as sqlite from 'node:sqlite';
import { pack, safeName, unpack, type Entry } from './archive.js';
import type { MindStore } from './index.js';
import { VOLUMES_DIR, VOLUME_REQUESTS_DIR, isVolumeName } from './notebook.js';
import { VersionConflictError, openObjects, type ObjectStore } from './objects.js';

const OWN = `${VOLUMES_DIR}/.mind`;
export const SNAPSHOT_KEY = `${OWN}/snapshot.tgz`;
export const ORIGINAL_KEY = `${OWN}/original.tgz`;
export const CONFLICTS_PREFIX = `${OWN}/conflicts/`;
const FILES_KEY = `${OWN}/files.json`;
const META = '.mind-save.json';
/** The files SQLite keeps beside a database for writes not yet in it. A copy made by SQLite needs none of them. */
const SIDECARS = ['-wal', '-shm', '-journal'] as const;
/** How many earlier tags of a file are remembered as the factory's own. */
const TAGS_KEPT = 20;
const PARALLEL = 8;

/** `files`: tags the factory gave each file of the older format, newest last. */
type Meta = { format: 1; saveId: string; runId?: string; savedAt: string; files: Record<string, string[]> };
type FilesRecord = { files: Record<string, string[]> };

export type SaveOutcome = 'unchanged' | 'saved' | 'conflict';
/** `dropOnConflict`: the caller will load again and redo its change, so its copy need not be kept. */
export type MindOptions = { runId?: string; objects?: ObjectStore; dropOnConflict?: boolean };

const notebookFile = (key: string) => key !== META && !key.startsWith(`${VOLUMES_DIR}/`) && !key.startsWith(`${VOLUME_REQUESTS_DIR}/`);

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
    if (!rel && (e.name === VOLUME_REQUESTS_DIR || e.name.startsWith('.pull-'))) continue;
    if (path === OWN) continue;
    if (e.isDirectory()) for (const [k, v] of await walk(dir, path)) out.set(k, v);
    else if (e.isFile()) {
      const s = await stat(join(dir, path), { bigint: true }).catch((err) => (gone(err) ? undefined : Promise.reject(err)));
      if (s) out.set(path, `${s.ino}:${s.size}:${s.mtimeNs}`);
    }
  }
  return out;
}

async function isDatabase(file: string): Promise<boolean> {
  const f = await open(file, 'r').catch((err) => (gone(err) ? undefined : Promise.reject(err)));
  if (!f) return false;
  try {
    const { bytesRead, buffer } = await f.read(Buffer.alloc(16), 0, 16, 0);
    return bytesRead === 16 && buffer.toString('latin1') === 'SQLite format 3\u0000';
  } finally {
    await f.close();
  }
}

/** A database copied by SQLite itself, whatever is being written to it. Undefined when SQLite cannot copy it. */
async function databaseCopy(file: string, scratch: string): Promise<Buffer | undefined> {
  const to = join(scratch, randomUUID());
  let db: sqlite.DatabaseSync | undefined;
  try {
    db = new sqlite.DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    // All pages in one step: a copy in several steps starts again each time the agent writes.
    await sqlite.backup(db, to, { rate: -1 });
    return await readFile(to);
  } catch (err) {
    console.error(`[mind] ${file.split('/').pop()}: SQLite could not copy it, saving its files as they are: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  } finally {
    db?.close();
    await rm(to, { force: true });
  }
}

export class Mind {
  private readonly objects: ObjectStore;
  /** The snapshot this run's memory comes from: what a save replaces. Null: there was none. */
  private version: string | null = null;
  private loaded = false;
  /** What to keep before this run's first save replaces it. */
  private readonly keep: Array<{ key: string; body: Buffer }> = [];
  private files: Record<string, string[]> = {};
  private filesVersion: string | null = null;
  /** The files of the older format in the store, each with the tag of what is in it. */
  private filesPresent = new Map<string, string>();
  private filesBehind = false;
  private readonly volumes = new Map<string, { seen: string; version?: string }>();
  private readonly attempted = new Set<string>();
  private seen = '';
  private content = '';
  private last: Entry[] = [];
  private turn: Promise<unknown> = Promise.resolve();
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
    const present = new Map([...listing].filter(([k]) => notebookFile(k)));
    this.filesPresent = present;
    let entries: Entry[] | undefined;
    if (listing.has(SNAPSHOT_KEY)) {
      const got = await this.objects.get(SNAPSHOT_KEY, signal);
      const all = await unpack(got.body);
      const meta = JSON.parse(all.find((e) => e.name === META)?.body.toString('utf8') ?? 'null') as Meta | null;
      if (meta?.format !== 1) throw new Error('mind archive is of a format this version cannot read');
      this.version = got.version;
      this.files = meta.files;
      if (listing.has(FILES_KEY)) {
        const rec = await this.objects.get(FILES_KEY, signal);
        this.filesVersion = rec.version;
        this.note((JSON.parse(rec.body.toString('utf8')) as FilesRecord).files);
      }
      const newer = [...present].filter(([k, tag]) => !this.files[k]?.includes(tag)).map(([k]) => k);
      if (!newer.length) entries = all.filter((e) => e.name !== META);
      else {
        console.error(`[mind] an earlier image wrote ${newer.length} file(s) after the last save: using those, and keeping the save beside them`);
        this.keep.push({ key: `${CONFLICTS_PREFIX}${this.label('before-older-image')}`, body: got.body });
      }
    }
    if (!entries) {
      const read: Entry[] = [];
      await each([...present.keys()], async (key) => {
        if (!safeName(key)) throw new Error(`mind holds a file name it should not: ${JSON.stringify(key)}`);
        read.push({ name: key, body: (await this.objects.get(key, signal)).body });
      });
      entries = read.sort((a, b) => (a.name < b.name ? -1 : 1));
      if (entries.length && this.version === null) this.keep.push({ key: ORIGINAL_KEY, body: await pack(entries) });
      this.note(Object.fromEntries([...present].map(([k, tag]) => [k, [tag]])));
    }
    await this.place(entries);
    for (const key of listing.keys()) if (key.startsWith(`${VOLUMES_DIR}/`) && !key.startsWith(`${OWN}/`)) this.volumes.set(key, { seen: '' });
    // Only what changes from here needs a save, but an older mind is converted by the first one whatever changes.
    if (this.version !== null || !entries.length) this.seen = await this.fingerprint();
    this.loaded = true;
  }

  /**
   * Saves the folder if anything in it changed. `files`: also bring the older format up to date. A run that lost to
   * another keeps saving, to its own copy beside the current one.
   */
  save(opts: { files?: boolean; signal?: AbortSignal } = {}): Promise<SaveOutcome> {
    // One at a time, even when a caller stopped waiting for the one before.
    const mine = this.turn.then(() => this.saveNow(opts));
    this.turn = mine.catch(() => undefined);
    return mine;
  }

  private async saveNow(opts: { files?: boolean; signal?: AbortSignal }): Promise<SaveOutcome> {
    if (!this.loaded) throw new Error('mind was not read: nothing may be written (AM3)');
    const { signal } = opts;
    signal?.throwIfAborted();
    const seen = await this.fingerprint();
    let outcome: SaveOutcome = 'unchanged';
    if (seen !== this.seen) {
      const scratch = mkdtempSync(join(tmpdir(), 'mind-save-'));
      try {
        const all = await walk(this.dir);
        await this.saveVolumes(all, scratch, signal);
        const entries = await this.copies([...all.keys()].filter(notebookFile), scratch);
        const hash = createHash('sha256');
        for (const e of entries) hash.update(`${e.name}\0${e.body.length}\0`).update(e.body);
        const content = hash.digest('hex');
        if (content !== this.content) {
          outcome = await this.replace(entries, signal);
          this.content = content;
          this.last = entries;
          this.filesBehind = outcome === 'saved';
        }
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
      this.seen = seen;
    }
    if (opts.files && this.filesBehind && !this.conflict) await this.writeFiles(signal);
    return outcome;
  }

  /** AM3: fetch one closed volume from cold storage into `volumes/<name>/`. */
  async fetchVolume(name: string, signal?: AbortSignal): Promise<void> {
    if (!isVolumeName(name)) throw new Error(`invalid volume name: ${name}`);
    const keys = [...(await this.objects.list(`${VOLUMES_DIR}/${name}/`, signal)).keys()].filter(safeName);
    if (!keys.length) throw new Error(`no volume ${name}`);
    const read: Entry[] = [];
    await each(keys, async (key) => void read.push({ name: key, body: (await this.objects.get(key, signal)).body }));
    for (const e of read) {
      const to = join(this.dir, ...e.name.split('/'));
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, e.body);
    }
    const now = await walk(this.dir, `${VOLUMES_DIR}/${name}`);
    for (const key of keys) this.volumes.set(key, { seen: now.get(key) ?? '' });
  }

  private label(what: string): string {
    return `${new Date().toISOString().replace(/[:.]/g, '-')}-${what.replace(/[^A-Za-z0-9._-]/g, '_')}.tgz`;
  }

  private note(files: Record<string, string[]>): void {
    for (const [key, tags] of Object.entries(files)) this.files[key] = [...(this.files[key] ?? []).filter((t) => !tags.includes(t)), ...tags].slice(-TAGS_KEPT);
  }

  /** What says something in the folder changed. SQLite's shared-memory file changes when a database is only read. */
  private async fingerprint(): Promise<string> {
    return [...(await walk(this.dir))].filter(([k]) => !k.endsWith('-shm')).map(([k, v]) => `${k}\0${v}`).sort().join('\n');
  }

  private async place(entries: Entry[]): Promise<void> {
    // Beside the notebook (the same file system), then moved into place.
    const staged = mkdtempSync(join(this.dir, '.pull-'));
    try {
      const names = new Set(entries.map((e) => e.name));
      for (const e of entries) {
        await mkdir(dirname(join(staged, e.name)), { recursive: true });
        await writeFile(join(staged, e.name), e.body);
      }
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

  private async copies(names: string[], scratch: string): Promise<Entry[]> {
    const out: Entry[] = [];
    const whole = new Set<string>();
    const sorted = [...names].sort();
    for (const name of sorted) {
      if (SIDECARS.some((s) => name.endsWith(s) && whole.has(name.slice(0, -s.length)))) continue;
      const file = join(this.dir, name);
      let body = (await isDatabase(file)) ? await databaseCopy(file, scratch) : undefined;
      if (body) whole.add(name);
      else body = await readFile(file).catch((err) => (gone(err) ? undefined : Promise.reject(err)));
      if (body) out.push({ name, body });
    }
    return out;
  }

  private async replace(entries: Entry[], signal?: AbortSignal): Promise<SaveOutcome> {
    const saveId = randomUUID();
    const meta: Meta = { format: 1, saveId, ...(this.opts.runId ? { runId: this.opts.runId } : {}), savedAt: new Date().toISOString(), files: this.files };
    const body = await pack([{ name: META, body: Buffer.from(JSON.stringify(meta)) }, ...entries]);
    if (this.conflict) {
      await this.objects.put(this.conflict.key, body, { signal });
      return 'conflict';
    }
    for (let k = this.keep[0]; k; k = this.keep[0]) {
      await this.objects.put(k.key, k.body, { ifVersion: null, signal }).catch((err) => {
        if (!(err instanceof VersionConflictError)) throw err; // kept already
      });
      this.keep.shift();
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
      const [entry] = await this.copies([key], scratch);
      if (!entry) continue;
      try {
        const put = await this.objects.put(key, entry.body, { ifVersion: known?.version ?? null, signal });
        this.volumes.set(key, { seen, version: put.version });
      } catch (err) {
        if (!(err instanceof VersionConflictError)) throw err;
        const theirs = (await this.objects.list(key, signal)).get(key);
        if (theirs !== this.objects.tagOf(entry.body)) await this.objects.put(`${CONFLICTS_PREFIX}${this.opts.runId ?? 'unknown-run'}/${key}`, entry.body, { signal });
        this.volumes.set(key, { seen });
      }
    }
  }

  /** The older format, for one release. The tags it is about to write are recorded first, so a cut-off write is known as ours. */
  private async writeFiles(signal?: AbortSignal): Promise<void> {
    const planned = new Map(this.last.map((e) => [e.name, this.objects.tagOf(e.body)]));
    const changed = this.last.filter((e) => this.filesPresent.get(e.name) !== planned.get(e.name));
    const names = new Set(planned.keys());
    const stale = [...this.filesPresent.keys()].filter((k) => !names.has(k) && SIDECARS.some((s) => k.endsWith(s) && names.has(k.slice(0, -s.length))));
    if (changed.length || stale.length) {
      const record = async () => {
        this.filesVersion = (await this.objects.put(FILES_KEY, Buffer.from(JSON.stringify({ files: this.files } satisfies FilesRecord)), { ifVersion: this.filesVersion, signal })).version;
      };
      this.note(Object.fromEntries(changed.map((e) => [e.name, [planned.get(e.name)!]])));
      try {
        await record();
        // A stale journal beside a newer database is corruption, so it leaves first.
        for (const key of stale) {
          await this.objects.delete(key, signal);
          this.filesPresent.delete(key);
        }
        let opaque = false;
        for (const e of changed) {
          const { tag } = await this.objects.put(e.name, e.body, { signal });
          this.filesPresent.set(e.name, planned.get(e.name)!);
          if (tag !== planned.get(e.name)) opaque = true;
          this.note({ [e.name]: [tag] });
        }
        if (opaque) await record();
      } catch (err) {
        if (!(err instanceof VersionConflictError)) throw err;
        // A later run is writing them now. Its files are the newer ones.
        console.error('[mind] a later run keeps the older format up to date');
      }
    }
    this.filesBehind = false;
  }
}

/** Reads a mind into `dir`. The result is what later saves go through. */
export async function openMind(store: MindStore, prefix: string, dir: string, opts: MindOptions = {}): Promise<Mind> {
  const mind = new Mind(store, prefix, dir, opts);
  await mind.load();
  return mind;
}

