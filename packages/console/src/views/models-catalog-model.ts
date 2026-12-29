import type { StoredModel } from '../api/types.js';
import { isSubscriptionModel, modelDisplayLabel } from '../components/models-model.js';

export type CatalogSortKey = 'name' | 'provider' | 'capabilities' | 'price';
export type CatalogSortDir = 'asc' | 'desc';

export const CAPABILITY_FILTERS = ['text', 'images', 'video', 'audio', 'vision', 'reasoning', 'tools'] as const;

const CAPABILITY_LABELS: Record<string, string> = {
  text: 'Writes text',
  images: 'Makes images',
  video: 'Makes video',
  audio: 'Works with audio',
  vision: 'Reads images',
  reasoning: 'Reasons',
  tools: 'Uses tools',
  unknown: 'unknown',
};

export function capabilityLabels(model: StoredModel): string[] {
  const caps = model.capabilities;
  if (!caps || caps.known === false) return ['unknown'];
  if (caps.capabilities.length === 0) return ['embeddings'];
  return caps.capabilities;
}

export function capabilityText(model: StoredModel): string {
  return capabilityLabels(model).map((c) => CAPABILITY_LABELS[c] ?? c).join(', ');
}

export function providerSortKey(model: StoredModel): string {
  const vendor = (model.vendorId || model.provider || '').toLowerCase();
  const sub = isSubscriptionModel(model) ? '1' : '0';
  return `${vendor}\0${sub}\0${model.name.toLowerCase()}`;
}

export function capabilitySortKey(model: StoredModel): string {
  const labels = capabilityLabels(model);
  if (labels[0] === 'unknown') return `1\0${model.name.toLowerCase()}`;
  return `0\0${[...labels].sort().join(',')}\0${model.name.toLowerCase()}`;
}

export function priceSortKey(model: StoredModel): [number, number, string] {
  const input = model.price?.inputPerMTok;
  const output = model.price?.outputPerMTok;
  return [
    typeof input === 'number' ? input : Number.POSITIVE_INFINITY,
    typeof output === 'number' ? output : Number.POSITIVE_INFINITY,
    model.name.toLowerCase(),
  ];
}

export function compareModels(a: StoredModel, b: StoredModel, key: CatalogSortKey, dir: CatalogSortDir): number {
  let cmp = 0;
  if (key === 'name') cmp = a.name.localeCompare(b.name);
  else if (key === 'provider') cmp = providerSortKey(a).localeCompare(providerSortKey(b));
  else if (key === 'capabilities') cmp = capabilitySortKey(a).localeCompare(capabilitySortKey(b));
  else {
    const pa = priceSortKey(a);
    const pb = priceSortKey(b);
    cmp = pa[0] - pb[0] || pa[1] - pb[1] || pa[2].localeCompare(pb[2]);
  }
  return dir === 'desc' ? -cmp : cmp;
}

export function nextSort(currentKey: CatalogSortKey | null, currentDir: CatalogSortDir, clicked: CatalogSortKey): { key: CatalogSortKey; dir: CatalogSortDir } {
  if (currentKey === clicked) return { key: clicked, dir: currentDir === 'asc' ? 'desc' : 'asc' };
  return { key: clicked, dir: 'asc' };
}

export function filterModels(
  models: readonly StoredModel[],
  search: string,
  capability: string,
): StoredModel[] {
  const q = search.toLowerCase();
  return models.filter((m) => {
    const matchesSearch =
      !q ||
      m.name.toLowerCase().includes(q) ||
      m.id.toLowerCase().includes(q) ||
      (m.vendorId ?? '').toLowerCase().includes(q) ||
      (m.connectionName ?? '').toLowerCase().includes(q) ||
      modelDisplayLabel(m).toLowerCase().includes(q);
    if (!matchesSearch) return false;
    if (!capability || capability === 'all') return true;
    return capabilityLabels(m).includes(capability);
  });
}

export function sortModels(models: readonly StoredModel[], key: CatalogSortKey | null, dir: CatalogSortDir): StoredModel[] {
  if (!key) return [...models];
  return [...models].sort((a, b) => compareModels(a, b, key, dir));
}

export function sortMark(active: boolean, dir: CatalogSortDir): string {
  if (!active) return ' ↕';
  return dir === 'asc' ? ' ↑' : ' ↓';
}
