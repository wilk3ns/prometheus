import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { HTTPException } from 'hono/http-exception';
import { ApiError } from '@prometheus/contracts';
import type { AppContext, AppEnv } from './context.js';
import { apiErrorOf, problemResponse } from './problem.js';

/**
 * The client address. Behind a trusted proxy the header is `<whatever the client sent>, ..., <what the trusted hop appended>`: only the RIGHTMOST
 * entry was written by infrastructure we trust, the leftmost is attacker-controlled (reviewer M-C1 C1 M-3). A single-valued header
 * (`cf-connecting-ip`, `x-azure-clientip`) has one entry, so it reads the same.
 */
export function clientIp(c: AppContext, header: string | undefined): string | undefined {
  if (header !== undefined) {
    const v = c.req.header(header)?.split(',').at(-1)?.trim();
    return v === undefined || v === '' ? undefined : v.slice(0, 64);
  }
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined; // in-process requests (tests) have no socket
  }
}

/**
 * What both HTTP processes of apps/core (the public core and the ops-api) share: a trace id on every response, the client address, RFC 9457
 * problem rendering of every typed error (nothing else leaks: an unexpected error is a bare 500), and a problem+json 404.
 */
export function installCommonHttp(app: Hono<AppEnv>, clientIpHeader: string | undefined): void {
  app.use(async (c, next) => {
    const traceId = randomUUID();
    c.set('traceId', traceId);
    c.set('clientIp', clientIp(c, clientIpHeader));
    c.set('auth', undefined);
    c.set('admin', undefined);
    await next();
    c.header('x-trace-id', traceId);
  });
  app.onError((error, c) => {
    const typed = apiErrorOf(error);
    if (typed !== undefined) return problemResponse(c, typed);
    if (error instanceof HTTPException && error.status === 413) {
      return problemResponse(c, new ApiError('PAYLOAD_TOO_LARGE'));
    }
    console.error(JSON.stringify({ event: 'UNHANDLED_ERROR', error: error.name, traceId: c.get('traceId') }));
    return problemResponse(c, new ApiError('INTERNAL'));
  });
  app.notFound((c) => problemResponse(c, new ApiError('NOT_FOUND')));
}
