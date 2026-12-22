export type VolumeKind = 'secret' | 'data' | 'cache' | 'state';
export type DeploymentMode = 'rehearsal' | 'live';

export interface TableVolume {
  readonly name: string;
  readonly kind: VolumeKind;
  /** Its files are recorded in the manifest and judged by init, up and status. */
  readonly manifest: boolean;
  /** False for a volume the compose file does not declare (the tool's own record). */
  readonly declared: boolean;
}

export interface TableService {
  readonly service: string;
  readonly uid: number;
  readonly gid: number;
  readonly volumes: readonly TableVolume[];
  readonly reads: readonly string[];
  readonly networks: readonly string[];
  readonly oneShot: boolean;
  readonly rehearsalOnly: boolean;
  /** Capabilities the service may add back, by name (an exception to the hardening rules). */
  readonly capAdd?: readonly string[];
  /** The service whose network namespace this one lives in (`network_mode: service:<name>`). */
  readonly joins?: string;
}

export type ServiceTable = readonly TableService[];

export const VOLUME_KINDS: readonly VolumeKind[];
export const SERVICE_TABLE: ServiceTable;
export interface VolumeRow extends TableVolume {
  readonly owner: TableService;
}
export function volumeRows(table?: ServiceTable): VolumeRow[];
export function volumesOf(mode: DeploymentMode, table?: ServiceTable): string[];
export function everyVolume(table?: ServiceTable): string[];
export function volumesOfKind(kind: VolumeKind, table?: ServiceTable): string[];
export function manifestVolumes(table?: ServiceTable): string[];
export function secretOwners(table?: ServiceTable): Record<string, { uid: number; gid: number }>;
export function ownerOfVolume(name: string, table?: ServiceTable): { uid: number; gid: number } | undefined;
export function ownSecretVolumes(table?: ServiceTable): Record<string, string>;
export function allowedNetworks(table?: ServiceTable): Record<string, string[]>;
export function composeServices(mode: DeploymentMode, table?: ServiceTable): string[];
export function oneShotServices(table?: ServiceTable): string[];
