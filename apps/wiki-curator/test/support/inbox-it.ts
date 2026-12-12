import { randomUUID } from 'node:crypto';
import type { WikiLayer } from '@prometheus/contracts';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { SimpleWebAuthnVerifier } from '@prometheus/infra-adapters/webauthn';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { Materializer } from '../../src/curator/materializer.js';
import type { InboxStore } from '../../src/inbox/ports.js';
import { InboxProcessor } from '../../src/inbox/request-processor.js';
import { KyselyInboxStore } from '../../src/persistence/kysely-inbox-store.js';
import { KyselyWikiLayerRepository } from '../../src/persistence/kysely-wiki-layer-repository.js';
import { KyselyWikiRepository } from '../../src/persistence/kysely-wiki-repository.js';
import { ORIGIN, RP_ID } from './ops-staging.js';

/** The curator's inbox over the REAL `wiki_writer` connection, with the real verifier; only the Valkey publish is a recorder. */
export interface InboxIt {
  readonly db: Database;
  readonly processor: InboxProcessor;
  /** The same processor over another store (a control that removes a guard). */
  processorOver(store: InboxStore, now?: () => Date): InboxProcessor;
  readonly store: KyselyInboxStore;
  readonly layers: KyselyWikiLayerRepository;
  readonly repo: KyselyWikiRepository;
  readonly logs: Record<string, unknown>[];
  readonly published: number[];
  close(): Promise<void>;
}

export async function openInboxIt(): Promise<InboxIt> {
  const db = await connectAs('wiki_writer', itConnection('wiki_writer'));
  const ids = createUuidV7Generator(systemClock);
  const logs: Record<string, unknown>[] = [];
  const published: number[] = [];
  const store = new KyselyInboxStore(db, ids, new Materializer());
  const processorOver = (over: InboxStore, now: () => Date = () => new Date()): InboxProcessor =>
    new InboxProcessor({
      store: over,
      verifier: new SimpleWebAuthnVerifier(),
      rpId: RP_ID,
      origin: ORIGIN,
      policy: { publicBaseDomain: 'it.example.eu', fixtureHosts: [] },
      cards: { publish: (r) => (published.push(r.cards.length), Promise.resolve()) },
      now,
      log: (e) => void logs.push(e),
    });
  return {
    db,
    store,
    layers: new KyselyWikiLayerRepository(db, ids),
    repo: new KyselyWikiRepository(db),
    logs,
    published,
    processor: processorOver(store),
    processorOver,
    close: () => db.destroy(),
  };
}

export const SEASON = '2027-FALL';
export const OFFICIAL_HOST = 'pw.edu.pl';

/** An official allow-list entry the HUMAN_EDIT citation gate accepts (idempotent). */
export function ensureOfficialHost(): void {
  adminSql(
    `INSERT INTO wiki.official_domain_allowlist (host, country_iso2, org_kind, allow_subdomains, default_fetch_mode)
       VALUES ('${OFFICIAL_HOST}', 'PL', 'UNIVERSITY', true, 'HTTP_FIRST') ON CONFLICT (host) DO UPDATE SET active = true`,
  );
}

export const uniqueId = (prefix: string): string => `${prefix}-${randomUUID().slice(0, 8)}`;

/** A BASELINE university with a citation for each required path (releasable from quarantine); `cited = false` leaves the citations out. */
export async function seedUniversity(
  layers: KyselyWikiLayerRepository,
  id: string,
  options: { readonly cited?: boolean } = {},
): Promise<void> {
  const cityId = `PL-${id.toUpperCase()}`;
  const base = {
    score: null,
    slotCompleteness: {},
    lockedPaths: [],
    expectedVersion: 0,
    actor: 'HUMAN' as const,
    reason: 'inbox it fixture',
    verifiedAt: new Date(),
    evidenceBasis: 'VERIFIED_CITATIONS' as const,
    depth: 'BASELINE' as const,
    wikiStatus: null,
  };
  const citations =
    (options.cited ?? true)
      ? ['institution_type', 'primary_portal_type', 'credit_card_accepted', 'minor_consents_json'].map(
          (p) => ({
            field_path: p,
            snapshot_id: null,
            source_url: `https://www.${OFFICIAL_HOST}/it`,
            verbatim_quote: 'official statement',
            retrieved_at: new Date().toISOString(),
          }),
        )
      : [];
  await layers.writeNode({
    ...base,
    layer: 'CITY',
    nodeKey: cityId,
    citations: [],
    fields: {
      id: cityId,
      country_iso2: 'PL',
      city_name_en: 'IT City',
      monthly_living_min_eur: 700,
      monthly_living_max_eur: 1100,
      minor_consents_json: [],
      attributes_json: {},
    },
  });
  await layers.writeNode({
    ...base,
    layer: 'UNIVERSITY',
    nodeKey: id,
    citations,
    fields: {
      id,
      name_en: 'IT Inbox University',
      name_local: null,
      country_iso2: 'PL',
      city_id: cityId,
      institution_type: 'PUBLIC',
      official_domain: OFFICIAL_HOST,
      official_email_domains_json: [OFFICIAL_HOST],
      primary_portal_type: 'IRK',
      portal_url: null,
      sends_email_notifications: true,
      credit_card_accepted: false,
      pricing_tier_code: 'T2',
      minor_consents_json: [],
      general_rules_json: { refunds: 'visa refusal only' },
    },
  });
}

export const nodeVersion = (layer: WikiLayer, key: string): number =>
  Number(
    adminSql(
      layer === 'UNIVERSITY'
        ? `SELECT version FROM wiki.university WHERE id = '${key}'`
        : `SELECT version FROM wiki.city_profile WHERE id = '${key}'`,
    ),
  );
