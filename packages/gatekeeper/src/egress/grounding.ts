import { createHash } from 'node:crypto';

/**
 * AP3 (DESIGN_AUTHORITY §6.16, GAP-178): answers given without tools are footnoted. The gatekeeper-egress warns the
 * model up front, remembers each run's recent final answers (text in memory only; the ledger gets a hash), and
 * footnotes replies on the reply paths it controls.
 */

export const NO_TOOLS_FOOTNOTE = '[no tools called]';
export const NO_MODEL_FOOTNOTE = '[no model or tools used]';

export function failoverFootnote(fromModel: string, toModel: string): string {
  return `[model failed over: ${fromModel} -> ${toModel}]`;
}

/** The standing note added to every model request that offers tools (AP3.1). */
export const GROUNDING_NOTE =
  `Factory notice: a reply you give without calling a tool is delivered to the user with the footnote "${NO_TOOLS_FOOTNOTE}". ` +
  'If your answer depends on live data, call the tool first.';

/** The one extra turn a `grounding: warn-once` policy gives the model (AP3.3). */
export const GROUNDING_RETRY_NOTICE =
  `Factory notice: you answered without calling a tool, so this reply will be delivered with the footnote "${NO_TOOLS_FOOTNOTE}". ` +
  'If your answer depends on live data, call the tool now. Otherwise, reply again with your answer.';

/** The names of the tools an OpenAI-format request declares. */
export function toolNamesOf(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  const names: string[] = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    const fn = (t as { function?: { name?: unknown } }).function;
    const name = fn && typeof fn.name === 'string' ? fn.name : typeof (t as { name?: unknown }).name === 'string' ? (t as { name: string }).name : undefined;
    if (name) names.push(name);
  }
  return names;
}

/** Whether the turn (everything after the last user message) already returned tool results to the model. */
export function toolResultsInTurn(messages: ReadonlyArray<{ role: string }>): boolean {
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role === 'user') lastUser = i;
  });
  return messages.slice(lastUser + 1).some((m) => m.role === 'tool');
}

/** Whether a request carries earlier turns that an agent could leave out and still ask the same thing (GAP-418). */
export function carriesEarlierTurns(messages: unknown): boolean {
  if (!Array.isArray(messages) || toolResultsInTurn(messages)) return false;
  const lastUser = messages.map((m) => m?.role).lastIndexOf('user');
  return messages.slice(0, Math.max(0, lastUser)).some((m) => m?.role === 'assistant');
}

/** Tool names as they are reported (progress route ids, ledger `mcpName`): identifier characters only, never free text. */
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,120}$/;

/** A tool result that says it failed: the runtime's own `error: ...` text, or a JSON body with a top-level `error`. */
function toolResultFailed(content: unknown): boolean {
  if (typeof content !== 'string') return false;
  const text = content.trim();
  if (/^error\b/i.test(text)) return true;
  if (!text.startsWith('{')) return false;
  try {
    const v = JSON.parse(text) as { error?: unknown };
    return Boolean(v && typeof v === 'object' && !Array.isArray(v) && v.error);
  } catch {
    return false;
  }
}

/**
 * GAP-333: the tools an agent ran in its own container (an adopted skill, memory recall) since its last model call.
 * Those runs never pass through the gatekeeper-egress as calls of their own, so the turn summary said "called 0 tools"
 * and the ledger had no record of them. The model request is where they show: the tool results after the last
 * assistant message that asked for tools, within this turn. Each result is reported once, by the request that first
 * carries it (a later round puts a newer assistant message after it). Names come from the assistant's own tool call,
 * identifier characters only; anything else is reported as `tool`. Self-reported, like every tool message (AP3.2).
 */
export function newToolResults(messages: unknown, skip: readonly string[] = []): Array<{ name: string; ok: boolean }> {
  if (!Array.isArray(messages)) return [];
  type Msg = { role?: unknown; tool_call_id?: unknown; name?: unknown; content?: unknown; tool_calls?: unknown };
  const list = messages as Msg[];
  let lastUser = -1;
  list.forEach((m, i) => {
    if (m && m.role === 'user') lastUser = i;
  });
  let ask = -1;
  for (let i = list.length - 1; i > lastUser; i--) {
    const m = list[i];
    if (m && m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      ask = i;
      break;
    }
  }
  if (ask < 0) return [];
  const names = new Map<string, string>();
  for (const tc of list[ask].tool_calls as Array<{ id?: unknown; function?: { name?: unknown } }>) {
    if (tc && typeof tc.id === 'string' && typeof tc.function?.name === 'string') names.set(tc.id, tc.function.name);
  }
  const out: Array<{ name: string; ok: boolean }> = [];
  for (const m of list.slice(ask + 1)) {
    if (!m || m.role !== 'tool') continue;
    const raw = (typeof m.tool_call_id === 'string' ? names.get(m.tool_call_id) : undefined) ?? (typeof m.name === 'string' ? m.name : undefined);
    if (raw !== undefined && skip.includes(raw)) continue;
    out.push({ name: raw !== undefined && TOOL_NAME.test(raw) ? raw : 'tool', ok: !toolResultFailed(m.content) });
  }
  return out;
}

