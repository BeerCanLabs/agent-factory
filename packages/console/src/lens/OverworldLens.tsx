import React, { useEffect, useRef, useState } from 'react';
import { Header } from '../components/Header.js';
import { signInLocation } from './return-to.js';
import { bearerFromBff, createLensNeckClient, mountLensOverworld, parseHoldQuery } from '@beercanlabs/factory-overworld/lens';

/**
 * Overworld fills the area under the Lens shell bar (#623). It uses the shared session's BFF bearer.
 * A 401 pauses the compound and shows the session-expired overlay.
 */
export const OverworldLens: React.FC = () => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [expired, setExpired] = useState(false);
  const returnTo = typeof window === 'undefined' ? '/lens/overworld' : `${window.location.pathname}${window.location.search}`;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let stopped = false;
    let destroy = () => {};
    void (async () => {
      try {
        const session = await bearerFromBff(fetch);
        if (stopped) return;
        const client = createLensNeckClient({
          bearer: session.accessToken,
          apiOrigin: session.apiOrigin,
          forbiddenBearer: undefined,
        });
        const mounted = await mountLensOverworld(canvas, {
          client,
          holdId: parseHoldQuery(window.location.search),
          onSessionExpired: () => setExpired(true),
        });
        destroy = () => mounted.destroy();
        if (mounted.paused) setExpired(true);
      } catch (err) {
        if (!stopped) setExpired(true);
        if (err instanceof Error && err.name !== 'OverworldHttpError') {
          /* the overlay is the operator-facing state */
        }
      }
    })();
    return () => {
      stopped = true;
      destroy();
    };
  }, []);

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <Header onRefresh={() => {}} isRefreshing={false} activeHead="overworld" />
      <div className="relative flex-1 min-h-0 grid place-items-center bg-[#0f380f]">
        <canvas ref={canvasRef} aria-label="Overworld" />
        {expired && (
          <div role="alertdialog" aria-label="Session expired" className="absolute inset-0 grid place-items-center bg-black/70 text-white p-6 text-center">
            <div>
              <p className="text-lg font-semibold">Session expired</p>
              <p className="text-sm mt-2">Overworld is paused until you sign in again.</p>
              <a className="inline-block mt-4 underline" href={signInLocation(returnTo)}>Sign in</a>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
