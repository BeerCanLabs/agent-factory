import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BUILDINGS, SCREEN, SOLIDS, blocked } from './layout.js';
import { DALE_SIZE, createWorld, daleRect, step, tick, walkTo } from './movement.js';

const run = (w: ReturnType<typeof createWorld>, max = 4000) => {
  for (let i = 0; i < max && w.path.length > 0; i += 1) tick(w);
};

describe('Dale movement (#620)', () => {
  it('starts on screen in the plaza', () => {
    const w = createWorld();
    assert.ok(!blocked(daleRect(w.x, w.y)));
  });

  it('W/A/S/D steps keep Dale on the one screen even when held against the edge', () => {
    for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]] as const) {
      const w = createWorld();
      for (let i = 0; i < 1000; i += 1) step(w, dx, dy);
      assert.ok(w.x >= 0 && w.y >= 0 && w.x + DALE_SIZE.w <= SCREEN.width && w.y + DALE_SIZE.h <= SCREEN.height);
    }
  });

  it('click-to-walk reaches an open point on the compound', () => {
    const w = createWorld();
    walkTo(w, 148, 72);
    run(w);
    assert.ok(Math.abs(w.x + 3 - 148) <= 3 && Math.abs(w.y + 3 - 72) <= 3, `ended at ${w.x},${w.y}`);
  });

  it('click-to-walk goes in through a door to the Barracks floor', () => {
    const w = createWorld();
    const b = BUILDINGS[0]!;
    walkTo(w, b.bounds.x + 30, b.bounds.y + 46);
    run(w);
    assert.ok(w.x > b.bounds.x && w.x < b.bounds.x + b.bounds.w && w.y > b.bounds.y && w.y < b.bounds.y + b.bounds.h, `ended at ${w.x},${w.y}`);
  });

  it('Dale never overlaps a bunk, desk, or wall: 3,000 walks to random points, every tick checked', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const w = createWorld();
    for (let n = 0; n < 3000; n += 1) {
      walkTo(w, rnd() * SCREEN.width, rnd() * SCREEN.height);
      for (let i = 0; i < 4000 && w.path.length > 0; i += 1) {
        tick(w);
        const r = daleRect(w.x, w.y);
        assert.ok(!SOLIDS.some((s) => r.x < s.x + s.w && s.x < r.x + r.w && r.y < s.y + s.h && s.y < r.y + r.h), `walk ${n} overlapped scenery at ${w.x},${w.y}`);
        assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= SCREEN.width && r.y + r.h <= SCREEN.height);
      }
    }
  });

  it('a click on a desk walks Dale to the nearest open spot, not into the desk', () => {
    const w = createWorld();
    const desk = BUILDINGS[1]!.furniture[0]!;
    walkTo(w, desk.x + desk.w / 2, desk.y + desk.h / 2);
    run(w);
    assert.ok(!blocked(daleRect(w.x, w.y)));
  });

  it('keyboard steps cannot go through a bunk frame', () => {
    const w = createWorld();
    const bunk = BUILDINGS[0]!.furniture[0]!;
    w.x = bunk.x + bunk.w + 1;
    w.y = bunk.y + 4;
    for (let i = 0; i < 40; i += 1) step(w, -1, 0);
    assert.ok(w.x >= bunk.x + bunk.w, `x=${w.x}`);
  });
});
