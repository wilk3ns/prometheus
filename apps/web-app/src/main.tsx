// ADR-S-T7-13: the address-bar scrub is the FIRST module evaluated (ES modules run in import order, depth first; boot/scrub imports
// nothing), so no other module, request or telemetry path ever sees a token-bearing URL.
import './boot/scrub';
import '@prometheus/ui-tokens/css';
import '@prometheus/ui-tokens/fonts';
// the founder mockups' own sheets (ported rule for rule): the portal (dashboard.css) and the sign-in card (signin.css, @scope (.pm-page))
import './mockup/dashboard.css';
import './mockup/signin.css';
import { mountRehearsalBanner } from '@prometheus/runtime-config';
import { QueryClientProvider } from '@tanstack/preact-query';
import { RouterProvider } from '@tanstack/react-router';
import { render } from 'preact';
import { runtimeConfig, runtimeConfigFailure } from './config';
import { locale } from './locale';
import { createAppRouter, createQueryClient } from './router';

// html[lang] drives the script-switching font rule from the first paint (the signal's subscription in locale.ts runs on import)
document.documentElement.lang = locale.value;

const root = document.getElementById('app');
if (root === null) throw new Error('web-app: #app mount point missing from index.html');

// ADR-S-T8-04: without a valid /runtime-config.js the app knows none of its origins or vendors, so nothing boots and no request is made:
// the person gets the boot's offline card (the transport-failure state) and its retry reloads the page, which fetches the file again.
const failure = runtimeConfigFailure();
if (failure === null) {
  mountRehearsalBanner(runtimeConfig());
  // ADR-S-T7-04: server state lives only in TanStack Query; the router reaches the same client through its context (loaders prefetch).
  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient);
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
    root,
  );
} else {
  // for the operator: the reason names the field, never a value (RuntimeConfigError)
  console.error(failure);
  // R4a N-C: the retry card stays its own chunk, fetched only when a boot cannot go on
  void import('./auth/Offline').then(({ Offline }) => {
    render(<Offline onRetry={() => location.reload()} />, root);
  });
}
