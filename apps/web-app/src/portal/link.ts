/**
 * TanStack's Link adds `className="active"` to an active link, and through preact/compat a `className` replaces a `class` prop. The
 * portal passes `className` (which the Link merges) and draws its own active state (`.is-active`, `aria-current`), so the router's
 * default active props are switched off with this empty set.
 */
export const NO_ACTIVE = {} as const;

export { LANGUAGE_BUTTON_ORDER as PORTAL_LOCALES } from '../locale';
