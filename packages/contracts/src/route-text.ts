import { z } from 'zod';

/**
 * A page route a client reports (telemetry `path`, `landing_path`, feedback `route`): text of at most `max` characters that holds no control
 * character (C0, DEL, C1: a NUL is a PostgreSQL data exception, SQLSTATE 22021) and no lone surrogate. Rejected here, at the wire, with a 400.
 * What is still encoded (`%00`) is the kernel normaliser's to refuse (`normalizeRoutePath` is `null`).
 */
export const RouteText = (max: number): z.ZodString =>
  z
    .string()
    .max(max)
    .regex(/^[^\p{Cc}\p{Cs}]*$/u, 'a route holds no control character');
