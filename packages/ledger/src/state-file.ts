import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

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

function replace(path: string, text: string | Buffer, sync: boolean, mode?: number): void {
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    const fd = openSync(tmp, 'wx', mode);
    try {
      writeFileSync(fd, text);
      if (sync) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Replace `path` with `text`, creating its directory. A process killed at any point leaves the old file or the new one. */
export function writeFileAtomic(path: string, text: string, { keepPrevious = false, sync = true, mode }: AtomicWriteOptions = {}): void {
  mkdirSync(dirname(path), { recursive: true });
  if (keepPrevious && existsSync(path)) replace(`${path}.prev`, readFileSync(path), sync, mode);
  replace(path, text, sync, mode);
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
    if (!existsSync(this.path)) return undefined;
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

  /** Throws StateFileDamagedError, writing nothing, when the file on disk is damaged. */
  write(value: T): void {
    if (this.problem !== undefined) throw new StateFileDamagedError(this.path, this.problem);
    writeFileAtomic(this.path, JSON.stringify(value, null, 2), { keepPrevious: true, sync: this.opts.sync });
  }

  /** Removes the document and its previous copy. A damaged document is kept aside as `<file>.damaged`. */
  remove(): void {
    if (this.problem !== undefined) renameSync(this.path, `${this.path}.damaged`);
    else rmSync(this.path, { force: true });
    rmSync(`${this.path}.prev`, { force: true });
    this.problem = undefined;
  }

  private load(path: string): T {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return this.opts.parse ? this.opts.parse(raw) : (raw as T);
  }
}
