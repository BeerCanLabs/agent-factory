import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { MindStore } from './index.js';

const at = (store: MindStore, prefix: string): string => {
  if (store.uri) throw new Error('only a folder store can be copied; a mind in an object store is read and saved with openMind (AM6)');
  return join(store.root, prefix);
};

/** @deprecated A plain copy between folders, for one control-plane test. It checks no version: use `openMind` (AM6). */
export function pushMind(store: MindStore, prefix: string, src: string): void {
  mkdirSync(at(store, prefix), { recursive: true });
  cpSync(src, at(store, prefix), { recursive: true });
}

/** @deprecated See `pushMind`. */
export function pullMind(store: MindStore, prefix: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  if (existsSync(at(store, prefix))) cpSync(at(store, prefix), dest, { recursive: true });
}
