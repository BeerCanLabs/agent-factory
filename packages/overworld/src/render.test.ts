import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld } from './movement.js';
import { renderFrame, type Painter } from './render.js';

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
    assert.deepEqual(texts.sort(), ['BARRACKS', 'INFIRMARY', 'THE FACTORY', 'TREASURY']);
    for (const f of fills) assert.ok(f.x >= 0 && f.y >= 0 && f.x + f.w <= 160 && f.y + f.h <= 144, JSON.stringify(f));
  });

  it('paints Dale at his position, last, so he is drawn on top', () => {
    const { p, fills } = recorder();
    const w = createWorld();
    renderFrame(p, w);
    const last = fills[fills.length - 1]!;
    assert.equal(last.x, w.x);
    assert.equal(fills[fills.length - 2]!.color, '#d4a017');
  });
});
