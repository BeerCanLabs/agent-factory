import { ModelAccessStore } from './model-access.js';
import { isDeploying, recoverInterruptedDeploys } from './apply.js';
import { TourSeenStore } from './first-sign-in.js';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { answerStateFilesFrom, Checkpointer, fenceStateFiles, FileLedger, GcsReadAhead, LedgerFencedError, LedgerLease, LeaseHeldError, SEAL_ROWS, SharedLease, StateFile, StateFileDamagedError, checkpointSinkFromEnv, dataDirFromEnv, genesisFromLedgerFile, historyGap, hydrateLedgerFromSink, leaseStoreFromEnv, listLedgerWormKeys, occupiedSegmentsFromKeys, openLedger, readSegment, recoverFailedLedger, secretValuesFromEnv, segmentWormUri, writeRestoredSegment, type SegmentRecord } from '@beercanlabs/factory-ledger';
import { providersFromEnv } from '@beercanlabs/factory-secrets-bind';
import { accessAuthFromEnv, authFromEnv, loadAsKeySetFromEnv, parseIssuerAliases, runTokensFromEnv } from '@beercanlabs/factory-auth';
import { logAsKeyStartupNotice } from './as-discovery.js';
import {
  configBackendFromEnv,
  GroupStore,
  TeamStore,
  loadCatalog,
  loadDynamicRegistry,
  mergeAgents,
  registryOf,
  VersionedConfigStore,
} from '@beercanlabs/factory-registrar';
import { cloudTaskLimit } from './capacity.js';
import { READ_ELSEWHERE, readAhead } from './standby.js';
import { createFactoryServer, createProbeServer, FactoryState, privateHealthProbeConfigured, relinkVendorModels } from './app.js';
import { sdkAwsCli } from './aws/sdk-cli.js';
import { sdkS3Reader } from './aws/s3-reader.js';
import { CheckStateLog, DeliveryLog } from './github-webhooks.js';
import { ConsoleDmStore } from './console-dm.js';
import { PrivacySettingsStore } from './privacy-settings.js';
import { HelperWakeLog, skipHandledWakes } from './helper-wakes.js';
import { removeHelperLeftovers } from './subagents.js';
import { grantExistingAgentsOnce } from './action-grants.js';
import { reconcileAddons } from './addons.js';
import { endSignIns } from './connections.js';
import { liveRuns, activeRun, assignPublicIpFromEnv, callbackPolicyFromEnv, checkHealth, cloudRunAddonHost, cloudRunRuntime, createRun, awsAddonApi, dockerAddonHost, dockerApi, ecsAddonHost, gcpCloudRunAddonApi, googleIdentityToken, dockerDeployProvider, dockerRuntime, ecsRuntime, FileMailboxStore, FileRunStore, restoreMailboxes, type PropertyManagerState, finishRun, memoryRuntime, migrateAgentIdentities, parseImageMap, parseJobMap, parseTaskMap, reconcileRuns, ReadyContainers, runtimeSecretPrefix, startQueuePollers, SYSTEM, type DeployProvider } from '@beercanlabs/factory-property-manager';
import { ReadyPoolSettings, readyPool } from './ready-pool.js';
import { fireScheduledAction, scheduleLedgerHash, scheduleRunOptions } from './schedules.js';
import { ensureFinleyRateSchedule } from './finley-rates.js';
import { refreshAdmittedFinleySoulOnStart, syncAdmittedFinleyOnStart } from './finley-admit.js';
import { refreshAdmittedManagerSoulOnStart } from './factory-manager-admit.js';
import { initTelemetry } from '@beercanlabs/factory-telemetry';
import { SpendTracker, type CloudCostSource, type ComputeSource } from '@beercanlabs/factory-budget';
import { isServiceTier } from '@beercanlabs/factory-executive';
import { IdpConfigStore, type IdpConfigDoc } from './idp-config.js';
import { SetupStore, type SetupDoc } from './setup-flow.js';
import { bootstrapTokenFromEnv } from './first-admin.js';
import { seedServiceKeys } from './service-key-seed.js';
import { McpOAuthStore, type McpOAuthDoc } from './mcp-oauth.js';
import { SessionStore, parseLoginAllowedOrigins, type SessionsDoc } from './login.js';
import { RevocationSet, type RevocationDoc } from './revocation-set.js';
import { LegacyCredentialUse } from './legacy-credential-use.js';
import { bootstrapAdmin, breakGlassSecretWriter, drainRecoveryOutbox, type RecoveryOutboxDoc } from './recover.js';
import { SpendAccountStore, settleOnEnd } from './spend-accounts.js';
import { ApiKeyStore, ApprovalStore, docBackendFromUri, isDamagedDocument, type ApiKeysDoc, GrantStore, PrincipalStore, SpeakAsGrantStore, type GrantsDoc, type PrincipalsDoc, type SpeakAsDoc } from '@beercanlabs/factory-bouncer';
import { FleetStateStore, auditFleetStateLoad } from './fleet-state.js';
import { ScheduleStore, createTimekeeper, type FireRequest } from '@beercanlabs/factory-timekeeper';
import { IdentityLinkStore } from './identity-links.js';
import { ChannelStore } from './channels.js';
import { PolicyStore, validatePolicy } from '@beercanlabs/factory-gatekeeper/policy';
import { busSinkFromEnv, createInspector, factoryMetrics, type Bus } from '@beercanlabs/factory-inspector';
import { attachEventStream } from './stream.js';
import { getSubscriptionCaps, holdUnrestoredLimits } from './subscription-caps.js';
import { getSubscriptionWindows } from './subscription-windows.js';
import { checkRegistry, migrateConfigs, pruneOrphans, pruneRefusal } from './config-store.js';
import { SystemsStore, systemCatalogIds, importFromEnv } from './systems.js';
import { seedBuiltinAiProviders } from './ai-providers.js';
import { syncPlatformCredentials } from './credentials.js';
import { checkFactoryBudgets, createTreasury } from './spend.js';
import { AwsComputeSource, AwsCostSource } from './aws/accountant.js';
import { dataExportLocationFromEnv } from './aws/data-export.js';
import { GcpComputeSource, GcpCostSource } from './gcp/accountant.js';
import { ModelStore } from './models.js';
import { loadSharedRuntime, resumeRuntimeRollout } from './agent-creation.js';
import { migrateConfigurationReleaseMetadata } from './updates.js';
import { startTransferSweeper } from './transfers.js';
import { stdoutAuthRequestLog } from './auth-method.js';

export {
  convertLegacyOwners,
  ZeroOrphanCutoverError,
  type ConvertLegacyOwnersOptions,
  type OwnerConversionResult,
  type OwnerConversionMapping,
  type OrphanRecord,
  type OwnerConversionRole,
  type MultiOwnerAmbiguityPolicy,
} from './migration-owners.js';

const PORT = parseInt(process.env.PORT || '8088', 10);
const AGENTS_ROOT = process.env.AGENTS_ROOT || fileURLToPath(new URL('../../../agents', import.meta.url));
const VERSION = '0.1.0';
const LEDGER_PATH = process.env.FACTORY_LEDGER_PATH || join(process.cwd(), 'data', 'ledger.jsonl');
const MEMORY_STORE = process.env.MEMORY_STORE_DIR || join(process.cwd(), 'data', 'mind');
const EPHEMERAL = process.env.MEMORY_EPHEMERAL_DIR || join(process.cwd(), 'data', 'ephemeral');
const IDLE_MS = parseInt(process.env.FACTORY_IDLE_MS || '3600000', 10);
// R1: the factory's own state is kept apart from the ledger when FACTORY_DATA_DIR is set.
const DATA_DIR = dataDirFromEnv();
const RUNS_DIR = process.env.FACTORY_RUNS_DIR || join(DATA_DIR, 'runs');
const REGISTRY_DIR = process.env.FACTORY_REGISTRY_DIR || join(DATA_DIR, 'registry');

