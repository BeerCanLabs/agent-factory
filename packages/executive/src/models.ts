import type { Price } from '@beercanlabs/factory-budget';
import { callModel, streamBody } from './stream-assemble.js';
import { callProvider, refused } from './upstream.js';
import { geminiParameters } from './gemini-schema.js';
import { anthropicUsage, converseUsage, geminiUsage, openAiUsage, type ModelUsage } from './usage.js';
import { awsCredentialsFromEnv, signV4, type AwsCredentials } from './sigv4.js';
import { applyMaxTokens, claudeEffort, isEffort, EFFORTS, modelCapabilities, type Effort, type ModelCapabilities } from './capabilities.js';
import { attachThinking, parseSignedThinking, signedContent, type SignedBlock, type SignedThinking } from './thinking.js';

/**
 * Factory model API (DESIGN_AUTHORITY §6.9 M1–M3): agents send OpenAI Chat Completions requests
 * naming a neutral model; operations configure which neutral names are offered and which provider
 * serves each (`FACTORY_MODEL_CATALOG`); an adapter per provider translates to its native API.
 */

/** One offered model. `provider` selects the adapter; `id`/`region` are provider-specific; `endpoint` is optional custom base URL; `secret` is optional platform credential name. */
export type CatalogEntry = {
  provider: string;
  id: string;
  endpoint?: string;
  region?: string;
  secret?: string;
  price?: Price;
  /**
   * Bedrock Converse service tier (#557). `flex` trades latency for a lower price on the models that offer it; the entry's
   * `price` must be that tier's price. Unset sends no tier, which Bedrock serves as `default`.
   */
  serviceTier?: ServiceTier;
  /** M5(1): `api-key` (a platform credential, the default) or `subscription` (served on one subscription connection). */
  credentialMode?: 'api-key' | 'subscription';
  /** M5(1), (4): subscription scope (`'factory'` or `'personal'`). */
  scope?: 'factory' | 'personal';
  /** M5(1), (4): canonical `'user:<id>'` principal when `credentialMode === 'subscription' && scope === 'personal'`. */
  ownerPrincipalId?: string;
  /** M5(4): the subscription connection a `subscription` entry is served on (a connection id, never a display name). */
  connection?: string;
  /** M5(1): dynamic presentation name of `connection` (`<Connection Name>`), presentation only and never an id. */
  connectionName?: string;
  /** M5(5): the shipped subscription template the connection was created from. */
  templateId?: string;
  /** M5(8): optional per-agent daily token cap on `connection`, enforced per agent until midnight UTC. */
  dailyTokenCap?: number;
  /** M6: served only to an agent with a model access approval for it. */
  restricted?: boolean;
  /** M3: how hard the model is asked to think. Unset: the provider's default. The same for every call on the entry. */
  effort?: Effort;
};
export type ModelCatalog = Record<string, CatalogEntry>;

/** Bedrock Converse service tiers (#557). */
export const SERVICE_TIERS = ['default', 'flex', 'priority'] as const;
export type ServiceTier = (typeof SERVICE_TIERS)[number];
export function isServiceTier(v: unknown): v is ServiceTier {
  return typeof v === 'string' && (SERVICE_TIERS as readonly string[]).includes(v);
}

const PROVIDER_DISPLAY_LABELS: Record<string, string> = {
  xai: 'xAI API',
  openai: 'OpenAI API',
  anthropic: 'Anthropic API',
  google: 'Google API',
  bedrock: 'Bedrock',
  'bedrock-converse': 'Bedrock',
  vertex: 'Vertex AI',
  'vertex-anthropic': 'Vertex Anthropic',
  deepseek: 'DeepSeek API',
  groq: 'Groq API',
  mistral: 'Mistral API',
  openrouter: 'OpenRouter API',
  together: 'Together API',
};

export function providerDisplayLabel(provider: string): string {
  return PROVIDER_DISPLAY_LABELS[provider.toLowerCase()] ?? `${provider} API`;
}

/**
 * M5(1): Presentation label distinguishing subscription entries (`<modelId> · <Connection Name>`) from API-key entries
 * (`<modelId> · <Provider API>`). The connection's name is presentation only and never an id.
 */
export function formatModelDisplayLabel(entry: {
  id: string;
  provider: string;
  credentialMode?: 'api-key' | 'subscription';
  connectionName?: string;
}): string {
  if (entry.credentialMode === 'subscription') {
    return `${entry.id} · ${entry.connectionName?.trim() || 'Subscription'}`;
  }
  return `${entry.id} · ${providerDisplayLabel(entry.provider)}`;
}

export type ToolCall = {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
  /**
   * Gemini's thought signature for this call (GAP-213), carried at `extra_content.google.thought_signature` where
   * Google's OpenAI-compatible endpoint places it so agents echoing `tool_calls` return it on the next turn.
   * Signatures are per call: in parallel calls only the first `functionCall` part carries one.
   * Claude's signed thinking for the whole answer travels in the first call, at `extra_content.anthropic` (GAP-478).
   */
  extra_content?: { google?: { thought_signature?: string }; anthropic?: SignedThinking };
};

/**
 * Google's documented placeholder for a `functionCall` that has no thought signature because Gemini did not produce it
 * (for example a call made by a non-Gemini model before failover).
 */
const GEMINI_SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

/** Extracts a non-empty `extra_content.google.thought_signature` string, ignoring everything else. */
function thoughtSignatureOf(tc: unknown): string | undefined {
  if (!tc || typeof tc !== 'object') return undefined;
  const ec = (tc as { extra_content?: unknown }).extra_content;
  if (!ec || typeof ec !== 'object') return undefined;
  const google = (ec as { google?: unknown }).google;
  if (!google || typeof google !== 'object') return undefined;
  const sig = (google as { thought_signature?: unknown }).thought_signature;
  return typeof sig === 'string' && sig.length > 0 ? sig : undefined;
}

function withThoughtSignature(sig: string | undefined): Pick<ToolCall, 'extra_content'> {
  return sig ? { extra_content: { google: { thought_signature: sig } } } : {};
}

/**
 * Signature for call `i` of an assistant tool-call step sent to Gemini (GAP-213). Each call keeps its own signature;
 * in parallel calls (or coalesced `model` turns that already hold a `functionCall`) subsequent calls stay unsigned, and
 * an unsigned step gets `skip_thought_signature_validator` on its first call only.
 */
function geminiThoughtSignature(calls: ToolCall[], i: number, hasPriorCall = false): string | undefined {
  return thoughtSignatureOf(calls[i]) ?? (!hasPriorCall && i === 0 ? GEMINI_SKIP_THOUGHT_SIGNATURE : undefined);
}

/**
 * One message of the factory model API (OpenAI Chat Completions, §6.9 M1). An assistant turn may carry the tool calls
 * the model made; a `tool` message returns one call's result (GAP-173).
 */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };
export type MessageContent = string | ContentPart[];
export type ChatMessage =
  | { role: 'system' | 'user'; content: MessageContent }
  | { role: 'assistant'; content: MessageContent; toolCalls?: ToolCall[] }
  | { role: 'tool'; content: string; toolCallId: string };
export type ChatRequest = {
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string[];
  tools?: unknown[];
  tool_choice?: unknown;
  /** Ask the model for a JSON object (native mode when the model has one, otherwise prompt + extract). */
  responseFormat?: 'json' | 'text';
  /** Set by the factory, never by the agent: ask the provider to cache this prompt, because it is likely to be sent again soon (E5). */
  cachePrompt?: boolean;
};
export type ChatResult = {
  content: string;
  /** Provider reasoning / thinking, isolated from `content` so a reasoning-only reply is never silently empty. */
  reasoning?: string;
  /** OpenAI finish_reason: stop | length | content_filter | tool_calls */
  finishReason: string;
  /** The provider's own reason, where `finishReason` does not say it: one the factory has no name for, which filter, or `missing`. */
  stopReason?: string;
  usage: ModelUsage | null;
  toolCalls?: ToolCall[];
};

/**
 * M2: how an answer ended. A reason the factory has no name for still reads as `stop`, as it always did, but is named in
 * `stopReason`; so is an empty answer that gave none. An empty answer is then never taken for one that was meant to end.
 */
export function finishOf(raw: unknown, names: Record<string, string>, answer: { content: string; toolCalls: unknown[] }): Pick<ChatResult, 'finishReason' | 'stopReason'> {
  if (answer.toolCalls.length > 0) return { finishReason: 'tool_calls' };
  if (typeof raw !== 'string' || !raw) return { finishReason: 'stop', ...(answer.content.trim() ? {} : { stopReason: 'missing' }) };
  const known = Object.hasOwn(names, raw) ? names[raw] : undefined;
  if (known && known !== 'content_filter') return { finishReason: known };
  // A name only: whatever else a provider puts here goes no further.
  const named = /^[A-Za-z0-9 _:.-]{1,64}$/.test(raw) ? raw.toLowerCase().replace(/[^a-z0-9]+/g, '_') : 'unreadable';
  return { finishReason: known ?? 'stop', ...(named === known ? {} : { stopReason: named }) };
}

