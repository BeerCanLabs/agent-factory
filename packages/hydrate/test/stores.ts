/** Object stores for the tests: S3 and Google Cloud Storage over HTTP, with conditional writes, as the real ones answer. */
import { createHash } from 'node:crypto';
import http from 'node:http';

type Stored = { body: Buffer; generation: number };
export type FakeStore = {
  objects: Map<string, Stored>;
  /** Every request, as `METHOD key`. */
  log: string[];
  env: Record<string, string>;
  uri: string;
  /** Called before each request is answered. Return a status to answer with it, or 'cut' to drop the connection after the write happened. */
  hook: (method: string, key: string) => number | 'cut' | 'hang' | undefined | void;
  close(): Promise<void>;
};

const md5 = (b: Buffer, enc: 'hex' | 'base64') => createHash('md5').update(b).digest(enc);
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

export async function fakeStore(kind: 's3' | 'gcs'): Promise<FakeStore> {
  const objects = new Map<string, Stored>();
  let generation = 1000;
  const store: FakeStore = { objects, log: [], env: {}, uri: kind === 's3' ? 's3://bucket' : 'gs://bucket', hook: () => undefined, close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))) };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const body = Buffer.concat(chunks);
      const method = req.method ?? '';
      let key: string;
      let listing = false;
      let want: string | undefined;
      if (kind === 's3') {
        if (!/^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/us-west-2\/s3\/aws4_request, SignedHeaders=.*host.*, Signature=[0-9a-f]{64}$/.test(req.headers.authorization ?? '')) return void res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
        if (req.headers['x-amz-content-sha256'] !== createHash('sha256').update(body).digest('hex')) return void res.writeHead(400).end();
        key = decodeURIComponent(url.pathname.replace(/^\/bucket\/?/, ''));
        listing = method === 'GET' && key === '';
        if (req.headers['if-none-match'] === '*') want = '';
        else if (req.headers['if-match']) want = String(req.headers['if-match']);
      } else {
        if (req.headers.authorization !== 'Bearer tok') return void res.writeHead(401).end();
        const m = /\/storage\/v1\/b\/bucket\/o\/?(.*)$/.exec(url.pathname);
        key = method === 'POST' ? (url.searchParams.get('name') ?? '') : decodeURIComponent(m?.[1] ?? '');
        listing = method === 'GET' && key === '';
        const g = url.searchParams.get('ifGenerationMatch');
        if (g !== null) want = g === '0' ? '' : g;
      }
      const shown = listing ? `LIST ${url.searchParams.get('prefix')}` : `${method === 'POST' ? 'PUT' : method} ${key}`;
      store.log.push(shown);
      const [verb, ...rest] = shown.split(' ');
      const act = store.hook(verb, rest.join(' '));
      if (act === 'hang') return;
      if (typeof act === 'number') return void res.writeHead(act).end('<Error><Code>Injected</Code></Error>');
      const now = objects.get(key);
      const version = now && (kind === 's3' ? `"${md5(now.body, 'hex')}"` : String(now.generation));
      if (listing) {
        const prefix = url.searchParams.get('prefix') ?? '';
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        // Two objects a page, so paging is always exercised.
        const from = Number(url.searchParams.get(kind === 's3' ? 'continuation-token' : 'pageToken') ?? 0);
        const page = keys.slice(from, from + 2);
        const more = from + 2 < keys.length ? String(from + 2) : '';
        if (kind === 's3') {
          return void res.writeHead(200).end(
            `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${Boolean(more)}</IsTruncated>${more ? `<NextContinuationToken>${more}</NextContinuationToken>` : ''}${page.map((k) => `<Contents><Key>${xml(encodeURIComponent(k).replace(/%2F/g, '/').replace(/%20/g, '+'))}</Key><ETag>&quot;${md5(objects.get(k)!.body, 'hex')}&quot;</ETag></Contents>`).join('')}</ListBucketResult>`,
          );
        }
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ items: page.map((name) => ({ name, md5Hash: md5(objects.get(name)!.body, 'base64'), generation: String(objects.get(name)!.generation) })), ...(more ? { nextPageToken: more } : {}) }));
      }
      if (method === 'GET') {
        // As with a role that may list only its own prefix: a missing key is forbidden, not absent.
        if (!now) return void res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
        return void res.writeHead(200, kind === 's3' ? { etag: version! } : { 'x-goog-generation': version! }).end(now.body);
      }
      if (method === 'DELETE') {
        objects.delete(key);
        return void res.writeHead(204).end();
      }
      if (want !== undefined && want !== (version ?? '')) return void res.writeHead(want !== '' && !now && kind === 's3' ? 404 : 412).end('<Error><Code>PreconditionFailed</Code></Error>');
      objects.set(key, { body, generation: ++generation });
      if (act === 'cut') return void req.socket.destroy();
      if (kind === 's3') res.writeHead(200, { etag: `"${md5(body, 'hex')}"` }).end();
      else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name: key, generation: String(generation), md5Hash: md5(body, 'base64') }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  store.env =
    kind === 's3'
      ? { AWS_ENDPOINT_URL_S3: at, AWS_REGION: 'us-west-2', AWS_ACCESS_KEY_ID: 'AK', AWS_SECRET_ACCESS_KEY: 'sk' }
      : { GCS_API_ENDPOINT: at, GOOGLE_OAUTH_ACCESS_TOKEN: 'tok' };
  return store;
}
