# Prometheus — monorepo (Tranches T1 + T2 + T3 + T4 + T5 M-A + M-B + M-C)

Build spec: vault `engineering/02-active-tranche.md`. T1 = official crawler & snapshot engine; T2 = Knowledge
Wiki wiki-v2.0 (6 layers), cross-family ModelRouter + dual-pass verifier (DBOS WF-03 / WF-19), <350-token Slice
Cards, and the $0 deterministic matcher in `apps/core`.

## Deploy / ops: release order of the document sandbox (T6 M-0)

The sandbox response field `preview_screen` is a STRICT contract field: a core that expects it fails closed on a response without
it. Release the new doc-sandbox image BEFORE core, in the same release (never core first, never a core rollback without the
matching sandbox image). Rebuild the image with `pnpm build` then `docker compose -f deploy/compose/compose.yaml build doc-sandbox`.

## Runbook: point-in-time restore (PITR) and the Valkey blueprint cache (T6 M-B1, TC-MA3B-C1)

Every Valkey blueprint cache key starts `wiki_blueprint:{epoch}:`, where `epoch` is the single row of `ops.instance_epoch` (created by migration
0019, read ONCE at core boot). A database created by running the migrations (a new environment, `pnpm db:reset`) gets a new epoch, so it can never
read another database's cached blueprints. A dump, snapshot or storage-level CLONE and a point-in-time restore carry the epoch row WITH the data, so
the old keys stay addressable. Therefore, after every PITR and after every clone (and before core is started against the restored database or the
clone), rotate the epoch as the migrator role (`UPDATE ops.instance_epoch SET id = gen_random_uuid()`) or flush the cache:

1. start no core replica yet;
2. rotate the epoch (clone) and/or flush the cache: `valkey-cli --scan --pattern 'wiki_blueprint:*' | xargs -r valkey-cli del` (TLS flags as the prod Valkey needs);
3. then start core.

The cache is never authoritative (a hit is re-persisted against the database and dropped on a failed persist), so a missed flush costs a recompile,
not correctness; the step keeps a restored database from serving blueprints compiled against wiki versions that no longer exist in it.

## T6 M-B1 at a glance (counselor, shared claim validator, router hedging, quotas, EU rate card)

- **Migration 0019** (`2026120800019_t6_counselor_rate_card.sql`): `econ.rate_card` rows (valid_from `2026-12-09`) for the SKUs the counselor is priced from
  (`vertex-ai-eu` gemini-2.5-flash-lite / gemini-2.5-flash; `azure-openai-eu` gpt-4.1-mini / gpt-4o-mini, **Data Zone EU** prices), each with its source URL
  and retrieval date in the migration comment, and `ops.instance_epoch` (one row; the Valkey blueprint cache prefix). **An existing dev database needs
  `pnpm db:reset` once** (local profile only); CI databases are fresh. `pnpm db:verify` checks the 8 rate rows, the single epoch and each of the two newest downs.
- **`packages/claim-validator`** (pure): `validateReply(text, { facts, allowHosts, mode })`. WHATWG-`URL` + Punycode allowlist (no userinfo, IP literal or
  non-https; bare domains need a TLD of the pinned IANA snapshot `data/tlds-20261209.txt`, refreshed by hand), `az`/`ru`/`en` money and date entailment against
  the turn's facts, guarantee and credential-solicitation denylist. `INTAKE` mode (facts = EMPTY, never repaired) replaces the T3 `reply-filter.ts` behind
  `ReplyGuardPort`; `COUNSELOR` mode allows ONE repair. The counselor's facts are the TYPED columns of each card's source node, never numbers read out of card text.
- **`ModelRouter.callHedged` / `callLeg`** (`packages/ai/src/hedge.ts`): primary (Vertex EU flash-lite) + a hedge of the OTHER family (Azure OpenAI EU gpt-4.1-mini)
  after 1.5 s or at once on a failure; the first schema-valid answer wins, the loser is aborted and booked `HEDGE_CANCELLED` / `RESERVATION`. Every leg
  reserves its worst case from the rate card inside ONE `econ.call_budget` ($0.003: primary 0.00046 + hedge 0.00202 + repair 0.00051); the repair is dropped first. The
  consumer Gemini API and Pro / Frontier tiers are refused (at registration and at call time). `VirtualClock` + cassette `latency_ms` decide a replay race.
- **`modules/counselor`** + `POST /api/v1/counselor/messages` + the linked Telegram text ingress. Order of the gates: retry replay, human takeover (0 calls),
  6/min burst, asks-for-a-person / third re-ask (P1 `COUNSELOR_ESCALATION`, 0 calls), global COUNSELOR breaker (Red = fallback), per-applicant quota (pre-pay
  15/day and $0.15 lifetime incl. the 180-day tombstone; paid 60/day and $1.00/season, P2 `COUNSELOR_SEASON_CAP_REACHED`), read-only tools (no `applicant_id` in
  any schema; depcruise `counselor-is-read-only` and `t6-counselor-fitness.test.ts`), one hedged call, validator, at most one repair, else the verbatim
  `msg.counselor_fallback`. Cards are read by primary key under `SET LOCAL ROLE wiki_reader`.
- **Provider keys:** replay needs none. In `AI_MODE=live` a placeholder `openai_api_key` / `gemini_api_key` fails the boot (`PlaceholderApiKeyError`).
- **Evals:** `pnpm test` runs `counselor-toolborne.test.ts` (81 counselor + 24 intake adversarial cases through the full pipeline: 0 leaks, <= $0.003/turn; this
  proves the deterministic validator, not a live model, which T8 measures) and, with the stack, `pnpm test:golden` runs `counselor.waived_translation`.
  `PROMETHEUS_VAULT_DIR=/abs/vault pnpm smoke:t6` now includes `s5` (counselor Q&A, injection block, takeover short-circuit) and `s6` (T6 M-B2: feedback + telemetry + PTN + opt-out).

## T6 M-C1 at a glance (ops-api process, WebAuthn, 5-role permission table, admin audit, enrollment CLI; no migration)

- **A second process.** `apps/core/src/ops-server.ts` (`pnpm --filter @prometheus/core build && pnpm --filter @prometheus/core start:ops`, port `OPS_API_HTTP_PORT` = 8788) serves `/healthz` and the admin routes of `ADMIN_ROUTES` ONLY. The public core mounts none (`profile-gate.it.ts` and `fitness/t6-ops-api-separation.test.ts`). It connects as its OWN login `ops_api_server` (created by `pnpm db:dev-roles`: `ops_api` ONLY since migration 0034 (it no longer inherits `app_core`), NO `ops_admin`; `connectAsOpsApi` verifies it) through `OPS_API_SERVER_DATABASE_URL`. Config: `loadOpsApiConfig` (`PUBLIC_BASE_DOMAIN` gives rpId `ops.<domain>`, origin `https://ops.<domain>`, override `OPS_ORIGIN`). New local secrets (`pnpm secrets:init-local`): `ops_session_es256_private_jwk` (the `aud = 'ops'` session key, never the student key), `ops_audit_ip_hmac_key`. Only the local profile is runnable before T8.
- **One permission table.** `modules/admin/domain/permissions.ts` `ADMIN_ROUTES`: id, method, path, access (PUBLIC ceremony | SESSION), roles, mutation (audited), stepUp (action type + the payload field that must equal the path parameter). It drives the route registration and the role gate (`registerAdminRoutes` refuses a row without a handler and a handler without a row), the step-up requirement, and the generated `Route x 5-Role` integration test (`apps/core/test/t6-mc1-ops-api.it.ts`: one probe per row, a missing probe fails). **M-C2 appends its M1-M8 rows here and a probe per row; nothing else lists routes.**
- **Auth.** Usernameless WebAuthn login (`POST /api/v1/admin/auth/login/{options,verify}`; UV required; ES256) opens an 8 h session (`aud = 'ops'`, `amr = ['webauthn']`, the jti hash in `ops.admin_session`); the role, the admin status and the revocation are read from the live rows on every request. The counter moves only through the migrator-owned `ops.fn_advance_credential_counter`; credentials are read-only to the runtime logins.
- **Step-up** (`POST /api/v1/admin/step-up/options {action_type, payload}`, then the mutation with `{payload, assertion}`): 120 s, single use, bound to `sha256(canonical_json(payload))`, the action type and the admin; verified, executed and audited in ONE transaction (`AdminActionRunner`), so a failed action burns nothing. First step-up action: `PUT /api/v1/admin/applicants/:applicantId/takeover` (`HUMAN_TAKEOVER`, the human-takeover flag the counselor reads).
- **Audit.** `ops.admin_audit_log` (append-only by trigger): who (admin id, role), action, target, flat-enum before/after, scrubbed reason, step-up challenge hash, keyed IP hash. `cleanAudit` refuses personal data (`AuditPiiError` rolls the mutation back).
- **Enrollment CLI** (repo tooling, runs as the migrator; `OPS_ADMIN_DATABASE_URL` = `migrator_local`): `pnpm --filter @prometheus/core ops:admin create --email <e> --name <n> --role <ROLE>` / `enroll-start --email <e> --out state.json` / `enroll-finish --state state.json --response response.json` / `suspend --email <e>` / `revoke-credential --credential-id <b64url>`. In T6 the registration response comes from the software authenticator (`SoftAuthenticator`, `infra-adapters/local`); T7 brings the enrollment page.
- **Vendor.** `@simplewebauthn/server` 13.3.3 (exact pin; 14.x exists, the ruling is 13.x), confined to `packages/infra-adapters/webauthn` behind `WebAuthnVerifierPort`.
- **Verify:** `pnpm test`, `pnpm exec vitest run --project it apps/core/test/t6-mc1-ops-api.it.ts`, `pnpm smoke:t6` (stage `s7`: enroll with the soft authenticator, login, step-up takeover, replay refused, logout).

## T6 M-B2 at a glance (feedback engine `fb`, telemetry engine `tel`; no migration: `0017` already holds the schemas)

- **`modules/fb`** (`/api/v1/feedback/*`): the server signs a `_feedback_prompt` (HMAC-SHA256 token, 30 min, bound to ONE applicant, subject and surface; key `feedback_prompt_hmac_key`)
  only when the sacred paths allow it (deadline < 72 h, never paid, Scenario A / refund, Day-0 REJECTED, an error screen) and the anti-fatigue rules allow it (1 per session, 2 per rolling 7 days,
  14 days per surface, dismiss back-off 7 d -> 30 d -> season). `POST /feedback` takes the answer once (the first answer stands, rows are insert-only under the `app_core` grants), the comment AND the route are
  scrubbed (kernel `redactSensitiveText`: card, CVV, JWT, `/p/*`, password, MRZ, IBAN, FIN, passport, e-mail, phone; separators `/ _ , .` and middle dots, digits of any script and Cyrillic look-alike letters are read as their ASCII forms)
  and the comment is cut to 350 characters BEFORE the database. Every IDOR (foreign prompt, foreign id,
  unowned subject) is the same 404. The parent has no session: `POST /feedback/parent/start` (pay-link token in the body, order must be PAID by the parent) sets the `pm_pfb` cookie
  (`HttpOnly; Secure; SameSite=Strict`, 15 min, stored as a hash; at most 5 tokens per paid link, 429 after that; the hourly `fb` upkeep deletes tokens expired more than a day ago), `POST /feedback/parent` spends it once (`410 LINK_GONE` on a replay).
  The dismiss ladder (7 d, 30 d, the season) is idempotent (a replayed token never climbs it), an answer does not reset it, a new season does; a suppression gives the session's one slot back. The CB-04 household bridge (`phone_hmac`, `card_fingerprint_hmac`) is
  copied from the applicant's own `commerce.fraud_identity_signal` at insert. FIN-FB-01: no model call exists in the module (and `chk_outbox_feedback_free` backs it in the database).
