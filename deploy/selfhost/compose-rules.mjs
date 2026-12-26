// The rules the RENDERED self-hosted Compose configuration must satisfy (ADR-S-T8-05, -06, -07, rulings P4/P5 and SSR-TLS, A1 M-16; T8 P5b-4b). Input: the object `docker compose ... config --format json`
// prints (every file merged, every variable and anchor resolved), so an overlay, a variable or a merge key cannot hide a violation the source file does not show. Output: a list of violations, empty when the
// configuration is acceptable. Pure: no file, no Docker. The founder CLI (P5c) calls it before `up`; `test/compose-config.test.ts` pins every rule with a failing control.

import {
  SERVICE_TABLE,
  allowedNetworks,
  composeServices,
  ownSecretVolumes,
  volumeRows,
  volumesOf,
} from './service-table.mjs';

/** The loopback address the stack publishes on, and the only one (no LAN listener). */
export const LOOPBACK = '127.0.0.1';

/** The container ports a service may publish, and nothing else. The edge: HTTPS and the HTTP redirect; Mailpit (the rehearsal overlay): its UI and API. */
export const PUBLISHABLE = Object.freeze({ edge: [8443, 8080], mailpit: [8025] });

/** The secret volume each service may mount (ADR-S-T8-05: "each service mounts only its own"): derived from the table. A service not listed mounts none. */
export const OWN_SECRET_VOLUME = Object.freeze(ownSecretVolumes(SERVICE_TABLE));

/** The one folder of the host a service may WRITE (T8 P17.3), by the service and the path it has inside: the exports of the erasure record. A missing folder must stop the start, never be made by the engine as root. */
export const WRITABLE_BINDS = Object.freeze({ core: '/run/prometheus/erasures' });

/** The networks a service may join (ADR-S-T8-07 service table with the SSR-TLS ruling and A1 M-5; `mail_net` comes with the rehearsal overlay): derived from the table. A network a service is not listed for is refused. */
export const ALLOWED_NETWORKS = Object.freeze(allowedNetworks(SERVICE_TABLE));

/** The networks that carry no route out (`internal: true`), by the ruling. A change of this flag would give a service a path to the internet or the host. */
export const MUST_BE_INTERNAL = Object.freeze([
  'front',
  'ops_front',
  'data',
  'blob_net',
  'sbx_internal',
  'clamd_internal',
  'mail_net',
]);

/** Networks that publish a port and so cannot be internal: they must at least not masquerade, so that what leaves them has no way back (the rehearsal's Mailpit UI, T8 P6-2). */
export const MUST_NOT_MASQUERADE = Object.freeze(['mail_pub']);
export const MASQUERADE_OPTION = 'com.docker.network.bridge.enable_ip_masquerade';

/** Services whose listener binds ONE fixed address of its network (ruling SSR-TLS), and the network and the variable the address is on. */
export const FIXED_LISTENERS = Object.freeze({
  core: { network: 'front', port: 8787 },
  'ops-api': { network: 'ops_front', port: 8788 },
  'web-ssr': { network: 'front', port: 7111 },
});

/** The egress sidecar's rules allow the three stores by ADDRESS: each variable must be the fixed address the store really has on `data` (T8 P6-6). */
export const EGRESS_STORES = Object.freeze({
  EGRESS_POSTGRES_ADDRESS: 'postgres',
  EGRESS_VALKEY_ADDRESS: 'valkey',
  EGRESS_MINIO_ADDRESS: 'minio',
});

/** The environment names that are facts of the deployment: every service that carries one must carry the same value (ruling P4/P5 section 2, A1 H-1). */
export const SHARED_FACTS = Object.freeze([
  'INFRA_PROFILE',
  'VENDOR_MODE',
  'EDGE_MODE',
  'PUBLIC_BASE_DOMAIN',
  'EDGE_BIND_ADDRESS',
  'CLIENT_IP_HEADER',
  'PAYMENTS',
  'TURNSTILE',
  'VOICE',
  'VOICE_REGION',
  'TELEGRAM',
  'GOOGLE_OIDC',
  'APPLE_OIDC',
  'IMPRINT_REGISTRY_CODE',
  'IMPRINT_REGISTERED_ADDRESS',
  'IMPRINT_VAT_NUMBER',
]);

