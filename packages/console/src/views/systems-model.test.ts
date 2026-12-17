// E4-S5: add-from-template model. The credential is write-only and cleared after save.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SystemTemplateView } from '../api/types.js';
import { SYSTEMS_EMPTY_TEXT, emptyText, addErrorText, afterSave, canSaveAdd, emptyAddForm, offeredTemplates, toAddRequest } from './systems-model.js';

const tpl = (id: string, name: string): SystemTemplateView => ({
  id, name, upstream: 'https://api.example.com', credentials: [{ name, header: 'authorization' }],
});

describe('E4-S5 systems model', () => {
  it('empty text names the way forward', () => {
    assert.match(SYSTEMS_EMPTY_TEXT, /template/);
  });
  it('non-admins are not told to add a system', () => {
    assert.equal(emptyText(true), SYSTEMS_EMPTY_TEXT);
    assert.doesNotMatch(emptyText(false), /^No systems yet\. Add/);
    assert.match(emptyText(false), /administrator/);
  });
  it('offers single-credential templates, not per-agent ones', () => {
    const got = offeredTemplates([tpl('notion', 'NOTION_API_KEY'), tpl('github', '{agent}_GITHUB_TOKEN')]);
    assert.deepEqual(got.map((t) => t.id), ['notion']);
  });
  it('cannot save without a template and a credential, or while busy', () => {
    assert.equal(canSaveAdd(emptyAddForm('notion'), false), false);
    assert.equal(canSaveAdd({ template: '', value: 'x' }, false), false);
    assert.equal(canSaveAdd({ template: 'notion', value: 'secret-1' }, true), false);
    assert.equal(canSaveAdd({ template: 'notion', value: 'secret-1' }, false), true);
  });
  it('builds the request from the form', () => {
    assert.deepEqual(toAddRequest({ template: 'notion', value: ' secret-1 ' }), { template: 'notion', value: 'secret-1' });
  });
  it('clears the credential after save and keeps the template', () => {
    assert.deepEqual(afterSave({ template: 'notion', value: 'secret-1' }), { template: 'notion', value: '' });
  });
  it('an error message never contains the credential', () => {
    assert.equal(addErrorText('bad value secret-1', 'secret-1'), 'bad value [hidden]');
    assert.equal(addErrorText('', 'secret-1'), 'Failed to add system');
  });
});