/** Visible text of a message, ignoring image parts. */
export function asText(content: MessageContent | null | undefined): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  return content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text).join('');
}

function parseUserContent(content: unknown): MessageContent | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts: ContentPart[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') return undefined;
    const p = raw as Record<string, unknown>;
    if (p.type === 'text' && typeof p.text === 'string') parts.push({ type: 'text', text: p.text });
    else if (p.type === 'image_url') {
      const src = p.image_url;
      const url = typeof src === 'string' ? src : src && typeof src === 'object' && typeof (src as { url?: unknown }).url === 'string' ? (src as { url: string }).url : undefined;
      if (!url) return undefined;
      parts.push({ type: 'image_url', image_url: { url } });
    } else return undefined;
  }
  if (parts.length === 0) return '';
  if (parts.every((p) => p.type === 'text')) return parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
  return parts;
}

function dataUrlParts(url: string): { mime: string; data: string; format: 'png' | 'jpeg' | 'gif' | 'webp' } | undefined {
  const m = /^data:(image\/(png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
  if (!m) return undefined;
  const mime = m[1].toLowerCase().replace('image/jpg', 'image/jpeg');
  const format = (mime === 'image/jpeg' ? 'jpeg' : mime.slice('image/'.length)) as 'png' | 'jpeg' | 'gif' | 'webp';
  return { mime, data: m[3], format };
}

/** OpenAI-format content for a turn: image parts only when the model accepts vision, otherwise a short text note. */
export function toProviderContent(content: MessageContent, vision: boolean): string | ContentPart[] {
  if (typeof content === 'string') return content;
  if (vision) return content;
  const bits: string[] = [];
  let noted = false;
  for (const p of content) {
    if (p.type === 'text' && p.text) bits.push(p.text);
    else if (p.type === 'image_url' && !noted) {
      bits.push('[image attached]');
      noted = true;
    }
  }
  return bits.join('\n') || '[image attached]';
}

/** Upstream failure with the status the agent should see. `message` must not carry credentials. */
export class ModelUpstreamError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly upstreamStatus?: number,
    /** Whether the provider may have billed a call that gave no answer, how long it asked to wait before another, why it ended an empty answer, and whether its safety filter stopped the call: such a call is never made at another model. */
    readonly detail: { mayBeBilled?: boolean; retryAfterMs?: number; stopReason?: string; blocked?: boolean } = {},
  ) {
    super(message);
  }
}

/** `stream` asks the provider for a stream where the adapter has one; the answer is the same. `silenceMs`: how long it may stay silent (M2). */
export type ModelCallOptions = { signal?: AbortSignal; stream?: { silenceMs?: number } };
export type ModelAdapter = { complete(entry: CatalogEntry, req: ChatRequest, call?: ModelCallOptions): Promise<ChatResult> };

export function parseModelCatalog(json: string | undefined): ModelCatalog {
  if (!json?.trim()) return {};
  const raw = JSON.parse(json) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('FACTORY_MODEL_CATALOG must be a JSON object keyed by model name');
  const out: ModelCatalog = {};
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    const e = v as Partial<CatalogEntry> | null;
    if (!e || typeof e.provider !== 'string' || typeof e.id !== 'string') throw new Error(`FACTORY_MODEL_CATALOG.${name} needs provider and id`);
    const p = e.price;
    if (p !== undefined && (typeof p.inputPerMTok !== 'number' || typeof p.outputPerMTok !== 'number')) {
      throw new Error(`FACTORY_MODEL_CATALOG.${name}.price needs inputPerMTok and outputPerMTok`);
    }
    const rawTier = (e as any).serviceTier;
    if (rawTier !== undefined && !isServiceTier(rawTier)) {
      throw new Error(`FACTORY_MODEL_CATALOG.${name}.serviceTier must be one of ${SERVICE_TIERS.join(', ')}`);
    }
    if (e.effort !== undefined && !isEffort(e.effort)) throw new Error(`FACTORY_MODEL_CATALOG.${name}.effort must be one of ${EFFORTS.join(', ')}`);
    const rawScope = (e as any).scope;
    const rawOwner = (e as any).ownerPrincipalId;
    const validSubScope =
      rawScope === undefined ||
      (rawScope === 'factory' && rawOwner === undefined) ||
      (rawScope === 'personal' && typeof rawOwner === 'string' && rawOwner.startsWith('user:'));
    const isSub =
      (e as any).credentialMode === 'subscription' &&
      typeof (e as any).connection === 'string' &&
      Boolean((e as any).connection.trim()) &&
      validSubScope &&
      (rawScope === 'personal' || rawOwner === undefined);
    out[name] = {
      provider: e.provider,
      id: e.id,
      ...(typeof (e as any).endpoint === 'string' ? { endpoint: (e as any).endpoint } : {}),
      ...(typeof (e as any).secret === 'string' ? { secret: (e as any).secret } : {}),
      ...(e.region ? { region: e.region } : {}),
      ...(p ? { price: p } : {}),
      ...(rawTier !== undefined ? { serviceTier: rawTier } : {}),
      ...((e as any).restricted === true ? { restricted: true } : {}),
      ...(e.effort ? { effort: e.effort } : {}),
      ...(isSub
        ? {
            credentialMode: 'subscription' as const,
            ...(rawScope === 'factory' || rawScope === 'personal' ? { scope: rawScope } : {}),
            ...(rawScope === 'personal' ? { ownerPrincipalId: rawOwner as string } : {}),
            connection: (e as any).connection.trim() as string,
            ...(typeof (e as any).connectionName === 'string' && (e as any).connectionName.trim()
              ? { connectionName: (e as any).connectionName.trim() as string }
              : {}),
            ...(typeof (e as any).templateId === 'string' ? { templateId: (e as any).templateId as string } : {}),
            ...(typeof (e as any).dailyTokenCap === 'number' && Number.isFinite((e as any).dailyTokenCap) && (e as any).dailyTokenCap > 0
              ? { dailyTokenCap: Math.floor((e as any).dailyTokenCap) }
              : {}),
          }
        : (e as any).credentialMode === 'api-key'
          ? { credentialMode: 'api-key' as const }
          : {}),
    };
  }
  return out;
}

/** Validates the OpenAI-format body; returns an error code for the agent, or the normalized request. */
export function parseChatRequest(body: Record<string, unknown>): { ok: true; req: ChatRequest } | { ok: false; error: string } {
  const msgs = body.messages;
  if (!Array.isArray(msgs) || msgs.length === 0) return { ok: false, error: 'messages_required' };
  const messages: ChatMessage[] = [];
  for (const m of msgs as Array<Record<string, unknown>>) {
    const role = m?.role;
    if (role === 'tool') {
      const content = textContent(m.content);
      if (typeof m.tool_call_id !== 'string' || !m.tool_call_id) return { ok: false, error: 'invalid_tool_message' };
      if (content === undefined) return { ok: false, error: 'unsupported_content' };
      messages.push({ role: 'tool', content, toolCallId: m.tool_call_id });
    } else if (role === 'assistant') {
      const toolCalls = parseToolCalls(m.tool_calls);
      if (toolCalls === null) return { ok: false, error: 'invalid_tool_calls' };
      // An assistant turn that only calls tools has null content in the OpenAI format.
      const content = m.content == null && toolCalls?.length ? '' : textContent(m.content);
      if (content === undefined) return { ok: false, error: 'unsupported_content' };
      messages.push({ role: 'assistant', content, ...(toolCalls?.length ? { toolCalls } : {}) });
    } else if (role === 'system') {
      const content = textContent(m.content);
      if (content === undefined) return { ok: false, error: 'unsupported_content' };
      messages.push({ role, content });
    } else if (role === 'user') {
      const content = parseUserContent(m.content);
      if (content === undefined) return { ok: false, error: 'unsupported_content' };
      messages.push({ role, content });
    } else return { ok: false, error: 'unsupported_role' };
  }
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const maxTokens = num(body.max_tokens) ?? num(body.max_completion_tokens);
  const stop = typeof body.stop === 'string' ? [body.stop] : Array.isArray(body.stop) ? body.stop.filter((s): s is string => typeof s === 'string') : undefined;
  let tools: unknown[] | undefined;
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return { ok: false, error: 'invalid_tools' };
    tools = body.tools;
  }
  const toolChoice = body.tool_choice;
  let responseFormat: 'json' | 'text' | undefined;
  const rf = body.response_format;
  if (rf === 'json' || (rf && typeof rf === 'object' && !Array.isArray(rf) && ((rf as { type?: unknown }).type === 'json_object' || (rf as { type?: unknown }).type === 'json_schema'))) {
    responseFormat = 'json';
  } else if (rf === 'text' || (rf && typeof rf === 'object' && !Array.isArray(rf) && (rf as { type?: unknown }).type === 'text')) {
    responseFormat = 'text';
  }
  return {
    ok: true,
    req: {
      messages,
      ...(maxTokens !== undefined ? { maxTokens: Math.floor(maxTokens) } : {}),
      ...(responseFormat ? { responseFormat } : {}),
      ...(num(body.temperature) !== undefined ? { temperature: num(body.temperature) } : {}),
      ...(num(body.top_p) !== undefined ? { topP: num(body.top_p) } : {}),
      ...(stop?.length ? { stop } : {}),
      ...(tools?.length ? { tools } : {}),
      ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    },
  };
}

