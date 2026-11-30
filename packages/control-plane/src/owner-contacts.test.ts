import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IdentityLinkStore } from '@beercanlabs/factory-bouncer';
import { ownerContactsFor, principalAliasesFor } from './owner-contacts.js';
import type { FactoryState } from './app.js';

function state(opts: {
  owners?: string[];
  principals?: { id: string; displayName: string; emails: string[] }[];
  links?: { provider: 'discord' | 'github'; id: string; actor: string; name?: string }[];
}): FactoryState {
  const links = new IdentityLinkStore();
  for (const l of opts.links ?? []) {
    links.link(l.provider, l.id, l.actor, 'token:admin', l.name ? { name: l.name } : undefined);
  }
  const records = new Map((opts.principals ?? []).map((p) => [p.id, p]));
  const byEmail = new Map<string, (typeof opts.principals)[0]>();
  for (const p of opts.principals ?? []) {
    for (const e of p.emails) byEmail.set(e, p);
  }
  return {
    agents: new Map([['donna', { id: 'donna', kind: 'personal' }]]),
    configs: { current: () => ({ owners: opts.owners ?? [] }) },
    identityLinks: links,
    principals: {
      get: (id: string) => records.get(id),
      findByEmail: (email: string) => byEmail.get(email.trim().toLowerCase()),
    },
  } as unknown as FactoryState;
}

