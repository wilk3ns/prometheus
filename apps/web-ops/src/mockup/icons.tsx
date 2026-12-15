/**
 * PORT: the inline SVGs of vault mockup/intelligence.html @ 48798e0, element for element (only JSX attribute spelling). The wordmark's two
 * fills are the PORT ADAPTATIONS rules of intelligence.css (the brand colours stay in the sheet, never in markup).
 */

import { WORDMARK_PATH } from './wordmark';

export function Wordmark() {
  return (
    <svg
      class="wordmark-svg"
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 263 56"
      fill="none"
      aria-hidden="true"
    >
      <path d={WORDMARK_PATH} />
      <circle cx="252.93" cy="37.9" r="4.1" />
    </svg>
  );
}

export function CloseIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <line x1="5" y1="5" x2="15" y2="15" vector-effect="non-scaling-stroke" />
      <line x1="15" y1="5" x2="5" y2="15" vector-effect="non-scaling-stroke" />
    </svg>
  );
}

/** `.locked-chip` padlock (Zone 5 header). */
export function LockIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <rect x="4" y="9" width="12" height="8" rx="1.5" vector-effect="non-scaling-stroke" />
      <path d="M7 9V6.5a3 3 0 0 1 6 0V9" vector-effect="non-scaling-stroke" />
    </svg>
  );
}

/**
 * PORT of `makeSparklineSvg(points, strokeColor)`: a 48x14 polyline over the series' own min..max. The stroke colour is a tone class
 * (PORT ADAPTATIONS) instead of the mockup's `stroke="#..."` attribute.
 */
export function Sparkline({
  points,
  tone,
}: {
  readonly points: readonly number[];
  readonly tone: SparkTone;
}) {
  if (points.length < 2) return null;
  const w = 48;
  const h = 14;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const coords = points
    .map((p, idx) => {
      const x = (idx / (points.length - 1)) * w;
      const y = h - 1.5 - ((p - min) / span) * (h - 3);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg class={`sparkline-svg sparkline-svg--${tone}`} viewBox="0 0 48 14" fill="none" aria-hidden="true">
      <polyline
        points={coords}
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
        vector-effect="non-scaling-stroke"
      />
    </svg>
  );
}

export type SparkTone = 'emerald' | 'crimson' | 'amber' | 'ink';
