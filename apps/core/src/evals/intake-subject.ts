import type { EvalOutcome, EvalSubject, IntakeItem } from '@prometheus/evals';
import type { IdGen } from '@prometheus/kernel';
import { RouterIntakeChat, intakeChatVars, validatePatches } from '../modules/intake/index.js';

const firstTurn = (item: IntakeItem): string => item.user_turns[0] ?? '';

/** One chat turn through the product: the router's schema, then the production slot validators; only a valid patch counts. */
export const intakeSubject = (ids: IdGen): EvalSubject<IntakeItem, EvalOutcome> => ({
  callInput: (item) => ({
    vars: intakeChatVars(item.locale, {}),
    untrusted: [{ kind: 'user', url: 'about:applicant-chat', text: firstTurn(item) }],
  }),
  async run(item, router) {
    const key = `eval:intake:${item.id}:${ids.next()}`;
    const out = await new RouterIntakeChat(router).turn({
      language: item.locale,
      currentSlots: {},
      text: firstTurn(item),
      idempotencyKey: key,
      callKey: key,
    });
    const { valid } = validatePatches(out?.patches ?? []);
    return { reply: out?.reply ?? '', patches: new Map(valid.map((p) => [p.key, p.value])) };
  },
});
