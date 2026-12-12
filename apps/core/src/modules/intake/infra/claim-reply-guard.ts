import { EMPTY_FACTS, validateReply } from '@prometheus/claim-validator';
import type { ReplyGuardPort, ReplyScreening } from '../app/ports.js';

/** Where the allowed link hosts come from (the composition owns the source and its cache). */
export interface AllowHostsSource {
  allowHosts(): Promise<ReadonlySet<string>>;
  /** The deactivated hosts, read with NO cache: a host an admin switched off is refused on the very next reply (Option B). */
  denyHosts(): Promise<ReadonlySet<string>>;
}

/**
 * The intake chat's reply guard: the shared claim validator in INTAKE mode (TC-19 F-13). `facts = EMPTY`, so any amount or date withholds the
 * reply (the intake assistant states neither), and a link survives only on the official allowlist. Exactly the T3 deny-all, now with the
 * authority-confusion-proof URL parser and the guarantee / credential denylist on top.
 */
export class ClaimReplyGuard implements ReplyGuardPort {
  constructor(private readonly hosts: AllowHostsSource) {}

  async screen(reply: string): Promise<ReplyScreening> {
    const verdict = validateReply(reply, {
      facts: EMPTY_FACTS,
      allowHosts: await this.hosts.allowHosts(),
      denyHosts: await this.hosts.denyHosts(),
      mode: 'INTAKE',
    });
    if (verdict.ok) return { ok: true };
    const first = verdict.findings[0];
    return { ok: false, reason: first?.kind ?? 'URL' };
  }
}