/** Names that look like secrets but are public values (served to every browser by the runtime config) or file paths. */
const PUBLIC_VALUE_NAMES = new Set(['TURNSTILE_SITE_KEY', 'STRIPE_PUBLISHABLE_KEY']);
const SECRET_NAME = /(PASSWORD|SECRET|TOKEN|PRIVATE|CREDENTIAL|API_KEY|_JWK|_PEM|_KEY$)/i;
/** A value that is only a file path names a secret, it is not one (`POSTGRES_PASSWORD_FILE`, `MP_UI_TLS_KEY`). */
const FILE_PATH = /^\/[A-Za-z0-9_./-]+$/;
const PEM = /-----BEGIN [A-Z ]+-----/;
const URL_PASSWORD = /:\/\/[^/@\s:]*:[^/@\s]+@/;
const LONG_TOKEN = /^[A-Za-z0-9+/_=-]{40,}$/;
const JSON_KEY = /^\s*\{\s*"kty"/;

/** `30s`, `1m`, `1m30s`, `0.5s`, `1h` as seconds; NaN when it is not a duration. */
export function seconds(duration) {
  if (typeof duration === 'number') return duration;
  if (typeof duration !== 'string' || duration === '') return Number.NaN;
  const parts = [...duration.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)];
  if (parts.map((p) => p[0]).join('') !== duration) return Number.NaN;
  const unit = { ms: 0.001, s: 1, m: 60, h: 3600 };
  return parts.reduce((sum, p) => sum + Number(p[1]) * unit[p[2]], 0);
}

function mount(volume) {
  return typeof volume === 'string'
    ? { source: volume.split(':')[0], read_only: volume.endsWith(':ro') }
    : volume;
}

/**
 * @param {Record<string, any>} config the parsed output of `docker compose config --format json`
 * @param {{ mode?: 'rehearsal' | 'live', table?: import('./service-table.mjs').ServiceTable }} [options] `mode`: the services and volumes the table lists for it must ALL be there (without it only "not in the table" is checked); `table`: tests only
 * @returns {{code: string, service: string | undefined, detail: string}[]}
 */