/** A message's text: a string, or OpenAI text parts joined. Undefined when it holds anything else. */
function textContent(c: unknown): string | undefined {
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && c.every((p) => p && p.type === 'text' && typeof p.text === 'string')) {
    return (c as Array<{ text: string }>).map((p) => p.text).join('');
  }
  return undefined;
}

/** OpenAI `tool_calls` on an assistant message. Undefined when absent, null when malformed. */
function parseToolCalls(v: unknown): ToolCall[] | null | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) return null;
  const out: ToolCall[] = [];
  for (const tc of v as Array<Record<string, unknown> | null>) {
    const fn = tc?.function as { name?: unknown; arguments?: unknown } | undefined;
    if (typeof tc?.id !== 'string' || !tc.id || typeof fn?.name !== 'string') return null;
    out.push({
      id: tc.id,
      type: 'function',
      function: { name: fn.name, arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}) },
      ...carriedExtras(tc),
    });
  }
  return out;
}

/** What a provider asked to have returned with a tool call, as the agent sent it back. */
function carriedExtras(tc: unknown): Pick<ToolCall, 'extra_content'> {
  const anthropic = parseSignedThinking((tc as { extra_content?: { anthropic?: unknown } | null }).extra_content?.anthropic);
  const google = withThoughtSignature(thoughtSignatureOf(tc)).extra_content;
  return google || anthropic ? { extra_content: { ...google, ...(anthropic ? { anthropic } : {}) } } : {};
}

/** The place in the messages where the turn now going on began: thinking from before it is no longer needed. */
function currentTurnStart(messages: ChatMessage[]): number {
  return messages.map((m) => m.role).lastIndexOf('user');
}

/** True for a JSON object Bedrock Converse, Anthropic, and Gemini accept as tool input. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Tool input as a plain JSON object (`Record<string, unknown>`). Bedrock Converse `ToolUseBlock.input`
 * rejects a string, `null`, an array, or a primitive (#1403). Empty, missing, invalid, `"null"`, and
 * non-object values become `{}`. A double-encoded object string (`"\"{}\""`) is unwrapped once.
 */
function asToolInputObject(raw: unknown): Record<string, unknown> {
  let v: unknown = raw;
  if (typeof v === 'string' || v == null) {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s) return {};
    try {
      v = JSON.parse(s) as unknown;
    } catch {
      return {};
    }
  }
  if (typeof v === 'string') {
    const inner = v.trim();
    if (!inner) return {};
    try {
      v = JSON.parse(inner) as unknown;
    } catch {
      return {};
    }
  }
  return isPlainObject(v) ? v : {};
}

/** OpenAI `function.arguments` for a provider tool input: always a JSON object string. */
function toolArgumentsJson(raw: unknown): string {
  return JSON.stringify(asToolInputObject(raw));
}

/** A tool call's arguments as the object providers with structured tool input expect. */
function toolArgs(tc: ToolCall): Record<string, unknown> {
  return asToolInputObject(tc.function.arguments);
}

/** An effort level as others name it: only OpenAI goes above `high`. */
export function openAiEffort(effort: Effort, provider: string): string {
  return effort === 'xhigh' || effort === 'max' ? (provider === 'openai' ? 'xhigh' : 'high') : effort;
}

/**
 * The factory's messages in the OpenAI wire format, for OpenAI-compatible providers. `extra_content` is omitted unless
 * `googleThoughtSignatures` is enabled (Google's direct Gemini endpoint only, GAP-213).
 */
export function toOpenAiMessages(
  messages: ChatMessage[],
  opts: { googleThoughtSignatures?: boolean; vision?: boolean } = {},
): Array<Record<string, unknown>> {
  const vision = opts.vision === true;
  return messages.map((m) => {
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const calls = m.toolCalls;
      const tool_calls = calls.map((tc, i) => ({
        id: tc.id,
        type: tc.type,
        function: { name: tc.function.name, arguments: tc.function.arguments },
        ...(opts.googleThoughtSignatures ? withThoughtSignature(geminiThoughtSignature(calls, i)) : {}),
      }));
      return { role: 'assistant', content: asText(m.content) || null, tool_calls };
    }
    return { role: m.role, content: toProviderContent(m.content, vision && m.role === 'user') };
  });
}

// ---------------------------------------------------------------------------------------------
// bedrock-converse

type ConverseBlock = {
  text?: string;
  image?: { format: 'png' | 'jpeg' | 'gif' | 'webp'; source: { bytes: string } };
  toolUse?: { toolUseId: string; name: string; input: Record<string, unknown> };
  toolResult?: { toolUseId: string; content: Array<{ text: string }> };
  guardContent?: { text: { text: string } };
  cachePoint?: { type: 'default' };
  reasoningContent?: { reasoningText: { text: string; signature: string } } | { redactedContent: string };
};

function converseContentBlocks(content: MessageContent, vision: boolean): ConverseBlock[] {
  if (typeof content === 'string') return content ? [{ text: content }] : [];
  const blocks: ConverseBlock[] = [];
  for (const part of content) {
    if (part.type === 'text' && part.text) blocks.push({ text: part.text });
    else if (part.type === 'image_url') {
      const data = vision ? dataUrlParts(part.image_url.url) : undefined;
      if (data) blocks.push({ image: { format: data.format, source: { bytes: data.data } } });
      else blocks.push({ text: '[image attached]' });
    }
  }
  return blocks;
}
type ConverseBody = {
  messages: Array<{ role: 'user' | 'assistant'; content: ConverseBlock[] }>;
  system?: Array<{ text: string } | { cachePoint: { type: 'default' } }>;
  inferenceConfig?: { maxTokens?: number; temperature?: number; topP?: number; stopSequences?: string[] };
  toolConfig?: {
    tools: Array<{
      toolSpec: {
        name: string;
        description?: string;
        inputSchema: {
          json: unknown;
        };
      };
    }>;
    toolChoice?: Record<string, unknown>;
  };
  serviceTier?: { type: ServiceTier };
  additionalModelRequestFields?: Record<string, unknown>;
};

export { claudeAcceptsSampling, modelCapabilities } from './capabilities.js';
export type { ModelCapabilities } from './capabilities.js';

/**
 * OpenAI messages → Bedrock Converse request. Consecutive same-role turns merge (Converse requires alternation).
 * `serviceTier` (#557) comes from the catalog entry, never from the agent's request.
 */
export type ConverseOptions = {
  /**
   * Tag the person's own text (user-role text, never tool results or the agent's earlier answers) as `guardContent`.
   * An account guardrail that guards messages selectively then checks only the person's input, so the agent's own
   * earlier replies, resent as history, are not read as a prompt attack. Without a selective guardrail the tags change
   * nothing: Bedrock evaluates every message. A request carrying an image block is left untagged, so all of it is
   * evaluated (a model without vision gets the text "[image attached]", which is tagged like any text). Tool results
   * are not tagged: a Converse guardrail never evaluates `toolResult` content, tagged or not.
   * Read once when the adapter is built; only the exact string `true` turns it on.
   */
  guardUserInput?: boolean;
  effort?: Effort;
  /** The model this request is for, as `attachThinking` recorded it. Unset: no thinking is sent back. */
  thinkingModel?: string;
};

/**
 * E5: the turns whose end is marked for caching, or none. The last turn is what the next call resends; the user turn
 * before it is what the last call marked, so this one finds it. With the system prompt that is three of the four marks
 * a provider allows. A prompt under the model's minimum is left alone: it would not be cached.
 */
function cacheTurns(req: ChatRequest, caps: ModelCapabilities, roles: Array<'user' | 'assistant'>): number[] {
  if (!req.cachePrompt || caps.cacheMinTokens === undefined) return [];
  const chars = JSON.stringify([req.messages.map((m) => asText(m.content)), req.tools ?? []]).length;
  if (chars / 4 < caps.cacheMinTokens) return [];
  const users = roles.flatMap((r, i) => (r === 'user' ? [i] : []));
  return users.slice(-2);
}

/** Wrap user-role text blocks in `guardContent` (see ConverseOptions.guardUserInput). */
function guardUserText(messages: ConverseBody['messages']): void {
  if (messages.some((m) => m.role === 'user' && m.content.some((b) => b.image))) return;
  for (const m of messages) {
    if (m.role !== 'user') continue;
    m.content = m.content.map((b) => (typeof b.text === 'string' && Object.keys(b).length === 1 ? { guardContent: { text: { text: b.text } } } : b));
  }
}

