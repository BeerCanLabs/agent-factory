/**
 * M3: Claude's signed thinking, carried between the rounds of one tool turn. The provider wants the blocks back
 * unchanged, in their place, on the same model. They travel in the first tool call's `extra_content.anthropic`, which
 * agents echo whole, and are used only when the turn they belong to is still going on and has not been edited.
 */
import type { ToolCall } from './models.js';

export type SignedBlock =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'text'; text: string }
  /** The place of a tool call; the call itself is in `tool_calls`. */
  | { type: 'tool_use'; id: string };
export type SignedThinking = { model: string; content: SignedBlock[] };

const MAX_BYTES = 512 * 1024;

/** An agent sends these back, so only known block types and fields are read. Undefined when anything is off. */
export function parseSignedThinking(v: unknown): SignedThinking | undefined {
  const s = v as { model?: unknown; content?: unknown } | undefined;
  if (!s || typeof s !== 'object' || typeof s.model !== 'string' || !Array.isArray(s.content)) return undefined;
  const content: SignedBlock[] = [];
  let bytes = 0;
  for (const b of s.content as Array<Record<string, unknown> | null>) {
    if (b?.type === 'thinking' && typeof b.thinking === 'string' && typeof b.signature === 'string' && b.signature) content.push({ type: 'thinking', thinking: b.thinking, signature: b.signature });
    else if (b?.type === 'redacted_thinking' && typeof b.data === 'string' && b.data) content.push({ type: 'redacted_thinking', data: b.data });
    else if (b?.type === 'text' && typeof b.text === 'string') content.push({ type: 'text', text: b.text });
    else if (b?.type === 'tool_use' && typeof b.id === 'string') content.push({ type: 'tool_use', id: b.id });
    else return undefined;
    bytes += JSON.stringify(content.at(-1)).length;
  }
  return bytes <= MAX_BYTES ? { model: s.model, content } : undefined;
}

/** The tool calls with this answer's thinking attached, when it had any. */
export function attachThinking(calls: ToolCall[], content: SignedBlock[], model: string | undefined): ToolCall[] {
  if (!model || !calls.length || !content.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking')) return calls;
  const [first, ...rest] = calls;
  return [{ ...first, extra_content: { ...first.extra_content, anthropic: { model, content } } }, ...rest];
}

/** The answer as the model gave it, or undefined to send it without thinking: another model wrote it, or it was changed. */
export function signedContent(text: string, calls: ToolCall[], model: string | undefined): SignedBlock[] | undefined {
  const kept = calls[0]?.extra_content?.anthropic;
  if (!model || kept?.model !== model) return undefined;
  const ids = kept.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []));
  const said = kept.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  return said === text && ids.length === calls.length && ids.every((id, i) => id === calls[i].id) ? kept.content : undefined;
}
