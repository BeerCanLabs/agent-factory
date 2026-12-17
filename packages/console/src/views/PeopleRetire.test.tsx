// #1196: the retire confirm card and the Retired badge render what the issue asks for.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { RetireConfirmCard, RetiredBadge } from './PeopleView.js';

it('the confirm card says it revokes all access and is recorded, with Retire and Cancel', () => {
  const html = renderToStaticMarkup(<RetireConfirmCard name="Ada" id="user:ada" onConfirm={() => {}} onCancel={() => {}} />);
  assert.match(html, /revokes all of their access/);
  assert.match(html, /recorded in the ledger/);
  assert.match(html, /Retire person/);
  assert.match(html, /Cancel/);
});

it('the Retired badge names who retired the person and when', () => {
  const html = renderToStaticMarkup(<RetiredBadge at="2026-12-01T00:00:00.000Z" by="user:dale" />);
  assert.match(html, /Retired by user:dale on /);
});
