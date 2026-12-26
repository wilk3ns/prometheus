import type { Database, DB } from '@prometheus/db';
import type { Transaction } from 'kysely';

/** A read or write that runs either on the pool or inside a transaction. */
export type Executor = Database | Transaction<DB>;