/** The request with the standing note after its leading system messages (AP3.1). */
export function withGroundingNote(body: Record<string, unknown>): Record<string, unknown> {
  const messages = Array.isArray(body.messages) ? [...(body.messages as Array<{ role?: unknown; content?: unknown }>)] : [];
  let at = 0;
  while (at < messages.length && messages[at]?.role === 'system') at++;
  messages.splice(at, 0, { role: 'system', content: GROUNDING_NOTE });
  return { ...body, messages };
}

/** Text normalised the same way on every side, so a reply and its answer compare equal. */
export function normaliseReply(text: string): string {
  return text.trim();
}

export function replySha256(text: string): string {
  return createHash('sha256').update(normaliseReply(text)).digest('hex');
}

type Answer = { text: string; footnote?: string };
type RunBook = {
  answers: Answer[];
  modelApiCalls: number;
  nativeModelCalls: number;
  /** AP3.2: when the run's data reads happened; `readBase` is the absolute index of `reads[0]`. */
  reads: number[];
  readBase: number;
  /** Reads before this absolute index were used up by an answer given with tools offered. */
  readsUsed: number;
  /** The run changed something through a route. */
  wrote?: boolean;
  at: number;
  pendingFailover?: string;
  pendingFromModel?: string;
  pendingToModel?: string;
};

/** A read older than this grounds nothing: a warm run's lookup from an hour ago is not what the model just said. */
export const READ_WINDOW_MS = 15 * 60 * 1000;
const MAX_READS = 100;

/** The read methods: only these count as consulting a system (AP3.2). A write, even a successful one, consults nothing. */
export function isReadMethod(method: string | undefined): boolean {
  return method === 'GET' || method === 'HEAD';
}

/** Any traffic on the Discord route is delivery (posts, edits, typing, reactions, deletes), never a lookup (AP3.2). */
export function isDiscordRoute(route: { id: string; upstream?: string }): boolean {
  if (route.id === 'discord') return true;
  try {
    const host = new URL(route.upstream ?? '').host.toLowerCase();
    return host === 'discord.com' || host.endsWith('.discord.com');
  } catch {
    return false;
  }
}

/** Whether an MCP response (JSON or SSE) carries a tool result that is not an error: MCP reports failures inside a 200. */
export function mcpResultOk(body: string): boolean {
  const docs: unknown[] = [];
  const text = body.trim();
  const lines = text.startsWith('{') || text.startsWith('[') ? [text] : text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
  for (const l of lines) {
    try {
      const v = JSON.parse(l);
      docs.push(...(Array.isArray(v) ? v : [v]));
    } catch {
      // not JSON
    }
  }
  return docs.some((d) => {
    if (!d || typeof d !== 'object') return false;
    const m = d as { result?: { isError?: unknown }; error?: unknown };
    return m.result !== undefined && !m.error && m.result?.isError !== true;
  });
}

/** Below this length an answer must match exactly: a short "OK" inside other text is no evidence (review #198). */
const MIN_PARTIAL_MATCH = 24;

/**
 * Each run's recent final answers, newest last, and what this process saw of the run's model use. In memory only:
 * the ledger holds hashes, never text. A run this process has not seen call the factory model API (a restart, another
 * replica, a provider-native route) is never labelled "no model": that would be a guess.
 */
export class ReplyBook {
  private readonly runs = new Map<string, RunBook>();
  constructor(private readonly keep = 20, private readonly ttlMs = 2 * 60 * 60 * 1000) {}

  private book(runId: string, now: number): RunBook {
    for (const [id, b] of this.runs) if (now - b.at >= this.ttlMs) this.runs.delete(id);
    let b = this.runs.get(runId);
    if (!b) this.runs.set(runId, (b = { answers: [], modelApiCalls: 0, nativeModelCalls: 0, reads: [], readBase: 0, readsUsed: 0, at: now }));
    b.at = now;
    return b;
  }

  /** A factory-model-API call by the run, answered or not. */
  sawModelApiCall(runId: string, now = Date.now()): void {
    this.book(runId, now).modelApiCalls++;
  }

  /** A provider-native model call (M4): its answers are not recorded, so the run's replies cannot be judged. */
  sawNativeModelCall(runId: string, now = Date.now()): void {
    this.book(runId, now).nativeModelCalls++;
  }

  /**
   * AP3.2: a read the run made through a data route and the upstream answered (2xx). Data the agent's own code fetched
   * and gave the model as text grounds an answer as much as a tool result does: the factory carried the read out.
   */
  sawDataRead(runId: string, now = Date.now()): void {
    const b = this.book(runId, now);
    b.reads.push(now);
    if (b.reads.length > MAX_READS) {
      const drop = b.reads.length - MAX_READS;
      b.reads.splice(0, drop);
      b.readBase += drop;
    }
  }

  /** A change the run made through a route and the upstream accepted. */
  sawWrite(runId: string, now = Date.now()): void {
    this.book(runId, now).wrote = true;
  }

