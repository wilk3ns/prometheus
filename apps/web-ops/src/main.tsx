import '@prometheus/ui-tokens/css';
import '@prometheus/ui-tokens/fonts';
// the founder's back-office mockup sheet, ported rule for rule (vault mockup/intelligence.css minus the customer Lab blocks)
import './mockup/intelligence.css';
import { QueryClientProvider } from '@tanstack/preact-query';
import { RouterProvider } from '@tanstack/react-router';
import { render } from 'preact';
import { resetM4 } from './modules/m4/data';
import { resetReplyDrafts } from './modules/m3/data';
import { resetRevealBoxes } from './modules/m3/reveal-box';
import { resetCockpitState } from './modules/state';
import { createAppRouter, createQueryClient } from './router';
import { joinPeers, onSessionEnd } from './session';
import { toasts } from './toast';

// ADR-S-T7-17: ops. renders English only
document.documentElement.lang = 'en';

// ADR-S-T7-04: server state lives only in TanStack Query; the router reaches the same client through its context (loaders prefetch).
const queryClient = createQueryClient();
const router = createAppRouter(queryClient);

// a session that ends (sign-out, 401, 30 idle minutes) takes every answer it read with it: the next role starts from nothing
onSessionEnd(() => {
  queryClient.clear();
  resetCockpitState();
  resetM4();
  resetRevealBoxes();
  resetReplyDrafts();
  // a toast names what the previous operator did: it never stays on screen for the next one
  toasts.value = [];
});
// the other tabs of this back-office: their activity, sign-out and expiry reach this one (R5a M-2)
joinPeers();

const root = document.getElementById('app');
if (root === null) throw new Error('web-ops: #app mount point missing from index.html');

render(
  <QueryClientProvider client={queryClient}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
  root,
);