export function toConverse(req: ChatRequest, modelId?: string, serviceTier?: ServiceTier, opts: ConverseOptions = {}): ConverseBody {
  const caps: ModelCapabilities = modelCapabilities(modelId ?? '');
  const sampling = caps.sampling;
  const system = req.messages.filter((m) => m.role === 'system').map((m) => ({ text: asText(m.content) }));
  const messages: ConverseBody['messages'] = [];
  const turnStart = currentTurnStart(req.messages);
  for (const [i, m] of req.messages.entries()) {
    if (m.role === 'system') continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const blocks: ConverseBlock[] = [];
    if (m.role === 'tool') {
      blocks.push({ toolResult: { toolUseId: m.toolCallId, content: [{ text: m.content }] } });
    } else if (m.role === 'assistant' && m.toolCalls?.length) {
      const text = asText(m.content);
      const calls = m.toolCalls;
      const toolUse = (tc: ToolCall): ConverseBlock => ({ toolUse: { toolUseId: tc.id, name: tc.function.name, input: toolArgs(tc) } });
      const signed = i > turnStart ? signedContent(text, calls, opts.thinkingModel) : undefined;
      for (const b of signed ?? []) {
        if (b.type === 'thinking') blocks.push({ reasoningContent: { reasoningText: { text: b.thinking, signature: b.signature } } });
        else if (b.type === 'redacted_thinking') blocks.push({ reasoningContent: { redactedContent: b.data } });
        else if (b.type === 'text') blocks.push({ text: b.text });
        else blocks.push(toolUse(calls.find((tc) => tc.id === b.id)!));
      }
      if (!signed) {
        if (text) blocks.push({ text });
        blocks.push(...calls.map(toolUse));
      }
    } else {
      blocks.push(...converseContentBlocks(m.content, caps.vision && m.role === 'user'));
    }
    const last = messages.at(-1);
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  }
  if (opts.guardUserInput) guardUserText(messages);
  const effort = claudeEffort(modelId ?? '', opts.effort);
  const cached = cacheTurns(req, caps, messages.map((m) => m.role));
  for (const i of cached) messages[i].content.push({ cachePoint: { type: 'default' } });
  const inferenceConfig = {
    ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
    ...(sampling && req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(sampling && req.topP !== undefined ? { topP: req.topP } : {}),
    ...(req.stop ? { stopSequences: req.stop } : {}),
  };

  let toolConfig: ConverseBody['toolConfig'] | undefined;
  if (req.tool_choice !== 'none' && req.tools && Array.isArray(req.tools) && req.tools.length > 0) {
    const converseTools: NonNullable<ConverseBody['toolConfig']>['tools'] = [];
    for (const t of req.tools) {
      if (!t || typeof t !== 'object') continue;
      const toolObj = t as Record<string, unknown>;
      if (toolObj.type === 'function' && toolObj.function && typeof toolObj.function === 'object') {
        const fn = toolObj.function as { name?: unknown; description?: unknown; parameters?: unknown };
        if (typeof fn.name === 'string') {
          converseTools.push({
            toolSpec: {
              name: fn.name,
              ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
              inputSchema: {
                json: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
              },
            },
          });
        }
      } else if (typeof toolObj.name === 'string') {
        converseTools.push({
          toolSpec: {
            name: toolObj.name,
            ...(typeof toolObj.description === 'string' ? { description: toolObj.description } : {}),
            inputSchema: {
              json: toolObj.parameters && typeof toolObj.parameters === 'object' ? toolObj.parameters : { type: 'object', properties: {} },
            },
          },
        });
      }
    }

    if (converseTools.length > 0) {
      let toolChoice: Record<string, unknown> | undefined;
      if (req.tool_choice !== undefined) {
        if (req.tool_choice === 'auto') {
          toolChoice = { auto: {} };
        } else if (req.tool_choice === 'any' || req.tool_choice === 'required') {
          // GAP-175: a model that rejects forced tool choice gets `auto`.
          toolChoice = caps.forcedToolChoice ? { any: {} } : { auto: {} };
        } else if (typeof req.tool_choice === 'object' && req.tool_choice !== null) {
          const tc = req.tool_choice as Record<string, unknown>;
          if (tc.type === 'function' && tc.function && typeof tc.function === 'object') {
            const fnName = (tc.function as { name?: unknown }).name;
            if (typeof fnName === 'string') {
              toolChoice = caps.forcedToolChoice ? { tool: { name: fnName } } : { auto: {} };
            }
          }
        }
      }
      toolConfig = {
        tools: converseTools,
        ...(toolChoice ? { toolChoice } : {}),
      };
    }
  }

  return {
    messages,
    ...(system.length ? { system: cached.length && system.some((x) => x.text) ? [...system, { cachePoint: { type: 'default' as const } }] : system } : {}),
    ...(Object.keys(inferenceConfig).length ? { inferenceConfig } : {}),
    ...(toolConfig ? { toolConfig } : {}),
    ...(serviceTier ? { serviceTier: { type: serviceTier } } : {}),
    ...(effort ? { additionalModelRequestFields: { output_config: { effort } } } : {}),
  };
}

const FINISH: Record<string, string> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
  guardrail_intervened: 'content_filter',
  content_filtered: 'content_filter',
  refusal: 'content_filter',
};

export function fromConverse(body: unknown, thinkingModel?: string): ChatResult {
  const b = (body ?? {}) as {
    output?: {
      message?: {
        content?: Array<{
          text?: unknown;
          reasoningContent?: { reasoningText?: { text?: unknown; signature?: unknown }; redactedContent?: unknown } | { text?: unknown };
          toolUse?: {
            toolUseId?: string;
            name?: string;
            input?: unknown;
          };
        }>;
      };
    };
    stopReason?: string;
    usage?: unknown;
  };
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: ToolCall[] = [];
  const kept: SignedBlock[] = [];
  for (const c of b.output?.message?.content ?? []) {
    if (typeof c.text === 'string' && c.text) {
      textParts.push(c.text);
      kept.push({ type: 'text', text: c.text });
    }
    const reasoning = c.reasoningContent;
    if (reasoning && typeof reasoning === 'object') {
      const r = reasoning as { reasoningText?: { text?: unknown; signature?: unknown }; redactedContent?: unknown };
      if (typeof r.reasoningText?.signature === 'string') kept.push({ type: 'thinking', thinking: String(r.reasoningText.text ?? ''), signature: r.reasoningText.signature });
      else if (typeof r.redactedContent === 'string') kept.push({ type: 'redacted_thinking', data: r.redactedContent });
      const inner = 'reasoningText' in reasoning && reasoning.reasoningText && typeof reasoning.reasoningText === 'object' ? reasoning.reasoningText.text : (reasoning as { text?: unknown }).text;
      if (typeof inner === 'string' && inner) reasoningParts.push(inner);
    }
    if (c.toolUse && typeof c.toolUse === 'object') {
      const tu = c.toolUse;
      toolCalls.push({
        id: tu.toolUseId ?? `call_${Math.random().toString(36).slice(2, 10)}`,
        type: 'function',
        function: {
          name: tu.name ?? '',
          arguments: toolArgumentsJson(tu.input),
        },
      });
      kept.push({ type: 'tool_use', id: toolCalls.at(-1)!.id });
    }
  }
  const usage = converseUsage(b.usage);
  const calls = attachThinking(toolCalls, kept, thinkingModel);
  const content = textParts.join('');
  const reasoning = reasoningParts.join('\n') || undefined;
  const finish = finishOf(b.stopReason, FINISH, { content, toolCalls });
  return {
    content,
    ...(reasoning ? { reasoning } : {}),
    ...finish,
    usage,
    ...(calls.length > 0 ? { toolCalls: calls } : {}),
  };
}

export type BedrockConverseOptions = {
  credentials?: () => Promise<AwsCredentials>;
  /** Base URL for a region; tests point this at a fake upstream. */
  endpoint?: (region: string) => string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** ConverseOptions.guardUserInput. Default: FACTORY_BEDROCK_GUARD_USER_INPUT=true on the gatekeeper-egress. */
  guardUserInput?: boolean;
};

export function bedrockConverse(opts: BedrockConverseOptions = {}): ModelAdapter {
  const creds = opts.credentials ?? awsCredentialsFromEnv();
  const endpoint = opts.endpoint ?? ((region: string) => `https://bedrock-runtime.${region}.amazonaws.com`);
  const doFetch = opts.fetch ?? fetch;
  const guardUserInput = opts.guardUserInput ?? process.env.FACTORY_BEDROCK_GUARD_USER_INPUT === 'true';
  return {
    async complete(entry, req, call) {
      const region = entry.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
      if (!region) throw new ModelUpstreamError(503, 'provider_misconfigured', 'catalog entry has no region');
      let c: AwsCredentials;
      try {
        c = await creds();
      } catch (err) {
        console.error(`[gatekeeper-egress] bedrock credentials: ${err instanceof Error ? err.message : String(err)}`);
        throw new ModelUpstreamError(503, 'provider_credentials_unavailable', 'gatekeeper-egress has no cloud credentials');
      }
      const url = new URL(`${endpoint(region).replace(/\/$/, '')}/model/${encodeURIComponent(entry.id)}/converse`);
      const { res, text } = await withSignedThinking(entry, (thinkingModel) => {
        const body = JSON.stringify(toConverse(req, entry.id, entry.serviceTier, { guardUserInput, effort: entry.effort, thinkingModel }));
        const headers = signV4({ method: 'POST', url, headers: { 'content-type': 'application/json', accept: 'application/json' }, body }, c, { region, service: 'bedrock' }, new Date(), { contentSha256Header: true });
        delete headers['host'];
        return callProvider(url, { method: 'POST', headers, body }, { fetch: doFetch, timeoutMs: opts.timeoutMs, signal: call?.signal });
      }, req);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {}
      if (!res.ok) {
        const message = String((json as { message?: unknown } | undefined)?.message ?? text).slice(0, 500);
        throw refused(res, message, json);
      }
      return fromConverse(json, thinkingModelOf(entry));
    },
  };
}

