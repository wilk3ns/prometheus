import { WORDMARK_PATH } from '../mockup/wordmark';

/** The mockup's inline SVGs (vault mockup/dashboard.html and index.html @ 48798e0), attribute for attribute. Decorative: aria-hidden. */

export function WordmarkDark() {
  return (
    <svg
      class="wordmark-svg"
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 263 56"
      fill="none"
      aria-hidden="true"
    >
      <path class="wordmark-letters-dark" d={WORDMARK_PATH} />
      <circle class="wordmark-dot-dark" cx="252.93" cy="37.9" r="4.1" />
    </svg>
  );
}

/** The sign-in card's brand mark (mockup/index.html `#modalBrandMark`): the light wordmark with its Ember dot. */
export function WordmarkLight({ label }: { readonly label: string }) {
  return (
    <svg
      class="pm-wordmark-svg"
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 263 56"
      fill="none"
      role="img"
      aria-label={label}
    >
      <path d={WORDMARK_PATH} fill="#161412" />
      <circle cx="252.93" cy="37.9" r="4.1" fill="#D44B0D" />
    </svg>
  );
}

const stroke = {
  fill: 'none',
  stroke: 'currentColor',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
} as const;

export const NAV_ICONS = {
  matches: (
    <svg class="nav-ico" viewBox="0 0 20 20" stroke-width="1.6" {...stroke}>
      <path d="M10 3L2.5 6.8 10 10.6l7.5-3.8L10 3Z" />
      <path d="M4.5 8.5V13c0 1.4 2.5 2.8 5.5 2.8s5.5-1.4 5.5-2.8V8.5" />
    </svg>
  ),
  checkout: (
    <svg class="nav-ico" viewBox="0 0 20 20" stroke-width="1.6" {...stroke}>
      <rect x="2.5" y="4.5" width="15" height="11" rx="2" />
      <path d="M2.5 8.5h15" />
    </svg>
  ),
  applications: (
    <svg class="nav-ico" viewBox="0 0 20 20" stroke-width="1.6" {...stroke}>
      <path d="M5.5 3h6.2L15.5 6.8V16a1.5 1.5 0 0 1-1.5 1.5H5.5A1.5 1.5 0 0 1 4 16V4.5A1.5 1.5 0 0 1 5.5 3Z" />
      <path d="M7.5 10.5h5M7.5 13.5h3.5" />
    </svg>
  ),
  refer: (
    <svg class="nav-ico" viewBox="0 0 20 20" stroke-width="1.6" {...stroke}>
      <path d="M10 4.5v11M4.5 10h11" />
      <circle cx="10" cy="10" r="7" />
    </svg>
  ),
  profile: (
    <svg class="nav-ico" viewBox="0 0 20 20" stroke-width="1.6" {...stroke}>
      <circle cx="10" cy="7" r="3.2" />
      <path d="M4 16.2c.9-2.8 3.2-4.2 6-4.2s5.1 1.4 6 4.2" />
    </svg>
  ),
  settings: (
    <svg class="nav-ico" viewBox="0 0 20 20" stroke-width="1.6" {...stroke}>
      <circle cx="10" cy="10" r="2.6" />
      <path d="M10 3.2v1.6M10 15.2v1.6M3.2 10h1.6M15.2 10h1.6M5.2 5.2l1.1 1.1M13.7 13.7l1.1 1.1M14.8 5.2l-1.1 1.1M6.3 13.7l-1.1 1.1" />
    </svg>
  ),
} as const;

export function LockIcon() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      aria-hidden="true"
    >
      <rect x="3" y="6.2" width="8" height="5.8" rx="1.2" />
      <path d="M4.8 6.2V4.7a2.2 2.2 0 1 1 4.4 0v1.5" />
    </svg>
  );
}

export function MenuIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" stroke-width="1.75" {...stroke}>
      <path d="M3 5.5h14M3 10h14M3 14.5h14" />
    </svg>
  );
}

export function CollapseIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" stroke-width="1.6" {...stroke}>
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M6 2.5v11" />
    </svg>
  );
}

export function CloseIcon({ size }: { readonly size: 16 | 18 }) {
  return size === 18 ? (
    <svg width="18" height="18" viewBox="0 0 18 18" stroke-width="1.8" {...stroke}>
      <path d="M4.5 4.5l9 9M13.5 4.5l-9 9" />
    </svg>
  ) : (
    <svg width="16" height="16" viewBox="0 0 18 18" stroke-width="1.7" {...stroke}>
      <path d="M4.5 4.5l9 9M13.5 4.5l-9 9" />
    </svg>
  );
}

export function FeedbackIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 18 18" stroke-width="1.6" {...stroke}>
      <path d="M3 4.2A1.7 1.7 0 0 1 4.7 2.5h8.6A1.7 1.7 0 0 1 15 4.2v6.6a1.7 1.7 0 0 1-1.7 1.7H7.2L3.8 15.2a.4.4 0 0 1-.65-.32V4.2Z" />
    </svg>
  );
}

export function NewChatIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 18 18" stroke-width="1.6" {...stroke}>
      <path d="M9 3.5v11M3.5 9h11" />
    </svg>
  );
}

export function SendIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" stroke-width="1.8" {...stroke}>
      <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
    </svg>
  );
}

/** The Forethought Beacon (mockup `.counselor-avatar`; the one-spark emblem). */
export function Beacon({ size, inner }: { readonly size: 20 | 24; readonly inner: 'rail' | 'login' }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <path d="M10 30V45L30 56V48L17.5 41V30H10Z" fill="#F7F4EF" />
      <path d="M54 30V45L34 56V48L46.5 41V30H54Z" fill="#F7F4EF" />
      <path d="M32 7Q34.6 20.4 46 23Q34.6 25.6 32 39Q29.4 25.6 18 23Q29.4 20.4 32 7Z" fill="#F26522" />
      {inner === 'rail' ? (
        <path
          d="M32 16Q33.3 21.8 38.6 23Q33.3 24.2 32 30Q30.7 24.2 25.4 23Q30.7 21.8 32 16Z"
          fill="#FFF2E2"
        />
      ) : (
        <path d="M32 15Q33.3 21.7 39 23Q33.3 24.3 32 31Q30.7 24.3 25 23Q30.7 21.7 32 15Z" fill="#FFF2E2" />
      )}
    </svg>
  );
}

export function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24">
      <path
        fill="#4285F4"
        d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3.01h3.87c2.26-2.08 3.56-5.15 3.56-8.66Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3.01c-1.07.72-2.45 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.95H1.28v3.1A12 12 0 0 0 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.28 14.28A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.38-2.28v-3.1H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.38l4-3.1Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.77c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.62l4 3.1c.95-2.84 3.6-4.95 6.72-4.95Z"
      />
    </svg>
  );
}

export function AppleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
      <path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43Zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45Z" />
    </svg>
  );
}

export function LockSmallIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

export function CloseIconLarge() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2.2"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <line x1="6" y1="6" x2="18" y2="18" />
      <line x1="18" y1="6" x2="6" y2="18" />
    </svg>
  );
}
