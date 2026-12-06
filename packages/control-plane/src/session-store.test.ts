// Slice 3 (#564, D-4): session clocks and durability, and the revocation set, without the HTTP server.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDocBackend, type VersionedDocBackend } from '@beercanlabs/factory-bouncer';
import { hashApiKey } from '@beercanlabs/factory-auth';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, SessionStore, type SessionsDoc } from './login.js';
import { isSnapshotConflict, RevocationSet, type RevocationDoc } from './revocation-set.js';
import {
  DEVICE_CODE_TTL_MS,
  DEVICE_USER_CODE_PATTERN,
  McpOAuthStore,
  RefreshReuseError,
  approveDeviceCode,
  denyDeviceCode,
  refreshLifetimeMs,
  type McpOAuthDoc,
  type McpOAuthRefreshTokenRecord,
} from './mcp-oauth.js';

describe('D-4 session lifetimes', () => {
  it('ends a session after 12 hours idle, and slides the idle window when it is used', () => {
    let now = 1_700_000_000_000;
    const store = new SessionStore(() => now);
    const id = store.create('ada@example.com', 'google');
    assert.equal(store.get(id)?.email, 'ada@example.com');
    now += SESSION_IDLE_MS - 1;
    assert.ok(store.get(id), 'still inside the idle window, which slides');
    now += SESSION_IDLE_MS - 1;
    assert.ok(store.get(id), 'activity pushed the idle deadline forward');
    const seen = store.get(id)!.lastSeenAt;
    now = seen + SESSION_IDLE_MS;
    assert.equal(store.get(id), undefined, '12 hours with no use ends it');
  });

  it('ends a session 7 days after it was created even when it is still in use', () => {
    let now = 1_700_000_000_000;
    const store = new SessionStore(() => now);
    const id = store.create('ada@example.com', 'google');
    const created = store.get(id)!.createdAt;
    let cursor = created;
    while (cursor + SESSION_IDLE_MS < created + SESSION_ABSOLUTE_MS) {
      cursor += SESSION_IDLE_MS - 1000;
      now = cursor;
      assert.ok(store.get(id), 'activity inside the 7 days keeps the session');
    }
    now = created + SESSION_ABSOLUTE_MS - 1;
    assert.ok(store.get(id), 'one millisecond inside the 7 days');
    now = created + SESSION_ABSOLUTE_MS;
    assert.equal(store.get(id), undefined, '7 days absolute');
    assert.equal(SESSION_IDLE_MS, 12 * 60 * 60 * 1000);
    assert.equal(SESSION_ABSOLUTE_MS, 7 * 24 * 60 * 60 * 1000);
  });

  it('survives a restart and a revoke on one task is visible to another', async () => {
    let now = 1_700_000_000_000;
    const backend = new MemoryDocBackend<SessionsDoc>();
    const a = await SessionStore.open(backend, { now: () => now });
    const id = a.create('ada@example.com', 'google');
    const sid = a.get(id)!.sid;
    await a.flush();
    const b = await SessionStore.open(backend, { now: () => now });
    assert.equal(b.get(id)?.sid, sid, 'a new process reads the durable session');
    assert.equal(a.revokeBySid(sid)?.email, 'ada@example.com');
    await a.flush();
    assert.equal(a.get(id), undefined);
    await b.reload();
    assert.equal(b.get(id), undefined, 'the other task sees the revoke');
    assert.equal(b.listForEmails(['ada@example.com']).length, 0);
  });
});

describe('revocation set', () => {
  it('remembers a sid until the token it revokes would have expired, and a second task can read it', async () => {
    let now = 1_700_000_000_000;
    const backend = new MemoryDocBackend<RevocationDoc>();
    const a = await RevocationSet.open(backend, { now: () => now });
    await a.revoke({ id: 'sess_a', kind: 'sid', expiresAt: now + 1000, reason: 'sign-out' });
    assert.equal(a.has('sess_a'), true);
    const b = await RevocationSet.open(backend, { now: () => now });
    assert.equal(b.has('sess_a'), true);
    now += 1000;
    assert.equal(b.has('sess_a'), false, 'the entry dies with the token');
    assert.equal(a.has('jti_missing'), false);
  });
});

