import { createSession } from './session';

/** The app's one session (module singleton; tests build their own with `createSession`, so no test ever joins the real tab bus). */
export const session = createSession();
