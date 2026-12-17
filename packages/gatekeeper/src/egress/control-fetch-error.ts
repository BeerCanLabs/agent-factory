/**
 * A failed call to the control plane, named. Node's fetch reports an unresolvable name as the bare message "fetch failed",
 * with the DNS code on `cause`; the operator then sees only a log line. This names the host and the code so the cause
 * (for example a private DNS zone the gatekeeper's VPC is not associated with) is visible.
 */
export function controlFetchError(factoryUrl: string, err: unknown): Error {
  let host = factoryUrl;
  try {
    host = new URL(factoryUrl).hostname;
  } catch {
    /* keep the raw value */
  }
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : undefined;
  const base = err instanceof Error ? err.message : String(err);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new Error(`cannot resolve the control plane host ${host} (${code}): check that this VPC resolves the control plane's private DNS name`);
  }
  return new Error(`control plane host ${host} unreachable: ${base}${code ? ` (${code})` : ''}`);
}

/** fetch against the control plane; a network failure is thrown as the named error from controlFetchError. */
export async function controlFetch(
  factoryUrl: string,
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  try {
    return await fetchImpl(url, init);
  } catch (err) {
    throw controlFetchError(factoryUrl, err);
  }
}