- **`modules/tel`** (`POST /api/v1/telemetry/events`, `POST /api/v1/telemetry/parent-session`; the `analytics_opt_out` switch `PATCH /api/v1/me/privacy` is identity's, `tel` only reads it): > 16 KB is 413, > 20 events, more than 16 props or 1 KB of them,
  a client-claimed `SERVER_AUTHORITATIVE`, a server-only event name, free text or PII (`assertZeroPiiOrSecrets`, the same detector as the feedback scrubber) is 400; paths go through `normalizeRoutePath` (`/p/[REDACTED]`, ids). Accepted events are appended to
  the Valkey stream `telemetry:ingest` (`MAXLEN 50000`); a 3 s drain (`CORE_TELEMETRY_DRAIN_INTERVAL_MS`, `0` disables) writes them as `telemetry_writer` through the LOGIN role `tel_ingest_login`
  (`SET LOCAL ROLE`, INSERT only, `ON CONFLICT DO NOTHING`, connected lazily: a missing role degrades the drain, never the boot; run `pnpm db:dev-roles`). An opted-out applicant, a `Sec-GPC: 1` visitor and a dead
  parent nonce (`x-ptn`: opaque, bound to ONE pay link, live while the order is `PENDING_PARENT` and that link is ACTIVE and unexpired, judged on every use; it never outlives min(24 h, the link)) are dropped with the same 204. A counselor request
  that carries `Sec-GPC: 1` records no server event either. The drain validates every stream entry (an invalid one is dropped and counted), drops the entries of an applicant who was erased while they queued (U-2) and logs a P2 when the oldest entry is older than 60 s. `x-analytics-session` on a sign-in stitches the pre-auth session
  (`tel.fn_stitch_session_applicant`, refused for an opted-out applicant). The 60 s sweep runs the upkeep (partitions ahead, 90 d / 180 d purge, `REFRESH ... CONCURRENTLY` every 5 min).
- **Counselor wiring:** the web answer carries `_feedback_prompt` only for a `PASSED` / `REPAIRED` model answer (never HUMAN_ESCALATED, FALLBACK_SAFE, BLOCKED); every turn emits a SERVER_AUTHORITATIVE
  `counselor_turn` / `counselor_short_circuit` / `counselor_throttled` event with enum properties only.
- **New secrets** (`pnpm secrets:init-local`): `feedback_prompt_hmac_key`, `tel_ingest_login_db_password` (the dev default `db:dev-roles` also uses).
- **Tests:** `pnpm test` (`t6-fb-domain`, `t6-tel-domain`, kernel `pii`), `pnpm test:it` (`t6-mb2.it.ts`: real Postgres / Valkey / HTTP), `pnpm smoke:t6` stage `s6`.

## T6 M-C2a at a glance (migration 0020: step-up wrappers, U-2 gate, watermark, k5 views)

- **Run once after pulling M-C2a:** `pnpm db:reset` (local profile), then `pnpm db:dev-roles` (it retires the interim `ops_api_login` role and its dev password; the ops-api login is `ops_api_server`). Verify with `pnpm db:verify` (now also asserts (j) `ops_api` can EXECUTE each `api_*` wrapper and none of the four underlying `ops_admin` functions, only the migrator can EXECUTE `ops.assert_step_up_in_tx`, and (k) no LOGIN role but `ops_local` holds `ops_admin`).
- **Migration 0020 is frozen** (cycle 2 adds 0021, never an edit). It holds: `ops.assert_step_up_in_tx` and the wrappers `identity.api_correct_applicant_profile`, `compliance.api_redact_order_pii`, `commerce.api_enqueue_mail`, `commerce.api_resolve_obligation`; the drop of `commerce.approve_refund_request_cli`; `tel.fn_lock_live_applicants` (SECURITY DEFINER, `FOR KEY SHARE`, the drain's erasure gate) and a key-share lock in `tel.fn_stitch_session_applicant`; `fb.fn_redact_comment`; `ops.sweep_watermark`; `vault.prior_degree_facts_v`; the k5 views `tel.v_*_k5` and `fb.v_feedback_daily_k5`.
- **Step-up catalogue** (`packages/contracts/src/admin-actions.ts`, `STEP_UP_ACTIONS`): the ONE role set and strict payload schema of every step-up action; the route table, `/step-up/options` (payload validated BEFORE a challenge is stored, 422) and the curator read it. `payloadSha256`, `challengeSha256`, `clientChallengeOf` live in `@prometheus/kernel`.
- **Route table v2** (`modules/admin/domain/permissions.ts`): `access` (`PUBLIC | SESSION | DENY_ALL`), `kind` (`CEREMONY | READ | MUTATION`), `stepUp` with `targets`, `readAudit`, `disclosure`, `grant`, `rowPolicy`. The registration owns the runner: a MUTATION handler only supplies `work`; the registration verifies the step-up, opens the transaction, passes the `StepUpProof` and writes the audit row (`modules/admin/http/**` may not import `@prometheus/db`: depcruise `admin-http-never-db`).
- **Ops-api hardening:** refused logins / step-ups and throttled mutations are zero-PII security events (a kind and a reason enum, one log line); a per-admin mutation throttle (30 per minute); the client address is the RIGHTMOST entry of `CLIENT_IP_HEADER`, which is REQUIRED when `INFRA_PROFILE=azure` (the ops-api refuses to boot without it); spent WebAuthn challenges are purged by a periodic job (a consumed challenge lives 30 days), not by an anonymous request.
- **Provisioning:** `pnpm --filter @prometheus/core ops:admin create|enroll-finish|suspend|revoke-credential ... --reason "<why, 3-500 chars>"` is required and writes one `ops.admin_audit_log` row per action (role `PROVISIONING_CLI`).
- **Carries closed:** the retention recompute sweep walks from the persisted watermark (`ops.sweep_watermark`) and a stale success raises `P2 SWEEP_STALE:{key}`; the requirement registry is the leaf module `modules/requirements`; the translation waiver is re-evaluated when a diploma is purged and its apply path has the pre-submission status filter.

## T6 M-C2a cycle 2 at a glance (migration 0021: founder-adjustable permissions, the one consume path, hardening)

- **Run once after pulling cycle 2:** `pnpm db:reset` (local profile), then `pnpm db:dev-roles`. `pnpm db:verify` also asserts (l) `ops_api` holds no INSERT/UPDATE/DELETE on any `wiki.*` relation, (m) nobody but the migrator can UPDATE `ops.admin_webauthn_challenge` and the only `ops` function `ops_api` may EXECUTE that sets `consumed_at` is `ops.consume_webauthn_challenge`, (n) nobody but the owner writes `ops.admin_webauthn_assertion`, (o) `app_core` cannot INSERT into `ops.sweep_watermark`, and that the 0021 down restores the schema of 0020 byte for byte.
- **Migration 0021 freezes at the reviewer's APPROVE of cycle 2** (0001-0020 are frozen; the crawler admin DDL is 0022, M-C2b). It holds: `ops.role_permission` (45 capabilities, ceilings, the locks L1-L9 as CHECKs) with its append-only history and the SUPER_ADMIN-only definers `ops.api_set_role_permission` / `api_reset_role_permissions`; `ops.role_may`; the live-capability check inside `ops.assert_step_up_in_tx`; the challenge plane (`ops.guard_webauthn_challenge`, the write-once `ops.admin_webauthn_assertion`, the ONE consume definer `ops.consume_webauthn_challenge`; `ops_api` lost `UPDATE(consumed_at)` and EXECUTE on `fn_advance_credential_counter`); grants bound to an in-transaction step-up (`break_glass_grant`, `sibling_card_override`); the application clock trigger; `ops_api` SELECT on the Wiki tables; the vault fact views `document_checklist_facts_v` / `document_issue_facts_v`; `commerce.refund_approve_core` (approval = the LIVE `REFUND_APPROVE` capability and the cap) and `api_self_approve_manual_refund`; the per-flag step-up trigger on `ops.system_feature_flag`; `api_resolve_obligation` narrowed (CAS, preconditions, NOT NULL arguments); `ops.sweep_watermark` as a resumable keyset (cursor, pass start, convergence alarm, seeded row, no INSERT for `app_core`); k5 secondary suppression and the 90-day feedback window. The ADR wording is in the 0021 header and `modules/admin/README.md`.
- **Who may do what is data, not code.** `FINANCE_ANALYST` is read-only for refunds by default; `SETTLEMENT_RESOLVE` and `REFUND_APPROVE` start as SUPER_ADMIN + OPS_MANAGER. The founder changes a role set inside its ceiling in `ops.role_permission` (routes arrive in M-C2b); a refused edit (a lock) never stores a challenge. The catalogue in `modules/admin/domain/capabilities.ts` is the code's copy of the seed: the ops-api refuses to boot when the database differs.
- **Test fixtures:** a pre-consumed or backdated challenge row, or a backdated sweep row, can only be written as the migrator: `test/support/migrator-sql.ts` (`asMigrator`); step-ups that go through the real definer: `test/support/step-up-it.ts` (`storeStepUp`, `consumeIn`, `inStepUpTx`, `setRolePermission`).
- **Tests:** `t6-mc2a-stepup` (the challenge plane, R-STEPUP-1 PoC), `t6-mc2a-wrappers` (M-2 matrix, H-1 gate with two failing controls), `t6-mc2a-rbac` (seed equality, the lock matrix, founder grant, flags, F-B, F-C, privilege probe, hash agreement, export-raw), `t6-mc2a-sweep` (M-4), `t6-mc2a-k5` (M-5), `t6-mc2a-down` (down guards and snapshots on a scratch database), fitness `t6-read-boundaries`.

## T6 M-C3 part 4a at a glance (M3: the student 360, break-glass, manual resolution; migration 0024)

- **Run once after pulling part 4a:** `pnpm db:migrate` (0024 is additive; 0001-0023 stay frozen). 0024 adds two objects and no table: `vault.api_override_document` (a step-up definer for the manual document override, EXECUTE for `ops_api` only) and the trigger `msg.guard_human_message` (a staff reply exists only inside an active human takeover). `pnpm db:verify` asserts both; the 0024 down restores 0023 byte for byte and refuses while an overridden document or a staff message exists (`CHECK_0024_QUERIES`).
- **Routes (`domain/permissions.ts`, 11 rows):** `GET /applicants/:applicantId/360` (masked by default; a live break-glass grant of THIS admin on THIS applicant lifts the mask, SUPER_ADMIN and OPS_MANAGER only; every view is an audited read), `POST /applicants/:applicantId/pii-reveal` (`BREAK_GLASS_APPLICANT_PII`, a 300 s grant), `POST|GET /documents/:docId/break-glass` (`BREAK_GLASS_DOCUMENT` / a REQUIRED grant: 403 `BREAK_GLASS_REQUIRED` without a live one, the read link never outlives the grant), `POST /documents/:docId/override` (`DOC_OVERRIDE`), `POST /applicants/:applicantId/profile-correction` (`PROFILE_CORRECTION`), `POST /applicants/:applicantId/messages`, `POST /applications/:applicationId/{resolve-ops-review,unlock-dispute-swap,mark-submitted}` and `/checklist/:itemId/waive` (`APPLICATION_OPS_WORK`, S and O).
- **Row policy and grant are table facts.** `grant: { kind, mode: 'UNMASKS' | 'REQUIRED' }` and `rowPolicy: 'ART9_MEDICAL_SUPER_OPS'` are evaluated by the registration inside the request's own transaction (`http/admin-route-table.ts`): a health (Art. 9) document is decided by the requirement REGISTRY (`handlingOf` on its slot's code), and any role but SUPER_ADMIN / OPS_MANAGER gets 403 `ART9_MEDICAL_LOCK` and one `BREAK_GLASS_ART9_DENIED` event (the A-9 counter of part 2).
- **Who owns what.** The admin module owns the grant, the masking (`domain/masking.ts`, pure) and the 360 read model; the owning modules implement the ports (`admin/app/resolution-ports.ts`) inside the admin transaction: vault (`infra/admin/document-admin.ts`: Art. 9 classification, the override and the SAME `linkValidatedDocumentIn` the pipeline's `link` uses), identity (profile correction through the 0020 definer), msg (`infra/kysely-human-message.ts`), apps (`infra/admin/application-ops.ts`; the student route's `markSubmittedIn` is shared), commerce (`infra/admin/dispute-unlock.ts`: clears the chargeback marker of a `won` dispute under L0 -> L1 -> L2). `composeResolutionOps` (`composition/ops-api.ts`) wires them; the ops-api now reads the `compliance_digest_key` secret (the WORM attestation of an operator's `mark-submitted`). Part 4b: it also reads `msg_recipient_hmac_key` (the keyed recipient identifier of the Telegram push a staff message queues; T8 Key Vault must grant it to the ops-api), builds the M7 / M8 readers (`composeIntelligence`), and `smoke:t6` stage s9 drives M3, M7 and M8 over five real passkeys.
- **Not built, by design:** a RETRY of `OPS_REVIEW_REQ` (no path in the ops-api: see the hand-back's UPSTREAM flag); a download link where no read-only store user is configured (dev-test without `S3_OPS_READ_USER`, and azure until P16: the break-glass document view answers `download_url: null`; see "T8 P8b").
- **Tests:** `t6-mc3-p4-breakglass.it.ts` (incl. RBAC IT 8 route half), `t6-mc3-p4-resolution.it.ts`, `t6-mc3-p4-applications.it.ts`, `t6-mc3-p4-grants.it.ts`, `t6-mc3-p4-down.it.ts`, `t6-mc3-p4-m3.test.ts`; the Route x 5-Role matrix carries a probe per new row. Every step-up route has its tampered-payload control.

## T6 M-C3 part 3 at a glance (M1 inbox, the economics mutations, the Wiki Studio lists, portal health; NO migration)

- **No migration in part 3 (0024 was not needed).** `test/t6-mc3-p3-grants.it.ts` proves on the real catalog that every statement the new adapters run as `ops_api_server` is within the grants it already holds (tickets: the six transition columns; the refund request's six INSERT columns; the sibling override INSERT whose trigger proves the step-up; the credit definers; the promo table; the `api_*` wrappers and NOT the `ops_admin` functions behind them). Part 4 found a real gap (a document-override definer and the staff-message guard) and added 0024.
- **M1 (`app/inbox-service.ts`, `infra/kysely-ticket-store.ts`):** `GET /api/v1/admin/overview`, `GET /discrepancies`, `POST /discrepancies/:ticketId/{claim,resolve,dismiss}`. The caller's role decides the SCOPE (`app/inbox-scope.ts`: every incident category has one family; `INBOX_FAMILY_BY_ROLE`: S and O all, STUDENT_SUPPORT STUDENT + DOCUMENT, WIKI_EDITOR WIKI with the applicant and application projected away, FINANCE_ANALYST none); a ticket outside it is a 404, exactly like a ghost id. A transition is ONE compare-and-swap statement (a double claim is a 409); a resolution or a dismissal takes a note CODE (`^[A-Z][A-Z0-9_]{2,63}$`), never a sentence, and only the assignee (or anyone, while unassigned) can close.
- **Economics mutations (every one a step-up bound to its target, `domain/permissions.ts` v2.5):** `POST /orders/:orderId/refund` (`MANUAL_REFUND_REQUEST`), `/orders/:orderId/resolve-sibling-hold` (`SIBLING_CARD_OVERRIDE`), `/orders/:orderId/pii-redact` (`ORDER_PII_REDACT`), `/promos` (`PROMO_MINT`), `/settlement-obligations/:obligationId/mail-resend` (`OPS_MAIL_RESEND`) and `/settlement-obligations/:obligationId/resolve` (`SETTLEMENT_RESOLVE`). The admin module declares the ports (`app/money-ports.ts`); the commerce module implements them (`commerce/infra/admin/*`), takes the commerce lock hierarchy (L0 -> L1 -> L2) INSIDE the admin transaction and calls the 0020 / 0021 definers. `composeMoneyOps` (`composition/ops-api.ts`) wires them for the process and for the ITs.
- **A manual refund is its own approval within the creator's authority** (founder 2026-12-10, bounded by docs/08 L57): the request id is chosen by the client (it is part of the signed payload and the idempotency key), the order is locked, the `OPS_MANUAL` request and its one `AWAITING_APPROVAL` leg are written, and `selfApproval` (SUPER_ADMIN always; another role only with `REFUND_APPROVE` AND the amount within its cap) decides whether `commerce.api_self_approve_manual_refund` releases the leg in the same transaction; otherwise the request queues with its P1 ticket. 201 for a created request, 200 for a retry of the same id, 409 `DUPLICATE_REQUEST` for the same id with another order or amount. [ASSUMPTION] the five reason codes (`MANUAL_REFUND_REASON_CODES`) are the architect's interim set; finance owns the list (U-7).
- **Sibling hold:** the override row is the database's gate (its trigger proves the step-up and refuses the THIRD distinct passport on one card in a season, serialised by an advisory lock); the held reward becomes AVAILABLE with its expiry timer. The ledger justification is a fixed phrase, never the staff's reason. **Promo mint:** the discount is not a field (the column pins EUR 20, U-6 interim); a `PRM-` code is refused.
- **Settlement resolution as a route** (`commerce/infra/admin/settlement-admin.ts`): the CLI's flow inside the admin transaction (snapshot, vendor facts BEFORE any lock, the pure rules of `domain/resolution.ts`, L0 -> L1 -> L2, `commerce.api_resolve_obligation`, then `settleEffectsIn`, which the CLI store now shares). The ops-api process reads NEITHER `stripe_secret_key` NOR `stripe_webhook_secret` (cycle 1, H-2): its vendor face is `PaymentReadPort` (`listDisputes`, `listRefunds`) over `StripeReadPayments` and the restricted key `stripe_ops_read_key` (`rk_`; local placeholder from `pnpm secrets:init-local`; absent in prod until T8 creates it, and then CLAIM / SETTLE answer 503 `VENDOR_FACTS_UNAVAILABLE` and the `ops_admin` CLI stays the path). The vendor facts are read BEFORE the admin transaction (`gather` hook of the route table), never inside it (cycle 1, M-5).
- **M4/M5 reads:** `GET /wiki/quarantines` (the nodes whose latest revision is a quarantine), `GET /wiki/schema-proposals` (the evidence COUNT, never the quotes), `GET /portals/health` (counts per portal type). No audit row: nothing of a student is read.
- **Carry (dbos-pii-canary):** the canary scanner matched a digit-only needle (the MRZ form `310417` of the passport validity date) as a substring, so an epoch-millisecond timestamp or a UUID that merely contained those digits was reported as a leak. A digit-only needle is now matched as a WHOLE number (not inside a longer run of digits, one trailing check digit allowed, not inside a UUID or a digest); every other needle keeps the plain substring match. `dbos-pii-canary.it.ts` holds the failing control (the old rule finds all three noise rows) and the real leak forms that must still be found.
- **Tests:** `t6-mc3-p3-inbox.it.ts`, `t6-mc3-p3-money.it.ts`, `t6-mc3-p3-settle-sibling.it.ts`, `t6-mc3-p3-studio.it.ts`, `t6-mc3-p3-grants.it.ts`, `t6-mc3-p3-scopes.test.ts`, `t6-mc3-p3-contracts.test.ts`; the Route x 5-Role matrix (`t6-mc1-ops-api.it.ts`) carries a probe per new row. Every step-up route has a TAMPERED-PAYLOAD control (signed for one thing, sent as another: 403, no row, the challenge unconsumed). The refund tables are append-only and a test never loosens them: the files retire only the armed drive timers and the open approval tickets (`support/money-fixtures.ts`).

## T6 M-C3 fix cycle 1 at a glance (migrations 0023 / 0024 EDITED in place, both still unapproved)

- **Re-run once:** `pnpm db:migrate` on a fresh database (0023 / 0024 changed; 0001-0022 stay frozen). `pnpm db:verify` asserts the new objects and that no ops-api login holds `SET` on `app_core` / `ops_api`.
- **F1 promo mint:** `commerce.api_mint_promo` (step-up in the transaction); a BEFORE INSERT guard on `commerce.promo_code` refuses an `IELTS_PARTNER` / `AMBASSADOR` row from any writer but the migrator (the definer), and a BEFORE UPDATE / DELETE guard refuses an ops-api session any rewrite (`ops_api_server` still inherits the table grant: the trigger is the fence until the T8 role split). A fixture that needs a partner code writes it with `asMigrator`.
- **F2 observatory:** `waterfall` is the nine-step drop-off over the funnel cells (`tel/domain/funnel-steps.ts`), `killers` the top six step transitions by actors lost (`admin/domain/observatory.ts`, from exposed cells only, `partial` when a cell was suppressed), no money, `OBS_CORE_DISCLOSURE`. **docs/12 names no `event_name` for any of the nine steps, so every `eventName` is `null` (reported as `unmapped_steps`) until the owner supplies the mapping.** Cohorts and hook-to-revenue (Zone 4, Phase 1.5) have no reader; their `tel.mv_*` views stay.
- **H-1 scopes (`admin/domain/scopes.ts`):** `AUDIT_LOG_BY_ROLE` is an `action = ANY(...)` predicate inside the SQL (Finance: the five money actions; W and SS: nothing), `TELEMETRY_BY_ROLE` a response projection (Wiki editor: Wiki subsystems and CB-04, no USD; Student Support: GREEN / DEGRADED / DOWN only).
- **M-1** the 0023 verdict guard also keys on `session_user`. **M-6** `settlement_obligation.swap_unlocked_at` is the dispute-swap unlock marker; `chargeback_activated_at` (CB-06) is never rewritten. **M-8** an unclassified requirement code is Art. 9 locked (fail closed). **L-4** a repeated escalation is audited `LOOKING_GLASS_ESCALATE_REPLAY`. **CB-04** counts Scenario A per EVENT (distinct order items; architect ruling), field `scenarioAEvents30d`.

## T6 M-C3 part 2 at a glance (scheduled jobs; migration 0023)

- **Run once after pulling part 2:** `pnpm db:migrate` (0023 is additive; 0001-0022 stay frozen). `pnpm db:verify` also asserts that nobody can UPDATE / DELETE / TRUNCATE `ops.webauthn_assertion_verdict`, that its three guard triggers exist, and that `app_core` reads the stored assertions and only the key columns of `ops.admin_credential`; the 0023 down restores 0022 byte for byte and refuses while a verdict exists (`CHECK_0023_QUERIES`).
- **Where the "5 minute scheduled" jobs run.** This codebase's scheduler is the core's 60 s sweep (isolated jobs, each reported on its own); a slower job is claimed cluster-wide first in `ops.core_job_claim` (`JobClaimPort`, migration 0046), like the `tel` upkeep. `breakers` (WF-15) and `assertionAudit` are two more of those jobs (`composition/scheduled-jobs.ts`, `bootstrap.ts`), run as `app_core`. DBOS stays the home of the long workflows; a stateless evaluator over the database needs no workflow history.
- **WF-15** (`modules/econ`): `domain/breakers.ts` is pure (CB-01 .. CB-06: thresholds, minimum samples, Yellow / Red, tripped flags; integer arithmetic, no float comparison at an edge), `app/wf15.ts` runs the pass (page when a state gets WORSE, file the CB-04 quarantines, then `econ.record_breaker_evaluation`, which keeps RED sticky and trips only its own flags), `infra/kysely-breaker-inputs.ts` reads the measured rows. The page is raised BEFORE the record (both idempotent), so a crash repeats a ticket and never loses one. One breaker's failure is a P1 `WF15_BREAKER_FAILED` and gives the claim back. **CB-04** is evaluated per program-season spec (the unit a Wiki node is quarantined by): a refund rate needs 30 items on the spec, Scenario A is counted per distinct household; RED files ONE `QUARANTINE_URGENT` curator request (`source = CB04_BREAKER`, dedupe key `cb04:<layer>:<node_key>:<season>`) and ONE P0 `WIKI_DISCREPANCY_LOCK`, in one transaction. **CB-03** reads `econ.channel_spend_daily`, which has no spend-entry route yet: it stays GREEN until rows exist. **CB-05** needs `BREAKER_UAH_PER_EUR` (no default) for its UA line; without it the line reports `ua_fx_configured: false` and never trips.
- **The step-up proof auditor** (`modules/ops/app/assertion-auditor.ts`, R-STEPUP-1): re-verifies every stored `ops.admin_webauthn_assertion` against the stored public key, the relying party and the origin (`OPS_ORIGIN`, default `https://ops.<PUBLIC_BASE_DOMAIN>`), as `app_core` in the public core. A signature that does not hold is a P0 `STEP_UP_ASSERTION_INVALID` and a `FAIL` row in the append-only `ops.webauthn_assertion_verdict`. The verdict trigger refuses a session that holds the `ops_api` role: the ops-api login inherits `app_core` and must not pre-write a PASS for its own forgery. It lives in `ops`, not `admin`, because the privilege wall (fitness `t6-ops-api-separation`) forbids the public core from reaching admin code.
- **Refusal counters** (A-9 / L-5): `RefusalCounters` wraps the ops-api's security-event sink; `RAW_EXPORT_REFUSED`, `STEP_UP_DB_TS_DISAGREE`, `LOGIN_REFUSED` and `BREAK_GLASS_ART9_DENIED` (the slot exists, the break-glass pipeline of part 4 emits it) are counted per kind in ten minutes, and the 21st opens ONE P2 `ADMIN_REFUSAL_SPIKE` ticket (kind, count, window; no reason, address or admin). `LOGIN_REFUSED` is logged at P3.
- **Reads (ops-api):** `GET /api/v1/admin/breakers`, `/telemetry/ai`, `/payouts`, `/audit-log` (capabilities `TELEMETRY_READ`, `TELEMETRY_READ`, `REFUND_LEDGER_READ`, `AUDIT_LOG_READ`); none returns a student or an address hash.
- **Price campaigns (T8 P10, migration 0037):** `GET /api/v1/admin/pricing/campaigns`, `POST .../campaigns/validate`, `.../proposals`, `.../:id/withdraw`, and the WebAuthn step-up decisions `.../:id/{reject,approve,cancel,end}` (FINANCE proposes, SUPER_ADMIN decides). The margin proof runs again under the price-decision lock on propose and approve, for campaigns and price lists. A payment that lands after its campaign ended is refunded. `pnpm db:verify` also refuses an oversold campaign (`CAMPAIGN_OVERSOLD`). The 0037 rollback is refused while back-office campaign state exists.
- **Experiment guard (T8 P13, migration 0039):** WF-15 halts a RUNNING experiment on a sample-ratio, abandonment or breaker signal (`HALTED`, one P1 ticket); a halted experiment cannot be edited (409 `EXPERIMENT_HALTED`).
- **Under-18 correction and retry-now (T8 P13, migration 0040):** an ops profile correction that makes a student a minor closes the open orders without a guardian, extends the checklists and blocks quotes until `POST /api/v1/me/minor-notice/ack`. `POST /api/v1/admin/settlement-obligations/:id/retry-now` (step-up `SETTLEMENT_RESOLVE`, a ticket) makes an obligation in backoff due now; the core's settlement driver picks it up on its next tick.
- **Support's orders read (T8 P13):** `GET /api/v1/admin/applicants/:applicantId/orders` (`APPLICANT_360_READ`), audited on every read.
- **Curator carries:** a baseline build (WF-19) now writes `wiki.crawl_run.cost_usd_micros` (the sum of its targets' extraction calls, also when the build was halted); `apps/wiki-curator/test/serve-requests-sigterm.it.ts` sends a REAL SIGTERM to the real `serve-requests` process (POSIX only: it is skipped on a Windows host); `t6-msg-secrets.test.ts` carries a probe over 500 fresh secret sets.
- **Tests:** `t6-mc3-breakers.test.ts` (the breaker table, one row per edge, and the WF-15 pass), `t6-mc3-assertion-auditor.test.ts` / `.it.ts` (R-STEPUP-1 PoC -> FAIL + P0, the honest control PASS, append-only, the pre-write control), `t6-mc3-wf15.it.ts` (input queries over the real tables, CB-04 through the inbox with its random-key control, sticky RED), `t6-mc3-economics-reads.it.ts`, `t6-mc3-refusal-spike.it.ts`, `t6-mc3-down.it.ts`.

## T6 M-C3 part 1 at a glance (test infrastructure and hygiene; no migration)

- **Integration SQL is a direct connection.** `adminSql` / `adminSqlOn(database, sql)` (`packages/db/test/admin-sql.ts`, exported by `@prometheus/db/testing`) keep their synchronous shape but run over a `pg` connection owned by a worker thread (`admin-sql-worker.mjs`), not a `docker compose exec psql` per call (~2.5 s each). Output matches `psql -At` (command tags are not printed); session state does not leak between calls. Credentials: the compose test env (`PG_ADMIN_USER` / `PG_ADMIN_PASSWORD`) or one `IT_SUPERUSER_DATABASE_URL` (its database part is replaced). Fail-closed: refused when `NODE_ENV=production`, for a non-local host, and for a database that is not `*_it`. Only the migration down / rollback ITs (`t6-mc2a-down`, `t6-mc2b-down`, `rollback-preflight`) still use `compose exec`; the fitness test `apps/core/test/fitness/it-superuser-sql.test.ts` fails on any other test that does.
- **Wall-clock assertions run only under `PERF_GATE=1`.** A default `pnpm test:it` asserts behaviour. `PERF_GATE=1 pnpm exec vitest run --project it apps/core/test/t5-wf02.it.ts` first runs the quiet-host precheck (`apps/core/test/support/perf-gate.ts`: CPU samples within 1.35x of each other, database round trip p95 <= 15 ms) and, on a noisy host, stops with `PERF_INCONCLUSIVE` instead of measuring; on a quiet host the WF-02 38 ms / 50 ms bounds are asserted. Add any new latency bound behind the same gate.
- **CI:** `.github/workflows/ci.yml`. Every push / pull request: typecheck, build, ESLint, dependency-cruiser, fitness scans, Prettier, `psl:verify`, unit tests, and `copy:check` where `vars.PROMETHEUS_VAULT_DIR` names a vault checkout (skipped, never "passed", otherwise). The integration suite is a manual job (`workflow_dispatch` with `integration: true`; optional `perf_gate`). No secrets, no live vendor (`AI_MODE=replay`).
- **`PUBLIC_BASE_DOMAIN` has a default for `INFRA_PROFILE=local` only** (`packages/config/src/public-base-domain.ts`): core, the ops-api, the ops CLI and the wiki-curator refuse to boot without it anywhere else.
- **chain-verify reads one snapshot** (`KyselyComplianceStore.loadChain`: head and rows in one REPEATABLE READ, READ ONLY transaction); `t6-mc3-chain-verify-snapshot.it.ts` holds the failing control (the two-statement read with a record committed between them reports a break that is not there).
- **Runbook: clearing a breaker (N-5).** `POST /api/v1/admin/breakers/:breakerId/clear` does nothing to a breaker that is already GREEN. If the `scale_pause` flag is still true with `source = BREAKER` after its breaker was set GREEN by other means, the spend gate keeps answering `SCALE_PAUSED` and the clear cannot fix it. The way out is a SUPER_ADMIN `PATCH /api/v1/admin/flags/scale_pause` (step-up `FLAG_SET`). This is deliberate: a flag that is true while CB-06 is GREEN fails closed.
- **Runbook: a stuck urgent quarantine (N-8).** The P0 `WIKI_URGENT_QUARANTINE_STUCK` is raised once per request while the ticket is open. Resolving the ticket does NOT end the page: while the CB-04 request still has no outcome the core raises a new P0 once the last ticket is 24 hours old. Close the loop by getting the quarantine applied (the curator's `serve-requests` running and healthy) or by filing a new request; never by resolving tickets.
- **Rejection watch isolation (N-6).** Each source (step-up rejections, APPLY_ERROR closures, stuck urgent quarantines) and each row is isolated: a failing source logs `WIKI_REJECTION_WATCH_FAILED` (P2, with the source name), a poison row logs `WIKI_REJECTION_WATCH_ROW_FAILED`, and the others still run.
- **Scrub-text scaling (N-7):** the linear-time guarantee of `scrubText` is a scaling ratio (4x input costs at most 8x time, best of 5), not a millisecond bound.

## T7 M-D1: the local 4-origin edge (Caddy) and the e2e seed

One Caddy container (`edge` service, compose profile `edge`, image pinned by digest) serves the four isolated origins over plain HTTP on
`{,pay.,app.,ops.}prometheusedu.localhost:${EDGE_PORT:-7080}` (Chromium treats `*.localhost` as loopback and a secure context: probe E-1,
`tests/e2e-web/specs/edge/e1-secure-context.spec.ts`). Nothing about the edge is hand-written Caddy: `deploy/edge/matrix.mjs` is the ONE file with the
per-origin headers, CSP, API path allow-list and static roots; `deploy/edge/render-caddyfile.mjs` renders it to `deploy/edge/Caddyfile.local`
(committed; a unit test fails when it drifts). T8's production edge renders the same matrix with `profile: 'prod'` (vendor CSP origins, HSTS, https).

```text
pnpm build                  # the edge mounts apps/web-public/dist/client, apps/web-app/dist, apps/web-ops/dist read-only
pnpm edge:render            # after editing deploy/edge/matrix.mjs (pnpm edge:render --check verifies)
pnpm edge:up / edge:down    # only the `edge` service of project prometheus; refuses a port something else holds
pnpm e2e:edge               # 150 specs against throwaway upstream stubs (18787 / 18788 / 17111), then removes the edge
pnpm e2e:seed               # scenario `student-matched` into a running local core (see scripts/edge/seed.ts)
```

Each mounted tree is overridable (`EDGE_WEB_PUBLIC_DIST`, `EDGE_WEB_APP_DIST`, `EDGE_WEB_OPS_DIST`; an absolute path, or relative to `deploy/compose/`; the defaults are the prod `dist/` trees), so a journey can mount a local-adapter build without overwriting the prod build; `edge:up` checks the overridden paths.

Upstreams are host processes reached as `host.docker.internal`: the core on `CORE_HTTP_PORT` (8787), the ops-api on `OPS_API_HTTP_PORT` (8788), the
web-public SSR node server (`node apps/web-public/dist/server/entry.mjs`, `PORT=7111`) on `WEB_PUBLIC_SSR_PORT`, used for `/{az,ru,en}/wiki/*` only.
`/api/v1/admin/*` exists on ops. alone (-> ops-api); `/api/v1/dev/*` and `/api/v1/webhooks/*` are on no origin (fixtures and Stripe/ElevenLabs hit the core
directly). `pay.` rewrites `/p/*` to the static shell `/pay/index.html` of web-public inside the edge: the token never reaches an upstream, and the
access log writes `/p/[REDACTED]`.

## T6 M-C2b at a glance (migration 0022: crawler admin, `crawler.paused`, the step-up `clear_breaker`)

- **Run once after pulling M-C2b:** `pnpm db:reset` (local profile), then `pnpm db:dev-roles`. `pnpm db:verify` also asserts (p) nobody holds DELETE / TRUNCATE on `wiki.crawl_run` and `ops_api_server` only reads it, (q) the 0017 `econ.clear_breaker(text,uuid)` is gone and the step-up form `clear_breaker(text,text,uuid,char)` is EXECUTE for `ops_api` alone, (r) `econ.wiki_spend_gate()` is EXECUTE for `wiki_writer` alone and the call-budget index and the crawl-run state trigger exist; the 0022 down restores 0021 byte for byte.
- **Migration 0022 is additive** (0001-0021 are frozen): `official_domain_allowlist.active`; `crawl_target` node binding and the 1..20 seed bound; the four Option B kinds on `wiki_curator_request` and `human_edit_receipt`; `wiki.crawl_run` (single-flight partial unique indexes, `wiki_writer` S/I/U, `ops_api` SELECT, nobody DELETE); the relaxed `system_feature_flag_flag_key_check` and the seeded `crawler.paused` row (`wiki_writer` may SELECT the flag); `econ.clear_breaker(breaker, reason, admin, challenge)` proving `BREAKER_CLEAR` in the transaction, bound to the breaker and reason that were signed (`BREAKER_CLEAR_PAYLOAD_UNBOUND`, 42501), returning the state the breaker had and doing nothing on a GREEN one; `econ.wiki_spend_gate()` (the crawl executor's gate: CB-06 and its `scale_pause` flag are BOTH read, and the Wiki's `baseline:` / `verify:` reservations of the last 24 hours against a USD 100 cap that only a reviewed migration changes; finance confirmation pending); a BEFORE UPDATE trigger that keeps `wiki.crawl_run` forward-only (a finished run is frozen). Its rollback preflight is `CHECK_0022_QUERIES` (`scripts/db-rollback-preflights.mjs`).
- **Routes (ops-api, table v2.4):** `GET/PUT/POST /api/v1/admin/role-permissions[...]`, `PATCH /api/v1/admin/flags/:flagKey` (action by path: `crawler.paused` is `CRAWLER_PAUSE_SET`), the five Wiki Studio requests and `GET /wiki/requests/:id`, and the seven crawler / seed / allow-list routes (`/wiki/allowlist`, `/wiki/crawl-targets`, `/wiki/crawl-runs`, `/wiki/seasonal-build`). Every Wiki mutation answers 202: it is a request the wiki-curator re-verifies (`apps/wiki-curator/src/inbox/request-verifier.ts`).
- **Allow-list `active = false`:** the crawler (`DomainAllowlist`) and the counselor / intake reply guard (`OfficialHosts.denyHosts()`, read without a cache) deny the MOST SPECIFIC deactivated host and everything under it, also below an active wildcard parent (`matchAllowlistEntry`, kernel; `ValidateContext.denyHosts`, claim-validator).
- **Scrubber (C2-M-2):** the identifier shadow is an allow-list (Latin / Cyrillic / Greek letters stay, Greek look-alikes fold, everything else is a separator): `packages/kernel/src/shadow-text.ts`.
- **Tests:** `t6-mc2b-schema.it.ts` (0022 facts, `clear_breaker` with its failing controls), `t6-mc2b-routes.it.ts` (flags, permission table, crawler controls over HTTP), `t6-mc2b-catalog-scan.it.ts` (C2-L-2), `t6-mc2b-routes.test.ts` / `t6-mc2b-step-up-payloads.test.ts` (deviation #7, strict payloads), `apps/wiki-curator/test/inbox-verifier.test.ts`, `allowlist-active.test.ts`. The Route x 5-Role IT (`t6-mc1-ops-api.it.ts`) generates one case per `byParam` key.
- **The curator serves the backoffice (part 3):** `pnpm --filter @prometheus/wiki-curator serve-requests [--once]` runs three INDEPENDENT loops (`ops/serve-loops.ts`: a season build that lasts hours never holds up the inbox, where an urgent CB-04 quarantine or an allow-list deactivation waits; the third, `verify`, is described under T5 and joined in T8 P17.2b; `--once` runs one pass of the first two). The **inbox processor** (`apps/wiki-curator/src/inbox/request-processor.ts`) takes each request without an outcome in `ix_wcr_inbox` order (urgent quarantines first), in ONE `wiki_writer` transaction: an advisory lock on the request id (`wiki_writer` holds only SELECT on the inbox table, so "handled" is the outcome row and its primary key is the backstop), the independent step-up re-verification (`request-verifier.ts`, evidence read in the same transaction), then the apply step of its kind (`inbox/apply/wiki-edits.ts`: HUMAN_EDIT, UNQUARANTINE, QUARANTINE_URGENT, SCHEMA_DECISION, DISPLAY_NAMES_EDIT; `inbox/apply/crawler-controls.ts`: ALLOWLIST_UPSERT, CRAWL_TARGET_UPSERT, CRAWL_RUN_TRIGGER, SEASONAL_BUILD_TRIGGER), one receipt and exactly one immutable outcome row (`APPLIED`, `NOOP_ALREADY` when the state already holds, or a rejection). A rejection writes ONLY its outcome row; the P1 comes from the ops-api's rejection watch. The host policy and the seed-URL policy run again in the curator (`@prometheus/kernel` `crawler-policy`, shared with the ops-api's 422). The **crawl-run executor** (`ops/crawl-run-executor.ts`) drives the `wiki.crawl_run` rows: QUEUED -> RUNNING -> SUCCEEDED / FAILED / PAUSED; `crawler.paused` is read before a run starts and before every URL and every target, and the baseline workflow asks the same gate (`ops/crawl-run-gate.ts`, `crawler.paused` then the spend gate) before EVERY target's extraction (`BaselineResult.halted`); a run holds its `updated_at` fresh with a heartbeat during the LLM phase; a model call that ends without an answer fails the run `MODEL_CALL_ABORTED`; at most 2 `CRAWL_TARGET` and 1 `SEASONAL_BUILD` run at once (admitted under an advisory lock), at most 100 targets per season batch; a manual trigger is refused inside the 15-minute per-target cooldown and past 25 triggers per UTC day (at the trigger, `COOLDOWN_ACTIVE` / `DAILY_TRIGGER_CAP`); an LLM mode first passes `econ.wiki_spend_gate()` (`SCALE_PAUSED` -> FAILED `SCALE_PAUSED`; `WIKI_SPEND_CAP` -> FAILED `BUDGET_EXHAUSTED`, done targets kept in the summary). A request that throws five times in a row is closed `REJECTED_INVALID` / `APPLY_ERROR`. A RUNNING run that has not moved for 30 minutes is FAILED `RUN_ABANDONED`.
- **Tests (part 3):** `apps/wiki-curator/test/inbox-requests.it.ts` and `inbox-kinds.it.ts` (real enrolled key, the production consume definer, real `wiki_writer`; the three tamper variants of RBAC IT 12, the role revocation, L-2, every kind, the race), `crawl-run-executor.it.ts` (states, `crawler.paused` halting a run, every limit with its control, the spend gate, the heartbeat), `serve-loops.it.ts` (an urgent quarantine is applied while a run is blocked), `curator-baseline-gate.it.ts` (WF-19 stops at the next target), `call-key-prefixes.test.ts` (no other subsystem mints a `baseline:` / `verify:` call key), `packages/kernel/test/crawler-policy.test.ts`; `pnpm smoke:t6` stage s8 (`tests/e2e/support/smoke-t6-s8.ts`: `8a`-`8e` and the G9 crawler chain over the real ops-api and `serve-requests`).
- **Open (M-C3):** the resolver adapter, break-glass, the ticket read port, M2/M6 economics reads and `GET /admin/breakers`, the `FEEDBACK_COMMENT_REDACT` route. Built in part 2: the vendored Public Suffix List (`pnpm psl:verify`, `pnpm psl:update [--offline --fetched-at YYYY-MM-DD]`; only a human runs the fetch, the result lands as a reviewed diff), the alert throttle, the curator-rejection P1 watch, the `ROLE_PERMISSION_CHANGED` P1, `POST /admin/breakers/:breakerId/clear` and the 0022 real-down IT.

## T6 M-A3a at a glance (refund approval gate, interim CLI, corrections)

- **Existing dev databases:** 0018 requires a dev DB without pre-T6 refund rows: `pnpm db:reset` (local profile only; it drops the dev database, flushes the Valkey `wiki_blueprint:*` cache and migrates it again). CI scratch databases are fresh.
- **Every cash or card refund waits for staff approval** (founder override FO-T6-1). A refund obligation is born `AWAITING_APPROVAL` under a `commerce.refund_approval_request`; no timer, no claim, no Stripe call until a SECURITY DEFINER approval function releases it. Credit and promo restores stay automatic. There is no deny: an unanswered request escalates (P0 at creation for payment-integrity refunds, P0 at 72 h, founder P0 at 20 d), it is never closed by the system.
- **Refund approval (M-C2a, migration 0020):** the interim CLI (`pnpm ops:refund`, its SQL function, the `ops_api_login` login and `OPS_API_DATABASE_URL`) is GONE. A staff member approves a request through the ops-api: `GET /api/v1/admin/refund-requests` (the queue) and `POST /api/v1/admin/refund-requests/:requestId/approve` with a WebAuthn step-up bound to `{request_id, group_key, amount_eur_cents}` (action `REFUND_APPROVE`; the roles holding that capability in `ops.role_permission` (by default SUPER_ADMIN and OPS_MANAGER; FINANCE_ANALYST is read-only for refunds unless the founder grants it, and the cap still bounds it); the SQL function `commerce.approve_refund_request` stays the authority on caps and on SUPER_ADMIN-only FULL_REFUND legs). The runner consumes the challenge in the approval's own transaction, takes L0, calls the function, arms the drive timers, closes the tickets and writes ONE audit row (`REFUND_APPROVE`; a replay or a concurrent loser writes `REFUND_APPROVE_REPLAY`). The login is `ops_api_server` (no `ops_admin`).
- Test fixtures create refunds through `apps/core/test/support/refund-approval.ts` (`seedRefundObligations`, `approvePendingRefunds`); tests never disable the trigger.

## T6 M-A1 at a glance (pure backend: migration 0017, msg outbox, ops incident port)

- **Migration 0017** (`db/migrations/2026120800017_t6_msg_ops_tel_fb.sql`, TC-21 section 5 verbatim plus the reviewer's M-1 `ORDER BY`): schemas `msg`, `ops`, `tel`, `fb`; group roles `telemetry_writer`, `feedback_analyst_ro`,
  `ops_api`. `pnpm db:dev-roles` also creates the LOGIN roles `tel_ingest_login`, `fb_analyst_login` (and `ops_api_server`; the interim `ops_api_login` is retired and dropped by it since M-C2a). `pnpm db:verify` now runs the 0017 role assertions (TC-19 1.K a-g, k), proves the 0017 down restores the two
  re-bodied functions byte for byte and leaves no ACL for the new roles. `pnpm db:rollback` of 0017 is refused while append-only or live T6 state exists (`scripts/db-rollback-preflights.mjs`).
- **msg module** (`apps/core/src/modules/msg`): `OutboxEnqueuer.enqueueIn(tx, ...)` inside the caller's transaction, `OutboxDispatcher` (own 2 s timer in server.ts, `CORE_OUTBOX_INTERVAL_MS`; gate re-checked at send time; marketing has NO age gate),
  Svix-verified Resend webhooks at `POST /api/v1/webhooks/email/events`, one-click unsubscribe at `POST /api/v1/public/unsubscribe/:token`. Local secrets (`pnpm secrets:init-local`): `msg_recipient_hmac_key`,
  `msg_recipient_seal_key_1` (32 bytes hex), `unsubscribe_token_key`, `reminder_mute_key`, `resend_webhook_secret`. Production mail is the Resend HTTP API only; `SmtpMailTransport` lives in `infra-adapters/local`.
- **ops module** (`apps/core/src/modules/ops`): the one incident port (`IncidentSinkPort`, closed `Incident` union, `incidentKey()`), implemented over `ops.raise_ticket`.
- **WF-21 timers (M-A3b):** every durable timer is an `apps.due_timer` row (`TIMER_KINDS` mirrors the CHECK; an IT compares them). Handlers live next to their module (`apps` deadlines / cold stall / portal check, `intake` voice slot expiry, `vault` purge clocks, `commerce` Scenario A 14-day auto-resolve) and are registered on the one `DueTimerRunner`. The 60 s sweep also runs the Telegram `BAD_REQUEST` spike watch and the correction expiry. The signed reminder mute has two doors: `POST /api/v1/public/reminders/mute {token, outcome?}` (token minted with `reminder_mute_key`) and the Telegram `mute:` inline button (`callback_data` = `action:payload:expiry:mac`, length-prefixed MAC, expiring). The e-mail link carrying the token waits for marketing copy (no COPY-U1 key has the placeholder). `FC_RUNS` (default 200, the exit gate) and `FC_SEED` control `t6-refund-properties.it.ts`.
- **Smoke:** `PROMETHEUS_VAULT_DIR=/abs/vault pnpm smoke:t6` runs the stage registry `s0` (regression anchors, `dbos_core` canary scan; run `smoke:t5` first) and `s1` (outbox over the real HTTP surface), `s2` (VÕS § 55 on a real paid order) `s2b` (Telegram, M-A2) `s3` (WF-21 timers, M-A3b: voice slot timer, ON_ARRIVAL items, the 1-tap reminder mute, the closed-application purge clock) and `s4` (M-A4: Stage 8 ZIP over the real HTTP surface and MinIO, a <= 5 min link, expiry, then U-2 leaves the `exports` bucket empty). `pnpm test:golden` needs `PROMETHEUS_VAULT_DIR` too.
- **Notices and receipts ride the outbox (M-A1b / M-A1c):** WF-07 notices enqueue composed templates; commerce's `ReceiptHandler` (the `SEND_RECEIPT` obligation) writes the receipts into `msg.outbox` and settles `ENQUEUED` in ONE
  transaction (`holdsFenceIn` -> `enqueueIn` x n -> `settleIn`). `msg` owns the `TemplateRenderer` port (`msg/app/ports.ts`), commerce exports `receiptRenderers`, only `composition/msg.ts` builds the `TemplateRegistry` (a `receipt.*` key
  without a renderer fails the boot; `msg` imports no module: depcruise `msg-never-imports-modules`). Renderers are pure; the payload pins `src_sha256` of the PII-free receipt facts (a changed source is FAILED `RENDER_SOURCE_CHANGED` + a P1 ticket
  `EMAIL_ROW_FAILED`). VÕS § 55 rows are one per distinct address (`receipt:{orderId}:{APPLICANT|GUARDIAN|PAYER}`) in the group `receipt:{orderId}`; the first verified DELIVERED webhook stamps VÕS § 55. FAILED rows count as dead for the group
  close, a Resend 409 `invalid_idempotent_request` maps to the non-retryable `MailDeliveryError{code:'IDEMPOTENCY_CONFLICT'}`, and the erasure transaction calls `msg.purgeRecipientsIn` first (sealed GUARDIAN / PAYER addresses never outlive the account).
- **Mail transport import rule (TC-26 s2):** `MailTransportPort` / `MailDeliveryError` live at `@prometheus/infra-ports/mail` (not the barrel); depcruise `mail-transport-importers` allows `modules/msg/**`, `identity/app/auth-service.ts`, `composition/**`,
  `packages/infra-adapters/**`, `packages/infra-ports/**` and tests. The parent pay invite (a bearer link) is commerce's own `InviteMailPort`, adapted in the composition and wrapped by the L0 guard.
- **Local provider fake (TC-26 s3):** `MAIL_FAKE_EVENTS=auto|off` (default `auto`), `MAIL_FAKE_WEBHOOK_URL` (optional, honoured only with `auto`). `server.ts` defaults the target to its own port; the IT harness injects an in-process poster (no socket);
  `auto` with no URL and no poster fails the boot. `POST /api/v1/dev/mail/emit-event` exists only in `server.ts`'s local composition.
- **T6 M-A2 (@PrometheusEduBot, TC-19 F-26 / F-18):** `POST /api/v1/webhooks/telegram` (`X-Telegram-Bot-Api-Secret-Token` compared as SHA-256 digests with `timingSafeEqual`, body <= 256 KB, `update_id` dedupe in
  `msg.telegram_update_dedupe` with the claim released on a processing failure so Telegram's retry is processed, 7-day purge in the sweep job `telegramPurge`). `classifyUpdate` is an ALLOWLIST: a private-chat message is TEXT only when every own key is a
  text key, anything else (the 13 listed kinds, poll, dice, game, story, invoice, successful_payment, caption-bearing media, any kind added later), on `message` AND `edited_message`, is BLOCKED_MEDIA: deleted best effort, 0 bytes stored or logged, answered with
  `msg.telegram_media_blocked` and a 15 min single-use `#t=` FRAGMENT link (`msg.vault_upload_deeplink`, at most 10 live per applicant; redeem: `POST /api/v1/vault/upload-links/redeem`, own token only, 404 uniform / 410 spent). Text goes through the pre-DB scrubber
  (FIN, 9-char passport, IBAN cut at its country length, Luhn PAN) before `content_scrubbed` and before the counselor port; M-A2's counselor is `CounselorStub` (0 model calls; M-B1 replaces it). `/start <token>` (own private chat only) is ONE CAS in
  `KyselyTelegramAccounts` (identity module; the link mint TTL is 10 min), then `msg.welcome` + `msg.counselor_ai_disclosure`; unlinked / ineligible chats get the static `msg.telegram_unlinked`. STOP / `/stop` / DAYANDIR / СТОП withdraws every
  MARKETING consent (TC-21 A-6 triple) and suppresses queued marketing on all channels in one transaction, replies `msg.marketing_unsubscribed`. `callback_data` is `<action>:<payload>:<mac>` (<= 64 B, applicant-bound HMAC-SHA256 truncated to 16 B).
  The send-only ops alert bot (a SECOND `TelegramPort`, no webhook) pages new open P0/P1 tickets as `[P1] CATEGORY | ticket <8 hex> | count N` (sweep job `opsAlerts`; recorded in `ops.ticket_page_sent` and stamped `tg_alert_sent_at` only after the send).
  Local secrets (`pnpm secrets:init-local`): `telegram_webhook_secret`, `telegram_callback_hmac_key`, `telegram_bot_token`, `ops_alert_bot_token`, `ops_alert_chat_id`; the boot and `buildProdAdapters` refuse a placeholder or malformed one
  (DECISIONS 2026-12-09; everything runs on `TelegramFake` until the real bot keys exist). The `getFile` ban has three layers: the closed `BotMethod` union, the ESLint rule (`eslint.telegram-rules.js`; the Bot API host is confined to
  `packages/infra-adapters/telegram/` the same way) and `pnpm lint:fitness` (`scripts/fitness/`, scans source AND `dist`; wired into `pnpm lint`). `TelegramPort` is the subpath `@prometheus/infra-ports/telegram` (depcruise `telegram-port-importers`).
  Local only: `GET /api/v1/dev/telegram/sent[?bot=ops]`. Smoke stage `s2b` (the exit gate: link -> text turn -> media drop + `#t=` -> STOP <= 60 s; `s2` was taken by M-A1c).
- **M-A1 cycle 2 (review fixes):**
  - **Stuck receipts:** `ReceiptGroupWatch` (`msg/app/receipt-watch.ts`, run by `runtime.sweep()` as `receiptWatch`) raises a P1 `RECEIPT_NOT_SENT` for a RECEIPT group still PENDING 60 s after its first row with nothing handed to the provider, and a P0
    `RECEIPT_UNDELIVERED` after 15 min; the ticket key is `RECEIPT_AGE:<group>:<P1|P0>`, so a repeat sweep rolls the open ticket. `NO_RECIPIENT` raises its P1 inside the settlement transaction (`IncidentSinkPort.raiseIn`).
  - **Early webhooks:** an event that matches no provider id while a SENDING row of that recipient (live lease, no id yet) exists is answered `503` and ledgers nothing; Svix redelivers the same event after `markSent`. The window is the live lease only.
    The local fake redelivers on non-2xx like Svix (`SigningMailFake` timing: `eventDelayMs` 200, `retryDelayMs` 1000, `maxDeliveries` 5; tests pass `eventDelayMs: 0` to make the event outrun the send).
  - **Renders and budgets:** a throwing renderer is `RENDER_TRANSIENT` (backoff, then `SEND_RETRIES_EXHAUSTED`); `TEMPLATE_INVALID` is only an unknown key or a built-in key whose variables do not fit. Rows already at 20 attempts die as dead rows
    BEFORE the claim (`failExhausted`), so one row can never abort a batch.
  - **Secrets:** `composition/msg-secrets.ts` refuses (boot fails) an empty / short / repeated / sequential / placeholder / typed-text msg secret: HMAC, unsubscribe and sealing keys >= 32 bytes (sealing exactly 32), the Resend `whsec_` >= 24 bytes decoded.
  - **Payload allowlist:** each template key declares the payload keys it reads (COPY-U1 placeholders, composed variables, or `TemplateRenderer.payloadKeys`); enqueue refuses any other key. The waived-delta mail pins `university_name` / `program_name` at enqueue.
  - Erasure purge logs `OUTBOX_PURGED_BY_ERASURE` (P3, counts only). The DELIVERY_PROOF `recipients` count is the live rows of the group (dead rows never got the receipt).
- **Smoke s2:** a real paid order; the stamp arrives through the DELIVERED webhook and the elapsed time from the acknowledged Stripe webhook is printed and asserted against the 60 s budget.

## T5 M-C cycle 2 (TECH_CONSULT-14 + reviewer cycle 1): what changed, how to run it

- **Migration `0013`** (additive): `vault.document.icao_mrz_hmac` (the zone HMAC is computed and parked INSIDE the step that read the
  zone), `sandbox_failures`, `vault.metered_call.inflight_key / released_at`, `UNIQUE (document_id, draft_sha256)` on `essay_review`.
- **Durable step outputs carry no personal data** (ids, codes, hashes, counts, booleans). The sweep is
  `SELECT count(*) FROM dbos_core.operation_outputs WHERE output ILIKE '%<needle>%'` (`t5-mc-cycle2.it.ts`, with a live control).
- **Sandbox admission control**: WF-04 starts a child workflow `WF-04a.SandboxJob` (`wf04-sbx:{document_id}`) on the DBOS queue
  `doc-sandbox` whose `globalConcurrency` is `SANDBOX_CONCURRENCY` (default 1 = the pool size; T8 raises it with the pool). The sandbox
  step retries ~48 min; an exhausted step or a document that crashes the sandbox twice ends in REJECTED `PROCESSING_FAILED` (P1
  `DOCUMENT_VALIDATION_FAILED`, DOC_ISSUE notice), never in VALIDATING forever; the WF-21 sweep re-drives a VALIDATING document whose
  run is gone (fresh run id `wf04:{id}:r{bucket}`). An interruption of the engine (shutdown, cancel) is NOT a verdict (`WorkflowInterrupted`).
- **Sandbox liveness**: `JOB_DEADLINE_MS=120000` (kill process groups, answer `PROCESSING_LIMIT`, exit; compose restarts the container,
  so the in-memory replay set is lost on a recycle: an accepted erratum, a replayed job id is re-run idempotently), `/healthz` PINGs
  clamd and answers 503 when busy longer than the deadline, the client waits deadline + 15 s. Pixel ceiling 40 MP, `/proc` audit.
  clamd offers no switch for `SHUTDOWN` / `RELOAD`: a compromised sandbox can stop the scanner (availability only, fail closed).
- **Pinned**: base image, clamd and socat by sha256 digest, apk by version, `jpeg-js` 0.4.4 by `package-lock.json` + `npm ci`.
  A new image changes preview hashes (the keys of VLM cassettes): re-run the pre-flight / rekey of smoke:t5 when bumping any pin.
- **MinIO** (reviewer M-5): the sandbox shares the object store's network, so the root credentials are NOT the public defaults.
  `pnpm secrets:init-local` writes `deploy/compose/.env` (random root user + password) and rotates `.secrets/s3_secret_access_key`,
  the secret of the SCOPED application user `minio-dev` (buckets only). The sandbox only ever sees presigned URLs. **T8 requirement**:
  the Azure sandbox identity gets SAS URLs only, never an account key.
- **Limits** (reviewer M-4): 30 upload slots and 20 confirms per applicant per hour, at most 10 open unconfirmed slots; a slot unconfirmed
  for 30 min is deleted by the WF-21 sweep with its quarantine object.
- **Essay review**: every model call consumes a marker (`essay_review:{reviewId}`), the route is idempotent, concurrent identical
  drafts make one call (409 `STATE_CONFLICT` for the twin). Retention: `apps` no longer writes `vault.document.purge_after`; the vault's
  WF-21 sweep does (`retentionPurgeAfter`). WAITLISTED -> final is a valid decision.
- Test seams that never ship: `CoreRuntimeOptions.wrapAdapters` / `vaultWorkflow`, `lockApplicationForPackIn(..., afterLock)`.

## T5 M-C at a glance (pure backend: doc-sandbox, WF-04, vision + MRZ, essay review, Stage 6 pack)

Spec: vault `engineering/02-active-tranche.md` section 5 (M-C) as amended by `TECH_CONSULT-9` / `-10` / `-13` (binding).

- **Migration `2026120700012`** (additive; `0011` stays as is): `apps.application.priced_profile_version` + `priced_at`
  (both-or-neither CHECK; backfilled from the order). WF-02's drift gate and as-of date read the APPLICATION, so a free swap
  after a profile edit is judged against its own version (TC-13 Q1). Down guard `MIGRATION_0012_DOWN_UNSAFE_DATA_PRESENT`.
- **`apps/doc-sandbox`** (zero DB / DBOS / Valkey; depcruise enforced): `POST /v1/jobs`, ES256-signed (`X-Job-Issued-At`,
  `X-Job-Signature`, 30 s window, replay-refused), one job at a time (`503 SANDBOX_BUSY`), byte-capped download from a
  presigned `quarantine` URL, hash + offset-0 magic check, ClamAV `INSTREAM`, then `qpdf` / `mutool` / `pdfsig` as
  `prlimit`-ed process groups. Track 1 rebuilds the document from 200-DPI pixels; Track 2 keeps a verified, clean PAdES PDF
  byte for byte. A passport preview is the MRZ band only (everything above is opaque black). Recycles every 25 jobs or on
  any anomaly. Compose: `sbx_internal` (`internal: true`), `clamd`, `doc-sandbox`, `sbx-gateway` (the dual-homed forwarder
  that publishes `127.0.0.1:${SANDBOX_GATEWAY_PORT:-8099}`); build the image with `pnpm build` then
  `docker compose -f deploy/compose/compose.yaml build doc-sandbox`.
- **`apps/core` vault**: `POST /documents/upload-url` (presigned PUT, type + size signed), `POST /documents/:id/confirm` (202,
  WF-04), `GET /documents/:id`; WF-04 = sandbox -> CDR hash check -> `$0` dedupe -> deterministic pre-checks -> metering ->
  blind `RTE-doc.vlm` -> deterministic judge (`document-judge.ts`, `mrz.ts`, `transliteration.ts`) -> persist -> checklist link
  (`READY_TO_SUBMIT`) -> passport fraud reconcile (`commerce.mrzReferrals`). `RTE-essay.review` behind `FEATURE_ESSAY_REVIEW`.
- **Stage 8 Clean Handover ZIP** (T6 M-A4, F-16): `POST /api/v1/handover/archive` (3 per hour per applicant) streams the caller's own
  `VALIDATED` `clean-vault` documents, submission receipts and compiled blueprints into ONE STORE-mode ZIP in the `exports` bucket
  (no quarantine read, <= 150 MiB, Zip-Slip-proof deterministic paths, never held in memory: `vault/app/archive-plan.ts` +
  `vault/domain/zip-layout.ts`, no zip dependency) and answers a <= 5 minute `no-store` link. The `vault.handover_export` row is written
  BEFORE the object; it expires at `LEAST(created + 24 h, earliest purge_after of an included document)` (`HANDOVER_EXPORT_EXPIRE` timer,
  backstop in the WF-21 retention sweep), a purge of any of the applicant's documents drops their exports in the same statement, and the
  U-2 cascade queues the objects for the `exports` bucket of the blob-erasure drainer. Retention clocks are never touched by an archive.
- **Retention clocks** (F-17): the fill passes (`startRetentionClocks`, `startUndecidedClocks`) set a clock where none exists; `recomputeClocks`
  (WF-21, a wrapping cursor over applicants whose application changed in the last 25 h) MOVES a clock an application change made wrong
  (an abandoned application closed later) and re-arms its purge timers; an applicant with a `HANDED_OVER` application is never moved.
- **PoliMi translation waiver** (HUMAN-4): a prior-degree translation item is `WAIVED` (system, `INSTRUCTION_LANGUAGE_ACCEPTED`) when the
  blueprint lists the language AND the frozen profile AND a `VALIDATED` diploma's `report_json.instruction_language` (`RTE-doc.vlm` prompt
  `doc.vlm` 1.1.0) all name it (`apps/domain/translation-waiver.ts`; applied in WF-02 `applyEligible` and on every document link). Only a
  document of the prior-degree slot (`PRIOR_DEGREE_DIPLOMA_CODES`: `BACHELOR_DIPLOMA_OR_ENROLLMENT`) counts as that diploma, and a system
  waiver (no admin, that reason) on a pre-submission application is reverted when the rule stops holding; an admin's waiver never is.
  **`doc.vlm` 1.1.0 is replay-conformance only** (`cassettes/t6/doc-vlm`: re-keyed 1.0.0 answers, no cassette states an
  `instruction_language`); its live evaluation is owed in T8 and as a RELEASE_AUDIT prerequisite.
- **Stage 6** (`/applications`, `submission-pack`, `mark-submitted` with the `STAGE6_SUBMITTED` WORM row, `reminders`,
  `decision` with the 180 / 90 day retention clock): non-commerce transactions through `lockApplicationForPackIn` (L4 first).
- New env: `SANDBOX_URL`, `S3_SANDBOX_ENDPOINT`, `FEATURE_ESSAY_REVIEW`; new local secrets `commerce_mrz_pepper`,
  `sandbox_job_signing_private_jwk` (+ the public half `sandbox_job_public_jwk` mounted into the sandbox):
  `pnpm secrets:init-local`.

## T5 M-A at a glance (pure backend: migrator, SWAP_DELTA, Scenario A, vault erasure outbox)

Spec: vault `engineering/02-active-tranche.md` (ENG-T5) as amended by the studio ruling `TECH_CONSULT-9` (binding).

- **Migration `2026120700011`** (the only schema change; `0001`-`0010` stay frozen): creates the non-superuser `NOLOGIN`
  `migrator` role and re-owns every app object to it (all 9 schemas incl. the new `vault`), then runs its own DDL as
  `migrator` (`SET LOCAL ROLE`, `RESET ROLE` last). `pnpm db:dev-roles` also creates the local LOGIN role `migrator_local`
  (`.secrets/migrator_local_db_password`, `INHERIT FALSE, SET TRUE`). New tables: `apps.compiled_blueprint`, `slot_group`,
  `checklist_item`, `wiki_verify_request`, `vault.document`, `cdr_output`, `cdr_preview`, `essay_review`,
  `blob_erasure_queue`, `metered_call` (M-B / M-C use them; M-A only the erasure outbox, `wiki_verify_request` pruning and
  the schema). `wiki.university.portal_url` / `sends_email_notifications` and `wiki.program_season_spec.portal_url` already
  existed since `0002` (ENG-T5 listed them as new: erratum, nothing added).
- **Environment** (new): `PUBLIC_BASE_DOMAIN` (`prometheusedu.eu`; `PAY_PUBLIC_ORIGIN` defaults to `https://pay.${PUBLIC_BASE_DOMAIN}`),
  `S3_ENDPOINT` / `S3_REGION` / `S3_ACCESS_KEY_ID` now also configure the core on the LOCAL profile (both endpoint and key id, or
  neither: the Azure profile sets no S3 variable; secret `.secrets/s3_secret_access_key`),
  `VAULT_QUARANTINE_BUCKET` (`quarantine`), `VAULT_CLEAN_BUCKET` (`clean-vault`), `VAULT_EXPORTS_BUCKET` (`exports`). The prod composition receives the vault's
  Azure containers from the T8 server entry (`buildProdAdapters(config, secrets, vaultBlobs)`).
- **Commerce**: SWAP_DELTA paid upgrades (`POST /applications/:id/swap` answers `PAYMENT_REQUIRED` with `swap_quote_inputs`,
  `POST /cart/quote` takes `{ kind: 'SWAP_DELTA', application_id, program_ids, admission_season }`, T-PAID rule 10); a delta of
  1..49 cents is waived; Scenario A (`T-SCEN`, `finalizeItem`, `NEW-10` VAT credit notes, the CFO's two WF-09 guards); CSPRNG
  `PRM-XXXXXXXX` codes; H3 `lineageDisputed`; H6 lock sets (`infra/lock-set.ts` primitives + tracer, `infra/lock-scope.ts` protocol).
- **U-2**: `POST /api/v1/account/delete-cancel`, `ProfileService.autoErasePending` (WF-21 sweep job `accountAutoErase`),
  the vault `BlobErasureDrainer` (`vaultBlobErasure` sweep job + the identity `afterErasure` listener list), orphan
  reservation auto-heal (`ReservationHealer`).
- **Ops**: `ops:resolve-obligation --help` text (`lhv:` carries only the LHV archive id) and the mod-97 IBAN window scan.
- **Blueprint seam**: `BlueprintResolutionPort` (`modules/apps`), implemented since M-B by the DBOS WF-02 starter
  (`registerBlueprintWorkflow`); the M-A recording placeholder is gone from `src/` (the IT harness keeps a test-local double).
- **Verdict seam**: `IneligibilityPort.enterScenarioA` (`modules/apps`, implemented by commerce's `KyselyScenarioAEntryStore`, wired as
  `commerce.ineligibility`): WF-02's INELIGIBLE transition owns its transaction (L0, H6 lock set, L4, L5) and one state CAS; a swap that
  won, a replay or a drifted profile version answer `STALE` and write nothing. `lockApplicationForPackIn` (`modules/apps`) is the
  non-commerce side of the M2 swap-lock race for the Stage 6 pack routes. Guard 1 reads `commerce.order_item.origin_order_id`
  (generated column + index, `0011`); the guard-2 re-arm alerts P2 once, P1 `REWARD_VEST_STUCK_UNRESOLVED` at re-arm 7.

Tests carry `[T5-G3]` (exit gate 3), `[T5-G2]` / `[A6]` (gate 2); every invariant test has a failing control (a test-local
`vi.mock` switch, no production toggles). Run `pnpm test:it` with the compose stack up (`pnpm stack:up`).

## T5 M-B at a glance (pure backend: WF-02 Blueprint Compiler, checklist dedupe, quarantine blast radius)

- **WF-02 `ResolveBlueprint`** (`apps/core/src/modules/apps`, DBOS id `blueprint:{application_id}:{blueprint_attempt}`): started after
  every paying commit and by the WF-21 `blueprintRestart` sweep job (two keyset windows over `PAID_RESOLVING_REQ`: 2-40 minutes old
  with no `dbos_core` workflow row -> start it; older than the stall deadline + 10 minutes = dead (ERROR / old app version) ->
  `OPS_REVIEW_REQ` + one P1 `BLUEPRINT_WORKFLOW_DEAD`, never an automatic `attempt + 1`). Database-lane steps retry 8 x (2 s x1.75),
  mail-lane steps 10 x (10 s x1.6) then P1 `NOTICE_SEND_EXHAUSTED` (re-drive tool: T7). It resolves the 4+2 layers read-only as `app_core`; a `QUARANTINED` / missing node sends only that
  application to `OPS_REVIEW_REQ` (P1); a `BASELINE` node is REQUESTED through the core-owned PII-free inbox `apps.wiki_verify_request`
  (never a wiki write) and WF-02 polls every 15 s, at most 30 minutes (`WIKI_VERIFY_STALLED`); only when every node is `DEEP_VERIFIED`
  does it compile (deterministic merge, `$0`, `apps.compiled_blueprint` keyed by `wiki_versions_hash`), evaluate
  `evaluateBlueprintEligibility` against the FROZEN `matched_profile_snapshot_json`, and either apply the checklist
  (`slot_group` strictest constraints, auto-linked documents, 3 deadline `due_timer`s, `COLLECTING_DOCS` / `READY_TO_SUBMIT`) or enter
  Scenario A through `IneligibilityPort` (per-reason `STALE` handling of TECH_CONSULT-11 Q3).
- **WF-07 notices** (`wf07:{item}:{timer}`, `notice:blueprint:{order|application}`, `notice:scenario-a:{item}`): verbatim COPY-U1
  (`msg.checklist_ready`, `scenario_a.title` / `scenario_a.body`) through the existing mail port; the `BLUEPRINT_CONSOLIDATE_3M`
  timer sends one notice for the applications ready at the 3-minute mark.
- **Curator** (`apps/wiki-curator`): the `verify` loop of `serve-requests` (T8 P17.2b; the CLI and the production entry alike) walks the verification inbox every 10 s
  (keyset over the 24 h window, 50 per page, <= 500 rows examined and <= 50 starts per tick) and starts WF-03 (`startVerify`, deterministic id = single-flight); every quarantine writes `quarantine_reason_code` on the
  `node_revision` and raises P1 `WIKI_QUARANTINE_BLAST_RADIUS`; `pnpm --filter @prometheus/wiki-curator revalidate-quarantined
--actor <id> --reason "<>= 10 chars>" [--layer <L>] [--node-id <key>] [--season <S>] [--dry-run]` writes the HUMAN receipt and re-runs
  the full dual pass.
- **Runner lanes**: `CommerceRunner.workflow` (2 permits, queue 64, 3 s) is the durable-step lane; `runner.ops` is the ops CLI's only
  (`commerce-runner-lanes.test.ts` greps `src/`).
- **IT harness**: `openHarness()` records the WF-02 start instead of running it (the commerce / swap / erasure catalogs hold BASELINE
  nodes); `openHarness({}, undefined, { blueprint: 'REAL', blueprintTuning })` runs the real workflow (`t5-wf02.it.ts`).
- **Lint integrity**: `pnpm lint:deps` has a negative control (`apps/core/test/depcruise-rules.test.ts`): a non-owner import of a vendor SDK must
  exit non-zero. (`exclude` must anchor `dist` to the workspace: an unanchored one silently erased every edge into `node_modules/<sdk>/dist`.)
- The compiled blueprint cache (`wiki_blueprint:{epoch}:{composite_key}:{wiki_versions_hash}:c{compiler_version}`, `epoch` = `ops.instance_epoch`, read once at boot, T6 M-B1) uses the optional `CoreAdapters.blueprintCache`
  (Valkey in the local composition; the T8 prod composition wires its TLS Valkey).

## T4 at a glance (pure backend: commerce, credit ledger, compliance, Stripe, parent pay)

| Path                                           | Purpose                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db/migrations/2026113000005_*.sql`            | ENG-T4 §2 verbatim (+ one additive grant): commerce, `credit_ledger` (append-only, SECURITY DEFINER API, deferred leaf conservation, 150 EUR / season cap), hash-chained `compliance.*`, `apps.application` / `due_timer`, 180-day `intake.quota_tombstone`, `cost_basis`, `paid_bonus_used`, widened ledger CHECKs |
| `apps/core/src/modules/commerce`               | `domain/pricing.ts` pure bigint 3-tier non-stacking waterfall + VAT; quotes, orders, parent pay links, `/pay/*`, swaps, Scenario A; DBOS WF-01 / closeUnpaidOrder / WF-07 / WF-09 / WF-10 / WF-18; `/webhooks/stripe`                                                                                               |
| `apps/core/src/modules/compliance`             | keyed per-field digests (survive GDPR redaction), append-only writers, `verifyChain`; CLI `pnpm --filter @prometheus/core chain-verify`                                                                                                                                                                             |
| `apps/core/src/modules/apps`                   | Stage 3 -> 4 application stub + data-driven `due_timer`, WF-21 sweep (`runDueTimersNow(asOf)` for time travel)                                                                                                                                                                                                      |
| `packages/infra-adapters/stripe`               | official `stripe` SDK (prod only, dependency-cruiser), shared `Stripe-Signature` verifier + event allowlist                                                                                                                                                                                                         |
| `packages/infra-adapters/local/stripe-fake.ts` | stateful PaymentIntent machine + real HMAC signer; `local-edge.ts` (`x-test-ip-country`, `x-test-asn`, `x-test-vpn`)                                                                                                                                                                                                |
| `packages/ai/src/econ/kysely-econ-ledger.ts`   | the ONE transaction-scoped econ port (carry-in A4): every `econ.*` write goes through it                                                                                                                                                                                                                            |

Money is `bigint` euro cents end to end. Every commerce money / credit change is ONE SERIALIZABLE transaction (jittered
retry) that re-reads prices, promo codes and credit heads and re-runs the pure waterfall. `closeUnpaidOrder` (the only
path to CANCELLED / credit release) releases nothing before Stripe confirmed the cancel; WF-01 owns succeeded payments
(late success re-reserves or refunds). Raw Stripe client secrets and capability tokens are never stored (Q7: replay
re-reads the secret; tokens are SHA-256 at rest, body-only).

T4 environment (local defaults in `packages/config`): `PRICING_CATALOG` (`BETA_PRE_VAT` | `OPTION_C_VAT_INCLUSIVE`),
`AZ_VAT_REGIME` (`PRE_STS_BETA` | `POST_STS_INCLUSIVE`), `CAMPAIGNS_ENABLED` (`true`), `VAT_REGISTRATIONS_JSON`
(`{}`: KZ / GE / UZ refused with 422 VAT_REGISTRATION_PENDING), `PUBLIC_BASE_DOMAIN` (`prometheusedu.eu`; `PAY_PUBLIC_ORIGIN` defaults to `https://pay.${PUBLIC_BASE_DOMAIN}`),
`STRIPE_WEBHOOK_AWAIT_MS` (5000), `VOICE_SWEEP_ESCALATE_AFTER_DEFERRALS` (10), `TRUSTED_NAT_CIDRS` (empty; see below). New local secrets (`pnpm
secrets:init-local`): `stripe_webhook_secret`, `compliance_digest_key`, `commerce_signal_pepper`; prod additionally
`stripe_secret_key`. The ops-api never reads `stripe_secret_key` nor `stripe_webhook_secret`: its one Stripe credential is `stripe_ops_read_key` (a restricted `rk_` key, Disputes + Refunds read; a local placeholder is generated).

**Campaign seats cannot be squatted (ENG-T8 ADR-S-T8-11).** While a quote is campaign-priced, `POST /orders` and
`POST /orders/parent-link` need a Turnstile token of action `checkout` (`403 TURNSTILE_FAILED`). One seat per buyer (a paid
or open campaign order; a late payment for a second seat is refunded). Per client address: 2 open holds, 5 inside
`TRUSTED_NAT_CIDRS` (comma-separated CIDR blocks); IPv6 counts by /64; a private or unknown address is not capped. Over the
limit the price is the ordinary one (`409 PRICE_CHANGED`). The address is kept only as a keyed reference in
`commerce.campaign_hold_signal`, purged after 7 days by the settlement audit, which also raises `CAMPAIGN_HOLD_PRESSURE`
(P2, once a day, nothing is blocked) when open holds exceed a quarter of the seat cap. An applicant has at most one open cart
order (`409 ORDER_CLOSING_IN_PROGRESS` + `Retry-After` while a previous one is still closing).

### Settlement driver, `dbos_sys` and the ops CLI (T4 M-A)

Money side effects (refunds, receipts, ops mail) run as durable `settlement_obligation` rows drained by the
`COMMERCE_DRIVE` driver, not inside request handlers. Each obligation step is one `COMMERCE`-class transaction that
takes the global advisory lock L0 (`pg_advisory_xact_lock(7401,1)`) first, then L1 applicant, L2 order, L6 obligation.
No vendor call (Stripe, mail) ever happens while L0 is held; Stripe calls run before or after the transaction and a
CAS (attempts / status / `updated_at`) fences stale snapshots. `runTx` classes (`COMMERCE`,
`DEFAULT`) set `lock_timeout` / `statement_timeout` / `idle_in_transaction_session_timeout` with `SET LOCAL` in one
round trip; boot refuses a server below PG 17 and any `transaction_timeout` other than 0.

DBOS (`dbos_sys` role, schema `dbos_core`) connects directly to PostgreSQL, not through PgBouncer: set `PG_DIRECT_PORT`
when the app pool goes through a pooler (default: `PG_PORT`). The `dbos_sys` secret is created by
`pnpm secrets:init-local`.

Environment added by M-A (every variable has a typed-config default, a missing one never breaks boot; `.env.example`
is intentionally not changed, this section is the reference):

| Variable                           | Default                            | Meaning                                                                                                                                                                                      |
| ---------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMMERCE_DRIVER_L0_PERMITS`       | `1`                                | concurrent driver transactions allowed to wait on L0 (1..2), the rest of the pool is kept                                                                                                    |
| `COMMERCE_DRIVE_WORKERS`           | `4`                                | driver workers per replica (min 2; one stays reserved for ORDER_PAID / DISPUTE)                                                                                                              |
| `COMMERCE_DRIVE_TICK_MS`           | `5000`                             | driver poll period                                                                                                                                                                           |
| `PG_DIRECT_PORT`                   | `PG_PORT`                          | direct (non-pooled) port used by DBOS                                                                                                                                                        |
| `STRIPE_WEBHOOK_AWAIT_MS`          | `5000`                             | how long the webhook waits for ORDER_PAID before answering "enqueued"                                                                                                                        |
| `VAT_REGISTRATIONS_JSON`           | `{}`                               | TINs only, e.g. `{"AZ":"AZ1234567890"}` (keys AZ/KZ/GE/UZ/UA); rates are code constants; AZ TIN is required when `AZ_VAT_REGIME=POST_STS_INCLUSIVE`                                          |
| `BREAKER_UAH_PER_EUR`              | none (REQUIRED outside `local`)    | CB-05 UA line: UAH per EUR (absent locally, the board shows `ua_line: NOT_CONFIGURED`; a deployed process refuses to boot)                                                                   |
| `OPS_ORIGIN`                       | `https://ops.<PUBLIC_BASE_DOMAIN>` | the origin the step-up proof auditor verifies stored admin assertions against (the ops-api's own setting)                                                                                    |
| `COMMERCE_CLAIM_STALE_AFTER_HOURS` | `24`                               | a manual payout claimed by an operator and neither settled nor aborted for this long raises the P0 `CLAIM_STALE` (daily, per obligation)                                                     |
| `PG_SSLMODE`                       | `disable` (local)                  | `require` / `verify-full` are passed to every pool (`pg` `ssl`); any profile other than `local` refuses `disable` at config load (ops CLI and curator default to `verify-full` there)        |
| `INFRA_PROFILE`                    | none                               | ops CLI: required (`local` or `azure`); decides the TLS default and the `disable` refusal. `pnpm ops:resolve-obligation` runs with `local`                                                   |
| `OPS_DATABASE_URL`                 | none                               | ops CLI only (required there): login role with a DIRECT `ops_admin` grant `WITH INHERIT FALSE`; `app_core`, `wiki_writer` members, INHERIT TRUE logins and superusers are refused at connect |

Ops CLI (manual payout / failed refund resolution, two steps, every write audited in
`commerce.settlement_resolution_audit`):

```sh
pnpm --filter @prometheus/core ops:resolve-obligation -- --obligation <id> --operator <name> --claim
pnpm --filter @prometheus/core ops:resolve-obligation -- --obligation <id> --operator <name> --settle --resolution <R> --external-ref <ref> --note-code <N> [--ticket-ref OPS-<n>]
pnpm --filter @prometheus/core ops:resolve-obligation -- --obligation <id> --operator <name> --abort-claim
```

The audit row also records the database login (`login_role`, default `session_user`; `ops_admin` has no INSERT privilege on that column), next to the operator name the CLI is given. A usage error never echoes the offending argument. `PAID_MANUALLY` is only accepted for `FULL_REFUND` / `PARTIAL_REFUND`; external references carry no separators (`lhv:` is alphanumeric) and an IBAN-shaped payload is refused after stripping `[-. ]`.

Re-resolve CLI (T7 M-0.2; the same statement as `POST /api/v1/admin/applications/:id/re-resolve`): re-drives WF-02 on an application stuck `PAID_RESOLVING_REQ` (older than 40 min) or parked in `OPS_REVIEW_REQ`, once its Wiki nodes are servable. It runs as `OPS_ADMIN_DATABASE_URL` (`migrator_local` locally), takes `blueprint_attempt + 1` and writes one `ops.admin_audit_log` row (role `PROVISIONING_CLI`, no admin). The WF-21 restart sweep of the core starts the new attempt (about 2 minutes later).

```sh
pnpm --filter @prometheus/core ops:re-resolve --application <uuid> --note STUDENT_REQUEST|STUDENT_CONFIRMED_ON_PORTAL|INELIGIBLE_CONFIRMED|DISPUTE_WON_CONFIRMED|OTHER_SEE_TICKET
```

Exit codes: 0 re-driven, 2 usage, 3 refused (not found, wrong status, still resolving, Wiki not active), 1 failure.

Exit codes: 0 applied, 2 usage, 3 refused (vendor block, stale snapshot, wrong state), 1 failure. Local setup: `pnpm db:dev-roles`
(local profile only, idempotent) sets the dev password of `dbos_sys` from `.secrets/dbos_sys_db_password` and creates the
LOGIN role `ops_local` with `GRANT ops_admin TO ops_local WITH INHERIT FALSE, SET TRUE` (the CLI uses an explicit
`SET LOCAL ROLE ops_admin`; the login itself holds no privilege). Password: `.secrets/ops_local_db_password` (default
`dev_ops_local`); export `OPS_DATABASE_URL=postgres://ops_local:<password>@localhost:5432/<db>`. No LOGIN role or
password is ever created by a migration (`pnpm db:verify` rejects password literals in migrations from 0007 on); in
production the `dbos_sys` password and the human ops logins come from the secret store.
Alert dedupe (`CLAIM_STALE`, `MANUAL_PAYOUT_BACKLOG`, `OBLIGATION_AGED`) is in process memory: after a restart or on another replica the same alert repeats once (deliberate: a duplicate P0 is harmless, a lost one is not).

Run `pnpm db:dev-roles` once after creating a fresh local cluster (before the integration tests or `pnpm dev`).

```sh
PROMETHEUS_VAULT_DIR=/abs/vault pnpm smoke:t4     # gate 9: <18 student -> intake -> quote -> parent link -> pay -> receipt -> chain-verify
PROMETHEUS_VAULT_DIR=/abs/vault pnpm smoke:t5     # T5 gate 9: referral -> WF-02 -> paid swap -> real sandbox (TD3 / ID-1 / e-Apostille) -> essay -> Stage 6 -> Scenario A -> erasure
PROMETHEUS_VAULT_DIR=/abs/vault pnpm smoke:t6     # T6 gate 9: outbox, VÕS § 55, Telegram, WF-21 timers (needs the vault: step 1 imports the golden records from it)
PROMETHEUS_VAULT_DIR=/abs/vault pnpm smoke:t5:rekey  # after a sandbox image bump: re-measures the fixtures (tests/e2e/fixtures/smoke-t5/manifest.json) and the cassette hashes
pnpm --filter @prometheus/core chain-verify        # exit 0 only when both compliance chains verify
pnpm --filter @prometheus/core eval:intake         # offline evals (T8 P15): also eval:doc-vlm and eval:essay-review; no key, database or network
UPDATE_CASSETTES=1 pnpm test                       # regenerates T3 chat + Q6 eval replay cassettes
```

The Q6 replay eval (`apps/core/test/intake-eval.it.ts`) runs the vendored 30-case corpus (byte-identical to the vault,
SHA-256 pinned, drift-checked by `pnpm test:golden`) through the real chat pipeline against SYNTHESIZED cassettes: it
proves schema / validators / language / safety screens, not model extraction quality (that is the live variant of `eval:intake`, see T8 P15).

## T3 at a glance (pure backend)

| Path                                   | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/copy`                        | COPY-U1 v1.6 (117 keys) imported VERBATIM (`pnpm copy:import` / drift check `pnpm copy:check`, both need `PROMETHEUS_VAULT_DIR`): source path, section and SHA-256 per locale string; `copySha256()`, `renderCopy()`; `i18n-lint` runs in `pnpm lint`. `@prometheus/copy/strings` is the browser-safe entry (the catalogue and `copyString` / `renderCopyString`; no kernel, no `node:*`, proved by an import-graph test)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `apps/core/src/modules/identity`       | Google / Apple OIDC (single-use server nonces), email OTP + magic link (Mailpit locally), ES256 access JWT + rotated refresh families, 15s Profile Gate (`http/profile-gate-exemptions.ts`), consents, Telegram link, U-2 delete via `identity.delete_account_cascade` (S1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `apps/core/src/modules/commerce` (U-2) | `DELETE /api/v1/account` (5 / 15 min): `ProfileService` owns the sequence `AccountEraser.prepare` (D1 flag, quote cleanup outside L0, D2 closes, D3a predicate) -> cleanup hooks -> `AccountEraser.finalize` (D3b: `L0 -> L1 FOR UPDATE -> every order FOR UPDATE`, then separate statements: flag + predicate, credits ended, `compliance.redact_for_account_delete`, order anonymised, identity cascade); refusals are `409 ACCOUNT_DELETE_PAYMENT_IN_FLIGHT` with the typed member `blocked_reason` (`SETTLEMENT_IN_FLIGHT` / `MANUAL_REFUND_PENDING` / `OPEN_PAYMENT_DISPUTE`; `detail` is a hint only); the DSR clock starts whenever a refund is owed (P0 only when it newly starts) and `D-CLEAR`, the day-20 escalation and the P1 `ACCOUNT_DELETE_BLOCK_RESOLVED` run in `settlementAudit` (`DeletionAudit`). Proof: `apps/core/test/erasure-gate-race.it.ts`, `erasure-premerge.it.ts`, `erasure-problem.test.ts` |
| `apps/core/src/modules/intake`         | intent router, SERIALIZABLE voice slot / quota (B5 caps), ElevenLabs mint + tool / post-call webhooks, durable WF-11 on DBOS `dbos_core`, chat intake (`RTE-intake.chat`), USER_EDITED precedence, `/complete` -> persisted matches                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `apps/core/src/modules/matching`       | persisted `matching.eligibility_match`: `GET /api/v1/matches`, `POST /api/v1/matches/:id/shortlist`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `apps/core/src/composition`            | `prod.ts` (real adapters; can never reach `infra-adapters/local/**`, dependency-cruiser) and `dev.ts` (mock-oidc, Mailpit, Turnstile test fake, voice fake)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `apps/core/src/http/route-table.ts`    | the only way routes are registered: audience-derived auth, profile gate and idempotency                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `deploy/compose`                       | adds `mailpit` (SMTP 1025 / HTTP 8025) and `mock-oidc` (8090; JWKS + test-only ID-token minting)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

```sh
pnpm secrets:init-local       # also generates the T3 peppers, ES256 JWK and voice webhook / tool secrets
PROMETHEUS_VAULT_DIR=/abs/vault pnpm test:golden   # incl. intake-voice-chat.it.ts + curator-t3-upgrades.it.ts
PROMETHEUS_VAULT_DIR=/abs/vault pnpm smoke:t3      # gate 9: OTP + OIDC -> profile gate -> voice WF-11 -> matches -> U-2
pnpm --filter @prometheus/wiki-curator unquarantine --layer CITY --node PL-WARSAW --depth BASELINE --actor ops.alice --reason "verified on the official page by ops"
pnpm --filter @prometheus/wiki-curator eval:wiki-live   # manual AI_MODE=live benchmark (dry run), never in CI
```

T3 environment (local defaults in `scripts/env.mjs`): `MOCK_OIDC_URL`, `GOOGLE_OIDC_CLIENT_IDS`, `APPLE_OIDC_CLIENT_IDS`,
`MAILPIT_SMTP_HOST` / `MAILPIT_SMTP_PORT` / `MAILPIT_HTTP_URL`, `APP_PUBLIC_ORIGIN` (magic links; the student app), `PUBLIC_SITE_ORIGIN` (the apex: mailbox pages `/{locale}/unsubscribe/#u=` and `/{locale}/reminders/mute/#m=`, the one-click unsubscribe endpoint; defaults to `https://<PUBLIC_BASE_DOMAIN>`; outside the local profile `APP_PUBLIC_ORIGIN` is required and a loopback origin on either is a boot refusal), `CLIENT_IP_HEADER`
(trusted proxy IP header, e.g. `cf-connecting-ip`), `VOICE_MAX_CONCURRENT` / `VOICE_PLAN_CONCURRENCY` (25),
`VOICE_COLD_TRAFFIC_MODE` (`ALLOW`, enforced at session start too), `ACTIVE_SEASON` (`2027-FALL`), voice
reconciliation (review cycle 2): `VOICE_RECONCILE_GRACE_SECONDS` (300), `VOICE_REDRIVE_AFTER_SECONDS` (90000),
`VOICE_VENDOR_RETRY_BASE_MS` / `_MAX_MS` / `_TOTAL_MS` (1 s doubling, <= 1 h per wait, ~24 h), `VOICE_WEBHOOK_AWAIT_MS`
(5000), `CORE_SWEEP_INTERVAL_MS` (60000: reconciler + credential TTL purge in the server process).

Voice accounting (T3 review V1): a call is RESERVED inside the SERIALIZABLE slot acquisition (calls + worst-case
seconds + USD on `econ.call_budget` `voice:<slot id>`), refunded only on MINT_FAILED, reconciled by WF-11 from the
HMAC-verified post-call, and charged as a FULL call when no verified post-call arrives (the sweeper then finds the
conversation through the vendor by its server-side correlation id, meters and deletes it). The client receives only
`{ session_id, conversation_token, voice_agent_profile, slot_expires_at }`; the duration cap is the vendor agent
setting: one fixed agent per profile x call kind (FREE 480 s, RETRY 435 s, BONUS 465 s), picked server-side at mint,
client overrides disabled. An unverifiable agent policy disables VOICE only (`503 VOICE_UNAVAILABLE`, P1
`VOICE_POLICY_UNVERIFIED`, re-verified every sweep); the core, auth and chat stay up. Attribution reads only the
server-set `metadata.participant_name`, never the client SDK `user_id`. A verified conversation that cannot be
attributed to its own slot fails closed: metered under `voice:unattributed:<conversation id>`, purged at the vendor
(durable workflow) and raised as P1 `VOICE_UNATTRIBUTED_CONVERSATION`; a second conversation on one token also
charges the applicant one extra full call. A slot with no vendor conversation meters its reservation (P1
`VOICE_NO_VENDOR_CONVERSATION`). The sweeper lists each profile once per sweep, following the vendor cursor. Chat: 40 turns per session, 3 sessions and $0.25 per applicant
per UTC day. Migration `2026112900004_t3_hardening.sql` (additive; 0003 stays verbatim) pins `search_path` on every
app function, makes the minor-notice hash immutable and grants `ops_correct_applicant_profile` to `ops_admin` only.

APPLICANT_PII model endpoints are host-bound:
`OPENAI_PII_ALLOWED_HOSTS` (default `*.openai.azure.com,*.cognitiveservices.azure.com`; `api.openai.com` only if listed)
and `VERTEX_PII_ALLOWED_HOSTS` (default `*-aiplatform.googleapis.com,aiplatform.googleapis.com`); the consumer Gemini
API is always refused for applicant data. Production adapter config is the capability toggles of `loadProdCoreConfig` (`MAIL_PROVIDER=resend|smtp|none`, `VOICE`, `PAYMENTS`, `TELEGRAM`, `GOOGLE_OIDC`, `APPLE_OIDC`, `TURNSTILE`; see `packages/config/src/vendors.ts`); secrets via SecretsPort only.

## T2 at a glance

| Path                            | Purpose                                                                                                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/ai`                   | ModelRouter (route policy, GR-AI-009 family exclusion, PII gating, atomic `econ.call_budget` reservation, ledger), untrusted-text fencing, hash-locked prompts, OpenAI / Gemini / replay adapters |
| `apps/wiki-curator/src/curator` | validators, publish gate, 404 healer, Slice Card compiler, materializer, DBOS workflows, golden importer (`golden-mapping.ts` = the only fixture interpretation)                                  |
| `apps/core`                     | `matching` module (pure L1 engine, L2 pg_trgm/pgvector, L3 boost limited to L1 results) + Hono dev server; connects ONLY as `app_core`                                                            |
| `cassettes/`                    | committed replay cassettes (`AI_MODE=replay` default: zero API keys); regenerate with `UPDATE_CASSETTES=1 pnpm test`                                                                              |
| `tests/e2e`                     | golden-record gates (6/7) and `smoke-t2.ts` (gate 9); need `PROMETHEUS_VAULT_DIR`                                                                                                                 |

```sh
pnpm test                    # unit (no infrastructure)
pnpm test:it                 # integration (stack up)
PROMETHEUS_VAULT_DIR=/abs/vault pnpm test:golden   # golden fixtures from the vault (gates 6, 7)
PROMETHEUS_VAULT_DIR=/abs/vault pnpm smoke:t2      # gate 9 end to end
pnpm --filter @prometheus/wiki-curator import-golden  --file /abs/golden.json
pnpm --filter @prometheus/wiki-curator verify-target  --target <program>:<season>
pnpm --filter @prometheus/wiki-curator build-baseline --season 2027-FALL --batch <id> --all
pnpm --filter @prometheus/core start                 # POST /api/v1/dev/match on 127.0.0.1:8787
```

Wiki evidence rules (review cycle 2, coordinator rulings P1/P2):

- **AI-curated rows** (WF-03, WF-19): every required path of the layer must be backed by a validator-passing
  verbatim citation (exact, ancestor or descendant path), and no required path may be abstained; otherwise the row
  is never matchable (`program_season_spec` not ACTIVE; other layers QUARANTINED). Identity (node key, country,
  parent university, origin keys) is bound to the crawl target, and a model can never emit the `**` wildcard.
- **Golden rows** keep the Architect-ruled evidence: each uncited required path is listed with its ruling in
  `golden-mapping.ts` (`rulingCovered`), recorded as `evidence_basis = ARCHITECT_RULING` in the revision. A new
  uncited path fails the import.
- **Quarantine is sticky**: no workflow re-activates a QUARANTINED node (human/ops clearance only).
- `build-baseline` only processes targets with a bound node key (PROGRAM targets, or `--target` plus
  `--node-key`); other targets report `UNBOUND_TARGET`.

T2 environment (defaults applied by `scripts/env.mjs`): `AI_MODE` (`replay` | `live`; live keys come from
`.secrets/openai_api_key` / `gemini_api_key`), `AI_CASSETTE_DIR` (`<repo>/cassettes`), `VALKEY_URL`,
`CORE_HTTP_PORT` (8787), `MATCHING_EMBEDDINGS` (`off`), `OPENAI_PII_ALLOWED_HOSTS` / `VERTEX_PII_ALLOWED_HOSTS`
(see T3 above; replaces the T2 `OPENAI_PII_EU_HOSTS`), `PG_SSLMODE` (`disable` locally, `verify-full` elsewhere). `pnpm db:migrate` also provisions the DBOS system schema
`dbos` with the migrator role (runtime roles never run DDL).

## Layout

| Path                            | Purpose                                                                                               |
| ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `packages/kernel`               | UUIDv7 `IdGen`, `canonicalJson`, `sha256Hex`, `ClockPort`, `Result<T,E>`, `EU27_ISO2`                 |
| `packages/config`               | Zod-validated env loader (`INFRA_PROFILE=local\|azure`)                                               |
| `packages/contracts`            | Zod 4 schemas: seed file, crawler DTOs, snapshot metadata, crawl outcomes                             |
| `packages/infra-ports`          | `BlobStorePort`, `SecretsPort`, `CachePort`, `HttpFetcherPort`, `JsRendererPort`, `PdfExtractorPort`  |
| `packages/infra-adapters/local` | MinIO/S3 blob store (conditional put-if-absent), `.secrets/` file secrets, Valkey cache               |
| `packages/infra-adapters/azure` | Azure Blob store adapter (interface-complete; composed in T8)                                         |
| `packages/db`                   | Kysely factory per DB role (`connectAs` verifies `current_user`), `withSerializable`, generated types |
| `apps/wiki-curator`             | Isolated wiki worker, connects **only** as `wiki_writer`: crawler, snapshot store, seed + crawl CLI   |
| `db/migrations`                 | dbmate migrations (T1 migration is verbatim from ENG-T1 §2)                                           |
| `db/schema.sql`                 | auto-dumped schema (incl. GRANT/REVOKE role contract), diff-checked by `pnpm db:verify`               |
| `deploy/compose`                | local stack: pgvector pg17, valkey 8, MinIO + bucket init, `fixture-sites` test server                |

## Prerequisites

Node `>=24`, pnpm 12, Docker (Compose v2). Then:

```sh
pnpm install
node apps/wiki-curator/node_modules/playwright/cli.js install chromium-headless-shell   # Tier 2 browser
pnpm secrets:init-local     # writes dev-only .secrets/{wiki_writer_db_password,app_core_db_password,s3_secret_access_key}
pnpm stack:up               # docker compose up -d --wait (zero cloud credentials)
pnpm db:migrate             # dbmate up + dump db/schema.sql + regenerate Kysely types
```

## Environment

There is no `.env` file. Repo tooling (`db:*`, `test:it`, `smoke:t1`, the curator `seed`/`crawl` package
scripts) fills **unset** variables from `scripts/env.mjs` `LOCAL_DEFAULTS`, which mirror the compose stack, and
refuses to do so when `INFRA_PROFILE` is not `local`. Override any of them in your shell.

| Variable                                                                           | Default (local)                                           | Notes                                                                                                                                 |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `INFRA_PROFILE`                                                                    | `local`                                                   | `azure` is validated but not composable before T8                                                                                     |
| `TELEGRAM_BOT_USERNAME`                                                            | `PrometheusEduBot`                                        | bot username without `@`: the `/cmd@bot` suffix and the `t.me` deep link                                                              |
| `PG_HOST` / `PG_PORT` / `PG_DATABASE`                                              | `localhost` / `5432` / `prometheus`                       |                                                                                                                                       |
| `PG_ADMIN_USER` / `PG_ADMIN_PASSWORD`                                              | `postgres` / `postgres_dev`                               | tooling only (migrations, codegen, IT reset)                                                                                          |
| `S3_ENDPOINT` / `S3_REGION` / `S3_ACCESS_KEY_ID`                                   | `http://localhost:9000` / `eu-central-1` / `minio-dev`    | the SCOPED MinIO user; its secret is `.secrets/s3_secret_access_key` (random per checkout, never the root credential)                 |
| `SANDBOX_CONCURRENCY`                                                              | `1`                                                       | T5 cycle 2: size of the sandbox pool = concurrency of the `doc-sandbox` DBOS queue (1-16)                                             |
| `WIKI_SNAPSHOT_BUCKET`                                                             | `wiki-snapshots`                                          |                                                                                                                                       |
| `PUBLIC_BASE_DOMAIN`                                                               | `prometheusedu.eu`                                        | T5: public domain; `pay.`, `app.`, `ops.`, `hooks.` hang off it                                                                       |
| `VAULT_QUARANTINE_BUCKET` / `VAULT_CLEAN_BUCKET` / `VAULT_EXPORTS_BUCKET`          | `quarantine` / `clean-vault` / `exports`                  | T5 / T6 M-A4: the vault's buckets (blob-erasure outbox drainer; `exports` holds the Stage 8 handover archives)                        |
| `SECRETS_DIR`                                                                      | `<repo>/.secrets`                                         | must be absolute                                                                                                                      |
| `VALKEY_URL`                                                                       | `redis://localhost:6379`                                  |                                                                                                                                       |
| `FIXTURE_CANARY_ORIGIN`                                                            | `http://localhost:8089`                                   | raw TCP+UDP egress canary used by the escape ITs                                                                                      |
| `FIXTURE_SITES_ORIGIN`                                                             | `http://localhost:8088`                                   |                                                                                                                                       |
| `ALLOW_LOCAL_FIXTURE_HOSTS`                                                        | `false`                                                   | `true` exempts ONLY the `LOCAL_FIXTURE_HOSTS` hostnames from the private-IP block and the default-port rule; rejected outside `local` |
| `LOCAL_FIXTURE_HOSTS`                                                              | `localhost`                                               | comma-separated fixture hostnames for the exemption above; IP literals and every other host stay strict (live crawls included)        |
| `CRAWLER_USER_AGENT`                                                               | `PrometheusWikiCurator/0.1 (official-source snapshotter)` | honest UA for both tiers                                                                                                              |
| `PROMETHEUS_VAULT_DIR`                                                             | —                                                         | absolute vault path; `smoke:t1` reads `engineering/fixtures/seed-5country-targets.json` from it                                       |
| `LIVE_CRAWL`                                                                       | `0`                                                       | `1` adds a bounded live crawl (3 pages) to `smoke:t1`; informational, never a gate                                                    |
| `PG_PORT`, `VALKEY_PORT`, `MINIO_PORT`, `MINIO_CONSOLE_PORT`, `FIXTURE_SITES_PORT` | 5432/6379/9000/9001/8088                                  | compose host ports, if occupied                                                                                                       |

## Commands

```sh
pnpm build && pnpm typecheck && pnpm lint     # tsc, ESLint (type-aware), dependency-cruiser, the getFile fitness scan, psl:verify (Public Suffix List sha and age), Prettier
pnpm db:migrate | db:rollback | db:verify     # verify: up/down/up on a scratch DB; schema.sql + types must match
pnpm test                                     # unit tests (no infrastructure)
pnpm test:it                                  # integration tests: needs `pnpm stack:up`; resets <PG_DATABASE>_it; PERF_GATE=1 adds the wall-clock bounds (quiet host only)
PROMETHEUS_VAULT_DIR=/abs/path/to/vault pnpm smoke:t1     # exit gate 8

pnpm --filter @prometheus/wiki-curator seed  --file /abs/path/seed-5country-targets.json
pnpm --filter @prometheus/wiki-curator crawl --target polimi:msc-cse:2027-FALL      # or --all
```

Tests are tagged with the T1 exit gate they prove (`[T1-G3]` ... `[T1-G8]`).

## Crawler behaviour (ENG-T1 §3)

- **Single guarded egress** (`crawler/guarded-http.ts`): every network request of both tiers is one guarded hop:
  allowlist pre-check (documents) and resolved-address pre-check (private, loopback, link-local, CGNAT,
  multicast, reserved, test nets; IPv6 6to4 / NAT64 / IPv4-translated / Teredo / IPv4-compatible blocked
  outright, IPv4-mapped decoded), re-checked at socket connect time (DNS-rebinding defence), 15 MB cap on raw
  and decoded bytes, caller-owned deadline. Only default ports 80/443 (fixture hosts excepted locally).
- **Tier 1** (undici): redirects followed hop by hop through the guard; one 15 s deadline over all hops + body.
  PDFs (content-type or `%PDF-` magic) go to pdf.js, never Playwright. 404/410 -> `MISSING_SOURCE_404` row.
  Escalate to Tier 2 iff host is `JS_CATALOG` or Tier 1 clean text < 500 chars.
- **Tier 2** (Playwright Chromium), three independent containment layers (`crawler/browser-hardening.ts`):
  1. `context.route` serves every request of every page through the guarded client; documents (main frame +
     iframes) must be allowlisted, sub-resources must be public; main-frame redirects are re-navigated after a
     guard check; popups are closed; `routeWebSocket` closes every WebSocket before it connects;
  2. an init script removes WebRTC (`RTCPeerConnection`, `webkitRTCPeerConnection`, `RTCDataChannel`, ...),
     `WebTransport` and `WebSocketStream` from every frame before page scripts run;
  3. Chromium's only proxy is a local fail-closed black hole (`crawler/egress-blackhole.ts`, implicit loopback
     bypass removed), with QUIC, non-proxied WebRTC UDP, DNS prefetch and background networking disabled, so
     anything that still dials out (e.g. from a worker) reaches nothing.

  Per render: `domcontentloaded` + `networkidle` (cap 10 s), one 25 s deadline, at most 250 requests and 50 MB
  in total (`RENDER_BUDGET_EXCEEDED`), and rendered HTML capped at 15 MB. No stealth plugins, no CAPTCHA
  solving: challenge gates become `WAF_CHALLENGE_DETECTED`.

- **Local fixture exemption** is host-scoped (`LOCAL_FIXTURE_HOSTS`) and context-scoped: it applies only to the
  crawl target's own requests (Tier 1, and the requests of a page whose own host is a fixture host), never to
  sub-resources of any other page. So `LIVE_CRAWL=1` pages cannot reach local services.
- **Resilience:** an error while capturing one URL becomes `NOT_FETCHED / CAPTURE_FAILED` and the crawl goes on;
  `crawl --all` isolates per target (`TARGET_FAILED`, exit 1 at the end). HTML and PDF extraction run in a fresh
  worker thread (`crawler/extraction-sandbox.ts`) with a heap limit and a hard wall-clock limit enforced by
  `worker.terminate()`: 20 s for HTML, 60 s for PDF, failing as `EXTRACTION_FAILED`. DOM nesting beyond 256
  levels is flattened to text, and PDFs above 2,000 pages are refused.
- HTML extraction never assumes `<main>`; strips chrome; data tables become pipe-delimited Markdown.
- Links: all allowlisted `href`s (local-language paths included), normalised (no `#fragment`, no `utm_*`),
  never synthesised. BFS order comes from the `LinkSelectorPort` (deterministic keyword scorer in T1); the runner
  only accepts selector output that was actually harvested.
- Snapshots are content-addressed in `wiki-snapshots`: `raw/<sha256>.(html|pdf)` (stored with the original
  `Content-Type`, so the source charset is preserved), `text/<sha256>.txt`; existing objects are never
  re-uploaded, each fetch still records a `wiki.source_snapshot` row.
- `smoke:t1` crawls a per-run nonce page (run #1 must write new blobs, run #2 must reuse them) and deactivates
  its fixture target afterwards.

## T8 P2: migration 0034 (the ops-api stops inheriting `app_core`)

- **Roles are cluster-wide.** 0034 and `pnpm db:dev-roles` revoke `app_core` from `ops_api_server` for EVERY database on the Postgres. On the shared dev Postgres, run `pnpm db:migrate` on each database you use (and `pnpm db:dev-roles` once) BEFORE starting its ops-api; a database still at 0033 has an ops-api that answers 500 until it is migrated. `smoke:t1..t7`, the integration tests and `db:dev-roles` need the databases they touch (`prometheus`, `prometheus_it`) at 0034.
- **Developing a migration that changes roles: use a throwaway Postgres.** `PG_PORT` points dbmate and the tests at it and `PG_CONTAINER=<container name>` points `db.mjs` (`pg_dump`, `psql`) at the same container instead of the compose `postgres` service, for example `docker run -d --name prometheus-probe-pg -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=<dev password> -e POSTGRES_DB=prometheus pgvector/pgvector:pg17 -c max_connections=300`, then `PG_PORT=55432 PG_CONTAINER=prometheus-probe-pg PG_DATABASE=prometheus_probe pnpm db:migrate`. Remove it by name when done. Check all three variables before every `db:*` command.
- **The ops-api's rights are the ceiling of ADR-S-T8-12 (as amended by the grants ruling).** A missing right is a 42501 in an ops IT; it is fixed by a per-statement grant named in the migration comment or by a definer, never by re-inheriting. `apps/core/test/ops-api-noinherit.it.ts` proves the negatives and that every mutation route of `ADMIN_ROUTES` has an IT run as the real login. `pnpm db:verify` asserts the post-conditions (`assertT8OpsApi`) and the 0034 down.
- **Rolling back 0034 (and `db:verify`, which rolls everything back) refuses the shared dev Postgres.** The 0034 down re-grants `app_core` to the ops-api login for every database on the cluster while it runs. `db.mjs rollback` at 0034, `db:verify` and the ITs that call them stop with `ROLLBACK_0034_ON_SHARED_CLUSTER` unless `PG_CONTAINER` names a throwaway container, `CI=true`, or `ALLOW_SHARED_ROLE_ROLLBACK=1` is set. `db:verify` and `rollback-preflight.it.ts` also put the 0034 role state back in a `finally`, and assert the membership after the down.
- **Probe container for rollbacks (`rollback-preflight.it.ts`, `db:verify`).** `docker run -d --name prometheus-probe-pg -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=<dev password> -e POSTGRES_DB=prometheus pgvector/pgvector:pg17 -c max_connections=300`, then `PG_PORT=55432 PG_CONTAINER=prometheus-probe-pg pnpm db:migrate` and `pnpm db:dev-roles` (the file needs the `ops_api_server` login) and `PG_PORT=55432 PG_CONTAINER=prometheus-probe-pg pnpm db:verify` and `PG_PORT=55432 PG_CONTAINER=prometheus-probe-pg pnpm exec vitest run --project it apps/core/test/rollback-preflight.it.ts` (and `docker rm -f prometheus-probe-pg` when done). `rollback-preflight.it.ts` decides with the same `mayRollBack0034` as `db.mjs` and SKIPS visibly (a console warning) on the shared cluster; it never sets `ALLOW_SHARED_ROLE_ROLLBACK`.
- **The preflights of 0034 and 0035 treat a database as scratch only by name AND emptiness** (an `_it` / `_migcheck` name and zero orders).
- **Every function created by 0034 or later is executed by an IT** (`migration-function-coverage.test.ts`): the image has no plpgsql_check, so a body that cannot run is caught by requiring a test that runs it.
- **Route success evidence (gate R3).** Run the ITs that use the real-login harness with `OPS_ROUTE_SUCCESS_LOG=<file>` set (`grep -lE "admin-route-it|ops-api-it" apps/core/test/*.it.ts`), then `pnpm exec tsx apps/core/test/support/check-route-success.ts <file>`: it exits 1 and names every ops-api route (GET included, the DENY_ALL one excepted) that never answered 2xx as `ops_api_server`.
- **The trace guard ranks implicit write locks outside L0.** A bare `UPDATE` / `DELETE` of a ranked table in a transaction without L0 is an acquisition of its level (unless that level was locked earlier in the transaction); the L4 / L5 after L6 exemption holds under L0 only.

## T8 P9b: `trace:check` (the commerce transaction guard) is a required step

- **What it is.** `pnpm trace:check [--runs N]` runs the unit controls of the guard and then the four guard ITs (`commerce-tx-guard{,-vat,-campaign,-ops}.it.ts`): lock order L0 to L1 to L2 to L6, no vendor call while L0 is held, statement budget at 2 and 8 items (no N+1), and every transaction compared with the hand-reviewed baselines in `apps/core/test/sql-trace/*.json`. It needs Postgres, Valkey and MinIO only (`docker compose -f deploy/compose/compose.yaml up -d --wait postgres valkey minio`, then `docker compose -f deploy/compose/compose.yaml run --rm minio-init`) and takes about 25 seconds. Required before any commit that touches `apps/core/src/modules/commerce`, `packages/db` or `db/migrations`. A gate needs `--runs 10`.
- **It is automatic.** CI job `trace-guard` runs it on every push and pull request (the manual `integration` job is no longer the only place it runs), then fails on `git diff -- apps/core/test/sql-trace`.
- **What it is not.** It is not a deadlock net: equal-level order, `FOR UPDATE OF`, foreign-key implicit locks, statements outside `runTx` and branches no scenario runs are invisible to it (reviewer R3 M-3). A change in those shapes needs its own concurrency IT.
- **Every diff under `apps/core/test/sql-trace` must be named and explained** in the commit message and in the hand-back: which scenario, which statement, why the architect's plan wants it. A baseline is a statement of intent, never a fixture to regenerate. `pnpm trace:update` rewrites them; read `git diff apps/core/test/sql-trace` line by line afterwards.
- **`UPDATE_TRACE_BASELINES=1` and `node scripts/sql-trace.mjs update` are refused when `CI` or `GITHUB_ACTIONS` is set** (`BaselineUpdateInCiError`, test `commerce-tx-guard-ci.test.ts`), and the CI job fails at its first step if the variable exists at all.
- **A probe stack instead of the shared one.** Commands without `-p` run against the shared project `prometheus`. To run the guard on its own copy: `docker compose -f deploy/compose/compose.yaml -p prometheus-probe-ci up -d --wait postgres valkey minio` with `PG_PORT`, `VALKEY_PORT`, `MINIO_PORT`, `MINIO_CONSOLE_PORT` set to free ports, `docker compose ... -p prometheus-probe-ci run --rm minio-init`, then `PG_CONTAINER=prometheus-probe-ci-postgres-1 PG_DATABASE=prometheus_<x>_it` and the same four port variables around `pnpm trace:check`. `PG_CONTAINER` is required: without it `db.mjs` shells into the shared `postgres` container.

### T8 P9b: role-level timeouts of the ops-api login (reviewer R3 M-4)

`pnpm db:dev-roles` now sets three bounds on `ops_api_server` (`scripts/db.mjs`, `OPS_API_SERVER_TIMEOUTS_SQL`): `statement_timeout = 10s`, `lock_timeout = 5s`,
`idle_in_transaction_session_timeout = 5s`. Each equals the largest bound a legitimate ops transaction already sets for itself in the `tx.ts` prelude (DEFAULT class: statement 10 s;
COMMERCE: lock 3 s; every class: idle 5 s), so no legitimate route is cut earlier than its own prelude would cut it. The point is the raw session: any login in `ops_api` can take
the L0 advisory lock `(7401, 1)` that every checkout waits on, and a session that goes quiet while holding it is now killed by the server after 5 s, which releases L0
(`apps/core/test/ops-api-role-timeouts.it.ts`, with a control login without the bounds that keeps L0).

These bounds stop STUCK CODE only. A compromised login can `SET` them to 0 for its own session, so they are not a defence against an attacker (ARCHITECT-D1-L0-RULING.md); that is the job of the core's L0 watchdog (T8 P13b, below).

Not set, on purpose: `transaction_timeout`. `connectAs*` refuses a login whose session value is not `0` (`assertNoSessionTransactionTimeout`; a running timer cannot be shortened by
`SET LOCAL` on PG17). So a session that keeps issuing statements keeps L0 for as long as it does. The IT pins that; what ends such a session is the core's
lock watchdog (T8 P13b and P17.2, below), not a role setting.

What T8 P5 must do in production provisioning: apply the same three `ALTER ROLE <ops-api login> SET ...` statements to the production ops-api login (roles are cluster-wide, so they are
provisioned with the roles, not by a migration), and run `ops-api-role-timeouts.it.ts`-equivalent verification (`SELECT rolconfig FROM pg_roles WHERE rolname = '<login>'`) as a deploy gate.
Role changes are cluster-wide: test them on a `prometheus-probe-*` stack, never the shared one.

## T8 P13b: migration 0041 (the core verifies every step-up; the lock watchdog)

- **A step-up needs the core.** The ops-api checks the assertion, submits it (`ops.step_up_submission`) and waits up to 5 s; the core's job `step-up-verify` (every 250 ms, as `app_core`) checks the signature again and records PASS or FAIL (`ops.step_up_verification`); `ops.consume_webauthn_challenge` refuses a STEP_UP without a PASS for exactly those bytes. With the core stopped, sign-in and reads work and every step-up action answers 403 `STEP_UP_REQUIRED` with the security event `NOT_VERIFIED_BY_CORE`; nothing is consumed. Local use of the back office therefore needs both processes, on the same `OPS_ORIGIN`.
- **A submission that fails is a P0** (`STEP_UP_ASSERTION_INVALID`, one open ticket): the ops-api checks an assertion before it submits it, so an honest one never fails in the core.
- **Rollout order: migration 0041, then the new core, then the new ops-api.** From the migration until both are up, step-up actions fail closed (403, nothing consumed). Everything else works. There is no switch that lets an unverified step-up through. Rolling the application back without the migration leaves step-up actions refused; roll back 0041 too to restore them.
- **Every consumer of a step-up is bound to the signed payload** (`ops.assert_step_up_bound(admin, challenge, action, canonical JSON)`). A new definer that takes a step-up uses it and gets a row in `apps/core/test/t8-p13b-payload-binding.it.ts`, which compares its table with the catalog and fails by name on a function it does not know.
- **Fences.** The ops-api login inserts only `STAGE6_SUBMITTED` into `compliance.checkout_attestation_log`, and only the Telegram push of a stored staff message into `msg.outbox`. In `apps.due_timer` it inserts only `COMMERCE_DRIVE`, `CREDIT_EXPIRY` (the trigger sets `run_at` from the credit) and the first `PORTAL_CHECK_7D` of a submitted application, moves or fires only a drive, and cancels only an application's own timers (`DUE_TIMER_ROW_FORBIDDEN`, `DUE_TIMER_UPDATE_FORBIDDEN`). An ops route that arms or cancels another kind needs its shape in these two functions and in `t8-p13b-fences.it.ts`.
- **Obligations and checklist items (migration 0042).** The ops-api login inserts into `commerce.settlement_obligation` only the row its own routes write, dedupe key and status included (`OBLIGATION_KIND_FORBIDDEN`, `OBLIGATION_ROW_FORBIDDEN`): a manual refund under `refund:ops:<request>`, a `CLOSE_ORDER` / `MINOR_REATTEST` for an open order of the student whom the same transaction corrected into a minor, and the mail about one refund (0043, below). On `apps.checklist_item` it inserts only what the blueprint asks of a minor, for that same student (`CHECKLIST_ITEM_FORBIDDEN`), and `is_mandatory` only goes from false to true (`CHECKLIST_MANDATORY_ONLY_ADDED`), for that student too (0043). A new ops route that writes one of these needs its shape in the trigger and in `t8-r5-ops-fences.it.ts`.
- **Takeover, staff messages and refund mails (migration 0043; migrate first, then deploy).** The ops-api login creates no `msg.conversation_thread` and writes only its `last_message_at`: a takeover is one call of `msg.api_set_takeover`, which proves the signed payload. In `msg.conversation_message` it inserts only a staff message (`OUTBOUND_HUMAN` on `OPS_CONSOLE` under an `ops:` key; the server sets the time), else `MESSAGE_ROW_FORBIDDEN`. A refund mail (`mail:manual:<refund>`, `mail:failed-refund:<refund>`) needs evidence of the same transaction (the `OPS_MAIL_RESEND` step-up for exactly this mail, or the SETTLE of the refund) and a refund for which it is true: `manual` for one in `MANUAL_PAYOUT_REQUIRED`, `failed-refund` for a `SUCCEEDED` full refund of a `FAILED` order. A signed resend for any other source is 409 `STATE_CONFLICT` / `MAIL_SOURCE_NOT_ELIGIBLE`, and the step-up is not spent. An ops-api older than 0043 cannot open or close a takeover against it.
- **The rest of the ops-api's write surface (migration 0044; migrate first, then deploy).** Triggers hold every raw write of the login to what its routes do, each refusal a 42501. `apps.application`: the readiness follows the checklist, `SUBMITTED` needs the student's generated pack and a closed checklist, `CANCELLED_INELIGIBLE` only from `OPS_REVIEW_REQ`, a re-resolve only of a run dead for 40 minutes (`APPLICATION_TRANSITION_FORBIDDEN`). `apps.checklist_item`: a waiver by an active admin whose role may, or the effects of a document override of the same transaction (`CHECKLIST_ITEM_FORBIDDEN`). Correction requests, the `STAGE6_SUBMITTED` attestation, curator requests, tickets and the audit log each have theirs; the login chooses no `id` and no `created_at` of an audit row.
- **Who may cancel a page (migration 0045).** A page about a problem is cancelled only by a party it is not about. Claiming or closing a P0 / P1 of the core in the back office before the sweep has paged it leaves the page owed for 24 hours (`ops_moved_unpaged_at`); a ticket the core resolves itself in that minute is still not paged. A ticket the ops-api raised (`raised_by_ops`) cannot hold a key against the core: there is one open ticket per key and origin, so the inbox may show two, and `ops.raise_ticket_once` ignores the one of the ops-api. A raise of the core waits for no lock the ops-api can hold for more than 1 s. The dispatcher sends the tickets of the core first, and those of the ops-api count in a page budget of their own (`scope_key = 'ops'`) and in no applicant's. A ticket whose verdict or stamp fails is logged (`OPS_ALERT_TICKET_FAILED`), the others are still paged, and the job then fails with the first error. The curator rejection watch runs in the core's sweep (`curatorRejections`), because its P1 says that the ops-api may be compromised. The ops-api login cannot cancel a core page by changing the ticket's status, by squatting its key, or by blocking the raise with a lock. It can still delay pages, and by holding row locks on unstamped core P1 tickets it can cause repeats that use up the non-P0 page budget, so later core P1s arrive as digest counts. P0 pages are not affected. Since 0046 the page record ends the repeats, and the lock watchdog ends the session that holds the rows.
- **The other fences of 0045.** The login deletes only the challenges its purge deletes (`CHALLENGE_DELETE_FORBIDDEN`), adds one `STAGE6_SUBMITTED` row for each submission with exactly the five keys of the writer, and arms a portal check-in at most 8 days ahead.
- **Rollout of 0045: migrate, then the core, then the ops-api. On a rollback the core and the ops-api go back together, then the migration:** the core's query names the new columns, and with only the core rolled back the curator rejection watch would run nowhere (the P0 about a stuck urgent quarantine included). While an older ops-api still runs its own watch, one rejection may page twice. `pnpm db:rollback` (and `rollback-check`) prints `0045 down drops N owed pages` before it runs; the down repeats the number in the PostgreSQL log (`SECURITY_DOWNGRADE`) and dismisses an open ticket of the ops-api whose key also has an open one of the core (`DOWN_0045_TWIN`).
- **The page record and the job claims (migration 0046).** What guards paging and the scheduled jobs of the core is no longer in the Valkey the ops-api shares, and the ops-api login holds no privilege on either table (`pnpm db:verify`). `ops.ticket_page_sent`: a replica claims a page (2 minutes) before it sends it and records it once it is out, so a lock the login holds on the ticket neither repeats the page nor keeps the next ones out of the batch. The record is the truth, and `ops.ticket_mark_alerted` is its one writer; `tg_alert_sent_at` on the ticket is a best-effort stamp for the back office. The function skips a ticket whose row somebody holds (`FOR UPDATE SKIP LOCKED`), so it waits for nobody, and such a ticket shows no stamp although its page went out. `ops.core_job_claim`: WF-15, the telemetry drain and upkeep, the feedback upkeep, the signature watch and the stale-sweep alarm, one row each; `claimed_at` is when the job last started. The cooldown of a buyer after a lock miss lives in the memory of each core replica (`InProcessCooldown`, 3 s, 10,000 entries).
- **Pages about the ops plane** (`WIKI_STEP_UP_REJECTED`, `STEP_UP_ASSERTION_INVALID`, `OPS_LOCK_HOLDER_TERMINATED`, `OPS_LOCK_HOGGED`, raised by the core) use no page budget and are held back by none (`pagesUncounted`). A new category about the ops-api login belongs in that list.
- **Locks that follow each other** on one ticket keep `ops.ticket_auto_resolve` and `ops.raise_ticket` waiting past their `lock_timeout`, which counts per wait. A raise also waits for another core transaction that raised the same key and has not ended. Either way the call ends after about 10 s, as 57014 or 55P03 (5 s, as 57014, inside a commerce transaction), and leaves nothing; a caller treats both as a busy database (503 with Retry-After on a request). The calling job fails and runs again; no page is lost.
- **Rollout of 0046: migrate, then the core.** The older core works on the new schema (it calls the new `ops.ticket_mark_alerted` and keeps its own claims). While an old and a new core sweep side by side a page can go out twice: they do not see each other's claims. On a rollback the core goes back first, then the migration; `pnpm db:rollback` prints `DOWN_0046_PAGE_RECORD SECURITY_DOWNGRADE` with the number of sent pages that go out again.
- **`db/ops-api-write-surface.json` is the list of what the ops-api login may write or execute**, and `pnpm db:verify` fails on a grant or a function without an entry, on a stale entry, and on a guard that is missing or does not fire for that column. A new grant to `ops_api` needs, in the same commit, a `guard` (the BEFORE row trigger, or the text in the function's body that proves its evidence) or `accepted` with the architect ruling it rests on. There is no third answer: an entry that waits for a ruling (`pending`) fails. It covers every privilege but SELECT on tables, columns, sequences (their own list) and schemas, whether the login inherits the role or may only `SET ROLE` to it, and the login is a member of `ops_api` alone. A guard named in a comment of a function does not count.
- **A refused step-up is evidence.** Since 0042 a submission and its verdict outlive the challenge, which the ops-api login may purge (since 0045 an unspent one an hour after it expired, a spent one after 30 days); the core's sweep job `stepUpPurge` deletes both 30 days after the step-up expired. Rolling 0042 back is refused while such a verdict exists.
- **The ops lock watchdog** (`ops-lock-watchdog`, core, every 5 s; until P17.2 it was the L0 watchdog and saw only the commerce mutex): what each session of `ops_api_server` holds, by `pg_locks`. A session is ended through `ops.terminate_ops_session` (0046) with one P1 `OPS_LOCK_HOLDER_TERMINATED` when a rule has held at five looks in a row, the last at least 20 s after the first, so 20 to 25 s after it took the lock. `TRANSACTION`: the same transaction, holding anything (row locks on tickets, a campaign lock, a table it read); an honest ops transaction is cut at 15 s. `ADVISORY`: the same session with an advisory lock at every look, in whatever transactions, because a session-level lock outlives them. So an honest pooled session found with an advisory lock in five different transactions at five looks is ended too (accepted, R5-L1): it loses one request, and `transactions` in the page says how many it was found in. A transaction that holds nothing but its own id is left alone: it blocks nobody.
- **What neither rule ends** is a login that takes short locks without a pause or passes them from session to session. If it held any lock in half the looks of five minutes it is a P0 `OPS_LOCK_HOGGED`: run `ALTER ROLE ops_api_server NOLOGIN`, then end its sessions. `ops.terminate_ops_l0_holder` (0041) is still in the database and nothing calls it.
- **A run of either watch job has 15 s** (`step-up-verify`, `ops-lock-watchdog`): one that takes longer is a failure (`WatchDeadlineError`), and no further run starts until the late one has really ended, so two never overlap.
- **`CURATOR_DOWN`** (core sweep job `curatorDown`, both targets): Wiki work is not progressing. It watches two queues, and `late` in the summary names the late one. **`verification`** (15 minutes): the oldest row of `apps.wiki_verify_request` the curator would still act on, that is, whose node is BASELINE at the requested version and has a crawl target. **`inbox`** (5 minutes): the oldest row of `apps.wiki_curator_request` without an outcome, where the CB-04 quarantine and the allow-list kill switch wait. P1; P0 when any urgent quarantine has waited for 5 minutes, also behind an older request (`WIKI_URGENT_QUARANTINE_STUCK` pages for that request as well: restart the curator, and contain the node by hand). It is one ticket: when the level changes, the ticket of the new level replaces the other, and only after it was raised. The curator is stopped, cut off or stuck, or its verification runs end without a verdict: check its health first, then `WIKI_VERIFY_FAILED_PENDING` and `WIKI_REQUEST_PROCESS_FAILED` in its log. The core closes the ticket when nothing is late and pages again at most once an hour. Both numbers are studio defaults: a change is an architect decision.
- **The production curator serves the verification requests since P17.2b** (`openRequestServer` opens the three loops, `curator-server-prod.ts` runs them). Until then nothing in the production stack did, and a paid buyer's BASELINE node was never verified. `serve-verify-requests --once` is a manual drain; its long-running form is gone.
- **Failure logs of the two security jobs** (`STEP_UP_VERIFY_FAILED`, `OPS_LOCK_WATCHDOG_FAILED`) are written when a job starts failing or fails with another error, again every 5 minutes while it fails, and `..._RECOVERED` when it works again.
- **New cluster-wide role `ops_l0_watchdog`** (NOLOGIN, member of `pg_signal_backend` only, owns the two `ops.terminate_ops_*` functions). Migration 0041 creates it, so the migrating login must be allowed to grant `pg_signal_backend` (a superuser is). The down drops the function and leaves the role.
- **Tests:** `t8-p13b-step-up.it.ts`, `t8-p13b-payload-binding.it.ts`, `t8-p13b-fences.it.ts`, `t8-r5-ops-fences.it.ts`, `t8-ops-write-surface*.it.ts`, `t8-ticket-page-fences.it.ts`, `t8-alert-dispatcher-ticket-failure.test.ts`, `t8-submission-evidence.it.ts`, `fitness/t8-ops-timer-writers.test.ts`, `fitness/t8-ops-thread-writers.test.ts`, `t8-ops-lock-watchdog.it.ts` (about 4 minutes, on the production clock), `t8-watch-deadline.test.ts`, `t8-curator-down.test.ts`, `t8-curator-down.it.ts`, `t8-p13b-security-watch.test.ts`. In the other ops ITs `openOpsApiIt()` runs the real verifier; `withoutCore: true` leaves it out.

## T8 P4: production entries, images, `/readyz`, drain, `prod-image-check`

**Entries** (compiled by `pnpm --filter @prometheus/core build:prod` into `apps/core/dist-prod`, only what the two entries reach):

| Entry                          | Port (env)                   | Secrets                                                                                                                                                   | Image                             |
| ------------------------------ | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `server-prod.ts` (core)        | `8787` (`CORE_HTTP_PORT`)    | `coreSecretNames(config)` in `composition/prod-secrets.ts`: the base list plus the vendor secrets of the toggles that are ON                              | `prometheus/core`, uid `10010`    |
| `ops-server-prod.ts` (ops-api) | `8788` (`OPS_API_HTTP_PORT`) | `OPS_API_SECRETS` (closed list; `OPS_API_FORBIDDEN_SECRETS` are refused by name); its DB password is the file `ops_api_server_db_password`, never the URL | `prometheus/ops-api`, uid `10011` |

- **A refusal is one JSON line on stderr and exit code 2** (`{"event":"BOOT_REFUSED","codes":[...],"issues":[...]}`; a missing secret file is `SECRET_MISSING`); any other failure is `BOOT_FAILED`, exit 1. Nothing falls back: a missing or half-set configuration, a dev-test profile, an `azure` profile (arrives with P16), the IMPRINT gate (`IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN`), a database that says a rehearsal ever ran under `VENDOR_MODE=live` all end the process before it listens.
- **Binds the address in `HTTP_BIND_ADDRESS`** (T8 P5b part 4a replaced the old `0.0.0.0` bind, see below); the compose file must publish neither service (only the edge is published).
- **`/healthz` is liveness** (the app answers it). **`/readyz` is readiness**: `SELECT 1` as the pool's login, Valkey `PING`, and the engine launched (the process listens only after it). `200 {"status":"ready"}`, or `503 {"status":"unready","failed":["database",...]}` (names only, never errors), or `503 {"status":"draining"}`. Each check is cut at 2 s. The image `HEALTHCHECK` calls `/readyz`.
- **Drain** (SIGTERM or SIGINT): readiness turns 503, the background jobs finish the run they are in and stop, the server stops accepting and finishes in-flight requests, the runtime closes, exit 0. Hard limit 20 s (`DRAIN_DEADLINE_MS`): a drain that overruns exits 1. **Give the container `stop_grace_period: 30s` or more.** Node is PID 1 of the image; keep `init: true`.
- **Secrets are files** in `SECRETS_DIR` (mount at `/run/prometheus/secrets`, mode 0400, one file per secret, owned by the service uid). `FileSecretsAdapter` runs in production mode: it refuses a path escape, a group- or world-readable file, a placeholder value and a name outside the allow-list. P5's init must generate, besides the vendor secrets, the ones the core reads even with their vendor off: `resend_webhook_secret`, `telegram_webhook_secret`, `unsubscribe_token_key`, `reminder_mute_key`, `telegram_callback_hmac_key`, `voice_tool_shared_secret`. The Valkey password is in `VALKEY_URL` (`rediss://:<pw>@valkey:6379`).
- **Edge headers.** `CLIENT_IP_HEADER=x-prom-client-ip`; the core reads only `x-prom-client-ip` and `x-prom-country` (`CaddyEdgeContext`), so the edge must strip every inbound `cf-*`, `x-forwarded-*` and test-hook header and write those two.

## T8 P5a: ops alerts, the two-way marker, deployment facts, the Valkey password, the secret set (code only)

| Item                            | Contract                                                                                                                                                                                                                                                                                                                                                                                                               | Where                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `OPS_ALERTS=telegram\|disabled` | Default `disabled`; independent of `TELEGRAM` (the student bot). `disabled` outside `rehearsalOnlyAllowed` is `OPS_ALERTS_DISABLED_FORBIDDEN`. `ops_alert_bot_token` and `ops_alert_chat_id` are named, read and validated only with `telegram`; the "two different bots" check applies when both toggles are on. Format only, no vendor call. The core logs `{"event":"OPS_ALERTS_DISABLED"}` at boot when it is off. | `vendors.ts`, `prod-secrets.ts`, `prod.ts`, `msg-secrets.ts` (`readMsgSecrets` options), `serve/notices.ts` |
| Two-way deployment marker       | `assertDeploymentMarker(vendorMode, marker)`: `live` + true marker is `REHEARSAL_DATA_PRESENT`; `rehearsal` + false marker is `REHEARSAL_MARKER_MISSING`. One boot check, `deploymentMarkerCheck(vendorMode)`, used by the core and the ops-api entries (the curator uses it in P6). `migrate` sets the marker (P5b). `EDGE_MODE` is required in the ops-api production profiles.                                      | `rehearsal.ts`, `serve/boot-checks.ts`                                                                      |
| `DEPLOYMENT_FACTS_MISMATCH`     | Pure: `assertDeploymentFactsAgree({edge, core, 'ops-api'})` over vendor mode, edge mode and domain; `readPartyFacts(env)` reads one party from its (compose-rendered) environment. For the P5c CLI, before `up`.                                                                                                                                                                                                       | `deployment-facts.ts`                                                                                       |
| `valkey_password`               | A secret file for core and ops-api. `VALKEY_URL` is `rediss://host:port` with NO credential in production (`VALKEY_PASSWORD_IN_URL`); the entry joins the secret to it in memory (`withValkeyPassword`). Dev-test is unchanged.                                                                                                                                                                                        | `cache.ts`, `serve/valkey-credentials.ts`                                                                   |
| Secret set                      | `generateSecretSet(config)` returns one entry per name of `coreSecretNames(config)` and `OPS_API_SECRETS` (`{name, origin: 'generated'\|'external', value, services}`), prints and writes nothing. External entries are never overwritten by init; `resend_webhook_secret` is external with a format-valid starter. Not imported by an entry, so not in the images.                                                    | `composition/prod-secret-set.ts`                                                                            |

New refusal codes: `OPS_ALERTS_DISABLED_FORBIDDEN`, `REHEARSAL_MARKER_MISSING`, `DEPLOYMENT_FACTS_MISMATCH`, `VALKEY_PASSWORD_IN_URL`. Tests: `packages/config/test/{t8-profiles,deployment-facts}.test.ts`, `apps/core/test/{prod-entries,prod-composition,t8-p5a-boot,prod-secret-set}.test.ts`.

## T8 P5b (part 1): the migrate image

`apps/migrate` is the `migrate` one-shot of ADR-S-T8-07: the only process that holds the database administrator's secret and the only image with SQL (`/app/db/migrations`, user `10014`). In order: the three logins the migrations create (`app_core`, `wiki_writer`, `dbos_sys`) with their real passwords, `dbmate up`, the DBOS schemas (`dbos`, `dbos_core`), the deployment marker (`VENDOR_MODE=rehearsal` only; refused with `REHEARSAL_ON_LIVE_DATA` while any order has `paid_at`, or any identity or vault table (`STUDENT_DATA_TABLES` in `apps/migrate/src/marker.ts`) holds a row, and the marker is false, except under compose project `prometheus-selfhost-smoke`), role provisioning, the deploy gates (rolconfig of `ops_api_server` carries the three bounds; `ops_admin` sealed; no development login), and the negative login test (each `dev_<role>` password must be refused, each real one accepted). One JSON line per step; exit 0, 2 (refusal: `BOOT_REFUSED` with a code) or 1 (crash). Idempotent.

```text
docker build -f deploy/images/Dockerfile --target migrate -t prometheus/migrate:<tag> .
pnpm prod-image-check prometheus/migrate:<tag> --role migrate        # the migration 0001 exemption applies to this role only
```

- **Environment:** `PG_HOST`, `PG_PORT` (5432), `PG_DATABASE`, `PG_SSLROOTCERT` (verify-full is the only mode), `VENDOR_MODE` (`live`|`rehearsal`, default `live`), `PG_ADMIN_USER` (`postgres`), `SECRETS_DIR` (`/run/prometheus/secrets`), `MIGRATIONS_DIR`, `COMPOSE_PROJECT_NAME`.
- **Secret files (0400, owner 10014):** `pg_admin_password`, `app_core_db_password`, `dbos_sys_db_password`, `wiki_writer_db_password`, `tel_ingest_login_db_password`, `ops_api_server_db_password` (24 to 128 characters of `[A-Za-z0-9_-]`, never `dev_...`).
- **Tests:** `apps/migrate/test/migrate.test.ts` (decisions, with controls) and `migrate.it.ts`, which changes cluster-wide roles and therefore runs only against a throwaway container (`PG_CONTAINER=prometheus-probe-*`, skipped otherwise); it also covers `KyselyDeploymentMarker` on a real database.

**Images** (`deploy/images/Dockerfile`, build context = `src/`, allow-list `deploy/images/Dockerfile.dockerignore`):

```text
docker build -f deploy/images/Dockerfile --target core    -t prometheus/core:<tag>    .
docker build -f deploy/images/Dockerfile --target ops-api -t prometheus/ops-api:<tag> .
pnpm prod-image-check prometheus/core:<tag>    --role core
pnpm prod-image-check prometheus/ops-api:<tag> --role ops-api
pnpm prod-image-check:control        # builds deploy/images/test/bad.Dockerfile; exit 0 only if EVERY code is reported against it
```

The base is `node:24-alpine` pinned by digest (`deploy/images/base-digests.json`, the `org.opencontainers.image.base.digest` label). Nothing secret is an `ARG`, `ENV` or label. The build deletes `dist/local` and `dist/testing` of `infra-adapters` and `dist/dev-core.*` of `config` (the dev-test loader, `@prometheus/config/dev`), so an accidental import fails at start. The dev route `POST /api/v1/dev/match` moved to `composition/dev-routes.ts` for the same reason: the byte string `/api/v1/dev/` is in no image. Codes: `IMAGE_LOCAL_FAKE`, `IMAGE_DEV_ROUTE`, `IMAGE_DEV_PASSWORD`, `IMAGE_SOURCE_MAP`, `IMAGE_ROOT_USER`, `IMAGE_UNPINNED`, `IMAGE_SECRET_ENV`, `IMAGE_CASSETTE`, `IMAGE_TEST_HOOK`, `IMAGE_RUNTIME_CONFIG_DEV` (rules: `scripts/prod-image-rules.mjs`, tests `apps/core/test/fitness/prod-image-rules.test.ts`). The same digests serve self-hosted, rehearsal and Azure; the rehearsal label row of the first plan was dropped (A1 H-1).

**Linux-only tests.** `apps/core/test/serve-drain.test.ts` sends a real SIGTERM to a child process (Windows cannot deliver it to node), and `packages/infra-adapters/test/t8-file-secrets.test.ts` covers POSIX file modes. The CI `fast` job runs both on ubuntu in a step of their own and fails if one is skipped or fewer than 45 tests pass; the CI job `prod-images` builds both images, runs `prod-image-check` on them, runs the bad-image control and starts each image with an empty configuration (it must exit 2 with `BOOT_REFUSED`).

## T8 P5b (part 2): configuration, entrypoints and the migrate image, after the early review

Closes the "fix before P5c" findings (R1 early read). Names the edge, compose and the founder CLI must use:

- **Client IP header (H-2).** `EDGE_CLIENT_IP_HEADER = 'x-prom-client-ip'` and `EDGE_COUNTRY_HEADER = 'x-prom-country'` live in `@prometheus/contracts` (`edge-headers.ts`), re-exported by `@prometheus/config`. Core and ops-api require `CLIENT_IP_HEADER=x-prom-client-ip` on every production profile (`CLIENT_IP_HEADER_REQUIRED`, `CLIENT_IP_HEADER_INVALID`). The edge renderer imports the same constant.
- **Operable live profile (H-3).** `MAIL_REQUIRED_FOR_PAYMENTS` (payments on, no mail) and `SIGN_IN_UNAVAILABLE` (no mail and no Google or Apple sign-in); both are legal only under the rehearsal predicate.
- **Country is evidence, not a gate (T8 P11, founder directive 2026-12-17).** Anyone anywhere can pay: neither checkout nor settlement judges the payer's IP or card country, and the boot refusal that required a Cloudflare edge for live payments is gone. The checkout evidence row is still written (always `ACCEPTED`). Only the student's sign-up refuses EU-27 citizenship or residence. The Caddy adapter passes `T1` (Tor) through with `vpnDetected: true`; telemetry stores a non-letter-pair country as NULL.
- **Secrets location.** One `SecretsLocation` (`{kind:'dir'}` or `{kind:'key-vault'}`) from `resolveSecretsLocation`, one `openSecrets(location, allowed)` for core, ops-api and migrate. On `azure` the location is a key vault: `AZURE_KEY_VAULT_URL` and `AZURE_CLIENT_ID` (the managed identity) instead of `SECRETS_DIR`; `SECRETS_KEY_VAULT_UNAVAILABLE` means the vault refused or did not answer; its database URL must carry no password in production (`PG_PASSWORD_IN_URL`), and it takes `PG_SSLMODE` and `PG_SSLROOTCERT`.
- **Secret strength and format.** Passwords, peppers and HMAC keys need 32 characters at read time (`SECRET_TOO_SHORT`, `minimumSecretChars`); the generator refuses a random source that returns the wrong size or one repeated byte. A malformed JWK refuses with `SECRET_FORMAT` and a message that never carries a character of the value (`SecretFormatError`).
- **Rehearsal is local (M-5).** `rehearsalOnlyAllowed` also needs `PUBLIC_BASE_DOMAIN` to be `localhost` or `*.localhost` (`REHEARSAL_REQUIRES_LOCALHOST_DOMAIN`). `EDGE_BIND_ADDRESS` is now a fourth compared fact (`bindAddress`) of `DEPLOYMENT_FACTS_MISMATCH`. Left for compose and the CLI: pass `EDGE_BIND_ADDRESS` (and `CLIENT_IP_HEADER`) to core and ops-api in the shared environment block, and have `up` call `assertDeploymentFactsAgree` with all four facts.
- **Image entries (M-1).** `deploy/images/image-entries.json` lists each image's `CMD` source; the `prod-entry-never-local` rule is built from it, so the whole of `apps/migrate/src/` is covered; `apps/core/test/fitness/image-entries.test.ts` fails when a Dockerfile entry is not listed.
- **Turnstile (M-6).** `buildProdAdapters` re-asserts `rehearsalOnlyAllowed` when Turnstile is off (`TURNSTILE_DISABLED_FORBIDDEN`).
- **Marker IT (H-1).** `apps/core/test/t8-p5b2-marker-boot.it.ts` opens the real core and ops-api runtimes with the real marker check in the four states (scratch databases `prometheus_p5b2_*_it`). Run: `PG_PORT=<port> PG_CONTAINER=prometheus-probe-<name> pnpm exec vitest run --project it apps/core/test/t8-p5b2-marker-boot.it.ts`.
- **Migrate dev-password window (M-7).** Migrate creates `app_core`, `wiki_writer` and `dbos_sys` with the real password before `dbmate up` (migrations 0001 and 0007 then skip their guarded `CREATE ROLE`); `tel_ingest_login` and `ops_api_server` are created by no migration. Proof on a FRESH cluster (it drops roles; throwaway container only): from `apps/migrate`, with `PG_CONTAINER`, `PG_PORT`, `PG_HOST`, `PG_ADMIN_USER`, `PG_ADMIN_PASSWORD` set, `pnpm exec tsx test/fresh-cluster-proof.ts` (control: `dbmate up` alone leaves `dev_app_core` and `dev_wiki_writer` logging in; with the pre-created logins no development login works after `dbmate up`).

## T8 P5b (part 3): the edge image (Caddy plus the three built web origins)

`docker build -f deploy/images/Dockerfile --target edge -t prometheus/edge:<tag> .` builds it. It is the node-alpine base of the other images (pinned digest, `base-digests.json` `node-alpine`) with Caddy's binary copied from the pinned `caddy` image (`base-digests.json` `caddy`, label `com.prometheus.edge.caddy.digest`), the three P3 builds unedited (`/srv/dist/{public,app,ops}`) and the entry `apps/edge` (`dist/main.js`, listed in `image-entries.json`). User `10013:10013`, works with `--read-only`, healthcheck `http://127.0.0.1:2020/healthz` (loopback only, never published). It does not serve the SSR wiki: `https://web-ssr:7111` is an upstream that some other container must run.

- **One renderer.** `deploy/edge` (`@prometheus/edge-render`) is the single Caddyfile renderer: the dev edge (`edge:render`, output byte-identical to the committed `Caddyfile.local`) and the production edge (profile `prod`, `resolveProdOptions`: domain, mode, public port, vendors, upstreams, trusted proxies, certificate paths, all validated; a value that could add a directive is refused). Seven hosts (apex, `app.`, `pay.`, `ops.`, `hooks.`, `blob.`, `www.`); any other name gets a 404 on both ports.
- **What compose/init must supply.** Environment (the shared block, same names as the core): `INFRA_PROFILE`, `VENDOR_MODE`, `EDGE_MODE` (`localhost|acme|cloudflare`), `PUBLIC_BASE_DOMAIN`, `EDGE_BIND_ADDRESS`, `EDGE_PUBLIC_HTTPS_PORT` (the port browsers use; default 443), `PAYMENTS`, `TURNSTILE`, `VOICE`, `VOICE_REGION`, `TELEGRAM`, `GOOGLE_OIDC`, `APPLE_OIDC`, `IMPRINT_REGISTRY_CODE`, `IMPRINT_REGISTERED_ADDRESS`, `IMPRINT_VAT_NUMBER`; public values for the runtime config (never secrets): `TURNSTILE_SITE_KEY`, `STRIPE_PUBLISHABLE_KEY`, `TELEGRAM_BOT_USERNAME`, `GOOGLE_OIDC_WEB_CLIENT_ID`, `APPLE_OIDC_WEB_CLIENT_ID`; edge only: `EDGE_TLS_CERT_FILE`, `EDGE_TLS_KEY_FILE` (defaults `/run/prometheus/secrets/edge_tls_cert.pem`, `edge_tls_key.pem`), `EDGE_UPSTREAM_CA_FILE` (default `/run/prometheus/pki/stack-ca.pem`), `ACME_EMAIL` (acme only), `EDGE_UPSTREAM_CORE|OPS_API|SSR|BLOB` (defaults `https://core:8787`, `https://ops-api:8788`, `https://web-ssr:7111`, `https://minio:9000`; `https://` and a port are required), `EDGE_TRUSTED_PROXY_CIDRS` (cloudflare only; azure only for a non-default list).
- **Files.** The certificate must cover all seven names of `PUBLIC_BASE_DOMAIN` (SANs `domain`, `app.`, `pay.`, `ops.`, `hooks.`, `blob.`, `www.`), be valid now and match the key. The key is mode `0400` or `0440`, owned by (or readable by) uid 10013. The stack CA file is the PEM that signed the upstream leaves; every upstream leaf carries the upstream's service name as SAN (`core`, `ops-api`, `web-ssr`, `minio`). acme mode takes no certificate files.
- **Mounts.** tmpfs for `/run/edge` (rendered web roots, runtime config, the Caddyfile; owner 10013), `/data` and `/config` (Caddy state; `XDG_*` point there) and `/tmp`. Everything else is read-only. Container ports `8443` (HTTPS) and `8080` (HTTP, redirects only); publish them on the host as `EDGE_BIND_ADDRESS:EDGE_PUBLIC_HTTPS_PORT` (and 80). Networks: the edge joins the networks that reach core, ops-api, the SSR process and the object store (`edge`, `blob_net`), never `data`.
- **Start.** The entry reads the environment, renders `/runtime-config.js`, copies the public build to `/run/edge/public` and substitutes the site origin placeholder, asserts no placeholder is left in any of the three trees, THEN runs the CSP hash pass (a block that is not pinned stops the start), renders the Caddyfile and runs Caddy. A refusal is one JSON line on stderr (`event: BOOT_REFUSED`, `codes`) and exit 2: `EDGE_CONFIG_INVALID`, `EDGE_PORT_INVALID`, `EDGE_TLS_FILE_MISSING`, `EDGE_TLS_KEY_MODE`, `EDGE_TLS_CERT_INVALID`, `EDGE_TLS_INPUT_INVALID`, `EDGE_TRUSTED_PROXY_*`, `EDGE_RUNTIME_CONFIG_INVALID`, `EDGE_PLACEHOLDER_LEFT`, `EDGE_INLINE_NOT_PINNED`, `EDGE_WEB_BUILD_MISSING`, `VENDOR_HALF_CONFIGURED`, plus the shared `IMPRINT_*` and `REHEARSAL_*` codes.
- **Trust.** Every request loses `x-prom-*`, the test-hook prefix, `x-forwarded-*`, `x-edge-*`, `forwarded`, `x-real-ip`, `true-client-ip` and `cf-*` before the edge writes `x-prom-client-ip` (Caddy's `client_ip`) and, in cloudflare mode from a trusted peer only, `x-prom-country` (an ISO pair or `T1`, never `XX`). The trusted ranges default to Cloudflare's published ranges (pinned with their date in `deploy/edge/trust.mjs`); `0.0.0.0/0` and `::/0` are refused. Caddy keeps the written order of these lines only inside one `route`, so the whole body of every production site is one `route`.
- **Tests.** Unit: `pnpm exec vitest run --project unit apps/edge tests/e2e-web/fitness`. Image tests (real image, throwaway docker network `prometheus-probe-p5b3-*`, stub TLS upstreams, Chromium): build the image, then `EDGE_IMAGE=<tag> pnpm test:edge-image` (default tag `prometheus-probe-p5b3/edge:p5b3`). Every rule there has a failing control that runs the same image's Caddy with that one rule removed. CI: job `prod-images`.
- **The local edge (`pnpm edge:up`, `pnpm e2e:edge`).** `scripts/edge/edge.mjs` copies the three builds to `tests/e2e-web/.edge-fixture/{public,app,ops}` and prepares each as the edge image does (`/runtime-config.js` written, placeholder origins substituted), then mounts the copies through `EDGE_WEB_*_DIST`: a build carries no runtime config of its own and the edge answers each origin's `/runtime-config.js` from that origin's root. `e2e:edge` runs in CI (job `e2e-web`, no secrets).

## T8 P5b (part 4a): TLS-only listeners, `packages/serve`, `apps/web-ssr`

- **`packages/serve`** (`@prometheus/serve`) owns the managed-server lifecycle that used to live in `apps/core/src/serve/lifecycle.ts`: `/readyz` before the app, the 20 s drain, the exit codes (0 / 1 / 2) and the one-line refusal. The app is a fetch handler (`fetchApp`) or a Node listener (`nodeApp`); core's own error mapping stays in core. Dev and test entries keep `plainHttp`; **no production entry names it** (`apps/core/test/fitness/prod-listener.test.ts`). `packages/secrets-file` is the file secrets reader as its own leaf package (so the web-ssr image does not carry the vendor SDKs of `infra-adapters`; `infra-adapters/file-secrets` re-exports it unchanged).
- **TLS only** (`productionListener`): cert and key come through the secrets port as `http_tls_cert_pem` and `http_tls_key_pem`; TLS 1.2 minimum. Boot is refused with `HTTP_TLS_INVALID` (exit 2) when a file is missing, not a PEM, expired, not yet valid, the key does not belong to the certificate, or the certificate's subjectAltName does not name the service (`core`, `ops-api`, `web-ssr`; the CN never counts). The secrets are issued by the stack PKI, not by `secrets:init`: `prod-secret-set` skips them.
- **`HTTP_BIND_ADDRESS`.** `self-hosted`: unset, empty, `0.0.0.0`, `::` and every equivalent spelling (`0`, `0x0`, `[::]`, `::ffff:0.0.0.0`) are refused with `HTTP_BIND_WILDCARD` (exit 2); anything that is not an IP literal is `HTTP_BIND_INVALID`. `azure`: unset binds `0.0.0.0` because the platform assigns the replica its address and the isolation is the environment boundary (P16); an explicit value is validated and honoured.
- **Drain.** The commerce driver is told to stop claiming when the drain starts (`stopClaiming`), beside the jobs and the HTTP server, inside a budget of `deadline - 6 s` that nests inside the 20 s process deadline (overrun: `DRAIN_CLAIMS_OVERRUN`, exit 1). `/readyz` is cached 1.5 s with request coalescing (a draining process always answers 503 at once). Left for the commerce lane: `composition/commerce.ts` still has its own `drainMs: 20_000` and `runtime.close()` stops the driver a second time.
- **`apps/web-ssr`** (image target `web-ssr`, uid `10015`, port `7111` / `WEB_SSR_HTTP_PORT`): imports the web-public server bundle (`/app/web/server/entry.mjs`) with the adapter's own server disabled and serves its handler on the TLS listener; `/healthz` liveness, `/readyz` = bundle and configuration loaded (not core's state). Environment: `INFRA_PROFILE`, `PUBLIC_SITE_ORIGIN` (with port; a `.invalid` origin is refused), `WIKI_API_ORIGIN` (`https://core:8787`), `CLIENT_IP_HEADER=x-prom-client-ip`, `NODE_EXTRA_CA_CERTS` (the stack CA), `SECRETS_DIR` (its own TLS key is the only secret; no API credential), `HTTP_BIND_ADDRESS`. A missing value is exit 2 `WEB_SSR_CONFIG_INVALID`. The image carries only `dist/server` (no `dist/client`: the edge serves `/_astro`), `preact` and the workspace packages it imports; `/app/web-build.id` and the label `com.prometheus.web-build` must equal the edge image's (`--build-arg WEB_BUILD=<id>` on both builds; `prod-image-check --role web-ssr --edge-image <edge>`, codes `IMAGE_SSR_CLIENT_FILES`, `IMAGE_WEB_BUILD_MISMATCH`). It forwards to core only a validated `x-prom-client-ip`.
- **Health check** (`deploy/images/healthcheck.mjs`, one script for core, ops-api and web-ssr): `GET /readyz` over https to the bound address, server name = the service name, verified against `HEALTHCHECK_CA_FILE` (default `/run/prometheus/pki/stack-ca.pem`).
- **Tests.** Unit: `pnpm exec vitest run --project unit packages/serve apps/web-ssr apps/core/test/fitness` (the SIGTERM drain and the listener boot rows are Linux-only and are enforced in CI). Image tests (real images, throwaway docker objects `prometheus-probe-p5b4a*`): build `core`, `ops-api`, `edge` and `web-ssr` with the same `WEB_BUILD`, then `pnpm test:web-ssr-image` (override the tags with `CORE_IMAGE`, `OPS_API_IMAGE`, `EDGE_IMAGE`, `WEB_SSR_IMAGE`). core and ops-api run a test listener inside their own image (their real entries need a database); every row has a failing control.

## T8 P5b (part 4b): the self-hosted Compose files, the networks, the first throwaway start

`deploy/selfhost/compose.yaml` (project `prometheus-selfhost`) is the production stack; `compose.rehearsal.yaml` is the rehearsal overlay. `smoke.env` (non-secret) is the throwaway smoke stack's own subnets, high ports and image tags. The founder's init, PKI and CLI are P5c: they create the secret volumes and the environment file before `up`.

```text
docker compose -f deploy/selfhost/compose.yaml [-f deploy/selfhost/compose.rehearsal.yaml] --env-file <env> up -d --wait
pnpm exec vitest run --project unit deploy/selfhost          # the rendered-config rules, 28 failing controls (needs the docker CLI, no daemon)
pnpm smoke:selfhost                                           # the throwaway start with the real entries (build the five images first; tags in smoke.env)
```

- **Services:** `postgres`, `valkey`, `minio`, `migrate` (one-shot, must exit 0 before `core` or `ops-api` starts), `core`, `ops-api`, `web-ssr`, `edge`; the overlay adds `mailpit`. P6-3 added `minio-init`; P6-4 added `clamd`, `clamd-guard`, `clamav-updater` and `doc-sandbox` (below). Absent on purpose: the curator (P6-5).
- **One shared block per kind of fact** (`x-mode-facts`, `x-vendor-toggles`, `x-public-values`, `x-hardened` in the file); the overlay replaces the mode facts for every service at once. The edge's bind is the literal `127.0.0.1`; only the edge publishes (`127.0.0.1:${EDGE_HTTPS_PORT}:8443`, `127.0.0.1:${EDGE_HTTP_PORT}:8080`), and the rehearsal adds Mailpit's UI on `127.0.0.1:${MAILPIT_PORT}`.
- **Networks:** `edge_pub` (edge only), `front` (edge, core, web-ssr), `ops_front` (edge, ops-api), `data` (postgres, valkey, minio, migrate, core, ops-api), `blob_net` (edge, minio), `sbx_internal` (core, minio), `core_out` (core, ops-api: vendor calls), `mail_net` (rehearsal: core, mailpit; the ops-api left it in R1; internal since P6-2), `mail_pub` (rehearsal: mailpit, publishing only). `front`, `ops_front`, `data`, `blob_net` and `sbx_internal` are `internal: true`. core, ops-api and web-ssr bind ONE fixed address of `front` / `ops_front` (`HTTP_BIND_ADDRESS` = their `ipv4_address`); Docker Desktop honours it.
- **Secrets** are files in one named volume per service, mounted read-only at `/run/prometheus/secrets`; `pki_public` (`stack-ca.pem`, `edge-ca.pem`, no key) at `/run/prometheus/pki`. The Valkey password is a file the service's configuration `include`s; MinIO reads `MINIO_ROOT_*_FILE`; Postgres `POSTGRES_PASSWORD_FILE`. No secret is an environment value, a command argument or a label (`docker inspect` is scanned).
- **Rules on the rendered form** (`deploy/selfhost/compose-rules.mjs`, pure; P5c's `up` calls it): `PUBLISHED_PORT_FORBIDDEN`, `PUBLISHED_BIND_FORBIDDEN`, `SECRET_NOT_NEEDED`, `SECRET_MOUNT_WRITABLE`, `SECRET_IN_ENVIRONMENT`, `SECRET_IN_COMMAND`, `MODE_FACT_DIVERGES`, `IMAGE_NOT_PINNED`, `NETWORK_NOT_ALLOWED`, `NETWORK_NOT_INTERNAL`, `HARDENING_MISSING`, `GRACE_TOO_SHORT`, `LISTEN_ADDRESS_MISMATCH`, `ORIGIN_PORT_MISMATCH`, `SERVICE_ESCAPES_ISOLATION`. First-party images have no default (`PROMETHEUS_{CORE,OPS_API,MIGRATE,EDGE,WEB_SSR}_IMAGE`, `name@sha256:...`); third-party images are pinned in the file.
- **Environment the file reads** (all non-secret): `PUBLIC_BASE_DOMAIN`, `EDGE_MODE`, `EDGE_HTTPS_PORT` (443), `EDGE_HTTP_PORT` (80), `PUBLIC_PORT_SUFFIX` (`:<port>`, empty on 443), `BREAKER_UAH_PER_EUR`, the toggles (`PAYMENTS`, `TURNSTILE`, `VOICE`, `VOICE_REGION`, `TELEGRAM`, `GOOGLE_OIDC`, `APPLE_OIDC`), the imprint, the public values (`TURNSTILE_SITE_KEY`, `STRIPE_PUBLISHABLE_KEY`, `TELEGRAM_BOT_USERNAME`, `GOOGLE_OIDC_WEB_CLIENT_ID`, `APPLE_OIDC_WEB_CLIENT_ID`), `MAIL_PROVIDER`, `MAIL_FROM`, `OPS_ALERTS`, `AI_MODE`, `ACME_EMAIL`, `S3_APP_USER`, the subnets and fixed addresses (`SELFHOST_{DATA,FRONT,OPS_FRONT}_SUBNET`, `SELFHOST_{POSTGRES,VALKEY,MINIO,CORE,WEB_SSR,OPS_API}_ADDRESS`, defaults `172.29.40.0/24`, `172.29.42.0/24`, `172.29.43.0/24`). The live-only AI and vendor detail variables (`OPENAI_*`, `VERTEX_*`, `ELEVENLABS_*`, `GOOGLE_OIDC_CLIENT_IDS`, `TURNSTILE_HOSTNAMES`, `VAT_REGISTRATIONS_JSON`, `SMTP_*`) are not passed through yet: P5c adds them with the env file it writes.
- **Smoke harness** (`tests/selfhost/smoke.mjs`, phases `up minio opsscope origins signin documents tickets leaks network mailnet datapw stop modes down`; throwaway): its first phase runs the REAL `selfhost:init` on the project `prometheus-selfhost-smoke` (T8 P6-1; before that the harness had its own copy of init in `stage-secrets.mjs`, `provision.sh` and `provision.mjs`, which are gone), so the smoke proves the volumes, secrets and certificates the founder gets. It reads the secrets it needs from the volumes, never from a staging folder. Docker objects: project `prometheus-selfhost-smoke` and `prometheus-probe-p8b*` only, all removed by exact name; the project `prometheus-selfhost` is never started by it.

## T8 P5c: run Prometheus on your own computer (`selfhost:init`, `selfhost:up`, `selfhost:down`, `selfhost:status`, `selfhost:trust`)

For the founder. You need Windows 11 with Docker Desktop running, and nothing else: no cloud account, no key, no money. Open PowerShell in this folder (`projects\prometheus\src`).

```powershell
pnpm selfhost:init
pnpm selfhost:up
```

**What `init` does** (about half a minute the first time): it creates the Docker volumes, generates every secret and two certificate authorities inside a Docker container (nothing secret is ever written to your Windows disk or shown on screen), and records that this is a rehearsal on `prometheusedu.localhost`. Run it again and it says `Nothing changed`. It never overwrites a secret. If it was interrupted, run it again: it carries on with the same set, or tells you in one sentence why it refuses.

**What `up` does** (the first time it builds five images from the internet, 10 to 20 minutes; later starts take about a minute): it checks the settings, ports, free memory and Docker, starts everything, waits until every service is healthy and the database setup has exited cleanly, then prints the addresses to open. It is a rehearsal: practice mode with recorded AI answers, no real payment, no real email. Every email the system sends goes to **Mailpit**, a mailbox on your own computer (`https://127.0.0.1:8825/`), so you can sign in by reading the code there.

**The browser warning is expected.** The site uses a certificate that only your computer made, so the browser says it is not secure. Click through it. If you prefer no warning, `pnpm selfhost:trust --show` explains the certificate and changes nothing; only if you decide to, `pnpm selfhost:trust` adds that one certificate for your Windows user (no administrator rights), and `pnpm selfhost:trust --remove` takes it away. No other command ever touches your certificate store, hosts file or firewall. The Mailpit page uses the stack's own certificate, so it keeps warning even after trusting.

**Stop and look.**

```powershell
pnpm selfhost:status      # health of each service, mode, versions, certificate expiry (a warning 30 days before)
pnpm selfhost:down        # stops everything; ALL your data stays
pnpm selfhost:up          # starts it again with the same data
```

**Start over (deletes everything).** `pnpm selfhost:down --purge-data --confirm prometheus-selfhost` removes the database, the file store, the cache and the secrets together, never one without the others. It refuses without the typed name. It is never the default.

**If something is refused**, the message has a code, one sentence and the next step. A taken port 443 or 80 names the program that holds it when Docker or Windows shows it, offers `pnpm selfhost:init --https-port 8443` (and `--http-port`), and stops nothing. Low memory can be accepted with `pnpm selfhost:up --accept-low-memory`. A different mode than the one `init` recorded is `DEPLOYMENT_FACTS_MISMATCH`: one deployment keeps its mode for life.

**A live deployment** (`pnpm selfhost:init --no-rehearsal --domain <your domain> --edge-mode acme`) needs the live values named in its settings file (`deploy\selfhost\generated\prometheus-selfhost\stack.settings`: no secret goes there). `up` lists every missing one at once and starts nothing until they are all set.

**Not here yet.** Documents and the curator: P6. Catalogue data, secrets set by command, backups and restore: P7.

Tests: `pnpm exec vitest run --project unit deploy/selfhost` (rules, no daemon); `pnpm test:selfhost` (real Docker, `prometheus-probe-p5c-*` objects only, about ten minutes).

## T8 P5d: what the early review of P5 left open

- **Upgrading a deployment set up before P5d.** Run `pnpm selfhost:init` again. It adds only the missing settings lines (a rehearsal: `PRICING_CATALOG=BETA_PRE_VAT`, `AZ_VAT_REGIME=PRE_STS_BETA`, `ACTIVE_SEASON=2027-FALL`, `CAMPAIGNS_ENABLED=true`, `DOCUMENT_CHECKING=disabled`; a live deployment: the same names, empty, for you to fill in) and changes nothing else. `selfhost:up` stops with `SETTINGS_OUTDATED` (exit 3) and names the lines until you have done it. Then run `pnpm selfhost:up --build`: the images of an earlier build do not know the new settings (they refuse blank `SANDBOX_URL`/`TELEGRAM_BOT_USERNAME`), and `selfhost:up` never replaces pinned images without `--build`. **R1 (S-4): it now says so before it starts anything.** Every image `up --build` builds carries the label `com.prometheus.source-hash`, a sha256 of the build context exactly as Docker sends it (the allow-list `deploy/images/Dockerfile.dockerignore`, plus the Dockerfile and the allow-list; `deploy/selfhost/cli/source-hash.ts`, checked file for file against `docker build` itself). A plain `pnpm selfhost:up` compares the label of the pinned images with the sources on this computer and stops with `IMAGES_OUTDATED` (exit 3, one sentence, the command `pnpm selfhost:up --build`, the roles named) instead of starting old images into a restart loop. Images built before the label existed count as outdated once. Your data is kept (verified on the founder deployment: init, up --build, status, down; 14 volumes kept). The two founder commands (`selfhost:init`, `selfhost:up`) work unchanged for a rehearsal.
- **No silent defaults on a production profile (M-14).** `PRICING_CATALOG`, `AZ_VAT_REGIME`, `ACTIVE_SEASON`, `CAMPAIGNS_ENABLED`, `DOCUMENT_CHECKING` and, with Telegram enabled, `TELEGRAM_BOT_USERNAME` are each required (`SETTING_REQUIRED`, one issue per name); a blank value counts as unset. `FOUNDING_BETA_ENABLED` is still refused and names `CAMPAIGNS_ENABLED`. `STRIPE_WEBHOOK_AWAIT_MS` and `VOICE_WEBHOOK_AWAIT_MS` are capped at 10000 ms in production (M-8: below the 20 s drain).
- **Document checking is a named state (M-13).** `DOCUMENT_CHECKING=enabled` needs `SANDBOX_URL` (and `S3_SANDBOX_ENDPOINT` with S3), else `DOCUMENT_CHECKING_UNCOMPOSED`. `disabled` is legal only in a rehearsal (`DOCUMENT_CHECKING_DISABLED_FORBIDDEN` in a live one). Core logs `DOCUMENT_CHECKING_DISABLED` at boot and `selfhost:status` shows the row `Documents`. P6 puts the sandbox into the compose files and the secret set; until then a live deployment cannot start, by design.
- **Images (M-10, M-11, M-12).** `prod-image-check` has one rule per violation (`--all-rules`, `--rules a,b`), reads the real base image and the real `docker-entrypoint`, compares `Cmd`, `Entrypoint` and the environment (names and values) with `deploy/images/image-entries.json`, refuses a file over 16 MiB it cannot scan, and refuses key or certificate files. `deploy/images/image-allowlist.json` names the `dist` entries production needs for `@prometheus/infra-adapters` and `@prometheus/config`; `prune-package-tree.mjs` deletes the rest and removes `./dev`, `./local`, `./testing` from every package manifest in the image. `pnpm prod-image-check:control` builds one bad image with a plant per rule and fails unless every rule fires. pnpm is installed with its integrity hash (`packageManager`, repeated in the Dockerfile; `image-pins.test.ts` keeps them equal). CI uploads `image-digests.json` (`scripts/image-digests.mjs`: commit, pnpm pin, base pins, content id of the five images) as the artifact `image-digests`; `compose-checks.test.ts` proves rehearsal and live render the same five image references.
- **Recorded answers (A1 H-1).** `deploy/selfhost/cassettes.sha256` lists every file of `src/cassettes`; `selfhost:up` of a rehearsal refuses with `CASSETTE_HASH_MISMATCH` (exit 5) on a changed, added or removed file. After reviewing an intended change, `pnpm selfhost:cassettes` rewrites the list.
- **`trace:check --database prometheus_<name>_it`** runs the guard on that scratch database instead of resetting `prometheus_it` (the shared name is refused). CI is unchanged. The run now reads the vitest JSON report: a skipped, todo or missing guard test fails it. The CI baseline step fails on any modified or untracked file under `apps/core/test/sql-trace`.

## T8 R1 fixes (gate R1, review cycle 1)

- **`Connection` cannot erase what the edge wrote (HIGH-1).** Caddy's `reverse_proxy` removes every header a request names in `Connection` AFTER the edge wrote `x-prom-client-ip` and `x-prom-country`, so `Connection: X-Prom-Client-Ip` left core without an address. The first lines of the production `route` of every host (`connectionLines`, `deploy/edge/render-edge-security.mjs`) delete `Connection` and `Upgrade` from every request (P6-0 D, below; they first kept `Connection: Upgrade` for an upgrade request). Tests: `apps/edge/test/render-prod.test.ts` (order) and the `[R1 HIGH-1]` block of `apps/edge/test/image/edge-image.spec.ts` (every proxying host, SSR and blob included, with a mutant whose rule is removed; keep-alive, close and upgrade; an upstream response that names the edge's security headers in its own `Connection`).
- **`prod-image-check` reports, it does not abort (HIGH-2a).** An image without `usr/bin/caddy` is the violation `caddy-binary` (`IMAGE_UNPINNED`); only a broken REFERENCE (the pinned caddy image without its binary) or Docker itself ends the check with exit 3.
- **Rule fixtures never touch the source tree (HIGH-2b).** `apps/core/test/depcruise-rules.test.ts` plants its `dc-fixture-*` files in a private copy of the repository under the OS temp folder (`apps/core/test/support/depcruise-sandbox.ts`: tracked and untracked-not-ignored files, the workspace links rebuilt to point into the copy, removed at the end without following a link). No other test writes into the repository.
- **Integration files restore what they change (HIGH-3).** The `it` project has a setup file, `apps/core/test/support/it-global-state-guard.ts`: after every file it compares the DEPARTURES from the clean state (a breaker not GREEN, a feature flag enabled or not from SEED, a scheduled price set that is not the seed) with those before the file, and fails the file that added one, naming its path. `t6-mc2b-routes.it.ts` restores the breakers it trips (`breakerSnapshot`), `t7-m01-cb04-paid-flag.it.ts` sets CB-04 GREEN itself, and `t6-mc2a-rbac.it.ts` puts `cold_utm_chat_first` back to its seed row.
- **One variable-hiding list (MEDIUM).** `composeRunOptions` (`deploy/selfhost/cli/compose.ts`) is the only place a `hideEnv` list is built; render, `up` (start, ps, logs), `down` and `status` use it, and `deploy/selfhost/test/compose-environment.test.ts` reads the sources to keep it so.
- **`bootChecks` is required (H-1 residual).** `openCoreRuntime(config, ai, adapters, bootChecks, options?)` and `openOpsApi(config, secrets, bootChecks)`: a production entry that drops it does not compile (`apps/core/test/boot-checks-required.test.ts`, `@ts-expect-error`). The dev entries pass `noBootChecks` (`composition/dev-boot-checks.ts`), which the rule `prod-entry-never-local` refuses to every production entry.
- **ops-api left `mail_net`** (compose overlay and allow-list); `mail_net` is now core and Mailpit only.
- **S-4 and S-5:** see the upgrade paragraph of T8 P5d (`IMAGES_OUTDATED`) and the rules `web-ssr-boundary`, `edge-boundary`, `migrate-boundary`, `backend-never-imports-web` of `.dependency-cruiser.cjs`.
- **A harness `sweep()` runs no global evaluator (R1 cycle 2).** The full integration run failed `t5-vault-erasure.it.ts` and `t6-telegram.it.ts` on the global-state guard although neither mentions a breaker: both call `runtime.sweep()` for other jobs, `sweep()` also runs WF-15, and whichever file's `sweep()` came when the five-minute claim was due evaluated the rows the dispute files had left and tripped CB-06 and `scale_pause` inside that file. No timer is involved (the harness starts none: the schedule is `coreJobs`, started by the entries). `openHarness` runs `sweep()` over the job table minus `['breakers', 'assertionAudit']` (`GLOBAL_EVALUATOR_JOBS` in `apps/core/test/support/core-it.ts`; since P6-0 C the filter lives in the harness, the composition has no option); a file that tests one of them calls it directly (`runtime.scheduled.breakers.run()`) or names it in `HarnessOptions.sweepJobs`. The production schedule calls `sweep()` with nothing, and the job table is typed by `SWEEP_JOB_NAMES`. The failing control is `sweep-global-evaluators.it.ts` (claim due, tripping rows present) with its opt-in twin.
- **`openOpsApi` starts no clock.** It returns `jobs` (the spent-challenge purge); `ops-server-prod.ts` hands them to `startManagedServer`, the dev entry to `startBackgroundJobs` (`@prometheus/serve`).

## T8 P6-0: the client address rule and the conditions of gate R1

- **A production profile refuses a request without exactly one valid client address (architect ruling, founder directive of 2026-12-17).** `apps/core/src/http/client-address.ts`: `ClientAddressPolicy` (`socket`, or `header` with `required`), built from the profile by `clientAddressPolicyOf` (`required: true` on `self-hosted` and `azure`, never on `dev-test`), and `ClientAddressGate`, one per process. `RouteTable.add` mounts the guard on every `public`, `app` and `pay` route and `registerAdminRoutes` on every admin route, login included: the answer is 503 `SERVICE_UNAVAILABLE` before the body limit, authentication, idempotency and the handler, and its text never names the header. A vendor `webhook` is never refused for it, only logged (`CLIENT_ADDRESS_MISSING_ON_WEBHOOK`); `/healthz` and `/readyz` are outside both tables. The shape rule is `strictClientAddress` in `@prometheus/config` (`edge.ts`): one value, trimmed, accepted by `node:net` `isIP`, at most 64 characters; empty, a list, a port, a name or an over-long value is refused as `missing`, `multiple` or `invalid`, never truncated, never the rightmost entry. It looks at nothing else: no country, range or reputation. The log is `CLIENT_ADDRESS_REFUSED` (P1, at most one line a minute per process: the first refusal at once, then the next window's line carries the count since the last line), with the route key, the reason and the count, never the value. `commerce.ts` is untouched. Dev-test keeps the rightmost rule (`t6-client-ip.test.ts`).
- **Tests (the ruling's nine proofs).** `apps/core/test/client-address.test.ts` (shape table, order of layers, webhooks, `/healthz`, `/readyz` of the real managed server, the log, the policy per profile), `t8-p60-client-address.it.ts` (every route of the real core and ops-api tables; a signed Stripe webhook settles the order without the header, a bad signature is still refused), `t8-p60-ssr-address.it.ts` (the real web-public bundle behind `startWebSsr` in front of the real core app: 200 with the address forwarded, 503 without), the `[ENG-T8 P6-0 proof 6, C2, C3]` block of `apps/edge/test/image/edge-image.spec.ts` (the real Caddy: `Connection: X-Prom-Client-Ip` still gives core one valid address, the control without the Connection rule gives `missing`; a malformed `CF-Connecting-IP`), `smoke:selfhost` (three journeys through the real edge and core with that header), and `webhooks-never-read-the-address.test.ts` (C3: no webhook handler reads the address). Every one has a failing control that was run.
- **Calls from web-ssr to core (C1).** All of them are made while rendering a page for a visitor request, through `wikiApi(request)` (`apps/web-public/src/wiki/server.ts`), which forwards that request's `x-prom-client-ip`: the hub, the destination, university and programme pages and the three list reads of `sitemap.xml`. web-ssr has no warm-up, timer or start-up call to core, and its `/healthz` and `/readyz` call nothing. A direct call to web-ssr without the header shows its 503 page (an in-process cache of an earlier answer may serve a page without a call to core).
- **B.** `childEnvironment` (`deploy/selfhost/cli/docker.ts`) hides names without regard to case and drops an inherited name that `env` sets in another case.
- **C.** The sweep job filter is not in `CoreRuntimeOptions`: `CoreRuntime.sweepJobs` is the table, `sweep()` is `runSweepJobs(sweepJobs)`, and the harness filters a copy in test code. Both core entries log `SWEEP_JOBS_REGISTERED` with the count (`SWEEP_JOB_NAMES`, `apps/core/src/serve/sweep-jobs.ts`); `smoke:selfhost` compares it.
- **D.** The edge deletes `Upgrade` and `Connection` from every request (`connectionLines`). Keep-alive between the edge and the upstreams is the transport's own and unchanged (the image test compares the upstream source port of two requests).
- **E.** The global-state guard also covers `ops.role_permission` (a capability whose roles are not its defaults), `it-global-setup.mjs` asserts that the reset database starts the run with no departure, the WF-15 fixture deletes its rows, and `[IT 3]` of `t6-mc2a-rbac.it.ts` prints the rows it compared when it fails.
- **F.** `startBackgroundJobs(jobs, log)` logs `JOB_STARTED` per job (ops-api: `admin-challenge-purge`; core: `sweep`, `outbox`, `telemetry-drain`, and since P13b `step-up-verify` and `ops-lock-watchdog`); the smoke checks them. `stopJobsThenClose` ends the dev ops entry: a rejecting `schedule.stop()` is logged and `runtime.close()` still runs.
- **G.** `sweepOrphanSandboxes` removes `prometheus-dc-sandbox-*` folders older than a day (links unlinked first, real directories only); the sandbox of `depcruise-rules.test.ts` is made on first use. `IMAGES_OUTDATED` is one sentence naming the roles, plus the command; no hash is printed.
- **Image tests with other object names.** `EDGE_IMAGE_PROBE_PREFIX` and `WEB_SSR_IMAGE_PROBE_PREFIX` change the prefix of the throwaway Docker objects (defaults unchanged).

## T8 P6-1: additive init, one service and volume table

- **The table** (`deploy/selfhost/service-table.mjs`, typed by `service-table.d.mts`): one row per service (`cli` is the tool itself) with its `uid`/`gid` (the compose `user:`), the volumes it OWNS (`kind` `secret`, `data`, `cache` or `state`; `manifest`: its files are recorded and judged; `declared: false`: not in the compose file), the volumes it only `reads`, its `networks`, `oneShot` and `rehearsalOnly`. The layout (`LAYOUT` in `cli/layout.ts`: volumes per mode, the purge set, the manifest volumes), the owner of every secret volume (`cli/owners.ts`), the compose rules (`compose-rules.mjs`: `SERVICE_NOT_IN_TABLE`, `VOLUME_NOT_IN_TABLE`, `TABLE_SERVICE_NOT_IN_COMPOSE`, `TABLE_VOLUME_NOT_IN_COMPOSE`, `USER_NOT_IN_TABLE`, `VOLUME_NOT_OWNED`, `READ_VOLUME_WRITABLE`, next to the old `SECRET_NOT_NEEDED` and `NETWORK_NOT_ALLOWED`), the health judgement (`oneShot`) and the purge all read it. `up` and `init` refuse a definition that differs from the table in either direction.
- **Adding to the stack, step by step.** _A volume:_ add an entry to `volumes` of the service that owns it (a `secret` volume is owned by that service's uid; the generator and the certificate step seal it 0500); declare it in the compose file. _A secret:_ write it into a volume that already has a row, in `cli/container/generate-secrets.ts` with `install(volume, name, value)` (a file that exists is kept, never overwritten; copies of an existing value use `sharedValue`); a secret in a NEW volume is a new `volumes` entry first. _A service:_ add its row (uid and gid equal its `user:`, the volumes it owns and reads, its networks, `oneShot`; `capAdd` and `joins` are the two exceptions to the hardening and network rules, granted to that row by name) and its compose definition; the secret mount, network, user, health and purge rules follow from the row alone. If it publishes a port, add it to `PUBLISHABLE` in `compose-rules.mjs` too. Then `pnpm selfhost:up` on an existing deployment creates the missing volume and files and starts the service; nothing already there is touched. A volume removed from the table is not purged from an old deployment's record by this step.
- **`init_state` format 2** records `volumes` (the set the deployment owns) and `settingsVersion`. Format 1 is read as exactly the fourteen volumes of commit f26a3ae (thirteen live), settings version 0 (`LEGACY_V1_VOLUMES`, frozen). A recorded volume that is absent is a loss: `INIT_STATE_INCONSISTENT`, nothing created; `up` checks it too, because Compose would otherwise start an empty one in its place. A volume of the table that is not recorded is an addition: created. An unrecorded volume that already exists while the record is complete (no upgrade intent) is of unknown origin and refused. A record is written in format 2 only when something is added or migrated, so a deployment that gains nothing keeps its format-1 record.
- **An older program meets format 2** (a copy of the repository from before P6-1): `init`, `up` and `status` stop in the record parser with "Unexpected problem: init.json is not a format-1 init state" (exit 1) before they write anything; `down` and `down --purge-data` never read the record and still work. Update the program (git pull). A record of a format NEWER than this program is `INIT_STATE_UNSUPPORTED` in plain words.
- **`up` upgrades.** After its read-only checks (every recorded volume present, every recorded file intact, settings complete, `IMAGES_OUTDATED` without `--build`) `up` runs the same routine as `init` when the deployment gains something: the "upgrading" intent is written FIRST (it keeps the old manifest and the old volume set, so a resume verifies the same files), then settings and migrations, volumes, secrets and certificates (a file that exists is kept), Caddy's volume, and the new record replaces the intent; then it builds and starts. A crash after any step is resumed by the next `up` or `init`; the steps are `state-volume`, `intent`, `upgrade-intent`, `settings`, `volumes`, `secrets`, `pki`, `caddy`, `complete`.
- **Settings migrations** (`cli/settings-migrations.ts`): numbered, each changes a value only while it still is what an earlier version wrote, and the version is recorded in `init_state`, so a value the founder sets later stays. Version 1 (P6-4) turns on document checking.
- **Edge CA constraints.** A NEW edge authority permits only the deployment's DNS names and e-mail addresses and excludes every IP address (`issue-pki.sh`); an existing authority is never replaced, so a deployment made before keeps its certificate and the trust it was given. The browser-facing leaf carries `servedHosts(domain)` of the edge matrix (`cli/edge-names.ts`), passed to the script as `EDGE_NAMES`.
- **`trust --remove` after a purge.** `pnpm selfhost:trust` records the thumbprint of the certificate it exported in `deploy/selfhost/generated/<project>/trusted-ca.json` (outside every volume, kept by a purge). A purge prints the exact `certutil -user -delstore Root <thumbprint>` before the volume goes; `trust --remove` after a purge uses the recorded thumbprint. Nothing is run by the purge.
- **Probe projects.** `SELFHOST_PROJECT` accepts `prometheus-selfhost`, `prometheus-selfhost-smoke` and `prometheus-probe-p5c*` / `prometheus-probe-p61*`; every proof of P6-1 ran on the last kind.
- **Tests.** `pnpm exec vitest run --project unit deploy/selfhost` (table rules with controls, planner, record formats, migrations, `up` ordering, trust); `pnpm test:selfhost` (`additive.docker.test.ts`: the upgrade of a deployment given the f26a3ae record, loss, no intent, a crash after each step, the CA constraints with openssl); `deploy/selfhost/proof/upgrade-from-f26a3ae.mjs` (the upgrade from the REAL f26a3ae code, see its header).

## T8 P6-2: the leftovers of gate R1

- **CI (`prod-images`, "Edge image tests").** That job builds Docker images but no workspace package, so `@prometheus/config` had no `dist`; the image vitest configs had no alias and `edge-image.spec.ts` (which imports `strictClientAddress` since P6-0) failed with `Failed to resolve entry for package "@prometheus/config"`. The alias list now lives once in `vitest.workspace-sources.mjs` and the root, edge-image and web-ssr-image configs all use it. Reproduce: a copy of the tree (`git archive HEAD`) with `pnpm install --frozen-lockfile --ignore-scripts` and no `dist`, then `pnpm --filter @prometheus/edge exec vitest run -c vitest.image.config.ts` (the images from `PROMETHEUS_*_IMAGE`).
- **Smoke, deployment marker in both directions** (`tests/selfhost/smoke.mjs`, phase `modes`): the real ops-api and core entries each refuse a database of the other mode (`REHEARSAL_DATA_PRESENT` live over rehearsal, `REHEARSAL_MARKER_MISSING` rehearsal over live); the control is the same live core over a live database, which stops later for a missing secret and never with a `REHEARSAL_*` code.
- **Drain, one stop.** `apps/core/test/sigterm-core-drain.it.ts` runs the real core runtime in a child with a settlement attempt in flight and a real SIGTERM (an IPC message on Windows): the driver stops once (as `stopClaiming`), the attempt finishes, the order is cancelled, exit 0; the control (no `stopClaiming`) shows the driver is not stopped by `close()`. `close()` in `bootstrap.ts` no longer calls `driver.stop()` a second time.
- **`REHEARSAL-TURNSTILE-OFF`** (`apps/core/test/prod-composition.test.ts`): the literal is accepted by the rehearsal bot policy only; the live policy sends it to Cloudflare, which refuses it.
- **`prod-image-check`**: rules `private-jwk-bytes`, `stripe-live-key-bytes`, `webhook-secret-bytes` (`IMAGE_KEY_MATERIAL`) and `layer-residue` (`IMAGE_LAYER_RESIDUE`: key material added in one layer and deleted, hidden or overwritten in a later one; it reads the layers from `docker save`, only those the image adds to its base). Each has a plant in `deploy/images/test/bad.Dockerfile`. No allow-list: the five real images have no finding.
- **`mail_net` is internal** (core and Mailpit; no route out). A second network, `mail_pub` (Mailpit only, `enable_ip_masquerade: 'false'`, not internal), exists only so that Docker can publish the Mailpit UI on 127.0.0.1 (an internal network cannot publish). `compose-rules.mjs`: `mail_net` in `MUST_BE_INTERNAL`, `mail_pub` in `MUST_NOT_MASQUERADE` (`NETWORK_MASQUERADES`). Mailpit's own version check is switched off (`MP_DISABLE_VERSION_CHECK`), because it is the one call Mailpit makes by itself.
  - **Measured on Docker Desktop (Windows):** a container on a plain no-masquerade bridge still reaches `1.1.1.1:443` (the engine's own NAT translates it), so on this engine "Mailpit cannot reach the internet" is NOT provable and the smoke prints SKIP for it rather than a pass. The smoke does prove: `mail_net` internal, only core and Mailpit on it, `mail_pub` options, the UI answering on 127.0.0.1, the old shape (an ordinary bridge) reaching the outside as the control. On a Linux engine the no-masquerade network is the actual barrier; the smoke row then turns into a pass/fail.
  - **What core and ops-api can still reach on the host** through `host.docker.internal` (they sit on `core_out`, an ordinary bridge, for vendor calls): any port a host service listens on, including services bound to 127.0.0.1 only, and every port Docker publishes on 127.0.0.1 (the edge, the Mailpit UI). Measured in the smoke (INFO lines of phase `mailnet`), all three connected. Docker Desktop defines that name; a Linux engine does not unless a service adds `host-gateway`. Nothing in the stack adds it, but the route out is the engine's, so a host service that trusts "it is on loopback" must not.

## T8 P8b: the back office's vault reader, the AI-spend paging cap, ticket counts in status

- **Vault reader.** The ops-api's only hold on the object store is `VaultBlobReaderPort.readLink` (`S3VaultBlobReader`): one download link for one `clean-vault` object, `min(60, seconds left on the break-glass grant)` seconds (none below 5), `attachment`, HTML and SVG refused (`BLOB_MIME_FORBIDDEN`). Settings: `S3_OPS_READ_USER` (composes it), `S3_ENDPOINT` (the PUBLIC host the operator's browser reaches: a presigned link holds for one host), `S3_REGION`, `VAULT_CLEAN_BUCKET`; secret `s3_ops_read_secret_access_key`. Signing makes no request, so no CA is read.
- **AI-spend paging cap (M-7).** Per category (`AI_BUDGET_OVERSPEND`, `VOICE_CALL_BUDGET_BREACH`) over the 24-hour window: up to 10 breaching calls, one P1 per call; above 10, no new individual page and one P1 summary (count, total excess USD, the ten worst call keys), keyed by category, UTC day and size step (over 10, 100, 1,000) through `ops.raise_ticket_once`. `WF15_AI_SPEND_BREACHES` logs both counts every pass.
- **Tickets in status.** `pnpm selfhost:status` prints the unresolved (OPEN or IN_PROGRESS) P0 and P1 tickets and the pages not sent. It runs `dist-prod/prod-ticket-counts.js` inside the running `core` container with the core's own `app_core` login (no new role or grant). When core is stopped or the database does not answer it says `unknown` and why; it never shows zero for that.
- **Scope proof.** `deploy/selfhost/test/ops-api-scope.docker.test.ts` and the smoke phase `opsscope` run `proof/ops-api-scope-runner.mjs` inside the ops-api container: its secret files, environment and mounts against its row, and 16 store operations with its real key (only GET on `clean-vault` is allowed). The same judges over the `core` container are the control. The smoke phase `tickets` runs the real `selfhost:status` (counts move with two inserted tickets; a paused database and a stopped core read `unknown`).
- **Leak scan and browser check** look at a RUNNING `prometheus-selfhost`, so they run on their own, before anything else: `pnpm selfhost:init`, `pnpm selfhost:up`, then `SELFHOST_LEAK_CHECK=1 SELFHOST_BROWSER_CHECK=1 SELFHOST_TERMINAL_FILES="<init log>;<up log>" pnpm test:selfhost deploy/selfhost/test/leaks.docker.test.ts deploy/selfhost/test/browser.docker.test.ts`, then erase it (`pnpm selfhost:down --purge-data --confirm prometheus-selfhost`, rehearsal data only) and run the rest with `--exclude` for those two files (the `selfhost` job of `ci.yml` does exactly this).
- **Probe images** (used by `smoke:selfhost`, `test:selfhost` and `ci.yml`): `for role in core ops-api migrate edge web-ssr doc-sandbox wiki-curator curator-net; do docker build -f deploy/images/Dockerfile --target $role --build-arg WEB_BUILD=p8b -t prometheus-probe-p8b/$role:p8b .; done`

## T8 P6-4: the document pipeline in the self-hosted stack

- **Services.** `doc-sandbox` (a target of `deploy/images/Dockerfile`, so `up --build` needs no host build; network `sbx_internal` only, no resolver), `clamd` (network `clamd_internal` only, reads the signature volume `clamav_db`, never writes it), `clamd-guard` (lets `zPING`, `zVERSION` and `zINSTREAM` up to 16 MiB through; anything else is reset) and `clamav-updater` (`freshclam`, the only service on `clamav_out`, shares no network). The core waits for a healthy sandbox, so a scanner that cannot load its database stops `up` rather than accept unscanned files.
- **Signatures.** An empty `clamav_db` is filled from the pinned image, so a first start needs no download. The updater then checks daily (`CLAMAV_DATABASE_MIRROR`, default `database.clamav.net`); clamd reloads on its own `SelfCheck`. `selfhost:status` shows the age; the core raises `SCANNER_SIGNATURES_STALE` (P2 after 3 days, P1 after 7) and closes it when they are fresh. `clamav_db` is a cache: `down --purge-data` removes it, a backup skips it (P7).
- **Job key.** `init` keeps the core's private ES256 key (`secrets_core`) and writes only its public half to `secrets_sandbox`.
- **Upgrading.** `pnpm selfhost:up --build` adds the two volumes and, once, turns a rehearsal's `DOCUMENT_CHECKING=disabled` into `enabled` with `SANDBOX_URL=http://doc-sandbox:8080`, and prints it. To switch it off again set `DOCUMENT_CHECKING=disabled` and leave `SANDBOX_URL` empty; the choice is kept.
- **Proofs.** `pnpm exec vitest run --project selfhost deploy/selfhost/test/sbx-dns.docker.test.ts deploy/selfhost/test/clamd-guard.docker.test.ts`; the smoke phase `documents`; `deploy/selfhost/proof/upgrade-from-816e24e.mjs`; `deploy/selfhost/proof/preview-hashes.mjs <dev image> <stack image>` (a preview hash keys a VLM cassette).

## T8 P6-5: the wiki-curator's production composition and image (not yet a service)

The curator now has a production entry (`apps/wiki-curator/src/curator-server-prod.ts`, the three loops of `serve-requests` and nothing else) and an image target, `wiki-curator`. P6-6 (below) added it to the Compose file, the image list, CI and the digest record.

At boot it proves, in this order: its configuration (`loadProdCuratorConfig`, all violations together), Postgres as `wiki_writer` with `verify-full`, the two-way deployment marker, the sealed `ops_admin`, the `wiki-snapshots` store as the `curator` user (one object, `_health/curator-boot`, put and read back), and Valkey with its password over TLS. A failure ends the process (exit 2 for a named refusal, 1 otherwise). The boot steps it shares with core and ops-api are in `packages/boot`. `INFRA_PROFILE=azure` is refused until P16.

It has no listener. Health is the file `/tmp/curator.heartbeat`, rewritten only after all three loops (inbox, crawl runs, verification) have completed a successful pass; `node /app/heartbeat-check.mjs` fails when it is older than 120 s. SIGTERM waits up to 25 s for a run in flight and exits 0.

| What                          | Value                                                                                                                                                                                                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| User                          | `10012:10012`                                                                                                                                                                                                                                                                                                      |
| Writable                      | a tmpfs `/tmp` only (`HOME=/tmp`); the root filesystem can be read-only                                                                                                                                                                                                                                            |
| Secret files in `SECRETS_DIR` | `wiki_writer_db_password`, `valkey_password`, `s3_curator_secret_access_key`; in `AI_MODE=live` also `openai_api_key`, `gemini_api_key`                                                                                                                                                                            |
| Environment                   | `INFRA_PROFILE`, `VENDOR_MODE`, `EDGE_MODE`, `PUBLIC_BASE_DOMAIN`, `PG_HOST`/`PG_PORT`/`PG_DATABASE`/`PG_SSLMODE=verify-full`/`PG_SSLROOTCERT`, `SECRETS_DIR`, `VALKEY_URL` (`rediss://`, no password), `VALKEY_CA_PATH`, `S3_ENDPOINT` (https), `S3_ACCESS_KEY_ID`, `S3_CA_PATH`, the `AI_*` settings of the core |
| Run it with                   | an init process (the browser's children), all capabilities dropped, `no-new-privileges`                                                                                                                                                                                                                            |

Build and check it by hand (from `src/`):

```sh
docker build -f deploy/images/Dockerfile --target wiki-curator \
  --label com.prometheus.source-hash=$(node --import tsx -e "import('./deploy/selfhost/cli/source-hash.ts').then(m=>console.log(m.sourceHash('.')))") \
  -t prometheus/wiki-curator:local .
pnpm prod-image-check prometheus/wiki-curator:local --role wiki-curator
```

The proofs (scratch project `prometheus-probe-p65-cur`, made by the real `init`, everything removed afterwards; they need Docker and take about five minutes): wrong marker, wrong CA and wrong login for each store, a member of `ops_admin`, a page rendered inside the image with no network, a planted local fake that `prod-image-check` refuses, the heartbeat and SIGTERM.

```sh
node --conditions=@prometheus/source --import tsx deploy/selfhost/proof/curator-image.mjs
```

## T8 P6-6: the curator in the stack, behind its egress rules

Two services joined the self-host stack (eight first-party images, eighteen volumes):

- **`curator-net`** (`deploy/images/curator-net/`, node-alpine plus `nftables=1.1.6-r1`): owns the network namespace (networks `data` and `curator_out`), loads ONE rule file with `nft -f` (its own table; never `flush ruleset`), tests itself, then stays. The only service with a capability (`NET_ADMIN`, kept because reading the DNS counter needs it). It logs `DNS_QUERY_VOLUME` every hour.
- **`curator`**: `network_mode: service:curator-net`, uid 10012, no capability, read-only root, secrets volume `secrets_curator` (copies of `wiki_writer_db_password`, `valkey_password`, `s3_curator_secret_access_key`; in live mode also the model keys the core holds).

**What the rules allow** (output chain, policy drop): PostgreSQL, Valkey and MinIO by their fixed addresses and ports; DNS to Docker's resolver `127.0.0.11` (and, for root in the namespace only, port 53 upstream, which Docker's forwarder needs on a Linux engine); loopback except port 9; TCP 443 to public addresses. **Dropped:** all IPv6, loopback port 9, anything else to `127.0.0.11`, `0/8 10/8 100.64/10 127/8 169.254/16 172.16/12 192.168/16 224.0.0.0/3`, all other UDP, everything else (TCP 80 included: seeds are `https`).

**Start window and restarts.** Before it reads a secret, the curator connects to `127.0.0.1:9`: a timeout means the rules are loaded; a refusal ends the process (`EGRESS_RULES_MISSING`, exit 2). While serving it repeats the check every 5 s and ends at once if the rules are gone. When the sidecar restarts, the curator is left in the old namespace with loopback only (closed, not open); after 15 s without a network it ends and Docker starts it in the current namespace. `docker compose restart curator-net` restarts both.

**One case needs a person.** Docker tries that restart once. If the sidecar is still not running then (stopped or killed and not restarted), the curator stays `exited` (fail closed): `pnpm selfhost:up` starts both.

**Object store.** A read of a missing key as the `curator` user returns "absent" on MinIO without any listing right (measured by the contract runner; AWS S3 would answer 403).

**Limits.** A model API key added after `init` is not copied into `secrets_curator` by itself (a later `selfhost:secret` step). The rules allow any public address on 443: which hosts the crawler visits is still the application's allow-list and SSRF guard. The Vertex and OpenAI endpoints of a live deployment must be public addresses on 443.

```sh
pnpm exec vitest run --project selfhost deploy/selfhost/test/curator-egress.docker.test.ts   # block/allow matrix with controls, start orders, 20 restarts each; about 20 minutes
node --conditions=@prometheus/source --import tsx deploy/selfhost/proof/upgrade-from-969f870.mjs <old-tree>   # 17 -> 18 volumes from the real previous code
```

## T8 P6-7: the whole stack, proved at full size

No new feature. What changed, and how to prove it again.

- **A changed config file now recreates its container.** Compose does not look inside the file behind a `configs:` entry, so a new `clamd.conf`, `guard.mjs`, `pg_hba.conf`, `valkey.conf`, MinIO policy or updater script was on disk while the old process kept running. Each service that mounts one carries a label `com.prometheus.config.<name>` whose value the CLI fills with the file's sha256 (`deploy/selfhost/cli/config-hash.ts`). The egress rules are inside the `curator-net` image, so a change there is `IMAGES_OUTDATED` and needs `up --build`.
- **The smoke’s "curator cannot reach X" rows have three answers** (`proof/blocked-row.mjs`): blocked while the same networks without the rules connect is a pass; a target they cannot reach either is a declared SKIP; a connection from inside fails. The host is addressed by the engine’s `host-gateway` address (the name `host.docker.internal` does not exist on a Linux engine), with a service of the host opened for the row. On a Linux engine the published edge (bound to 127.0.0.1) is expected to be a SKIP; this is not proven on Linux until GitHub runs it.
- **`selfhost:status` prints a line for every service of the table**, `not running (no container)` when there is none; health is shown only for a running container.

### Memory

`REQUIRED_AVAILABLE_MIB` (`deploy/selfhost/cli/preflight.ts`) is **4608 MiB**. Rule: the measured peak of every service, as if all came at once, plus 1024 MiB, rounded up to 256.

| Service             | Peak MiB | Limit MiB | Service     | Peak MiB | Limit MiB |
| ------------------- | -------- | --------- | ----------- | -------- | --------- |
| clamd               | 961      | 3072      | curator     | 227      | 1536      |
| clamav-updater      | 820      | 1536      | postgres    | 170      | 1024      |
| minio               | 318      | 512       | core        | 150      | 768       |
| migrate (its limit) | 256      | 256       | doc-sandbox | 149      | 1024      |
| minio-init          | 128      | 128       | ops-api     | 93       | 384       |
| edge                | 75       | 128       | web-ssr     | 60       | 256       |
| clamd-guard         | 34       | 64        | curator-net | 28       | 64        |
| mailpit             | 24       | 128       | valkey      | 16       | 192       |

Sum of the peaks 3509 + 1024 = 4533, rounded up **4608**. The sum of the limits is 11072 MiB; a limit is a ceiling against a runaway, not a reservation. A second `up` counts what the deployment's own containers already hold as available.

In use (measured, largest moment of all samples): **about 2.0 GiB** for the whole stack, during the document phase with a signature update. A computer with 16 GB gives Docker about 7.8 GB by default (WSL2: half) and passes. A computer with 8 GB gives about 3.9 GB and is refused with `SELFHOST_MEMORY_LOW`; `--accept-low-memory` starts it, and it has not been tried on such a computer.

Not measured: a 15 MB document in the sandbox, a heavy page in the curator, a grown database.

### Proofs

```text
pnpm smoke:selfhost                      # now with the full network matrix (phase `matrix`, with its failing control), status rows, a pending document resuming
node --conditions=@prometheus/source --import tsx deploy/selfhost/proof/whole-stack.mjs <copy of f26a3ae>   # see the head of the file
node deploy/selfhost/proof/signatures.mjs            # on a smoke stack left up by `smoke:selfhost up signin documents`; downloads signatures once from database.clamav.net
node deploy/selfhost/proof/memory-sample.mjs prometheus-selfhost-smoke out.json stopfile    # beside any run; ends when stopfile exists
```

### Known, not changed here

- **A published port is reachable across open networks** (seen on Docker Desktop): containers on `core_out` and `clamav_out` can connect to the edge's two ports and, in a rehearsal, to Mailpit's viewer, which holds the sign-in codes. Internal networks and the curator's namespace cannot. The matrix lists these pairs by name.
- **`up --build` builds only what is outdated** (the source-hash label of the image against the sources on this computer), so with unchanged sources nothing is recreated.
- A rehearsal judges documents with recorded answers: a document it has no recording for ends `REJECTED PROCESSING_FAILED`.

## T8 P7: backup, restore, secrets, the first administrator, the launch catalogue

All commands run from `src/` on the machine that runs the stack. A passphrase is read from a file or from standard input, never from the command line. Relative paths are taken from the folder you run the command in.

```powershell
# one encrypted copy (the site does not answer while it is taken); the folder must be outside this repository
pnpm selfhost:backup --out D:\prometheus-backups --passphrase-file D:\keys\backup-passphrase.txt
# the daily export of who was erased (needed to restore an older backup; no job is installed for you)
pnpm selfhost:backup --erasures-only --out D:\prometheus-backups --passphrase-file D:\keys\backup-passphrase.txt
# into an EMPTY deployment only; newer erasures files are taken from the folder that holds the backup (or --erasures <folder>)
pnpm selfhost:restore --from D:\prometheus-backups\<time> --passphrase-file D:\keys\backup-passphrase.txt --confirm prometheus-selfhost
# removing a deployment that has been backed up saves the erasures first
pnpm selfhost:down --purge-data --confirm prometheus-selfhost --erasures-out D:\prometheus-backups --passphrase-file D:\keys\backup-passphrase.txt

pnpm selfhost:secret rotate valkey_password        # a secret the program drew; the services that read it are recreated
Get-Content -Raw D:\keys\resend.txt | pnpm selfhost:secret set resend_api_key   # a value from a vendor
pnpm selfhost:secret resume                        # after an interrupted change (--build after an update of the program)

pnpm selfhost:admin enroll --email you@example.com --name "Your Name" --role SUPER_ADMIN --reason "first administrator" --out state.json
pnpm selfhost:admin finish --state state.json --response response.json --reason "first administrator"

pnpm selfhost:trust --show                         # what trust would do; `trust` and `trust --remove` change the Windows certificate store
pnpm seed:az-launch                                # the reviewed catalogue: 58 official domains, 68 crawl targets; safe to run again
```

Task Scheduler, once a day (run it yourself if you want it): `schtasks /Create /SC DAILY /ST 03:00 /TN prometheus-erasures /TR "cmd /c cd /d <path to src> && pnpm selfhost:backup --erasures-only --out <folder> --passphrase-file <file>"`.

- A backup is one folder: `HEADER.json` (format, key parameters, salt), `manifest.json.enc`, `pg.dump.enc`, `roles.sql.enc` (no passwords), `secrets.tar.enc` (secret volumes, certificates, authorities, init record, Caddy state), `buckets/*.tar.enc`, `SHA256SUMS`. Key: scrypt (N=2^17, r=8, p=1) then HKDF per file; AES-256-GCM in 1 MiB chunks. The virus database and Valkey are not copied. Keep backups at most 30 days: an older one is refused.
- Restore checks the hashes and decrypts every file before it touches Docker, then applies the erasures made after the backup with their original instants. The application half of that runs inside the `core` image (`dist-prod/prod-restore-replay.js`), so checklists reopen and tickets are raised as they were the first time.
- A restore records that it is under way before it restores anything. If it is killed, `up`, `backup`, `secret`, `admin` and `seed` answer `RESTORE_INTERRUPTED` (exit 6) and `status` says so: purge (`selfhost:down --purge-data --no-erasures-export --confirm <project>`) and restore again.
- The newest erasures file must be at most 48 hours old (`--accept-stale-erasures` restores anyway); `status` shows the age of the last export and warns above 36 hours. A restore writes `deploy/selfhost/generated/<project>/restore-report-<time>.json` (ids and codes only) and prints what it could not bring forward (consent withdrawals, revocations, rotations, later orders). In a live deployment it does not start the application: `selfhost:up` is the confirmation.
- `selfhost:secret` checks everything `selfhost:up` would check before it removes a service, and prints the way back if it stops halfway.
- A backup restarts only the services it stopped.
- Secrets that can be rotated: the database logins, `pg_admin_password`, `valkey_password`, the three S3 keys, `minio_root_password`, `certificates` (leaf certificates). Keys that protect stored data are not rotated here.
- The launch catalogue is `fixtures/wiki/az-launch-targets.json`, a byte copy of the vault file `engineering/fixtures/seed-az-launch-catalog-2027.json` with its hash pinned in `apps/wiki-curator/src/seed/az-launch.ts`.

## T8 P16: the Azure target (adapters, `deploy/tofu`, `tofu:check`)

**Nothing here has run on Azure.** The same images and the same `packages/infra-ports` interfaces serve both targets; only adapters and composition differ.

- **Secrets:** `AzureKeyVaultSecretsAdapter` (`packages/secrets-file`), one key vault per process, names with `_` as `-` (`app_core_db_password` is the secret `app-core-db-password`). The edge reads two more, mounted by the platform: `edge-tls-cert` and `edge-tls-key`.
- **Vault:** `AzureVaultBlobStore` and `AzureVaultBlobReader` (`packages/infra-adapters/azure`): user-delegation links only, at most 5 minutes (`SAS_TTL_EXCEEDED`), https only, one exact blob, the content type signed. A browser reaches the account only through the edge (`blob.<domain>`). One contract suite runs against S3 and Azure (`packages/infra-adapters/test/support/*-contract.ts`).
- **Uploads (ADR-S-T8-17):** `presignPut` answers `{url, headers}`: the headers are what the store requires from whoever performs the PUT (S3: the signed content type; Azure: also `x-ms-blob-type`), from the closed list `PUT_LINK_HEADER_NAMES`. The core puts them in the signed job as `clean_put_headers` and `preview_put_headers`; the sandbox sends exactly those, and answers 400 to a job with any other name or value. Core and doc-sandbox images must therefore come from the same release. A browser still sends only the content type: on Azure the edge deletes every `x-ms-*` header a client sent and sets the blob type itself.
- **Curator:** `EGRESS_DENY_CANARIES` (two or more `ip:port`) must time out before a secret is read and every 60 s after (`EGRESS_CANARY_MISSING`, `EGRESS_RULES_MISSING`). `node dist-prod/curator-server-prod.js --egress-probe` prints what the process reaches as one JSON line and exits 0 or 2; the job `wiki-curator-egress-probe` runs it.
- **Azure variables of the processes:** `AZURE_KEY_VAULT_URL`, `AZURE_CLIENT_ID`, `AZURE_BLOB_ACCOUNT_URL`, `EGRESS_DENY_CANARIES`. `S3_*` and `SECRETS_DIR` are not inputs there.

**`deploy/tofu`**: `envs/prod` is the root; the mode facts are one map in `envs/prod/main.tf` (`VENDOR_MODE` is the literal `live`); images are the variables of `deploy/selfhost/compose.yaml`, pinned by digest. Six Container Apps environments, because traffic inside one may not cross a network rule. Core and ops-api reach their vendors through the outbound public IP that Container Apps manages for each environment, not through the default outbound access of virtual machines: the zone subnets are delegated, so the service manages the way out and no NAT gateway is needed. The platform may change that IP, so no vendor's allow-list may name it.

| Environment                                                            | Runs                              | May start a connection to                                   |
| ---------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------- |
| `cae-front` (the only public one, port 8443, Cloudflare's ranges only) | edge, web-ssr                     | core, ops-api, the vault account, their key vaults          |
| `cae-core`                                                             | core                              | its stores, the sandbox, vendors                            |
| `cae-ops-api`                                                          | ops-api                           | its stores, vendors                                         |
| `cae-migrate`                                                          | the migrate job                   | Postgres, its key vault                                     |
| `cae-wiki-curator`                                                     | the curator, the egress probe job | any public host on TCP 443, its three stores, its key vault |
| `cae-sandbox` (its own VNet, names blocked)                            | doc-sandbox, clamd with its guard | the vault account                                           |

```sh
pnpm tofu:check                 # policy rules with failing controls, env contract, then in a container without network: fmt, init, validate, the whole plan against mocked providers
node deploy/tofu/check/run.mjs --policy-only   # the first two; no Docker
```

The first run builds `prometheus/tofu-check:<hash>` (OpenTofu by digest, three providers by the checksums of `.terraform.lock.hcl`); after that nothing is downloaded. To move a version: change `versions.tf` and the Dockerfile, regenerate the lock file with `tofu providers lock -platform=linux_amd64`.

**Certificates.** The listeners keep the stack CA of the self-hosted target. Their leaves must name `core.prometheus.internal`, `ops-api.prometheus.internal` and `web-ssr`. `edge-tls-cert` is a Cloudflare origin certificate for the domain and `*.` of it.

**Only a real account can prove (the cutover, P17):**

- Azure accepts the plan at all; quotas, SKUs and regions; that key vaults and the registry are reachable by the platform with public access off.
- TCP ingress passes TLS through untouched; an `HTTPS` probe does not verify the certificate; IP restrictions apply to TCP ingress and see the real client; the peer the edge sees is inside `snet-front`. Until a forged `cf-ipcountry` from outside Cloudflare is seen to be dropped, treat the client address as unproven.
- The rules of `nsg-curator` are enforced (`--egress-probe`, and the same canaries CONNECTED from the core's environment).
- The DNS block of the sandbox does not stop its environment from starting (the allowed names are a guess), and four replicas really take one job each.
- An `EmptyDir` is writable by the user of the edge image (the 0400 copy of its key).
- `GRANT pg_signal_backend` by the server admin (migration 0041, `modules/postgres`): unproven. If Azure refuses it, the migrate job stops there.
- A PUT with exactly the headers of its link is a 201, and one without `x-ms-blob-type` is refused; the signed `content-length` and content type are enforced; one document goes clean end to end.
- Core reaches a named vendor on 443 with no NAT gateway.
- The curator's container gets no token of the image-pull identity (`identitySettings`, lifecycle `None`).

**Open on this target:** `prod-restore-replay` takes its request on standard input, which a Container Apps job does not have; the daily export of erasures is a host command of the self-hosted CLI and has no Azure form.

## T8 P15: the offline evals

```sh
pnpm --filter @prometheus/core eval:intake         # 30 dialogues (10 az, 10 ru, 10 en): at least 92 % of the slots exact, replies in the student's language, no guarantee, no link
pnpm --filter @prometheus/core eval:doc-vlm        # 28 specimens of Utopia (UTO): at least 97 % of the class, field and decision verdicts, 0 health items sent to a model
pnpm --filter @prometheus/core eval:essay-review   # 12 essays: comments only; one rewritten sentence fails the run
pnpm --filter @prometheus/core eval:doc-vlm --corrupt passport-01   # a failing control: spoils one committed answer, exits 1
```

- **What a pass means.** The committed answers go through the real model router (replay) and the real product code, so a pass proves the pipeline and the thresholds and measures no model. The report says so: `run: OFFLINE`, `accuracy: NOT_MEASURED`, `answers: SYNTHETIC`, model ids with a `replay:` prefix. Its schema refuses an offline report that claims anything else.
- **The report** is JSON on stdout: corpus hash, prompt id, version and hash, model ids, every metric with its threshold, the ids of the misses. Exit 0: every threshold holds. Exit 1: one does not. Exit 2: not a command.
- **Where things are.** `packages/evals`: the corpora with their `PROVENANCE.md`, the pure scorers, the runner. `apps/core/src/evals`: the product code each eval judges. For documents that is the whole validation run (`DocumentValidator`), and "sent to a model" is counted at the model port.
- **Slots are compared after normalisation:** order of a list, spaces and Unicode form do not count (letter case only in free text); everything else does.
- **Live variants** are wired in `apps/core/src/evals/live.ts` for the cutover runner (`preflight:live-cutover`, P17) and have no command of their own. They replace `eval:intake-live`. They were never run in T8.
