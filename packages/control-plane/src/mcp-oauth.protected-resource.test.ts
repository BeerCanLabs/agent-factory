import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FACTORY_SCOPES } from '@beercanlabs/factory-auth';
import { protectedResourceMetadata, wwwAuthenticateResourceMetadata } from './mcp-oauth.js';

const ISSUER = 'https://auth.example.test';

describe('protected-resource metadata advertises the API resource (#600)', () => {
  it('the root document names <issuer>/api, the authorization server, and FACTORY_SCOPES', () => {
    const doc = protectedResourceMetadata(ISSUER, 'api');
    assert.equal(doc.resource, `${ISSUER}/api`);
    assert.deepEqual(doc.authorization_servers, [ISSUER]);
    assert.deepEqual(doc.scopes_supported, [...FACTORY_SCOPES]);
    assert.equal(doc.scopes_supported.includes('mcp:full'), false);
  });

  it('the MCP document stays <issuer>/mcp with the same scopes', () => {
    const api = protectedResourceMetadata(ISSUER, 'api');
    const mcp = protectedResourceMetadata(ISSUER, 'mcp');
    assert.equal(mcp.resource, `${ISSUER}/mcp`);
    assert.deepEqual(mcp.authorization_servers, [ISSUER]);
    assert.deepEqual(mcp.scopes_supported, api.scopes_supported);
  });

  it('strips a trailing slash so the resource matches the issuer byte-for-byte', () => {
    const doc = protectedResourceMetadata(`${ISSUER}/`, 'api');
    assert.equal(doc.resource, `${ISSUER}/api`);
    assert.deepEqual(doc.authorization_servers, [ISSUER]);
  });

  it('an API 401 points at the root document and an MCP 401 points at the MCP document', () => {
    assert.equal(
      wwwAuthenticateResourceMetadata(ISSUER, 'api'),
      `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource"`,
    );
    assert.equal(
      wwwAuthenticateResourceMetadata(ISSUER, 'mcp'),
      `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`,
    );
  });
});
