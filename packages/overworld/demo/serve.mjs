// Local viewport for developers: serves demo/ and dist/ on http://127.0.0.1:5199 (no credentials, no factory calls).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const root = join(import.meta.dirname, '..');
const types = { '.html': 'text/html', '.js': 'text/javascript' };
createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x').pathname;
  const file = normalize(url === '/' ? '/demo/index.html' : url);
  if (!/^\/(demo|dist)\//.test(file)) return void res.writeHead(404).end('not found');
  try {
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(await readFile(join(root, file)));
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(5199, '127.0.0.1', () => console.log('Overworld at http://127.0.0.1:5199'));
