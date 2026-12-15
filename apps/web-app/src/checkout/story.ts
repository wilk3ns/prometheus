import type { MatchRow } from '../matches/api';

/**
 * The 9:16 story card (vault mockup/dashboard.js `renderStoryModalContent` + `downloadStoryPng`), from the server's own match list. Zero
 * PII: counts, the admission season and the site's host only (no name, no school, no grade, no program picked out); the student decides
 * to share it, nothing is uploaded. The PNG is drawn on a canvas in the browser, with the mockup's layout (1080×1920, its coordinates,
 * sizes and weights) in the brand token colours read from the page and the SELF-HOSTED faces, loaded before the first stroke (a canvas
 * silently falls back to a system face when a font is not ready).
 */
export interface StoryFacts {
  readonly season: string;
  readonly eligible: number;
  /** distinct universities among all the server's matches (the headline when none is eligible yet) */
  readonly universities: number;
  readonly scholarships: number;
  readonly zeroTuition: number;
  readonly countries: number;
}

/** The scholarship reason code of the matching engine (matches/MatchesView.tsx filters on the same code). */
export const SCHOLARSHIP = 'SCHOLARSHIP_DEPENDENT';

/** The facts the card states, all derived by counting the server's rows (never a figure of our own). */
export function storyFacts(rows: readonly MatchRow[]): StoryFacts {
  const eligible = rows.filter((r) => r.fit_tier === 'ELIGIBLE_NOW');
  return {
    season: [...new Set(rows.map((r) => r.admission_season))].sort()[0] ?? '',
    eligible: new Set(eligible.map((r) => r.university_id)).size,
    universities: new Set(rows.map((r) => r.university_id)).size,
    scholarships: rows.filter((r) => [...r.reasons, ...r.action_flags].some((f) => f.code === SCHOLARSHIP))
      .length,
    zeroTuition: rows.filter((r) => r.tuition_annual_eur === 0).length,
    countries: new Set(rows.map((r) => r.country_iso2)).size,
  };
}

export interface StoryText {
  readonly brand: string;
  readonly kickerLine: string;
  readonly headline: string;
  readonly highlights: readonly string[];
  /** The preview's foot line: the site's host and the claim (`.story-card-foot`). */
  readonly foot: string;
}

/** The mockup's canvas size. */
export const STORY_WIDTH = 1080;
export const STORY_HEIGHT = 1920;

/** The faces the card draws with, as the token stacks name them (packages/ui-tokens/src/css/fonts.css serves them same-origin). */
const FACES = [
  '700 64px "Plus Jakarta Sans"',
  '700 34px "JetBrains Mono"',
  '600 40px "Plus Jakarta Sans"',
  '700 84px "Plus Jakarta Sans"',
  '600 40px "Inter"',
  '700 84px "Inter"',
];

/** Wraps `text` into lines no wider than `max` at the context's current font. */
function wrap(ctx: CanvasRenderingContext2D, text: string, max: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    const next = line === '' ? word : `${line} ${word}`;
    if (ctx.measureText(next).width <= max || line === '') line = next;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line !== '') lines.push(line);
  return lines;
}

/**
 * Draws the card and resolves the PNG. `fonts` is `document.fonts` (injected for tests); the token colours come from `token`.
 * az / ru use the multilingual face (Inter), as the portal does (`html[lang='az'|'ru']`).
 */
export async function drawStory(
  text: StoryText,
  options: {
    readonly multilingual: boolean;
    readonly token: (name: string) => string;
    readonly fonts: Pick<FontFaceSet, 'load'>;
    readonly canvas?: HTMLCanvasElement;
  },
): Promise<Blob> {
  await Promise.all(FACES.map((face) => options.fonts.load(face)));
  const canvas = options.canvas ?? document.createElement('canvas');
  canvas.width = STORY_WIDTH;
  canvas.height = STORY_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error('no 2d canvas');
  const sans = options.multilingual ? '"Inter"' : '"Plus Jakarta Sans"';
  const color = options.token;

  ctx.fillStyle = color('--color-obsidian-950');
  ctx.fillRect(0, 0, STORY_WIDTH, STORY_HEIGHT);
  ctx.fillStyle = color('--color-dark-ink');
  ctx.font = `bold 64px ${sans}`;
  ctx.fillText(text.brand, 96, 170);
  ctx.fillStyle = color('--color-torchlight');
  ctx.font = 'bold 34px "JetBrains Mono"';
  ctx.fillText(text.kickerLine, 96, 250, 888);
  ctx.fillStyle = color('--color-dark-ink');
  ctx.font = `bold 84px ${sans}`;
  // the mockup breaks its headline over two lines at 520 / 625; a longer localized headline wraps on the same 105 px rhythm
  wrap(ctx, text.headline, 888)
    .slice(0, 3)
    .forEach((line, i) => ctx.fillText(line, 96, 520 + i * 105));
  text.highlights.slice(0, 4).forEach((line, i) => {
    const y = 780 + i * 170;
    ctx.fillStyle = color('--color-parchment');
    ctx.fillRect(96, y, 888, 128);
    ctx.fillStyle = color('--color-ink-primary');
    ctx.font = `600 40px ${sans}`;
    ctx.fillText(line, 140, y + 78, 800);
  });
  ctx.fillStyle = color('--color-dark-ink');
  ctx.font = 'bold 34px "JetBrains Mono"';
  ctx.fillText(text.foot, 96, 1800, 888);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob === null ? reject(new Error('no PNG')) : resolve(blob)), 'image/png');
  });
}
