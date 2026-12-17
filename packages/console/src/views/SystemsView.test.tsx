// E4-S5: the Systems screen renders to static markup (the console has no component test runner).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SystemTemplateView } from '../api/types.js';
import { AddFromTemplateDialog, SystemsEmptyState } from './SystemsView.js';

const templates: SystemTemplateView[] = [
  { id: 'notion', name: 'Notion', description: 'Pages and databases', upstream: 'https://api.example.com', credentials: [{ name: 'NOTION_API_KEY', header: 'authorization', format: 'Bearer {}' }] },
];

describe('E4-S5 SystemsView', () => {
  it('an install with no systems is empty and offers Add from template', () => {
    const html = renderToStaticMarkup(<SystemsEmptyState onAdd={() => {}} />);
    assert.match(html, /No systems yet/);
    assert.match(html, /Add from template/);
  });
  it('the dialog offers Notion and one write-only credential field that starts empty', () => {
    const html = renderToStaticMarkup(<AddFromTemplateDialog templates={templates} onSave={async () => {}} onClose={() => {}} />);
    assert.match(html, /<option[^>]*>Notion<\/option>/);
    assert.equal((html.match(/type="password"/g) ?? []).length, 1);
    assert.doesNotMatch(html, /type="password"[^>]*value="[^"]/);
    assert.match(html, /never shown again/);
  });
  it('after a reload the dialog shows no credential, because none is ever held', () => {
    const again = renderToStaticMarkup(<AddFromTemplateDialog templates={templates} onSave={async () => {}} onClose={() => {}} />);
    assert.doesNotMatch(again, /value="[^"]+"[^>]*id="template-credential"|id="template-credential"[^>]*value="[^"]+"/);
  });
});
