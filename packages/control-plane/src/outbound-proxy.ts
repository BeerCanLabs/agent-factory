import { Agent, Dispatcher, ProxyAgent, setGlobalDispatcher } from 'undici';

/** Opt-in outbound HTTPS proxy for the control plane's own third-party calls (fetch). Unset: today's direct behaviour. */
export const OUTBOUND_PROXY_ENV = 'FACTORY_OUTBOUND_HTTPS_PROXY';

export class OutboundProxyConfigError extends Error {
  constructor(reason: string) {
    // The raw value is never echoed: a proxy URL may carry credentials.
    super(`${OUTBOUND_PROXY_ENV} is invalid: ${reason}. Expected an http:// or https:// URL such as http://proxy.example.internal:8081, or leave it unset for direct connections.`);
    this.name = 'OutboundProxyConfigError';
  }
}

/** The proxy URL when the flag is set, undefined when unset or blank. Throws OutboundProxyConfigError when malformed. */
export function parseOutboundProxy(env: NodeJS.ProcessEnv = process.env): URL | undefined {
  const raw = env[OUTBOUND_PROXY_ENV]?.trim();
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OutboundProxyConfigError('not a parseable URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new OutboundProxyConfigError('scheme must be http or https');
  if (!url.hostname) throw new OutboundProxyConfigError('host is missing');
  if (url.pathname !== '/' || url.search || url.hash) throw new OutboundProxyConfigError('path, query and fragment are not allowed');
  return url;
}

/** Host and port only, safe to log (never user info). */
export function proxyLabel(url: URL): string {
  return url.host;
}

/** Sends https: requests through the proxy and everything else (plain http to internal services) direct. */
class HttpsViaProxyDispatcher extends Dispatcher {
  constructor(private readonly direct: Dispatcher, private readonly proxied: Dispatcher) {
    super();
  }
  dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers): boolean {
    const origin = typeof options.origin === 'string' ? options.origin : options.origin?.toString() ?? '';
    return (origin.startsWith('https:') ? this.proxied : this.direct).dispatch(options, handler);
  }
  async close(): Promise<void> {
    await Promise.all([this.direct.close(), this.proxied.close()]);
  }
  async destroy(): Promise<void> {
    await Promise.all([this.direct.destroy(), this.proxied.destroy()]);
  }
}

export function createOutboundProxyDispatcher(proxy: URL): Dispatcher {
  return new HttpsViaProxyDispatcher(new Agent(), new ProxyAgent({ uri: proxy.href }));
}

let installedFor: string | undefined;

/**
 * Called at start-up. Unset: does nothing at all (the default path is untouched). Set: installs the dispatcher fetch uses.
 * Malformed: throws, so start-up fails with a clear message.
 */
export function installOutboundProxy(env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = console.log): URL | undefined {
  const proxy = parseOutboundProxy(env);
  if (!proxy) return undefined;
  if (installedFor !== proxy.href) {
    setGlobalDispatcher(createOutboundProxyDispatcher(proxy));
    installedFor = proxy.href;
    log(`[control-plane] outbound HTTPS goes via proxy ${proxyLabel(proxy)}`);
  }
  return proxy;
}