// GAP-288 (fast start): where start-up time goes is logged, and the slow reads are not left to the AWS CLI.
const startupMarks: string[] = [];
const startupMark = (phase: string) => startupMarks.push(`${phase} ${Math.round(process.uptime() * 1000)}ms`);
startupMark('imports');
// The probe port answers 503 "starting" from the first moment and 200 once the main port listens, so the load balancer
// sees a refusal with a reason instead of a closed port, and never a healthy answer before the factory can serve.
let factoryReady = false;
const PROBE_PORT = parseInt(process.env.FACTORY_INTERNAL_HEALTH_PORT ?? '', 10);
const probeEnabled = privateHealthProbeConfigured();
if (probeEnabled) {
  createProbeServer(() => factoryReady).listen(PROBE_PORT, '0.0.0.0', () => console.log(`[control-plane] health probe listener on :${PROBE_PORT} (503 until ready)`));
}
// LG1: exactly one writer per ledger. The lease is held before any state is trusted, served or written; never share it with another process.
mkdirSync(dirname(LEDGER_PATH), { recursive: true });
const LEASE_TTL_MS = parseInt(process.env.FACTORY_LEDGER_LEASE_TTL_MS || '30000', 10);
const leaseLost = (why: string) => {
  console.error(`[control-plane] ledger lease lost (${why}); stopping before a second writer can tear the ledger`);
  process.exit(4);
};
const leaseStore = leaseStoreFromEnv();
let sharedLease: SharedLease | undefined;
/** Set once there is something to hand over; a request that comes earlier waits for it. */
let handOver: (() => void) | undefined;
let handOverAsked = false;
let releaseLease: () => Promise<void>;
/** Reads made before the lease was held, and every later write to Cloud Storage. Only where instances overlap. */
let ahead: GcsReadAhead | undefined;
if (leaseStore) {
  // Instances that do not share a disk, on a platform that starts the new one first: ask the old one to hand over.
  sharedLease = new SharedLease(leaseStore, {
    ttlMs: LEASE_TTL_MS,
    pollMs: 250,
    onLost: leaseLost,
    onHandOver: (to) => {
      console.log(`[control-plane] ${to} asked for the ledger lease`);
      handOverAsked = true;
      handOver?.();
    },
    log: (m) => console.log(`[control-plane] ${m}`),
  });
  // LG1: an old instance that wakes after another took over writes nothing: not a row, a state file or a document.
  const writer = () => sharedLease!.held;
  fenceStateFiles(writer);
  // The old one goes on serving while this one reads; it is asked to hand over only when there is little left to do.
  ahead = new GcsReadAhead({ mayWrite: writer });
  await readAhead(ahead, process.env, DATA_DIR, (m) => console.log(`[control-plane] ${m}`));
  startupMark('read-ahead');
  await sharedLease.acquire();
  sharedLease.keepAlive();
  ahead.takeOver();
  releaseLease = () => sharedLease!.release();
  console.log(`[control-plane] ledger lease held by ${sharedLease.holder} in ${leaseStore.description}`);
} else {
  const ledgerLease = new LedgerLease(`${LEDGER_PATH}.lease`, { ttlMs: LEASE_TTL_MS, onLost: (by) => leaseLost(`to ${by?.holder ?? 'unknown'}`) });
  try {
    ledgerLease.acquire();
  } catch (err) {
    if (!(err instanceof LeaseHeldError)) throw err;
    console.error(`[control-plane] ${err.message}`);
    process.exit(4);
  }
  ledgerLease.keepAlive();
  // Release on every exit (including refusals below) so the next start need not wait out the TTL. Only frees our own lease.
  process.on('exit', () => ledgerLease.release());
  releaseLease = async () => ledgerLease.release();
  console.log(`[control-plane] ledger lease held by ${ledgerLease.holder}`);
}
/** False once this process is handing over: its last rows are already on their way. */
let acceptingRows = true;
const mayAppend = sharedLease ? () => acceptingRows && sharedLease!.held : undefined;
startupMark('lease');
if (ahead && process.env.FACTORY_DATA_STORE_URI) {
  try {
    answerStateFilesFrom(await ahead.documents(process.env.FACTORY_DATA_STORE_URI, DATA_DIR, READ_ELSEWHERE));
    startupMark('state-files');
  } catch (err) {
    console.warn(`[control-plane] state files are read from the mounted directory: ${err instanceof Error ? err.message : String(err)}`);
  }
}
const gcs = ahead ? { fetch: ahead.fetch } : undefined;

// S3 reads at start-up go over one SDK client (the kernel packages shell out to the AWS CLI otherwise: a Python start per call).
// #726: every kernel AWS call (S3 writes and deletes, SQS, EventBridge) goes through the SDK, never an `aws` subprocess.
const awsCli = sdkAwsCli();
const s3Reader = [process.env.FACTORY_CONFIG_STORE_URI, process.env.FACTORY_LEDGER_WORM_URI].some((u) => u?.startsWith('s3://')) ? sdkS3Reader() : undefined;
// The configuration store is read-only to open and independent of the ledger: read it while the ledger is verified.
const configOpening = (async () => {
  try {
    return { store: await VersionedConfigStore.open(configBackendFromEnv(process.env.FACTORY_CONFIG_STORE_URI, join(DATA_DIR, 'config'), awsCli, s3Reader, join(DATA_DIR, 'config-cache.json'), gcs)) };
  } catch (err) {
    return { err };
  }
})();

