import React, { Suspense } from 'react';
import { EmptyState } from './EmptyState.js';

/**
 * TSK-687 (GAP-527): a screen whose code is fetched when it is first opened, so the first page load carries only what
 * it shows. `name` is the component the module exports.
 */
export function lazyScreen<M extends Record<K, React.ComponentType<any>>, K extends keyof M & string>(load: () => Promise<M>, name: K): React.LazyExoticComponent<M[K]> {
  return React.lazy(async () => ({ default: (await load())[name] }));
}

/** A screen's code can be missing after the factory was updated under an open tab: say so, and offer the reload that fixes it. */
class LoadBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): React.ReactNode {
    if (!this.state.failed) return this.props.children;
    return <EmptyState title="This page did not open." body="The factory may have been updated since you opened the console. Reload to get the current version." action={{ label: 'Reload', onClick: () => window.location.reload() }} />;
  }
}

/** Give it a `key` that changes with the screen, so one that failed does not keep the next from opening. */
export const LazyArea: React.FC<{ children: React.ReactNode; quiet?: boolean }> = ({ children, quiet }) => (
  <LoadBoundary>
    <Suspense fallback={quiet ? null : <p role="status" className="p-6 text-xs text-slate-500">Opening...</p>}>{children}</Suspense>
  </LoadBoundary>
);
