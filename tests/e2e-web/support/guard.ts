// ADR-S-T7-16 auto-guard: every test fails on a console error, an uncaught page error, a CSP violation, a request that leaves the page's
// own origin or a script navigation to another origin, or any client storage written before consent (support/client-state.ts: a write trap from the first byte, then a real unload
// and a fresh read of the origin, cookies through the browser context so HttpOnly ones count). Specs import `test`/`expect` from here,
// never from @playwright/test.
import AxeBuilder from '@axe-core/playwright';
import { test as base, expect, type Frame, type Page } from '@playwright/test';
import { NO_CLIENT_STATE, installStorageTrap, unloadAndReadClientState } from './client-state.ts';
import { DOMAIN, LOCAL_BLOB_ORIGIN } from '../../../deploy/edge/matrix.mjs';
import {
  judgeAppSessionCookies,
  judgeCookies,
  judgeWrites,
  offOriginAllowed,
  type VendorProfile,
} from './vendor-profile.ts';

/** A path (exact pathname of the failing resource) or a pattern tested against its full URL. */
export type HttpErrorTarget = string | RegExp;

interface Guard {
  /** Run axe (WCAG 2.1 A/AA) on the current page state and expect zero violations. */
  readonly axe: (page: Page) => Promise<void>;
  /**
   * Declares ONE expected HTTP error response of the test's own scenario (a 404 for a forged token, a 429 when throttled): Chromium logs
   * each as `Failed to load resource: ... status of N`, which the guard otherwise fails on. Consumed once; an unused declaration fails.
   * With `target` (R3a NIT) only a failure of that resource matches, so an unrelated same-status failure is still a problem.
   */
  readonly expectHttpError: (status: number, target?: HttpErrorTarget) => void;
  /**
   * Declares ONE expected CSP refusal of the test's own scenario (T7 M-B4: the local edge's app. CSP has no presigned-upload origin, so
   * the browser's PUT to the object store is refused at the boundary — the production matrix carries that origin, the local one cannot).
   * `directive` is the effective directive (`connect-src`), `blocked` matches the blocked URL. Consumed once (its console line with it);
   * an unused declaration fails. Every other violation still fails the test.
   */
  readonly expectCspViolation: (directive: string, blocked: RegExp) => void;
  /**
   * Declares ONE expected `console.error` line of the test's own scenario (T8 P3: an app reports a missing or invalid `/runtime-config.js`
   * to the console before it shows its transport-failure state). Matched against the line's text; consumed once; an unused declaration
   * fails. Every other console error still fails the test.
   */
  readonly expectConsoleError: (text: RegExp) => void;
}

interface GuardOptions {
  /** `none` everywhere; the env-gated Stripe spec alone sets `stripe` (support/vendor-profile.ts). */
  readonly vendorProfile: VendorProfile;
  /**
   * The student app's host for a signed-in journey (`app.prometheusedu.localhost`), or `null` (default): then the ONE first-party
   * cookie ADR-S-T7-07 mandates, `__Host-prom_rt` (HttpOnly, Secure, Strict, Path=/, host-only), is accepted on that host and checked
   * attribute by attribute; every other cookie is judged as before. Storage stays forbidden in every case.
   */
  readonly appSession: string | null;
}

interface ExpectedHttpError {
  readonly status: number;
  readonly target: HttpErrorTarget | undefined;
}

function matchesTarget(target: HttpErrorTarget | undefined, resource: string): boolean {
  if (target === undefined) return true;
  if (typeof target !== 'string') return target.test(resource);
  try {
    return new URL(resource).pathname === target;
  } catch {
    return false;
  }
}

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

/** What the request watcher saw that the guard must fail on, plus every http(s) origin the tab committed a document on. */
export interface RequestWatch {
  /** Exempts the next main-frame navigation to exactly this URL (a navigation the test or the guard itself issued), once. */
  readonly expectNavigation: (target: string) => void;
  readonly visitedOrigins: () => readonly string[];
}

/**
 * MED-A (R2 cycle 2): a main-frame navigation is exempt only when the harness issued it (`page.goto`, through `expectNavigation`, matched
 * at most once) or when it stays on the origin of the document that is leaving (a same-site link or meta refresh). A script-driven
 * navigation to another origin (`location.assign`, a form post, `window.open` in the same tab) is a problem, as is every sub-resource
 * request off the page's origin. `data:` URLs never leave the page.
 */
