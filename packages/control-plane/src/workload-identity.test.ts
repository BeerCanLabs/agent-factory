// #599: allow-list, STS target, signature age, and signed audience rules for workload token exchange.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateOrInternalHost } from './mcp-oauth.js';
import {
  PRESIGN_MAX_AGE_MS,
  STS_SUBJECT_TOKEN_TYPE,
  TOKEN_EXCHANGE_GRANT,
  assessPresignedStsRequest,
  assumedRoleArnToRoleArn,
  callerArnFromStsBody,
  encodeSubjectToken,
  exchangeWorkloadIdentity,
  parseWorkloadIdentities,
  workloadGrantIsPublic,
  type PresignedStsRequest,
} from './workload-identity.js';

const NOW = new Date('2026-11-30T19:10:00.000Z');
const ISSUER = 'https://auth.example.com';
const ROLE = 'arn:aws:iam::123456789012:role/gatekeeper-ingress';
const ASSUMED = 'arn:aws:sts::123456789012:assumed-role/gatekeeper-ingress/ecs-task';
const IDENTITIES = JSON.stringify({ [ROLE]: 'Gatekeeper-Ingress' });

function amz(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function presign(over: Partial<PresignedStsRequest> & { date?: Date; signedHeaders?: string } = {}): PresignedStsRequest {
  const date = amz(over.date ?? NOW);
  const signed = over.signedHeaders ?? 'content-type;host;x-amz-date;x-factory-audience';
  const headers = {
    host: 'sts.us-east-1.amazonaws.com',
    'content-type': 'application/x-www-form-urlencoded',
    'x-amz-date': date,
    'x-factory-audience': ISSUER,
    authorization: `AWS4-HMAC-SHA256 Credential=EXAMPLE/20261130/us-east-1/sts/aws4_request, SignedHeaders=${signed}, Signature=abcdef`,
    ...over.headers,
  };
  return {
    method: over.method ?? 'POST',
    url: over.url ?? 'https://sts.us-east-1.amazonaws.com/',
    headers,
    body: over.body ?? 'Action=GetCallerIdentity&Version=2011-06-15',
  };
}

function xml(arn: string): string {
  return `<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>${arn}</Arn><UserId>AROAEXAMPLE:ecs-task</UserId><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`;
}

function exchange(request: PresignedStsRequest, identities = IDENTITIES, stsBody = xml(ASSUMED), resources: string[] = [`${ISSUER}/api`]) {
  return exchangeWorkloadIdentity({
    fields: {
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token_type: STS_SUBJECT_TOKEN_TYPE,
      subject_token: encodeSubjectToken(request),
    },
    resources,
    issuer: ISSUER,
    identitiesRaw: identities,
    now: NOW,
    sts: async () => ({ status: 200, body: stsBody }),
  });
}

describe('workload identity token exchange (#599)', () => {
  it('maps an assumed-role ARN onto the IAM role ARN, including a path', () => {
    assert.equal(assumedRoleArnToRoleArn(ASSUMED), ROLE);
    assert.equal(
      assumedRoleArnToRoleArn('arn:aws:sts::123456789012:assumed-role/team/gatekeeper/session'),
      'arn:aws:iam::123456789012:role/team/gatekeeper',
    );
    assert.equal(
      assumedRoleArnToRoleArn('arn:aws-cn:sts::123456789012:assumed-role/ingress/task'),
      'arn:aws-cn:iam::123456789012:role/ingress',
    );
    assert.equal(assumedRoleArnToRoleArn('arn:aws:iam::123456789012:user/alice'), undefined);
    assert.equal(assumedRoleArnToRoleArn('arn:aws:sts::123456789012:assumed-role/onlysession'), undefined);
  });

  it('reads the caller ARN from STS XML and JSON', () => {
    assert.equal(callerArnFromStsBody(xml(ASSUMED)), ASSUMED);
    assert.equal(
      callerArnFromStsBody(JSON.stringify({ GetCallerIdentityResponse: { GetCallerIdentityResult: { Arn: ASSUMED } } })),
      ASSUMED,
    );
  });

  it('parses the allow-list and rejects a malformed document', () => {
    const parsed = parseWorkloadIdentities(IDENTITIES);
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.equal(parsed.map.get(ROLE), 'gatekeeper-ingress');
    assert.equal(parseWorkloadIdentities('{').ok, false);
    assert.equal(parseWorkloadIdentities('[]').ok, false);
    assert.equal(parseWorkloadIdentities(JSON.stringify({ 'not-an-arn': 'ingress' })).ok, false);
    assert.equal(parseWorkloadIdentities(JSON.stringify({ [ROLE]: 'Bad Name' })).ok, false);
  });

  it('exchanges an allow-listed role for service name, role ARN, and the requested audience', async () => {
    const result = await exchange(presign());
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.serviceName, 'gatekeeper-ingress');
    assert.equal(result.roleArn, ROLE);
    assert.deepEqual(result.audiences, [`${ISSUER}/api`]);
    assert.equal(result.scope, 'api');
  });

  it('refuses a role that is not on the allow-list', async () => {
    const result = await exchange(presign(), JSON.stringify({ 'arn:aws:iam::123456789012:role/other': 'other' }));
    assert.deepEqual(result, { ok: false, error: 'invalid_grant', description: 'workload identity is not allow-listed' });
  });

  it('refuses an STS caller that is not an assumed role', async () => {
    const result = await exchange(presign(), IDENTITIES, xml('arn:aws:iam::123456789012:user/alice'));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error, 'invalid_grant');
  });

  it('refuses a presign that does not target STS GetCallerIdentity', async () => {
    const cases = [
      presign({ url: 'https://sts.us-east-1.amazonaws.com.evil.example/' }),
      presign({ url: 'http://sts.us-east-1.amazonaws.com/' }),
      presign({ url: 'https://169.254.169.254/' }),
      presign({ body: 'Action=AssumeRole&Version=2011-06-15' }),
      presign({ headers: { host: 'evil.example' } }),
    ];
    for (const request of cases) {
      const result = await exchange(request);
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error, 'invalid_grant');
    }
  });

  it('refuses a presign that is 5 minutes old or more, and one dated too far ahead', async () => {
    const old = await exchange(presign({ date: new Date(NOW.getTime() - PRESIGN_MAX_AGE_MS) }));
    assert.equal(old.ok, false);
    if (!old.ok) assert.equal(old.error, 'invalid_grant');
    const fresh = await exchange(presign({ date: new Date(NOW.getTime() - PRESIGN_MAX_AGE_MS + 1000) }));
    assert.equal(fresh.ok, true);
    const ahead = await exchange(presign({ date: new Date(NOW.getTime() + 2 * 60 * 1000) }));
    assert.equal(ahead.ok, false);
    if (!ahead.ok) assert.equal(ahead.error, 'invalid_grant');
  });

  it('requires a signed x-factory-audience header equal to the issuer', async () => {
    const wrong = await exchange(presign({ headers: { 'x-factory-audience': 'https://other.example' } }));
    assert.equal(wrong.ok, false);
    if (!wrong.ok) assert.equal(wrong.description, 'x-factory-audience is not the issuer');
    const unsigned = await exchange(presign({ signedHeaders: 'content-type;host;x-amz-date' }));
    assert.equal(unsigned.ok, false);
    if (!unsigned.ok) assert.equal(unsigned.description, 'x-factory-audience is not signed');
    const missing = presign();
    delete missing.headers['x-factory-audience'];
    const absent = await exchange(missing);
    assert.equal(absent.ok, false);
    if (!absent.ok) assert.equal(absent.error, 'invalid_grant');
  });

  it('accepts a query-string presign of a GET against the global STS endpoint', async () => {
    const date = amz(NOW);
    const url = new URL('https://sts.amazonaws.com/');
    url.searchParams.set('Action', 'GetCallerIdentity');
    url.searchParams.set('Version', '2011-06-15');
    url.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
    url.searchParams.set('X-Amz-Credential', 'EXAMPLE/20261130/us-east-1/sts/aws4_request');
    url.searchParams.set('X-Amz-Date', date);
    url.searchParams.set('X-Amz-SignedHeaders', 'host;x-factory-audience');
    url.searchParams.set('X-Amz-Signature', 'abcdef');
    const request: PresignedStsRequest = {
      method: 'GET',
      url: url.toString(),
      headers: { host: 'sts.amazonaws.com', 'x-factory-audience': ISSUER },
    };
    const assessed = assessPresignedStsRequest(request, ISSUER, NOW);
    assert.equal(assessed.ok, true);
    const result = await exchange(request, IDENTITIES, JSON.stringify({ Arn: ASSUMED }));
    assert.equal(result.ok, true);
  });

  it('requires a resource and a supported subject token type', async () => {
    const missingResource = await exchangeWorkloadIdentity({
      fields: { subject_token_type: STS_SUBJECT_TOKEN_TYPE, subject_token: encodeSubjectToken(presign()) },
      resources: [],
      issuer: ISSUER,
      identitiesRaw: IDENTITIES,
      now: NOW,
      sts: async () => ({ status: 200, body: xml(ASSUMED) }),
    });
    assert.equal(missingResource.ok, false);
    if (!missingResource.ok) assert.equal(missingResource.error, 'invalid_target');
    const wrongType = await exchangeWorkloadIdentity({
      fields: { subject_token_type: 'urn:ietf:params:oauth:token-type:access_token', subject_token: 'x' },
      resources: [`${ISSUER}/api`],
      issuer: ISSUER,
      identitiesRaw: IDENTITIES,
      now: NOW,
    });
    assert.equal(wrongType.ok, false);
    if (!wrongType.ok) assert.equal(wrongType.error, 'invalid_request');
  });

  it('treats Cloudflare and a public hostname as a public edge', () => {
    assert.equal(workloadGrantIsPublic({ hostname: 'control-plane.factory.internal' }, isPrivateOrInternalHost), false);
    assert.equal(workloadGrantIsPublic({ hostname: '127.0.0.1' }, isPrivateOrInternalHost), false);
    assert.equal(workloadGrantIsPublic({ hostname: 'auth.example.com' }, isPrivateOrInternalHost), true);
    assert.equal(workloadGrantIsPublic({ hostname: undefined }, isPrivateOrInternalHost), true);
    assert.equal(
      workloadGrantIsPublic({ cfConnectingIp: '203.0.113.10', hostname: 'control-plane.factory.internal' }, isPrivateOrInternalHost),
      true,
    );
    assert.equal(
      workloadGrantIsPublic({ cfConnectingIp: '  ', hostname: 'control-plane.factory.internal' }, isPrivateOrInternalHost),
      false,
    );
  });
});