  /** Whether the run changed anything through a route, as far as this process saw. */
  wroteAnything(runId: string): boolean {
    return this.runs.get(runId)?.wrote === true;
  }

  /** Where the run's reads stand when a model request arrives: only reads before it can be in that request's prompt. */
  readMark(runId: string, now = Date.now()): number {
    const b = this.book(runId, now);
    return b.readBase + b.reads.length;
  }

  /** Whether an unused, recent read happened before `mark` (this process's record, never the agent's word). */
  consultedBefore(runId: string, mark: number, now = Date.now()): boolean {
    const b = this.runs.get(runId);
    if (!b) return false;
    for (let i = Math.max(b.readsUsed, b.readBase); i < mark; i++) {
      const t = b.reads[i - b.readBase];
      if (t !== undefined && now - t < READ_WINDOW_MS) return true;
    }
    return false;
  }

  /** A final answer given with tools offered uses up the reads before its request; later reads ground the next one. */
  answered(runId: string, mark: number): void {
    const b = this.runs.get(runId);
    if (b) b.readsUsed = Math.max(b.readsUsed, mark);
  }

  /** Record a model failover event for this run, attached once to the next final answer. */
  recordFailover(runId: string, fromModel: string, toModel: string, now = Date.now()): void {
    const b = this.book(runId, now);
    const origin = b.pendingFromModel ?? fromModel;
    b.pendingFromModel = origin;
    b.pendingToModel = toModel;
    b.pendingFailover = failoverFootnote(origin, toModel);
  }

  remember(runId: string, text: string, footnote?: string, now = Date.now()): void {
    const t = normaliseReply(text);
    if (!t) return;
    const b = this.book(runId, now);
    let effectiveFootnote = footnote;
    if (b.pendingFailover) {
      effectiveFootnote = effectiveFootnote
        ? `${b.pendingFailover} ${effectiveFootnote}`
        : b.pendingFailover;
      b.pendingFailover = undefined;
      b.pendingFromModel = undefined;
      b.pendingToModel = undefined;
    }
    b.answers.push({ text: t, ...(effectiveFootnote ? { footnote: effectiveFootnote } : {}) });
    b.answers = b.answers.slice(-this.keep);
  }

  /**
   * The footnote a reply needs: the matching answer's (none when grounded); none for a non-final chunk of an answer
   * the agent split; `[no model or tools used]` only when this process saw the run use the factory model API and the
   * reply matches none of its answers.
   */
  footnoteFor(runId: string, content: string, now = Date.now()): string | undefined {
    const c = normaliseReply(stripFootnote(content));
    if (!c) return undefined;
    const b = this.runs.get(runId);
    if (!b || now - b.at >= this.ttlMs) return undefined;
    for (const a of [...b.answers].reverse()) {
      if (a.text === c) return a.footnote;
      if (a.text.length >= MIN_PARTIAL_MATCH && c.includes(a.text)) return a.footnote;
      if (c.length >= MIN_PARTIAL_MATCH && a.text.includes(c)) return a.text.endsWith(c) ? a.footnote : undefined;
    }
    return b.modelApiCalls > 0 && b.nativeModelCalls === 0 ? NO_MODEL_FOOTNOTE : undefined;
  }
}

const FOOTNOTE_LINE = /\n-# (?:\[model failed over: [^\]]+\](?:\s+\[(?:no tools called|no model or tools used)\])?|\[(?:no tools called|no model or tools used)\])\s*$/;

/** A message without a footnote this factory already added (an edit of a footnoted message gets one, not two). */
export function stripFootnote(content: string): string {
  return content.replace(FOOTNOTE_LINE, '');
}

/** A Discord message create or edit (`POST`/`PATCH .../channels/<id>/messages[/<id>]`) on the `discord` route or a route to discord.com. */
export function isDiscordReply(route: { id: string; upstream?: string }, method: string | undefined, path: string): boolean {
  if (method !== 'POST' && method !== 'PATCH') return false;
  let host = '';
  try {
    host = new URL(route.upstream ?? '').host.toLowerCase();
  } catch {
    // no upstream host: only the route id can name it
  }
  if (route.id !== 'discord' && host !== 'discord.com' && !host.endsWith('.discord.com')) return false;
  return /\/channels\/\d+\/messages(\/\d+)?\/?$/.test(path.split('?')[0]);
}

/**
 * The Discord body with the footnote as subtext. Content is never cut: when the footnote does not fit the route's
 * limit (Discord's 2000), the result says so (`skipped`) and the body is unchanged. Undefined: no footnote is due.
 */
export function footnoteDiscordBody(raw: Buffer, footnoteOf: (content: string) => string | undefined, limit = 2000): { body: Buffer; footnote: string; skipped?: true } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const content = (parsed as { content?: unknown }).content;
  if (typeof content !== 'string' || !content.trim()) return undefined;
  const footnote = footnoteOf(content);
  if (!footnote) return undefined;
  const base = stripFootnote(content);
  const text = `${base}\n-# ${footnote}`;
  if (text.length > limit) return { body: raw, footnote, skipped: true };
  return { body: Buffer.from(JSON.stringify({ ...(parsed as object), content: text })), footnote };
}
