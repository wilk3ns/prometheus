/**
 * A secret that is empty, too short, or a placeholder: the wiring that reads it (and so the boot) refuses it instead of signing or paging with a
 * guessable value. A neutral module: the msg secrets, the ops alert chat and any later reader share it, none imports another's.
 */
export class WeakSecretError extends Error {
  override readonly name = 'WeakSecretError';
  constructor(secret: string, why: string) {
    super(`${secret}: ${why}; regenerate the key`);
  }
}
