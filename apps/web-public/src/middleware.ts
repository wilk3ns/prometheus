import type { BrowserOrigins } from '@prometheus/runtime-config';
import type { MiddlewareHandler } from 'astro';
import { ssrOriginsFromEnv, substituteResponse } from './ssr-origins';

type Env = Readonly<Record<string, string | undefined>>;

/** ADR-S-T8-04: the SSR wiki's placeholder substitution (src/ssr-origins.ts); a prerendered page is the edge's to substitute. */
const processEnv = (): Env | undefined => (globalThis as { process?: { env?: Env } }).process?.env;
let origins: BrowserOrigins | null | undefined;
let told = false;

// typed through `astro` itself, not the `astro:middleware` virtual module (which no dependency rule can resolve)
export const onRequest: MiddlewareHandler = async (context, next) => {
  const response = await next();
  // a prerendered page is substituted by the edge, after the build
  if (context.isPrerendered) return response;
  if (origins === undefined) origins = ssrOriginsFromEnv(processEnv());
  return substituteResponse(response, origins, (line) => {
    if (told) return;
    told = true;
    console.error(line);
  });
};