export function checkRenderedCompose(config, options = {}) {
  const out = [];
  const add = (code, service, detail) => out.push({ code, service, detail });
  const services = config.services ?? {};
  const networks = config.networks ?? {};
  const table = options.table ?? SERVICE_TABLE;
  const rows = new Map(table.filter((row) => row.service !== 'cli').map((row) => [row.service, row]));
  const volumes = new Map(volumeRows(table).map((volume) => [volume.name, volume]));
  const allowed = allowedNetworks(table);

  // ---- the table and the definition describe the same stack, in both directions (R1 S-1/S-6)
  for (const name of Object.keys(services))
    if (!rows.has(name)) add('SERVICE_NOT_IN_TABLE', name, 'the service table has no row for this service');
    else if (options.mode === 'live' && rows.get(name).rehearsalOnly)
      add('SERVICE_NOT_IN_TABLE', name, 'the table lists this service for a rehearsal only');
  for (const name of Object.keys(config.volumes ?? {}))
    if (!volumes.has(name) || !volumes.get(name).declared)
      add('VOLUME_NOT_IN_TABLE', undefined, `the service table has no declared volume ${name}`);
  if (options.mode !== undefined) {
    for (const name of composeServices(options.mode, table))
      if (!(name in services))
        add('TABLE_SERVICE_NOT_IN_COMPOSE', name, 'the table lists it, the definition has none');
    for (const name of volumesOf(options.mode, table))
      if (volumes.get(name).declared && !(name in (config.volumes ?? {})))
        add(
          'TABLE_VOLUME_NOT_IN_COMPOSE',
          undefined,
          `the table lists ${name}, the definition does not declare it`,
        );
  }

  for (const [name, definition] of Object.entries(networks)) {
    if (MUST_BE_INTERNAL.includes(name) && definition?.internal !== true)
      add('NETWORK_NOT_INTERNAL', undefined, `${name} must be internal: true`);
    if (
      MUST_NOT_MASQUERADE.includes(name) &&
      (definition?.internal === true || definition?.driver_opts?.[MASQUERADE_OPTION] !== 'false')
    )
      add(
        'NETWORK_MASQUERADES',
        undefined,
        `${name} must set ${MASQUERADE_OPTION}: 'false' and not be internal (it is the one network that publishes, and it does not masquerade)`,
      );
  }

  for (const [name, service] of Object.entries(services)) {
    const environment = service.environment ?? {};

    // ---- published ports: only the edge (and Mailpit in the rehearsal), only on loopback
    const allowedPorts = PUBLISHABLE[name] ?? [];
    for (const port of service.ports ?? []) {
      if (!allowedPorts.includes(Number(port.target)))
        add('PUBLISHED_PORT_FORBIDDEN', name, `publishes container port ${String(port.target)}`);
      if (port.host_ip !== LOOPBACK)
        add(
          'PUBLISHED_BIND_FORBIDDEN',
          name,
          `binds ${String(port.host_ip ?? 'every address')}, only ${LOOPBACK} is allowed`,
        );
    }
    const row = rows.get(name);
    if (service.privileged === true || service.pid !== undefined)
      add('SERVICE_ESCAPES_ISOLATION', name, 'privileged or pid is set');
    // ---- a shared network namespace: only the one the table names for this service (C265), and then no network of its own; a service that must join one and does not is as wrong
    const namespace = row?.joins === undefined ? undefined : `service:${row.joins}`;
    if (service.network_mode !== namespace)
      add(
        'SERVICE_ESCAPES_ISOLATION',
        name,
        namespace === undefined
          ? 'network_mode is set'
          : `network_mode is ${String(service.network_mode)}, the table says ${namespace}`,
      );

    // ---- the user is the table's; a named volume is the service's own or one it may read (read-only); one secret volume per service, read-only; no engine socket
    if (row !== undefined && String(service.user) !== `${String(row.uid)}:${String(row.gid)}`)
      add(
        'USER_NOT_IN_TABLE',
        name,
        `user is ${String(service.user)}, the table says ${String(row.uid)}:${String(row.gid)}`,
      );
    for (const raw of service.volumes ?? []) {
      const volume = mount(raw);
      const source = String(volume.source ?? '');
      const entry = volumes.get(source);
      const named = typeof raw === 'string' || raw.type === 'volume';
      const secret = entry?.kind === 'secret' || source.startsWith('secrets_');
      const mayRead = row?.reads.includes(source) === true;
      const owned = entry !== undefined && entry.owner.service === name;
      if (named && secret && !owned)
        add(
          'SECRET_NOT_NEEDED',
          name,
          `mounts ${source}, its own is ${String(ownSecretVolumes(table)[name])}`,
        );
      else if (named && !secret && entry !== undefined && !owned && !mayRead)
        add('VOLUME_NOT_OWNED', name, `mounts ${source}, which belongs to ${entry.owner.service}`);
      if (named && secret && volume.read_only !== true)
        add('SECRET_MOUNT_WRITABLE', name, `${source} is not read-only`);
      if (named && mayRead && !owned && volume.read_only !== true)
        add('READ_VOLUME_WRITABLE', name, `${source} is read-only for this service in the table`);
      if (!named && raw.type === 'bind') {
        if (volume.read_only !== true && WRITABLE_BINDS[name] !== raw.target)
          add('HOST_FOLDER_WRITABLE', name, `may write the host folder ${source} (${String(raw.target)})`);
        if (WRITABLE_BINDS[name] === raw.target && raw.bind?.create_host_path !== false)
          add('HOST_FOLDER_CREATED', name, `${String(raw.target)} must set create_host_path: false`);
      }
      if (/docker\.sock/.test(source)) add('SERVICE_ESCAPES_ISOLATION', name, 'mounts the engine socket');
    }

    // ---- no secret in an environment value, a command or a health check
    for (const [key, raw] of Object.entries(environment)) {
      const value = raw === null || raw === undefined ? '' : String(raw);
      if (value === '' || PUBLIC_VALUE_NAMES.has(key) || FILE_PATH.test(value)) continue;
      const byName = SECRET_NAME.test(key);
      const byValue =
        PEM.test(value) || URL_PASSWORD.test(value) || JSON_KEY.test(value) || LONG_TOKEN.test(value);
      if (byName || byValue) add('SECRET_IN_ENVIRONMENT', name, `${key} carries a secret-looking value`);
    }
    const argv = [
      ...(service.command ?? []),
      ...(service.entrypoint ?? []),
      ...(service.healthcheck?.test ?? []),
    ].join(' ');
    if (/(requirepass|--password|-a\s+\S|PASSWORD=\S)/i.test(argv))
      add('SECRET_IN_COMMAND', name, 'a command, entrypoint or health check carries a credential argument');

    // ---- images: a digest on every image (first-party ones are passed as name@sha256 by the stack's environment)
    if (!/@sha256:[0-9a-f]{64}$/.test(String(service.image ?? '')))
      add('IMAGE_NOT_PINNED', name, `${String(service.image)} has no @sha256 digest`);

    // ---- networks
    const joined = Object.keys(service.networks ?? {});
    for (const network of joined)
      if (!(allowed[name] ?? []).includes(network)) add('NETWORK_NOT_ALLOWED', name, `joins ${network}`);

    // ---- hardening
    if (service.read_only !== true) add('HARDENING_MISSING', name, 'read_only is not true');
    const dropped = service.cap_drop ?? [];
    if (!dropped.includes('ALL')) add('HARDENING_MISSING', name, 'cap_drop does not contain ALL');
    const extra = (service.cap_add ?? []).filter((capability) => !(row?.capAdd ?? []).includes(capability));
    if (extra.length > 0) add('HARDENING_MISSING', name, `cap_add ${extra.join(',')}`);
    if (!(service.security_opt ?? []).includes('no-new-privileges:true'))
      add('HARDENING_MISSING', name, 'security_opt lacks no-new-privileges:true');
    if (service.init !== true) add('HARDENING_MISSING', name, 'init is not true');
    if (!(Number(service.mem_limit) > 0)) add('HARDENING_MISSING', name, 'no memory limit');
    if ((service.tmpfs ?? []).length === 0) add('HARDENING_MISSING', name, 'no tmpfs mount');
    if (!(Number(service.pids_limit) > 0)) add('HARDENING_MISSING', name, 'no pids limit');
    if (!(seconds(service.stop_grace_period) >= 30))
      add('GRACE_TOO_SHORT', name, `stop_grace_period ${String(service.stop_grace_period)} is under 30s`);

    // ---- a listener binds its one fixed address of its network, never a wildcard (ruling SSR-TLS)
    const fixed = FIXED_LISTENERS[name];
    if (fixed !== undefined) {
      const address = service.networks?.[fixed.network]?.ipv4_address;
      if (address === undefined || environment.HTTP_BIND_ADDRESS !== address)
        add(
          'LISTEN_ADDRESS_MISMATCH',
          name,
          `HTTP_BIND_ADDRESS is ${String(environment.HTTP_BIND_ADDRESS)}, its ${fixed.network} address is ${String(address)}`,
        );
    }
  }

  // ---- the addresses the curator's egress rules let through are the stores' own, nothing else
  const sidecar = services['curator-net'];
  if (sidecar !== undefined)
    for (const [variable, store] of Object.entries(EGRESS_STORES)) {
      const address = services[store]?.networks?.data?.ipv4_address;
      const allowedAddress = sidecar.environment?.[variable];
      if (address === undefined || allowedAddress !== address)
        add(
          'EGRESS_ADDRESS_MISMATCH',
          'curator-net',
          `${variable} is ${String(allowedAddress)}, the data address of ${store} is ${String(address)}`,
        );
    }

  // ---- one deployment, one set of facts
  for (const fact of SHARED_FACTS) {
    const values = new Map();
    for (const [name, service] of Object.entries(services)) {
      const env = service.environment ?? {};
      if (fact in env) values.set(name, String(env[fact] ?? ''));
    }
    if (new Set(values.values()).size > 1)
      add('MODE_FACT_DIVERGES', undefined, `${fact}: ${[...values].map(([s, v]) => `${s}=${v}`).join(', ')}`);
  }

  // ---- the public origins carry the published HTTPS port (or none on 443)
  const edge = services.edge;
  const published = (edge?.ports ?? []).find((p) => Number(p.target) === 8443);
  const edgePort = edge?.environment?.EDGE_PUBLIC_HTTPS_PORT;
  if (edge !== undefined && published !== undefined && String(published.published) !== String(edgePort))
    add(
      'ORIGIN_PORT_MISMATCH',
      'edge',
      `publishes ${String(published.published)} but EDGE_PUBLIC_HTTPS_PORT is ${String(edgePort)}`,
    );
  const expectedPort = String(edgePort) === '443' ? '' : String(edgePort);
  for (const [name, service] of Object.entries(services))
    for (const key of ['APP_PUBLIC_ORIGIN', 'PUBLIC_SITE_ORIGIN', 'PAY_PUBLIC_ORIGIN', 'OPS_ORIGIN']) {
      const value = service.environment?.[key];
      if (value === undefined || edge === undefined) continue;
      let port;
      try {
        port = new URL(String(value)).port;
      } catch {
        port = undefined;
      }
      if (port !== expectedPort)
        add('ORIGIN_PORT_MISMATCH', name, `${key} does not carry the edge's public port`);
    }
  return out;
}
