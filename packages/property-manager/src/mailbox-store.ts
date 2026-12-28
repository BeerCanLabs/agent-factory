/**
 * AM7: the messages the factory has accepted for an agent and the agent has not confirmed, so a control-plane restart
 * loses none. Private content, kept as the run store keeps a run's input: one JSON document, on the control plane's own
 * disk, readable by its user alone, replaced atomically.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { boxKey } from './lanes.js';

export type StoredMessage = {
  id: string;
  timestamp: string;
  payload: unknown;
  /** Set when a run was handed the message. It stays until that run asks for its next one. */
  handedTo?: string;
  /** How many runs were handed it. */
  tries?: number;
};
/** `seen`: ids of the latest messages accepted, so one the ingress sends again after a restart is still taken once. */
export type StoredMailbox = { agentId: string; /** RT9: the lane and team, for an agent that runs jobs side by side. */ lane?: string; teamId?: string; messages: StoredMessage[]; seen: string[] };

export type MailboxStore = {
  load(): StoredMailbox[];
  save(box: StoredMailbox): void;
  /** `key`: the agent's id, or `boxKey` of one lane. */
  remove(key: string): void;
};

export class FileMailboxStore implements MailboxStore {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  /** An agent id is not a file name: it may hold any character. */
  private path(key: string): string {
    return join(this.dir, `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`);
  }

  load(): StoredMailbox[] {
    const out: StoredMailbox[] = [];
    for (const name of readdirSync(this.dir).sort()) {
      if (!name.endsWith('.json')) continue;
      try {
        const box = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as StoredMailbox;
        if (typeof box.agentId === 'string' && Array.isArray(box.messages)) out.push({ ...box, seen: Array.isArray(box.seen) ? box.seen : [] });
      } catch (err) {
        // One unreadable file must not stop the factory from starting, nor be thrown away.
        console.error(`[mailbox] ${name} could not be read and is left as it is: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out;
  }

  save(box: StoredMailbox): void {
    const path = this.path(boxKey(box));
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(box), { mode: 0o600 });
    renameSync(tmp, path);
  }

  remove(key: string): void {
    rmSync(this.path(key), { force: true });
  }
}
