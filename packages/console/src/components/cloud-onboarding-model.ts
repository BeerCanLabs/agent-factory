/**
 * Epic #1002 item 17: the one-click cloud provider step (AWS Bedrock, Google Vertex AI) of "Onboard AI Provider".
 * Pure helpers so the modal stays thin and the rules are tested.
 */
import type { AdmitModelRequest, CloudModel, CloudModelAccess, CloudProviderInfo } from '../api/types.js';

/** The selector value for a cloud provider in the onboarding modal (API-key vendors use their template id). */
export const CLOUD_VENDOR_PREFIX = 'cloud:';
export function cloudVendorKey(id: CloudProviderInfo['id']): string {
  return `${CLOUD_VENDOR_PREFIX}${id}`;
}
export function cloudProviderIdOf(vendorKey: string): CloudProviderInfo['id'] | undefined {
  if (!vendorKey.startsWith(CLOUD_VENDOR_PREFIX)) return undefined;
  const id = vendorKey.slice(CLOUD_VENDOR_PREFIX.length);
  return id === 'bedrock' || id === 'vertex' ? id : undefined;
}

/** The provider the empty state offers first: the configured cloud the factory runs on, else any configured one. */
export function recommendedCloudProvider(providers: CloudProviderInfo[]): CloudProviderInfo | undefined {
  return providers.find((p) => p.native && p.configured) ?? providers.find((p) => p.configured);
}

/** An admin can admit a model the identity can call, or one the cloud gives no free check for (probe it after). */
export function isCloudModelSelectable(m: Pick<CloudModel, 'access'>): boolean {
  return m.access === 'available' || m.access === 'unknown';
}

export function accessBadge(access: CloudModelAccess): { label: string; tone: 'ok' | 'warn' | 'blocked' } {
  switch (access) {
    case 'available':
      return { label: 'Ready to use', tone: 'ok' };
    case 'unknown':
      return { label: 'Check access', tone: 'warn' };
    case 'needs_access':
      return { label: 'Needs access', tone: 'blocked' };
    default:
      return { label: 'Not in this region', tone: 'blocked' };
  }
}

export function accessCounts(models: Pick<CloudModel, 'access'>[]): Record<CloudModelAccess, number> {
  const out: Record<CloudModelAccess, number> = { available: 0, unknown: 0, needs_access: 0, unavailable: 0 };
  for (const m of models) out[m.access] += 1;
  return out;
}

/** Pre-select a few ready models the factory has a reference price for; the admin changes the choice freely. */
export function initialCloudSelection(models: CloudModel[], max = 3): Set<string> {
  return new Set(models.filter((m) => m.access === 'available' && m.suggestedPrice).slice(0, max).map((m) => m.id));
}

/**
 * GAP-461: a cloud model the catalog already has (same provider, model id and region) is not offered again, so a second
 * pass through this step never makes a second entry for the same model under a "-bedrock" or "-vertex" name.
 */
export function cloudModelAlreadyAdmitted(
  m: Pick<CloudModel, 'id' | 'provider' | 'region'>,
  admitted: Array<{ id?: string; provider?: string; region?: string; credentialMode?: string }>,
): boolean {
  return admitted.some(
    (a) => a.credentialMode !== 'subscription' && a.provider === m.provider && a.id === m.id && (a.region ?? '') === (m.region ?? ''),
  );
}

const PROVIDER_SUFFIX: Record<CloudModel['provider'], string> = {
  'bedrock-converse': 'bedrock',
  'vertex-gemini': 'vertex',
  'vertex-anthropic': 'vertex',
};

/** A catalog name that does not collide with an admitted model or another pick (e.g. Claude by API key and on Bedrock). */
export function cloudAdmitName(m: Pick<CloudModel, 'id' | 'provider' | 'suggestedFriendlyName'>, taken: Set<string>): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9._:@/-]+/g, '-').slice(0, 128);
  const candidates = [m.suggestedFriendlyName, `${m.suggestedFriendlyName}-${PROVIDER_SUFFIX[m.provider]}`, m.id].map(clean);
  for (const c of candidates) if (c && !taken.has(c)) return c;
  let i = 2;
  while (taken.has(clean(`${candidates[1]}-${i}`))) i += 1;
  return clean(`${candidates[1]}-${i}`);
}

/** Cloud models are admitted by provider and region (the factory's cloud identity), never through a vendor key. */
export function cloudAdmitRequest(m: CloudModel, name: string, price: { input: number; output: number }): AdmitModelRequest {
  return { name, id: m.id, provider: m.provider, region: m.region, price: { inputPerMTok: price.input, outputPerMTok: price.output } };
}
