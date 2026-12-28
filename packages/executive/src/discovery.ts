import type { Price, Rates } from '@beercanlabs/factory-budget';
/**
 * Executive Model Discovery & Reference Pricing (§6.9 M1–M4, GAP-162).
 *
 * Discovers models live from third-party vendor endpoints (e.g. GET /v1/models)
 * and provides canonical reference pricing and naming conventions for standard flagship models.
 */

export interface DiscoveredModel {
  id: string;
  name?: string;
  ownedBy?: string;
  created?: number;
  description?: string;
}

export interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
}

export interface ModelReference {
  friendlyName: string;
  price?: ModelPricing;
}

/** Standard published pricing per million tokens for flagship models (used for 1-click admission).
 *
 * Current entries were checked on 2026-11-27 against each vendor's published list price (standard tier, short context):
 * the AWS Pricing API (`AmazonBedrock`, `AmazonBedrockFoundationModels`, us-east-1), docs.anthropic.com, docs.x.ai and
 * ai.google.dev (Claude Opus 5.6 and Sonnet 5.6, Opus 4.8 and 4.7 and Fable 5: 2026-12-10, Anthropic list). Bedrock `us.` (geo) inference profiles bill the regional rate, 10% above the global rate.
 * The table stores the price in effect on that date. `resolveModelReference` applies `SCHEDULED_PRICE_CHANGES`
 * once each effective instant has passed, so a one-click admission suggests the price the vendor is billing then.
 * The legacy entries further down predate this check and are kept for older vendor ids.
 */
