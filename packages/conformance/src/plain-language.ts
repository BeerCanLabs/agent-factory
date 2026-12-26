/**
 * The console's banned-terms list (GAP-435, TSK-530; shared contract "Banned terms list" of the console plain-language
 * epic map). One list for every check that a console screen speaks plain words and states only true facts:
 *  - packages/console/src/copy/plain-language.test.tsx renders every screen and scans console source with it;
 *  - packages/console/src/copy/plain-words.test.tsx (slice 2), states.test.tsx (slice 3) and true-facts.test.tsx
 *    (slice 1) read from it instead of keeping their own copies;
 *  - plain-language.test.ts (next to this file) proves each entry catches what it names.
 * Each entry names what it catches, so a failure says why. This module has no imports, so the console can load it.
 */

/** The agent states the factory stores. A screen shows the plain label (plainState), never the constant. */
export const RAW_AGENT_STATES = [
  'DRAFT',
  'PENDING_BUDGET',
  'PENDING_DEPLOY',
  'DEPLOYING',
  'SLEEPING',
  'RUNNING',
  'WORKING',
  'IDLE',
  'TRAINING',
  'PAUSED',
  'ISOLATED',
  'BLOCKED_FOR_HUMAN',
  'ERROR',
  'RETIRED_PENDING_PURGE',
  'PURGED',
] as const;

export type BannedTerm = readonly [what: string, pattern: RegExp];

