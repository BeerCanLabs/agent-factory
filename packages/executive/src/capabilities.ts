/**
 * What a catalog model accepts and how the factory should talk to it: default and maximum
 * output tokens, whether it has a native JSON mode, whether it accepts image parts, and
 * whether its replies may include a reasoning/thinking block that must be isolated.
 *
 * Sampling and forced tool choice stay the GAP-171 / GAP-175 rules (see `modelCapabilities`).
 */

export type ModelKind = 'chat' | 'image' | 'video';
export type JsonMode = 'response_format' | 'mime_type' | 'prompt' | 'none';

export type ModelCapabilities = {
  /** `temperature` / `top_p`. */
  sampling: boolean;
  /** Forced tool choice: OpenAI `required` or a named function (Anthropic `any` / `tool`). */
  forcedToolChoice: boolean;
  kind: ModelKind;
  /** Used when the request omits `max_tokens`. */
  maxOutputTokens: number;
  /** The factory will not send a larger cap than this, even if the caller asks. */
  maxOutputTokensCap: number;
  jsonMode: JsonMode;
  vision: boolean;
  /** The provider may emit a reasoning/thinking block that must not leak into `content`. */
  reasoning: boolean;
  /** The fewest prompt tokens the provider caches when asked to. Absent: the factory does not ask this model to. */
  cacheMinTokens?: number;
};

/** What a catalog row can do, for listing, sorting and filtering. Runtime serving still uses `modelCapabilities`. */
export const CATALOG_CAPABILITY_NAMES = ['text', 'images', 'video', 'audio', 'vision', 'reasoning', 'tools'] as const;
export type CatalogCapability = (typeof CATALOG_CAPABILITY_NAMES)[number];

export type CatalogCapabilityView = {
  known: boolean;
  capabilities: CatalogCapability[];
};


const DEFAULT_CHAT: Omit<ModelCapabilities, 'sampling' | 'forcedToolChoice'> = {
  kind: 'chat',
  maxOutputTokens: 8192,
  maxOutputTokensCap: 16384,
  jsonMode: 'prompt',
  vision: false,
  reasoning: false,
};

const CHAT_16K: Omit<ModelCapabilities, 'sampling' | 'forcedToolChoice'> = {
  kind: 'chat',
  maxOutputTokens: 16384,
  maxOutputTokensCap: 65536,
  jsonMode: 'prompt',
  vision: false,
  reasoning: false,
};

type PartialProfile = Partial<Omit<ModelCapabilities, 'sampling' | 'forcedToolChoice'>>;

type CatalogProfile = PartialProfile & {
  /** Whether this known family can use tools. Catalog listing only; `forcedToolChoice` is a different runtime rule. */
  tools?: boolean;
};

/** Runtime table, identical to main. Catalog listing uses `CATALOG_BY_NAME`. */
const BY_NAME: Array<{ test: RegExp; profile: PartialProfile }> = [
  { test: /imagine-video|lyria|tts|transcribe|embedding|aqa\b/i, profile: { kind: 'video', jsonMode: 'none', maxOutputTokens: 0, maxOutputTokensCap: 0 } },
  { test: /imagine-image|flash-image|pro-image|image-quality|image-preview|nano-banana/i, profile: { kind: 'image', jsonMode: 'none', maxOutputTokens: 0, maxOutputTokensCap: 0 } },
  // Claude on the Anthropic API (and leftover Bedrock/Vertex ids).
  { test: /claude-(sonnet|opus|haiku|fable|mythos)/i, profile: { ...CHAT_16K, jsonMode: 'prompt', vision: true, reasoning: true } },
  // Gemini chat (not the image/video generators caught above).
  { test: /gemini-4-argon|gemini-3\.8-flash(?!-)|gemini-3\.1-pro-preview(?!-)|gemini-3\.1-flash-lite(?!-image)|gemini-3-flash|gemini-2\.5-(flash|pro)(?!-image)|gemini-pro-latest|gemini-flash-latest|gemini-omni/i, profile: { ...CHAT_16K, jsonMode: 'mime_type', vision: true, reasoning: true } },
  { test: /gemini-/i, profile: { ...CHAT_16K, jsonMode: 'mime_type', vision: true, reasoning: true } },
  // xAI chat.
  { test: /grok-4\.7|grok-4\.20|grok-4\.[3-6]|grok-4$/, profile: { ...CHAT_16K, jsonMode: 'response_format', vision: true, reasoning: true } },
  { test: /grok-4\.20-0309-reasoning|grok-4\.20-multi-agent/, profile: { ...CHAT_16K, jsonMode: 'response_format', vision: true, reasoning: true } },
  { test: /grok-build/, profile: { ...CHAT_16K, jsonMode: 'response_format', vision: false, reasoning: false } },
  // Bedrock open models.
  { test: /deepseek/, profile: { ...CHAT_16K, jsonMode: 'prompt', vision: false, reasoning: true } },
  { test: /minimax/, profile: { ...CHAT_16K, jsonMode: 'prompt', vision: false, reasoning: true } },
  { test: /kimi|moonshot/, profile: { ...CHAT_16K, jsonMode: 'prompt', vision: false, reasoning: true } },
  { test: /glm-5|zai\.glm/, profile: { ...CHAT_16K, jsonMode: 'prompt', vision: false, reasoning: true } },
  { test: /qwen/, profile: { ...CHAT_16K, jsonMode: 'prompt', vision: false, reasoning: false } },
  { test: /gpt-oss/, profile: { ...CHAT_16K, jsonMode: 'prompt', vision: false, reasoning: true } },
];

