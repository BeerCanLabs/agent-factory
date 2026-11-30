/**
 * The compound on one screen (#620, GAP-297 / TSK-378; live fixtures #621, GAP-301 / TSK-382): a 160x144 Game Boy Color
 * frame holding four buildings around a central plaza. Pixel coordinates, bunk slots and desk seats live here; state
 * placement rules live only in the control plane (`@beercanlabs/factory-contract`).
 */
import type { TopologyBuildingId } from '@beercanlabs/factory-contract';

export const SCREEN = { width: 160, height: 144 } as const;

/** Backing-store pixels per logical unit (GAP-326): one art pixel is one device pixel, so text and sprites stay crisp. */
export const RENDER_SCALE = 5;

export type Rect = { x: number; y: number; w: number; h: number };
export type BuildingName = 'Barracks' | 'The Factory' | 'Treasury' | 'Infirmary';
export type Building = { id: TopologyBuildingId; name: BuildingName; bounds: Rect; furniture: Rect[]; door: Rect };

const WALL = 4;
const DOOR = 18;
const B_W = 64;
const B_H = 52;

const BUILDING_IDS: Record<BuildingName, TopologyBuildingId> = {
  Barracks: 'barracks', 'The Factory': 'factory', Treasury: 'treasury', Infirmary: 'infirmary',
};

function building(name: BuildingName, x: number, y: number, doorAtBottom: boolean, doorOnRight: boolean, furniture: Rect[]): Building {
  const doorX = doorOnRight ? x + B_W - DOOR - 6 : x + 6;
  const doorY = doorAtBottom ? y + B_H - WALL : y;
  return { id: BUILDING_IDS[name], name, bounds: { x, y, w: B_W, h: B_H }, furniture, door: { x: doorX, y: doorY, w: DOOR, h: WALL } };
}

/**
 * Positions follow Dale's approved UX Design prototype (GAP-326 / TSK-415): Barracks top-left, The Factory top-right,
 * Infirmary bottom-left, Treasury bottom-right; every door faces the central plaza.
 */
export const BUILDINGS: readonly Building[] = [
  building('Barracks', 8, 8, true, true, [
    { x: 14, y: 22, w: 10, h: 18 },
    { x: 28, y: 22, w: 10, h: 18 },
    { x: 42, y: 22, w: 10, h: 18 },
  ]),
  building('The Factory', 88, 8, true, false, [{ x: 100, y: 22, w: 26, h: 9 }]),
  building('Infirmary', 8, 84, false, true, [
    { x: 16, y: 112, w: 14, h: 8 },
    { x: 34, y: 112, w: 14, h: 8 },
  ]),
  building('Treasury', 88, 84, false, false, [{ x: 112, y: 110, w: 26, h: 9 }]),
];

/** The in-screen HUD strip along the top edge (B HOLDS, Z BUNKS, hearts, counters). Nothing walks under it. */
export const HUD_HEIGHT = 7;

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

/** Everything walking sprites cannot walk through: building walls and the furniture inside. */
export const SOLIDS: readonly Rect[] = BUILDINGS.flatMap((b) => [...walls(b), ...b.furniture]);

export const overlapsRect = overlaps;

export const insideRect = (inner: Rect, outer: Rect): boolean =>
  inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;

/** Does a rectangle leave the screen or touch scenery? */
export function blocked(r: Rect): boolean {
  if (r.x < 0 || r.y < HUD_HEIGHT || r.x + r.w > SCREEN.width || r.y + r.h > SCREEN.height) return true;
  return SOLIDS.some((s) => overlaps(r, s));
}

export function buildingById(id: TopologyBuildingId): Building {
  const found = BUILDINGS.find((b) => b.id === id);
  if (!found) throw new Error(`Unknown building id: ${id}`);
  return found;
}

export function buildingInterior(b: Building): Rect {
  return { x: b.bounds.x + WALL, y: b.bounds.y + WALL, w: b.bounds.w - WALL * 2, h: b.bounds.h - WALL * 2 };
}

/** Pixel position for a sleeping agent in a Barracks bunk (two tiers per bunk, then non-overlapping interior cots). */
export function bunkSlot(index: number, buildingId: TopologyBuildingId = 'barracks', spriteW = 6, spriteH = 6): { x: number; y: number } {
  const b = buildingById(buildingId);
  const interior = buildingInterior(b);
  if (b.id === 'barracks' && b.furniture.length > 0) {
    const count = b.furniture.length;
    if (index < count * 2) {
      const bunk = b.furniture[index % count]!;
      const tier = Math.floor(index / count);
      return { x: bunk.x + Math.floor((bunk.w - spriteW) / 2), y: tier === 0 ? bunk.y + 2 : bunk.y + bunk.h - spriteH - 2 };
    }
  }
  const overflowIdx = b.id === 'barracks' ? index - b.furniture.length * 2 : index;
  const spots: { x: number; y: number }[] = [];
  for (let y = interior.y + 1; y + spriteH <= interior.y + interior.h; y += spriteH + 1) {
    for (let x = interior.x + 1; x + spriteW <= interior.x + interior.w; x += spriteW + 1) {
      if (!blocked({ x, y, w: spriteW, h: spriteH })) spots.push({ x, y });
    }
  }
  if (spots.length === 0) return { x: interior.x + 1, y: interior.y + 1 };
  return spots[overflowIdx % spots.length]!;
}

/** Pixel position directly behind a building's desk (away from its door), or an interior perch if it has no desk. */
export function deskSeat(b: Building, slotIndex = 0, spriteW = 6, spriteH = 6): { x: number; y: number } {
  const interior = buildingInterior(b);
  const offset = slotIndex === 0 ? 0 : (slotIndex % 2 === 1 ? 1 : -1) * Math.ceil(slotIndex / 2) * (spriteW + 2);
  if ((b.id === 'factory' || b.id === 'treasury') && b.furniture.length > 0) {
    const desk = b.furniture[0]!;
    const doorAtBottom = b.door.y > b.bounds.y + b.bounds.h / 2;
    const y = doorAtBottom ? desk.y - spriteH - 1 : desk.y + desk.h + 1;
    const x = Math.max(interior.x + 1, Math.min(interior.x + interior.w - spriteW - 1, Math.round(desk.x + (desk.w - spriteW) / 2) + offset));
    return { x, y };
  }
  const x = Math.max(interior.x + 1, Math.min(interior.x + interior.w - spriteW - 1, interior.x + Math.floor((interior.w - spriteW) / 2) + offset));
  return { x, y: interior.y + 2 };
}