describe('ownerContactsFor', () => {
  it('resolves a user principal owner to a Discord id linked on the cloudflare email', () => {
    const contacts = ownerContactsFor(
      state({
        owners: ['user:dale.sackrider'],
        principals: [{ id: 'user:dale.sackrider', displayName: 'Dale', emails: ['dale.sackrider@gmail.com'] }],
        links: [
          { provider: 'discord', id: '470400107028938752', actor: 'cloudflare:dale.sackrider@gmail.com', name: 'Dale' },
          { provider: 'discord', id: '925492344764104734', actor: 'cloudflare:stephaniesackrider@gmail.com', name: 'Stephanie' },
        ],
      }),
      'donna',
    );
    assert.deepEqual(contacts, [
      {
        actor: 'user:dale.sackrider',
        name: 'Dale',
        aliases: ['user:dale.sackrider', 'cloudflare:dale.sackrider@gmail.com'],
        discordUserIds: ['470400107028938752'],
      },
    ]);
  });

  it('matches a discord link whose actor is already the owner id', () => {
    const contacts = ownerContactsFor(
      state({
        owners: ['cloudflare:dale.sackrider@gmail.com'],
        principals: [{ id: 'user:dale.sackrider', displayName: 'Dale', emails: ['dale.sackrider@gmail.com'] }],
        links: [{ provider: 'discord', id: '470400107028938752', actor: 'cloudflare:dale.sackrider@gmail.com' }],
      }),
      'donna',
    );
    assert.equal(contacts[0]?.name, 'Dale');
    assert.deepEqual(contacts[0]?.aliases.sort(), ['cloudflare:dale.sackrider@gmail.com', 'user:dale.sackrider'].sort());
    assert.deepEqual(contacts[0]?.discordUserIds, ['470400107028938752']);
  });

  it('returns no discord ids when none are linked, and an empty list when the agent has no owners', () => {
    assert.deepEqual(ownerContactsFor(state({ owners: ['user:dale.sackrider'] }), 'donna'), [
      { actor: 'user:dale.sackrider', aliases: ['user:dale.sackrider'], discordUserIds: [] },
    ]);
    assert.deepEqual(ownerContactsFor(state({ owners: [] }), 'donna'), []);
  });

  it('falls back to configuration owners when the grant store has no content-owner', () => {
    const contacts = ownerContactsFor(
      {
        ...state({
          owners: [],
          principals: [{ id: 'user:dale.sackrider', displayName: 'Dale', emails: ['dale.sackrider@gmail.com'] }],
          links: [{ provider: 'discord', id: '470400107028938752', actor: 'cloudflare:dale.sackrider@gmail.com', name: 'Dale' }],
        }),
        grants: { healthy: true, setAgentKindLookup() {}, activeContentOwnerOf: () => undefined },
        configs: { current: () => ({ owners: ['cloudflare:dale.sackrider@gmail.com'] }) },
      } as unknown as FactoryState,
      'donna',
    );
    assert.equal(contacts[0]?.actor, 'cloudflare:dale.sackrider@gmail.com');
    assert.deepEqual(contacts[0]?.discordUserIds, ['470400107028938752']);
    assert.equal(contacts[0]?.name, 'Dale');
  });

  it('ignores a non-numeric discord id', () => {
    const contacts = ownerContactsFor(
      state({
        owners: ['user:dale.sackrider'],
        links: [{ provider: 'discord', id: 'not-an-id', actor: 'user:dale.sackrider' }],
      }),
      'donna',
    );
    assert.deepEqual(contacts[0]?.discordUserIds, []);
  });

  it('principalAliasesFor scopes strictly to agent owners/grants/links and run caller, blocking unrelated PII leaks and user:<email> collisions (GAP-307)', () => {
    const st = {
      principals: {
        healthy: true,
        list: () => [
          { id: 'user:dale.sackrider', displayName: 'Dale', emails: ['dale.sackrider@gmail.com', 'dale@beercanlabs.com'] },
          { id: 'user:stephaniesackrider', displayName: 'Stephanie', emails: ['stephanie@example.com'] },
          { id: 'user:unrelated.tenant', displayName: 'Unrelated', emails: ['secret@other.org'] },
          { id: 'user:legacy@example.com', displayName: 'LegacyOwner', emails: ['moved@example.com'] },
          { id: 'user:reclaimer', displayName: 'Reclaimer', emails: ['legacy@example.com'] },
        ],
      },
      configs: {
        current: (id: string) => (id === 'donna' ? { owners: ['cloudflare:dale.sackrider@gmail.com'] } : undefined),
      },
      identityLinks: {
        list: () => [
          { provider: 'discord', id: '999', actor: 'user:stephaniesackrider', agentRoles: { rosie: ['Family'] } },
        ],
      },
    } as unknown as FactoryState;

    // Donna run with no extra caller exposes only Donna's owner (Dale), never Stephanie or Unrelated
    assert.deepEqual(principalAliasesFor(st, 'donna'), {
      'user:dale.sackrider': [
        'cloudflare:dale.sackrider@gmail.com',
        'cloudflare:dale@beercanlabs.com',
        'oidc:dale.sackrider@gmail.com',
        'oidc:dale@beercanlabs.com',
        'user:dale.sackrider@gmail.com',
        'user:dale@beercanlabs.com',
      ].sort(),
    });

    // Rosie run with Reclaimer as verified caller includes Stephanie (agentRoles on rosie) + Reclaimer,
    // omitting user:legacy@example.com from Reclaimer's aliases because another PrincipalRecord holds that id (AM2)
    assert.deepEqual(principalAliasesFor(st, 'rosie', { caller: { actor: 'user:reclaimer', role: 'operator' } }), {
      'user:stephaniesackrider': [
        'cloudflare:stephanie@example.com',
        'oidc:stephanie@example.com',
        'user:stephanie@example.com',
      ].sort(),
      'user:reclaimer': [
        'cloudflare:legacy@example.com',
        'oidc:legacy@example.com',
      ].sort(),
    });

    // Unverified OIDC caller never resolves aliases
    assert.deepEqual(principalAliasesFor(st, 'rosie', { caller: { actor: 'oidc-unverified:secret@other.org', role: 'operator' } }), {
      'user:stephaniesackrider': [
        'cloudflare:stephanie@example.com',
        'oidc:stephanie@example.com',
        'user:stephanie@example.com',
      ].sort(),
    });

    assert.deepEqual(principalAliasesFor({ principals: { healthy: false, list: () => { throw new Error('boom'); } } } as unknown as FactoryState, 'donna'), {});
  });
});
