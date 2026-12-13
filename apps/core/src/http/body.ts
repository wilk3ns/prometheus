import { ApiError } from '@prometheus/contracts';
import { z } from 'zod';
import type { AppContext } from './context.js';
import { validationError } from './problem.js';

/** JSON body -> Zod-validated value, or a typed 400 VALIDATION_FAILED (never echoes the body). */
export async function readBody<S extends z.ZodType>(c: AppContext, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = JSON.parse(await c.req.text());
  } catch {
    throw new ApiError('VALIDATION_FAILED', 'body must be JSON');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw validationError(parsed.error);
  return parsed.data;
}

export function readQuery<S extends z.ZodType>(c: AppContext, schema: S): z.output<S> {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) throw validationError(parsed.error, 'query is invalid');
  return parsed.data;
}

const NoQuery = z.strictObject({});

/** A route that takes no query: any key is a 400 (a cache-busting `?x=<random>` must not make every request a CDN miss). */
export function refuseQuery(c: AppContext): void {
  readQuery(c, NoQuery);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Path id: anything that is not a UUID can never name a resource, so it is NOT_FOUND (ADR-026). */
export function pathId(c: AppContext, name: string): string {
  const v = c.req.param(name);
  if (v === undefined || !UUID.test(v)) throw new ApiError('NOT_FOUND');
  return v;
}
