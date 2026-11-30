# Overworld non-regression checklist (#625)

Automated checks live in `packages/console/src/lens/non-regression.test.tsx`. They render the Console views, keep Garrison (3D) as the only 3D head at `/garrison/`, and prove a signed-in switch from `/lens/overworld` to `/garrison/` to `/` does not ask for a second sign-in. They also prove the shell still forwards a Garrison document that contains `City2DMap`.

`BeerCanLabs/agent-garrison` is a separate private repository. This factory repo cannot compile it, so the steps below are the check that City2DMap and planned Tactical Satellite Mode are still present there, and that a real browser session survives a broken Overworld.

1. Sign in once on `factory.<domain>`.
2. Open `/lens/overworld`. The compound paints under the shell bar.
3. Open Garrison (3D) at `/garrison/`. The 3D view loads. The address is `/garrison/`, and the page does not ask you to sign in again.
4. Inside Garrison, open City2DMap (the hex overlay labeled Tactical 2D District Radar). It is still Garrison's map, not the Overworld.
5. In `BeerCanLabs/agent-garrison`, confirm these are still present and were not replaced by `packages/overworld`:
   - `apps/garrison-web/src/components/City2DMap.tsx` (`export function City2DMap`)
   - `apps/garrison-web/src/canvas/landscape/Surfaces.ts`
   - `ROADMAP.md` Phase 4 item **Tactical Satellite Mode** (orthographic top-down overview; still planned, not built by Overworld)
6. Open the Console at `/`. Fleet and the other sidebar views show factory data for the same person.
7. Stop the Overworld API or force its canvas to fail, then open `/garrison/` and `/`. Both still load, and the session is still the same person.
8. Garrison's 3D world is unchanged. Overworld has not written its topology rules into Garrison.

This checklist is not a deploy point.