export const REFERENCE_MODEL_PRICING: Record<string, { friendlyName: string; price: ModelPricing }> = {
  // AWS Bedrock open-weight models (on-demand standard, us-east-1)
  'deepseek.v3.2': { friendlyName: 'deepseek-v3.2', price: { inputPerMTok: 0.62, outputPerMTok: 1.85 } },
  'minimax.minimax-m2.5': { friendlyName: 'minimax-m2.5', price: { inputPerMTok: 0.3, outputPerMTok: 1.2 } },
  'moonshotai.kimi-k2.5': { friendlyName: 'kimi-k2.5', price: { inputPerMTok: 0.6, outputPerMTok: 3.0 } },
  'zai.glm-5': { friendlyName: 'glm-5', price: { inputPerMTok: 1.0, outputPerMTok: 3.2 } },
  'qwen.qwen3-coder-next': { friendlyName: 'qwen3-coder-next', price: { inputPerMTok: 0.5, outputPerMTok: 1.2 } },
  'openai.gpt-oss-120b-1:0': { friendlyName: 'gpt-oss-120b', price: { inputPerMTok: 0.15, outputPerMTok: 0.6 } },
  'openai.gpt-oss-20b-1:0': { friendlyName: 'gpt-oss-20b', price: { inputPerMTok: 0.07, outputPerMTok: 0.3 } },
  // AWS Bedrock Claude through `us.` geo inference profiles (regional rate)
  'us.anthropic.claude-opus-4-6-v1': { friendlyName: 'claude-opus-4-6', price: { inputPerMTok: 5.5, outputPerMTok: 27.5 } },
  'us.anthropic.claude-sonnet-4-6': { friendlyName: 'claude-sonnet-4-6', price: { inputPerMTok: 3.3, outputPerMTok: 16.5 } },
  'us.anthropic.claude-sonnet-4-5-20250929-v1:0': { friendlyName: 'claude-sonnet-4-5', price: { inputPerMTok: 3.3, outputPerMTok: 16.5 } },
  'us.anthropic.claude-haiku-4-5-20251001-v1:0': { friendlyName: 'claude-haiku-4-5', price: { inputPerMTok: 1.1, outputPerMTok: 5.5 } },
  // Anthropic API (Claude Haiku 5.5 is $0.50 / $2.50 for prompts over 100k tokens)
  'claude-fable-5-2': { friendlyName: 'claude-fable-5-2', price: { inputPerMTok: 8.0, outputPerMTok: 40.0 } },
  'claude-fable-5': { friendlyName: 'claude-fable-5', price: { inputPerMTok: 10.0, outputPerMTok: 50.0 } },
  'claude-fable-5-1': { friendlyName: 'claude-fable-5-1', price: { inputPerMTok: 10.0, outputPerMTok: 50.0 } },
  'claude-opus-5-6': { friendlyName: 'claude-opus-5-6', price: { inputPerMTok: 4.0, outputPerMTok: 20.0 } },
  'claude-opus-5-5': { friendlyName: 'claude-opus-5-5', price: { inputPerMTok: 4.0, outputPerMTok: 20.0 } },
  'claude-opus-5': { friendlyName: 'claude-opus-5', price: { inputPerMTok: 5.0, outputPerMTok: 25.0 } },
  'claude-opus-4-8': { friendlyName: 'claude-opus-4-8', price: { inputPerMTok: 5.0, outputPerMTok: 25.0 } },
  'claude-opus-4-7': { friendlyName: 'claude-opus-4-7', price: { inputPerMTok: 5.0, outputPerMTok: 25.0 } },
  'claude-opus-4-6': { friendlyName: 'claude-opus-4-6', price: { inputPerMTok: 5.0, outputPerMTok: 25.0 } },
  'claude-sonnet-5-6': { friendlyName: 'claude-sonnet-5-6', price: { inputPerMTok: 2.0, outputPerMTok: 10.0 } },
  'claude-sonnet-5-5': { friendlyName: 'claude-sonnet-5-5', price: { inputPerMTok: 2.0, outputPerMTok: 10.0 } },
  'claude-sonnet-5': { friendlyName: 'claude-sonnet-5', price: { inputPerMTok: 2.0, outputPerMTok: 10.0 } },
  'claude-sonnet-4-6': { friendlyName: 'claude-sonnet-4-6', price: { inputPerMTok: 3.0, outputPerMTok: 15.0 } },
  'claude-sonnet-4-5': { friendlyName: 'claude-sonnet-4-5', price: { inputPerMTok: 3.0, outputPerMTok: 15.0 } },
  'claude-haiku-5-5': { friendlyName: 'claude-haiku-5-5', price: { inputPerMTok: 0.1, outputPerMTok: 0.5 } },
  'claude-haiku-4-5': { friendlyName: 'claude-haiku-4-5', price: { inputPerMTok: 1.0, outputPerMTok: 5.0 } },
  // xAI API (prompts under 200k tokens; 200k and over bill double)
  'grok-4.7': { friendlyName: 'grok-4.7', price: { inputPerMTok: 2.0, outputPerMTok: 6.0 } },
  'grok-4.20-multi-agent-0309': { friendlyName: 'grok-4.20-multi-agent-0309', price: { inputPerMTok: 1.25, outputPerMTok: 2.5 } },
  'grok-4.20-0309-reasoning': { friendlyName: 'grok-4.20-0309-reasoning', price: { inputPerMTok: 1.25, outputPerMTok: 2.5 } },
  'grok-4.20-0309-non-reasoning': { friendlyName: 'grok-4.20-0309-non-reasoning', price: { inputPerMTok: 1.25, outputPerMTok: 2.5 } },
  'grok-build-0.1': { friendlyName: 'grok-build-0.1', price: { inputPerMTok: 1.0, outputPerMTok: 2.0 } },
  // Google Gemini API (output includes thinking tokens).
  // gemini-4-argon is $2 / $10 through 2026-11-30 and $4 / $20 from 2026-12-01 (see SCHEDULED_PRICE_CHANGES).
  'gemini-4-argon': { friendlyName: 'gemini-4-argon', price: { inputPerMTok: 2.0, outputPerMTok: 10.0 } },
  // gemini-3.8-flash is $0.75 / $3.75 through 2026-12-31 and $1.50 / $7.50 from 2027-01-01.
  'gemini-3.8-flash': { friendlyName: 'gemini-3.8-flash', price: { inputPerMTok: 0.75, outputPerMTok: 3.75 } },
  'gemini-3.1-pro-preview': { friendlyName: 'gemini-3.1-pro-preview', price: { inputPerMTok: 2.0, outputPerMTok: 12.0 } },
  'gemini-2.5-pro': { friendlyName: 'gemini-2.5-pro', price: { inputPerMTok: 1.25, outputPerMTok: 10.0 } },
  'gemini-2.5-flash': { friendlyName: 'gemini-2.5-flash', price: { inputPerMTok: 0.3, outputPerMTok: 2.5 } },
  // OpenAI
  'gpt-4o': { friendlyName: 'gpt-4o', price: { inputPerMTok: 2.5, outputPerMTok: 10.0 } },
  'gpt-4o-2024-08-06': { friendlyName: 'gpt-4o', price: { inputPerMTok: 2.5, outputPerMTok: 10.0 } },
  'gpt-4o-2024-11-20': { friendlyName: 'gpt-4o', price: { inputPerMTok: 2.5, outputPerMTok: 10.0 } },
  'gpt-4o-mini': { friendlyName: 'gpt-4o-mini', price: { inputPerMTok: 0.15, outputPerMTok: 0.6 } },
  'gpt-4o-mini-2024-07-18': { friendlyName: 'gpt-4o-mini', price: { inputPerMTok: 0.15, outputPerMTok: 0.6 } },
  'o1': { friendlyName: 'o1', price: { inputPerMTok: 15.0, outputPerMTok: 60.0 } },
  'o1-2024-12-17': { friendlyName: 'o1', price: { inputPerMTok: 15.0, outputPerMTok: 60.0 } },
  'o1-mini': { friendlyName: 'o1-mini', price: { inputPerMTok: 3.0, outputPerMTok: 12.0 } },
  'o3-mini': { friendlyName: 'o3-mini', price: { inputPerMTok: 1.1, outputPerMTok: 4.4 } },

  // Anthropic
  'claude-3-5-sonnet-20241022': { friendlyName: 'claude-sonnet-3-5', price: { inputPerMTok: 3.0, outputPerMTok: 15.0 } },
  'claude-3-5-sonnet-latest': { friendlyName: 'claude-sonnet-3-5', price: { inputPerMTok: 3.0, outputPerMTok: 15.0 } },
  'claude-3-7-sonnet-20250219': { friendlyName: 'claude-sonnet-3-7', price: { inputPerMTok: 3.0, outputPerMTok: 15.0 } },
  'claude-3-5-haiku-20241022': { friendlyName: 'claude-haiku-3-5', price: { inputPerMTok: 0.8, outputPerMTok: 4.0 } },
  'claude-3-5-haiku-latest': { friendlyName: 'claude-haiku-3-5', price: { inputPerMTok: 0.8, outputPerMTok: 4.0 } },
  'claude-3-opus-20240229': { friendlyName: 'claude-opus-3', price: { inputPerMTok: 15.0, outputPerMTok: 75.0 } },

  // xAI
  'grok-2-1212': { friendlyName: 'grok-2', price: { inputPerMTok: 2.0, outputPerMTok: 10.0 } },
  'grok-2': { friendlyName: 'grok-2', price: { inputPerMTok: 2.0, outputPerMTok: 10.0 } },
  'grok-2-vision-1212': { friendlyName: 'grok-2-vision', price: { inputPerMTok: 2.0, outputPerMTok: 10.0 } },
  'grok-2-vision': { friendlyName: 'grok-2-vision', price: { inputPerMTok: 2.0, outputPerMTok: 10.0 } },
  'grok-beta': { friendlyName: 'grok-beta', price: { inputPerMTok: 5.0, outputPerMTok: 15.0 } },

  // Google Gemini
  'gemini-2.0-flash': { friendlyName: 'gemini-2.0-flash', price: { inputPerMTok: 0.1, outputPerMTok: 0.4 } },
  'models/gemini-2.0-flash': { friendlyName: 'gemini-2.0-flash', price: { inputPerMTok: 0.1, outputPerMTok: 0.4 } },
  'gemini-2.0-flash-exp': { friendlyName: 'gemini-2.0-flash', price: { inputPerMTok: 0.1, outputPerMTok: 0.4 } },
  'gemini-1.5-pro': { friendlyName: 'gemini-1.5-pro', price: { inputPerMTok: 1.25, outputPerMTok: 5.0 } },
  'models/gemini-1.5-pro': { friendlyName: 'gemini-1.5-pro', price: { inputPerMTok: 1.25, outputPerMTok: 5.0 } },
  'gemini-1.5-flash': { friendlyName: 'gemini-1.5-flash', price: { inputPerMTok: 0.075, outputPerMTok: 0.3 } },
  'models/gemini-1.5-flash': { friendlyName: 'gemini-1.5-flash', price: { inputPerMTok: 0.075, outputPerMTok: 0.3 } },
};