function defaultPolicy() {
  if (!process.env.FACTORY_DEFAULT_POLICY) return undefined;
  let raw: { hosts?: unknown };
  try {
    raw = JSON.parse(process.env.FACTORY_DEFAULT_POLICY);
  } catch (err) {
    throw new Error(`FACTORY_DEFAULT_POLICY is not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const checked = validatePolicy(raw);
  // The field most likely to need a change is shown; the rest may hold settings that do not belong in a log.
  if (!checked.ok) throw new Error(`FACTORY_DEFAULT_POLICY is refused: ${checked.error}${/host/i.test(checked.error) ? ` (hosts is ${JSON.stringify(raw?.hosts)})` : ''}; correct the setting and start again`);
  return checked.policy;
}

mkdirSync(MEMORY_STORE, { recursive: true });
mkdirSync(EPHEMERAL, { recursive: true });
mkdirSync(REGISTRY_DIR, { recursive: true });

const staticAgents = loadCatalog(AGENTS_ROOT);
const dynamicAgents = loadDynamicRegistry(REGISTRY_DIR);
// A registry record replaces a baked static cartridge with the same id. The factory's own services (gatekeeper-ingress,
// Keymaster) are not agents and are not in this list.
const allAgents = mergeAgents(staticAgents, dynamicAgents);
const secretValues = new Set<string>(secretValuesFromEnv());

const inspector = createInspector();
// LG2: each segment has its own genesis and its own write-once checkpoint prefix.
// On serverless (Cloud Run) cold boots where LEDGER_PATH lives on fast local disk (/tmp/ledger.jsonl),
// restore any missing rows from the write-once checkpoint sink before opening and verifying FileLedger.
{
  const wormUri = process.env.FACTORY_LEDGER_WORM_URI;
  let occupied: number[] = [];
  try {
    occupied = occupiedSegmentsFromKeys(await listLedgerWormKeys(wormUri, s3Reader, awsCli));
  } catch (err) {
    console.error(`[control-plane] listing ledger checkpoint segments failed: ${err instanceof Error ? err.message : String(err)}`);
    console.error('[control-plane] refusing to open an empty ledger over a checkpoint sink that could not be read');
    process.exit(3);
  }
  let bootSegment = readSegment(LEDGER_PATH);
  const highestOccupied = occupied.at(-1) ?? 1;
  if (!bootSegment && highestOccupied > 1) {
    const restoreSink = checkpointSinkFromEnv({ ...process.env, FACTORY_LEDGER_WORM_URI: segmentWormUri(wormUri, { segment: highestOccupied } as never) }, s3Reader, awsCli, gcs);
    if (restoreSink) {
      try {
        const hydrated = await hydrateLedgerFromSink(LEDGER_PATH, restoreSink);
        if (hydrated > 0) console.log(`[control-plane] hydrated ${hydrated} ledger rows from WORM checkpoint sink segment ${highestOccupied}`);
      } catch (err) {
        console.error(`[control-plane] ledger hydration from WORM sink failed: ${err instanceof Error ? err.message : String(err)}`);
        console.error('[control-plane] refusing to open an empty ledger over a checkpoint sink that could not be read');
        process.exit(3);
      }
    }
    const genesis = genesisFromLedgerFile(LEDGER_PATH);
    if (genesis) {
      bootSegment = writeRestoredSegment(LEDGER_PATH, highestOccupied, genesis);
      console.warn(`[control-plane] restored missing ledger segment record for segment ${highestOccupied} from write-once checkpoints`);
    }
  }
  const bootSink = checkpointSinkFromEnv({ ...process.env, FACTORY_LEDGER_WORM_URI: segmentWormUri(wormUri, bootSegment) }, s3Reader, awsCli, gcs);
  if (bootSink) {
    try {
      const hydrated = await hydrateLedgerFromSink(LEDGER_PATH, bootSink);
      if (hydrated > 0) console.log(`[control-plane] hydrated ${hydrated} ledger rows from WORM checkpoint sink`);
    } catch (err) {
      console.error(`[control-plane] ledger hydration from WORM sink failed: ${err instanceof Error ? err.message : String(err)}`);
      console.error('[control-plane] refusing to open an empty ledger over a checkpoint sink that could not be read');
      process.exit(3);
    }
  }
}
/** LG2: a segment is sealed at this many rows, or when its month is over. */
const SEGMENT_ROWS = parseInt(process.env.FACTORY_LEDGER_SEGMENT_ROWS || '', 10) || SEAL_ROWS;
/** LG3: this month's spend must be known before anything runs. */
const monthStart = `${new Date().toISOString().slice(0, 7)}-01T00:00:00.000Z`;
const wormSegments = async () => occupiedSegmentsFromKeys(await listLedgerWormKeys(process.env.FACTORY_LEDGER_WORM_URI, s3Reader, awsCli));
const wormSinkOf = (record: SegmentRecord | undefined) =>
  checkpointSinkFromEnv({ ...process.env, FACTORY_LEDGER_WORM_URI: segmentWormUri(process.env.FACTORY_LEDGER_WORM_URI, record) }, s3Reader, awsCli, gcs);
const wormCopyOf = (segment: number) => wormSinkOf({ segment } as SegmentRecord);
const openSegments = () =>
  openLedger(LEDGER_PATH, {
    create: (o) => new FileLedger(LEDGER_PATH, { ...o, secrets: () => secretValues, mayWrite: mayAppend }),
    sinkOf: wormSinkOf, copyOf: wormCopyOf, occupied: wormSegments, digestDir: DATA_DIR, sealRows: SEGMENT_ROWS,
  });
let opened = await openSegments();
{
  // Never append on top of a chain that no longer verifies: that would launder the tampering.
  const { check } = opened;
  if (!check.ok) {
    // LG2: archive the failed ledger unchanged and continue in a new segment. A leftover recover seq from an
    // earlier recovery must not crash-loop a later restart; locked checkpoint objects are never deleted.
    console.error(`[control-plane] ledger integrity failure at seq ${check.firstBadSeq}: ${check.reason}`);
    let occupiedNow: number[] = [];
    try {
      occupiedNow = await wormSegments();
    } catch (err) {
      console.error(`[control-plane] listing ledger checkpoint segments failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(3);
    }
    const record = recoverFailedLedger(LEDGER_PATH, {
      failedAtSeq: check.firstBadSeq,
      failure: check.reason,
      reason: process.env.FACTORY_LEDGER_RECOVER_REASON,
    }, occupiedNow);
    opened = await openSegments();
    if (!opened.store) throw new Error('the new ledger segment does not verify');
    const carried = SpendTracker.fromLedger(opened.store.replay({ types: ['llm'] }), () => true).report();
    opened.store.append({
      agentId: 'factory', type: 'action', action: 'LEDGER_RECOVERY', actor: 'system:ledger', payloadSha256: record.genesis,
      carried: {
        day: carried.day,
        verifiedRows: opened.history.segments.reduce((n, s) => n + s.rows, 0),
        unverifiedRows: opened.history.segments.reduce((n, s) => n + s.unverified, 0),
        agents: Object.fromEntries(Object.entries(carried.agents).map(([id, w]) => [id, { dayUsd: w.day.usd, monthUsd: w.month.usd }])),
      },
    });
    console.warn(`[control-plane] ledger segment ${record.previous.segment} archived unchanged as ${record.previous.archive} (sha256 ${record.previous.archiveSha256}); recording continues in segment ${record.segment}`);
  } else if (process.env.FACTORY_LEDGER_RECOVER_SEQ) {
    console.warn('[control-plane] FACTORY_LEDGER_RECOVER_SEQ is set but the ledger verifies; ignoring it (remove the setting)');
  }
}
const ledgerStore = opened.store!;
startupMark('ledger-verified');
const ledger = inspector.tapLedger(ledgerStore);
const ledgerSink = opened.sink;

const dockerImages = parseImageMap(process.env.FACTORY_DOCKER_IMAGES);
let deployProvider: DeployProvider | undefined;
const deployProviderType = process.env.FACTORY_DEPLOY_PROVIDER || (process.env.FACTORY_RUNTIME === 'ecs' ? 'aws' : process.env.FACTORY_RUNTIME === 'cloudrun' ? 'gcp' : process.env.FACTORY_RUNTIME === 'docker' ? 'docker' : undefined);
if (deployProviderType === 'aws') {
  try {
    const { awsDeployProvider } = await import('@beercanlabs/factory-property-manager/aws/deploy');
    deployProvider = awsDeployProvider();
  } catch (err) {
    console.warn('[control-plane] failed to initialize AWS deploy provider:', err);
  }
} else if (deployProviderType === 'gcp') {
  try {
    const { gcpDeployProvider } = await import('@beercanlabs/factory-property-manager/gcp/deploy');
    deployProvider = gcpDeployProvider();
  } catch (err) {
    console.warn('[control-plane] failed to initialize GCP deploy provider:', err);
  }
} else if (deployProviderType === 'docker') {
  deployProvider = dockerDeployProvider(dockerImages);
}

/** Model names, providers and prices from FACTORY_MODEL_CATALOG; unset or malformed means none offered. */
function modelCatalogFromEnv(json: string | undefined): FactoryState['modelCatalog'] {
  if (!json?.trim()) return {};
  try {
    const raw = JSON.parse(json) as Record<string, { provider?: unknown; id?: unknown; region?: unknown; endpoint?: unknown; serviceTier?: unknown; price?: { inputPerMTok?: unknown; outputPerMTok?: unknown; cacheReadPerMTok?: unknown; cacheWritePerMTok?: unknown } }>;
    const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    const out: NonNullable<FactoryState['modelCatalog']> = {};
    for (const [name, m] of Object.entries(raw ?? {})) {
      if (!m || typeof m.provider !== 'string') continue;
      const p = m.price;
      // Keep the provider model id, region and endpoint (GAP-174): the store seeds from this, and the gatekeeper-egress
      // serves what the store holds.
      out[name] = {
        provider: m.provider,
        id: typeof m.id === 'string' && m.id ? m.id : name,
        ...(typeof m.region === 'string' ? { region: m.region } : {}),
        ...(typeof m.endpoint === 'string' ? { endpoint: m.endpoint } : {}),
        ...(isServiceTier(m.serviceTier) ? { serviceTier: m.serviceTier } : {}),
        ...(p && typeof p.inputPerMTok === 'number' && typeof p.outputPerMTok === 'number' ? {
              price: {
                inputPerMTok: p.inputPerMTok, outputPerMTok: p.outputPerMTok,
                ...(amount(p.cacheReadPerMTok) ? { cacheReadPerMTok: p.cacheReadPerMTok } : {}),
                ...(amount(p.cacheWritePerMTok) ? { cacheWritePerMTok: p.cacheWritePerMTok } : {}),
              },
            } : {}),
      };
    }
    return out;
  } catch (err) {
    console.warn('[control-plane] FACTORY_MODEL_CATALOG is not valid JSON; no models offered:', err);
    return {};
  }
}

