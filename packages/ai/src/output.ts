import { z } from 'zod';

/** Structured-output helpers shared by every generation path of the router (single-leg and hedged). */
const jsonSchemas = new WeakMap<z.ZodType, Record<string, unknown>>();
export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  let js = jsonSchemas.get(schema);
  if (!js) {
    js = z.toJSONSchema(schema, { io: 'output', unrepresentable: 'any' });
    jsonSchemas.set(schema, js);
  }
  return js;
}

export function parseOutput<T>(
  schema: z.ZodType<T>,
  text: string,
): { ok: true; value: T } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: 'output is not valid JSON' };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issues = parsed.error.issues
    .slice(0, 10)
    .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
    .join('; ');
  return { ok: false, error: issues };
}
