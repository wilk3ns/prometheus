/**
 * The calendar day of an instant in the university's own country (the zone its portal and its deadlines are kept in): a deadline of "15 January,
 * 00:00 Rome" is the instant 14 January 23:00 UTC, and a reply that says "15 January" is right. Pure.
 */
const ZONE_OF_COUNTRY: Readonly<Record<string, string>> = {
  IT: 'Europe/Rome',
  DE: 'Europe/Berlin',
  PL: 'Europe/Warsaw',
  HU: 'Europe/Budapest',
  TR: 'Europe/Istanbul',
};

/** A country the table does not know is read in UTC (the stored instants are UTC). */
export function officialZone(countryIso2: string | null | undefined): string {
  return (
    (countryIso2 === null || countryIso2 === undefined
      ? undefined
      : ZONE_OF_COUNTRY[countryIso2.trim().toUpperCase()]) ?? 'UTC'
  );
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** `YYYY-MM-DD` of `instant` on the wall clock of `zone`. */
export function dateInZone(instant: Date, zone: string): string {
  let formatter = formatters.get(zone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatters.set(zone, formatter);
  }
  return formatter.format(instant);
}

/** The official calendar day of an instant of a university in `countryIso2`; `null` stays `null`. */
export function officialDate(instant: Date | null, countryIso2: string | null | undefined): string | null {
  return instant === null ? null : dateInZone(instant, officialZone(countryIso2));
}
