import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyMaxTokens, catalogCapabilities, modelCapabilities } from './capabilities.js';
import { fromAnthropicMessages, fromConverse, openAiMessageContent, parseChatRequest, toAnthropicMessages, toConverse, toOpenAiMessages } from './models.js';

describe('capability profile (tokens, JSON, vision, kind)', () => {
  it('classifies policy chat models as chat with a default cap above the old 4096', () => {
    const chat = [
      'claude-haiku-5-5',
      'claude-sonnet-5-5',
      'deepseek-v3.2',
      'minimax-m2.5',
      'gpt-oss-20b',
      'qwen3-coder-next',
      'gemini-4-argon',
      'grok-4.7-grok-sub',
    ];
    for (const id of chat) {
      const caps = modelCapabilities(id);
      assert.equal(caps.kind, 'chat', id);
      assert.ok(caps.maxOutputTokens > 4096, id);
      assert.ok(caps.maxOutputTokensCap >= caps.maxOutputTokens, id);
    }
  });

  it('skips image and video generators', () => {
    assert.equal(modelCapabilities('grok-imagine-image-2.0-grok-sub').kind, 'image');
    assert.equal(modelCapabilities('gemini-3.1-flash-image-preview').kind, 'image');
    assert.equal(modelCapabilities('grok-imagine-video-0.1').kind, 'video');
  });

  it('marks Claude and Gemini chat as vision, and Bedrock open models as not', () => {
    assert.equal(modelCapabilities('claude-sonnet-5-5').vision, true);
    assert.equal(modelCapabilities('gemini-4-argon').vision, true);
    assert.equal(modelCapabilities('grok-4.7').vision, true);
    assert.equal(modelCapabilities('deepseek-v3.2').vision, false);
    assert.equal(modelCapabilities('gpt-oss-20b').vision, false);
    assert.equal(modelCapabilities('qwen3-coder-next').vision, false);
  });

  it('chooses a JSON mode per family', () => {
    assert.equal(modelCapabilities('grok-4.7-grok-sub').jsonMode, 'response_format');
    assert.equal(modelCapabilities('gemini-4-argon').jsonMode, 'mime_type');
    assert.equal(modelCapabilities('claude-haiku-5-5').jsonMode, 'prompt');
    assert.equal(modelCapabilities('deepseek-v3.2').jsonMode, 'prompt');
  });

  it('lists catalog capabilities for known families and marks unrecognised models unknown', () => {
    assert.deepEqual(catalogCapabilities('gemini-3.1-pro-preview').capabilities, ['text', 'vision', 'reasoning', 'tools']);
    assert.deepEqual(catalogCapabilities('gemini-3-pro-image').capabilities, ['images']);
    assert.deepEqual(catalogCapabilities('grok-imagine-image-2.0-grok-sub').capabilities, ['images']);
    assert.equal(catalogCapabilities('some-custom-model').known, false);
    assert.deepEqual(catalogCapabilities('some-custom-model').capabilities, []);
    assert.deepEqual(catalogCapabilities('whisper-1').capabilities, ['audio']);
    assert.deepEqual(catalogCapabilities('text-embedding-3-large').capabilities, []);
    assert.equal(catalogCapabilities('text-embedding-3-large').known, true);
    assert.deepEqual(catalogCapabilities('gpt-4o').capabilities, ['text', 'vision', 'reasoning', 'tools']);
    assert.deepEqual(catalogCapabilities('gemini-2.0-flash-preview-image-generation').capabilities, ['images']);
    assert.deepEqual(catalogCapabilities('gemini-2.5-flash-native-audio-preview').capabilities, ['audio']);
    assert.deepEqual(catalogCapabilities('gemini-live-2.5-flash-preview').capabilities, ['audio']);
    assert.deepEqual(catalogCapabilities('gemini-2.5-flash').capabilities, ['text', 'vision', 'reasoning', 'tools']);
    // Runtime serving is unchanged: an unrecognised id still gets the default chat profile.
    assert.equal(modelCapabilities('some-custom-model').kind, 'chat');
    assert.equal('tools' in modelCapabilities('gemini-3.1-pro-preview'), false);
  });

  it('keeps runtime modelCapabilities for gpt-4o and llama-3.3-70b on the default chat profile', () => {
    const baseline = modelCapabilities('some-custom-model');
    assert.deepEqual(modelCapabilities('gpt-4o'), baseline);
    assert.deepEqual(modelCapabilities('llama-3.3-70b'), baseline);
    assert.equal(baseline.maxOutputTokens, 8192);
    assert.equal(baseline.jsonMode, 'prompt');
    assert.equal(baseline.vision, false);
    assert.deepEqual(catalogCapabilities('llama-3.3-70b').capabilities, ['text', 'tools']);
  });

  it('fills a default max token cap and clamps a request that is too large', () => {
    assert.equal(applyMaxTokens('claude-sonnet-5-5'), 16384);
    assert.equal(applyMaxTokens('claude-sonnet-5-5', 64), 64);
    assert.equal(applyMaxTokens('claude-sonnet-5-5', 1_000_000), modelCapabilities('claude-sonnet-5-5').maxOutputTokensCap);
  });
});

