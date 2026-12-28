import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { LedgerFencedError } from './fenced.js';

/**
 * State files that cannot destroy themselves (DESIGN_AUTHORITY.md R2). A file is replaced whole, never in place, and the
 * copy it replaced is kept beside it as `<file>.prev`. A file that cannot be read is left where it is, the previous copy
 * is used, and nothing is written over it until a person has repaired or removed it and restarted the factory.
 */
export type AtomicWriteOptions = {
  /** Keep the content being replaced as `<file>.prev`. */
  keepPrevious?: boolean;
  /** Flush to disk before the new file takes the old one's place (default true). */
  sync?: boolean;
  /** Permission bits of the new file. */
  mode?: number;
};

/** LG1: whether this process may still write. Set where another instance can take over while this one runs. */
let mayWrite: (() => boolean) | undefined;
/** LG1: documents read over another way since this process became the writer, by path; see `answerStateFilesFrom`. */
let copies: Map<string, string> | undefined;

/** From here every state file is written only while `check` says this process is the writer. */
export function fenceStateFiles(check: (() => boolean) | undefined): void {
  mayWrite = check;
}

/**
 * Answer reads of these files from memory until called again without any. For a start, whose disk is slow and whose
 * copies are known to be current; a file written or removed meanwhile is read from disk again.
 */
export function answerStateFilesFrom(documents?: Map<string, string>): void {
  copies = documents;
}

const exists = (path: string) => copies?.has(path) || existsSync(path);

/** Throws when another instance is the writer now. For a store that changes files another way than below. */
export function assertStateWriter(): void {
  if (mayWrite && !mayWrite()) throw new LedgerFencedError();
}

/** Before a change to `path`: refused unless this process is the writer, and what was held of it is forgotten. */
function changing(path: string): void {
  assertStateWriter();
  copies?.delete(path);
  copies?.delete(`${path}.prev`);
}

