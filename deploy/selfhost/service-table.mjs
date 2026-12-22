// THE ONE TABLE of the self-hosted stack (T8 P6-1, R1 S-1/S-6): which services exist, under which uid, which volumes each owns and of what kind, which networks it may join, and which are one-shot. The
// layout of the volumes (what `init` creates, what a purge removes), the owner of every secret file, the manifest, the compose rules (service, volume, user, secret mount, network) and the health judgement all
// READ this table; `compose-rules.mjs` fails a rendered configuration that has a service or a volume the table lacks, or the other way round. Pure data and pure functions: no file, no Docker, no dependency.
//
// Adding to the stack is a row here and the compose file, nothing else (see "Adding to the stack" in the README):
//   a volume   a `volumes` entry of the service that owns it (kind `secret`: its owner is the service's uid; the generator seals it)
//   a service  a row (uid and gid must equal its `user:`), plus its compose definition
//   a secret   a file written by the generator into a volume that already has a row; a new secret volume is a new `volumes` entry
// `up` then creates the missing volume and files on a deployment that already exists and never touches what is there.

/** secret: files only its service reads (owner = the service's uid, mode 0400, in the manifest) | data: a database or object store | cache: rebuildable (purge removes it, a backup skips it) | state: kept by a tool, not by us. */
export const VOLUME_KINDS = Object.freeze(['secret', 'data', 'cache', 'state']);

/**
 * `service`   the compose service name (`cli` is the tool itself: it owns the records and the public certificates and has no compose service)
 * `uid`/`gid` the numbers of the compose `user:` of the service (the owner of its secret files)
 * `volumes`   the volumes this service OWNS: `name`, `kind`, `manifest` (its files are recorded and judged by `init`/`up`/`status`) and `declared: false` for a volume the compose file does not declare
 * `reads`     volumes it only mounts read-only
 * `networks`  the networks it may join (a network it is not listed for is refused)
 * `oneShot`   it runs to completion with exit code 0 and is never "running"
 * `capAdd`    capabilities it may add back, BY NAME (C265: an exception to the hardening rules belongs to one row, never to a pattern)
 * `joins`     the service whose network namespace it lives in (`network_mode: service:<name>`), the one exception of its kind, by name
 * `rehearsalOnly`  present in a rehearsal, absent in a live deployment
 */
