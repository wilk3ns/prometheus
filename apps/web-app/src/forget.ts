/**
 * R4c N-T: capabilities a screen holds in module memory (PaymentIntent client secrets, parent pay links, idempotency keys, a held `#t=`
 * token) belong to the session that made them. Each module registers how to drop its own; a sign-out (this tab or another) runs them
 * all, so nothing of one account stays in the heap of a shared device after it signs out.
 *
 * M-B5 H-7: a request in flight at sign-out must not write its answer into the NEXT account's memory (sign-in stays in the tab). Every
 * session has an epoch: `forgetAll` ends it, aborts the requests it started (`sessionSignal`), and a write after an await happens only
 * while `stillCurrent(epoch)` holds for the epoch captured before the request.
 */
const hooks = new Set<() => void>();
let epoch = 0;
let controller = new AbortController();

export function onForget(drop: () => void): void {
  hooks.add(drop);
}

/** The current session epoch: capture it BEFORE a request whose answer goes into module memory. */
export function sessionEpoch(): number {
  return epoch;
}

/** Is the session that captured `seen` still the one in this tab? A `false` answer is dropped, never written. */
export function stillCurrent(seen: number): boolean {
  return seen === epoch;
}

/** Aborted when this session ends: pass it to requests whose answer only this session may see. */
export function sessionSignal(): AbortSignal {
  return controller.signal;
}

export function forgetAll(): void {
  epoch += 1;
  controller.abort();
  controller = new AbortController();
  for (const drop of hooks) drop();
}
