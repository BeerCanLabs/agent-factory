// Interactive prompts for `factory install`.
// Arrow-key menus run only when both stdin and stdout are TTYs. Piped stdin, --answers,
// and unit tests keep a plain readline fallback that still accepts typed values.
import { createInterface } from 'node:readline/promises';

export function isInteractive({ stdin, yes } = {}) {
  return !yes && Boolean(stdin?.isTTY);
}

export function isRichTty({ stdin, stdout, yes } = {}) {
  return isInteractive({ stdin, yes }) && Boolean(stdout?.isTTY);
}

function write(stdout, text) {
  stdout.write(text);
}

async function readLine(stdin, stdout, prompt) {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return (await rl.question(prompt)).trim();
  } finally {
    rl.close();
  }
}

function optionIndex(options, value) {
  const i = options.findIndex((o) => o.value === value);
  return i >= 0 ? i : 0;
}

const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** Visible column width of a line after stripping CSI sequences. */
export function visibleLength(text) {
  return String(text).replace(ANSI_CSI, '').length;
}

/** Terminal rows occupied by `text`, counting soft-wrap at `columns` (default 80). */
export function wrappedRowCount(text, columns = 80) {
  const cols = Math.max(1, Number(columns) || 80);
  const raw = String(text);
  const parts = raw.split('\n');
  const lines = raw.endsWith('\n') ? parts.slice(0, -1) : parts;
  let rows = 0;
  for (const line of lines) {
    const w = visibleLength(line);
    rows += w === 0 ? 1 : Math.ceil(w / cols);
  }
  return rows;
}

function menuText(message, options, index, hint) {
  const lines = ['', message];
  if (hint) lines.push(hint);
  for (let i = 0; i < options.length; i++) {
    const mark = i === index ? '❯' : ' ';
    const extra = options[i].hint ? `  ${options[i].hint}` : '';
    lines.push(`  ${mark} ${options[i].label}${extra}`);
  }
  lines.push('  ↑/↓ move · Enter select');
  return `${lines.join('\n')}\n`;
}

function eraseDrawn(stdout, rows) {
  // CSI n A still lands on the first menu row after the terminal scrolled at the
  // bottom of the screen. Save/restore cursor (\x1b7 / \x1b8) does not.
  if (rows > 0) write(stdout, `\x1b[${rows}A\r\x1b[J`);
}

async function readKey(stdin) {
  return await new Promise((resolve, reject) => {
    const onData = (chunk) => {
      stdin.removeListener('data', onData);
      const s = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      resolve(s);
    };
    stdin.on('data', onData);
    stdin.once('error', reject);
  });
}

async function selectRich(stdin, stdout, message, options, initial, hint) {
  let index = optionIndex(options, initial);
  const canRaw = typeof stdin.setRawMode === 'function';
  if (canRaw) stdin.setRawMode(true);
  stdin.resume();
  let drawnRows = 0;
  const columns = () => stdout.columns || 80;
  const paint = () => {
    eraseDrawn(stdout, drawnRows);
    const text = menuText(message, options, index, hint);
    write(stdout, text);
    drawnRows = wrappedRowCount(text, columns());
  };
  const finish = (choice) => {
    eraseDrawn(stdout, drawnRows);
    write(stdout, `${message}: ${choice.label}\n`);
    return choice.value;
  };
  try {
    for (;;) {
      paint();
      const key = await readKey(stdin);
      if (key === '\u0003') throw new Error('cancelled');
      if (key === '\r' || key === '\n') return finish(options[index]);
      if (key === '\u001b[A' || key === 'k') index = (index + options.length - 1) % options.length;
      else if (key === '\u001b[B' || key === 'j') index = (index + 1) % options.length;
      else {
        const typed = key.trim().toLowerCase();
        const hit = options.find((o) => String(o.value).toLowerCase() === typed || o.label.toLowerCase() === typed);
        if (hit) return finish(hit);
      }
    }
  } finally {
    if (canRaw) stdin.setRawMode(false);
  }
}

export function createPrompter({ stdin, stdout, yes = false } = {}) {
  const interactive = isInteractive({ stdin, yes });
  const rich = isRichTty({ stdin, stdout, yes });

  const ask = async (q, def) => {
    if (!interactive) {
      if (def !== undefined) return def;
      throw new Error(`missing answer: ${q} (pass --answers or run interactively)`);
    }
    const suffix = def !== undefined && def !== '' ? ` [${def}]` : '';
    const a = await readLine(stdin, stdout, `${q}${suffix}: `);
    return a || def;
  };

  const select = async (message, options, def, { hint } = {}) => {
    if (!options?.length) throw new Error(`no choices for ${message}`);
    const initial = def !== undefined ? def : options[0].value;
    if (!interactive) return initial;
    if (rich) return selectRich(stdin, stdout, message, options, initial, hint);
    write(stdout, `\n${message}\n`);
    if (hint) write(stdout, `${hint}\n`);
    for (const o of options) write(stdout, `  ${o.label}${o.hint ? `  ${o.hint}` : ''}\n`);
    const typed = await ask(message, initial);
    const hit = options.find((o) => String(o.value).toLowerCase() === String(typed).toLowerCase()
      || o.label.toLowerCase() === String(typed).toLowerCase());
    if (hit) return hit.value;
    if (typed === '' || typed === undefined) return initial;
    const asNum = Number(typed);
    if (Number.isInteger(asNum) && asNum >= 1 && asNum <= options.length) return options[asNum - 1].value;
    return typed;
  };

  const confirm = async (q, { defaultYes = false } = {}) => {
    if (yes) return true;
    if (!interactive) return false;
    if (rich) {
      const picked = await select(q, [
        { value: 'yes', label: defaultYes ? 'Yes (default)' : 'Yes' },
        { value: 'no', label: defaultYes ? 'No' : 'No (default)' },
      ], defaultYes ? 'yes' : 'no');
      return picked === 'yes';
    }
    const def = defaultYes ? 'yes' : 'no';
    return /^y(es)?$/i.test(await ask(`${q} (yes/no)`, def));
  };

  const askSecret = async (q, { allowEmpty = false } = {}) => {
    if (!interactive) throw new Error(`missing answer: ${q}`);
    write(stdout, `${q}: `);
    if (typeof stdin.setRawMode === 'function') {
      return await new Promise((resolve, reject) => {
        let buf = '';
        stdin.setRawMode(true);
        stdin.resume();
        const onData = (chunk) => {
          const s = chunk.toString('utf8');
          if (s === '\n' || s === '\r' || s === '\r\n') {
            stdin.setRawMode(false);
            stdin.removeListener('data', onData);
            write(stdout, '\n');
            resolve(buf.trim());
          } else if (s === '\u0003') {
            stdin.setRawMode(false);
            stdin.removeListener('data', onData);
            reject(new Error('cancelled'));
          } else if (s === '\u007f' || s === '\b') buf = buf.slice(0, -1);
          else buf += s;
        };
        stdin.on('data', onData);
      });
    }
    const value = await readLine(stdin, stdout, '');
    if (!value && !allowEmpty) return '';
    return value;
  };

  return { interactive, rich, ask, select, confirm, askSecret };
}
