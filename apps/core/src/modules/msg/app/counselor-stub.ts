import type { CounselorTurnPort } from './telegram-ports.js';

/**
 * The M-A2 counselor turn: it receives the SCRUBBED text and does nothing (0 model calls, no reply). The counselor (retrieval-grounded
 * answers, claim validator, per-student quotas, human-takeover short-circuit) is M-B1 and replaces this class behind `CounselorTurnPort`.
 */
export class CounselorStub implements CounselorTurnPort {
  handleTurn(): Promise<void> {
    return Promise.resolve();
  }
}
