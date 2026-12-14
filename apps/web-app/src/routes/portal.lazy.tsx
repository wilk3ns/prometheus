import { createLazyRoute } from '@tanstack/react-router';
import { PortalShell } from '../portal/PortalShell';
import { SettingsView } from '../portal/SettingsView';
import { MatchesView } from '../matches/MatchesView';
import { CheckoutView } from '../checkout/CheckoutView';
import { ProfileView } from '../portal/ProfileView';
import { ReferView } from '../portal/ReferView';
import { ApplicationsView, VaultUploadView } from '../applications/ApplicationsView';

// The portal shell and its views: one chunk (they always load together after the gate). Route code-splitting goes through the router's
// `.lazy()` API, never `lazyRouteComponent` (its chunk-error recovery writes a sessionStorage flag; the web-surfaces fitness refuses it).
export const PortalRoute = createLazyRoute('/portal')({ component: PortalShell });
export const MatchesRoute = createLazyRoute('/portal/')({ component: MatchesView });
export const CheckoutRoute = createLazyRoute('/portal/checkout')({ component: CheckoutView });
export const ApplicationsRoute = createLazyRoute('/portal/applications')({ component: ApplicationsView });
export const VaultUploadRoute = createLazyRoute('/portal/vault/upload')({ component: VaultUploadView });
export const ReferRoute = createLazyRoute('/portal/refer')({ component: ReferView });
export const ProfileRoute = createLazyRoute('/portal/profile')({ component: ProfileView });
export const SettingsRoute = createLazyRoute('/portal/settings')({ component: SettingsView });