/** Catalog families. Extra rows and the tools flag stay here so runtime serving does not change. */
const CATALOG_BY_NAME: Array<{ test: RegExp; profile: CatalogProfile }> = [
  ...BY_NAME.map((row) => ({ test: row.test, profile: { ...row.profile, tools: row.profile.kind === 'chat' || row.profile.kind === undefined } })),
  { test: /gpt-4|gpt-5|o[1-9]|chatgpt/i, profile: { ...CHAT_16K, jsonMode: 'response_format', vision: true, reasoning: true, tools: true } },
  { test: /llama|mistral|command-r|nova-(lite|pro|micro|premier)/i, profile: { ...CHAT_16K, jsonMode: 'prompt', vision: false, reasoning: false, tools: true } },
];

function catalogFamily(modelId: string): CatalogProfile | undefined {
  const id = modelId ?? '';
  for (const row of CATALOG_BY_NAME) {
    if (row.test.test(id)) return row.profile;
  }
  return undefined;
}

function kindAndIo(modelId: string): Omit<ModelCapabilities, 'sampling' | 'forcedToolChoice'> {
  const id = modelId ?? '';
  for (const row of BY_NAME) {
    if (row.test.test(id)) return { ...DEFAULT_CHAT, ...row.profile };
  }
  return { ...DEFAULT_CHAT };
}

function namesFrom(kind: ModelKind | 'audio' | 'embedding', vision: boolean, reasoning: boolean, tools: boolean): CatalogCapability[] {
  const out: CatalogCapability[] = [];
  if (kind === 'image') out.push('images');
  else if (kind === 'video') out.push('video');
  else if (kind === 'audio') out.push('audio');
  else if (kind === 'embedding') return out;
  else out.push('text');
  if (vision) out.push('vision');
  if (reasoning) out.push('reasoning');
  if (tools) out.push('tools');
  return out;
}

/**
 * Capabilities shown on the catalog. Image, live and audio ids are classified first, matching cloud discovery.
 * Known chat families come from the catalog table, plus a tools flag. Discovery does not return capability metadata,
 * so an unrecognised model is unknown. Runtime serving still uses `modelCapabilities`.
 */
export function catalogCapabilities(modelId: string): CatalogCapabilityView {
  const id = modelId ?? '';
  // Cloud discovery skips these even when the runtime table still treats a Gemini id as chat.
  if (/imagine-video|lyria/i.test(id)) return { known: true, capabilities: ['video'] };
  if (/imagine-image|flash-image|pro-image|image-quality|image-preview|nano-banana|image/i.test(id)) {
    return { known: true, capabilities: ['images'] };
  }
  if (/tts|transcribe|whisper|speech|native-audio|live/i.test(id)) return { known: true, capabilities: ['audio'] };
  if (/embedding|embed-|aqa\b|translate/i.test(id)) return { known: true, capabilities: [] };
  const family = catalogFamily(id);
  if (!family) return { known: false, capabilities: [] };
  const kind = family.kind ?? 'chat';
  const vision = family.vision ?? false;
  const reasoning = family.reasoning ?? false;
  const tools = kind === 'chat' ? (family.tools ?? true) : false;
  return { known: true, capabilities: namesFrom(kind, vision, reasoning, tools) };
}

/**
 * The capability profile for a model id (GAP-175 plus tokens, JSON, vision and reasoning).
 * Non-Claude ids accept sampling and forced tool choice. For Claude, on direct (`claude-haiku-5-5`),
 * Vertex (`claude-opus-4-5@20251101`) and Bedrock (`us.anthropic.claude-sonnet-4-5-20250929-v1:0`) ids:
 * - sampling: Claude 4.6 and earlier; rejected (400) from Opus 4.7 on, including Haiku 5.5 and Fable / Mythos.
 * - forced tool choice: rejected (400) by Opus 5.5, Sonnet 5.5, Fable 5.1 and Mythos 5.1; earlier models accept it.
 * Any later or unrecognised Claude id is treated as accepting neither.
 */
