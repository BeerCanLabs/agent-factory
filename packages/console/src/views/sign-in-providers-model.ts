import { failed, friendlyText } from '../components/friendly-error.js';
import type { GroupMapping, IdpProviderView } from '../api/client.js';

/** #944: what an admin can add from the console (Meta stays API-only, as in first-run setup). */
export const PROVIDER_KINDS = ['google', 'entra', 'oidc', 'cloudflare'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const PROVIDER_LABELS: Record<IdpProviderView['id'], string> = {
  google: 'Google',
  entra: 'Microsoft Entra ID',
  oidc: 'OpenID Connect',
  cloudflare: 'Cloudflare Access',
  meta: 'Meta',
};

export type ProviderForm = { kind: ProviderKind; clientId: string; issuer: string; tenant: string; allowedDomains: string };

export function emptyForm(kind: ProviderKind = 'google'): ProviderForm {
  return { kind, clientId: '', issuer: '', tenant: '', allowedDomains: '' };
}

/** Start editing a live provider: the same fields, never its secret. */
export function formFor(p: IdpProviderView): ProviderForm {
  return {
    kind: (PROVIDER_KINDS as readonly string[]).includes(p.id) ? (p.id as ProviderKind) : 'oidc',
    clientId: p.clientId,
    issuer: p.issuer ?? '',
    tenant: p.tenant ?? '',
    allowedDomains: (p.allowedDomains ?? []).join(', '),
  };
}

/** The provider to test, or what is missing. The factory validates again; this only catches the obvious. */
export function providerFromForm(f: ProviderForm): { ok: true; provider: Omit<IdpProviderView, 'clientSecretRef'> } | { ok: false; error: string } {
  const clientId = f.clientId.trim();
  if (!clientId) return { ok: false, error: 'Client ID is required.' };
  const provider: Omit<IdpProviderView, 'clientSecretRef'> = { id: f.kind, clientId };
  if (f.kind === 'oidc' || f.kind === 'cloudflare') {
    const issuer = f.issuer.trim();
    if (!/^https:\/\/\S+/.test(issuer)) return { ok: false, error: f.kind === 'cloudflare' ? 'Team domain must be an https URL.' : 'Issuer must be an https URL.' };
    provider.issuer = issuer;
  }
  if (f.kind === 'entra') {
    const tenant = f.tenant.trim();
    if (!tenant) return { ok: false, error: 'Tenant (directory ID or domain) is required.' };
    provider.tenant = tenant;
  }
  const domains = f.allowedDomains.split(/[\s,]+/).map((d) => d.trim().toLowerCase()).filter(Boolean);
  if (domains.length) provider.allowedDomains = [...new Set(domains)];
  return { ok: true, provider };
}

/** The live list without one provider (PUT only removes; the factory refuses a list no admin can sign in with). */
export function withoutProvider(list: IdpProviderView[], id: IdpProviderView['id']): IdpProviderView[] {
  return list.filter((p) => p.id !== id);
}

/** The redirect URI to register with the provider's OAuth client. */
export function redirectUri(loginBase: string, kind: IdpProviderView['id']): string {
  return `${loginBase.replace(/\/+$/, '')}/api/v1/auth/${kind}/callback`;
}

export const MAPPING_ROLES: GroupMapping['role'][] = ['admin', 'operator', 'approver', 'viewer'];
export const MAPPING_NOTE = 'A role applies at the person\'s next sign-in.';

/** One provider's mappings with the group added (a repeat of the same group and role is not added twice). */
export function withMapping(list: GroupMapping[], group: string, role: GroupMapping['role']): { ok: true; mappings: GroupMapping[] } | { ok: false; error: string } {
  const g = group.trim();
  if (!g) return { ok: false, error: 'Group name is required.' };
  if (list.some((m) => m.group.toLowerCase() === g.toLowerCase() && m.role === role)) return { ok: true, mappings: list };
  return { ok: true, mappings: [...list, { group: g, role }] };
}

export function withoutMapping(list: GroupMapping[], group: string, role: GroupMapping['role']): GroupMapping[] {
  return list.filter((m) => !(m.group === group && m.role === role));
}

/** Save one provider's mappings through the route; the error text is what the screen shows (a 403 included). */
export async function saveMappings(
  put: (provider: string, mappings: GroupMapping[]) => Promise<{ mappings: GroupMapping[] }>,
  provider: string,
  mappings: GroupMapping[],
): Promise<{ ok: true; mappings: GroupMapping[] } | { ok: false; error: string }> {
  try {
    return { ok: true, mappings: (await put(provider, mappings)).mappings };
  } catch (e) {
    return { ok: false, error: friendlyText(failed('save the group mappings', e)) };
  }
}

/** E3-S6: the sign-in cause that means an Entra tenant admin must grant consent. */
export const CONSENT_NEEDED = 'consent_needed';
export function needsEntraConsent(providerId: string | undefined, cause: string | undefined): boolean {
  return providerId === 'entra' && cause === CONSENT_NEEDED;
}
export { requirementsView, entraConsentRequest, NO_EXTRA_REQUIREMENTS } from '../setup/provider-guide.js';
