/** The bytes of one WebAuthn assertion as the database stores them. */
export interface AssertionRow {
  readonly challengeSha256: string;
  readonly credentialId: Uint8Array;
  readonly clientDataJson: Uint8Array;
  readonly authenticatorData: Uint8Array;
  readonly signature: Uint8Array;
}

const bytea = (bytes: Uint8Array): string => `decode('${Buffer.from(bytes).toString('hex')}', 'hex')`;

/**
 * What the ops-api and the core leave behind before a step-up is consumed (0041), as SQL for a fixture that runs it as the migrator (`SET LOCAL ROLE migrator`: the table's guard refuses a superuser's own name): the submission of these bytes and the core's PASS. It records what it is told, signed
 * or not: a test of the core's own check runs the real `StepUpVerifier` instead.
 */
export function corePassedStepUpSql(a: AssertionRow): string {
  const digest = `ops.assertion_sha256(${bytea(a.clientDataJson)}, ${bytea(a.authenticatorData)}, ${bytea(a.signature)})`;
  return `INSERT INTO ops.step_up_submission (challenge_sha256, credential_id, client_data_json, authenticator_data, signature)
      VALUES ('${a.challengeSha256}', ${bytea(a.credentialId)}, ${bytea(a.clientDataJson)}, ${bytea(a.authenticatorData)}, ${bytea(a.signature)}) ON CONFLICT DO NOTHING;
    INSERT INTO ops.step_up_verification (challenge_sha256, credential_id, assertion_sha256, verdict, reason_code)
      VALUES ('${a.challengeSha256}', ${bytea(a.credentialId)}, ${digest}, 'PASS', 'SIGNATURE_VALID') ON CONFLICT DO NOTHING`;
}
