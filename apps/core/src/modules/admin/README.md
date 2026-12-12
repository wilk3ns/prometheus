# admin module (the ops-api's staff plane)

WebAuthn login, step-up, the permission table, the action runner and the route table of the ops-api process. The public core never mounts or imports any
of it (`test/fitness/t6-ops-api-separation.test.ts`).

## The in-transaction step-up assertion (ENG-T6 ADR, corrected wording, architect M-C2 C2 section 1.3)

> **In-transaction step-up assertion (option A).** `ops.assert_step_up_in_tx` proves, inside the database, that in this same transaction the only
> consumption path `ops.consume_webauthn_challenge` consumed an unexpired, never-consumed STEP_UP challenge created for this admin, this action and this
> payload hash. It also proves that this path recorded, write-once, a structurally well-formed WebAuthn assertion bound to that challenge
> (`clientDataJSON` challenge and type, UP+UV flags, monotonic counter) from an unrevoked credential of an ACTIVE admin whose role holds the capability in
> the live `ops.role_permission`. It does **not** prove that the assertion's signature is valid: PostgreSQL cannot verify it, so signature validity is
> trusted to the ops-api process. The control therefore prevents bypassing the runner and replay. Against a compromised ops-api login it is detective
> only, through the retained assertions and their independent re-verification (M-C3). It does not reduce such a login below the `ops_admin`-equivalent
> capability set of ACTIVE admins.

What stays trusted to ops-api (residual **R-STEPUP-1**): that the signature over `authenticatorData || sha256(clientDataJSON)` is valid; the origin and
`rpIdHash`; that the arguments of an `api_*` wrapper equal the signed payload (except `approve_refund_request`, `api_self_approve_manual_refund` and the
role-permission definers, which recompute the payload hash in SQL); the binding between path target and payload (the runner); who may CREATE a challenge.
`t6-mc2a-stepup.it.ts` carries the residual PoC (a structurally valid, unsigned assertion IS consumed, and its row is evidence for the auditor).

## Layout