const modelStore = new ModelStore(
  join(DATA_DIR, 'models', 'catalog.json'),
  modelCatalogFromEnv(process.env.FACTORY_MODEL_CATALOG),
  process.env.FACTORY_DEFAULT_MODEL || undefined,
);

// M6 (GAP-460): which agents may use which restricted models.
const modelAccess = new ModelAccessStore(join(DATA_DIR, 'models', 'access.json'));

const docOptions = { cli: awsCli, ...(gcs ? { gcs } : {}) };
const GROUPS_DIR = process.env.FACTORY_GROUPS_DIR || join(DATA_DIR, 'groups');
const groups = await GroupStore.open(GROUPS_DIR);
const teams = new TeamStore(process.env.FACTORY_TEAMS_DIR || join(DATA_DIR, 'teams'));
const principals = await PrincipalStore.open(
  docBackendFromUri<PrincipalsDoc>(process.env.FACTORY_PRINCIPALS_STORE_URI, join(DATA_DIR, 'auth', 'principals'), docOptions),
  { startDamaged: true },
);
const grants = await GrantStore.open(
  docBackendFromUri<GrantsDoc>(process.env.FACTORY_GRANTS_STORE_URI, join(DATA_DIR, 'auth', 'grants'), docOptions),
  {
    startDamaged: true,
    principals,
    knownGroups: (groupId) => Boolean(groups.getGroup(groupId)),
  },
);

const keys = await ApiKeyStore.open(
  docBackendFromUri<ApiKeysDoc>(process.env.FACTORY_KEYS_STORE_URI, join(DATA_DIR, 'auth', 'keys'), docOptions),
);
// S10 (#376): a fresh install's generated gatekeeper keys (FACTORY_SEED_KEY_*), registered by hash if absent. Unset on
// an existing deployment, so nothing happens there.
for (const r of await seedServiceKeys(keys)) {
  if (r.outcome === 'failed') console.error(`[control-plane] service key seed for ${r.owner} failed: ${r.error}`);
  else console.log(`[control-plane] service key seed for ${r.owner}: ${r.outcome}`);
}
const speakAs = await SpeakAsGrantStore.open(
  docBackendFromUri<SpeakAsDoc>(process.env.FACTORY_SPEAK_AS_STORE_URI, join(DATA_DIR, 'auth', 'speak-as'), docOptions),
);

const idpConfig = await IdpConfigStore.open(
  docBackendFromUri<IdpConfigDoc>(process.env.FACTORY_IDP_CONFIG_STORE_URI, join(DATA_DIR, 'auth', 'idp-config'), docOptions),
);
// #940: first-run setup (claim session, pending provider, lock).
const setup = await SetupStore.open(docBackendFromUri<SetupDoc>(process.env.FACTORY_SETUP_STORE_URI, join(DATA_DIR, 'auth', 'setup'), docOptions));
const mcpOAuthStore = await McpOAuthStore.open(
  docBackendFromUri<McpOAuthDoc>(process.env.FACTORY_MCP_OAUTH_STORE_URI, join(DATA_DIR, 'auth', 'mcp-oauth'), docOptions),
);
const factoryOrigin = process.env.FACTORY_FACTORY_ORIGIN?.trim();
if (factoryOrigin) {
  await mcpOAuthStore.ensureFirstPartyHeads(factoryOrigin).catch((err) => {
    // R2: a damaged sign-in store is reported and refuses changes; it does not stop the factory.
    if (!(err instanceof StateFileDamagedError) && !isDamagedDocument(err)) throw err;
    console.error(`[control-plane] first-party sign-in clients were not refreshed: ${(err as Error).message}`);
  });
}
const sessions = await SessionStore.open(
  docBackendFromUri<SessionsDoc>(process.env.FACTORY_SESSIONS_STORE_URI, join(DATA_DIR, 'auth', 'sessions'), docOptions),
);
const revocations = await RevocationSet.open(
  docBackendFromUri<RevocationDoc>(process.env.FACTORY_REVOCATION_STORE_URI, join(DATA_DIR, 'auth', 'revocations'), docOptions),
);
const providers = providersFromEnv();
const asKeys = await loadAsKeySetFromEnv(process.env, providers);
logAsKeyStartupNotice(process.env, asKeys);

// R1: finished runs older than a month move to monthly archives, once the factory answers and then once a day.
const runStore = await FileRunStore.open(RUNS_DIR, { gcsUri: process.env.FACTORY_RUNS_STORE_URI, ...gcs });
startupMark('runs-store');
const archiveRuns = async () => {
  try {
    const moved = await runStore.archive();
    if (moved) console.log(`[control-plane] archived ${moved} finished run(s)`);
  } catch (err) {
    console.error(`[control-plane] finished runs were not archived: ${err instanceof Error ? err.message : String(err)}`);
  }
};

const recoveryOutbox = docBackendFromUri<RecoveryOutboxDoc>(process.env.FACTORY_RECOVERY_OUTBOX_URI, join(DATA_DIR, 'auth', 'recovery-outbox'), docOptions);

