/**
 * GAP-572: what the factory knows about a repo it was asked to create. Written before the create call, so that a repo
 * whose answer was lost can be told from one somebody else made. One state file (R2) for each repo name, kept for good.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { StateFile } from '@beercanlabs/factory-ledger';
import type { FactoryState } from './app.js';

/** One create call whose outcome is not known: who asked, and GitHub's own time just before it. */
type Attempt = { actor: string; login: string; at: number };
/** One request for this name, known by its topics. `id` is the repo GitHub answered with. */
type Asked = { topics: string[]; id?: number; attempts: Attempt[] };
type Stored = { repo: string; asked: Asked[] };

export class RepoRecord {
  private readonly file: StateFile<Stored>;
  private readonly stored: Stored;
  private readonly own: Asked;

  constructor(state: FactoryState, repo: string, topics: string[]) {
    const name = repo.toLowerCase();
    this.file = new StateFile<Stored>(join(state.githubReposDir!, `${createHash('sha256').update(name).digest('hex')}.json`), {
      parse: (raw) => {
        if (!raw || typeof raw !== 'object' || !Array.isArray((raw as Stored).asked)) throw new Error('not a repo record');
        return raw as Stored;
      },
    });
    this.stored = this.file.read() ?? { repo: name, asked: [] };
    const sorted = [...topics].sort();
    const own = this.stored.asked.find((a) => a.topics.join() === sorted.join());
    this.own = own ?? { topics: sorted, attempts: [] };
    if (!own) this.stored.asked.push(this.own);
  }

  /** The repo this request created. */
  is(id: number): boolean {
    return this.own.id === id;
  }

  /** Before the create call. */
  asking(attempt: Attempt): void {
    this.own.attempts.push(attempt);
    this.write();
  }

  /** GitHub said that this call created nothing. */
  refused(attempt: Attempt): void {
    this.own.attempts = this.own.attempts.filter((a) => a !== attempt);
    this.write();
  }

  created(id: number): void {
    Object.assign(this.own, { id, attempts: [] });
    this.write();
  }

  /** Whether a repo made at that time can be what a lost answer was about, for this person and for no other request. */
  mayBeLost(id: number, createdAt: number, actor: string, login: string): boolean {
    return this.own.attempts.some((a) => a.actor === actor && a.login === login && a.at <= createdAt) && !this.stored.asked.some((a) => a !== this.own && (a.id === id || a.attempts.length > 0));
  }

  private write(): void {
    this.file.write({ ...this.stored, asked: this.stored.asked.filter((a) => a.id !== undefined || a.attempts.length > 0) });
  }
}
