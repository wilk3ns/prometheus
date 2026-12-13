/** ENG-T6 section 6 item 1: a step-up challenge lives at most 120 s (the database CHECK `chk_challenge_step_up_shape` says the same). */
export const STEP_UP_TTL_SECONDS = 120;
/** A LOGIN challenge lives at most 300 s (`chk_challenge_login_ttl`). */
export const LOGIN_CHALLENGE_TTL_SECONDS = 300;
/** An admin session never outlives 12 h (`admin_session.expires_at` CHECK); 8 h is a working day. */
export const ADMIN_SESSION_TTL_SECONDS = 8 * 3600;
/** ADR-S-T7-08: a session that has seen no authenticated request for 30 minutes is over (sliding on `ops.admin_session.last_seen_at`), whatever its 8 h lifetime says. */
export const ADMIN_SESSION_IDLE_SECONDS = 30 * 60;