/**
 * Bedrock Flex list price (us-east-1, on-demand) for the seven open-weight models that accept
 * `serviceTier: flex`. The provider model id is the same as the standard entry; the catalog name
 * carries the tier, and this price is that tier's price (about half the standard rate).
 */
export const BEDROCK_FLEX_REFERENCE_PRICING: Record<string, ModelPricing> = {
  'deepseek-v3.2': { inputPerMTok: 0.31, outputPerMTok: 0.925 },
  'minimax-m2.5': { inputPerMTok: 0.15, outputPerMTok: 0.6 },
  'kimi-k2.5': { inputPerMTok: 0.3, outputPerMTok: 1.5 },
  'glm-5': { inputPerMTok: 0.5, outputPerMTok: 1.6 },
  'qwen3-coder-next': { inputPerMTok: 0.25, outputPerMTok: 0.6 },
  'gpt-oss-120b': { inputPerMTok: 0.075, outputPerMTok: 0.3 },
  'gpt-oss-20b': { inputPerMTok: 0.035, outputPerMTok: 0.15 },
};

/** List-price changes that take effect at `effective` (UTC). The table above holds the price before then. */
const SCHEDULED_PRICE_CHANGES: Record<string, { effective: string; after: ModelPricing }> = {
  'gemini-4-argon': { effective: '2026-12-01T00:00:00.000Z', after: { inputPerMTok: 4.0, outputPerMTok: 20.0 } },
  'gemini-3.8-flash': { effective: '2027-01-01T00:00:00.000Z', after: { inputPerMTok: 1.5, outputPerMTok: 7.5 } },
};

