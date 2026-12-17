// E4-S5: the Systems screen renders to static markup (the console has no component test runner).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SystemTemplateView } from '../api/types.js';
import { AddFromTemplateDialog, SystemsEmptyState, submitAdd, loadTemplatesFor, NO_TEMPLATES_TEXT } from './SystemsView.js';

const templates: SystemTemplateView[] = [
  { id: 'notion', name: 'Notion', description: 'Pages and databases', upstream: 'https://api.example.com', credentials: [{ name: 'NOTION_API_KEY', header: 'authorization', format: 'Bearer {}' }] },
];

describe('E4-S5 SystemsView', () => {
  it('a non-admin never requests templates; an admin does', async () => {
    let calls = 0;
    const list = async () => { calls++; return templates; };
    assert.deepEqual(await loadTemplatesFor(false, list), []);
    assert.equal(calls, 0);
    assert.deepEqual(await loadTemplatesFor(true, list), templates);
    assert.equal(calls, 1);
    assert.deepEqual(await loadTemplatesFor(true, async () => { throw new Error('x'); }), []);
  });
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
  it('with no templates offered the dialog says so and Save stays disabled', () => {
    const html = renderToStaticMarkup(<AddFromTemplateDialog templates={[]} onSave={async () => {}} onClose={() => {}} />);
    assert.ok(html.includes(NO_TEMPLATES_TEXT));
    assert.match(html, /<button[^>]*type="submit"[^>]*disabled/);
  });
  it('a failed save redacts the trimmed credential even when pasted with whitespace', async () => {
    const form = { template: 'notion', value: '  sk-secret-123 \n' };
    const out = await submitAdd(form, async () => { throw new Error('upstream rejected sk-secret-123'); });
    assert.equal(out.ok, false);
    if (!out.ok) assert.doesNotMatch(out.error, /sk-secret-123/);
  });
  it('a saved system clears the credential field', async () => {
    const out = await submitAdd({ template: 'notion', value: 'sk-secret-123' }, async () => {});
    assert.ok(out.ok);
    if (out.ok) assert.equal(out.form.value, '');
  });
  it('the credential field never carries a value in the rendered dialog', () => {
    const html = renderToStaticMarkup(<AddFromTemplateDialog templates={templates} onSave={async () => {}} onClose={() => {}} />);
    const input = html.match(/<input[^>]*id="template-credential"[^>]*>/)?.[0] ?? '';
    assert.ok(input);
    assert.doesNotMatch(input, /value="[^"]/);
  });
});
