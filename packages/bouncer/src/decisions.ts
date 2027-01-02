/** E9: which requests on a route are held for a person. Absent: nothing on the route is held. */
export type HoldRule = { methods: string[]; preview?: string };

/**
 * E9, S23 (D31): effective per-action hold rule from an agent's adopted skills (`manifestHold || overrideHold`).
 * When a request matches `route`, HTTP `method`, and `path` template of any adopted skill action with `hold: true`,
 * the request is held for human approval even if the route itself does not hold that HTTP method globally.
 */
export type SkillActionHoldRule = {
  skillId?: string;
  actionId: string;
  route: string;
  method: string;
  path: string;
  hold: boolean;
};

/** An action an adopted skill declares (E11). Whether it is held is not always known where it is judged. */
export type DeclaredAction = Omit<SkillActionHoldRule, 'hold'> & { hold?: boolean };

export type HoldCheck = {
  hold?: HoldRule;
  skillActions?: readonly SkillActionHoldRule[];
  route?: string;
  method: string;
  path?: string;
  /** Optional pre-canonicalized route-relative segment candidates (for routes with an upstream path prefix). */
  suffixCandidates?: readonly string[][];
  /** True when the request path contained malformed percent-encoding (fails closed when the route has held skill actions). */
  malformedPath?: boolean;
  /** The request names a Rest.li method: held wherever the route or a skill on it holds anything. */
  restliMethod?: boolean;
};
export type HoldDecision = { held: boolean };

export type CanonicalRouteRequest =
  | { ok: true; malformed: boolean; suffixCandidates: string[][] }
  | { ok: false };

function safeDecodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function resolveDotSegments(segs: readonly string[]): string[] {
  const stack: string[] = [];
  for (const s of segs) {
    if (!s || s === '.') continue;
    if (s === '..') {
      stack.pop();
      continue;
    }
    stack.push(s);
  }
  return stack;
}

function resolveDotSegmentsRfc3986(segs: readonly string[]): string[] {
  const stack: string[] = [];
  for (const s of segs) {
    if (s === '.') continue;
    if (s === '..') {
      stack.pop();
      continue;
    }
    stack.push(s);
  }
  return stack.filter((s) => s.length > 0);
}

