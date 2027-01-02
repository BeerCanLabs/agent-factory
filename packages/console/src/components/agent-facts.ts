/**
 * GAP-425: the agent's memory size as the factory reported it. The factory answers 0 when it has not measured the
 * notebook, so 0 and a missing value both read "Not reported" rather than a size the console cannot know.
 */
export function memorySizeLabel(sizeKb: number | undefined | null): string {
  if (typeof sizeKb !== 'number' || !Number.isFinite(sizeKb) || sizeKb <= 0) return 'Not reported';
  return sizeKb > 1024 ? `${(sizeKb / 1024).toFixed(1)} MB` : `${Math.round(sizeKb)} KB`;
}
