/**
 * Module-boundary and vendor-SDK allowlist (ENG-T1 §1). `pnpm lint:deps` fails on any violation.
 *
 * Layering (allowed direction ->):
 *   kernel <- contracts <- infra-ports <- infra-adapters
 *   kernel, contracts, db, infra-ports <- ai (ModelRouter; vendor SDKs only in packages/ai/src/adapters)
 *   kernel, contracts, config, db, infra-ports, infra-adapters, ai <- apps/*
 *   apps/core never imports apps/wiki-curator (the single Wiki writer) and vice versa (ENG-T2 Gate 1).
 * Vendor SDKs are confined to the single adapter file that wraps them.
 */
/**
 * Every process an image starts, and the source files that image runs (M-1 of the R1 early read): `deploy/images/image-entries.json`, ONE list shared with the Dockerfile `CMD` lines (a test fails when
 * a `CMD` target is missing from it, or its source from the rule below). A new image role (init, CLI) is added there and is covered at once.
 */
const IMAGE_ENTRY_SOURCES = Object.values(require('./deploy/images/image-entries.json')).map((e) => e.from);

const VENDOR_OWNERS = [
  {
    sdk: 'undici',
    path: '(^|/)node_modules/undici/',
    owner: '^apps/wiki-curator/src/crawler/guarded-http[.]ts$',
  },
  {
    sdk: 'playwright',
    path: '(^|/)node_modules/playwright(-core)?/',
    owner: '^apps/wiki-curator/src/crawler/tier2-playwright[.]ts$',
  },
  {
    sdk: 'pdfjs-dist',
    path: '(^|/)node_modules/pdfjs-dist/',
    owner: '^apps/wiki-curator/src/crawler/pdf-extractor[.]ts$',
  },
  {
    sdk: 'htmlparser2/domhandler',
    path: '(^|/)node_modules/(htmlparser2|domhandler)/',
    owner: '^apps/wiki-curator/src/crawler/html-extractor[.]ts$',
  },
  {
    sdk: '@aws-sdk',
    path: '(^|/)node_modules/@aws-sdk/',
    owner: '^packages/infra-adapters/s3-vault/',
  },
  {
    sdk: 'iovalkey',
    path: '(^|/)node_modules/iovalkey/',
    owner:
      '^packages/infra-adapters/(valkey/valkey-cache|valkey/valkey-rate-limiter|valkey/valkey-counter|valkey/valkey-stream)[.]ts$',
  },
  {
    sdk: '@simplewebauthn/server',
    path: '(^|/)node_modules/@simplewebauthn/server/',
    owner: '^packages/infra-adapters/webauthn/',
  },
  // ---- T7 browser vendor SDKs (ADR-S-T7-12): each lives behind its browser port, in the prod adapter only ----
  {
    sdk: '@simplewebauthn/browser',
    path: '(^|/)node_modules/@simplewebauthn/browser/',
    owner: '^apps/web-ops/src/',
  },
  {
    sdk: '@stripe/stripe-js',
    path: '(^|/)node_modules/@stripe/stripe-js/',
    owner: '^apps/web-(public/src/pay|app/src)/adapters/prod/',
  },
  {
    sdk: '@elevenlabs/client',
    path: '(^|/)node_modules/(@elevenlabs|livekit-client)/',
    owner: '^apps/web-app/src/adapters/prod/',
  },
  {
    sdk: '@tanstack/router+query',
    path: '(^|/)node_modules/@tanstack/(react-router|preact-query)/',
    owner: '^apps/web-(app|ops)/',
  },
  {
    sdk: 'astro',
    path: '(^|/)node_modules/(astro|@astrojs)/',
    owner: '^apps/web-public/',
  },
  {
    sdk: '@azure',
    path: '(^|/)node_modules/@azure/',
    // the Key Vault reader sits beside the file reader (one set of secret rules, and the web-ssr image carries no other vendor SDK); the blob adapters are in infra-adapters
    owner: '^packages/(infra-adapters/(azure/|test/azure-)|secrets-file/src/key-vault-secrets[.]ts$)',
  },
  {
    sdk: 'pg',
    path: '(^|/)node_modules/pg/',
    // the pool factory, the single-session helper of the migrate one-shot (admin-session), plus the test-only modules of the same package (connection-loss ITs, raw login-role sessions, the transaction probe, the
    // multi-session lock-order IT of the tel maintenance functions)
    owner:
      '^packages/db/(src/factory|src/admin-session|test/pg-fault-support|test/raw-login|test/tx-trace|test/t6-tel-partitions[.]it)[.]ts$',
  },
  {
    sdk: 'kysely',
    path: '(^|/)node_modules/kysely/',
    owner:
      '^(packages/db/(src|test)/|packages/ai/src/econ/kysely-|packages/ai/test/|apps/wiki-curator/src/persistence/|apps/wiki-curator/test/|apps/core/src/modules/[^/]+/infra/|apps/core/test/)',
  },
  // TECH_CONSULT-9 H8: the independent ICAO oracle exists for the test tree only; src/ must never import it
  { sdk: 'mrz', path: '(^|/)node_modules/mrz/', owner: '^apps/core/test/' },
  // architect M-A4 C1 M-2: the third-party ZIP reader that proves the in-house STORE writer interoperates; the test tree only
  { sdk: 'jszip', path: '(^|/)node_modules/jszip/', owner: '^apps/core/test/' },
  { sdk: 'openai', path: '(^|/)node_modules/openai/', owner: '^packages/ai/src/adapters/openai[.]ts$' },
  {
    sdk: '@google/genai',
    path: '(^|/)node_modules/@google/genai/',
    owner: '^packages/ai/src/adapters/gemini[.]ts$',
  },
  {
    sdk: '@dbos-inc',
    path: '(^|/)node_modules/@dbos-inc/',
    owner:
      '^(apps/wiki-curator/src/curator/(workflows|durable)|apps/core/src/(durable/dbos|modules/intake/infra/post-call-workflow|modules/apps/infra/dbos-blueprint|modules/vault/infra/dbos-validate)|apps/core/test/support/dbos-[a-z0-9-]+-child)[.]ts$',
  },
  {
    sdk: 'hono',
    path: '(^|/)node_modules/(hono|@hono)/',
    // apps/core HTTP adapters: the app shell, the route table and each module's http/ folder (ENG-T3 §1)
    owner:
      '^(apps/core/(src/(http/|server[.]ts|ops-server[.]ts|modules/[^/]+/http/)|test/)|packages/serve/(src|test)/)',
  },
  {
    sdk: 'jose',
    path: '(^|/)node_modules/jose/',
    owner:
      '^(packages/infra-adapters/oidc/oidc-verifier|apps/core/src/modules/identity/infra/jwt-es256|apps/core/src/modules/admin/infra/jwt-ops-session)[.]ts$',
  },
  {
    // ENG-T4 Gate 1: the Stripe SDK lives ONLY in the prod Stripe adapter (stripe-fake never imports it)
    sdk: 'stripe',
    path: '(^|/)node_modules/stripe/',
    owner: '^packages/infra-adapters/stripe/(stripe-payments|stripe-read-payments|refund-facts)[.]ts$',
  },
  {
    sdk: 'nodemailer',
    path: '(^|/)node_modules/nodemailer/',
    owner: '^packages/infra-adapters/smtp/smtp-mail[.]ts$',
  },
];

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    ...VENDOR_OWNERS.map(({ sdk, path, owner }) => ({
      name: `vendor-sdk-confined:${sdk}`,
      comment: `${sdk} may only be imported by its adapter (${owner})`,
      severity: 'error',
      from: { pathNot: owner },
      to: { path },
    })),
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'kernel-is-leaf',
      comment: 'kernel depends on nothing in the workspace',
      severity: 'error',
      from: { path: '^packages/kernel/' },
      to: { path: '^(packages|apps)/', pathNot: '^packages/kernel/' },
    },
    {
      name: 'counselor-is-read-only',
      comment:
        'the counselor reads the student account and the Wiki and writes only its own conversation and quota rows: it imports no other module (the ops incident port aside) and never the Wiki curator (TC-19 F-29, ENG-T6 5.1)',
      severity: 'error',
      from: { path: '^apps/core/src/modules/counselor/' },
      to: {
        path: '^apps/(core/src/modules/(?!counselor/|ops/index[.]ts)|wiki-curator/|doc-sandbox/)',
      },
    },
    {
      name: 'fb-spends-nothing',
      comment:
        'FIN-FB-01: the feedback engine makes no model call and writes no economics row; the router, the economics port and the ledger stores all live in packages/ai (the database CHECK chk_outbox_feedback_free is the second wall)',
      severity: 'error',
      from: { path: '^apps/core/src/modules/fb/' },
      to: { path: '^packages/ai/' },
    },
    {
      name: 'claim-validator-is-pure',
      comment:
        'the shared claim validator is pure: it imports nothing from the workspace (no kernel, no contracts, no I/O ports)',
      severity: 'error',
      from: { path: '^packages/claim-validator/' },
      to: { path: '^(packages|apps)/', pathNot: '^packages/claim-validator/' },
    },
    {
      name: 'contracts-only-kernel',
      severity: 'error',
      from: { path: '^packages/contracts/' },
      to: { path: '^(packages|apps)/', pathNot: '^packages/(contracts|kernel)/' },
    },
    {
      name: 'ports-are-pure',
      comment: 'infra-ports holds interfaces only: no adapters, db or apps',
      severity: 'error',
      from: { path: '^packages/infra-ports/' },
      to: { path: '^(packages|apps)/', pathNot: '^packages/(infra-ports|contracts|kernel)/' },
    },
    {
      name: 'adapters-implement-ports-only',
      severity: 'error',
      from: { path: '^packages/infra-adapters/' },
      to: {
        path: '^(packages|apps)/',
        pathNot: '^packages/(infra-adapters|infra-ports|contracts|kernel|secrets-file)/',
      },
    },
    {
      name: 'secrets-file-is-a-leaf',
      comment:
        'The hardened file secrets reader is its own package so the web-ssr image can carry it without every vendor SDK of infra-adapters (P5b-4a). It implements the secrets port and may import nothing but the port and the contracts.',
      severity: 'error',
      from: { path: '^packages/secrets-file/' },
      to: { path: '^(packages|apps)/', pathNot: '^packages/(secrets-file|infra-ports|contracts)/' },
    },
    {
      name: 'erasures-export-is-a-leaf',
      comment:
        'The file of the erasure export and the encryption it shares with a backup (T8 P17.3): the core and the self-hosted command line both use it, so it knows the port of the store and nothing else of the workspace.',
      severity: 'error',
      from: { path: '^packages/erasures-export/' },
      to: { path: '^(packages|apps)/', pathNot: '^packages/(erasures-export|infra-ports)/' },
    },
    {
      name: 'serve-is-a-leaf',
      comment:
        'The managed HTTP server (TLS listener, drain, readiness) is shared by core, ops-api and web-ssr: it may import the secrets port and nothing else of the workspace, so no service can leak into it (P5b-4a).',
      severity: 'error',
      from: { path: '^packages/serve/src/' },
      to: { path: '^(packages|apps)/', pathNot: '^packages/(serve|infra-ports)/' },
    },
    {
      name: 'boot-is-a-leaf',
      comment:
        'the boot steps shared by core, ops-api and the wiki-curator (database marker check, Valkey password join, the one-line refusal): config, db, the secrets reader and the managed server only, so no service or vendor SDK can leak into it (P6-5).',
      severity: 'error',
      from: { path: '^packages/boot/src/' },
      to: {
        path: '^(packages|apps)/',
        pathNot: '^packages/(boot|config|db|infra-ports|secrets-file|serve)/',
      },
    },
    {
      name: 'boot-only-from-entries-and-compositions',
      comment:
        'R2 ruling 11: the boot steps (marker check, Valkey password join, the refusal line) belong to a process start: only an app entry (a file directly under src/) or a composition imports packages/boot',
      severity: 'error',
      from: { pathNot: '^apps/[^/]+/src/([^/]+[.]ts$|composition/)|^packages/boot/|(^|/)test/|^tests/' },
      to: { path: '^packages/boot/' },
    },
    {
      name: 'deploy-never-imports-app-modules',
      comment:
        'R2 M-1: the deployment tooling runs application logic as an entry INSIDE an image, never by importing a module of an app: what runs is what the image holds, checked by prod-image-check',
      severity: 'error',
      // the ONE named exception (R2 M-1, ADR-S-T8-07): `selfhost:admin` runs as the cluster administrator in the `migrate` image, which holds no application entry of its own
      from: { path: '^deploy/', pathNot: '^deploy/selfhost/cli/container/admin-job[.]ts$' },
      to: { path: '^apps/[^/]+/src/modules/' },
    },
    {
      name: 'azure-and-local-adapters-isolated',
      comment: 'prod images exclude infra-adapters/local/**: azure must never import local',
      severity: 'error',
      from: { path: '^packages/infra-adapters/azure/' },
      to: { path: '^packages/infra-adapters/local/' },
    },
    {
      name: 'prod-composition-never-local',
      comment:
        'ENG-T3 / ENG-T4 Gate 1 (+ architect M-C1 C1 A-10): the production composition and the ops-api composition can never reach local adapters (mock-oidc, mailpit, turnstile-test, voice-fake, stripe-fake, local-edge) or the compose mock services, directly or transitively. The ops-api ENTRY (ops-server.ts) may read local secrets until the T8 Key Vault port; the composition it calls may not.',
      severity: 'error',
      from: { path: '^apps/core/src/composition/(prod|ops-api)[.]ts$' },
      to: { path: '^(packages/infra-adapters/local/|deploy/)|mock-oidc', reachable: true },
    },
    {
      name: 'curator-prod-composition-never-local',
      comment:
        'P6-5: the production composition and the wiring of the wiki-curator never reach the dev composition, a local adapter or a compose mock, directly or transitively (cli.ts is the dev entry and stays outside).',
      severity: 'error',
      from: { path: '^apps/wiki-curator/src/(composition/prod[a-z0-9-]*|bootstrap)[.]ts$' },
      to: {
        path: '^(packages/infra-adapters/local/|apps/wiki-curator/src/composition/dev[.]ts$|deploy/)|mock-oidc',
        reachable: true,
      },
    },
    {
      name: 'prod-entry-never-local',
      comment:
        'ADR-S-T8-01/-02 (F-12, F-26): a production ENTRYPOINT (the images of the self-hosted and azure profiles; rehearsal runs the same images, A1 H-1) never reaches a local adapter, a dev route or a compose mock, directly or transitively. server.ts and ops-server.ts are the dev entries and stay outside this rule. The entries are listed in deploy/images/image-entries.json (every image role); `deploy/edge` is production code (the edge renderer the edge image runs): only the compose mocks and the bad-image fixture are barred.',
      severity: 'error',
      from: {
        path: [...IMAGE_ENTRY_SOURCES, '^apps/[^/]+/src/(curator-server-prod|prod-[a-z0-9-]+)[.]ts$'].join(
          '|',
        ),
      },
      to: {
        path: '^(packages/infra-adapters/(local|testing)/|apps/core/src/composition/(dev|dev-routes|dev-boot-checks)[.]ts$|apps/wiki-curator/src/composition/dev[.]ts$|packages/config/(src|dist)/dev-core[.]|deploy/(compose|images/test)/)|mock-oidc',
        reachable: true,
      },
    },
    {
      name: 'http-never-own-infra',
      comment:
        'ADR-S-T8-14 (G-2): a core module http/ layer never imports its own infra/: handlers talk to the module app/ ports, and the composition root builds the adapters. (admin-http-never-db is the narrower rule for the admin database types.)',
      severity: 'error',
      from: { path: '^apps/core/src/modules/([^/]+)/http/' },
      to: { path: '^apps/core/src/modules/$1/infra/' },
    },
    {
      name: 'api-client-contracts-type-only',
      comment:
        'ADR-S-T8-14 (G-3): packages/api-client imports @prometheus/contracts as types only, so zod never reaches a browser bundle through it (the pay. island 110 KB gate). Tests are outside this rule; they may parse with the schemas.',
      severity: 'error',
      from: { path: '^packages/api-client/src/' },
      to: { path: '^packages/contracts/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'admin-http-never-db',
      comment:
        'architect M-C1 C1 A-4: the admin HTTP layer registers rows and parses wire input; every transaction, query and database type lives behind the admin app ports (the runner owns the transaction), so a handler cannot open its own',
      severity: 'error',
      from: { path: '^apps/core/src/modules/admin/http/' },
      to: { path: '^packages/db/', pathNot: '^packages/db/dist/index[.]d[.]ts$' },
    },
    {
      name: 'shipped-code-never-testing',
      comment:
        'reviewer M-C1 N-b: infra-adapters/testing holds test-only device stand-ins (the software WebAuthn authenticator); no shipped source and no composition root may reach it, directly or transitively',
      severity: 'error',
      from: {
        path: '^(apps/[^/]+/src/|packages/)',
        pathNot: '(^|/)tests?/|^packages/infra-adapters/testing/',
      },
      to: { path: '^packages/infra-adapters/testing/' },
    },
    {
      name: 'copy-only-kernel',
      comment: 'packages/copy holds verbatim COPY-U1 strings; it depends on kernel (hashing) only',
      severity: 'error',
      from: { path: '^packages/copy/' },
      to: { path: '^(packages|apps)/', pathNot: '^packages/(copy|kernel)/' },
    },
    {
      name: 'core-modules-talk-via-index',
      comment:
        'a core module may use another module only through its public modules/<m>/index.ts (ENG-01 §1)',
      severity: 'error',
      from: { path: '^apps/core/src/modules/([^/]+)/' },
      to: {
        path: '^apps/core/src/modules/[^/]+/',
        pathNot: ['^apps/core/src/modules/$1/', '^apps/core/src/modules/[^/]+/index[.]ts$'],
      },
    },
    {
      name: 'core-app-layer-never-imports-infra',
      comment:
        'the app/ layer of a core module owns its ports and never imports its own infra/ (ENG-01 section 1: dependencies point inward; T5 M-B LOW-1)',
      severity: 'error',
      from: { path: '^apps/core/src/modules/([^/]+)/app/' },
      to: { path: '^apps/core/src/modules/$1/infra/' },
    },
    {
      name: 'settlement-orchestrators-never-import-infra-settlement',
      comment:
        'the settlement orchestrators decide over their store ports; the composition root builds the Kysely adapters (TC-21 A-3 / architect L-1)',
      severity: 'error',
      from: { path: '^apps/core/src/modules/commerce/settlement/' },
      to: { path: '^apps/core/src/modules/commerce/infra/settlement/' },
    },
    {
      name: 'msg-never-imports-modules',
      comment:
        'the msg module owns the TemplateRenderer port and never imports another module: the composition root builds the registry (TC-26 section 1)',
      severity: 'error',
      from: { path: '^apps/core/src/modules/msg/' },
      to: { path: '^apps/core/src/modules/(?!msg/)' },
    },
    {
      name: 'mail-transport-importers',
      comment:
        'the MailTransportPort subpath is imported only by msg, the OTP / magic-link path of identity (auth-service), the composition, the adapters and tests (TC-26 section 2)',
      severity: 'error',
      from: {
        pathNot: [
          '^apps/core/src/modules/msg/',
          '^apps/core/src/modules/identity/app/auth-service[.]ts$',
          '^apps/core/src/composition/',
          '^packages/infra-adapters/',
          '^packages/infra-ports/',
          '(^|/)test/',
          '^tests/',
        ],
      },
      to: { path: '^packages/infra-ports/src/mail-transport[.]ts$' },
    },
    {
      name: 'telegram-port-importers',
      comment:
        'the TelegramPort subpath is imported only by msg (the student bot), the composition (which also wires the send-only ops alert bot), the adapters and tests (TC-19 F-26)',
      severity: 'error',
      from: {
        pathNot: [
          '^apps/core/src/modules/msg/',
          '^apps/core/src/composition/',
          '^packages/infra-adapters/',
          '^packages/infra-ports/',
          '(^|/)test/',
          '^tests/',
        ],
      },
      to: { path: '^packages/infra-ports/src/telegram[.]ts$' },
    },
    {
      name: 'durable-is-leaf',
      comment:
        'apps/core/src/durable is the engine-facing funnel (Durable shapes, sanitation, keys): it never reaches a module, the composition or http (architect L-4)',
      severity: 'error',
      from: { path: '^apps/core/src/durable/' },
      to: { path: '^apps/core/src/(modules|composition|http)/' },
    },
    {
      name: 'packages-never-import-apps',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
    {
      name: 'crawler-core-stays-off-adapters',
      comment: 'crawler/curator modules depend on ports; only bootstrap.ts (composition root) picks adapters',
      severity: 'error',
      from: { path: '^apps/wiki-curator/src/(crawler|curator|seed|persistence)/' },
      to: { path: '^packages/infra-adapters/' },
    },
    {
      name: 'curator-uses-repository-ports',
      comment: 'curator code talks to repository ports, never to Kysely implementations',
      severity: 'error',
      from: { path: '^apps/wiki-curator/src/curator/' },
      to: { path: '^apps/wiki-curator/src/persistence/kysely-' },
    },
    {
      name: 'core-never-imports-curator',
      comment: 'apps/core (app_core, SELECT-only on wiki.*) cannot reach the wiki_writer app or its adapters',
      severity: 'error',
      from: { path: '^apps/core/' },
      to: { path: '^apps/wiki-curator/' },
    },
    {
      name: 'curator-never-imports-core',
      severity: 'error',
      from: { path: '^apps/wiki-curator/' },
      to: { path: '^apps/core/' },
    },
    {
      name: 'core-modules-via-index',
      comment: 'outside a module, only its public modules/<m>/index.ts may be imported (ENG-01 §1)',
      severity: 'error',
      from: { path: '^apps/core/src/', pathNot: '^apps/core/src/modules/' },
      to: { path: '^apps/core/src/modules/[^/]+/', pathNot: '^apps/core/src/modules/[^/]+/index[.]ts$' },
    },
    {
      name: 'matching-domain-is-pure',
      comment: 'the $0 L1 engine has zero I/O: domain code imports only contracts, kernel and its own domain',
      severity: 'error',
      from: { path: '^apps/core/src/modules/[^/]+/domain/' },
      to: {
        path: '^(packages|apps)/|(^|/)node_modules/',
        pathNot:
          '^(packages/(contracts|kernel)/|apps/core/src/modules/[^/]+/domain/|apps/core/src/modules/requirements/)|(^|/)node_modules/zod/',
      },
    },
    {
      name: 'requirements-is-a-leaf',
      comment:
        'architect M-A4 C1 C-2: the requirement registry is pure data shared by vault and apps; it imports contracts and itself only, so neither of them can ever be closed into a cycle through it',
      severity: 'error',
      from: { path: '^apps/core/src/modules/requirements/' },
      to: {
        path: '^(packages|apps)/',
        pathNot: '^(packages/contracts/|apps/core/src/modules/requirements/)',
      },
    },
    {
      name: 'ai-package-boundaries',
      comment: 'packages/ai depends only on kernel, contracts, db and infra-ports',
      severity: 'error',
      from: { path: '^packages/ai/' },
      to: { path: '^(packages|apps)/', pathNot: '^packages/(ai|kernel|contracts|db|infra-ports)/' },
    },
    {
      name: 'crawler-uses-repository-port',
      comment: 'crawler code talks to the WikiRepository port, never to the Kysely implementation',
      severity: 'error',
      from: { path: '^apps/wiki-curator/src/crawler/' },
      to: { path: '^apps/wiki-curator/src/persistence/kysely-' },
    },
    {
      name: 'doc-sandbox-is-air-gapped-code',
      comment:
        'ENG-T5 5.1 / Gate 1: the only process that parses an untrusted document has ZERO database, durable-workflow, cache or vendor-SDK code, and imports nothing from the monorepo',
      severity: 'error',
      from: { path: '^apps/doc-sandbox/src/' },
      to: {
        path: '^(packages|apps)/(?!doc-sandbox/)|(^|/)node_modules/(pg|pg-[a-z]+|kysely|@dbos-inc|iovalkey|ioredis|redis|@aws-sdk|@smithy|stripe|openai|@google|@azure|hono|jose|nodemailer)(/|$)',
      },
    },
    {
      name: 'nothing-imports-doc-sandbox',
      comment: 'the sandbox is reached over its signed HTTP envelope only, never imported',
      severity: 'error',
      from: { path: '^(apps/core|apps/wiki-curator|packages)/', pathNot: '/test/' },
      to: { path: '^apps/doc-sandbox/' },
    },
    {
      name: 'no-test-imports-in-src',
      severity: 'error',
      from: { path: '/src/' },
      to: { path: '/test/' },
    },
    // ---- T7 web surfaces (ADR-S-T7-01). ESLint repeats the app allowlist for .astro frontmatter, which this tool cannot parse. ----
    {
      name: 'web-surfaces-import-allowlist',
      comment:
        'ADR-S-T7-01: a web app imports only itself and packages/{contracts,copy,ui-tokens,api-client,telemetry-core,feedback-whisper,runtime-config}',
      severity: 'error',
      from: { path: '^apps/(web-(?:public|app|ops))/' },
      to: {
        path: '^(packages|apps)/',
        pathNot: [
          '^apps/$1/',
          '^packages/(contracts|copy|ui-tokens|api-client|telemetry-core|feedback-whisper|runtime-config)/',
        ],
      },
    },
    {
      name: 'web-no-unresolvable-imports',
      comment:
        'an undeclared workspace package is not linked by pnpm, so its edge is unresolvable and every allowlist rule above would silently miss it',
      severity: 'error',
      from: {
        path: '^(apps/web-[a-z]+|packages/(ui-tokens|telemetry-core|feedback-whisper|api-client|runtime-config))/',
      },
      to: { couldNotResolve: true },
    },
    {
      name: 'web-packages-import-allowlist',
      comment:
        'ADR-S-T7-01: the frontend packages stay inside the same allowlist and never reach backend code',
      severity: 'error',
      from: { path: '^packages/(ui-tokens|telemetry-core|feedback-whisper|api-client|runtime-config)/' },
      to: {
        path: '^(packages|apps)/',
        pathNot:
          '^packages/(contracts|copy|ui-tokens|api-client|telemetry-core|feedback-whisper|runtime-config)/',
      },
    },
    {
      name: 'telemetry-core-is-a-leaf',
      comment:
        'telemetry-core (<= 2.8 KB gz) imports no other frontend package; contracts as types only (next rule)',
      severity: 'error',
      from: { path: '^packages/telemetry-core/' },
      to: { path: '^packages/(copy|ui-tokens|api-client|feedback-whisper)/' },
    },
    // ---- T8 (ADR-S-T8-14, review G-1): the pay. island. It is one origin and one 110 KB gz bundle, so it shares nothing with the public site by accident. ----
    {
      name: 'pay-island-allowlist',
      comment:
        'pay. (apps/web-public/src/pay/**) imports nothing from the rest of web-public/src (ENG-T8 M-A item 1): any such edge pulls site code into the 110 KB gz shell',
      severity: 'error',
      from: { path: '^apps/web-public/src/pay/' },
      to: {
        path: '^apps/web-public/src/',
        pathNot: '^apps/web-public/src/pay/',
      },
    },
    {
      name: 'pay-island-no-inbound',
      comment:
        'no public-site module imports from pay/ (the route page pages/pay/ is its only mount point): pay. stays removable and its bundle stays what it declares',
      severity: 'error',
      from: { path: '^apps/web-public/src/', pathNot: '^apps/web-public/src/(pay/|pages/pay/)' },
      to: { path: '^apps/web-public/src/pay/' },
    },
    {
      name: 'pay-and-telemetry-import-contracts-as-types-only',
      comment: 'ADR-S-T7-01: pay. (110 KB gate) and telemetry-core keep zod out of their bundles',
      severity: 'error',
      from: { path: '^(packages/telemetry-core/|apps/web-public/src/pay/)' },
      to: { path: '^packages/contracts/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'backend-never-imports-web',
      comment:
        "server code never depends on a browser surface or frontend package. R1 S-5: the edge, migrate, serve, secrets-file and boot are server code too. The one exception is the edge TEST that runs the web build's own CSP hash functions (apps/web-public/csp/inline-hashes.mjs), so that the edge and the build cannot disagree.",
      severity: 'error',
      from: {
        path: '^(apps/(core|wiki-curator|doc-sandbox|edge|migrate)|packages/(kernel|contracts|copy|db|ai|config|infra-ports|infra-adapters|claim-validator|serve|secrets-file|erasures-export|boot))/',
      },
      to: {
        path: '^(apps/web-|packages/(ui-tokens|telemetry-core|feedback-whisper|api-client)/)',
        pathNot: '^apps/web-public/csp/inline-hashes[.]mjs$',
      },
    },
    {
      name: 'edge-boundary',
      comment:
        "R1 S-5 (A1): the edge process reads the shared configuration, the contracts (header names) and the runtime-config renderer, and runs the renderer of deploy/edge. It imports no other package and no other app (its web-root test reads the web build's CSP hash functions, the one exempt file).",
      severity: 'error',
      from: { path: '^apps/edge/' },
      to: {
        path: '^(packages|apps)/',
        pathNot:
          '^(apps/edge/|packages/(config|contracts|runtime-config)/|apps/web-public/csp/inline-hashes[.]mjs$)',
      },
    },
    {
      name: 'migrate-boundary',
      comment:
        'R1 S-5: the migrate one-shot imports the database package, the adapters of the infra ports and the ports; no application, no model, no domain module of the core.',
      severity: 'error',
      from: { path: '^apps/migrate/' },
      to: {
        path: '^(packages|apps)/',
        pathNot: '^(apps/migrate/|packages/(db|infra-adapters|infra-ports)/)',
      },
    },
    {
      name: 'web-ssr-boundary',
      comment:
        'R1 S-5 (A1): the SSR process serves a build of web-public and imports only the contracts, the runtime-config renderer, the managed HTTP server and the file secrets reader; it reaches no backend module, no database and no model.',
      severity: 'error',
      from: { path: '^apps/web-ssr/' },
      to: {
        path: '^(packages|apps)/',
        pathNot: '^(apps/web-ssr/|packages/(contracts|runtime-config|serve|secrets-file)/)',
      },
    },
    {
      name: 'web-prod-adapters-never-local',
      comment:
        'ADR-S-T7-12: a production browser adapter never reaches a local adapter (dist fitness repeats this on output)',
      severity: 'error',
      from: { path: '^apps/web-[a-z]+/src/(pay/)?adapters/prod/' },
      to: { path: '^apps/web-[a-z]+/src/(pay/)?adapters/local/', reachable: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    // workspace build output only: an unanchored `dist` would also drop every vendor package whose types resolve to
    // `node_modules/<sdk>/dist/*.d.ts`, silently erasing those edges from the vendor-confinement rules (T5 M-B HIGH-3)
    exclude: { path: '^(packages|apps)/[^/]+/(dist|dist-prod|dist-probe|\\.turbo|\\.astro)/' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.base.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['@prometheus/source', 'import', 'types', 'default'],
      extensions: ['.ts', '.tsx', '.js', '.mjs', '.json'],
    },
    reporterOptions: { text: { highlightFocused: true } },
  },
};
