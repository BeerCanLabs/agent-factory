import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { geminiParameters } from './gemini-schema.js';
import { vertexGemini } from './models.js';

const one = (value: unknown) => (geminiParameters({ type: 'object', properties: { v: value } }).properties as any).v;

describe('tool parameters for Gemini', () => {
  it('a schema Gemini takes is sent unchanged', () => {
    const fine = {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'A name', enum: ['a', 'b'] },
        // Parameters whose names are words of JSON Schema.
        type: { type: 'string' }, items: { type: 'integer', minimum: 1 },
        rows: { type: 'array', items: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] } },
        either: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      },
      required: ['name'],
    };
    assert.deepEqual(geminiParameters(fine), fine);
  });

  it('several types become alternatives that stand alone, each with its own part', () => {
    assert.deepEqual(one({ type: ['string', 'array'], description: 'One or many', items: { type: 'string' }, maxLength: 9 }), {
      anyOf: [{ description: 'One or many', maxLength: 9, type: 'string' }, { description: 'One or many', items: { type: 'string' }, type: 'array' }],
    });
    assert.deepEqual(one({ type: ['string', 'null'] }), { type: 'string', nullable: true });
    assert.deepEqual(one({ type: ['integer', 'boolean', 'null'] }), { anyOf: [{ nullable: true, type: 'integer' }, { nullable: true, type: 'boolean' }] });
  });

  it('a value without a type gets the one its other fields show, or the simple ones', () => {
    assert.deepEqual(one({ properties: { a: {} } }).type, 'object');
    assert.deepEqual(one({ items: {} }).type, 'array');
    assert.deepEqual(one({ enum: ['x'] }), { enum: ['x'], type: 'string' });
    assert.deepEqual(one({ description: 'Any value' }).anyOf.map((s: any) => [s.type, s.description]), [['string', 'Any value'], ['number', 'Any value'], ['boolean', 'Any value']]);
    assert.deepEqual(one(true), one({}));
  });

  it('a list always says what it holds, at any depth, and no parameters at all is an empty object', () => {
    assert.deepEqual(one({ type: 'array' }), { type: 'array', items: { type: 'string' } });
    assert.deepEqual(one({ type: 'array', items: { type: 'object', properties: { x: { type: ['array', 'null'] } } } }).items.properties.x, { type: 'array', nullable: true, items: { type: 'string' } });
    for (const none of [undefined, null, {}, 'x']) assert.deepEqual(geminiParameters(none), { type: 'object', properties: {} });
  });

  it('is what the adapter sends, for both ways a tool can be written', async () => {
    let sent: any;
    const parameters = { type: 'object', properties: { value: { type: ['string', 'number'] } } };
    const adapter = vertexGemini({
      project: 'p',
      accessToken: async () => 't',
      endpoint: (r) => `https://${r}.vertex.test`,
      fetch: (async (_url: string, init: RequestInit) => {
        sent = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const tools = [{ type: 'function', function: { name: 'a', parameters } }, { name: 'b', parameters }];
    await adapter.complete({ provider: 'vertex-ai', id: 'gemini-2.5-pro' }, { messages: [{ role: 'user', content: 'hi' }], tools } as never);
    assert.deepEqual(sent.tools[0].functionDeclarations.map((d: any) => d.parameters), [geminiParameters(parameters), geminiParameters(parameters)]);
  });
});
