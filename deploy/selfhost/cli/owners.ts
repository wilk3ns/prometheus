/**
 * Who owns what in each named volume (the uids of the images, `deploy/images/Dockerfile`, and of the third-party images in `compose.yaml`). ONE table: the secret generator, the certificate issuer and the
 * inspector in the containers all receive it from here, so a uid changed in a compose file is changed in one place and the rendered-config test of init (`owners.test.ts`) compares it to the compose files.
 */
export interface VolumeOwner {
  readonly uid: number;
  readonly gid: number;
}

export const VOLUME_OWNERS: Readonly<Record<string, VolumeOwner>> = {
  secrets_core: { uid: 10010, gid: 10010 },
  secrets_ops_api: { uid: 10011, gid: 10011 },
  secrets_edge: { uid: 10013, gid: 10013 },
  secrets_migrate: { uid: 10014, gid: 10014 },
  secrets_web_ssr: { uid: 10015, gid: 10015 },
  secrets_pg: { uid: 999, gid: 999 },
  secrets_valkey: { uid: 999, gid: 1000 },
  secrets_minio: { uid: 65532, gid: 65532 },
  secrets_mailpit: { uid: 65532, gid: 65532 },
};

/** The volume the edge's Caddy writes to: owned by the edge's uid, mode 0700 (the secrets volumes are 0500 inside). */
export const CADDY_OWNER: VolumeOwner = { uid: 10013, gid: 10013 };
