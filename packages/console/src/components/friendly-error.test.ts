// TSK-522 (GAP-427, d6): friendlyError turns statuses and known codes into a sentence, a next step and Details.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../api/client.js';
import { failed, friendlyError, friendlyText } from './friendly-error.js';

const api = (status: number, code?: string, message?: string) =>
  new ApiError(code ?? `HTTP ${status} Error`, status, code ? { error: code, ...(message ? { message } : {}) } : null);

describe('friendlyError', () => {
  it('maps 401, 403, 404, 409 and 5xx to sentences with a next step', () => {
    assert.equal(friendlyError(api(401)).sentence, 'Your sign-in has expired.');
    assert.equal(friendlyError(api(403, 'forbidden')).sentence, "You don't have permission to do this.");
    assert.equal(friendlyError(api(403, 'forbidden')).nextStep, 'Ask an admin for access.');
    assert.equal(friendlyError(api(404)).sentence, 'That item no longer exists.');
    assert.equal(friendlyError(api(409, 'version_mismatch')).sentence, 'Someone else changed this at the same time.');
    // GAP-435: a 409 the console does not know is a precondition, never claimed as a concurrent edit.
    assert.doesNotMatch(friendlyError(api(409, 'setup_not_finished')).sentence, /Someone else/);
    assert.equal(friendlyError(api(409)).sentence, "This can't be done yet: something else has to happen first.");
    assert.match(friendlyError(api(409, 'policy_required')).sentence, /needs a rule/);
    assert.equal(friendlyError(api(409, 'single_owner_only')).sentence, 'An agent can have only one owner at a time.');
    for (const s of [500, 502, 504]) assert.equal(friendlyError(api(s)).sentence, 'The factory had a problem finishing this.', String(s));
    assert.match(friendlyError(api(503)).sentence, /not available right now/);
    for (const s of [401, 403, 404, 409, 500]) assert.ok(friendlyError(api(s)).nextStep, `next step for ${s}`);
  });

  it('maps known codes before the status', () => {
    assert.equal(friendlyError(api(409, 'model_route_not_ready')).sentence, 'This agent has no AI model connected yet.');
    assert.equal(friendlyError(api(404, 'no_config')).sentence, 'This agent has no saved setup yet.');
    assert.equal(friendlyError(api(402, 'budget_exceeded')).sentence, 'This agent has used up its budget.');
  });

  it('keeps the raw code, status and server message under details, never in the sentence', () => {
    const f = friendlyError(api(500, 'persist_failed', 'S3 write refused'));
    assert.equal(f.details, 'persist_failed · HTTP 500: S3 write refused');
    assert.doesNotMatch(f.sentence, /persist_failed|HTTP|S3/);
    assert.equal(friendlyError(api(502)).details, 'HTTP 502: HTTP 502 Error');
  });

  it('names the action that failed', () => {
    const f = friendlyError(failed('wake Donna', api(403, 'forbidden')));
    assert.equal(f.sentence, "Couldn't wake Donna. You don't have permission to do this.");
    assert.equal(f.details, 'forbidden · HTTP 403');
    assert.equal(friendlyText(failed('wake Donna', api(500))), "Couldn't wake Donna. The factory had a problem finishing this. Try again. If it keeps failing, tell an admin.");
  });

  it('keeps a message already written for a person, and hides a bare code', () => {
    assert.equal(friendlyError(new Error('Name is required.')).sentence, 'Name is required.');
    assert.equal(friendlyError('Maximum length must be a whole number.').sentence, 'Maximum length must be a whole number.');
    assert.equal(friendlyError('forbidden').sentence, "You don't have permission to do this.");
    assert.equal(friendlyError(new Error('weird_internal_code')).sentence, 'Something went wrong.');
    assert.equal(friendlyError(new Error('weird_internal_code')).details, 'weird_internal_code');
    assert.equal(friendlyError('HTTP 500 Internal Server Error').sentence, 'The factory had a problem finishing this.');
  });

  it('says the factory could not be reached for a failed fetch', () => {
    assert.equal(friendlyError(new TypeError('Failed to fetch')).sentence, "The console couldn't reach the factory.");
  });

  it('never throws on odd input', () => {
    for (const v of [null, undefined, '', 0, {}, [], { message: 42 }]) assert.ok(friendlyError(v).sentence);
  });
});
