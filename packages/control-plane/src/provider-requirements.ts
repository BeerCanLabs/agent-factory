/**
 * E3-S5: what each sign-in provider type needs from whoever sets it up (redirect URI, scopes, admin consent) and which
 * hosts the control plane must reach for it. Static facts only: no client id, no secret reference, no secret value.
 */
export type ProviderRequirements = {
  type: string;
  /** Path appended to the public base URL to form the redirect URI to register with the provider. */
  redirectPath: string;
  scopes: string[];
  adminConsent: { required: boolean; note: string };
  /** Hosts reachable for this type regardless of configuration. */
  hosts: string[];
};

/** Scopes sign-in requests, shared with login.ts so the listing cannot drift from what is actually asked for. */
export const OIDC_SCOPE = 'openid email profile';
export const META_SCOPE = 'email';

const callback = (type: string) => `/api/v1/auth/${type}/callback`;

const TABLE: Record<string, ProviderRequirements> = {
  entra: {
    type: 'entra',
    redirectPath: callback('entra'),
    scopes: OIDC_SCOPE.split(' '),
    adminConsent: { required: true, note: 'A tenant admin grants consent for the tenant before its users can sign in.' },
    hosts: ['login.microsoftonline.com', 'graph.microsoft.com'],
  },
  google: {
    type: 'google',
    redirectPath: callback('google'),
    scopes: OIDC_SCOPE.split(' '),
    adminConsent: { required: false, note: 'No admin consent step.' },
    hosts: ['accounts.google.com', 'oauth2.googleapis.com', 'openidconnect.googleapis.com'],
  },
  oidc: {
    type: 'oidc',
    redirectPath: callback('oidc'),
    scopes: OIDC_SCOPE.split(' '),
    adminConsent: { required: false, note: 'Depends on the issuer; Okta-style issuers need none by default.' },
    hosts: [],
  },
  meta: {
    type: 'meta',
    redirectPath: callback('meta'),
    scopes: META_SCOPE.split(' '),
    adminConsent: { required: false, note: 'No admin consent step.' },
    hosts: ['www.facebook.com', 'graph.facebook.com'],
  },
  cloudflare: {
    type: 'cloudflare',
    redirectPath: callback('cloudflare'),
    scopes: OIDC_SCOPE.split(' '),
    adminConsent: { required: false, note: 'An Access administrator adds the application to the team domain and its policy.' },
    hosts: [],
  },
  github: {
    type: 'github',
    redirectPath: callback('github'),
    scopes: ['read:user', 'user:email'],
    adminConsent: { required: false, note: 'An organization owner may need to approve the OAuth app for the organization.' },
    hosts: ['github.com', 'api.github.com'],
  },
};

/** Requirements for a provider type; an unknown type gets none (no error). */
export function requirementsFor(type: string): ProviderRequirements | undefined {
  return Object.hasOwn(TABLE, type) ? structuredClone(TABLE[type]) : undefined;
}

export function allRequirements(): ProviderRequirements[] {
  return Object.values(TABLE).map((r) => structuredClone(r));
}

/** The redirect URI to register, given the public base URL. */
export function redirectUriFor(type: string, baseUrl: string): string | undefined {
  const r = requirementsFor(type);
  return r ? `${baseUrl.replace(/\/+$/, '')}${r.redirectPath}` : undefined;
}

export type ProviderHostConfig = {
  id: string;
  issuer?: string;
  tenant?: string;
  /** Endpoint URLs read from the issuer's discovery document (token, userinfo, authorize); their hosts are added. */
  discoveredEndpoints?: string[];
};

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname ? u.hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Hosts a configured provider needs: its type's fixed hosts plus, for an issuer-based type (generic OIDC, Cloudflare Access team domain), the issuer's
 * host (discovery is read there). The token and userinfo endpoints come from the discovery document and may sit on other hosts (Okta custom
 * domains, separate token hosts): without `discoveredEndpoints` only the issuer host is returned, so a caller building an allow-list must
 * pass the endpoints it discovered (GET /setup/idp does, from the discovery document). Their hosts are added when given.
 * An unknown type yields an empty list.
 */
export function hostsForProvider(config: ProviderHostConfig): string[] {
  const r = requirementsFor(config.id);
  if (!r) return [];
  const hosts = [...r.hosts];
  if (config.id === 'oidc' || config.id === 'cloudflare') {
    const h = hostOf(config.issuer);
    if (h) hosts.push(h);
    for (const u of config.discoveredEndpoints ?? []) {
      const dh = hostOf(u);
      if (dh) hosts.push(dh);
    }
  }
  return [...new Set(hosts)];
}
