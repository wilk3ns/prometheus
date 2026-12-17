import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { ApiError } from '@prometheus/contracts';
import type { ClientAddressGate } from './client-address.js';
import type { AppEnv } from './context.js';
import { apiErrorOf, problemResponse } from './problem.js';

/**
 * What both HTTP processes of apps/core (the public core and the ops-api) share: a trace id on every response, the client address (`ClientAddressGate`), RFC 9457
 * problem rendering of every typed error (nothing else leaks: an unexpected error is a bare 500), and a problem+json 404.
 */
export function installCommonHttp(app: Hono<AppEnv>, clientAddress: ClientAddressGate): void {
  app.use(async (c, next) => {
    const traceId = randomUUID();
    c.set('traceId', traceId);
    const client = clientAddress.read(c);
    c.set('clientIp', client.address);
    c.set('clientAddressFault', client.fault);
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
