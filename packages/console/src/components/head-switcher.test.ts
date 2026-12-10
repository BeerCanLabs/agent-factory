import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONSOLE_CONFIG, FACTORY_HEADS, installedHeads, parseConsoleConfig, resolveActiveHead } from './head-switcher.js';

describe('head-switcher registry', () => {
  it('registers Console, Garrison (3D), and Overworld (/lens/overworld) as first-party heads', () => {
    assert.deepEqual(
      FACTORY_HEADS.map((h) => ({ id: h.id, label: h.label, href: h.href })),
      [
        { id: 'console', label: 'Console', href: '/' },
        { id: 'garrison', label: 'Garrison (3D)', href: '/garrison/' },
        { id: 'overworld', label: 'Overworld', href: '/lens/overworld' },
      ],
    );
  });

  it('resolves active head from pathname', () => {
    assert.equal(resolveActiveHead('/'), 'console');
    assert.equal(resolveActiveHead('/?view=keys'), 'console');
    assert.equal(resolveActiveHead('/garrison'), 'garrison');
    assert.equal(resolveActiveHead('/garrison?foo=1'), 'garrison');
    assert.equal(resolveActiveHead('/garrison#top'), 'garrison');
    assert.equal(resolveActiveHead('/garrison/'), 'garrison');
    assert.equal(resolveActiveHead('/garrison/sectors'), 'garrison');
    assert.equal(resolveActiveHead('/lens/overworld'), 'overworld');
    assert.equal(resolveActiveHead('/lens/overworld?hold=HLD-409'), 'overworld');
    assert.equal(resolveActiveHead('/overworld/'), 'overworld');
    assert.equal(resolveActiveHead('/chat/'), 'chat');
    assert.equal(resolveActiveHead('/connect/'), 'connect');
  });

  it('lists only installed heads: console always, Garrison and Overworld only when the deployment reports them', () => {
    assert.deepEqual(installedHeads(DEFAULT_CONSOLE_CONFIG).map((h) => h.id), ['console']);
    assert.deepEqual(installedHeads(parseConsoleConfig({ heads: ['overworld'] })).map((h) => h.id), ['console', 'overworld']);
    assert.deepEqual(installedHeads(parseConsoleConfig({ heads: ['garrison', 'overworld'] })).map((h) => h.id), ['console', 'garrison', 'overworld']);
  });

  it('parses the console config defensively', () => {
    assert.deepEqual(parseConsoleConfig(null), DEFAULT_CONSOLE_CONFIG);
    assert.deepEqual(parseConsoleConfig([]), DEFAULT_CONSOLE_CONFIG);
    assert.deepEqual(parseConsoleConfig({ environmentLabel: '  AWS Rehearsal ', heads: ['garrison', 'evil', 'garrison', 'console'] }), {
      environmentLabel: 'AWS Rehearsal',
      heads: ['console', 'garrison'],
    });
    assert.equal(parseConsoleConfig({ environmentLabel: '   ' }).environmentLabel, null);
    assert.equal(parseConsoleConfig({ environmentLabel: 'x'.repeat(80) }).environmentLabel?.length, 32);
  });
});