export const SERVICE_TABLE = Object.freeze(
  [
    {
      service: 'cli',
      uid: 0,
      gid: 0,
      volumes: [
        { name: 'init_state', kind: 'state', manifest: true, declared: false },
        { name: 'pki_public', kind: 'state', manifest: true },
      ],
      reads: [],
      networks: [],
      oneShot: false,
      rehearsalOnly: false,
    },
    {
      service: 'postgres',
      uid: 999,
      gid: 999,
      volumes: [
        { name: 'pg_data', kind: 'data' },
        { name: 'secrets_pg', kind: 'secret', manifest: true },
      ],
      reads: ['pki_public'],
      networks: ['data'],
      oneShot: false,
      rehearsalOnly: false,
    },
    {
      service: 'valkey',
      uid: 999,
      gid: 1000,
      volumes: [{ name: 'secrets_valkey', kind: 'secret', manifest: true }],
      reads: ['pki_public'],
      networks: ['data'],
      oneShot: false,
      rehearsalOnly: false,
    },
    {
      service: 'minio',
      uid: 65532,
      gid: 65532,
      volumes: [
        { name: 'minio_data', kind: 'data' },
        { name: 'secrets_minio', kind: 'secret', manifest: true },
      ],
      reads: ['pki_public'],
      networks: ['data', 'blob_net', 'sbx_internal'],
      oneShot: false,
      rehearsalOnly: false,
    },
    {
      // T8 P6-3: makes the buckets, the one-day expiry and the three users with their policies, then exits. It owns its own secret volume (the root credential and the three user keys): MinIO's server never
      // mounts the user keys, and no other service ever mounts any of this. Its volume is a table row, so `up` creates it on a deployment that exists.
      service: 'minio-init',
      uid: 65532,
      gid: 65532,
      volumes: [{ name: 'secrets_minio_init', kind: 'secret', manifest: true }],
      reads: ['pki_public'],
      networks: ['data'],
      oneShot: true,
      rehearsalOnly: false,
    },
    {
      service: 'migrate',
      uid: 10014,
      gid: 10014,
      volumes: [{ name: 'secrets_migrate', kind: 'secret', manifest: true }],
      reads: ['pki_public'],
      networks: ['data'],
      oneShot: true,
      rehearsalOnly: false,
    },
    {
      service: 'core',
      uid: 10010,
      gid: 10010,
      volumes: [{ name: 'secrets_core', kind: 'secret', manifest: true }],
      reads: ['pki_public'],
      networks: ['front', 'data', 'sbx_internal', 'core_out', 'mail_net'],
      oneShot: false,
      rehearsalOnly: false,
    },
    {
      service: 'ops-api',
      uid: 10011,
      gid: 10011,
      volumes: [{ name: 'secrets_ops_api', kind: 'secret', manifest: true }],
      reads: ['pki_public'],
      networks: ['ops_front', 'data', 'core_out'],
      oneShot: false,
      rehearsalOnly: false,
    },
    {
      service: 'web-ssr',
      uid: 10015,
      gid: 10015,
      volumes: [{ name: 'secrets_web_ssr', kind: 'secret', manifest: true }],
      reads: ['pki_public'],
      networks: ['front'],
      oneShot: false,
      rehearsalOnly: false,
    },
    {
      service: 'edge',
      uid: 10013,
      gid: 10013,
      volumes: [
        { name: 'caddy_data', kind: 'state' },
        { name: 'secrets_edge', kind: 'secret', manifest: true },
      ],
      reads: ['pki_public'],
      networks: ['edge_pub', 'front', 'ops_front', 'blob_net'],
      oneShot: false,
      rehearsalOnly: false,
    },
    {
      // T8 P6-4 (ADR-S-T8-06): the scanner, alone with the guard on its own network. It reads the signature volume the updater writes and never writes it.
      service: 'clamd',
      uid: 100,
      gid: 101,
      volumes: [],
      reads: ['clamav_db'],
      networks: ['clamd_internal'],
      oneShot: false,
      rehearsalOnly: false,
    },
    {
      // the one way to the scanner: PING, VERSION and INSTREAM pass, everything else is reset
      service: 'clamd-guard',
      uid: 65534,
      gid: 65534,
      volumes: [],
      reads: [],
      networks: ['clamd_internal', 'sbx_internal'],
      oneShot: false,
      rehearsalOnly: false,
    },
    {
      // the only service with a route to the signature mirror, on a network nobody else joins; `clamav_db` is a cache (it can be downloaded again, and the image carries one)
      service: 'clamav-updater',
      uid: 100,
      gid: 101,
      volumes: [{ name: 'clamav_db', kind: 'cache' }],
      reads: [],
      networks: ['clamav_out'],
      oneShot: false,
      rehearsalOnly: false,
    },
    {
      // the only process that parses an untrusted document. Its one secret is the PUBLIC job key (the core signs with the private half): no secret of any other service, no database, no way out
      service: 'doc-sandbox',
      uid: 10001,
      gid: 10001,
      volumes: [{ name: 'secrets_sandbox', kind: 'secret', manifest: true }],
      reads: ['pki_public'],
      networks: ['sbx_internal'],
      oneShot: false,
      rehearsalOnly: false,
    },
    {
      // T8 P6-6 (ADR-S-T8-06): owns the wiki-curator's network namespace and loads its egress rules. Root with NET_ADMIN and nothing else: the only service that holds a capability
      service: 'curator-net',
      uid: 0,
      gid: 0,
      volumes: [],
      reads: [],
      networks: ['data', 'curator_out'],
      oneShot: false,
      rehearsalOnly: false,
      capAdd: ['NET_ADMIN'],
    },
    {
      // the crawler and curator: no network of its own, it lives behind the sidecar's rules, so it cannot reach the core, the ops-api, the edge or any private address
      service: 'curator',
      uid: 10012,
      gid: 10012,
      volumes: [{ name: 'secrets_curator', kind: 'secret', manifest: true }],
      reads: ['pki_public'],
      networks: [],
      oneShot: false,
      rehearsalOnly: false,
      joins: 'curator-net',
    },
    {
      service: 'mailpit',
      uid: 65532,
      gid: 65532,
      volumes: [{ name: 'secrets_mailpit', kind: 'secret', manifest: true }],
      reads: [],
      networks: ['mail_net', 'mail_pub'],
      oneShot: false,
      rehearsalOnly: true,
    },
  ].map((row) =>
    Object.freeze({
      ...row,
      volumes: Object.freeze(
        row.volumes.map((volume) => Object.freeze({ manifest: false, declared: true, ...volume })),
      ),
      reads: Object.freeze(row.reads),
      networks: Object.freeze(row.networks),
      capAdd: Object.freeze(row.capAdd ?? []),
    }),
  ),
);

