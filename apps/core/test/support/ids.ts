import { createHash } from 'node:crypto';
import { createUuidV7Generator, systemClock, type IdGen } from '@prometheus/kernel';
import { toUuid, type Uuid } from '../../src/durable/durable-types.js';

/** A deterministic, valid UUIDv4-shaped id for a test fixture name (the workflow boundary only takes validated ids). */
export function uuidOf(name: string): Uuid {
  const h = createHash('sha256').update(name).digest('hex');
  return toUuid(
    `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`,
  );
}

/** The id generator a store under test takes. */
export function testIds(): IdGen {
  return createUuidV7Generator(systemClock);
}
