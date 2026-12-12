/**
 * The economics ledger holds no applicant id: a counselor turn's call key is `counselor:` + the first 48 hex characters of the SHA-256 of its inbound
 * key (reviewer L-5). A test finds one applicant's rows through that applicant's stored inbound messages. `column` is `call_key` of
 * `econ.ai_usage_ledger` / `econ.call_budget`; the `%` also matches a repair leg's `:repair` suffix.
 */
export const ownCounselorCalls = (applicantId: string, column = 'call_key'): string =>
  `${column} LIKE ANY (SELECT 'counselor:' || left(encode(sha256(convert_to(idempotency_key, 'UTF8')), 'hex'), 48) || '%' FROM msg.conversation_message WHERE applicant_id = '${applicantId}' AND direction = 'INBOUND')`;
