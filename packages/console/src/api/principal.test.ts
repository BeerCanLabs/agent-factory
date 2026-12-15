import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalPrincipal, displayPrincipal, normalizePrincipalInput, samePrincipal, PRINCIPAL_HELP, PRINCIPAL_PLACEHOLDER } from './principal.js';

describe('principal helper', () => {
  const table: Array<[string, string]> = [
    ['user:a@example.com', 'user:a@example.com'],
    ['USER:A@Example.com', 'user:a@example.com'],
    ['cloudflare:a@example.com', 'user:a@example.com'],
    ['oidc:a@example.com', 'user:a@example.com'],
    ['a@example.com', 'user:a@example.com'],
    ['  A@Example.com ', 'user:a@example.com'],
    ['user:alice', 'user:alice'],
    ['oidc:opaque-subject-1', 'oidc:opaque-subject-1'],
    ['group:ops', 'group:ops'],
    ['token:ci', 'token:ci'],
    ['cloudflare-service:svc', 'cloudflare-service:svc'],
    ['', ''],
  ];
  for (const [input, want] of table) {
    it(`renders ${JSON.stringify(input)} as ${JSON.stringify(want)}`, () => {
      assert.equal(displayPrincipal(input), want);
      assert.equal(normalizePrincipalInput(input), want);
    });
  }

  it('handles missing values', () => {
    assert.equal(canonicalPrincipal(undefined), '');
    assert.equal(canonicalPrincipal(null), '');
  });

  it('treats a legacy record and its canonical form as the same principal', () => {
    assert.ok(samePrincipal('cloudflare:a@example.com', 'user:a@example.com'));
    assert.ok(samePrincipal('oidc:a@example.com', 'a@example.com'));
    assert.ok(!samePrincipal('user:a@example.com', 'user:b@example.com'));
    assert.ok(!samePrincipal('', ''));
  });
});

describe('cloudflare:<non-email>', () => {
  it('is still a person, shown as user:<id>', () => {
    assert.equal(canonicalPrincipal('cloudflare:alice'), 'user:alice');
    assert.equal(canonicalPrincipal('Cloudflare:Alice'), 'user:alice');
  });
});

describe('principal input text', () => {
  it('placeholder and help text never name cloudflare:', () => {
    assert.doesNotMatch(PRINCIPAL_PLACEHOLDER, /cloudflare:/i);
    assert.doesNotMatch(PRINCIPAL_HELP, /cloudflare:/i);
    assert.doesNotMatch(PRINCIPAL_HELP, /group:|domain:/i);
    assert.match(PRINCIPAL_PLACEHOLDER, /^user:/);
  });
});
