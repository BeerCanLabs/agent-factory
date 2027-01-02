/**
 * AM3 (the user's decision): a notebook rotates when it reaches 10 MB or 90 days, whichever comes first. Factory-wide
 * policy, not per agent. The agent closes the current notebook as a read-only volume under `volumes/<name>/` of
 * $MEMORY_DIR; the factory keeps closed volumes in cold storage (the same mind prefix), never hydrates them on wake, and
 * fetches one when the agent asks by writing `<name>` into `.volume-requests/`. A rotating agent keeps its notebook's file
 * name (the new notebook replaces the old one in place).
 */
export const NOTEBOOK_ROTATION = { maxBytes: 10 * 1024 * 1024, maxDays: 90 } as const;
export const VOLUMES_DIR = 'volumes';
export const VOLUME_REQUESTS_DIR = '.volume-requests';
/** Copies that lost to another run's save, given back to the agent to bring together (RT9, AM6). */
export const MIND_MERGE_DIR = '.mind-merge';
const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const isVolumeName = (name: string): boolean => VOLUME_NAME.test(name) && !name.includes('..');

/** AM3: what every run is told about notebook rotation and volumes. */
export function notebookEnv(): Record<string, string> {
  return {
    FACTORY_NOTEBOOK_MAX_BYTES: String(NOTEBOOK_ROTATION.maxBytes),
    FACTORY_NOTEBOOK_MAX_DAYS: String(NOTEBOOK_ROTATION.maxDays),
    FACTORY_NOTEBOOK_VOLUMES_DIR: VOLUMES_DIR,
    FACTORY_VOLUME_REQUESTS_DIR: VOLUME_REQUESTS_DIR,
  };
}
