// TSK-523 (GAP-428): the Portal tokens are one source, and every text and badge pair they make reads at WCAG 4.5:1.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MIN_CONTRAST, PORTAL_ACCENT, PORTAL_COLORS, PORTAL_NEUTRAL, SIGN_IN_CSS, contrast, over, portalThemeVars, portalTokenPairs, rgbChannels } from './portal-style.js';

describe('Portal tokens (TSK-523)', () => {
  it('the contrast maths matches WCAG: black on white is 21:1, a colour on itself 1:1', () => {
    assert.equal(contrast('#000000', '#ffffff').toFixed(2), '21.00');
    assert.equal(contrast('#14b8a6', '#14b8a6'), 1);
    assert.equal(over('#ffffff', 0.5, '#000000'), '#808080');
  });

  it('every text and badge pair of both console themes and the sign-in pages reaches 4.5:1', () => {
    const pairs = portalTokenPairs();
    assert.ok(pairs.some((p) => p.name.startsWith('light ')) && pairs.some((p) => p.name.startsWith('dark ')), 'both themes are checked');
    assert.ok(pairs.some((p) => p.name.includes('badge')), 'badges are checked');
    const failing = pairs.filter((p) => contrast(p.fg, p.bg) < MIN_CONTRAST).map((p) => `${p.name}: ${p.fg} on ${p.bg} is ${contrast(p.fg, p.bg).toFixed(2)}:1`);
    assert.deepEqual(failing, []);
  });

  it('the dark theme is the sign-in look: navy page, Portal text, Portal teal buttons', () => {
    assert.equal(PORTAL_NEUTRAL['950'], PORTAL_COLORS.navy);
    assert.equal(PORTAL_NEUTRAL['100'], PORTAL_COLORS.text);
    assert.equal(PORTAL_ACCENT.dark['600'], PORTAL_COLORS.teal);
    assert.equal(PORTAL_ACCENT.dark['500'], PORTAL_COLORS.tealHover);
  });

  it('the sign-in stylesheet is built from the tokens', () => {
    assert.ok(SIGN_IN_CSS.includes(`background-color:${PORTAL_COLORS.navy}`));
    assert.ok(SIGN_IN_CSS.includes(`background:${PORTAL_COLORS.teal};color:${PORTAL_COLORS.onTeal}`));
  });

  it('theme variables carry every shade as Tailwind rgb channels', () => {
    assert.equal(rgbChannels('#14b8a6'), '20 184 166');
    const dark = portalThemeVars('dark');
    assert.equal(dark['--portal-accent-600'], '20 184 166');
    assert.equal(dark['--portal-neutral-950'], '4 12 24');
    assert.equal(Object.keys(portalThemeVars('light')).length, 23);
  });
});