const inMode = (row, mode) => !(mode === 'live' && row.rehearsalOnly);

/** Every volume row of the table with the service that owns it. @param {typeof SERVICE_TABLE} table */
export function volumeRows(table = SERVICE_TABLE) {
  return table.flatMap((row) => row.volumes.map((volume) => ({ ...volume, owner: row })));
}

/** The names of the volumes a deployment of this mode has, in table order. */
export function volumesOf(mode, table = SERVICE_TABLE) {
  return volumeRows(table)
    .filter((volume) => inMode(volume.owner, mode))
    .map((volume) => volume.name);
}

/** Every volume the table knows in either mode (a purge removes whichever of these exists, as one set). */
export function everyVolume(table = SERVICE_TABLE) {
  return [...new Set(volumeRows(table).map((volume) => volume.name))];
}

/** The volumes of one kind, in either mode. */
export function volumesOfKind(kind, table = SERVICE_TABLE) {
  return volumeRows(table)
    .filter((volume) => volume.kind === kind)
    .map((volume) => volume.name);
}

/** The volumes whose files the manifest covers. */
export function manifestVolumes(table = SERVICE_TABLE) {
  return volumeRows(table)
    .filter((volume) => volume.manifest)
    .map((volume) => volume.name);
}

/** The owner of every secret volume: the uid and gid of the service that owns it. */
export function secretOwners(table = SERVICE_TABLE) {
  return Object.fromEntries(
    volumeRows(table)
      .filter((volume) => volume.kind === 'secret')
      .map((volume) => [volume.name, { uid: volume.owner.uid, gid: volume.owner.gid }]),
  );
}

/** The owner of any volume that has one (the edge's Caddy writes to `caddy_data`: its uid owns it). */
export function ownerOfVolume(name, table = SERVICE_TABLE) {
  const row = volumeRows(table).find((volume) => volume.name === name);
  return row === undefined ? undefined : { uid: row.owner.uid, gid: row.owner.gid };
}

/** The one secret volume each compose service may mount (`SECRET_NOT_NEEDED` for any other). */
export function ownSecretVolumes(table = SERVICE_TABLE) {
  return Object.fromEntries(
    table.flatMap((row) =>
      row.volumes.filter((volume) => volume.kind === 'secret').map((volume) => [row.service, volume.name]),
    ),
  );
}

/** The networks each service may join. */
export function allowedNetworks(table = SERVICE_TABLE) {
  return Object.fromEntries(table.map((row) => [row.service, [...row.networks]]));
}

/** The services Compose runs in this mode (the `cli` row is not one). */
export function composeServices(mode, table = SERVICE_TABLE) {
  return table.filter((row) => row.service !== 'cli' && inMode(row, mode)).map((row) => row.service);
}

/** The services that run to completion. */
export function oneShotServices(table = SERVICE_TABLE) {
  return table.filter((row) => row.oneShot).map((row) => row.service);
}
