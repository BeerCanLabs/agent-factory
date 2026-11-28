/**
 * The compound on one screen (#620, GAP-297 / TSK-378): a 160x144 Game Boy Color frame holding four buildings around a
 * central plaza. Coordinates are frame pixels. Scenery only: bunk frames and desks are fixtures that #621 will place agents at.
 */
export const SCREEN = { width: 160, height: 144 } as const;

export type Rect = { x: number; y: number; w: number; h: number };
export type BuildingName = 'Barracks' | 'The Factory' | 'Treasury' | 'Infirmary';
export type Building = { name: BuildingName; bounds: Rect; furniture: Rect[]; door: Rect };

const WALL = 4;
const DOOR = 18;
const B_W = 64;
const B_H = 52;

function building(name: BuildingName, x: number, y: number, doorAtBottom: boolean, doorOnRight: boolean, furniture: Rect[]): Building {
  const doorX = doorOnRight ? x + B_W - DOOR - 6 : x + 6;
  const doorY = doorAtBottom ? y + B_H - WALL : y;
  return { name, bounds: { x, y, w: B_W, h: B_H }, furniture, door: { x: doorX, y: doorY, w: DOOR, h: WALL } };
}

/** Barracks top-left, The Factory top-right, Treasury bottom-left, Infirmary bottom-right; doors face the plaza. */
export const BUILDINGS: readonly Building[] = [
  building('Barracks', 8, 8, true, true, [
    { x: 14, y: 22, w: 10, h: 18 },
    { x: 28, y: 22, w: 10, h: 18 },
    { x: 42, y: 22, w: 10, h: 18 },
  ]),
  building('The Factory', 88, 8, true, false, [{ x: 100, y: 22, w: 26, h: 9 }]),
  building('Treasury', 8, 84, false, true, [{ x: 20, y: 110, w: 26, h: 9 }]),
  building('Infirmary', 88, 84, false, false, [
    { x: 98, y: 112, w: 14, h: 8 },
    { x: 118, y: 112, w: 14, h: 8 },
  ]),
];

/** The plaza is the open cross between the four buildings. */
export const PLAZA: Rect = { x: 72, y: 60, w: 16, h: 24 };

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Wall segments: each side of a building, with a gap where its door is. */
function walls(b: Building): Rect[] {
  const { x, y, w, h } = b.bounds;
  const sides: Rect[] = [
    { x, y, w: WALL, h },
    { x: x + w - WALL, y, w: WALL, h },
    { x, y, w, h: WALL },
    { x, y: y + h - WALL, w, h: WALL },
  ];
  return sides.flatMap((side) => {
    if (!overlaps(side, b.door)) return [side];
    if (side.w > side.h) {
      return [
        { x: side.x, y: side.y, w: b.door.x - side.x, h: side.h },
        { x: b.door.x + b.door.w, y: side.y, w: side.x + side.w - (b.door.x + b.door.w), h: side.h },
      ];
    }
    return [side];
  });
}

/** Everything Dale cannot walk through: building walls and the furniture inside. */
export const SOLIDS: readonly Rect[] = BUILDINGS.flatMap((b) => [...walls(b), ...b.furniture]);

export const overlapsRect = overlaps;

/** Does a rectangle leave the screen or touch scenery? */
export function blocked(r: Rect): boolean {
  if (r.x < 0 || r.y < 0 || r.x + r.w > SCREEN.width || r.y + r.h > SCREEN.height) return true;
  return SOLIDS.some((s) => overlaps(r, s));
}
