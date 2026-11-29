/**
 * Tolerant extraction of a JSON value from a model reply. Models often wrap JSON in a
 * markdown fence or a sentence; a strict parse of the whole string then fails.
 */

export type JsonExtraction =
  | { ok: true; value: unknown; text: string }
  | { ok: false; reason: 'empty' | 'not_json' | 'truncated' };

const FENCE = /```(?:json)?\s*([\s\S]*?)```/i;

/** True when a string looks like it was cut off mid-JSON (unbalanced braces/brackets, or an open string). */
export function looksTruncatedJson(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  let depth = 0;
  let inStr = false;
  let escape = false;
  let started = false;
  for (const ch of t) {
    if (inStr) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      started = true;
      depth++;
    } else if (ch === '}' || ch === ']') {
      depth--;
    }
  }
  return started && (inStr || depth > 0);
}

/**
 * The first JSON object or array in `raw`, or a failure. A markdown fence is tried first,
 * then a balanced `{...}` or `[...]` span, then a parse of the trimmed string.
 */
export function extractJson(raw: unknown): JsonExtraction {
  if (raw == null) return { ok: false, reason: 'empty' };
  if (typeof raw !== 'string') {
    return { ok: true, value: raw, text: JSON.stringify(raw) };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };

  const fenced = FENCE.exec(trimmed);
  const candidates: string[] = [];
  if (fenced?.[1]?.trim()) candidates.push(fenced[1].trim());
  const span = firstJsonSpan(trimmed);
  if (span) candidates.push(span);
  if (!candidates.includes(trimmed)) candidates.push(trimmed);

  let sawTruncated = false;
  for (const c of candidates) {
    try {
      const value = JSON.parse(c) as unknown;
      return { ok: true, value, text: c };
    } catch {
      if (looksTruncatedJson(c)) sawTruncated = true;
    }
  }
  return { ok: false, reason: sawTruncated ? 'truncated' : 'not_json' };
}

function firstJsonSpan(s: string): string | undefined {
  const start = [...s].findIndex((ch) => ch === '{' || ch === '[');
  if (start < 0) return undefined;
  const open = s[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return undefined;
}