// ---------------------------------------------------------------------------------------------
// GCP Metadata / Access Token & Secret lookup helpers for Vertex AI and API-key adapters

let cachedGcpAccessToken: { token: string; expiresAt: number } | undefined;
const cachedProviderSecrets = new Map<string, { value: string; expiresAt: number }>();

export async function gcpAccessTokenFromEnv(doFetch: typeof fetch = fetch): Promise<string> {
  if (process.env.GOOGLE_OAUTH_ACCESS_TOKEN) {
    return process.env.GOOGLE_OAUTH_ACCESS_TOKEN.trim();
  }
  if (cachedGcpAccessToken && Date.now() < cachedGcpAccessToken.expiresAt - 60_000) {
    return cachedGcpAccessToken.token;
  }
  const res = await doFetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
    headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw new Error(`GCP metadata token HTTP ${res.status}`);
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error('GCP metadata response had no access_token');
  cachedGcpAccessToken = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 300) * 1000,
  };
  return data.access_token;
}

export async function resolveProviderSecret(secretName: string, doFetch: typeof fetch = fetch): Promise<string> {
  const fromEnv = process.env[secretName] ?? (secretName === 'GEMINI_API_KEY' ? process.env.GOOGLE_API_KEY : undefined);
  if (fromEnv) return fromEnv.trim();

  const cached = cachedProviderSecrets.get(secretName);
  if (cached && Date.now() < cached.expiresAt) return cached.value;

  const gcpProject = process.env.FACTORY_SECRETS_GCP_PROJECT ?? process.env.FACTORY_GCP_PROJECT;
  if (gcpProject) {
    const prefix = process.env.FACTORY_SECRETS_GCP_PREFIX ?? '';
    const secretId = `${prefix}${secretName.replace(/\//g, '---')}`;
    const token = await gcpAccessTokenFromEnv(doFetch);
    const res = await doFetch(
      `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(gcpProject)}/secrets/${encodeURIComponent(secretId)}/versions/latest:access`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) },
    );
    if (res.ok) {
      const json = (await res.json()) as { payload?: { data?: string } };
      if (json.payload?.data) {
        const value = Buffer.from(json.payload.data, 'base64').toString('utf8').replace(/\r?\n$/, '');
        if (value) {
          cachedProviderSecrets.set(secretName, { value, expiresAt: Date.now() + 60_000 });
          return value;
        }
      }
    }
  }
  throw new Error(`secret ${secretName} not available`);
}

// ---------------------------------------------------------------------------------------------
// vertex-gemini / vertex-ai (Google Gemini on Vertex AI via generateContent)

