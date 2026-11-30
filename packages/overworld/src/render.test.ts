import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EMPTY_CTA, EMPTY_PROMPT } from './a11y.js';
import { createWorld, type WorldAgent } from './movement.js';
import { BLINK_PERIOD_TICKS, renderFrame, type Painter } from './render.js';

function recorder() {
  const texts: string[] = [];
  const fills: { color: unknown; x: number; y: number; w: number; h: number }[] = [];
  const p: Painter = {
    fillStyle: '',
    font: '',
    textAlign: 'left',
    fillRect(x, y, w, h) {
      fills.push({ color: this.fillStyle, x, y, w, h });
    },
    fillText(t) {
      texts.push(t);
    },
  };
  return { p, texts, fills };
}

describe('Overworld render (#620)', () => {
  it('labels the four buildings and paints only inside the 160x144 frame', () => {
    const { p, texts, fills } = recorder();
    renderFrame(p, createWorld());
    assert.deepEqual(texts.sort(), ['BARRACKS', EMPTY_CTA, EMPTY_PROMPT, 'INFIRMARY', 'THE FACTORY', 'TREASURY'].sort());
    for (const f of fills) assert.ok(f.x >= 0 && f.y >= 0 && f.x + f.w <= 160 && f.y + f.h <= 144, JSON.stringify(f));
  });

  it('paints Dale at his position on the compound', () => {
    const { p, fills } = recorder();
    const w = createWorld();
    renderFrame(p, w);
    const gold = fills.filter((f) => f.color === '#d4a017');
    assert.equal(gold.length, 1);
    assert.equal(gold[0]!.x, Math.round(w.x));
    assert.equal(gold[0]!.y, Math.round(w.y));
  });

  it('keeps $! and ERR visible on the dim blink phase when reduced motion is set (#624)', () => {
    const marked = (indicator: '$!' | 'ERR', y: number): WorldAgent => ({
      id: indicator, x: 40, y, targetX: 40, targetY: y, pauseTicks: 0, stuckTicks: 0, moveCooldown: 0,
      placement: { state: indicator === '$!' ? 'out_of_budget' : 'unhealthy', building: indicator === '$!' ? 'treasury' : 'infirmary', presence: 'roaming', indicator },
    });
    const w = createWorld();
    w.agents = [marked('$!', 40), marked('ERR', 80)];
    w.ticks = BLINK_PERIOD_TICKS;
    const dim = recorder();
    renderFrame(dim.p, w);
    assert.ok(!dim.texts.includes('$!') && !dim.texts.includes('ERR'));
    w.reducedMotion = true;
    const steady = recorder();
    renderFrame(steady.p, w);
    assert.ok(steady.texts.includes('$!') && steady.texts.includes('ERR'));
  });
});