/** Words and literals that must never reach a screen, matched against the text a person sees. */
export const BANNED_ON_SCREEN: readonly BannedTerm[] = [
  // Cloud literals: storage paths, resource names and account ids are facts about one installation, and the console
  // printed made-up ones (GAP-425). "S3" alone is a fine word; a path or a bucket is not.
  ['cloud literal', /s3:\/\/|\barn:aws\b|\.amazonaws\.com|dkr\.ecr|\bbeercanlabs-minds\b|\bvpc-[a-z0-9][a-z0-9-]*|factory-gatekeeper-egress:\d+/i],
  ['cloud account id', /(?<![\d.,:-])\d{12}(?![\d.,:-])/],
  ['cloud claim', /AWS ECS Fargate|\bECS task\b|\bEventBridge\b|\bObject Lock\b|\bSecrets Manager\b|\bIAM Task Role\b|\bS3 WAL\b|S3 Remote Mind Vault|\bSQLite\b|PRAGMA WAL/],
  // Claims the console made without the factory reporting them (GAP-425).
  ['false claim', /\bRecently\b|BeerCanLabs Engine|\bv0\.1\.0\b|Cryptographically Sealed|Pre-Flight Passed/],
  // Facts the Agents page and header printed that the factory never reports (GAP-436).
  ['unreported fact', /Perimeter Isolation|No Public IPs|Active Containers|Cold \/ Sleeping|allocated budget|\bPersistence\b|\bDepartment\b|Pending Verify/],
  // Engineering words found on the d17 rehearsal (GAP-435): what a manager met on the header, Costs, Ledger, Agents,
  // Approvals and chat screens. Then the words from the d17 walkthrough (GAP-441): what an admin and a member could not
  // decode on the Studio, AI models, Costs, Approvals, Agents, People, setup guide and readiness screens (Cartridge,
  // Admit, Quarantine, Headroom, MTok, via route, Initial Turn Prompt, House staff and the rest). Each was reworded; the
  // entry keeps it from coming back. Capitalized and phrase forms only, so the entry can also scan source
  // (registerCartridge, canQuarantine and inputPerMTok are code); 'engineering word' below has the lowercase forms.
  ['jargon', /\bWORM\b|Cryptographic|Hash Chain|Send Turn|token burn|kill-switch|Circuit Breaker|Payment Required|Pricing Rate Engine|agent personas|gatekeeper-egress|Autonomous Fleet Operations|\bCartridges?\b|Manifest Specification|Standalone Agent Repository|Plaintext Secret|Dynamic Egress|Policy Synthesis|\bAdmit(?:s|ted|ting)?\b|\bAdmission\b|Onboard AI Provider|Model Catalog|available for grant|Factory Model API|Upstream Model|\bQuarantined?\b|\bHeadroom\b|\bMTok\b|Spend Attribution|Budget Allocation|Allocation Window|\bvia route\b|Initial Turn Prompt|Input Payload|\b[Hh]ouse staff\b|Egress hosts|Model route healthy|Front-door certificate|source ranges|Link channel ids|channel ids to factory ids|Deploy to Cloud|Provision Cloud|Compute & IAM|\b[Ss]hared runtime\b|credentials ok|Paused and cut off/],
  // Rule and issue codes (GAP-426): section signs, invariant ids such as E9, K4, SK2, M5, CL3, SV1, X1207, and
  // GAP-, TSK- and #1234 references.
  ['section sign', /§/],
  ['rule id', /\b(?:E|K|SK|M|AS|CL|SV)\d{1,2}\b|\bX\d{4}\b/],
  ['gap id', /\bGAP-\d+/],
  ['task id', /\bTSK-\d+/],
  ['issue number', /\(#\d+\)|#\d{3,}\b/],
  // Persona and office names Dale dropped from the console (GAP-426, GAP-433).
  ['persona name', /Office of the|\bRegistrar\b|\bKeymaster\b|Executive Office|\bAccountant\b|\bBouncer\b|\bLocksmith\b|Property Manager|\bInspector\b|\bAuditor\b|\bTreasurer\b|\bTimekeeper\b|\bLandlord\b|\bBYOM\b/],
  // GAP-441: the lowercase forms of the words above, and raw permission ids (agents.read, spend.read) where a plain list
  // of what an agent may do belongs. On screen only: in source these name code and the factory's permission ids.
  ['engineering word', /\bcartridges?\b(?!\.yaml)|\badmit(?:s|ted|ting)?\b|\bquarantin(?:e|ed|ing)\b|\bheadroom\b|\b(?:agents|runs|spend|metrics|models|policy|config|registry|skills|content|mcp)(?:\.[a-z]+)*\.(?:read|use|set|register|deploy|converse|create|submit|append|add|run|reset|pause|resume|isolate|cancel|purge|retire|install|allocate|manage)\b/],
  // GAP-448: the words left after the d17 round 2 rerun (issue 1398) on the Rules, Owners, Costs and Approvals screens.
  // Phrase forms, so the entry can also scan source (failbackCandidates and the factory's own model policy are code in
  // other packages, never in the console).
  ['unclear phrase', /explicit model list|\bpolicy grants\b|\b[Ff]ailback\b|\bunprivileged\b|callers it recogni[sz]es|Factory helpers have no budget|Show exact request/],
  // GAP-448: technical text a person cannot read: a model shown as "test-small · OpenAI API" and a raw HTTP request line
  // ("POST /v1/messages"). On screen only: in source these are template strings and request data.
  ['technical text', / · [A-Za-z][\w ()'-]{0,40} API\b|\b(?:GET|POST|PUT|PATCH|DELETE) \/[\w./{}:-]/],
  // GAP-452: the words left after the d17 round 3 walkthrough (issue 1408) on Agents, the menu, Owners, the header, the
  // chat header and Costs. Phrase forms, so the entry can also scan source. "Vendor" is "Provider" everywhere. (GAP-452
  // also banned "today" for a daily budget; GAP-455 reversed that, because the factory counts a day by UTC calendar day.)
  ['unclear words', /Complete unified view|\bsystem actors\b|\bstandard program\b|register from code|Recorded as a new configuration version|approve anything except a hold|signed in with an API key|no outside access|Edit Pricing|Factory Default Model|No monthly budget set|\bVendors?\b/],
  // GAP-455: the words left after the d17 round 4 walkthrough (issue 1414) on Agents, the header, Approvals, Costs and Get
  // started. "woken" was the most confusing word; a daily budget is "today" with the day resetting at midnight UTC, because
  // the factory counts spend by UTC calendar day, never "the past 24 hours"; the role sentence names what the person does,
  // not "an operator". Phrase forms (and the capitalized button word "Wake"), so the entry can also scan source.
  ['last words', /Logins ready|\bSetting up\b(?! the factory)|Activity log:|Not checked yet|\bwoken\b|Decided shows it as|not sent yet|\bWake\b|\bAwaken|\ban admin,? (?:or )?an operator\b|Held by the factory|past 24 hours|does not check this yet|\b[Aa]ctive [Mm]odel\b|ACTIVE MODEL/],
  // GAP-459: the words left after the d17 round 4 walkthrough (issue 1419) on the agent Status tab, Agents, Get started
  // and the Add an agent form. "Buzz" stays: it is a chat app the factory supports, so a screen names it as one ("Connect
  // a chat app: Slack, Discord or Buzz"). "Cloud FinOps" stays (Dale chose Chuck Finley's job label); a plain line says
  // what he does. Phrase forms, so the entry can also scan source (isFixtureAgent and showFixtures are code).
  ['round 5 words', /\badmin granted\b|the real keys|\btest fixtures?\b|made in the console|Connect Slack, Discord or Buzz|(?:Set up|want) Slack, Discord or Buzz|needed to work/i],
  // GAP-452: people read "Asleep" as switched off. A deployed agent that is ready and costs nothing reads "Ready, idle".
  ['old state word', /\b[Aa]sleep\b/],
  // GAP-452: a version number in the chat header ("v1.0.0") tells a person nothing. On screen only.
  ['version label', /\bv1\.0\.0\b/],
  ['raw agent state', new RegExp(`\\b(?:${RAW_AGENT_STATES.join('|')})\\b`)],
  // Old menu names. "Cloud FinOps" is Chuck Finley's job label (Dale, 2026-12-23); the old "FinOps & Pricing" stays banned.
  ['old menu name', /Fleet Command|Agent Workbench|Immutable Ledger|(?<!Cloud )FinOps|Systems & Egress|Cartridge Studio|Skill Catalog|Credentials & Vault|People & Access|Identities & Access|Models & Providers|Triage & |Your API Keys|Sign-in providers|\bopen Profile\b/],
];

/**
 * The entries that are words in any source line (outside comments): states, rule ids and menu names also name code.
 * False claims and jargon are here too, because a screen state a test does not render (a check that passed) still shows them.
 */
export const BANNED_IN_SOURCE: readonly BannedTerm[] = BANNED_ON_SCREEN.filter(([what]) =>
  ['false claim', 'jargon', 'unclear phrase', 'unclear words', 'last words', 'round 5 words', 'old state word', 'section sign', 'gap id', 'task id', 'issue number', 'persona name'].includes(what),
);

/** Raw error rendering (GAP-427): a browser alert, or a caught error's own text on a screen instead of friendlyError. */
export const RAW_ERROR_RENDERING = {
  alert: /(^|[^\w.])(window\.)?alert\(/,
  /** Checked in .tsx files only: a screen showing e.message, err.message, error.message or reason.message. */
  message: /\b(e|err|error|reason)\??\.message\b/,
} as const;

/** The words a person sees in rendered HTML: text between tags plus the attributes a browser shows. */
export function visibleText(html: string): string {
  const attrs = [...html.matchAll(/\s(?:title|aria-label|placeholder|label|alt)="([^"]*)"/g)].map((m) => m[1]);
  const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ');
  return [text, ...attrs]
    .join(' \n ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'");
}

/**
 * Every banned term on one screen, as `<where>: <what> "<term>" in "…context…"`. `where` names the screen, so a failure
 * names the screen and the word. Cloud literals are also looked for in the raw HTML (an href or a data attribute).
 */
export function offences(where: string, html: string, list: readonly BannedTerm[] = BANNED_ON_SCREEN): string[] {
  const text = visibleText(html);
  return list.flatMap(([what, re]) => {
    const source = what === 'cloud literal' && !re.test(text) ? html : text;
    const m = source.match(re);
    if (!m) return [];
    const at = m.index ?? 0;
    const context = source.slice(Math.max(0, at - 40), at + 40).replace(/\s+/g, ' ');
    return [`${where}: ${what} "${m[0]}" in "…${context}…"`];
  });
}

/** Source lines without comments (line numbers kept), so a comment that cites a rule or names a banned word does not count. */
export function codeLines(source: string): string[] {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (c) => '\n'.repeat(c.split('\n').length - 1))
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
    .split('\n');
}

/**
 * GAP-448: every banned source term in one console file, as `<file>:<line>: <what> "<term>"`, so a failure names the
 * file. SVG path data and colour literals are not words.
 */
export function sourceOffences(file: string, source: string, list: readonly BannedTerm[] = BANNED_IN_SOURCE): string[] {
  return codeLines(source).flatMap((line, i) => {
    const words = line.replace(/\sd="[^"]*"/g, '').replace(/#[0-9a-fA-F]{3,8}\b/g, '').replace(/url\(#[^)]*\)/g, '');
    return list.flatMap(([what, re]) => {
      const m = words.match(re);
      return m ? [`${file}:${i + 1}: ${what} "${m[0]}"`] : [];
    });
  });
}
