/**
 * Tool parameters as Gemini takes them (§6.9 M2). Its `parameters` field is a part of OpenAPI, not all of JSON Schema: every
 * value needs exactly one type, a list needs a type for its items, and `anyOf` stands alone. It refuses the whole request
 * otherwise. Only the values it would refuse are rewritten; a schema it takes is passed on as it is.
 */
type Schema = Record<string, unknown>;

const isSchema = (v: unknown): v is Schema => v !== null && typeof v === 'object' && !Array.isArray(v);
const mapValues = (o: Schema) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, convert(v)]));
/** What belongs to one type only, so that a value of several types gives each of them its own part. */
const OF_TYPE: Record<string, readonly string[]> = {
  object: ['properties', 'required', 'additionalProperties', 'propertyOrdering', 'minProperties', 'maxProperties'],
  array: ['items', 'minItems', 'maxItems'],
  string: ['enum', 'format', 'pattern', 'minLength', 'maxLength'],
  number: ['minimum', 'maximum'],
  integer: ['minimum', 'maximum'],
  boolean: [],
};

/** The types a value without one can have, from what else is said about it. */
function typesFor(s: Schema): string[] {
  if (isSchema(s.properties)) return ['object'];
  if ('items' in s) return ['array'];
  if (Array.isArray(s.enum) && s.enum.length > 0 && s.enum.every((v) => typeof v === 'string')) return ['string'];
  return ['string', 'number', 'boolean'];
}

function convert(value: unknown): unknown {
  // `true` is JSON Schema for "anything".
  const s: Schema = isSchema(value) ? { ...value } : {};
  for (const key of ['properties', '$defs', 'definitions']) if (isSchema(s[key])) s[key] = mapValues(s[key]);
  for (const key of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(s[key])) s[key] = s[key].map(convert);
  if ('items' in s && !Array.isArray(s.items)) s.items = convert(s.items);

  const composed = ['anyOf', 'oneOf', 'allOf', '$ref'].some((k) => k in s);
  if (s.type === undefined && composed) return s;
  const listed = Array.isArray(s.type) ? (s.type as string[]) : s.type === undefined ? typesFor(s) : undefined;
  if (!listed) return s.type === 'array' && !('items' in s) ? { ...s, items: { type: 'string' } } : s;

  const nullable = listed.includes('null') ? { nullable: true } : {};
  const types = listed.filter((t) => t !== 'null');
  if (types.length <= 1 || composed) return typed({ ...s, ...nullable }, types[0] ?? 'string');
  const own = new Set(Object.values(OF_TYPE).flat());
  const shared = Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'type' && k !== 'default' && !own.has(k)));
  return {
    anyOf: types.map((t) => typed({ ...shared, ...Object.fromEntries((OF_TYPE[t] ?? []).filter((k) => k in s).map((k) => [k, s[k]])), ...nullable }, t)),
  };
}

const typed = (s: Schema, type: string): Schema => ({ ...s, type, ...(type === 'array' && !('items' in s) ? { items: { type: 'string' } } : {}) });

/** The parameters of one tool. They are always an object. */
export function geminiParameters(parameters: unknown): Record<string, unknown> {
  const root: Schema = isSchema(parameters) ? parameters : {};
  return convert(root.type === undefined ? { properties: {}, ...root, type: 'object' } : root) as Record<string, unknown>;
}
