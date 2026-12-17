import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readinessPage, pageIsOpen } from './readiness-model.js';
import type { ReadinessRead } from '../api/client.js';

const row = (id: string, status: 'green' | 'amber' | 'red') => ({ id, label: `L ${id}`, status, detail: `cause ${id}`, fix: `fix ${id}` });
const nd = [{ id: 'backups', label: 'Backups', status: 'not delivered' as const, waitsFor: '#861' }];
const read = (rows: ReadinessRead['rows']): ReadinessRead => ({ ready: rows.every((r) => r.status === 'green'), rows, unmet: rows.filter((r) => r.status !== 'green'), notDelivered: nd });

describe('E5-S6 AC1: unmet rows show in fix order with cause text', () => {
  it('keeps route order, drops green rows, carries cause and fix', () => {
    const p = readinessPage(read([row('a', 'red'), row('b', 'green'), row('c', 'amber'), row('d', 'red')]));
    assert.deepEqual(p.unmet.map((r) => r.id), ['a', 'c', 'd']);
    assert.equal(p.unmet[0].cause, 'cause a');
    assert.equal(p.unmet[0].fix, 'fix a');
    assert.equal(p.collapsed, false);
    assert.equal(pageIsOpen(p, false), true);
  });
  it('shows not-delivered rows as such', () => {
    const p = readinessPage(read([row('a', 'red')]));
    assert.match(p.notDelivered[0].text, /Not delivered yet \(waits for #861\)/);
  });
});

describe('E5-S6 AC2: all delivered rows pass collapses the page', () => {
  it('collapses and stays closed, even with not-delivered rows listed', () => {
    const p = readinessPage(read([row('a', 'green'), row('b', 'green')]));
    assert.equal(p.collapsed, true);
    assert.equal(p.unmet.length, 0);
    assert.equal(pageIsOpen(p, false), false);
  });
});

describe('E5-S6 AC3: the Setup entry reopens the page', () => {
  it('a collapsed page opens when reopened', () => {
    const p = readinessPage(read([row('a', 'green')]));
    assert.equal(pageIsOpen(p, true), true);
  });
});