| Path                                | Role                                                                                                                                                       |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `domain/capabilities.ts`            | The 45-capability catalogue (docs/08 seed, ceilings), the locks L1-L9, `permissionChangeViolations`, `selfApproval`, the boot-check comparison. Pure.      |
| `domain/permissions.ts`             | The route table (v2.4): a row names a CAPABILITY (a step-up row's capability is its action), never a role list; `mayCall` asks the live set of the caller. |
| `app/capability-boot-check.ts`      | The ops-api refuses to start when `ops.role_permission` (kind, default roles, ceiling) differs from the catalogue.                                         |
| `app/action-runner.ts`              | The ONLY way a mutation runs: verify the signature, consume through the definer, the action, the audit row, one transaction.                               |
| `infra/kysely-admin-store.ts`       | `readChallenge` (plain SELECT), `consumeChallenge` (the definer, in a SAVEPOINT, refusals as values), the live session with its capabilities.              |
| `domain/masking.ts`                 | The default face of a student in the 360 view (name, e-mail, phone, birth date). Pure; only a live break-glass grant lifts it (S and O, lock L3).          |
| `app/resolution-ports.ts`           | The M3 ports (grant, 360 read model, document ops, profile, staff message, application actions, dispute unlock) the owning modules implement.              |
| `app/break-glass-service.ts`        | The two break-glass openings, the masked 360 view and the grant-gated document read.                                                                       |
| `app/manual-resolution-services.ts` | The document override, profile correction, staff message and the four application actions: each audited, none holds a table of another module.             |

The role sets are founder-adjustable data. Disclosure levels and row-filter scopes stay fixed per role in code (the founder decides who may call a route, the
code decides what each role sees). No cache: capabilities load with the session row on every request, and the database re-checks the live table at every
consumption, inside every definer and on every flag write.

## Read boundary (reviewer M-5)

The ops-api login keeps SELECT on the raw telemetry views and `fb.ai_feedback_event` (FULL disclosure and the `loop_resolved_*` UPDATE need them), so the k>=5
rule is a naming discipline enforced by `test/fitness/t6-read-boundaries.test.ts`: under `modules/admin/**` only a file named `*-full-reader.ts` may name
`tel.mv_*` or `fb.ai_feedback_event`; a `*-k5-reader.ts` names only `_k5` views.

## Founder controls and the crawler controls (T6 M-C2b, migration 0022)

| Path                             | Role                                                                                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app/role-permission-service.ts` | `GET/PUT/POST role-permissions`: the view (locks, ceiling, routes, disclosure), the preflight (the SAME locks as the definers, so a refused edit stores no challenge) and the error map.                |
| `app/flag-service.ts`            | `PATCH /flags/:flagKey`. The step-up action comes from the PATH (`byParam`, `FLAG_ACTION_BY_KEY`): `crawler.paused` is `CRAWLER_PAUSE_SET`, every other flag `FLAG_SET`. Writes exactly the signed key. |
| `app/wiki-request-service.ts`    | Every `WIKI_*` mutation is a REQUEST in `apps.wiki_curator_request` carrying the signed payload verbatim and its proof (202). The wiki-curator re-verifies it (`apps/wiki-curator/src/inbox`).          |
| `domain/crawler-admin-policy.ts` | The fast 422 of the allow-list host (`validateAllowlistHost`, kernel) and of the seed URLs (https, default port, no userinfo / fragment, ACTIVE allow-listed host, JS_CATALOG ceilings). Pure.          |
| `app/step-up-preflight.ts`       | What `/step-up/options` checks before a challenge exists: flag action vs flag, the permission table, the crawler policy.                                                                                |

`econ.clear_breaker` takes the step-up challenge since 0022 (`C2-M-1`): the in-transaction assertion for `BREAKER_CLEAR` is proved inside the definer, so the runner-only
residual of M-C2a is closed at the database. Its route belongs to the M2/M6 economics endpoints (`CAPABILITIES_WITHOUT_ROUTE_YET`).

## M1, the economics mutations, the Wiki Studio lists and portal health (T6 M-C3 part 3)

| Path                                                         | Role                                                                                                                                                                                                              |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app/inbox-scope.ts`                                         | `INBOX_FAMILY_BY_CATEGORY` (a `Record` over every incident category: a new one does not compile without a family) and `INBOX_FAMILY_BY_ROLE`; `inboxScopeOf(role)` is what every ticket query filters by.         |
| `app/inbox-service.ts`, `infra/kysely-ticket-store.ts`       | `GET /overview`, `GET /discrepancies`, `POST /discrepancies/:ticketId/{claim,resolve,dismiss}`: scope on every statement, one compare-and-swap per transition, a note CODE to close.                              |
| `app/money-ports.ts`                                         | The ports of the economics mutations; the commerce module implements them (`commerce/infra/admin`), admin never imports commerce. `MoneyOpsPorts` is what the composition hands over.                             |
| `app/manual-refund-service.ts`, `app/order-ops-services.ts`  | One service per mutation: manual refund (`selfApproval`), sibling hold, promo mint, order PII redaction, mail resend, settlement resolution. Each maps a refusal to a status and writes ONE zero-PII audit draft. |
| `app/db-refusal.ts`                                          | A database step-up refusal (SQLSTATE 42501 from a definer or a trigger) becomes the runner's `StepUpRefusedError`: the same 403 as every refused step-up, with its security event.                                |
| `http/handler-kit.ts`, `http/routes-{inbox,money,studio}.ts` | `stepUpHandler` (one typed helper for every step-up mutation) and the handlers of the new rows; `successStatus` may be a function of the result (201 for a created refund, 200 for its retry).                    |
| `infra/kysely-studio-reader.ts`                              | The two Wiki Studio lists and the portal health board: reads only, counts and codes.                                                                                                                              |

**Not yet in this module (open after part 3):** the break-glass pipeline (`grant` / `rowPolicy` rows), the M3 manual-resolution routes, the Looking Glass and Observatory readers, and the wiki-curator's application of the Wiki-node kinds is not this module's. Each is listed in `CAPABILITIES_WITHOUT_ROUTE_YET` or in the milestone hand-back; none is stubbed.
