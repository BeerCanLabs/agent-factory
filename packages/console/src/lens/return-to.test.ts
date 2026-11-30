import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  GARRISON_PATH,
  LENS_OVERWORLD_PATH,
  isOverworldShortcut,
  lensHeadHref,
  lensReturnTo,
  neckOrigin,
  signInLocation,
} from './return-to.js';

describe('Lens return_to and Overworld shortcut (#623)', () => {
  it('keeps a /lens/ path, including a hold query', () => {
    assert.equal(lensReturnTo('/lens/overworld'), '/lens/overworld');
    assert.equal(lensReturnTo('/lens/overworld?hold=HLD-409'), '/lens/overworld?hold=HLD-409');
    assert.equal(signInLocation('/lens/overworld?hold=HLD-409'), '/login?return_to=%2Flens%2Foverworld%3Fhold%3DHLD-409');
  });

  it('rejects an outside URL, the legacy dashboard host, and a non-lens path', () => {
    for (const bad of [
      'https://evil.example/phish',
      'https://factory-dashboard.dalesackrider.com/lens/overworld',
      'https://factory.dalesackrider.com/lens/overworld',
      '//evil.example/lens/overworld',
      '/garrison/',
      '/login',
      '/lens/overworld?next=https://evil.example',
      '/lens/overworld?hold=https://evil.example',
      '/lens/overworld?hold=../secret',
      '\\lens\\overworld',
    ]) {
      assert.equal(lensReturnTo(bad), undefined, bad);
      assert.equal(signInLocation(bad), '/login', bad);
    }
  });

  it('treats Alt+3 as the Overworld shortcut and leaves game keys alone', () => {
    assert.equal(isOverworldShortcut({ altKey: true, key: '3' }), true);
    assert.equal(isOverworldShortcut({ altKey: true, key: 'Digit3' }), true);
    assert.equal(isOverworldShortcut({ altKey: false, key: '3' }), false);
    assert.equal(isOverworldShortcut({ altKey: true, ctrlKey: true, key: '3' }), false);
    for (const key of ['w', 'a', 's', 'd', ' ', 'e', 'b', 'z']) {
      assert.equal(isOverworldShortcut({ altKey: false, key }), false, key);
    }
  });

  it('sends Overworld to /lens/overworld and Garrison to /garrison/ on the same session', () => {
    assert.equal(lensHeadHref('overworld'), LENS_OVERWORLD_PATH);
    assert.equal(lensHeadHref('garrison'), GARRISON_PATH);
    assert.equal(lensHeadHref('garrison').includes('/login'), false);
  });

  it('names api.dalesackrider.com as the neck and refuses the legacy dashboard host', () => {
    assert.equal(neckOrigin(), 'https://api.dalesackrider.com');
    assert.equal(neckOrigin('https://api.example.test'), 'https://api.example.test');
    assert.throws(() => neckOrigin('https://factory-dashboard.dalesackrider.com'), /factory-dashboard/);
    assert.throws(() => neckOrigin('https://factory.dalesackrider.com'), /api\.<domain>/);
    assert.throws(() => neckOrigin('http://api.dalesackrider.com'), /https/);
  });
});