export function watchRequests(
  page: Page,
  problems: string[],
  vendorProfile: VendorProfile = 'none',
): RequestWatch {
  const issued: string[] = [];
  const visited: string[] = [];
  // the origin of the last committed document: a request an unloading page sends (a keepalive fetch) is still judged against it
  let origin: string | undefined;
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame() || !/^https?:/.test(frame.url())) return;
    origin = new URL(frame.url()).origin;
    if (!visited.includes(origin)) visited.push(origin);
  });
  page.on('request', (request) => {
    const target = request.url();
    if (target.startsWith('data:')) return;
    const sameOrigin = origin !== undefined && new URL(target).origin === origin;
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      const at = issued.indexOf(target);
      if (at !== -1) {
        issued.splice(at, 1);
        return;
      }
      if (!sameOrigin) problems.push(`off-origin navigation: ${target}`);
      return;
    }
    if (sameOrigin) return;
    // the requesting frame and its ancestors below the main frame (ADR-S-T7-21 (b): a subframe request is judged by its subtree)
    // an iframe's own document load is judged by the frame that embeds it (its URL is not committed yet)
    const chain: string[] = [];
    const first = request.isNavigationRequest() ? request.frame().parentFrame() : request.frame();
    for (
      let frame: Frame | null = first;
      frame !== null && frame !== page.mainFrame();
      frame = frame.parentFrame()
    )
      chain.push(frame.url());
    // R4c M-26: the ONE off-origin call the student app makes on the local stack, the document PUT to the local object store's quarantine
    // bucket (deploy/edge LOCAL_BLOB_ORIGIN, the local app. CSP's only extra connect-src); any other method, path or page still fails
    if (localUploadPut(origin, target, request.method(), chain)) return;
    if (!offOriginAllowed(vendorProfile, target, chain)) problems.push(`off-origin request: ${target}`);
  });
  return {
    expectNavigation: (target) => {
      if (!/^https?:/.test(target)) return;
      const href = new URL(target);
      href.hash = ''; // a navigation request never carries the fragment (#m=, #u= tokens stay in the page)
      issued.push(href.href);
    },
    visitedOrigins: () => [...visited],
  };
}

const HTTP_ERROR = /^Failed to load resource: the server responded with a status of (\d{3})\b/;

interface ExpectedCspViolation {
  readonly directive: string;
  readonly blocked: RegExp;
}

/** Chromium's console lines for a connect-src refusal (the wording differs between the CSP report and the API that was refused). */
const CSP_CONSOLE: readonly RegExp[] = [
  /^Connecting to '([^']+)' violates the following Content Security Policy directive: "connect-src /,
  /^Refused to connect to '([^']+)' because it violates the following Content Security Policy directive: "connect-src /,
  /^Fetch API cannot load (\S+)\. Refused to connect because it violates the document's Content Security Policy\.$/,
];

export const test = base.extend<
  Guard &
    GuardOptions & {
      readonly expectedHttpErrors: ExpectedHttpError[];
      readonly expectedCspViolations: ExpectedCspViolation[];
      readonly expectedConsoleErrors: RegExp[];
    }
