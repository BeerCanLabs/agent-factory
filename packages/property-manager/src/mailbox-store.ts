/**
 * AM7: the messages the factory has accepted for an agent and the agent has not confirmed, so a control-plane restart
 * loses none. Private content, kept as the run store keeps a run's input: one JSON document, on the control plane's own
 * disk, readable by its user alone, replaced atomically.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { StateDir } from '@beercanlabs/factory-ledger';
import { boxKey } from './lanes.js';

export type StoredMessage = {
  id: string;
  timestamp: string;
  payload: unknown;
  /** RT1 (GAP-575): the factory's own news, not a person's message. */
  job?: true;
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
  /** R2: throws when the messages stored under `key` cannot be read, so a new one is refused rather than accepted and lost. */
  assertWritable?(key: string): void;
};

export class FileMailboxStore implements MailboxStore {
  private readonly dir: StateDir<StoredMailbox>;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.dir = new StateDir<StoredMailbox>(dir, {
      mode: 0o600,
      sync: false,
      parse: (raw) => {
        const box = raw as StoredMailbox | null;
        if (typeof box?.agentId !== 'string' || !Array.isArray(box.messages)) throw new Error('not a mailbox');
        return { ...box, seen: Array.isArray(box.seen) ? box.seen : [] };
      },
    });
  }

  /** An agent id is not a file name: it may hold any character. */
  private name(key: string): string {
    return createHash('sha256').update(key).digest('hex').slice(0, 32);
  }

  load(): StoredMailbox[] {
    return [...this.dir.load().values()];
  }

  assertWritable(key: string): void {
    this.dir.assertWritable(this.name(key));
  }

  save(box: StoredMailbox): void {
    this.dir.write(this.name(boxKey(box)), box);
  }

  remove(key: string): void {
    this.dir.remove(this.name(key));
  }
}
