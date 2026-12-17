// DEV SERVERS ONLY (the publicDir of vite dev / astro dev, never of a build): the runtime config of the three dev servers (web-public 7111,
// web-app 7112, web-ops 7113) with the local stack stand-in values. test/runtime-config.test.ts proves it parses as a valid config.
globalThis.__PROMETHEUS_RUNTIME__ = Object.freeze({
  v: 1,
  domain: 'prometheusedu.localhost',
  origins: Object.freeze({
    site: 'http://prometheusedu.localhost:7111',
    app: 'http://app.prometheusedu.localhost:7112',
    pay: 'http://pay.prometheusedu.localhost:7111',
    ops: 'http://ops.prometheusedu.localhost:7113',
    blob: 'http://localhost:9000',
  }),
  vendorMode: 'live',
  googleClientId: 'local-dev',
  appleClientId: 'local-dev',
  turnstileSiteKey: 'local-dev',
  stripePublishableKey: 'pk_test_localdev',
  voice: true,
  telegramBot: 'PrometheusEduBot',
});
