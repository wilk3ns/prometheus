import { SERVICE_TABLE, ownerOfVolume, secretOwners } from '../service-table.mjs';

/**
 * Who owns what in each named volume: the uid and gid of the service that owns it, from the ONE table (`service-table.mjs`). The secret generator, the certificate issuer and the inspector in the
 * containers all receive it from here. The rendered-config rule `USER_NOT_IN_TABLE` (tested in `compose-config.test.ts`) fails when a compose `user:` differs from the table, so the numbers cannot drift.
 */
export interface VolumeOwner {
  readonly uid: number;
  readonly gid: number;
}

export const VOLUME_OWNERS: Readonly<Record<string, VolumeOwner>> = secretOwners(SERVICE_TABLE);

/** The volume the edge's Caddy writes to: owned by the edge's uid, mode 0700 (the secrets volumes are 0500 inside). */
export const CADDY_OWNER: VolumeOwner = (() => {
  const owner = ownerOfVolume('caddy_data', SERVICE_TABLE);
  if (owner === undefined) throw new Error('the service table has no caddy_data volume');
  return owner;
})();
