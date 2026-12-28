/**
 * LG1: what a new control plane reads while the old one still serves. Nothing here writes, and nothing it reads is
 * trusted: once the lease is held, the start runs as always and `GcsReadAhead` answers from memory only what the store
 * then says has not changed. A read that fails here is left to the start itself.
 */
import { docBackendFromUri } from '@beercanlabs/factory-bouncer';
import { checkpointSinkFromEnv, listLedgerWormKeys, occupiedSegmentsFromKeys, segmentWormUri, type GcsReadAhead, type SegmentRecord } from '@beercanlabs/factory-ledger';
import { readRunsAhead } from '@beercanlabs/factory-property-manager';
import { configBackendFromEnv } from '@beercanlabs/factory-registrar';

export const AUTH_DOCUMENT_URIS = [
  'FACTORY_PRINCIPALS_STORE_URI', 'FACTORY_GRANTS_STORE_URI', 'FACTORY_KEYS_STORE_URI', 'FACTORY_SPEAK_AS_STORE_URI', 'FACTORY_IDP_CONFIG_STORE_URI',
  'FACTORY_SETUP_STORE_URI', 'FACTORY_MCP_OAUTH_STORE_URI', 'FACTORY_SESSIONS_STORE_URI', 'FACTORY_REVOCATION_STORE_URI', 'FACTORY_RECOVERY_OUTBOX_URI',
] as const;

/** Folders of the state bucket the start reads by their own settings, not as files of the mount. */
export const READ_ELSEWHERE = ['auth', 'lease', 'runs'] as const;

const inBucket = (uri: string | undefined): uri is string => /^(gcs|gs):\/\//.test(uri?.trim() ?? '');

export async function readAhead(ahead: GcsReadAhead, env: NodeJS.ProcessEnv, dataDir: string, log: (message: string) => void): Promise<void> {
  const began = Date.now();
  const jobs: Array<[string, () => Promise<unknown>]> = [];
  const worm = env.FACTORY_LEDGER_WORM_URI;
  if (inBucket(worm)) {
    jobs.push(['the ledger', async () => {
      const segment = occupiedSegmentsFromKeys(await listLedgerWormKeys(worm)).at(-1) ?? 1;
      const uri = segmentWormUri(worm, segment > 1 ? ({ segment } as SegmentRecord) : undefined);
      await checkpointSinkFromEnv({ ...env, FACTORY_LEDGER_WORM_URI: uri }, undefined, undefined, { fetch: ahead.fetch })?.readAllRows?.();
    }]);
  }
  if (inBucket(env.FACTORY_RUNS_STORE_URI)) jobs.push(['runs', () => readRunsAhead(env.FACTORY_RUNS_STORE_URI!, { fetch: ahead.fetch })]);
  if (inBucket(env.FACTORY_CONFIG_STORE_URI)) jobs.push(['configurations', () => configBackendFromEnv(env.FACTORY_CONFIG_STORE_URI, '', undefined, undefined, undefined, { fetch: ahead.fetch }).loadAll()]);
  if (inBucket(env.FACTORY_DATA_STORE_URI)) jobs.push(['state files', () => ahead.documents(env.FACTORY_DATA_STORE_URI!, dataDir, READ_ELSEWHERE)]);
  for (const name of AUTH_DOCUMENT_URIS) {
    if (inBucket(env[name])) jobs.push([name, () => docBackendFromUri<unknown>(env[name], '', { gcs: { fetch: ahead.fetch } }).loadLatest()]);
  }
  await Promise.all(jobs.map(([what, read]) => read().catch((err) => log(`${what} could not be read ahead and will be read after the handover: ${err instanceof Error ? err.message : String(err)}`))));
  log(`read ahead ${ahead.counts.read} document(s) in ${Date.now() - began}ms, before asking for the lease`);
}
