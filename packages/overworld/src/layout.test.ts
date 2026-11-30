import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BUILDINGS, PLAZA, SCREEN, SOLIDS, blocked, overlapsRect } from './layout.js';

describe('Overworld layout (#620)', () => {
  it('holds the four buildings, all inside one screen, none overlapping', () => {
    assert.deepEqual(BUILDINGS.map((b) => b.name), ['Barracks', 'The Factory', 'Infirmary', 'Treasury']);
    // Dale's approved prototype (GAP-326): Barracks top-left, Factory top-right, Infirmary bottom-left, Treasury bottom-right.
    const at = Object.fromEntries(BUILDINGS.map((b) => [b.name, [b.bounds.x < SCREEN.width / 2 ? 'left' : 'right', b.bounds.y < SCREEN.height / 2 ? 'top' : 'bottom']]));
    assert.deepEqual(at, { Barracks: ['left', 'top'], 'The Factory': ['right', 'top'], Infirmary: ['left', 'bottom'], Treasury: ['right', 'bottom'] });
    for (const b of BUILDINGS) {
      assert.ok(b.bounds.x >= 0 && b.bounds.y >= 0 && b.bounds.x + b.bounds.w <= SCREEN.width && b.bounds.y + b.bounds.h <= SCREEN.height, `${b.name} is on screen`);
    }
    for (let i = 0; i < BUILDINGS.length; i += 1) {
      for (let j = i + 1; j < BUILDINGS.length; j += 1) assert.ok(!overlapsRect(BUILDINGS[i]!.bounds, BUILDINGS[j]!.bounds));
    }
  });

  it('has bunk frames in the Barracks and a desk in The Factory and in the Treasury; the Infirmary has beds', () => {
    const by = Object.fromEntries(BUILDINGS.map((b) => [b.name, b.furniture.length]));
    assert.equal(by['Barracks'], 3);
    assert.equal(by['The Factory'], 1);
    assert.equal(by['Treasury'], 1);
    assert.ok(by['Infirmary']! >= 1);
  });

  it('furniture sits inside its building and is solid', () => {
    for (const b of BUILDINGS) {
      for (const f of b.furniture) {
        assert.ok(f.x >= b.bounds.x && f.y >= b.bounds.y && f.x + f.w <= b.bounds.x + b.bounds.w && f.y + f.h <= b.bounds.y + b.bounds.h);
        assert.ok(SOLIDS.includes(f));
        assert.ok(blocked({ x: f.x + 1, y: f.y + 1, w: 2, h: 2 }));
      }
    }
  });

  it('the plaza is open and every building door is a gap in its wall', () => {
    assert.ok(!blocked({ x: PLAZA.x + 2, y: PLAZA.y + 2, w: 6, h: 6 }));
    for (const b of BUILDINGS) assert.ok(!blocked({ x: b.door.x + 6, y: b.door.y - 1, w: 6, h: 6 }), `${b.name} door is passable`);
  });
});
