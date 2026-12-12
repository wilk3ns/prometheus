import type { BaselineGate, BaselineHalt } from '../curator/workflows.js';

/**
 * What the database says about the Wiki's LLM spend (`econ.wiki_spend_gate()`): `OPEN`, or closed because the spend breaker CB-06 / its `scale_pause` flag holds
 * (`SCALE_PAUSED`) or because the Wiki's reservations of the last 24 hours reached the cap (`WIKI_SPEND_CAP`). A missing breaker row or flag reads as closed.
 */
export type SpendVerdict =
  { readonly open: true } | { readonly open: false; readonly reason: 'SCALE_PAUSED' | 'WIKI_SPEND_CAP' };

export interface SpendGate {
  check(): Promise<SpendVerdict>;
}

export interface CrawlRunGateSource {
  /** `ops.system_feature_flag('crawler.paused')`, fail closed. */
  crawlerPaused(): Promise<boolean>;
  spendGate(): SpendGate;
}

/**
 * The single "may the crawler spend now?" question: the kill switch first, then the spend gate. The crawl-run executor asks it before an LLM mode and before the
 * hand-over to the baseline; the baseline workflow asks it before EVERY target's extraction (it is the same object there, as a `BaselineGate`).
 */
export class CrawlRunGate implements BaselineGate {
  constructor(private readonly source: CrawlRunGateSource) {}

  async halted(): Promise<BaselineHalt | null> {
    if (await this.source.crawlerPaused()) return 'CRAWLER_PAUSED';
    const verdict = await this.source.spendGate().check();
    return verdict.open ? null : verdict.reason;
  }
}
