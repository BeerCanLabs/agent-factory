import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { readinessPage, pageIsOpen } from './readiness-model.js';
import { ReadinessPanel } from './ReadinessView.js';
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
    assert.equal(p.notDelivered[0].text, 'Not delivered yet');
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

describe('E5-S6 AC2/AC3: the rendered page collapses and reopens', () => {
  const allGreen = readinessPage(read([row('a', 'green')]));
  const withRed = readinessPage(read([row('a', 'red')]));
  it('collapsed page renders one line and no rows until reopened', () => {
    const html = renderToStaticMarkup(<ReadinessPanel page={allGreen} reopened={false} />);
    assert.match(html, /data-collapsed="true"/);
    assert.match(html, /Every delivered check passes/);
    assert.doesNotMatch(html, /Not delivered yet/);
  });
  it('reopened page shows the full page even when all pass', () => {
    const html = renderToStaticMarkup(<ReadinessPanel page={allGreen} reopened={true} />);
    assert.doesNotMatch(html, /data-collapsed/);
    assert.match(html, /Not delivered yet/);
  });
  it('a page with unmet rows is open on load', () => {
    const html = renderToStaticMarkup(<ReadinessPanel page={withRed} reopened={false} />);
    assert.match(html, /data-row="a"/);
  });
});

describe('X1207: Setup does not show a red Default budget set for house staff with no budget', () => {
  it('a ready factory with only informational channel and identity rows does not list Default budget set', () => {
    const rows: ReadinessRead['rows'] = [
      { id: 'sign_in_provider', label: 'Sign-in provider configured and tested', status: 'green', detail: 'ready', fix: '' },
      { id: 'first_admin', label: 'First admin present', status: 'green', detail: 'ready', fix: '' },
      { id: 'default_model', label: 'Default model set', status: 'green', detail: 'ready', fix: '' },
      { id: 'model_route', label: 'Model route healthy', status: 'green', detail: 'ready', fix: '' },
      { id: 'factory_manager', label: 'Factory Manager admitted', status: 'green', detail: 'ready', fix: '' },
      { id: 'channels_configured', label: 'Channels configured', status: 'red', detail: 'no channel is set up, so nobody can link a channel id', fix: 'Set up at least one channel.' },
      { id: 'identity_linked', label: 'Identity linked', status: 'red', detail: 'no person has linked a channel id to their factory id', fix: 'Set up a channel first.' },
      { id: 'ledger_store', label: 'Ledger store reachable', status: 'green', detail: 'ready', fix: '' },
    ];
    const page = readinessPage({ ready: true, rows, unmet: rows.filter((r) => r.status !== 'green'), notDelivered: nd });
    const html = renderToStaticMarkup(<ReadinessPanel page={page} reopened={false} />);
    assert.doesNotMatch(html, /Default budget set/);
    assert.match(html, /data-row="channels_configured"/);
    assert.match(html, /data-row="identity_linked"/);
    assert.match(html, /Channels configured/);
    assert.match(html, /Chat accounts linked/);
    assert.doesNotMatch(html, /Identity linked|channel id/);
  });
});