describe('refresh lifetimes and cross-task reuse', () => {
  it('people slide 30 days and devices slide 90', () => {
    assert.equal(refreshLifetimeMs('person'), 30 * 24 * 60 * 60 * 1000);
    assert.equal(refreshLifetimeMs(undefined), 30 * 24 * 60 * 60 * 1000);
    assert.equal(refreshLifetimeMs('device'), 90 * 24 * 60 * 60 * 1000);
  });

  it('a refresh written on one task is visible to another, including after rotation', async () => {
    const backend = new MemoryDocBackend<McpOAuthDoc>();
    const a = await McpOAuthStore.open(backend);
    const b = await McpOAuthStore.open(backend);
    const record: McpOAuthRefreshTokenRecord = {
      tokenHash: 'hash-1',
      familyId: 'fam_1',
      generation: 1,
      principalId: 'user:ada',
      clientId: 'client',
      clientName: 'Client',
      deviceFamily: 'mcp:client',
      keyId: 'key_1',
      holder: 'device',
      expiresAt: new Date(Date.now() + refreshLifetimeMs('device')).toISOString(),
      createdAt: new Date().toISOString(),
    };
    await a.saveRefreshToken(record);
    await b.reload();
    assert.equal(b.getRefreshTokenByHash('hash-1')?.holder, 'device');
    assert.equal(b.liveFamily('fam_1')?.revoked, false);
    await a.rotateRefreshTokenFamily('hash-1', 'hash-2', record.expiresAt, 'key_2', { holder: 'device' });
    await b.reload();
    assert.ok(b.getRefreshTokenByHash('hash-1')?.rotatedAt, 'the other task sees the rotation');
    assert.equal(b.getRefreshTokenByHash('hash-2')?.generation, 2);
    await b.revokeRefreshTokenFamily('fam_1', 'user:ada');
    await a.reload();
    assert.equal(a.liveFamily('fam_1')?.revoked, true);
  });

  it('treats an S3 or GCS precondition failure as a conflict and retries into reuse', async () => {
    assert.equal(isSnapshotConflict(Object.assign(new Error('link failed'), { code: 'EEXIST' })), true);
    assert.equal(isSnapshotConflict(new Error('snapshot version 2 already exists')), true);
    assert.equal(isSnapshotConflict(Object.assign(new Error('Command failed: aws s3api put-object'), { stderr: 'An error occurred (PreconditionFailed) when calling the PutObject operation' })), true);
    assert.equal(isSnapshotConflict(Object.assign(new Error('Command failed'), { stderr: Buffer.from('ConditionalRequestConflict') })), true);
    assert.equal(isSnapshotConflict(new Error('GCS doc write failed (412: PreconditionFailed)')), true);
    assert.equal(isSnapshotConflict(new Error('upstream returned 412')), false);
    assert.equal(isSnapshotConflict(new Error('network down')), false);

    const inner = new MemoryDocBackend<RevocationDoc>();
    let failures = 1;
    const flaky: VersionedDocBackend<RevocationDoc> = {
      description: 'memory://flaky',
      loadState: () => inner.loadState(),
      loadLatest: () => inner.loadLatest(),
      async write(snapshot) {
        if (failures > 0) {
          failures -= 1;
          throw Object.assign(new Error('aws s3api put-object failed'), { stderr: 'PreconditionFailed: At least one of the pre-conditions you specified did not hold' });
        }
        await inner.write(snapshot);
      },
    };
    const set = await RevocationSet.open(flaky);
    await set.revoke({ id: 'sess_retry', kind: 'sid', expiresAt: Date.now() + 60_000, reason: 'sign-out' });
    assert.equal(set.has('sess_retry'), true);
    assert.equal((await RevocationSet.open(inner)).has('sess_retry'), true);

    const docs = new MemoryDocBackend<McpOAuthDoc>();
    let race = false;
    const racing: VersionedDocBackend<McpOAuthDoc> = {
      description: 'memory://race',
      loadState: () => docs.loadState(),
      loadLatest: () => docs.loadLatest(),
      async write(snapshot) {
        if (race) {
          race = false;
          const latest = await docs.loadLatest();
          const data = structuredClone(latest!.data);
          const row = data.refreshTokens.find((token) => token.tokenHash === 'hash-1');
          if (row) row.rotatedAt = '2026-01-01T00:00:00.000Z';
          await docs.write({ ...snapshot, data, sha256: snapshot.sha256 });
          throw new Error('GCS doc write failed (412: PreconditionFailed)');
        }
        await docs.write(snapshot);
      },
    };
    const store = await McpOAuthStore.open(racing);
    const now = new Date().toISOString();
    await store.saveRefreshToken({
      tokenHash: 'hash-1',
      familyId: 'fam_race',
      generation: 1,
      principalId: 'user:ada',
      clientId: 'client',
      clientName: 'Client',
      deviceFamily: 'mcp:client',
      keyId: 'key_1',
      holder: 'person',
      expiresAt: now,
      createdAt: now,
    });
    race = true;
    await assert.rejects(
      store.rotateRefreshTokenFamily('hash-1', 'hash-2', now, 'key_2', { holder: 'person' }),
      (err) => err instanceof RefreshReuseError,
    );
  });
});

