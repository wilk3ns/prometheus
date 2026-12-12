/**
 * The pure side of the Attention Observatory's two derived views (docs/08 Module 8 Zones 2 and 3; architect PR_ARCH_REVIEW F2). Both are computed ONLY from funnel cells a reader
 * exposed: a suppressed cell (fewer than 5 actors) carries no measure and never feeds a figure, and any figure that had to skip one says so (`partial`). Neither reads money.
 */
/** One step of the waterfall, as this module needs it (structurally the `tel` module's `FunnelWaterfallStep`: the domain imports no other module). */
export interface FunnelWaterfallStep {
  readonly ordinal: number;
  readonly eventName: string | null;
}

export interface ExposedFunnelCell {
  readonly day: string;
  readonly stepKey: string;
  readonly suppressed: boolean;
  readonly distinctActors: number | null;
}

export interface WaterfallCell {
  readonly day: string;
  readonly ordinal: number;
  /** `null` while the step has no `event_name` (docs/12 gap): such a step has no cells and is listed in `unmappedOrdinals`. */
  readonly stepKey: string | null;
  readonly suppressed: boolean;
  readonly distinctActors: number | null;
  /** Percent of the previous step's actors that reached this one, one decimal; `null` unless BOTH cells are exposed and the previous one is not zero. */
  readonly retentionFromPrevPct: number | null;
}

export interface Waterfall {
  readonly cells: readonly WaterfallCell[];
  readonly unmappedOrdinals: readonly number[];
}

const exposedActors = (c: ExposedFunnelCell | undefined): number | null =>
  c === undefined || c.suppressed ? null : c.distinctActors;

/** `byDay` -> `byStep` index of the cells, keyed by `day` then `stepKey`. */
function indexOf(cells: readonly ExposedFunnelCell[]): Map<string, Map<string, ExposedFunnelCell>> {
  const index = new Map<string, Map<string, ExposedFunnelCell>>();
  for (const c of cells) {
    const day = index.get(c.day) ?? new Map<string, ExposedFunnelCell>();
    day.set(c.stepKey, c);
    index.set(c.day, day);
  }
  return index;
}

/** One cell per day and mapped step, in step order, newest day first. A step with no row on a day is zero actors (the view holds a row only where an event happened). */
export function buildWaterfall(
  cells: readonly ExposedFunnelCell[],
  steps: readonly FunnelWaterfallStep[],
): Waterfall {
  const index = indexOf(cells);
  const days = [...index.keys()].sort().reverse();
  const out: WaterfallCell[] = [];
  for (const day of days) {
    const row = index.get(day);
    let previous: ExposedFunnelCell | undefined;
    for (const step of steps) {
      if (step.eventName === null) {
        previous = undefined;
        continue;
      }
      const cell = row?.get(step.eventName);
      const actors = cell === undefined ? 0 : exposedActors(cell);
      const before = exposedActors(previous);
      const retention =
        actors === null || before === null || before === 0 ? null : Math.round((actors * 1000) / before) / 10;
      out.push({
        day,
        ordinal: step.ordinal,
        stepKey: step.eventName,
        suppressed: cell?.suppressed ?? false,
        distinctActors: actors,
        retentionFromPrevPct: retention,
      });
      previous = cell ?? { day, stepKey: step.eventName, suppressed: false, distinctActors: 0 };
    }
  }
  return {
    cells: out,
    unmappedOrdinals: steps.filter((s) => s.eventName === null).map((s) => s.ordinal),
  };
}

export interface Killer {
  readonly fromOrdinal: number;
  readonly toOrdinal: number;
  readonly fromActors: number;
  readonly toActors: number;
  readonly droppedActors: number;
  /** Percent of the earlier step's actors lost at this transition, one decimal. */
  readonly dropPct: number;
}

export interface Killers {
  readonly killers: readonly Killer[];
  /** `true` when any cell of a contributing step was suppressed in the window: the ranking is then built from the exposed days only. */
  readonly partial: boolean;
}

export const KILLERS_TOP_N = 6;

/**
 * The top 6 step transitions by actors lost (docs/08 Zone 3 "Top 6 Conversion Killers"), summed over the window's days on which BOTH steps are exposed. A day on which either cell is
 * suppressed adds nothing and sets `partial`. A transition with an unmapped end is not ranked; a transition that lost nobody is not a killer.
 */
export function topKillers(
  cells: readonly ExposedFunnelCell[],
  steps: readonly FunnelWaterfallStep[],
): Killers {
  const index = indexOf(cells);
  let partial = false;
  const ranked: Killer[] = [];
  for (let i = 0; i + 1 < steps.length; i += 1) {
    const from = steps[i];
    const to = steps[i + 1];
    if (from === undefined || to === undefined || from.eventName === null || to.eventName === null) continue;
    let fromActors = 0;
    let toActors = 0;
    let counted = false;
    for (const row of index.values()) {
      const a = row.get(from.eventName);
      const b = row.get(to.eventName);
      if (a?.suppressed === true || b?.suppressed === true) {
        partial = true;
        continue;
      }
      if (a === undefined && b === undefined) continue;
      fromActors += exposedActors(a) ?? 0;
      toActors += exposedActors(b) ?? 0;
      counted = true;
    }
    const dropped = fromActors - toActors;
    if (counted && fromActors > 0 && dropped > 0)
      ranked.push({
        fromOrdinal: from.ordinal,
        toOrdinal: to.ordinal,
        fromActors,
        toActors,
        droppedActors: dropped,
        dropPct: Math.round((dropped * 1000) / fromActors) / 10,
      });
  }
  ranked.sort((x, y) => y.droppedActors - x.droppedActors || x.fromOrdinal - y.fromOrdinal);
  return { killers: ranked.slice(0, KILLERS_TOP_N), partial };
}