const state: FactoryState & Pick<PropertyManagerState, 'mailboxStore'> = {
  agents: new Map(allAgents.map((a) => [a.id, a])),
  groups,
  teams,
  principals,
  grants,
  speakAs,
  modelStore,
  modelAccess,
  // §6.9 M3: the dynamic catalog gatekeeper-egress serves, so the admin chooses from what is actually offered.
  modelCatalog: modelStore.toEgressCatalog(),
  defaultModel: modelStore.getDefault() || process.env.FACTORY_DEFAULT_MODEL || undefined,
  registryDir: REGISTRY_DIR,
  ledger,
  inspector,
  deployProvider,
  policies: new PolicyStore(process.env.FACTORY_POLICIES_DIR || join(DATA_DIR, 'policies'), defaultPolicy()),
  approvals: new ApprovalStore(join(DATA_DIR, 'approvals')),
  fleetState: new FleetStateStore(join(DATA_DIR, 'fleet-state.json')),
  webhookDeliveries: new DeliveryLog(join(DATA_DIR, 'webhook-deliveries')),
  checkStates: new CheckStateLog(join(DATA_DIR, 'check-states')),
  helperWakes: new HelperWakeLog(join(DATA_DIR, 'helper-wakes.json')),
  consoleDms: new ConsoleDmStore(join(DATA_DIR, 'console-dms.json')),
  privacySettings: new PrivacySettingsStore(join(DATA_DIR, 'privacy-settings.json')),
  spendAccounts: new SpendAccountStore(join(DATA_DIR, 'spend-accounts.json')),
  ...(Number(process.env.FACTORY_SPEND_UPDATE_STEP_USD) > 0 ? { spendUpdateStepUsd: Number(process.env.FACTORY_SPEND_UPDATE_STEP_USD) } : {}),
  identityLinks: new IdentityLinkStore(join(DATA_DIR, 'identity-links')),
  channels: new ChannelStore(join(DATA_DIR, 'channels', 'channels.json')),
  tourSeen: new TourSeenStore(join(DATA_DIR, 'tour-seen.json')),
  // Only the gatekeeper-egress can write costUsd (stripped for other writers), so every priced llm row counts.
  spend: SpendTracker.fromLedger(ledger.replay({ types: ['llm'] }), () => true),
  secretValues,
  ledgerSink,
  gatekeeperIngressToken: process.env.GATEKEEPER_INGRESS_TOKEN,
  heartbeatTimeoutMs: parseInt(process.env.FACTORY_HEARTBEAT_TIMEOUT_MS || '90000', 10),
  // GAP-176: heartbeats are judged from this process's start, not across the gap a stop-then-start deploy leaves.
  healthSince: Date.now(),
  // #605: whether the private probe listener opened above is configured. Health returns the boolean only.
  privateHealthProbe: probeEnabled,
  maxRssMb: parseInt(process.env.FACTORY_MAX_RSS_MB || '0', 10),
  cloudTaskLimit: cloudTaskLimit(process.env.FACTORY_CLOUD_TASK_LIMIT),
  crashLoopThreshold: parseInt(process.env.FACTORY_CRASH_LOOP_THRESHOLD || '3', 10),
  auth: authFromEnv(),
  keys,
  // #606: the same PutSecretValue writer as --reseed-break-glass. Unset id refuses rotation (no split-brain).
  ...(process.env.FACTORY_BREAK_GLASS_SECRET_ID?.trim()
    ? { writeBreakGlassSecret: breakGlassSecretWriter(process.env.FACTORY_BREAK_GLASS_SECRET_ID) }
    : {}),
  idpConfig,
  setup,
  mcpOAuthStore,
  sessions,
  revocations,
  // §6.12 A2: FACTORY_ACCESS_TEAM_DOMAIN + FACTORY_ACCESS_AUD; unset disables Access identity (bearer tokens only).
  access: accessAuthFromEnv(),
  version: VERSION,
  providers,
  // GAP-261: a charged run that ends, however it ends, reports its plan's spend.
  runs: Object.assign(runStore, {
    onChange: (run: Parameters<typeof inspector.publishRun>[0]) => {
      inspector.publishRun(run);
      settleOnEnd(state)(run);
    },
  }),
  // #601: FACTORY_RUN_TOKEN_ALG defaults unset (HS256).
  runTokens: runTokensFromEnv(process.env, asKeys),
  // CF6: new agents are created from a configuration, not registered from a repository. Agents already registered are untouched.
  newAgentsFromConfigurationOnly: true,
  repositoryAgentIds: new Set((process.env.FACTORY_REPOSITORY_AGENT_IDS ?? '').split(',').map((v) => v.trim()).filter(Boolean)),
  // RT1: the pinned shared runtime new agents run on. Unset, no agent can be created from a configuration.
  sharedRuntime: loadSharedRuntime(REGISTRY_DIR, process.env),
  ...(process.env.FACTORY_WORKSPACE_IMAGE ? { workspaceImage: process.env.FACTORY_WORKSPACE_IMAGE } : {}),
  mind: { store: { root: MEMORY_STORE, uri: process.env.MEMORY_STORE_URI } },
  callbacks: callbackPolicyFromEnv(),
  publicBaseUrl: process.env.FACTORY_PUBLIC_BASE_URL || undefined,
  loginBaseUrl: process.env.FACTORY_LOGIN_BASE_URL || undefined,
  loginAllowedOrigins: parseLoginAllowedOrigins(process.env.FACTORY_LOGIN_ALLOWED_ORIGINS),
  consoleBaseUrl: parseLoginAllowedOrigins(process.env.FACTORY_CONSOLE_BASE_URL)[0],
  corsDeniedOrigins: parseLoginAllowedOrigins(process.env.FACTORY_CORS_DENIED_ORIGINS),
  asIssuer: process.env.FACTORY_AS_ISSUER || undefined,
  asIssuerAliases: parseIssuerAliases(process.env.FACTORY_AS_ISSUER_ALIASES),
  asKeys,
  // Front-door Phase 0: one JSON line per request naming its verified sign-in method (no secrets). Off with FACTORY_AUTH_REQUEST_LOG=off.
  legacyCredentialUse: new LegacyCredentialUse(),
  ...((process.env.FACTORY_AUTH_REQUEST_LOG ?? '').toLowerCase() === 'off' ? {} : { authRequestLog: stdoutAuthRequestLog }),
  publicUrl: process.env.FACTORY_PUBLIC_URL || process.env.FACTORY_URL || 'http://control-plane.factory.internal:8088',
  gatekeeperEgressUrl: process.env.FACTORY_GATEKEEPER_EGRESS_URL,
  gatekeeperEgressToken: process.env.FACTORY_GATEKEEPER_EGRESS_TOKEN,
  gatekeeperEgressHeldSecrets: new Set((process.env.FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS ?? '').split(',').map((s) => s.trim()).filter(Boolean)),
  runtimeSecretPrefix: runtimeSecretPrefix(),
  idleMs: IDLE_MS,
  idleTimers: new Map(),
  mailboxes: new Map(),
  // AM7: messages an agent has not confirmed are kept, so a restart loses none.
  mailboxStore: new FileMailboxStore(join(DATA_DIR, 'mailboxes')),
  gatekeeperIngressUrl: process.env.GATEKEEPER_INGRESS_URL,
  addonsDir: process.env.FACTORY_ADDONS_DIR || join(DATA_DIR, 'addons'),
  githubReposDir: join(DATA_DIR, 'github-repos'),
  // §6.20 (TSK-514): the add-on host. Docker on compose; ECS and Cloud Run follow (TSK-516, TSK-517). Off with FACTORY_ADDONS=off.
  ...(process.env.FACTORY_ADDONS !== 'off' && process.env.FACTORY_RUNTIME === 'docker'
    ? {
        addonHost: dockerAddonHost({
          api: dockerApi(process.env.DOCKER_HOST || 'unix:///var/run/docker.sock'),
          network: process.env.FACTORY_DOCKER_ADDON_NETWORK || process.env.FACTORY_DOCKER_NETWORK || 'factory-agents',
          memoryMb: parseInt(process.env.FACTORY_DOCKER_ADDON_MEMORY_MB || '512', 10),
        }),
      }
    : {}),
  // §6.20 (TSK-516): on AWS the landing zone names the place (FACTORY_ADDON_HOST=ecs and the FACTORY_ADDON_* settings).
  ...(process.env.FACTORY_ADDONS !== 'off' && process.env.FACTORY_ADDON_HOST === 'ecs'
    ? {
        addonHost: ecsAddonHost({
          api: awsAddonApi(process.env.AWS_REGION),
          cluster: process.env.FACTORY_ECS_CLUSTER || '',
          subnets: (process.env.FACTORY_ADDON_ECS_SUBNETS || '').split(',').filter(Boolean),
          securityGroups: (process.env.FACTORY_ADDON_ECS_SECURITY_GROUPS || '').split(',').filter(Boolean),
          fileSystemId: process.env.FACTORY_ADDON_EFS_ID || '',
          namespaceId: process.env.FACTORY_ADDON_NAMESPACE_ID || '',
          namespaceName: process.env.FACTORY_ADDON_NAMESPACE_NAME || '',
          executionRoleArn: process.env.FACTORY_ADDON_EXECUTION_ROLE_ARN || '',
          taskRoleArn: process.env.FACTORY_ADDON_TASK_ROLE_ARN || '',
          logGroup: process.env.FACTORY_LOG_GROUP || '',
          region: process.env.AWS_REGION || 'us-east-1',
          family: process.env.FACTORY_ADDON_FAMILY || 'factory',
        }),
      }
    : {}),
  // §6.20 (TSK-517 / TSK-561): on GCP the landing zone configures Cloud Run v2 add-on services.
  ...(process.env.FACTORY_ADDONS !== 'off' && process.env.FACTORY_ADDON_HOST === 'cloudrun'
    ? {
        addonHost: cloudRunAddonHost({
          api: gcpCloudRunAddonApi({
            projectId: process.env.FACTORY_GCP_PROJECT || '',
            region: process.env.FACTORY_GCP_REGION || 'us-central1',
          }),
          projectId: process.env.FACTORY_GCP_PROJECT || '',
          projectNumber: process.env.FACTORY_GCP_PROJECT_NUMBER || '',
          region: process.env.FACTORY_GCP_REGION || 'us-central1',
          servicePrefix: process.env.FACTORY_ADDON_FAMILY || 'factory-prod',
          identities: {
            ensure: async (name) => (await import('@beercanlabs/factory-property-manager/gcp/iam')).provisionAddonServiceAccount(name, process.env.FACTORY_ADDON_DATA_BUCKET || ''),
            remove: async (name) => (await import('@beercanlabs/factory-property-manager/gcp/iam')).deleteAddonServiceAccount(name, process.env.FACTORY_ADDON_DATA_BUCKET || ''),
          },
          identityToken: googleIdentityToken,
          vpcNetwork: process.env.FACTORY_GCP_VPC_NETWORK || '',
          subnet: process.env.FACTORY_GCP_SERVICES_SUBNET || '',
          dataBucket: process.env.FACTORY_ADDON_DATA_BUCKET || '',
        }),
      }
    : {}),
  runtime:
    process.env.FACTORY_RUNTIME === 'docker'
      ? dockerRuntime({
          api: dockerApi(process.env.DOCKER_HOST || 'unix:///var/run/docker.sock'),
          images: dockerImages,
          sharedImage: process.env.FACTORY_RUNTIME_IMAGE,
          network: process.env.FACTORY_DOCKER_NETWORK || 'factory-agents',
          mindVolume: process.env.FACTORY_DOCKER_MIND_VOLUME,
          ensureMindPath: (prefix) => mkdirSync(join(MEMORY_STORE, prefix), { recursive: true }),
          memoryMb: parseInt(process.env.FACTORY_DOCKER_MEMORY_MB || '512', 10),
        })
      : process.env.FACTORY_RUNTIME === 'ecs'
      ? ecsRuntime({
          cluster: process.env.FACTORY_ECS_CLUSTER || '',
          taskMap: parseTaskMap(process.env.FACTORY_ECS_TASKS),
          subnets: (process.env.FACTORY_ECS_SUBNETS || '').split(',').filter(Boolean),
          securityGroups: (process.env.FACTORY_ECS_SECURITY_GROUPS || '').split(',').filter(Boolean),
          assignPublicIp: assignPublicIpFromEnv(process.env.FACTORY_ECS_ASSIGN_PUBLIC_IP),
        })
      : process.env.FACTORY_RUNTIME === 'cloudrun'
      ? cloudRunRuntime({
          projectId: process.env.FACTORY_GCP_PROJECT || '',
          region: process.env.FACTORY_GCP_REGION || 'us-central1',
          jobMap: parseJobMap(process.env.FACTORY_CLOUDRUN_JOBS),
        })
      : memoryRuntime({
          store: { root: MEMORY_STORE, uri: process.env.MEMORY_STORE_URI },
          ephemeralRoot: EPHEMERAL,
          workerCommand: (agent) => {
            if (process.env.FACTORY_SPAWN_WORKERS === '0') return undefined;
            if (agent.localCommand?.length) {
              const [cmd, ...args] = agent.localCommand;
              return { cmd, args };
            }
            return undefined;
          },
          onExit: (_agent, code, ctx) => {
            void finishRun(state, ctx.runId, code === 0 ? 'DONE' : 'FAILED', {
              actor: SYSTEM.runtime,
              exitCode: code,
              ...(code === 0 ? {} : { error: `exit ${code}` }),
            });
          },
        }),
};
// LG1: an instance that lost the lease while it stood still answers nothing.
if (sharedLease) state.mayServe = () => sharedLease!.held;
auditFleetStateLoad(state);
// LG3: before anything can start a run.
// Rebuilt now, from last month's rows on: the first request must not wait for it.
getSubscriptionCaps(state);
getSubscriptionWindows(state);
await holdUnrestoredLimits(state, historyGap(opened.history, monthStart));

