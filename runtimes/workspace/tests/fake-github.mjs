// A stand-in for GitHub and the gatekeeper-egress: real git repositories served over HTTP by git itself, a list of pull
// requests, and a record of what each request carried.
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgSign=false', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

/** `prefix` is where the git routes start: `/github-git` for the gatekeeper-egress, empty for GitHub itself. */
export async function fakeGitHub(repositories, { prefix = '', api = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fake-github-'));
  const seen = [];
  const pulls = [];
  for (const repo of repositories) {
    const work = join(root, 'work', repo);
    mkdirSync(work, { recursive: true });
    git(work, 'init', '-q');
    writeFileSync(join(work, 'README.md'), `# ${repo}\n`);
    writeFileSync(join(work, 'test.sh'), 'test -f feature.txt && echo passed\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', 'first');
    const bare = join(root, 'served', `${repo}.git`);
    mkdirSync(join(bare, '..'), { recursive: true });
    git(root, 'clone', '-q', '--bare', work, bare);
    git(bare, 'config', 'http.receivepack', 'true');
  }
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    seen.push({ method: req.method, url, headers: req.headers, at: Date.now() });
    if (url.startsWith(`${api}/repos/`) && url.endsWith('/pulls')) {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const pull = { number: pulls.length + 1, repository: url.slice(api.length + 7, -6), ...JSON.parse(raw) };
        pulls.push(pull);
        res.statusCode = 201;
        res.end(JSON.stringify({ number: pull.number, html_url: `https://github.com/${pull.repository}/pull/${pull.number}` }));
      });
      return;
    }
    if (!url.startsWith(`${prefix}/`)) { res.statusCode = 404; return void res.end(); }
    const [path, query = ''] = url.slice(prefix.length).split('?');
    const cgi = spawn('git', ['http-backend'], {
      env: {
        PATH: process.env.PATH, GIT_PROJECT_ROOT: join(root, 'served'), GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: path, QUERY_STRING: query, REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers['content-type'] ?? '', HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '', GIT_PROTOCOL: req.headers['git-protocol'] ?? '',
        ...(req.headers['content-length'] ? { CONTENT_LENGTH: req.headers['content-length'] } : {}), REMOTE_USER: 't', REMOTE_ADDR: '127.0.0.1',
      },
    });
    req.pipe(cgi.stdin);
    cgi.stdin.on('error', () => undefined);
    let head = Buffer.alloc(0);
    let sent = false;
    cgi.stdout.on('data', (c) => {
      if (sent) return void res.write(c);
      head = Buffer.concat([head, c]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      for (const l of head.subarray(0, end).toString().split('\r\n')) {
        const [k, v] = [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()];
        if (k.toLowerCase() === 'status') res.statusCode = parseInt(v, 10);
        else res.setHeader(k, v);
      }
      sent = true;
      res.write(head.subarray(end + 4));
    });
    cgi.stdout.on('end', () => res.end());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const bare = (repo) => join(root, 'served', `${repo}.git`);
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    pulls,
    branches: (repo) => git(bare(repo), 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n'),
    files: (repo, branch) => git(bare(repo), 'ls-tree', '-r', '--name-only', branch).split('\n'),
    close() {
      server.closeAllConnections();
      server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
