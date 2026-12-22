/** Safe Markdown subset for agent chat bubbles. Never emits raw HTML. */

export type MdInline =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'strong'; children: MdInline[] }
  | { type: 'em'; children: MdInline[] }
  | { type: 'link'; href: string; children: MdInline[] }
  | { type: 'break' };

export type MdBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: MdInline[] }
  | { type: 'paragraph'; children: MdInline[] }
  | { type: 'list'; ordered: boolean; items: MdInline[][] }
  | { type: 'code'; lang?: string; value: string }
  | { type: 'table'; headers: MdInline[][]; rows: MdInline[][][] }
  | { type: 'hr' };

/**
 * Only these link targets are rendered as links: absolute http(s), mailto, an in-page fragment, or a same-origin path.
 * `//host` and `/\host` are protocol-relative to browsers, so a path must not start with a second slash or a backslash.
 */
const SAFE_HREF = /^(?:https?:\/\/|mailto:|#|\/(?![/\\]))/i;
// Browsers drop ASCII tab, LF and CR anywhere in a URL and trim C0 controls and spaces at its ends, so `java\tscript:`
// would still run. Any control character or space inside a link target is refused outright.
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f]/;

/** The link target to render, or undefined to show the Markdown as plain text. Allow-list only. */
export function safeHref(href: string): string | undefined {
  const trimmed = href.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
  if (!trimmed || CONTROL_OR_SPACE.test(trimmed)) return undefined;
  if (trimmed.includes('\\')) return undefined;
  return SAFE_HREF.test(trimmed) ? trimmed : undefined;
}

function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|')) row = row.slice(0, -1);
  return row.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isHr(line: string): boolean {
  return /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line);
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const SPACE_CHAR = /\s/;

/** An `_` closer must end a word: next is the end, whitespace, or punctuation that itself ends the word (`_this_.` yes, `__init__.py` no). */
function underscoreCanCloseBefore(src: string, at: number): boolean {
  const next = src[at];
  if (next === undefined || SPACE_CHAR.test(next)) return true;
  if (WORD_CHAR.test(next) || next === '_') return false;
  const after = src[at + 1];
  return after === undefined || !WORD_CHAR.test(after);
}

/**
 * Where the emphasis opened by `mark` at `open` closes, or -1. The content may not start or end with whitespace. `_` and
 * `__` also follow word boundaries (no intraword open or close), so `snake_case` and `__init__.py` stay literal.
 */
function findCloser(src: string, mark: string, open: number): number {
  const after = src[open + mark.length];
  if (after === undefined || SPACE_CHAR.test(after)) return -1;
  const underscore = mark[0] === '_';
  if (underscore && open > 0 && WORD_CHAR.test(src[open - 1])) return -1;
  let from = open + mark.length + 1;
  while (from <= src.length - mark.length) {
    const end = src.indexOf(mark, from);
    if (end === -1) return -1;
    const before = src[end - 1];
    const next = src[end + mark.length];
    const doubled = mark.length === 1 && next === mark;
    const closes =
      !SPACE_CHAR.test(before) &&
      !doubled &&
      !(underscore && !underscoreCanCloseBefore(src, end + mark.length));
    if (closes) return end;
    from = end + (doubled ? 2 : 1);
  }
  return -1;
}

export function parseInline(src: string): MdInline[] {
  const out: MdInline[] = [];
  let i = 0;
  const pushText = (value: string) => {
    if (!value) return;
    const last = out[out.length - 1];
    if (last?.type === 'text') last.value += value;
    else out.push({ type: 'text', value });
  };

  while (i < src.length) {
    if (src[i] === '\n') {
      out.push({ type: 'break' });
      i += 1;
      continue;
    }
    if (src[i] === '`') {
      const end = src.indexOf('`', i + 1);
      if (end !== -1) {
        out.push({ type: 'code', value: src.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (src.startsWith('**', i) || src.startsWith('__', i)) {
      const mark = src.slice(i, i + 2);
      const end = findCloser(src, mark, i);
      if (end !== -1) {
        out.push({ type: 'strong', children: parseInline(src.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if ((src[i] === '*' || src[i] === '_') && src[i + 1] !== src[i]) {
      const mark = src[i];
      const end = findCloser(src, mark, i);
      if (end !== -1) {
        out.push({ type: 'em', children: parseInline(src.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    if (src[i] === '[') {
      const close = src.indexOf(']', i + 1);
      if (close !== -1 && src[close + 1] === '(') {
        const hrefEnd = src.indexOf(')', close + 2);
        if (hrefEnd !== -1) {
          const href = safeHref(src.slice(close + 2, hrefEnd));
          const label = src.slice(i + 1, close);
          if (href) out.push({ type: 'link', href, children: parseInline(label) });
          else pushText(src.slice(i, hrefEnd + 1));
          i = hrefEnd + 1;
          continue;
        }
      }
    }
    pushText(src[i]);
    i += 1;
  }
  return out;
}

export function parseMarkdown(src: string): MdBlock[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  const flushParagraph = (buf: string[]) => {
    if (buf.length === 0) return;
    blocks.push({ type: 'paragraph', children: parseInline(buf.join('\n')) });
    buf.length = 0;
  };

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    const fence = line.match(/^```(.*)$/);
    if (fence) {
      const lang = fence[1].trim() || undefined;
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, value: body.join('\n') });
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      blocks.push({
        type: 'heading',
        level: heading[1].length as 1 | 2 | 3 | 4 | 5 | 6,
        children: parseInline(heading[2].trim()),
      });
      i += 1;
      continue;
    }

    if (isHr(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line).map(parseInline);
      i += 2;
      const rows: MdInline[][][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]).map(parseInline));
        i += 1;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    const ul = line.match(/^\s*[-*+]\s+(.+)$/);
    const ol = line.match(/^\s*\d+\.\s+(.+)$/);
    if (ul || ol) {
      const ordered = Boolean(ol);
      const items: MdInline[][] = [];
      while (i < lines.length) {
        const item = ordered ? lines[i].match(/^\s*\d+\.\s+(.+)$/) : lines[i].match(/^\s*[-*+]\s+(.+)$/);
        if (!item) break;
        items.push(parseInline(item[1]));
        i += 1;
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    const para: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^```/.test(lines[i]) &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !isHr(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      para.push(lines[i]);
      i += 1;
    }
    flushParagraph(para);
  }

  return blocks;
}
