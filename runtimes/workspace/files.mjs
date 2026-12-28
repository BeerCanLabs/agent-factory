// Runs as the build user, so a link in a repository leads nowhere the repository's own commands could not go.
// One request on standard input, one answer on standard output. The working directory is the repository.
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

const MAX_FILE = 2 * 1024 * 1024;
const MAX_LINES = 2000;

function inside(path) {
  const root = process.cwd();
  const full = resolve(root, String(path ?? ''));
  if (full === root || !full.startsWith(root + sep)) throw new Error('the path must be a file inside the repository');
  if (full === root + sep + '.git' || full.startsWith(root + sep + '.git' + sep)) throw new Error('git keeps its own files; use the git tools');
  return full;
}

function text(path) {
  const full = inside(path);
  if (statSync(full).size > MAX_FILE) throw new Error(`the file is larger than ${MAX_FILE} bytes; read it with a command`);
  return readFileSync(full, 'utf8');
}

const actions = {
  read({ path, offset = 1, limit = MAX_LINES }) {
    const lines = text(path).split('\n');
    const from = Math.max(1, Math.floor(offset));
    const part = lines.slice(from - 1, from - 1 + Math.min(MAX_LINES, Math.max(1, Math.floor(limit))));
    return { lines: lines.length, from, content: part.join('\n') };
  },
  write({ path, content }) {
    const full = inside(path);
    if (typeof content !== 'string' || content.length > MAX_FILE) throw new Error('content must be text of at most 2 MB');
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    return { ok: true, bytes: Buffer.byteLength(content) };
  },
  edit({ path, old_text: before, new_text: after }) {
    const now = text(path);
    if (typeof before !== 'string' || !before || typeof after !== 'string') throw new Error('old_text and new_text must be text');
    const times = now.split(before).length - 1;
    if (times !== 1) throw new Error(times ? `old_text is in the file ${times} times; include more of the lines around it` : 'old_text is not in the file');
    writeFileSync(inside(path), now.replace(before, () => after));
    return { ok: true };
  },
};

let raw = '';
for await (const chunk of process.stdin) raw += chunk;
let answer;
try {
  const { action, ...rest } = JSON.parse(raw);
  answer = actions[action](rest);
} catch (err) {
  answer = { error: err instanceof Error ? err.message : String(err) };
}
process.stdout.write(JSON.stringify(answer));