export type VertexOptions = {
  project?: string;
  region?: string;
  accessToken?: () => Promise<string>;
  endpoint?: (region: string) => string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

const VERTEX_GEMINI_FINISH: Record<string, string> = {
  STOP: 'stop',
  MAX_TOKENS: 'length',
  SAFETY: 'content_filter',
  RECITATION: 'content_filter',
  BLOCKLIST: 'content_filter',
  PROHIBITED_CONTENT: 'content_filter',
  SPII: 'content_filter',
  IMAGE_SAFETY: 'content_filter',
  IMAGE_PROHIBITED_CONTENT: 'content_filter',
  IMAGE_RECITATION: 'content_filter',
  MODEL_ARMOR: 'content_filter',
};

export function vertexGemini(opts: VertexOptions = {}): ModelAdapter {
  const doFetch = opts.fetch ?? fetch;
  const getToken = opts.accessToken ?? (() => gcpAccessTokenFromEnv(doFetch));
  const endpoint =
    opts.endpoint ??
    ((region: string) => (region === 'global' ? 'https://aiplatform.googleapis.com' : `https://${region}-aiplatform.googleapis.com`));

  return {
    async complete(entry, req, call) {
      const project = opts.project ?? process.env.FACTORY_GCP_PROJECT ?? process.env.FACTORY_SECRETS_GCP_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT;
      const region = entry.region ?? opts.region ?? process.env.FACTORY_GCP_REGION ?? 'us-central1';
      if (!project) throw new ModelUpstreamError(503, 'provider_misconfigured', 'FACTORY_GCP_PROJECT is not configured for Vertex AI');

      let token: string;
      try {
        token = await getToken();
      } catch (err) {
        console.error(`[gatekeeper-egress] vertex credentials: ${err instanceof Error ? err.message : String(err)}`);
        throw new ModelUpstreamError(503, 'provider_credentials_unavailable', 'gatekeeper-egress has no cloud credentials');
      }

      const systemParts = req.messages.filter((m) => m.role === 'system').map((m) => ({ text: asText(m.content) }));
      const caps = modelCapabilities(entry.id);
      type GeminiPart = {
        text?: string;
        inlineData?: { mimeType: string; data: string };
        fileData?: { fileUri: string; mimeType: string };
        functionCall?: { name: string; args: Record<string, unknown> };
        thoughtSignature?: string;
        functionResponse?: { name: string; response: { content: string } };
      };
      const contents: Array<{ role: 'user' | 'model'; parts: GeminiPart[] }> = [];
      /** Gemini matches a function response to its call by name; OpenAI by id. */
      const callNames = new Map<string, string>();
      for (const m of req.messages) {
        if (m.role === 'system') continue;
        const role = m.role === 'assistant' ? 'model' : 'user';
        const last = contents.at(-1);
        const parts: GeminiPart[] = [];
        if (m.role === 'tool') {
          parts.push({ functionResponse: { name: callNames.get(m.toolCallId) ?? m.toolCallId, response: { content: m.content } } });
        } else if (m.role === 'assistant' && m.toolCalls?.length) {
          const hasPriorCall = last?.role === 'model' && last.parts.some((p) => p.functionCall !== undefined);
          const text = asText(m.content);
          if (text) parts.push({ text });
          m.toolCalls.forEach((tc, i, calls) => {
            callNames.set(tc.id, tc.function.name);
            const thoughtSignature = geminiThoughtSignature(calls, i, hasPriorCall);
            parts.push({
              functionCall: { name: tc.function.name, args: toolArgs(tc) },
              ...(thoughtSignature ? { thoughtSignature } : {}),
            });
          });
        } else {
          const materialized = toProviderContent(m.content, caps.vision && m.role === 'user');
          if (typeof materialized === 'string') {
            if (materialized) parts.push({ text: materialized });
          } else {
            for (const part of materialized) {
              if (part.type === 'text' && part.text) parts.push({ text: part.text });
              else if (part.type === 'image_url') {
                const data = dataUrlParts(part.image_url.url);
                if (data) parts.push({ inlineData: { mimeType: data.mime, data: data.data } });
                else parts.push({ fileData: { fileUri: part.image_url.url, mimeType: 'image/jpeg' } });
              }
            }
          }
        }
        if (last && last.role === role) last.parts.push(...parts);
        else contents.push({ role, parts });
      }

      const generationConfig = {
        ...(req.maxTokens !== undefined ? { maxOutputTokens: req.maxTokens } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.topP !== undefined ? { topP: req.topP } : {}),
        ...(req.stop ? { stopSequences: req.stop } : {}),
        ...(req.responseFormat === 'json' && caps.jsonMode === 'mime_type' ? { responseMimeType: 'application/json' } : {}),
        // Thinking levels began with Gemini 3; earlier models take a token budget instead and keep their default.
        ...(isEffort(entry.effort) && /gemini-([3-9]|\d\d)/.test(entry.id) ? { thinkingConfig: { thinkingLevel: openAiEffort(entry.effort, entry.provider).toUpperCase() } } : {}),
      };

      const functionDeclarations: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }> = [];
      if (req.tool_choice !== 'none' && Array.isArray(req.tools)) {
        for (const t of req.tools) {
          if (!t || typeof t !== 'object') continue;
          const toolObj = t as Record<string, unknown>;
          if (toolObj.type === 'function' && toolObj.function && typeof toolObj.function === 'object') {
            const fn = toolObj.function as { name?: unknown; description?: unknown; parameters?: unknown };
            if (typeof fn.name === 'string') {
              functionDeclarations.push({
                name: fn.name,
                ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
                parameters: geminiParameters(fn.parameters),
              });
            }
          } else if (typeof toolObj.name === 'string') {
            functionDeclarations.push({
              name: toolObj.name,
              ...(typeof toolObj.description === 'string' ? { description: toolObj.description } : {}),
              parameters: geminiParameters(toolObj.parameters),
            });
          }
        }
      }

      let toolConfig: Record<string, unknown> | undefined;
      if (req.tool_choice === 'none') {
        toolConfig = { functionCallingConfig: { mode: 'NONE' } };
      } else if (functionDeclarations.length > 0 && req.tool_choice !== undefined) {
        if (req.tool_choice === 'auto') {
          toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
        } else if (req.tool_choice === 'any' || req.tool_choice === 'required') {
          toolConfig = { functionCallingConfig: { mode: 'ANY' } };
        } else if (typeof req.tool_choice === 'object' && req.tool_choice !== null) {
          const tc = req.tool_choice as Record<string, unknown>;
          if (tc.type === 'function' && tc.function && typeof tc.function === 'object') {
            const fnName = (tc.function as { name?: unknown }).name;
            if (typeof fnName === 'string') {
              toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [fnName] } };
            }
          }
        }
      }

      const payload = {
        contents,
        ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
        ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
        ...(functionDeclarations.length > 0 ? { tools: [{ functionDeclarations }] } : {}),
        ...(toolConfig ? { toolConfig } : {}),
      };

      const url = `${endpoint(region).replace(/\/$/, '')}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(region)}/publishers/google/models/${encodeURIComponent(entry.id)}:generateContent`;
      const init = {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      };
      const { res, text } = await callModel('gemini', entry.id, { url, init }, { url: url.replace(/:generateContent$/, ':streamGenerateContent?alt=sse'), init }, { fetch: doFetch, timeoutMs: opts.timeoutMs, signal: call?.signal, stream: call?.stream });
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {}
      if (!res.ok) {
        const errObj = (json as { error?: { message?: unknown } } | undefined)?.error;
        const message = String(errObj?.message ?? text).slice(0, 500);
        throw refused(res, message, errObj);
      }

      const b = (json ?? {}) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              text?: unknown;
              thought?: unknown;
              thoughtSignature?: unknown;
              functionCall?: { name?: string; args?: unknown };
            }>;
          };
          finishReason?: string;
        }>;
        promptFeedback?: { blockReason?: unknown };
        usageMetadata?: unknown;
      };
      const first = b.candidates?.[0];
      const textParts: string[] = [];
      const reasoningParts: string[] = [];
      const toolCalls: ToolCall[] = [];
      for (const p of first?.content?.parts ?? []) {
        if (typeof p.text === 'string' && p.text) {
          if (p.thought === true) reasoningParts.push(p.text);
          else textParts.push(p.text);
        }
        if (p.functionCall && typeof p.functionCall === 'object' && typeof p.functionCall.name === 'string') {
          const sig = typeof p.thoughtSignature === 'string' && p.thoughtSignature.length > 0 ? p.thoughtSignature : undefined;
          toolCalls.push({
            id: `call_${Math.random().toString(36).slice(2, 10)}`,
            type: 'function',
            function: {
              name: p.functionCall.name,
              arguments: toolArgumentsJson(p.functionCall.args),
            },
            ...withThoughtSignature(sig),
          });
        }
      }
      const content = textParts.join('');
      const reasoning = reasoningParts.join('\n') || undefined;
      // A prompt that was blocked usually has no candidate at all, and its reason is somewhere else.
      const blocked = toolCalls.length === 0 && Boolean(b.promptFeedback?.blockReason);
      const finish = blocked ? { finishReason: 'content_filter', stopReason: 'prompt_blocked' } : finishOf(first?.finishReason, VERTEX_GEMINI_FINISH, { content, toolCalls });
      const usage = geminiUsage(b.usageMetadata, Boolean(content || reasoning || toolCalls.length));
      return {
        content,
        ...(reasoning ? { reasoning } : {}),
        ...finish,
        usage,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// vertex-anthropic & anthropic (Claude Messages API on Vertex AI or direct api.anthropic.com)

/**
 * M3: sends a request with this turn's signed thinking. The provider refuses thinking whose conversation has changed
 * since (before it answers, so nothing is billed); then the same request goes once more without it.
 */
async function withSignedThinking(entry: CatalogEntry, send: (thinkingModel: string | undefined) => Promise<{ res: Response; text: string }>, req: ChatRequest): Promise<{ res: Response; text: string }> {
  const model = thinkingModelOf(entry);
  const first = await send(model);
  const carried = req.messages.some((m) => m.role === 'assistant' && m.toolCalls?.[0]?.extra_content?.anthropic?.model === model);
  if (first.res.status !== 400 || !carried || !/thinking|reasoning/i.test(first.text)) return first;
  console.warn(`[gatekeeper-egress] ${entry.provider} ${entry.id} refused this turn's earlier thinking; sent again without it`);
  return send(undefined);
}

/** Thinking is good only for the model, at the provider, that wrote it. */
function thinkingModelOf(entry: CatalogEntry): string {
  return `${entry.provider}:${entry.id}`;
}

/** The same content with its last block marked for the provider's five-minute cache. */
function withCacheMark<T extends object>(content: string | T[]): string | Array<T | { type: 'text'; text: string }> {
  const blocks = typeof content === 'string' ? (content ? [{ type: 'text' as const, text: content }] : []) : content;
  const last = blocks.at(-1);
  return last ? ([...blocks.slice(0, -1), { ...last, cache_control: { type: 'ephemeral' } }] as Array<T | { type: 'text'; text: string }>) : content;
}

/**
 * `modelId` drops sampling parameters (GAP-171) and forced tool choice (GAP-175) the model rejects; without it they pass
 * through unchanged.
 */
export function toAnthropicMessages(req: ChatRequest, modelId?: string, opts: { effort?: Effort; thinkingModel?: string } = {}) {
  const caps: ModelCapabilities = modelCapabilities(modelId ?? '');
  const sampling = caps.sampling;
  const system = req.messages.filter((m) => m.role === 'system').map((m) => asText(m.content)).join('\n\n');
  type Block =
    | { type: 'text'; text: string }
    | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string } }
    | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
    | { type: 'tool_result'; tool_use_id: string; content: string }
    | { type: 'thinking'; thinking: string; signature: string }
    | { type: 'redacted_thinking'; data: string };
  const turns: Array<{ role: 'user' | 'assistant'; blocks: Block[] }> = [];
  const turnStart = currentTurnStart(req.messages);
  for (const [i, m] of req.messages.entries()) {
    if (m.role === 'system') continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const blocks: Block[] = [];
    if (m.role === 'tool') {
      blocks.push({ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content });
    } else if (m.role === 'assistant' && m.toolCalls?.length) {
      const text = asText(m.content);
      const calls = m.toolCalls;
      const toolUse = (tc: ToolCall): Block => ({ type: 'tool_use', id: tc.id, name: tc.function.name, input: toolArgs(tc) });
      const signed = i > turnStart ? signedContent(text, calls, opts.thinkingModel) : undefined;
      if (signed) blocks.push(...signed.map((b): Block => (b.type === 'tool_use' ? toolUse(calls.find((tc) => tc.id === b.id)!) : b)));
      else {
        if (text) blocks.push({ type: 'text', text });
        blocks.push(...calls.map(toolUse));
      }
    } else {
      const materialized = toProviderContent(m.content, caps.vision && m.role === 'user');
      if (typeof materialized === 'string') {
        if (materialized) blocks.push({ type: 'text', text: materialized });
      } else {
        for (const part of materialized) {
          if (part.type === 'text' && part.text) blocks.push({ type: 'text', text: part.text });
          else if (part.type === 'image_url') {
            const data = dataUrlParts(part.image_url.url);
            if (data) blocks.push({ type: 'image', source: { type: 'base64', media_type: data.mime, data: data.data } });
            else blocks.push({ type: 'image', source: { type: 'url', url: part.image_url.url } });
          }
        }
      }
    }
    // Consecutive same-role turns merge (the Messages API requires alternation); a run of tool results becomes one user turn.
    const last = turns.at(-1);
    if (last && last.role === role) last.blocks.push(...blocks);
    else turns.push({ role, blocks });
  }
  // Text-only turns stay plain strings; turns with tool blocks keep their blocks (empty text blocks are rejected).
  const cached = cacheTurns(req, caps, turns.map((t) => t.role));
  const messages = turns.map(({ role, blocks }, i) => {
    const content = blocks.every((b) => b.type === 'text') ? blocks.map((b) => (b as { text: string }).text).join('\n') : blocks.filter((b) => b.type !== 'text' || b.text);
    return { role, content: cached.includes(i) ? withCacheMark(content) : content };
  });

  const tools: Array<{ name: string; description?: string; input_schema: Record<string, unknown> }> = [];
  if (req.tool_choice !== 'none' && Array.isArray(req.tools)) {
    for (const t of req.tools) {
      if (!t || typeof t !== 'object') continue;
      const toolObj = t as Record<string, unknown>;
      if (toolObj.type === 'function' && toolObj.function && typeof toolObj.function === 'object') {
        const fn = toolObj.function as { name?: unknown; description?: unknown; parameters?: unknown };
        if (typeof fn.name === 'string') {
          tools.push({
            name: fn.name,
            ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
            input_schema: (fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} }) as Record<string, unknown>,
          });
        }
      } else if (typeof toolObj.name === 'string') {
        tools.push({
          name: toolObj.name,
          ...(typeof toolObj.description === 'string' ? { description: toolObj.description } : {}),
          input_schema: (toolObj.parameters && typeof toolObj.parameters === 'object' ? toolObj.parameters : { type: 'object', properties: {} }) as Record<string, unknown>,
        });
      }
    }
  }

  const effort = claudeEffort(modelId ?? '', opts.effort);
  let tool_choice: Record<string, unknown> | undefined;
  if (req.tool_choice !== 'none' && tools.length > 0 && req.tool_choice !== undefined) {
    if (req.tool_choice === 'auto') {
      tool_choice = { type: 'auto' };
    } else if (req.tool_choice === 'any' || req.tool_choice === 'required') {
      // GAP-175: a model that rejects forced tool choice gets `auto`.
      tool_choice = caps.forcedToolChoice ? { type: 'any' } : { type: 'auto' };
    } else if (typeof req.tool_choice === 'object' && req.tool_choice !== null) {
      const tc = req.tool_choice as Record<string, unknown>;
      if (tc.type === 'function' && tc.function && typeof tc.function === 'object') {
        const fnName = (tc.function as { name?: unknown }).name;
        if (typeof fnName === 'string') {
          tool_choice = caps.forcedToolChoice ? { type: 'tool', name: fnName } : { type: 'auto' };
        }
      }
    }
  }

  return {
    max_tokens: req.maxTokens ?? applyMaxTokens(modelId ?? ''),
    messages,
    ...(system ? { system: cached.length ? withCacheMark(system) : system } : {}),
    ...(sampling && req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(sampling && req.topP !== undefined ? { top_p: req.topP } : {}),
    ...(req.stop ? { stop_sequences: req.stop } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(tool_choice ? { tool_choice } : {}),
    ...(effort ? { output_config: { effort } } : {}),
  };
}

export function fromAnthropicMessages(body: unknown, thinkingModel?: string): ChatResult {
  const b = (body ?? {}) as {
    content?: Array<{ type?: string; text?: unknown; thinking?: unknown; signature?: unknown; data?: unknown; id?: string; name?: string; input?: unknown }>;
    stop_reason?: string;
    usage?: Record<string, unknown>;
  };
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: ToolCall[] = [];
  const kept: SignedBlock[] = [];
  for (const c of b.content ?? []) {
    if (c.type === 'thinking' && typeof c.signature === 'string') kept.push({ type: 'thinking', thinking: typeof c.thinking === 'string' ? c.thinking : '', signature: c.signature });
    else if (c.type === 'redacted_thinking' && typeof c.data === 'string') kept.push({ type: 'redacted_thinking', data: c.data });
    else if (c.type === 'text' && typeof c.text === 'string' && c.text) kept.push({ type: 'text', text: c.text });
    if (c.type === 'text' && typeof c.text === 'string') {
      textParts.push(c.text);
    } else if ((c.type === 'thinking' || c.type === 'redacted_thinking') && typeof c.thinking === 'string' && c.thinking) {
      reasoningParts.push(c.thinking);
    } else if (c.type === 'tool_use' && typeof c.name === 'string') {
      toolCalls.push({
        id: typeof c.id === 'string' ? c.id : `call_${Math.random().toString(36).slice(2, 10)}`,
        type: 'function',
        function: {
          name: c.name,
          arguments: toolArgumentsJson(c.input),
        },
      });
      kept.push({ type: 'tool_use', id: toolCalls.at(-1)!.id });
    }
  }
  const content = textParts.join('');
  const usage = anthropicUsage(b.usage);
  const calls = attachThinking(toolCalls, kept, thinkingModel);
  const finish = finishOf(b.stop_reason, FINISH, { content, toolCalls });
  const reasoning = reasoningParts.join('\n') || undefined;
  return {
    content,
    ...(reasoning ? { reasoning } : {}),
    ...finish,
    usage,
    ...(calls.length > 0 ? { toolCalls: calls } : {}),
  };
}

export function vertexAnthropic(opts: VertexOptions = {}): ModelAdapter {
  const doFetch = opts.fetch ?? fetch;
  const getToken = opts.accessToken ?? (() => gcpAccessTokenFromEnv(doFetch));
  const endpoint =
    opts.endpoint ??
    ((region: string) => (region === 'global' ? 'https://aiplatform.googleapis.com' : `https://${region}-aiplatform.googleapis.com`));

  return {
    async complete(entry, req, call) {
      const project = opts.project ?? process.env.FACTORY_GCP_PROJECT ?? process.env.FACTORY_SECRETS_GCP_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT;
      const region = entry.region ?? opts.region ?? process.env.FACTORY_GCP_REGION ?? 'us-east5';
      if (!project) throw new ModelUpstreamError(503, 'provider_misconfigured', 'FACTORY_GCP_PROJECT is not configured for Vertex AI');

      let token: string;
      try {
        token = await getToken();
      } catch (err) {
        console.error(`[gatekeeper-egress] vertex-anthropic credentials: ${err instanceof Error ? err.message : String(err)}`);
        throw new ModelUpstreamError(503, 'provider_credentials_unavailable', 'gatekeeper-egress has no cloud credentials');
      }

      const url = `${endpoint(region).replace(/\/$/, '')}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(region)}/publishers/anthropic/models/${encodeURIComponent(entry.id)}:rawPredict`;
      const { res, text } = await withSignedThinking(entry, (thinkingModel) => {
        const init = {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ anthropic_version: 'vertex-2023-10-16', ...toAnthropicMessages(req, entry.id, { effort: entry.effort, thinkingModel }) }),
        };
        return callModel('anthropic', entry.id, { url, init }, { url: url.replace(/:rawPredict$/, ':streamRawPredict'), init: streamBody(init) }, { fetch: doFetch, timeoutMs: opts.timeoutMs, signal: call?.signal, stream: call?.stream });
      }, req);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {}
      if (!res.ok) {
        const errObj = (json as { error?: { message?: unknown } } | undefined)?.error;
        const message = String(errObj?.message ?? text).slice(0, 500);
        throw refused(res, message, errObj);
      }
      return fromAnthropicMessages(json, thinkingModelOf(entry));
    },
  };
}

