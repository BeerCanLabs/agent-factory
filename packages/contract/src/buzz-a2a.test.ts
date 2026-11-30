import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  A2A_TAG,
  A2A_VERSION,
  DEFAULT_MAX_A2A_HOPS,
  buildA2ATag,
  extractHandleMentions,
  extractThreadRoot,
  isHumanStopCommand,
  parseA2ATag,
} from './buzz-a2a.js';

describe('buzz-a2a contract helpers (TSK-388)', () => {
  it('exports expected constants', () => {
    assert.equal(DEFAULT_MAX_A2A_HOPS, 6);
    assert.equal(A2A_TAG, 'a2a');
    assert.equal(A2A_VERSION, 'v1');
  });

  it('parses and builds v1 A2A tags for human, agent, and system-notice', () => {
    assert.deepEqual(parseA2ATag([['h', 'ops'], ['a2a', 'v1', 'agent', '3', 'TSK-1']]), {
      version: 'v1',
      senderKind: 'agent',
      hop: 3,
      taskRef: 'TSK-1',
    });
    assert.deepEqual(parseA2ATag([['a2a', 'v1', 'human', '0']]), {
      version: 'v1',
      senderKind: 'human',
      hop: 0,
    });
    assert.deepEqual(parseA2ATag([['a2a', 'v1', 'system-notice', 'cap']]), {
      version: 'v1',
      senderKind: 'system-notice',
      hop: 0,
    });
    assert.deepEqual(parseA2ATag([['a2a', 'v1', 'system-notice', '6']]), {
      version: 'v1',
      senderKind: 'system-notice',
      hop: 6,
    });

    assert.deepEqual(buildA2ATag({ version: 'v1', senderKind: 'agent', hop: 2, taskRef: 'issue-9' }), [
      'a2a',
      'v1',
      'agent',
      '2',
      'issue-9',
    ]);
    assert.deepEqual(buildA2ATag({ version: 'v1', senderKind: 'human', hop: 0 }), ['a2a', 'v1', 'human', '0']);
    assert.deepEqual(buildA2ATag({ version: 'v1', senderKind: 'system-notice', hop: 0 }), [
      'a2a',
      'v1',
      'system-notice',
      'cap',
    ]);
    assert.deepEqual(buildA2ATag({ version: 'v1', senderKind: 'system-notice', hop: 6 }), [
      'a2a',
      'v1',
      'system-notice',
      '6',
    ]);
  });

  it('rejects malformed A2A tags and invalid build inputs', () => {
    assert.equal(parseA2ATag([]), undefined);
    assert.equal(parseA2ATag([['a2a', 'v2', 'agent', '1']]), undefined);
    assert.equal(parseA2ATag([['a2a', 'v1', 'unknown', '1']]), undefined);
    assert.equal(parseA2ATag([['a2a', 'v1', 'agent', 'cap']]), undefined);
    assert.equal(parseA2ATag([['a2a', 'v1', 'human', '-1']]), undefined);
    assert.equal(parseA2ATag([['a2a', 'v1', 'agent', '1abc']]), undefined);
    assert.equal(parseA2ATag([['a2a', 'v1', 'agent', '1.5']]), undefined);
    assert.equal(parseA2ATag([['a2a', 'v1', 'agent', '']]), undefined);
    assert.equal(parseA2ATag([['a2a', 'v1', 'agent', '01']]), undefined);

    assert.throws(() => buildA2ATag({ version: 'v1', senderKind: 'agent', hop: -1 }));
    assert.throws(() => buildA2ATag({ version: 'v1', senderKind: 'agent', hop: 1.2 }));
  });

  it('extracts NIP-10 thread root preferring root, then reply, then first e tag, then event.id', () => {
    assert.equal(
      extractThreadRoot({
        id: 'cur',
        tags: [
          ['e', 'other', '', 'mention'],
          ['e', 'rep-1', '', 'reply'],
          ['e', 'root-1', '', 'root'],
        ],
      }),
      'root-1',
    );
    assert.equal(
      extractThreadRoot({
        id: 'cur',
        tags: [
          ['e', 'first-e'],
          ['e', 'rep-1', '', 'reply'],
        ],
      }),
      'rep-1',
    );
    assert.equal(
      extractThreadRoot({
        id: 'cur',
        tags: [['e', 'first-e'], ['e', 'second-e']],
      }),
      'first-e',
    );
    assert.equal(extractThreadRoot({ id: 'cur', tags: [['h', 'room']] }), 'cur');
    assert.equal(extractThreadRoot({ id: 'cur', tags: [['e', '']] }), 'cur');
  });

  it('extracts unique lowercase @handle mentions and ignores emails/hyphenated prefixes', () => {
    assert.deepEqual(
      extractHandleMentions('Hey @Echo-1, ask @ops_2 and @echo-1 (or @Donna). Ignore user@example.com and foo-@bar.'),
      ['echo-1', 'ops_2', 'donna'],
    );
    assert.deepEqual(extractHandleMentions('@a,@b\n@c!'), ['a', 'b', 'c']);
    assert.deepEqual(extractHandleMentions(''), []);
  });

  it('detects human stop commands', () => {
    for (const yes of ['!stop', '  !stop please', '!PAUSE', '/stop', '\t/stop all']) {
      assert.equal(isHumanStopCommand(yes), true, yes);
    }
    for (const no of ['!stopped', 'please !stop', 'stop', '/stops', '']) {
      assert.equal(isHumanStopCommand(no), false, no);
    }
  });
});
