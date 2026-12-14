import { useQuery } from '@tanstack/preact-query';
import { useMemo } from 'preact/hooks';
import { meQuery, type MeView } from './data';

const NONE: ReadonlySet<string> = new Set();

/**
 * The caller's live capability set, as `GET /me` answered it (the shell renders modules only once it has). It decides what is OFFERED; the
 * ops-api decides what is allowed, on every request.
 */
export function useMe(): { readonly me: MeView | undefined; readonly caps: ReadonlySet<string> } {
  // read-only: the shell is the one observer that fetches GET /me (a header on the public enrolment page must not ask for a session)
  const { data } = useQuery({ ...meQuery, enabled: false });
  const caps = useMemo(() => (data === undefined ? NONE : new Set(data.capabilities)), [data]);
  return { me: data, caps };
}
