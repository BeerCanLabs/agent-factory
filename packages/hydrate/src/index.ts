/** Directory stand-in or object storage (`uri: s3://bucket`, `uri: gcs://bucket`, `uri: gs://bucket`). */
export type MindStore = {
  root: string;
  uri?: string;
  /** Access limited to this one mind (RT9), asked for again before it ends. Unset: the container's own identity. */
  access?: () => Promise<StorageAccess>;
};

/** A short-lived credential for one folder of the store (`scopedMemoryAccess` in the Property Manager makes them). */
export type StorageAccess =
  | { kind: 'aws'; accessKeyId: string; secretAccessKey: string; sessionToken: string; expiresAt: string }
  | { kind: 'gcp'; token: string; expiresAt: string };

export { NOTEBOOK_ROTATION, VOLUMES_DIR, VOLUME_REQUESTS_DIR, isVolumeName, notebookEnv } from './notebook.js';
export { Mind, openMind, type MindOptions, type SaveOutcome } from './mind.js';
export { gatekeeperEgressEnv } from './gatekeeper-egress-env.js';
export { FACTORY_STORE_URI, VersionConflictError, openObjects, type ObjectStore } from './objects.js';
export { safeName } from './archive.js';
export type { SkillPin } from './skill-packages.js';
export { waitForWork } from './wait-for-work.js';
