/**
 * GAP-580: the first files of a repo the factory is asked to create. The signed state travels in an address and has no room
 * for them, so they wait on disk between the start and the finish, and the state holds their name and hash.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { StateFile } from '@beercanlabs/factory-ledger';
import type { FactoryState } from './app.js';
import { thrownCause } from './github-app-install.js';

export type RepoFile = { path: string; content: string };
export type KeptFiles = { id: string; sha256: string };

const MAX_FILES = 10;
const MAX_FILE_BYTES = 64 * 1024;
/** Ten full files, with room for how JSON writes them. */
export const MAX_START_BODY = 2 * 1024 * 1024;
/** Nothing else may be written: the product's own settings file and its workflows, by a plain name. */
const PATH = /^(?:sdlc\.yaml|\.github\/workflows\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}\.yml)$/;
/** A state works for ten minutes. */
const KEPT_MS = 11 * 60_000;
/** Starts with files one person may have open. The oldest make room. */
const KEPT_PER_PERSON = 20;

/** The checked files, or what is wrong with them. */
export function parseFiles(v: unknown): RepoFile[] | string {
  if (!Array.isArray(v) || !v.length || v.length > MAX_FILES) return `create.files is 1 to ${MAX_FILES} files`;
  const out: RepoFile[] = [];
  for (const f of v as unknown[]) {
    if (typeof f !== 'object' || f === null || !Object.keys(f).every((k) => k === 'path' || k === 'content')) return 'create.files lists { path, content }';
    const { path, content } = f as Record<string, unknown>;
    if (typeof path !== 'string' || !PATH.test(path)) return 'create.files: path is sdlc.yaml or .github/workflows/<name>.yml, with letters, digits, _ and - in the name';
    if (typeof content !== 'string' || !content || content.includes('\u0000') || Buffer.from(content).toString() !== content) return `create.files: the content of ${path} is text`;
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) return `create.files: ${path} is over ${MAX_FILE_BYTES / 1024} KiB`;
    if (out.some((x) => x.path.toLowerCase() === path.toLowerCase())) return `create.files: ${path} is there twice`;
    out.push({ path, content });
  }
  return out;
}

const dirOf = (state: FactoryState) => join(state.githubReposDir!, 'files');
const fileOf = (state: FactoryState, id: string) => new StateFile<RepoFile[]>(join(dirOf(state), `${id}.json`), { mode: 0o600 });
const hash = (files: RepoFile[]) => createHash('sha256').update(JSON.stringify(files)).digest('hex');

/** Keeps them for one start. Undefined when they could not be written. */
export function keepFiles(state: FactoryState, actor: string, files: RepoFile[]): KeptFiles | undefined {
  const person = createHash('sha256').update(actor).digest('hex').slice(0, 32);
  const id = `${person}-${randomUUID()}`;
  try {
    makeRoom(state, person);
    fileOf(state, id).write(files);
    return { id, sha256: hash(files) };
  } catch (err) {
    console.error(`[github-repo-setup] the files of a request were not kept (${thrownCause(err)})`);
    return undefined;
  }
}

function makeRoom(state: FactoryState, person: string): void {
  let names: string[] = [];
  try {
    names = readdirSync(dirOf(state)).filter((n) => n.endsWith('.json'));
  } catch {
    return; // Nothing was kept yet.
  }
  const kept = names.map((n) => ({ id: n.slice(0, -'.json'.length), at: statSync(join(dirOf(state), n), { throwIfNoEntry: false })?.mtimeMs ?? 0 })).sort((a, b) => b.at - a.at);
  const old = kept.filter((k) => k.at < Date.now() - KEPT_MS);
  const theirs = kept.filter((k) => k.id.startsWith(`${person}-`)).slice(KEPT_PER_PERSON - 1);
  for (const { id } of new Set([...old, ...theirs])) fileOf(state, id).remove();
}

/** What was kept, when it is still there and exactly what was asked. */
export function keptFiles(state: FactoryState, { id, sha256 }: KeptFiles): RepoFile[] | undefined {
  const files = fileOf(state, id).read();
  return files && hash(files) === sha256 ? files : undefined;
}

export function dropFiles(state: FactoryState, { id }: KeptFiles): void {
  try {
    fileOf(state, id).remove();
  } catch (err) {
    console.warn(`[github-repo-setup] the files of a request stay until they are old (${thrownCause(err)})`);
  }
}
