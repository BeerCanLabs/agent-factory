/**
 * E3-S6: what an admin needs for each sign-in provider type, shown on the setup page and the providers view before
 * anyone can fetch it from the factory. Mirrors the control plane's provider requirements; static facts only (no ids, no secrets).
 */
export type ProviderGuide = {
  scopes: string[];
  /** Hosts the control plane must be allowed to reach. */
  hosts: string[];
  /** Hosts that come from the admin's own issuer URL (generic OIDC, Cloudflare Access team domain). */
  hostFromIssuer: boolean;
  /** Extra requirement text; empty when there is none. */
  extra: string[];
};

const OIDC_SCOPES = ['openid', 'email', 'profile'];

export const PROVIDER_GUIDES: Record<string, ProviderGuide> = {
  google: { scopes: OIDC_SCOPES, hosts: ['accounts.google.com', 'oauth2.googleapis.com', 'openidconnect.googleapis.com'], hostFromIssuer: false, extra: [] },
  entra: {
    scopes: OIDC_SCOPES,
    hosts: ['login.microsoftonline.com', 'graph.microsoft.com'],
    hostFromIssuer: false,
    extra: ['A tenant admin grants consent for the tenant before its users can sign in.'],
  },
  oidc: { scopes: OIDC_SCOPES, hosts: [], hostFromIssuer: true, extra: [] },
  cloudflare: { scopes: OIDC_SCOPES, hosts: [], hostFromIssuer: true, extra: ['An Access administrator adds the application to the team domain and its policy.'] },
  meta: { scopes: ['email'], hosts: ['www.facebook.com', 'graph.facebook.com'], hostFromIssuer: false, extra: [] },
};

export const NO_EXTRA_REQUIREMENTS = 'No extra requirements.';

/** Host of an https issuer URL, or undefined. */
export function issuerHost(issuer: string | undefined): string | undefined {
  try {
    const u = new URL((issuer ?? '').trim());
    return u.protocol === 'https:' && u.hostname ? u.hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

export type ProviderRequirementsView = { redirectUri: string; redirectUris: string[]; scopes: string[]; hosts: string[]; extra: string[]; hostNote?: string };

/** Redirect URIs to register: one per sign-in host. `base` may be one origin or every origin sign-in can use. */
export function redirectUrisFor(kind: string, base: string | readonly string[]): string[] {
  const bases = (Array.isArray(base) ? base : [base]).map((b) => String(b || '').replace(/\/+$/, '')).filter(Boolean);
  const out: string[] = [];
  for (const b of bases) {
    const uri = `${b}/api/v1/auth/${kind}/callback`;
    if (!out.includes(uri)) out.push(uri);
  }
  return out;
}

/** What to show for a provider kind. `base` is the public sign-in base URL, or every origin sign-in can use ('' when unknown). */
export function requirementsView(kind: string, base: string | readonly string[], issuer?: string): ProviderRequirementsView {
  const g = PROVIDER_GUIDES[kind] ?? { scopes: OIDC_SCOPES, hosts: [], hostFromIssuer: false, extra: [] };
  const hosts = [...g.hosts];
  let hostNote: string | undefined;
  if (g.hostFromIssuer) {
    const h = issuerHost(issuer);
    if (h) hosts.push(h);
    else hostNote = 'The issuer host, and any token or userinfo host its discovery document names, once you enter the issuer URL.';
  }
  const redirectUris = redirectUrisFor(kind, base);
  return {
    redirectUri: redirectUris[0] ?? '',
    redirectUris,
    scopes: g.scopes,
    hosts: [...new Set(hosts)],
    extra: g.extra,
    ...(hostNote ? { hostNote } : {}),
  };
}

/** The exact permission an Entra tenant admin grants, and the request to send them. */
export function entraConsentRequest(clientId: string, tenant: string): { permission: string; text: string } {
  const permission = 'Microsoft Graph, delegated permissions: openid, email, profile';
  const app = clientId.trim() || '<application (client) ID>';
  const dir = tenant.trim() || '<your tenant>';
  return {
    permission,
    text: `Please grant tenant-wide admin consent for the application ${app} in the tenant ${dir}. It needs these delegated permissions: ${permission}. It reads only the name and email address of the person signing in.`,
  };
}
