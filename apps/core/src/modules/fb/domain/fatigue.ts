/**
 * Anti-fatigue (ENG-T6 5.2): how often a student may be asked for feedback. Pure: the caller loads the state, asks `decideFatigue`, and stores
 * the state `recordPrompt` / `recordDismiss` / `recordAnswered` return.
 *
 *   1 prompt per session; at most 2 per rolling 7 days; the same surface at most once per 14 days; a dismissal backs the student off
 *   7 days, then 30 days, then for the rest of the season.
 */
export type DismissLevel = 0 | 1 | 2 | 3;

export interface FatigueState {
  readonly seasonCode: string | null;
  readonly lastPromptAt: Date | null;
  readonly window7dStart: Date | null;
  readonly promptsInWindow: number;
  readonly dismissLevel: DismissLevel;
  readonly dismissUntil: Date | null;
  /** Surface code -> ISO instant of the last prompt on it. */
  readonly surfaceCooldowns: Readonly<Record<string, string>>;
}

export const FRESH_FATIGUE: FatigueState = {
  seasonCode: null,
  lastPromptAt: null,
  window7dStart: null,
  promptsInWindow: 0,
  dismissLevel: 0,
  dismissUntil: null,
  surfaceCooldowns: {},
};

export const FATIGUE = {
  windowMs: 7 * 24 * 3_600_000,
  maxPromptsInWindow: 2,
  surfaceCooldownMs: 14 * 24 * 3_600_000,
  dismissBackoffMs: { 1: 7 * 24 * 3_600_000, 2: 30 * 24 * 3_600_000 },
} as const;

export type FatigueSuppression = 'WINDOW_LIMIT' | 'SURFACE_COOLDOWN' | 'DISMISSED';

/**
 * The back-off ladder of the ACTIVE season: a season rollover starts it over (levels 1 and 2 and the season-long dismissal do not carry into the
 * next season). An answer does not touch it; only a dismissal climbs it and only a new season resets it.
 */
function ladderOf(
  state: FatigueState,
  seasonCode: string,
): { readonly level: DismissLevel; readonly until: Date | null } {
  return state.seasonCode === null || state.seasonCode === seasonCode
    ? { level: state.dismissLevel, until: state.dismissUntil }
    : { level: 0, until: null };
}

/** `null` when a prompt may be offered, else why not. The per-session rule is the caller's (it needs the session). */
export function decideFatigue(
  state: FatigueState,
  surfaceCode: string,
  seasonCode: string,
  now: Date,
): FatigueSuppression | null {
  const ladder = ladderOf(state, seasonCode);
  if (ladder.level === 3) return 'DISMISSED';
  if (ladder.level > 0 && ladder.until !== null && ladder.until > now) return 'DISMISSED';
  const last = state.surfaceCooldowns[surfaceCode];
  if (last !== undefined && now.getTime() - new Date(last).getTime() < FATIGUE.surfaceCooldownMs)
    return 'SURFACE_COOLDOWN';
  const windowOpen =
    state.window7dStart !== null && now.getTime() - state.window7dStart.getTime() < FATIGUE.windowMs;
  if (windowOpen && state.promptsInWindow >= FATIGUE.maxPromptsInWindow) return 'WINDOW_LIMIT';
  return null;
}

/** A prompt was offered on `surfaceCode` at `now`. */
export function recordPrompt(
  state: FatigueState,
  surfaceCode: string,
  seasonCode: string,
  now: Date,
): FatigueState {
  const windowOpen =
    state.window7dStart !== null && now.getTime() - state.window7dStart.getTime() < FATIGUE.windowMs;
  // cooldown entries older than the cooldown carry no information: they are dropped so the row stays small
  const kept = Object.fromEntries(
    Object.entries(state.surfaceCooldowns).filter(
      ([, at]) => now.getTime() - new Date(at).getTime() < FATIGUE.surfaceCooldownMs,
    ),
  );
  const ladder = ladderOf(state, seasonCode);
  return {
    ...state,
    seasonCode,
    dismissLevel: ladder.level,
    dismissUntil: ladder.until,
    lastPromptAt: now,
    window7dStart: windowOpen ? state.window7dStart : now,
    promptsInWindow: windowOpen ? state.promptsInWindow + 1 : 1,
    surfaceCooldowns: { ...kept, [surfaceCode]: now.toISOString() },
  };
}

/**
 * The student dismissed the prompt: 7 days, then 30 days, then the season. Idempotent: a dismissal that arrives while the student is already backed
 * off (a replayed token, a double tap) changes nothing, so a token can never climb the ladder by itself; the ladder is reset by a season rollover only.
 */
export function recordDismiss(state: FatigueState, seasonCode: string, now: Date): FatigueState {
  const ladder = ladderOf(state, seasonCode);
  const backedOff = ladder.level === 3 || (ladder.until !== null && ladder.until > now);
  if (backedOff) return { ...state, seasonCode, dismissLevel: ladder.level, dismissUntil: ladder.until };
  const level: DismissLevel = ladder.level >= 2 ? 3 : ladder.level === 1 ? 2 : 1;
  const backoff = level === 3 ? undefined : FATIGUE.dismissBackoffMs[level];
  return {
    ...state,
    seasonCode,
    dismissLevel: level,
    dismissUntil: backoff === undefined ? null : new Date(now.getTime() + backoff),
  };
}
