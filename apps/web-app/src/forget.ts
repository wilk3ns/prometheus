/**
 * R4c N-T: capabilities a screen holds in module memory (PaymentIntent client secrets, parent pay links, idempotency keys, a held `#t=`
 * token) belong to the session that made them. Each module registers how to drop its own; a sign-out (this tab or another) runs them
 * all, so nothing of one account stays in the heap of a shared device after it signs out.
 */
const hooks = new Set<() => void>();

export function onForget(drop: () => void): void {
  hooks.add(drop);
}

export function forgetAll(): void {
  for (const drop of hooks) drop();
}
