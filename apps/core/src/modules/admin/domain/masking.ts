/**
 * The default face of a student in the 360 view (docs/08 section 4 "Default PII Masking"; ENG-T6 section 6 M3 "masked default"). Pure: no I/O. A masked value keeps
 * enough shape for an operator to confirm WHO is on the line ("is this E. A.?") and never enough to contact or impersonate the person. Only a live break-glass grant
 * for (this admin, this applicant) lifts the mask, and only for SUPER_ADMIN and OPS_MANAGER (lock L3): the caller decides, this module only masks.
 */
const MASK = '*';

/** `Elvin Aliyev` -> `E*** A*****`: the first letter of each word. */
export function maskName(name: string | null): string | null {
  if (name === null) return null;
  return name
    .split(/\s+/)
    .filter((w) => w.length > 0)
    .map((w) => {
      const [first = '', ...rest] = [...w];
      return first + MASK.repeat(Math.min(rest.length, 8));
    })
    .join(' ');
}

/** `elvin@example.com` -> `e***@e******.com`: the first letter of the local part and of the domain, and the top-level domain. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return MASK.repeat(3);
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${[...local][0] ?? ''}${MASK.repeat(3)}@${[...host][0] ?? ''}${MASK.repeat(Math.min([...host].length - 1, 6))}${tld}`;
}

/** `+994501234567` -> `+*********67`: the last two digits. */
export function maskPhone(phone: string | null): string | null {
  if (phone === null) return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 4) return MASK.repeat(4);
  return `+${MASK.repeat(digits.length - 2)}${digits.slice(-2)}`;
}

/** `2003-05-17` -> `2003-**-**`: the year (age band) and nothing else. */
export function maskDate(isoDate: string | null): string | null {
  if (isoDate === null) return null;
  return `${isoDate.slice(0, 4)}-**-**`;
}

export interface ApplicantIdentity {
  readonly fullNameLatin: string | null;
  readonly personalEmail: string;
  readonly phoneE164: string | null;
  readonly dob: string | null;
}

/** The identity fields of a 360 view, masked or as stored. */
export function presentIdentity(
  identity: ApplicantIdentity,
  unmasked: boolean,
): Readonly<Record<string, string | null>> {
  return unmasked
    ? {
        full_name: identity.fullNameLatin,
        email: identity.personalEmail,
        phone: identity.phoneE164,
        date_of_birth: identity.dob,
      }
    : {
        full_name: maskName(identity.fullNameLatin),
        email: maskEmail(identity.personalEmail),
        phone: maskPhone(identity.phoneE164),
        date_of_birth: maskDate(identity.dob),
      };
}