export type ApiKeyAdapterOptions = {
  apiKey?: () => Promise<string>;
  secretName?: string;
  endpoint?: string;
  chatPath?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Resolve a credential for a call to `target.host` (GAP-182: a key is only ever sent to a host bound to it). */
  resolveSecret?: (secretName: string, target: { host: string }) => Promise<string>;
  /** Preserve and emit `extra_content.google.thought_signature` on `tool_calls` (direct Gemini only, GAP-213). */
  googleThoughtSignatures?: boolean;
};

async function resolveApiKey(
  opts: ApiKeyAdapterOptions,
  entry: CatalogEntry,
  defaultSecret: string,
  doFetch: typeof fetch,
  url: string,
): Promise<string> {
  const targetSecret = entry.secret ?? opts.secretName ?? defaultSecret;
  try {
    let key: string | undefined;
    if (opts.apiKey) {
      key = await opts.apiKey();
    } else if (opts.resolveSecret) {
      key = await opts.resolveSecret(targetSecret, { host: new URL(url).host });
    } else {
      key = await resolveProviderSecret(targetSecret, doFetch);
    }
    if (!key) {
      throw new Error(`secret ${targetSecret} resolved to empty value`);
    }
    return key;
  } catch (err) {
    console.error(`[gatekeeper-egress] ${targetSecret} credentials: ${err instanceof Error ? err.message : String(err)}`);
    throw new ModelUpstreamError(503, 'provider_credentials_unavailable', 'gatekeeper-egress has no provider credentials');
  }
}

export function anthropicMessages(opts: ApiKeyAdapterOptions = {}): ModelAdapter {
  const doFetch = opts.fetch ?? fetch;
  const defaultBase = (opts.endpoint ?? 'https://api.anthropic.com').replace(/\/$/, '');

  return {
    async complete(entry, req, call) {
      // A registered Anthropic-compatible vendor's models carry its endpoint (GAP-182).
      const base = (entry.endpoint ?? defaultBase).replace(/\/$/, '');
      const key = await resolveApiKey(opts, entry, 'ANTHROPIC_API_KEY', doFetch, `${base}/v1/messages`);
      const url = `${base}/v1/messages`;
      const { res, text } = await withSignedThinking(entry, (thinkingModel) => {
        const init: RequestInit = {
          method: 'POST',
          // GAP-182: a key is bound to this host; never follow a redirect elsewhere with it.
          redirect: 'error',
          headers: {
            'x-api-key': key,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ model: entry.id, ...toAnthropicMessages(req, entry.id, { effort: entry.effort, thinkingModel }) }),
        };
        return callModel('anthropic', entry.id, { url, init }, { url, init: streamBody(init) }, { fetch: doFetch, timeoutMs: opts.timeoutMs, signal: call?.signal, stream: call?.stream });
      }, req);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {}
      if (!res.ok) {
        const errObj = (json as { error?: { message?: unknown } } | undefined)?.error;
        const message = String(errObj?.message ?? text).slice(0, 500);
        throw refused(res, message, errObj);
      }
      return fromAnthropicMessages(json, thinkingModelOf(entry));
    },
  };
}