describe('device authorization store (RFC 8628, #598)', () => {
  it('stores only hashes, and a second store can read the user code', async () => {
    const backend = new MemoryDocBackend<McpOAuthDoc>();
    const store = await McpOAuthStore.open(backend);
    await store.upsertAdminClient({ clientId: 'higgins-tesla', clientName: 'Higgins', redirectUris: ['http://127.0.0.1/cb'] });
    const started = await store.beginDeviceAuthorization({ clientId: 'higgins-tesla', clientName: 'Higgins', scope: 'mcp', resource: 'https://auth.example/mcp' });
    assert.match(started.userCode, DEVICE_USER_CODE_PATTERN);
    assert.equal(started.expiresIn, 600);
    assert.equal(started.interval, 5);
    const raw = JSON.stringify((await backend.loadLatest())?.data ?? {});
    assert.equal(raw.includes(started.deviceCode), false);
    assert.equal(raw.includes(started.userCode), false);
    assert.equal((await backend.loadLatest())?.data.deviceAuthorizations?.[0]?.deviceCodeHash, hashApiKey(started.deviceCode));
    const again = await McpOAuthStore.open(backend);
    assert.equal((await again.describeDeviceUserCode(started.userCode))?.clientId, 'higgins-tesla');
  });

  it('returns authorization_pending, then slow_down, and honors the grown interval', async () => {
    let now = 1_700_000_000_000;
    const store = await McpOAuthStore.open(new MemoryDocBackend<McpOAuthDoc>(), { now: () => new Date(now) });
    const started = await store.beginDeviceAuthorization({ clientId: 'c', clientName: 'C', scope: 'mcp' });
    const hash = hashApiKey(started.deviceCode);
    assert.equal((await store.pollDeviceAuthorization(hash, 'c')).kind, 'authorization_pending');
    const fast = await store.pollDeviceAuthorization(hash, 'c');
    assert.equal(fast.kind, 'slow_down');
    if (fast.kind === 'slow_down') assert.equal(fast.interval, 10);
    now += 5_000;
    const still = await store.pollDeviceAuthorization(hash, 'c');
    assert.equal(still.kind, 'slow_down');
    if (still.kind === 'slow_down') assert.equal(still.interval, 15);
    now += 15_000;
    assert.equal((await store.pollDeviceAuthorization(hash, 'c')).kind, 'authorization_pending');
  });

  it('approves once, denies, and expires on the store clock', async () => {
    let now = 1_700_000_000_000;
    const backend = new MemoryDocBackend<McpOAuthDoc>();
    const store = await McpOAuthStore.open(backend, { now: () => new Date(now) });
    const ledger = new MemoryLedger();
    const state = { mcpOAuthStore: store, ledger };
    const approved = await store.beginDeviceAuthorization({ clientId: 'higgins-tesla', clientName: 'Higgins', scope: 'mcp' });
    const typed = `${approved.userCode.slice(0, 4)}-${approved.userCode.slice(4)}`;
    const decision = await approveDeviceCode(state, { userCode: typed, principalId: 'user:stephanie' });
    assert.equal(decision.ok, true);
    const hash = hashApiKey(approved.deviceCode);
    assert.equal((await store.pollDeviceAuthorization(hash, 'higgins-tesla')).kind, 'issue');
    assert.equal((await store.pollDeviceAuthorization(hash, 'higgins-tesla')).kind, 'invalid_grant');
    const row = ledger.query().find((event) => event.action === 'DEVICE_APPROVED');
    assert.equal(row?.subject, 'client:higgins-tesla');
    assert.equal(JSON.stringify(row).includes(approved.userCode), false);

    const denied = await store.beginDeviceAuthorization({ clientId: 'higgins-tesla', clientName: 'Higgins', scope: 'mcp' });
    assert.equal((await denyDeviceCode(state, { userCode: denied.userCode, principalId: 'user:stephanie' })).ok, true);
    assert.equal((await store.pollDeviceAuthorization(hashApiKey(denied.deviceCode), 'higgins-tesla')).kind, 'access_denied');

    const expiring = await store.beginDeviceAuthorization({ clientId: 'higgins-tesla', clientName: 'Higgins', scope: 'mcp' });
    now += DEVICE_CODE_TTL_MS + 1;
    assert.equal((await store.pollDeviceAuthorization(hashApiKey(expiring.deviceCode), 'higgins-tesla')).kind, 'expired_token');
    for (let i = 0; i < 20; i++) assert.equal(store.checkDeviceAuthRateLimit('203.0.113.9'), true);
    assert.equal(store.checkDeviceAuthRateLimit('203.0.113.9'), false);
  });
});