>({
  vendorProfile: ['none', { option: true }],
  appSession: [null, { option: true }],
  // eslint-disable-next-line no-empty-pattern
  expectedHttpErrors: async ({}, use) => {
    await use([]);
  },
  expectHttpError: async ({ expectedHttpErrors }, use) => {
    await use((status, target) => {
      expectedHttpErrors.push({ status, target });
    });
  },
  // eslint-disable-next-line no-empty-pattern
  expectedCspViolations: async ({}, use) => {
    await use([]);
  },
  expectCspViolation: async ({ expectedCspViolations }, use) => {
    await use((directive, blocked) => {
      expectedCspViolations.push({ directive, blocked });
    });
  },
  // eslint-disable-next-line no-empty-pattern
  expectedConsoleErrors: async ({}, use) => {
    await use([]);
  },
  expectConsoleError: async ({ expectedConsoleErrors }, use) => {
    await use((text) => {
      expectedConsoleErrors.push(text);
    });
  },
  page: async (
    { page, expectedHttpErrors, expectedCspViolations, expectedConsoleErrors, vendorProfile, appSession },
    use,
  ) => {
    const problems: string[] = [];
    const declaredCsp = (line: string): boolean => {
      const url = CSP_CONSOLE.map((pattern) => pattern.exec(line)?.[1]).find((u) => u !== undefined);
      return (
        url !== undefined &&
        expectedCspViolations.some((e) => e.directive === 'connect-src' && e.blocked.test(url))
      );
    };
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      // the console line of a declared CSP refusal: EVERY console line naming a declared URL is swallowed, not just one (R4c N-U 3). That
      // is deliberate and safe: the violation event itself is matched and consumed once per declaration below, and an unused declaration
      // fails the test, so a console line can never stand in for a violation that did not happen
      if (declaredCsp(message.text())) return;
      const status = Number(HTTP_ERROR.exec(message.text())?.[1]);
      const resource = message.location().url;
      const at = expectedHttpErrors.findIndex(
        (e) => e.status === status && matchesTarget(e.target, resource),
      );
      if (at !== -1) {
        expectedHttpErrors.splice(at, 1);
        return;
      }
      const declared = expectedConsoleErrors.findIndex((text) => text.test(message.text()));
      if (declared !== -1) {
        expectedConsoleErrors.splice(declared, 1);
        return;
      }
      problems.push(`console.error: ${message.text()}`);
    });
    page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
    const requests = watchRequests(page, problems, vendorProfile);
    const goto = page.goto.bind(page);
    page.goto = (target, options) => {
      requests.expectNavigation(target);
      return goto(target, options);
    };
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (event) => {
        window.__cspViolations?.push(`${event.effectiveDirective} ${event.blockedURI || 'inline'}`);
      });
    });

    const reported = await installStorageTrap(page);

    await use(page);

    if (page.url() !== 'about:blank' && !page.isClosed()) {
      const csp = await page.evaluate(() => window.__cspViolations ?? []);
      const refused: RegExp[] = [];
      for (const violation of csp) {
        const [directive = '', blocked = ''] = violation.split(' ');
        const at = expectedCspViolations.findIndex(
          (e) => e.directive === directive && e.blocked.test(blocked),
        );
        if (at === -1) problems.push(`CSP violation: ${violation}`);
        else refused.push(...expectedCspViolations.splice(at, 1).map((e) => e.blocked));
      }
      // the request event of a declared, observed refusal: the browser refused it (the violation above proves it), it never left
      for (let i = problems.length - 1; i >= 0; i -= 1) {
        const url = /^off-origin request: (\S+)$/.exec(problems[i] ?? '')?.[1];
        if (url !== undefined && refused.some((pattern) => pattern.test(url))) problems.splice(i, 1);
      }
      // NIT-A: every origin the test committed a document on is read back, not only the last one
      const visited = requests.visitedOrigins();
      const state = await unloadAndReadClientState(page, reported, visited);
      const writes = judgeWrites(vendorProfile, state.writes, visited);
      // a write inside a vendor frame is named for the ADR, never silently accepted (ADR-S-T7-21 (b))
      for (const write of writes.vendor)
        base.info().annotations.push({ type: 'vendor-storage-write', description: write });
      expect(
        { ...state, writes: writes.failing, cookies: [] },
        'no client storage before consent (also after unload)',
      ).toEqual(NO_CLIENT_STATE);
      const session =
        appSession === null
          ? { rest: state.cookies, problems: [] }
          : judgeAppSessionCookies(state.cookies, appSession);
      expect(session.problems, 'the app session cookie is exactly ADR-S-T7-07 __Host-prom_rt').toEqual([]);
      expect(
        judgeCookies(vendorProfile, session.rest, {
          prometheusHosts: visited.map((o) => new URL(o).hostname),
          nowSeconds: Date.now() / 1000,
        }),
        'no cookie before consent (vendor profile exemptions only)',
      ).toEqual([]);
    }
    expect(problems, 'guarded page events').toEqual([]);
    expect(expectedHttpErrors, 'declared HTTP errors the page never produced').toEqual([]);
    expect(expectedCspViolations, 'declared CSP refusals the page never produced').toEqual([]);
    expect(expectedConsoleErrors, 'declared console errors the page never produced').toEqual([]);
  },
  // Playwright requires an object pattern for the fixture argument, even when the fixture depends on nothing
  // eslint-disable-next-line no-empty-pattern
  axe: async ({}, use) => {
    await use(async (page) => {
      // an element mid-entrance (a 200 ms fade) is measured half-transparent: let every FINITE running animation end first (the
      // infinite ones, e.g. the voice orb, never end and are left running)
      await page.evaluate(() =>
        Promise.all(
          document
            .getAnimations()
            .filter((a) => {
              const end = a.effect?.getComputedTiming().endTime;
              return typeof end === 'number' && Number.isFinite(end);
            })
            .map((a) => a.finished.catch(() => undefined)),
        ),
      );
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      // the rule, then the first offending elements (their selectors), so a failure says WHERE without a trace
      expect(
        results.violations.map(
          (v) =>
            `${v.id}: ${v.help} @ ${v.nodes
              .slice(0, 3)
              .map((n) => n.target.join(' '))
              .join(' | ')}`,
        ),
      ).toEqual([]);
    });
  },
});

export { expect };

/** The local stack's document PUT (and its CORS preflight) from the app. page's main frame to the local object store's quarantine. */
export function localUploadPut(
  pageOrigin: string | undefined,
  target: string,
  method: string,
  frameChain: readonly string[],
): boolean {
  if (pageOrigin === undefined || frameChain.length > 0) return false;
  if (new URL(pageOrigin).hostname !== `app.${DOMAIN.local}`) return false;
  const url = new URL(target);
  return (
    url.origin === LOCAL_BLOB_ORIGIN &&
    url.pathname.startsWith('/quarantine/') &&
    (method === 'PUT' || method === 'OPTIONS')
  );
}
