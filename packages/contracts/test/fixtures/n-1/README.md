# N-1 fixtures (ADR-S-T8-14 versioning)

Response bodies exactly as the release BEFORE this one (N-1, the T7 release at tranche base 2bb1c20) sent them. During a rollout the new web bundle may read them from an old server for one deploy,
and the old bundle may read the new server's bodies. `n-1.test.ts` proves, for every file here:

1. the CURRENT schema, read as a client reads it (`.loose()`: unknown keys ignored), still accepts the N-1 body, so a field added since N-1 must be optional until N-1 is gone;
2. the same body plus an unknown key still parses;
3. the client's problem reader keeps an unknown code and ignores unknown keys.

Add a file when a response schema changes; delete it one production deploy after the change shipped (a field is removed one deploy after its last reader).
