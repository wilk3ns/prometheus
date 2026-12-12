import { z } from 'zod';
import { TicketNoteCode } from './admin-money-actions.js';

/**
 * The bodies of the Looking Glass (M7) routes that have no step-up (ENG-T6 section 6 M7; architect RBAC-MATRIX 2c). Both are `z.strictObject`. The note of a loop resolution is a CODE
 * (it is shown to other staff and read by a log), never a sentence; an escalation names its event by the path and carries nothing else.
 */
export const LoopEscalateInput = z.strictObject({});
export const LoopResolveInput = z.strictObject({ note_code: TicketNoteCode });
