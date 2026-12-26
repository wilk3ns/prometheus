import type { Database } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import type { SecretsPort } from '@prometheus/infra-ports';
import {
  FeedbackService,
  FeedbackUpkeep,
  KyselyFeedbackStore,
  KyselySacredFacts,
  KyselySubjectOwnership,
  feedbackRoutes,
  type ParentOrderPort,
  type SessionPromptGate,
} from '../modules/fb/index.js';
import type { CounselorFeedbackPort } from '../modules/counselor/index.js';
import type { JobClaimPort } from '../modules/ops/index.js';
import type { RouteSpec } from '../http/context.js';
import type { CoreAdapters } from './adapters.js';
import { MIN_KEY_BYTES, assertStrongKey } from './msg-secrets.js';

export interface FeedbackWiring {
  readonly service: FeedbackService;
  /** The periodic care of `fb` (purge of expired parent tokens); the 60 s sweep runs it. */
  readonly upkeep: FeedbackUpkeep;
  /** What the counselor asks of the feedback engine for the answer it just gave (`_feedback_prompt`). */
  readonly counselorPrompts: CounselorFeedbackPort;
  routes(): readonly RouteSpec[];
}

/** One prompt per authenticated session: the first claim of a session id starts a 24 h cooldown in Valkey. */
const SESSION_WINDOW_MS = 24 * 3_600_000;

/** Reads and checks the prompt signing key (fails closed on a weak or placeholder key, like every other signing key). */
export async function readPromptKey(secrets: SecretsPort): Promise<string> {
  const raw = (await secrets.getSecret('feedback_prompt_hmac_key')).trim();
  assertStrongKey('feedback_prompt_hmac_key', raw, Buffer.from(raw, 'base64url'), MIN_KEY_BYTES);
  return raw;
}

/** The feedback engine's composition (`fb`): store, sacred-path facts and ownership over `app_core`, the parent's pay link over commerce. */
export async function wireFeedback(deps: {
  readonly db: Database;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly adapters: CoreAdapters;
  readonly parents: ParentOrderPort;
  readonly seasonCode: string;
  readonly claims: JobClaimPort;
}): Promise<FeedbackWiring> {
  const { adapters } = deps;
  const sessionGate: SessionPromptGate = {
    claim: (sessionId) => adapters.rateLimit.startCooldown(`fb:session:${sessionId}`, SESSION_WINDOW_MS),
    release: (sessionId) => adapters.rateLimit.endCooldown(`fb:session:${sessionId}`),
  };
  const store = new KyselyFeedbackStore(deps.db);
  const service = new FeedbackService({
    store,
    sacred: new KyselySacredFacts(deps.db),
    subjects: new KyselySubjectOwnership(deps.db),
    parents: deps.parents,
    sessionGate,
    rateLimit: adapters.rateLimit,
    ids: deps.ids,
    clock: deps.clock,
    promptKey: await readPromptKey(adapters.secrets),
    seasonCode: deps.seasonCode,
  });
  return {
    service,
    upkeep: new FeedbackUpkeep({ store, claims: deps.claims }),
    counselorPrompts: {
      promptFor: (args) => service.counselorReplyPrompt(args),
    },
    routes: () => feedbackRoutes(service),
  };
}