/** Visible text and isolated reasoning from an OpenAI-style chat completion message. */
export function openAiMessageContent(message: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown } | undefined): { content: string; reasoning?: string } {
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const pushReason = (v: unknown) => {
    if (typeof v === 'string' && v) reasoningParts.push(v);
  };
  pushReason(message?.reasoning_content);
  pushReason(message?.reasoning);
  const content = message?.content;
  if (typeof content === 'string') textParts.push(content);
  else if (Array.isArray(content)) {
    for (const raw of content) {
      if (typeof raw === 'string') {
        textParts.push(raw);
        continue;
      }
      if (!raw || typeof raw !== 'object') continue;
      const p = raw as Record<string, unknown>;
      const text = typeof p.text === 'string' ? p.text : typeof p.thinking === 'string' ? p.thinking : '';
      const isReason = p.type === 'reasoning' || p.type === 'thinking' || p.thought === true;
      if (isReason && text) reasoningParts.push(text);
      else if (typeof p.text === 'string') textParts.push(p.text);
    }
  }
  const reasoning = reasoningParts.join('\n') || undefined;
  return { content: textParts.join(''), ...(reasoning ? { reasoning } : {}) };
}

/** OpenAI's words, and what those who copy its format say instead. Compared in small letters. */
const OPENAI_FINISH: Record<string, string> = {
  ...Object.fromEntries(['stop', 'end_turn', 'stop_sequence', 'eos', 'eos_token', 'end', 'completed'].map((w) => [w, 'stop'])),
  length: 'length',
  tool_calls: 'tool_calls',
  function_call: 'tool_calls',
  ...Object.fromEntries([...Object.entries(FINISH), ...Object.entries(VERTEX_GEMINI_FINISH)].filter(([, v]) => v === 'content_filter').map(([w]) => [w.toLowerCase(), 'content_filter'])),
  content_filter: 'content_filter',
};

export function openAiCompatible(opts: ApiKeyAdapterOptions = {}): ModelAdapter {
  const doFetch = opts.fetch ?? fetch;
  const defaultBase = (opts.endpoint ?? 'https://api.openai.com').replace(/\/$/, '');
  const chatPath = opts.chatPath ?? '/v1/chat/completions';

  return {
    async complete(entry, req, call) {
      const base = (entry.endpoint ?? defaultBase).replace(/\/$/, '');
      const chatUrl = `${base}${chatPath.startsWith('/') ? chatPath : `/${chatPath}`}`;
      const key = await resolveApiKey(opts, entry, 'OPENAI_API_KEY', doFetch, chatUrl);
      const caps = modelCapabilities(entry.id);
      const payload: Record<string, unknown> = {
        model: entry.id,
        messages: toOpenAiMessages(req.messages, { googleThoughtSignatures: opts.googleThoughtSignatures, vision: caps.vision }),
        ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.topP !== undefined ? { top_p: req.topP } : {}),
        ...(req.stop ? { stop: req.stop } : {}),
        ...(req.tools !== undefined ? { tools: req.tools } : {}),
        ...(req.tool_choice !== undefined ? { tool_choice: req.tool_choice } : {}),
        ...(req.responseFormat === 'json' && caps.jsonMode === 'response_format' ? { response_format: { type: 'json_object' } } : {}),
        ...(isEffort(entry.effort) ? { reasoning_effort: openAiEffort(entry.effort, entry.provider) } : {}),
      };
      const init: RequestInit = {
        method: 'POST',
        // GAP-182: a key is bound to this host; never follow a redirect elsewhere with it.
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      };
      const { res, text } = await callModel('openai', entry.id, { url: chatUrl, init }, { url: chatUrl, init: streamBody(init, { stream_options: { include_usage: true } }) }, { fetch: doFetch, timeoutMs: opts.timeoutMs, signal: call?.signal, stream: call?.stream });
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {}
      if (!res.ok) {
        const errObj = (json as { error?: { message?: unknown } } | undefined)?.error;
        const message = String(errObj?.message ?? text).slice(0, 500);
        throw refused(res, message, errObj);
      }
      const b = (json ?? {}) as {
        choices?: Array<{
          message?: {
            content?: unknown;
            reasoning_content?: unknown;
            reasoning?: unknown;
            tool_calls?: Array<{
              id?: unknown;
              type?: unknown;
              function?: { name?: unknown; arguments?: unknown };
              extra_content?: unknown;
            }>;
          };
          finish_reason?: string;
        }>;
        usage?: Record<string, unknown>;
      };
      const first = b.choices?.[0];
      const parsed = openAiMessageContent(first?.message);
      const content = parsed.content;
      const toolCalls: ToolCall[] = [];
      if (Array.isArray(first?.message?.tool_calls)) {
        for (const tc of first.message.tool_calls) {
          const fn = tc?.function;
          if (typeof fn?.name === 'string') {
            toolCalls.push({
              id: typeof tc.id === 'string' ? tc.id : `call_${Math.random().toString(36).slice(2, 10)}`,
              type: 'function',
              function: {
                name: fn.name,
                arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
              },
              ...withThoughtSignature(thoughtSignatureOf(tc)),
            });
          }
        }
      }
      const word = typeof first?.finish_reason === 'string' ? first.finish_reason.trim().toLowerCase() : undefined;
      // Some add the reason to the word: `content_filter: SAFETY`.
      const named = finishOf(word?.startsWith('content_filter') ? 'content_filter' : word, OPENAI_FINISH, { content, toolCalls });
      // A word the factory does not know is passed on as it always was; an empty answer is judged by `stopReason`.
      const finish = { ...named, ...(named.finishReason === 'stop' && named.stopReason && named.stopReason !== 'missing' ? { finishReason: first!.finish_reason! } : {}) };
      const usage = openAiUsage(b.usage);
      return {
        content,
        ...(parsed.reasoning ? { reasoning: parsed.reasoning } : {}),
        ...finish,
        usage,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      };
    },
  };
}

/** The secret names the built-in API-key vendors use: the built-in platform credentials (GAP-167). */
export const BUILTIN_PROVIDER_SECRETS: readonly string[] = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY'];

/** The only host each built-in vendor key is sent to (GAP-182). Any other host needs a binding from configuration. */
export const BUILTIN_PROVIDER_HOSTS: Readonly<Record<string, readonly string[]>> = {
  ANTHROPIC_API_KEY: ['api.anthropic.com'],
  OPENAI_API_KEY: ['api.openai.com'],
  XAI_API_KEY: ['api.x.ai'],
  GEMINI_API_KEY: ['generativelanguage.googleapis.com'],
};

export type DefaultModelAdaptersOptions = {
  /** Resolve a credential for a call to `target.host` (GAP-182: a key is only ever sent to a host bound to it). */
  resolveSecret?: (secretName: string, target: { host: string }) => Promise<string>;
  fetch?: typeof fetch;
};

/** Adapters by catalog `provider`. Supports AWS Bedrock, GCP Vertex AI (Gemini & Claude), and API-key providers (Anthropic, OpenAI, xAI, Google/Gemini). */
export function defaultModelAdapters(opts: DefaultModelAdaptersOptions = {}): Record<string, ModelAdapter> {
  const doFetch = opts.fetch ?? fetch;
  const gemini = vertexGemini({ fetch: doFetch });
  const vClaude = vertexAnthropic({ fetch: doFetch });
  const anthropic = anthropicMessages({
    fetch: doFetch,
    resolveSecret: opts.resolveSecret,
  });
  const openai = openAiCompatible({
    secretName: 'OPENAI_API_KEY',
    endpoint: 'https://api.openai.com',
    fetch: doFetch,
    resolveSecret: opts.resolveSecret,
  });
  const xai = openAiCompatible({
    secretName: 'XAI_API_KEY',
    endpoint: 'https://api.x.ai',
    fetch: doFetch,
    resolveSecret: opts.resolveSecret,
  });
  const directGemini = openAiCompatible({
    secretName: 'GEMINI_API_KEY',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai',
    chatPath: '/chat/completions',
    fetch: doFetch,
    resolveSecret: opts.resolveSecret,
    googleThoughtSignatures: true,
  });
  return {
    'bedrock-converse': bedrockConverse(),
    'vertex-ai': gemini,
    'vertex-gemini': gemini,
    'vertex-anthropic': vClaude,
    anthropic,
    'anthropic-messages': anthropic,
    openai,
    xai,
    gemini: directGemini,
    google: directGemini,
  };
}

