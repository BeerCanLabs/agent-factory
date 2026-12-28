/**
 * AM7: the messages the factory has accepted for an agent and the agent has not confirmed, so a control-plane restart
 * loses none. Private content, kept as the run store keeps a run's input: one JSON document, on the control plane's own
 * disk, readable by its user alone, replaced atomically.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { StateDir } from '@beercanlabs/factory-ledger';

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
export type StoredMailbox = { agentId: string; messages: StoredMessage[]; seen: string[] };

export type MailboxStore = {
  load(): StoredMailbox[];
  save(box: StoredMailbox): void;
  remove(agentId: string): void;
  /** R2: throws when the agent's stored messages cannot be read, so a new one is refused rather than accepted and lost. */
  assertWritable?(agentId: string): void;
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
  private name(agentId: string): string {
    return createHash('sha256').update(agentId).digest('hex').slice(0, 32);
  }

  load(): StoredMailbox[] {
    return [...this.dir.load().values()];
  }

  assertWritable(agentId: string): void {
    this.dir.assertWritable(this.name(agentId));
  }

  save(box: StoredMailbox): void {
    this.dir.write(this.name(box.agentId), box);
  }

  remove(agentId: string): void {
    this.dir.remove(this.name(agentId));
  }
}
