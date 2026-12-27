import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dataDirFromEnv } from './data-dir.js';

describe('R1 the state directory', () => {
  it('unset, it is the ledger\'s directory, as before', () => {
    assert.equal(dataDirFromEnv({ FACTORY_LEDGER_PATH: '/data/ledger.jsonl' }, '/app'), '/data');
    assert.equal(dataDirFromEnv({}, '/app'), '/app/data');
    assert.equal(dataDirFromEnv({ FACTORY_DATA_DIR: ' ', FACTORY_LEDGER_PATH: '/data/ledger.jsonl' }, '/app'), '/data');
  });
  it('set, it is separate from the ledger', () => {
    assert.equal(dataDirFromEnv({ FACTORY_DATA_DIR: '/data', FACTORY_LEDGER_PATH: '/tmp/ledger.jsonl' }, '/app'), '/data');
  });
});
