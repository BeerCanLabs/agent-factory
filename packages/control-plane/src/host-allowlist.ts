import { isIP } from 'node:net';

/**
 * Private network: the control plane answers only the hosts the deployment names (FACTORY_ALLOWED_HOSTS, comma
 * separated). Internal names (*.internal, *.local), IP literals and localhost are always accepted, so service
 * discovery, health probes and in-VPC callers keep working. An empty list accepts every host (local development).
 */
export function hostAllowlist(raw: string | undefined): (hostHeader: string | undefined) => boolean {
  const allowed = new Set(
    (raw ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
  if (allowed.size === 0) return () => true;
  return (hostHeader) => {
    if (!hostHeader) return false;
    let host = hostHeader.trim().toLowerCase();
    if (host.startsWith('[')) host = host.slice(1, host.indexOf(']'));
    else if (host.lastIndexOf(':') > -1 && host.indexOf(':') === host.lastIndexOf(':')) host = host.slice(0, host.lastIndexOf(':'));
    if (host.endsWith('.')) host = host.slice(0, -1);
    if (isIP(host) || host === 'localhost' || host.endsWith('.internal') || host.endsWith('.local')) return true;
    return allowed.has(host);
  };
}