function splitPatternSegments(pattern: string): string[] {
  const cut = (pattern.split(/[?#]/, 1)[0] ?? '').replace(/\\/g, '/');
  let normalized = cut;
  if (!cut.includes('{')) {
    try {
      normalized = new URL('http://localhost/' + cut.replace(/^\/+/, '')).pathname;
    } catch {
      normalized = cut;
    }
  }
  return normalized
    .split('/')
    .filter((s) => s.length > 0)
    .map((seg) => (seg.includes('{') ? seg : safeDecodeSegment(seg)));
}

function buildRequestSegmentCandidates(rawPath: string): { malformed: boolean; candidates: string[][] } {
  const cut = (rawPath.split(/[?#]/, 1)[0] ?? '').replace(/\\/g, '/');
  for (const rawSeg of cut.split('/')) {
    try {
      decodeURIComponent(rawSeg);
    } catch {
      return { malformed: true, candidates: [] };
    }
  }

  const seen = new Set<string>();
  const candidates: string[][] = [];
  const pushResolved = (resolved: string[]) => {
    const key = `${resolved.length}:${resolved.join('\u0000')}`;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(resolved);
    }
  };
  const pushCandidate = (segs: readonly string[]) => {
    pushResolved(resolveDotSegments(segs));
    pushResolved(resolveDotSegmentsRfc3986(segs));
  };

  const urlNormalize = (inputPath: string): string => {
    try {
      return new URL('http://localhost/' + inputPath.replace(/^\/+/, '')).pathname;
    } catch {
      return inputPath;
    }
  };

  const collapsed = cut.replace(/\/+/g, '/');
  const cutMatrixStripped = cut
    .split('/')
    .map((s) => s.replace(/;.*$/, ''))
    .join('/');
  const collapsedMatrixStripped = collapsed
    .split('/')
    .map((s) => s.replace(/;.*$/, ''))
    .join('/');

  for (const variant of [
    urlNormalize(cut),
    urlNormalize(collapsed),
    urlNormalize(cutMatrixStripped),
    urlNormalize(collapsedMatrixStripped),
  ]) {
    const rawSegsWithEmpty = variant.replace(/^\//, '').split('/');
    let decodedWithEmpty: string[];
    try {
      decodedWithEmpty = rawSegsWithEmpty.map((s) => decodeURIComponent(s));
    } catch {
      return { malformed: true, candidates: [] };
    }

    pushCandidate(decodedWithEmpty);
    pushCandidate(decodedWithEmpty.map((s) => s.replace(/;.*$/, '')));

    if (decodedWithEmpty.some((s) => s.includes('/') || s.includes('\\'))) {
      const expanded = decodedWithEmpty.flatMap((s) => s.replace(/\\/g, '/').split('/'));
      pushCandidate(expanded);
      pushCandidate(expanded.map((s) => s.replace(/;.*$/, '')));
    }
  }

  return { malformed: false, candidates };
}

/**
 * Canonicalizes `(prefix + requestPath)` across all segment-normalization variants (`.` / `..` / `%2e`, `\` -> `/`,
 * duplicate `/` collapse, `;` matrix parameter stripping, and `%2f` / `%5c` separator expansion) BEFORE checking
 * upstream prefix containment and slicing `prefix` (`S23 F1`).
 *
 * When `prefix` is non-empty, if `requestPath` has malformed percent-encoding or ANY normalized candidate fails to
 * retain `prefix`'s segments as its prefix, returns `{ ok: false }` (`400 bad_path`).
 */
export function canonicalizeRouteRequest(prefix: string, requestPath: string): CanonicalRouteRequest {
  const cleanPrefix = prefix.replace(/\\/g, '/').replace(/\/+$/, '');
  const prefixSegs = cleanPrefix
    .split('/')
    .filter((s) => s.length > 0)
    .map(safeDecodeSegment);
  const rawPathname = requestPath.split(/[?#]/, 1)[0] ?? '';
  const combinedRaw = cleanPrefix + (rawPathname.startsWith('/') ? rawPathname : '/' + rawPathname);
  const parsed = buildRequestSegmentCandidates(combinedRaw);

  if (prefixSegs.length === 0) {
    return { ok: true, malformed: parsed.malformed, suffixCandidates: parsed.candidates };
  }
  if (parsed.malformed || parsed.candidates.length === 0) {
    return { ok: false };
  }
  const seen = new Set<string>();
  const suffixCandidates: string[][] = [];
  for (const cand of parsed.candidates) {
    if (cand.length < prefixSegs.length) return { ok: false };
    for (let i = 0; i < prefixSegs.length; i++) {
      if (cand[i] !== prefixSegs[i]) return { ok: false };
    }
    const suffix = cand.slice(prefixSegs.length);
    const key = `${suffix.length}:${suffix.join('\u0000')}`;
    if (!seen.has(key)) {
      seen.add(key);
      suffixCandidates.push(suffix);
    }
  }
  return { ok: true, malformed: false, suffixCandidates };
}

function matchSegment(patternSeg: string, reqSeg: string): boolean {
  if (!patternSeg.includes('{')) {
    return patternSeg === reqSeg || patternSeg === reqSeg.replace(/;.*$/, '');
  }
  if (/^\{[A-Za-z0-9_.-]+\}$/.test(patternSeg)) return reqSeg.length > 0;
  const parts = patternSeg.split(/\{[A-Za-z0-9_.-]+\}/).map(safeDecodeSegment);
  if (parts.length === 1) return parts[0] === reqSeg || parts[0] === reqSeg.replace(/;.*$/, '');
  const matchAgainst = (candidateSeg: string): boolean => {
    if (!candidateSeg.startsWith(parts[0]!)) return false;
    const last = parts[parts.length - 1]!;
    if (!candidateSeg.endsWith(last)) return false;
    let pos = parts[0]!.length;
    const endLimit = candidateSeg.length - last.length;
    if (pos > endLimit) return false;
    for (let i = 1; i < parts.length - 1; i++) {
      const lit = parts[i]!;
      // Require at least 1 character for the preceding placeholder.
      const idx = candidateSeg.indexOf(lit, pos + 1);
      if (idx === -1 || idx + lit.length > endLimit) return false;
      pos = idx + lit.length;
    }
    // Ensure the final placeholder matched at least 1 character before `last`.
    return endLimit - pos >= 1;
  };
  if (matchAgainst(reqSeg)) return true;
  const stripped = reqSeg.replace(/;.*$/, '');
  return stripped !== reqSeg && stripped.length > 0 ? matchAgainst(stripped) : false;
}

/** Segment by segment; a `**` segment stands for any number of them, none included. */
function matchSegments(pSegs: readonly string[], rSegs: readonly string[]): boolean {
  const any = pSegs.indexOf('**');
  if (any >= 0) {
    if (!matchSegments(pSegs.slice(0, any), rSegs.slice(0, any))) return false;
    const rest = pSegs.slice(any + 1);
    for (let i = any; i <= rSegs.length; i++) if (matchSegments(rest, rSegs.slice(i))) return true;
    return false;
  }
  if (pSegs.length !== rSegs.length) return false;
  for (let i = 0; i < pSegs.length; i++) {
    if (!matchSegment(pSegs[i]!, rSegs[i]!)) return false;
  }
  return true;
}

function matchPatternAgainstCandidates(pattern: string, candidates: readonly string[][]): boolean {
  const pSegs = splitPatternSegments(pattern);
  return candidates.some((rSegs) => matchSegments(pSegs, rSegs));
}

/** E9: the same match in any letter case. Many systems read `/SENDMAIL` as `/sendMail`; holding too much is safe, too little is not. */
function matchPatternInAnyCase(pattern: string, candidates: readonly string[][]): boolean {
  return matchPatternAgainstCandidates(pattern.toLowerCase(), candidates.map((c) => c.map((s) => s.toLowerCase())));
}

/** Headers that ask an upstream to treat a request as another method. */
const METHOD_OVERRIDE_HEADERS = ['x-http-method-override', 'x-http-method', 'x-method-override'];
/** The same request made in a query string or a form field. */
const METHOD_OVERRIDE_FIELDS = new Set(['_method', '$httpmethod', '$method', ...METHOD_OVERRIDE_HEADERS]);

/**
 * E9: how a request asks to be treated as another method than the one it was sent with, or undefined. Such a request is
 * refused: holds and read-only rules judge the method they see. `x-restli-method` is not one of these: Rest.li requires
 * it on ordinary calls (see `namesRestliMethod`).
 */
export function methodOverrideOf(r: { path: string; headers: Record<string, unknown>; raw?: Buffer }): string | undefined {
  for (const h of METHOD_OVERRIDE_HEADERS) if (r.headers[h] !== undefined) return h;
  const inFields = (text: string) => {
    for (const pair of text.split(/[&;]/)) {
      let key = pair.split('=', 1)[0]!.replace(/\+/g, ' ');
      try {
        key = decodeURIComponent(key);
      } catch {}
      if (METHOD_OVERRIDE_FIELDS.has(key.trim().toLowerCase())) return key.trim();
    }
    return undefined;
  };
  const q = r.path.indexOf('?');
  const query = q < 0 ? undefined : inFields(r.path.slice(q + 1).split('#', 1)[0]!);
  if (query) return query;
  const type = String(r.headers['content-type'] ?? '').toLowerCase();
  if (!r.raw?.length) return undefined;
  if (type.includes('application/x-www-form-urlencoded')) return inFields(r.raw.toString('utf8'));
  if (type.includes('multipart/form-data') && /name="?_method"?/i.test(r.raw.toString('latin1'))) return '_method';
  return undefined;
}

/** E9: whether a request names a Rest.li method, which may differ from its HTTP method. Held wherever anything is held. */
export function namesRestliMethod(headers: Record<string, unknown>): boolean {
  return headers['x-restli-method'] !== undefined;
}

/**
 * E11 for a run with no action grants (the factory's own agents): whether a request is one its route's skills declared.
 * True on a route no skill declares actions for, and for GET and HEAD.
 */
export function isDeclaredAction(req: { actions?: readonly DeclaredAction[]; route: string; method: string; suffixCandidates?: readonly string[][]; malformedPath?: boolean }): boolean {
  const method = req.method.toUpperCase();
  const declared = (req.actions ?? []).filter((a) => a.route === req.route);
  if (!declared.length || method === 'GET' || method === 'HEAD') return true;
  return isGrantedAction(req);
}

/**
 * E11: whether a request is one of `actions` on its route, reads included. A route with none has nothing it allows. A
 * held action counts: it still waits for its approval. The path must match as written, whichever way it is normalised;
 * one that cannot be read matches nothing.
 */
export function isGrantedAction(req: { actions?: readonly DeclaredAction[]; route: string; method: string; suffixCandidates?: readonly string[][]; malformedPath?: boolean }): boolean {
  const candidates = req.suffixCandidates ?? [];
  if (req.malformedPath || !candidates.length) return false;
  const same = (req.actions ?? []).filter((a) => a.route === req.route && a.method.toUpperCase() === req.method.toUpperCase());
  return same.some((a) => a.hold && matchPatternInAnyCase(a.path, candidates)) || candidates.every((c) => same.some((a) => matchPatternAgainstCandidates(a.path, [c])));
}

/** Words many APIs use for kinds of things. None of them names a person or one thing, so a path's shape may keep them. */
const API_WORDS = new Set(
  ('api rest graphql v1 v2 v3 v4 v5 v1.0 v2.0 beta me self user users account accounts org orgs organizations team teams group groups member members ' +
    'message messages mail mailFolders inbox drafts send reply replyAll forward thread threads attachments labels channel channels chat chats conversations reactions ' +
    'event events calendar calendars calendarView file files folder folders drive drives documents pages databases blocks query search batch ' +
    'repo repos repository repositories issue issues comment comments pull pulls merge reviews commit commits branches contents git refs actions runs workflows releases tags ' +
    'project projects board boards card cards task tasks item items list lists record records contact contacts company companies deals tickets orders invoices customers products ' +
    'payments reports status health settings permissions roles webhooks').split(' '),
);

/**
 * The shape of a path for the record: only words the route's own declared actions use are kept, or common API words when
 * none is declared there. Anything else could name a person or a thing, and becomes `{}`.
 */
export function pathShape(path: string, actions: readonly DeclaredAction[], route: string): string {
  const here = actions.filter((a) => a.route === route);
  const words = here.length ? new Set(here.flatMap((a) => a.path.split('/')).filter((s) => s && !/[{}*]/.test(s))) : API_WORDS;
  const segs = (path.split(/[?#]/, 1)[0] ?? '').split('/').filter(Boolean).slice(0, 12);
  return `/${segs.map((s) => (words.has(s) ? s : '{}')).join('/')}`;
}

/** Matches an HTTP request path against a skill action path pattern (exact segments and `{param}` templates). */
export function matchSkillActionPath(pattern: string, requestPath: string): boolean {
  const parsed = buildRequestSegmentCandidates(requestPath);
  if (parsed.malformed) return true;
  return matchPatternAgainstCandidates(pattern, parsed.candidates);
}

/** Returns the first matching skill action rule with `hold: true` for this request, if any. */
export function findHeldSkillAction(req: HoldCheck): SkillActionHoldRule | undefined {
  if (!req.skillActions?.length || !req.route) return undefined;
  if (req.path === undefined && req.suffixCandidates === undefined && !req.malformedPath) return undefined;
  const heldForRoute = req.skillActions.filter((a) => a.hold && a.route === req.route);
  if (heldForRoute.length === 0) return undefined;
  const method = req.method.toUpperCase();
  const parsed =
    req.suffixCandidates !== undefined || req.malformedPath !== undefined
      ? { malformed: Boolean(req.malformedPath), candidates: (req.suffixCandidates ?? []) as string[][] }
      : buildRequestSegmentCandidates(req.path!);
  if (parsed.malformed) {
    return heldForRoute.find((a) => a.method.toUpperCase() === method) ?? heldForRoute[0];
  }
  return heldForRoute.find(
    (a) => a.method.toUpperCase() === method && matchPatternInAnyCase(a.path, parsed.candidates),
  );
}

/**
 * Is this request held? It is when either:
 * 1. the route has a hold rule whose `methods` includes the request method (ignoring case), or
 * 2. an adopted skill action matching `route`, `method`, and `path` has effective `hold: true` (S23).
 */
export function checkHold(req: HoldCheck): HoldDecision {
  const method = req.method.toUpperCase();
  if (req.hold?.methods.some((h) => h.toUpperCase() === method)) return { held: true };
  if (findHeldSkillAction(req)) return { held: true };
  if (req.restliMethod && (req.hold?.methods.length || req.skillActions?.some((a) => a.hold && a.route === req.route))) return { held: true };
  return { held: false };
}

export type ToolApprovalCheck = { requireApproval?: string[]; tool: string };
export type ToolApprovalDecision = { approvalRequired: boolean };

/** E4: does this tool call need a person's approval? It does when the policy lists the tool under `requireApproval`. */
export function checkToolApproval(req: ToolApprovalCheck): ToolApprovalDecision {
  return { approvalRequired: req.requireApproval?.includes(req.tool) ?? false };
}

/** S1: the gated secret among the names a route's credential may be read under, or undefined. Spelling (`-`, case) does not hide one. */
export function gatedSecretOf(names: readonly string[], gated: readonly string[] | undefined): string | undefined {
  const plain = (s: string) => s.toUpperCase().replace(/-/g, '_');
  const wanted = new Set(names.filter(Boolean).map(plain));
  return gated?.find((g) => wanted.has(plain(g)));
}

/** Request headers that say how a request is carried, not what it does. A request sent with a gated secret goes without them. */
const CARRIAGE_HEADERS = new Set(['user-agent', 'accept-language', 'traceparent', 'tracestate', 'baggage', 'x-request-id', 'sec-fetch-mode', 'cache-control', 'pragma']);

/** S1: the headers an approver is shown, and the only ones of the agent's that are sent, with a gated secret. `never` are not forwarded at all. */
export function shownHeaders(headers: Record<string, string | string[] | undefined>, never: (name: string) => boolean): Record<string, string> {
  const shown = Object.entries(headers).filter(([k, v]) => v !== undefined && !never(k) && !CARRIAGE_HEADERS.has(k));
  return Object.fromEntries(shown.map(([k, v]): [string, string] => [k, Array.isArray(v) ? v.join(', ') : String(v)]).sort(([a], [b]) => (a < b ? -1 : 1)));
}