function replace(path: string, text: string | Buffer, sync: boolean, mode?: number, once = false): void {
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    const fd = openSync(tmp, 'wx', mode);
    try {
      writeFileSync(fd, text);
      if (sync) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // A link fails when the name is taken; a rename would take its place.
    if (once) {
      linkSync(tmp, path);
      rmSync(tmp, { force: true });
    } else renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Replace `path` with `text`, creating its directory. A process killed at any point leaves the old file or the new one. */
export function writeFileAtomic(path: string, text: string, { keepPrevious = false, sync = true, mode }: AtomicWriteOptions = {}): void {
  changing(path);
  mkdirSync(dirname(path), { recursive: true });
  if (keepPrevious && existsSync(path)) replace(`${path}.prev`, readFileSync(path), sync, mode);
  replace(path, text, sync, mode);
}

/** Write a document that is never replaced: complete, or not there at all. Throws `EEXIST` when `path` exists. */
export function writeFileOnce(path: string, text: string, { sync = true, mode }: Omit<AtomicWriteOptions, 'keepPrevious'> = {}): void {
  changing(path);
  mkdirSync(dirname(path), { recursive: true });
  replace(path, text, sync, mode, true);
}

/** The documents in a directory listing, one whose replacement was interrupted included. */
export function stateFileNames(names: readonly string[]): string[] {
  return [...new Set(names.map((n) => n.replace(/\.json\.prev$/, '.json')))].filter((n) => n.endsWith('.json'));
}

export class StateFileDamagedError extends Error {
  readonly code = 'state_file_damaged';
  constructor(readonly path: string, readonly detail: string) {
    super(`${path} cannot be read (${detail}); it was kept and changes are refused until it is repaired or removed and the factory restarted`);
  }
}

export type StateFileOptions<T> = {
  /** Turns the file's JSON into the value; throws when it is not one. */
  parse?: (raw: unknown) => T;
  sync?: boolean;
  /** Permission bits of the file. */
  mode?: number;
  /** Where damage is reported (default: the error log). */
  report?: (message: string) => void;
};

/** One JSON document on disk, read once and then written whole. */
export class StateFile<T> {
  private problem?: string;

  constructor(
    readonly path: string,
    private readonly opts: StateFileOptions<T> = {},
  ) {}

  /** Why changes are refused, once `read` has found the file damaged. */
  get damaged(): string | undefined {
    return this.problem;
  }

  /** The stored value; the previous copy when the file is damaged; undefined when there is neither. */
  read(): T | undefined {
    this.problem = undefined;
    if (!exists(this.path)) {
      // Not every disk replaces a file in one step: gone with its previous copy still there is an interrupted write.
      if (!exists(`${this.path}.prev`)) return undefined;
      (this.opts.report ?? ((m: string) => console.error(m)))(`[state] ${this.path} is missing; using the previous copy (remove ${this.path}.prev too if it was removed on purpose)`);
      try {
        return this.load(`${this.path}.prev`);
      } catch (err) {
        this.problem = `it is missing, and its previous copy: ${err instanceof Error ? err.message : String(err)}`;
        return undefined;
      }
    }
    try {
      return this.load(this.path);
    } catch (err) {
      this.problem = err instanceof Error ? err.message : String(err);
    }
    const report = this.opts.report ?? ((m: string) => console.error(m));
    let previous: T | undefined;
    let using = 'there is no readable previous copy';
    try {
      previous = this.load(`${this.path}.prev`);
      using = 'using the previous copy';
    } catch {}
    report(`[state] ${this.path} cannot be read (${this.problem}); it was kept, ${using}, and changes to it are refused until it is repaired`);
    return previous;
  }

  /** Throws StateFileDamagedError when changes are refused. For a store that changes what it holds before it writes. */
  assertWritable(): void {
    if (this.problem !== undefined) throw new StateFileDamagedError(this.path, this.problem);
  }

  /** Throws StateFileDamagedError, writing nothing, when the file on disk is damaged. */
  write(value: T): void {
    this.assertWritable();
    writeFileAtomic(this.path, JSON.stringify(value, null, 2), { keepPrevious: true, sync: this.opts.sync, mode: this.opts.mode });
  }

  /** Removes the document and its previous copy. A damaged document is kept aside as `<file>.damaged`. */
  remove(): void {
    changing(this.path);
    // The previous copy first: left alone, it would bring the record back.
    rmSync(`${this.path}.prev`, { force: true });
    if (this.problem !== undefined && existsSync(this.path)) renameSync(this.path, `${this.path}.damaged`);
    else rmSync(this.path, { force: true });
    this.problem = undefined;
  }

  private load(path: string): T {
    const raw: unknown = JSON.parse(copies?.get(path) ?? readFileSync(path, 'utf8'));
    return this.opts.parse ? this.opts.parse(raw) : (raw as T);
  }
}

/** One document per record in one directory (`<dir>/<name>.json`). A damaged record does not stop the others. */
export class StateDir<T> {
  private readonly bad = new Map<string, StateFile<T>>();

  constructor(
    readonly dir: string,
    private readonly opts: Omit<StateFileOptions<T>, 'parse'> & { parse?: (raw: unknown, name: string) => T } = {},
  ) {}

  /** Every record that can be read, by name; a damaged one has its previous copy, or is missing when there is none. */
  load(): Map<string, T> {
    this.bad.clear();
    const out = new Map<string, T>();
    if (!existsSync(this.dir)) return out;
    for (const f of stateFileNames(readdirSync(this.dir)).sort()) {
      const name = f.slice(0, -'.json'.length);
      const file = this.file(name);
      const value = file.read();
      if (file.damaged !== undefined) this.bad.set(name, file);
      if (value !== undefined) out.set(name, value);
    }
    return out;
  }

  /** The records whose changes are refused. */
  damaged(): string[] {
    return [...this.bad.keys()];
  }

  isDamaged(name: string): boolean {
    return this.bad.has(name);
  }

  assertWritable(name: string): void {
    this.bad.get(name)?.assertWritable();
  }

  /** Throws StateFileDamagedError, writing nothing, when the record on disk is damaged. */
  write(name: string, value: T): void {
    (this.bad.get(name) ?? this.file(name)).write(value);
  }

  /** Removes the record and its previous copy; a damaged one is kept aside. */
  remove(name: string): void {
    (this.bad.get(name) ?? this.file(name)).remove();
    this.bad.delete(name);
  }

  private file(name: string): StateFile<T> {
    const { parse, ...opts } = this.opts;
    return new StateFile<T>(join(this.dir, `${name}.json`), { ...opts, ...(parse ? { parse: (raw) => parse(raw, name) } : {}) });
  }
}