// Configuration-hosted agents have no cartridge release. Drop leftover SemVer fields (for example
// Chuck / finley still carrying SM-finley 1.1.0 notes) and rewrite only records that changed.
const clearedReleaseMetadata = migrateConfigurationReleaseMetadata(state.agents.values(), (agent) => registryOf(state).update(agent));
if (clearedReleaseMetadata.length) {
  console.log(`[control-plane] cleared stale cartridge release metadata: ${clearedReleaseMetadata.join(', ')}`);
}

process.env.FACTORY_STARTED_AT = String(Date.now());

if (state.runTokens.ephemeral && state.runTokens.alg === 'ES256') {
  console.warn('[control-plane] FACTORY_RUN_TOKEN_KEY unset: HS256 run tokens minted before FACTORY_RUN_TOKEN_ALG=ES256 cannot be verified after restart');
} else if (state.runTokens.ephemeral) {
  console.warn('[control-plane] FACTORY_RUN_TOKEN_KEY unset: run tokens die with this process');
}

const telemetry = initTelemetry('factory-control-plane', VERSION);
state.metrics = factoryMetrics(telemetry.meter, () => state.runs.list({ active: true }).map((r) => r.state));

// §6.14 SK3, §6.13 R1: the deployment configuration store is read once here and written only on change; API reads are
// served from memory. If it cannot be read, the factory runs as before without it (the API reports it unavailable)
// rather than starting empty and re-numbering versions that already exist.
const configOpened = await configOpening;
if ('store' in configOpened) state.configs = configOpened.store;
else console.error(`[control-plane] configuration store unavailable: ${configOpened.err instanceof Error ? configOpened.err.message : String(configOpened.err)}`);
startupMark('config-store');
// GAP-573: helper runs an earlier release saved as agents go first, so nothing below takes them for agents.
try {
  await removeHelperLeftovers(state);
} catch (err) {
  console.error(`[control-plane] leftovers of helper runs not removed: ${err instanceof Error ? err.message : String(err)}`);
}
// GAP-060: archive policies and remove configuration records of ids that are not agents, before migration can copy
// them. Refused (nothing touched) unless the registry was read in full and the known agents look complete.
try {
  await pruneOrphans(state, { builtinIds: staticAgents.map((a) => a.id), registry: checkRegistry(REGISTRY_DIR) });
} catch (err) {
  console.error(`[control-plane] orphan prune failed: ${err instanceof Error ? err.message : String(err)}`);
}
if (state.configs) {
  try {
    const migrated = await migrateConfigs(state, [...dynamicAgents.map((a) => a.id).filter((id) => state.agents.has(id)), ...state.policies.ids()]);
    console.log(`[control-plane] configuration store ${state.configs.description}: ${state.configs.agentIds().length} agents, ${migrated.length} migrated`);
  } catch (err) {
    console.error(`[control-plane] configuration migration failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// §6.3.1 E10, §6.13 R1: Systems as factory data
const SYSTEMS_DIR = process.env.FACTORY_SYSTEMS_DIR || join(DATA_DIR, 'systems');
try {
  state.systems = await SystemsStore.open(SYSTEMS_DIR, ledger);
  const catalog = state.systems;
  // E4-S4: an agent's <SYSTEM>_BASE_URL follows the catalog.
  state.systemCatalogIds = () => systemCatalogIds(catalog);
  // GAP-068 migration: the deployment's existing routes, recorded once as approved systems (never overwrites).
  {
    const { imported, skipped } = await importFromEnv(state.systems, process.env.FACTORY_SYSTEMS_IMPORT, 'migration:landing-zone');
    if (imported.length) console.log(`[control-plane] systems imported from the deployment: ${imported.join(', ')}`);
    for (const s of skipped) console.error(`[control-plane] system not imported: ${s}`);
  }
  const seeded = await seedBuiltinAiProviders(state.systems).catch((err) => (console.error(`[control-plane] built-in AI providers not seeded: ${err instanceof Error ? err.message : String(err)}`), []));
  if (seeded.length) console.log(`[control-plane] built-in AI providers seeded: ${seeded.join(', ')}`);
  // GAP-182: admitted vendor models take their vendor's provider, endpoint and credential (repairs earlier admissions).
  const relinked = relinkVendorModels(state);
  if (relinked.length) console.log(`[control-plane] vendor models re-linked to their vendor: ${relinked.join(', ')}`);
  syncPlatformCredentials(state);
  console.log(`[control-plane] systems store: ${state.systems.list().length} systems available`);
  startupMark('systems');
} catch (err) {
  console.error(`[control-plane] systems store initialization failed: ${err instanceof Error ? err.message : String(err)}`);
}

const recoveredDeploys = recoverInterruptedDeploys(state);
skipHandledWakes(state); // GAP-578: this first pass may end a run that helper wakes wait behind
await reconcileRuns(state);
await reconcileAddons(state);
startupMark('reconciled');
// GAP-263: re-scope existing agent roles. In the background; it never throws. It retires nothing when the registry
// may be incomplete (the same guard as pruneOrphans), and re-checks membership right before each retire, so an agent
// registered, re-created or mid-deploy meanwhile keeps its role.
void migrateAgentIdentities(state.agents.values(), deployProvider, {
  retireRefusal: pruneRefusal(new Set(state.agents.keys()), staticAgents.map((a) => a.id), checkRegistry(REGISTRY_DIR)),
  isRegistered: (id) => state.agents.has(id) || isDeploying(state, id),
});

setInterval(() => void checkHealth(state), 15_000).unref();
// S3b (D15): roll back ownership transfers left pending past their 7-day TTL.
startTransferSweeper(state);
// S6: FACTORY_BOOTSTRAP_ADMIN only while zero human admins exist; queued out-of-band recovery rows join the ledger.
state.bootstrapAdmin = 'unset';
// #865: the one-time first-admin token (digest and expiry only), consumed through POST /api/v1/setup/bootstrap.
state.bootstrapToken = bootstrapTokenFromEnv();
try {
  const boot = await bootstrapAdmin({ principals, grants, ledger: state.ledger }, process.env.FACTORY_BOOTSTRAP_ADMIN);
  state.bootstrapAdmin = boot;
  if (boot !== 'unset') console.log(`[control-plane] FACTORY_BOOTSTRAP_ADMIN ${boot}`);
} catch (err) {
  console.error(`[control-plane] bootstrap admin failed: ${err instanceof Error ? err.message : String(err)}`);
}
const drainRecovery = () =>
  drainRecoveryOutbox({
    outbox: recoveryOutbox,
    ledger: state.ledger,
    reload: async () => {
      await principals.reload();
      await grants.reload();
      await keys.reload();
    },
  })
    .then((n) => (n ? console.log(`[control-plane] applied ${n} lockout recovery row(s)`) : undefined))
    .catch((err) => console.error(`[control-plane] recovery outbox: ${err instanceof Error ? err.message : String(err)}`));
await drainRecovery();
setInterval(() => void drainRecovery(), 30_000).unref();
// RT7: containers kept waiting. Looked after only while this process is the one that writes.
state.readyPool = new ReadyPoolSettings(join(DATA_DIR, 'ready-pool.json'));
state.ready = new ReadyContainers(state, {
  file: join(DATA_DIR, 'ready-containers.json'),
  active: () => acceptingRows && (sharedLease?.held ?? true),
  isDeploying: (id) => isDeploying(state, id),
  pool: readyPool(state),
});
setInterval(() => void state.ready!.tick(), 15_000).unref();
if (state.runtime.status) {
  setInterval(() => void reconcileRuns(state), 15_000).unref();
}

const checkpointer = ledgerSink ? new Checkpointer(ledger, ledgerSink, sharedLease ? { mayWrite: () => sharedLease!.renew() } : {}) : undefined;
const checkpointFailed = (err: unknown) => {
  state.metrics?.checkpointFailures.add(1);
  console.error(`[control-plane] ledger checkpoint failed: ${err instanceof Error ? err.message : String(err)}`);
};
let bus: Bus | undefined;
if (checkpointer) {
  await checkpointer.init(opened.anchors);
  const every = parseInt(process.env.FACTORY_LEDGER_CHECKPOINT_SECONDS || '300', 10) * 1000;
  setInterval(() => void checkpointer.flush().catch(checkpointFailed).then(() => sealWhenDue()), every).unref();
} else {
  console.warn('[control-plane] FACTORY_LEDGER_WORM_URI unset: ledger is hash-chained but has no write-once anchor');
}
/**
 * LG2: seal the live segment when it is full or its month is over. Every row is in the write-once store first, and
 * nothing is appended between that and the move, which happen without giving up the thread.
 */
let sealing = false;
const sealWhenDue = async () => {
  if (sealing || !acceptingRows || !ledgerStore.sealDue(SEGMENT_ROWS)) return;
  sealing = true;
  try {
    const next = checkpointer ? Math.max(...(await wormSegments()), opened.record?.segment ?? 1) + 1 : undefined;
    for (let attempt = 0; attempt < 20; attempt++) {
      await checkpointer?.drain();
      if (!acceptingRows) return;
      if (checkpointer && checkpointer.shippedTo < ledgerStore.head().seq) continue;
      // One object for the whole segment: a start without this disk reads it for last month's spend.
      await checkpointer?.merge().catch((err) => console.error(`[control-plane] ledger checkpoints were not merged: ${err instanceof Error ? err.message : String(err)}`));
      if (!acceptingRows || (checkpointer && checkpointer.shippedTo < ledgerStore.head().seq)) continue;
      const record = ledgerStore.seal(next, DATA_DIR);
      opened.record = record;
      const sink = wormSinkOf(record);
      if (checkpointer && sink) {
        checkpointer.continueIn(sink);
        state.ledgerSink = sink;
      }
      console.log(`[control-plane] ledger segment ${record.previous.segment} sealed as ${record.previous.archive}; recording continues in segment ${record.segment}`);
      return;
    }
  } catch (err) {
    console.error(`[control-plane] the ledger segment was not sealed and stays live: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    sealing = false;
  }
};
if (!checkpointer) setInterval(() => void sealWhenDue(), 60_000).unref();
/** Sealed segments are checked after the start, in their own thread: they are never appended to, so nothing waits for it. */
const checkSegments = async () => {
  const all = await ledgerStore.verifyAll(async (segment) => (await wormCopyOf(segment)?.list()) ?? []);
  for (const bad of all.segments.filter((s) => !s.ok)) {
    console.error(`[control-plane] ledger segment ${bad.segment} does not verify: ${bad.reason}`);
    if (!ledgerStore.seen(`LEDGER_SEGMENT_DAMAGED:${bad.segment}`)) ledger.append({ agentId: 'factory', type: 'action', action: `LEDGER_SEGMENT_DAMAGED:${bad.segment}`, actor: 'system:ledger' });
  }
};
setTimeout(() => void checkSegments().catch((err) => console.error(`[control-plane] checking sealed ledger segments: ${err instanceof Error ? err.message : String(err)}`)), 5000).unref();
/** What must be on its way before this process stops being the writer. */
const shipLast = async () => {
  await checkpointer?.drain();
};
/** A person's token at another service must not outlive this process unrecorded (GAP-572). Before the lease goes: it adds rows. */
const lastSignIns = () => endSignIns(state, 5000);
const lastEvents = () => bus?.close().catch(() => undefined);
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => void (state.stopping = true, lastSignIns()).then(shipLast).catch(checkpointFailed).then(releaseLease).catch(() => undefined).then(lastEvents).catch(() => undefined).finally(() => process.exit(0)));
}

