/** Directory stand-in or object storage (`uri: s3://bucket`, `uri: gcs://bucket`, `uri: gs://bucket`). */
export type MindStore = {
  root: string;
  uri?: string;
};

export { NOTEBOOK_ROTATION, VOLUMES_DIR, VOLUME_REQUESTS_DIR, isVolumeName, notebookEnv } from './notebook.js';
export { Mind, openMind, type MindOptions, type SaveOutcome } from './mind.js';
export { pullMind, pushMind } from './folder-copy.js';
export { gatekeeperEgressEnv } from './gatekeeper-egress-env.js';
