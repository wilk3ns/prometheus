/** BotProtectionPort (ENG-T3 §3.2/§4.2): Cloudflare Turnstile token verification. */
export interface BotCheck {
  readonly token: string;
  /** Client IP as seen at the edge (optional; forwarded as `remoteip`). */
  readonly remoteIp: string | undefined;
  /** Logical action the token was minted for (`signin`, `intake_session`). */
  readonly action: string;
}

export interface BotProtectionPort {
  /** `true` only when the provider confirmed the token; network / provider failures return `false` (fail closed). */
  verify(check: BotCheck): Promise<boolean>;
}