const busSink = busSinkFromEnv(process.env, awsCli);
if (busSink) bus = inspector.attachBus(busSink, { onDropped: (n) => state.metrics?.eventsDropped.add(n) });

const schedulesPath = process.env.FACTORY_SCHEDULES_PATH || join(DATA_DIR, 'schedules.json');
const schedules = new ScheduleStore(schedulesPath);
state.schedules = schedules;
if (!schedules.damaged) ensureFinleyRateSchedule(schedules);

// §6.15 Accountant: cloud spend, ECS / Cloud Run compute inventory, and factory budgets.
const budgetsPath = process.env.FACTORY_BUDGETS_PATH || join(DATA_DIR, 'budgets.json');
const accountantRoleArn = process.env.FACTORY_ACCOUNTANT_ROLE_ARN;
const ecsCluster = process.env.FACTORY_ECS_CLUSTER;

let cloudSource: CloudCostSource | undefined;
let computeSource: ComputeSource | undefined;
if (accountantRoleArn) {
  try {
    const dataExport = dataExportLocationFromEnv();
    if (!dataExport.ok && dataExport.error) console.error(`[accountant] ${dataExport.error}; Cost Explorer remains the spend source`);
    cloudSource = AwsCostSource.fromRole(accountantRoleArn, dataExport.ok ? dataExport.location : undefined);
    if (ecsCluster) {
      computeSource = AwsComputeSource.fromRole(accountantRoleArn, ecsCluster);
    }
  } catch (err) {
    console.error(`[control-plane] accountant initialization failed: ${err instanceof Error ? err.message : String(err)}`);
  }
} else if (process.env.FACTORY_GCP_PROJECT) {
  try {
    cloudSource = GcpCostSource.fromEnv();
    computeSource = GcpComputeSource.fromEnv();
  } catch (err) {
    console.error(`[control-plane] GCP accountant initialization failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
const treasury = createTreasury({ cloud: cloudSource, compute: computeSource, budgetsPath });
if (!treasury.budgets.current() && treasury.budgets.damaged === undefined) {
  treasury.budgets.set({ totalMonthUsd: 300 }, SYSTEM.policy);
}
state.treasury = treasury;
setInterval(() => void checkFactoryBudgets(state).catch((e) => console.error(`[accountant] budget check: ${e instanceof Error ? e.message : String(e)}`)), 60 * 60_000).unref();

// GAP-412: after policies, registry, and ledger are loaded, repair an already-admitted Chuck before serving.
syncAdmittedFinleyOnStart(state);
// GAP-416: refresh an unedited shipped Chuck soul before serving, so he can read budgets, approvers, and roles.
await refreshAdmittedFinleySoulOnStart(state);
// GAP-413: refresh an unedited shipped Manager soul before serving, so an upgrade hands Chuck the opening budget guide.
await refreshAdmittedManagerSoulOnStart(state);

// E11: before any request is served. It reads what each agent's skills declare, so not without the configuration store.
if (state.configs) {
  try {
    const granted = grantExistingAgentsOnce(state);
    if (granted.length) console.log(`[control-plane] approved the declared actions of ${granted.length} existing agent(s): ${granted.join(', ')}`);
  } catch (err) {
    // Fails closed: those agents' actions wait for approval, and the next start tries again.
    console.error(`[control-plane] existing agents' actions not approved: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const server = createFactoryServer(state);
// AM7: before any request is served, and after everything a run needs is in place: it may wake agents.
await restoreMailboxes(state);
const stream = attachEventStream(server, state, inspector);
startQueuePollers(state.agents.values(), (id, o) => createRun(state, id, o), awsCli);
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[control-plane] listening on :${PORT} with ${state.agents.size} cartridges`);
  // S16 (D22): load balancers and container health checks probe the private port opened at the top; healthy from here on.
  factoryReady = true;
  answerStateFilesFrom();
  if (ahead) console.log(`[control-plane] since the handover: ${ahead.counts.read} document(s) read, ${ahead.counts.unchanged} unchanged`);
  ahead?.done();
  startupMark('listening');
  console.log(`[control-plane] startup (ms since process start): ${startupMarks.join(', ')}`);
  // GAP-574: only now, because an activation smoke run calls back here.
  void resumeRuntimeRollout(state, recoveredDeploys).catch((err) => console.error(`[control-plane] runtime rollout not resumed: ${err instanceof Error ? err.message : String(err)}`));
  void archiveRuns();
  setInterval(archiveRuns, 86_400_000).unref();
});

// LG1: a starting instance asked for the lease. Stop taking requests, ship the last rows, free the lease, then stand by:
// exiting instead would make the platform start this release again beside its successor.
handOver = () => {
  handOver = undefined;
  state.stopping = true;
  void (async () => {
    const lateRow = (err: unknown) => {
      if (!(err instanceof LedgerFencedError)) throw err;
      console.warn('[control-plane] a row was refused while handing over');
    };
    process.on('unhandledRejection', lateRow);
    process.on('uncaughtException', lateRow);
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const client of stream.clients) client.terminate();
    // A run waiting for a message is told there is none, and asks the new instance.
    const settle = setInterval(() => {
      for (const queue of state.mailboxes?.values() ?? []) for (const answer of queue.waiters.splice(0)) answer(null);
      server.closeIdleConnections();
    }, 50);
    // An answer that takes longer than this was never given: the caller asks the new instance.
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))]);
    clearInterval(settle);
    await lastSignIns();
    server.closeAllConnections();
    acceptingRows = false;
    for (let attempt = 1; ; attempt++) {
      try {
        await shipLast();
        break;
      } catch (err) {
        checkpointFailed(err);
        if (attempt === 30) break;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    // Before the lease goes: after it, nothing here may run beside the new instance.
    await lastEvents();
    await releaseLease();
    console.log('[control-plane] ledger lease handed over; standing by');
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.removeAllListeners(sig);
    // Held here until the platform ends the process: its port is closed and no timer of its own can write again.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  })();
};
if (handOverAsked) handOver();

if (process.env.FACTORY_CRON !== '0') {
  const lastTick = new StateFile<{ minute: string }>(join(dirname(schedulesPath), 'timekeeper.json'));
  // R3: which schedule, and the minute it came due; never the prompt.
  const lateRow = (action: 'SCHEDULE_CAUGHT_UP' | 'SCHEDULE_MISSED', r: FireRequest) =>
    state.ledger.append({
      timestamp: new Date().toISOString(), type: 'action', action, actor: SYSTEM.scheduler, dueAt: r.late?.dueAt, dueCount: r.late?.count,
      agentId: r.kind === 'cartridge' ? r.agentId : r.schedule.agentId,
      requestId: `${r.kind === 'cartridge' ? `cron:${r.agentId}` : r.schedule.id}@${r.late?.dueAt}`,
      ...(r.kind === 'schedule' ? { payloadSha256: scheduleLedgerHash(r.schedule) } : {}),
    });
  createTimekeeper({
    agents: () => state.agents.values(),
    schedules,
    lastTick: {
      read: () => {
        const minute = lastTick.read()?.minute;
        // The previous copy is at most a minute older, so the damaged file is set aside and the clock goes on.
        if (lastTick.damaged !== undefined) lastTick.remove();
        return minute;
      },
      write: (minute) => lastTick.write({ minute }),
    },
    missed: (request) => lateRow('SCHEDULE_MISSED', request),
    fire: (request) => {
      if (request.kind === 'cartridge') {
        // Skipping a cartridge cron while the agent is running is the Property Manager's rule, not the Timekeeper's.
        // RT9: an agent that runs jobs side by side is held up only by its own last cron.
        if (liveRuns(state, request.agentId).some((r) => !r.lane || r.trigger === 'cron')) return;
        if (request.late) lateRow('SCHEDULE_CAUGHT_UP', request);
        void createRun(state, request.agentId, { actor: SYSTEM.scheduler, trigger: 'cron' });
        return;
      }
      if (request.late) lateRow('SCHEDULE_CAUGHT_UP', request);
      void fireScheduledAction(state, request.schedule);
    },
  }).start();
}