export function modelCapabilities(modelId: string): ModelCapabilities {
  const io = kindAndIo(modelId);
  if (!/claude/.test(modelId)) return { ...io, sampling: true, forcedToolChoice: true };
  const version = (major: string, minor?: string) => Number(major) * 100 + (minor === undefined ? 0 : Number(minor));
  const current = /claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(modelId);
  if (current) {
    const v = version(current[2], current[3]);
    return {
      ...io,
      cacheMinTokens: claudeCacheMinimum(current[1], v),
      sampling: v <= 406,
      // Haiku 5.5 still accepts forced tool choice; Opus and Sonnet stop at 5.5.
      forcedToolChoice: current[1] === 'haiku' ? v <= 505 : v < 505,
    };
  }
  const frontier = /claude-(?:fable|mythos)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(modelId);
  if (frontier) return { ...io, cacheMinTokens: 512, sampling: false, forcedToolChoice: version(frontier[1], frontier[2]) < 501 };
  // Pre-4 naming: claude-3-5-sonnet, claude-2.1, claude-instant-1.2.
  if (/claude-(?:instant|\d)/.test(modelId)) return { ...io, sampling: true, forcedToolChoice: true };
  return { ...io, sampling: false, forcedToolChoice: false };
}

/** M3: how hard a catalog entry asks its model to think. An owner's setting; an agent never chooses it (M2). */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export function isEffort(v: unknown): v is Effort {
  return (EFFORTS as readonly unknown[]).includes(v);
}

/** The levels a Claude model accepts (checked 2026-12-10); none for a model that rejects the setting. */
function claudeEfforts(modelId: string): readonly Effort[] {
  if (/claude-(?:fable|mythos)-/.test(modelId)) return EFFORTS;
  const m = /claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(modelId);
  if (!m) return [];
  const v = Number(m[2]) * 100 + Number(m[3] ?? 0);
  if (m[1] === 'haiku') return v >= 505 ? EFFORTS : [];
  if (v >= 500 || (m[1] === 'opus' && v >= 407)) return EFFORTS;
  if (v === 406) return ['low', 'medium', 'high', 'max'];
  return m[1] === 'opus' && v === 405 ? ['low', 'medium', 'high'] : [];
}

/** The nearest level at or below `effort` that the Claude model accepts, or undefined to leave its default. */
export function claudeEffort(modelId: string, effort: Effort | undefined): Effort | undefined {
  const known = claudeEfforts(modelId);
  return effort && [...known].reverse().find((e) => EFFORTS.indexOf(e) <= EFFORTS.indexOf(effort));
}

/** Anthropic's minimum cacheable prompt by model (checked 2026-12-10). An unlisted model gets the largest, which only caches less. */
function claudeCacheMinimum(family: string, v: number): number {
  if (v >= 505 || (family === 'opus' && v >= 500)) return 512;
  if (family === 'sonnet' || (family === 'opus' && v === 408)) return 1024;
  if (family === 'opus' && v === 407) return 2048;
  return 4096;
}

/** Whether a Claude model accepts `temperature`/`top_p` (GAP-171). Kept for callers; see `modelCapabilities`. */
export function claudeAcceptsSampling(modelId: string): boolean {
  return /claude/.test(modelId) && modelCapabilities(modelId).sampling;
}

/** Clamp or fill `maxTokens` for this model. */
export function applyMaxTokens(modelId: string, requested?: number): number {
  const caps = modelCapabilities(modelId);
  if (caps.kind !== 'chat') return 0;
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) return caps.maxOutputTokens;
  return Math.min(Math.floor(requested), caps.maxOutputTokensCap);
}

export const JSON_PROBE_PROMPT =
  'Reply with only a JSON object with keys ok (boolean true) and model (a short string naming the model you are). No markdown and no other text.';

export const LONG_PROBE_PROMPT =
  'Write a numbered list of 120 short unique facts about software testing, one fact per line. Do not stop early and do not add a preamble.';

export const CONTINUE_PROMPT =
  'Continue exactly from where you left off. Do not repeat what you already wrote. Do not add a preamble.';

export const JSON_RETRY_PROMPT =
  'Your previous reply was not valid JSON. Reply with only the JSON object, no markdown and no other text.';

export const VISIBLE_ANSWER_PROMPT =
  'Reply with the visible answer only. Do not include chain-of-thought or hidden reasoning.';