function priceAt(id: string, price: ModelPricing, now: Date): ModelPricing {
  const change = SCHEDULED_PRICE_CHANGES[id];
  if (!change || now.getTime() < Date.parse(change.effective)) return price;
  return change.after;
}

/** Normalize a raw model id to look up reference pricing and assign a friendly default name.
 * `now` selects a scheduled list price (default: the current time). */
export function resolveModelReference(rawModelId: string, now: Date = new Date()): ModelReference {
  const cleanId = rawModelId.trim();
  const direct = REFERENCE_MODEL_PRICING[cleanId];
  if (direct) {
    return { friendlyName: direct.friendlyName, price: priceAt(cleanId, direct.price, now) };
  }

  // Strip prefix like "models/" or dates like "-20241022" or "-2024-08-06"
  const stripped = cleanId.replace(/^models\//, '');
  // E5: a price applies to the exact model or a dated version of it, never to another model whose name starts the same.
  const prefixMatch = Object.entries(REFERENCE_MODEL_PRICING).find(([k]) => stripped === k || isDatedVersion(stripped, k) || isDatedVersion(k, stripped));

  if (prefixMatch) {
    return { friendlyName: prefixMatch[1].friendlyName, price: priceAt(prefixMatch[0], prefixMatch[1].price, now) };
  }

  // Fallback: derive friendly name by kebab-casing without trailing date
  const friendlyName = stripped.replace(/-[0-9]{8}$/, '').replace(/-[0-9]{4}-[0-9]{2}-[0-9]{2}$/, '');
  return { friendlyName };
}

/** Whether `id` is `base` with only a release date after it (and a Bedrock version after that). */
function isDatedVersion(id: string, base: string): boolean {
  return id.startsWith(base) && /^[-@](\d{8}|\d{4}-\d{2}-\d{2})(-v\d+(:\d+)?)?$/.test(id.slice(base.length));
}

/**
 * E5: the whole list price of a model, with cache rates and the rate for long prompts, where they are known. Anthropic's
 * list (2026-12-10): a five-minute cache write is 1.25 times the input rate, a read is a tenth of it or less.
 */
export function fullReferencePrice(rawModelId: string, now: Date = new Date()): Price | undefined {
  const { friendlyName, price } = resolveModelReference(rawModelId, now);
  if (!price || !/^claude-/.test(friendlyName)) return price;
  const read = /^claude-fable-5-[12]$/.test(friendlyName) ? 0.025 : /^claude-(opus|sonnet)-5-[56]$/.test(friendlyName) ? 0.05 : 0.1;
  const rates = (p: ModelPricing): Rates => ({ ...p, cacheReadPerMTok: round(p.inputPerMTok * read), cacheWritePerMTok: round(p.inputPerMTok * 1.25) });
  return { ...rates(price), ...(friendlyName === 'claude-haiku-5-5' ? { longPrompt: { overInputTokens: 100_000, ...rates({ inputPerMTok: 0.5, outputPerMTok: 2.5 }) } } : {}) };
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

export interface VendorDiscoveryOptions {
  upstream: string;
  adapter: string;
  discoveryPath?: string;
  headers?: Record<string, string>;
  apiKey?: string;
  fetchFn?: typeof fetch;
}

/**
 * Discovers models from a remote AI provider endpoint.
 * Parses standard OpenAI ({ data: [...] }), Anthropic ({ data: [...] }), and Google ({ models: [...] }) formats.
 */
export async function discoverVendorModels(opts: VendorDiscoveryOptions): Promise<DiscoveredModel[]> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(opts.upstream);
  } catch {
    throw new Error('Model discovery requires a valid URL');
  }
  if (parsedUrl.protocol !== 'https:') {
    throw new Error('Model discovery requires an https upstream URL');
  }

  const fetcher = opts.fetchFn ?? fetch;
  const basePath = (opts.discoveryPath || '/v1/models').replace(/^\//, '');
  const url = `${opts.upstream.replace(/\/$/, '')}/${basePath}`;

  const headers: Record<string, string> = {
    'Accept': 'application/json',
    ...(opts.headers ?? {}),
  };

  if (opts.apiKey) {
    if (opts.adapter === 'anthropicMessages') {
      headers['x-api-key'] = opts.apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else if (opts.adapter === 'vertexGemini') {
      headers['x-goog-api-key'] = opts.apiKey;
    } else {
      headers['Authorization'] = `Bearer ${opts.apiKey}`;
    }
  }

  // GAP-182: the key is bound to this host; never follow a redirect elsewhere with it.
  const res = await fetcher(url, { method: 'GET', headers, redirect: 'error' });
  if (!res.ok) {
    throw new Error(`Model discovery failed with HTTP ${res.status}`);
  }

  const body = (await res.json()) as Record<string, unknown>;
  const out: DiscoveredModel[] = [];

  // 1. OpenAI or Anthropic format: { data: [ { id: "...", ... } ] }
  if (Array.isArray(body.data)) {
    for (const item of body.data) {
      if (item && typeof item === 'object' && typeof (item as any).id === 'string') {
        const id = (item as any).id;
        out.push({
          id,
          name: typeof (item as any).display_name === 'string' ? (item as any).display_name : id,
          ownedBy: typeof (item as any).owned_by === 'string' ? (item as any).owned_by : undefined,
          created: typeof (item as any).created === 'number' ? (item as any).created : undefined,
        });
      }
    }
    return out;
  }

  // 2. Google Gemini format: { models: [ { name: "models/gemini-2.0-flash", displayName: "...", ... } ] }
  if (Array.isArray(body.models)) {
    for (const item of body.models) {
      if (item && typeof item === 'object') {
        const rawName = (item as any).name;
        if (typeof rawName === 'string') {
          out.push({
            id: rawName,
            name: typeof (item as any).displayName === 'string' ? (item as any).displayName : rawName,
            description: typeof (item as any).description === 'string' ? (item as any).description : undefined,
          });
        } else if (typeof (item as any).id === 'string') {
          out.push({
            id: (item as any).id,
            name: typeof (item as any).displayName === 'string' ? (item as any).displayName : (item as any).id,
          });
        }
      }
    }
    return out;
  }

  throw new Error('Unrecognized model discovery response format (expected data[] or models[])');
}
