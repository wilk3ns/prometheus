/**
 * The windowed counter behind the admin plane's refusal metrics (A-9 / L-5, architect M-C3 scope P2 item 3): how many security events of one kind fell inside
 * the last `windowMs`. Pure: the caller supplies the instant. It keeps instants only (never an address, an id or a reason), so it holds nothing to leak.
 */
export const REFUSAL_WINDOW_MS = 10 * 60_000;
/** More than this many refusals of one kind inside the window raises ONE P2 ticket [DERIVED: architect M-C3 scope P2 item 3]. */
export const REFUSAL_SPIKE_THRESHOLD = 20;

export class RefusalWindow {
  private instants: number[] = [];
  private alarmed = false;

  constructor(
    private readonly windowMs: number = REFUSAL_WINDOW_MS,
    private readonly threshold: number = REFUSAL_SPIKE_THRESHOLD,
  ) {}

  /** Records one event; returns `true` exactly when this event is the one that crosses the threshold (one alarm per burst, re-armed once the window drains). */
  record(nowMs: number): boolean {
    this.prune(nowMs);
    this.instants.push(nowMs);
    if (this.instants.length <= this.threshold) {
      this.alarmed = false;
      return false;
    }
    if (this.alarmed) return false;
    this.alarmed = true;
    return true;
  }

  count(nowMs: number): number {
    this.prune(nowMs);
    return this.instants.length;
  }

  private prune(nowMs: number): void {
    const from = nowMs - this.windowMs;
    let i = 0;
    while (i < this.instants.length && (this.instants[i] ?? 0) <= from) i += 1;
    if (i > 0) this.instants = this.instants.slice(i);
  }
}