describe('reasoning isolation in reply parsers', () => {
  it('keeps Bedrock reasoningContent out of visible content', () => {
    const got = fromConverse({
      output: {
        message: {
          content: [{ reasoningContent: { reasoningText: { text: 'I will think' } } }, { text: 'Hello.' }],
        },
      },
      stopReason: 'end_turn',
      usage: { inputTokens: 3, outputTokens: 2 },
    });
    assert.equal(got.content, 'Hello.');
    assert.equal(got.reasoning, 'I will think');
  });

  it('keeps Anthropic thinking blocks out of visible content', () => {
    const got = fromAnthropicMessages({
      content: [
        { type: 'thinking', thinking: 'plan' },
        { type: 'text', text: 'Answer.' },
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    assert.equal(got.content, 'Answer.');
    assert.equal(got.reasoning, 'plan');
  });

  it('joins OpenAI content arrays and isolates reasoning_content', () => {
    const got = openAiMessageContent({
      content: [
        { type: 'text', text: 'Hello ' },
        { type: 'text', text: 'Dale.' },
      ],
      reasoning_content: 'scratch',
    });
    assert.equal(got.content, 'Hello Dale.');
    assert.equal(got.reasoning, 'scratch');
  });

  it('does not treat a Gemini thought part as visible (via thought: true on an OpenAI-style part)', () => {
    const got = openAiMessageContent({
      content: [
        { type: 'text', text: 'hidden', thought: true },
        { type: 'text', text: 'visible' },
      ],
    });
    assert.equal(got.content, 'visible');
    assert.equal(got.reasoning, 'hidden');
  });
});

describe('image parts on the request path', () => {
  it('parses a user image_url part instead of rejecting it', () => {
    const parsed = parseChatRequest({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,QQ==' } },
          ],
        },
      ],
    });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.ok(Array.isArray(parsed.req.messages[0].content));
  });

  it('sends image blocks to a vision Claude model and a text note to a non-vision model', () => {
    const vision = toAnthropicMessages(
      {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,QQ==' } },
            ],
          },
        ],
      },
      'claude-sonnet-5-5',
    );
    const content = (vision as { messages: Array<{ content: unknown }> }).messages[0].content;
    assert.ok(Array.isArray(content));
    assert.ok((content as Array<{ type: string }>).some((b) => b.type === 'image'));

    const note = toConverse(
      {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,QQ==' } },
            ],
          },
        ],
      },
      'deepseek-v3.2',
    );
    assert.deepEqual(note.messages[0].content, [{ text: 'look' }, { text: '[image attached]' }]);
  });

  it('sends OpenAI image_url parts only when the model is marked vision', () => {
    const withImage = toOpenAiMessages(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
          ],
        },
      ],
      { vision: true },
    );
    assert.ok(Array.isArray(withImage[0].content));
    const noted = toOpenAiMessages(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
          ],
        },
      ],
      { vision: false },
    );
    assert.equal(noted[0].content, 'look\n[image attached]');
  });
});
