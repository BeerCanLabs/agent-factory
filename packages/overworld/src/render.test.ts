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
    for (const t of ['BARRACKS', EMPTY_CTA, EMPTY_PROMPT, 'INFIRMARY', 'THE FACTORY', 'TREASURY']) assert.ok(texts.includes(t), t);
    for (const f of fills) assert.ok(f.x >= 0 && f.y >= 0 && f.x + f.w <= 160 && f.y + f.h <= 144, JSON.stringify(f));
  });

  it('paints Dale at his position on the compound, as the green-capped sprite with a name tag', () => {
    const { p, fills, texts } = recorder();
    const w = createWorld();
    renderFrame(p, w);
    const cap = fills.filter((f) => f.color === '#289838');
    assert.ok(cap.length >= 2, 'tunic and cap');
    for (const f of cap) assert.ok(f.x >= w.x - 1 && f.x + f.w <= w.x + 7 && f.y >= w.y - 1 && f.y + f.h <= w.y + 7, JSON.stringify(f));
    assert.ok(texts.includes('Dale'));
  });

  it('paints the approved prototype look: HUD, roofs, bunk beds, hearts, and outlined sprites (GAP-324)', () => {
    const { p, fills, texts } = recorder();
    const w = createWorld();
    w.agents = [{
      id: 'skippy', name: 'Skippy', x: 104, y: 14, targetX: 104, targetY: 14, pauseTicks: 0, stuckTicks: 0, moveCooldown: 0,
      placement: { state: 'idle', building: 'factory', presence: 'stationary', station: { role: 'Factory Manager', desk: 'manager' } },
    } as WorldAgent];
    renderFrame(p, w);
    for (const t of ['HOLDS', 'BUNKS', 'FACTORY HP', 'NO HOLDS', 'SLEEP:0', '★ Skippy']) assert.ok(texts.includes(t), t);
    for (const roof of ['#4868b8', '#c85838', '#389088', '#c89828']) assert.ok(fills.some((f) => f.color === roof), roof);
    assert.ok(fills.filter((f) => f.color === '#e83838').length >= 5, 'five full hearts');
    assert.ok(fills.some((f) => f.color === '#683c1c'), 'bunk frames');
    assert.ok(fills.length > 1500, 'tiled detail, not flat blocks');
  });

  it('keeps $! and ERR visible on the dim blink phase when reduced motion is set (#624)', () => {
    const marked = (indicator: '$!' | 'ERR', y: number): WorldAgent => ({
      id: indicator === '$!' ? 'broke' : 'sick', name: indicator === '$!' ? 'Broke' : 'Sick', x: 40, y, targetX: 40, targetY: y, pauseTicks: 0, stuckTicks: 0, moveCooldown: 0,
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
