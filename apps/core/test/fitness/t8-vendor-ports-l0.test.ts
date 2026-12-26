import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { runTx, VendorCallUnderL0Error, type Database } from '@prometheus/db';
import {
  guardBotProtectionAgainstL0,
  guardInviteMailAgainstL0,
  guardPaymentReadsAgainstL0,
  guardPaymentsAgainstL0,
} from '../../src/modules/commerce/infra/l0-guard.js';
import { guardBlobReaderAgainstL0 } from '../../src/modules/vault/infra/blob-reader-l0-guard.js';

/**
 * [ADR-S-T8-14, reviewer P9 M-5] No vendor port is called while L0 is held, enforced for every port that exists, not by convention.
 * Every `*Port` of `packages/infra-ports/src` must be classified below; a new port, or a new method of a guarded port, fails this test until it is
 * classified. A GUARDED port has an L0 decorator and EVERY method is called under a fake L0 (a COMMERCE transaction on a driverless Kysely) and must
 * throw `VendorCallUnderL0Error`, except the exempt methods, each with its reason. An UNGUARDED vendor port may not be referenced from commerce code
 * at all: wiring it into a commerce path means writing its decorator first. Each rule has a failing control.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const PORTS_DIR = join(ROOT, 'packages/infra-ports/src');
const COMMERCE_SRC = join(ROOT, 'apps/core/src/modules/commerce');

type Classification =
  | { readonly kind: 'guarded'; readonly exempt: Readonly<Record<string, string>> }
  | { readonly kind: 'unguarded-vendor'; readonly reason: string }
  | { readonly kind: 'not-a-vendor'; readonly reason: string };

const CLASSES: Readonly<Record<string, Classification>> = {
  PaymentPort: {
    kind: 'guarded',
    exempt: { verifyStripeWebhook: 'local HMAC verification of a signature, no vendor round trip' },
  },
  PaymentReadPort: { kind: 'guarded', exempt: {} },
  VaultBlobReaderPort: { kind: 'guarded', exempt: {} },
  BlobEraserPort: {
    kind: 'unguarded-vendor',
    reason: 'object-store deletes run from the erasure drainer, outside any transaction',
  },
  BlobStorePort: { kind: 'unguarded-vendor', reason: 'object store; the vault module only' },
  BotProtectionPort: { kind: 'guarded', exempt: {} },
  ErasuresExportStorePort: {
    kind: 'unguarded-vendor',
    reason: 'object store on Azure; the export job and the restore replay, outside any transaction',
  },
  IdentityProviderPort: { kind: 'unguarded-vendor', reason: 'OIDC code exchange in the login flow' },
  MailTransportPort: {
    kind: 'unguarded-vendor',
    reason: 'commerce mail goes through InviteMailPort (guarded below) and the outbox',
  },
  SandboxClientPort: { kind: 'unguarded-vendor', reason: 'document sandbox, vault module only' },
  ScannerStatusPort: { kind: 'unguarded-vendor', reason: 'sandbox health read, the signature-age job only' },
  TelegramPort: { kind: 'unguarded-vendor', reason: 'messaging channel, msg module only' },
  VaultBlobStorePort: { kind: 'unguarded-vendor', reason: 'vault object store, vault module only' },
  VaultObjectStreamPort: { kind: 'unguarded-vendor', reason: 'vault object read, vault module only' },
  VoiceAgentPort: { kind: 'unguarded-vendor', reason: 'voice vendor, intake module only' },
  HttpFetcherPort: { kind: 'unguarded-vendor', reason: 'crawler fetcher, wiki-curator only' },
  JsRendererPort: { kind: 'unguarded-vendor', reason: 'crawler renderer, wiki-curator only' },
  PdfExtractorPort: { kind: 'unguarded-vendor', reason: 'crawler extractor, wiki-curator only' },
  HtmlExtractorPort: { kind: 'unguarded-vendor', reason: 'crawler extractor, wiki-curator only' },
  CachePort: { kind: 'not-a-vendor', reason: 'own Valkey, not a third party' },
  CounterPort: { kind: 'not-a-vendor', reason: 'own Valkey counters' },
  DeploymentMarkerPort: { kind: 'not-a-vendor', reason: 'local deployment marker read' },
  EdgeContextPort: { kind: 'not-a-vendor', reason: 'derives request context from edge headers, local' },
  RateLimitPort: {
    kind: 'not-a-vendor',
    reason: 'own Valkey; commerce-runner reads the L0 cooldown BEFORE it opens the transaction',
  },
  SecretsPort: { kind: 'not-a-vendor', reason: 'local file / secret store read at boot' },
  ServerEventPort: { kind: 'not-a-vendor', reason: 'in-process event sink' },
  StreamPort: { kind: 'not-a-vendor', reason: 'own Valkey streams' },
  WebAuthnVerifierPort: { kind: 'not-a-vendor', reason: 'local signature verification' },
};

// ---- discovery ------------------------------------------------------------------------------------------------------------------
interface Discovered {
  readonly members: readonly string[];
  /** A type alias (`Pick<...>`), whose members are the quoted names. */
  readonly alias: boolean;
}

function memberName(m: ts.TypeElement): string | undefined {
  return m.name !== undefined && ts.isIdentifier(m.name) ? m.name.text : undefined;
}

/** Every exported `*Port` interface and `*Port` type alias of a source text, with its member names. */
export function discoverPorts(source: string): Map<string, Discovered> {
  const out = new Map<string, Discovered>();
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  for (const node of file.statements) {
    const exported =
      ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (exported !== true) continue;
    if (ts.isInterfaceDeclaration(node) && node.name.text.endsWith('Port'))
      out.set(node.name.text, {
        alias: false,
        members: node.members.map(memberName).filter((n): n is string => n !== undefined),
      });
    else if (ts.isTypeAliasDeclaration(node) && node.name.text.endsWith('Port')) {
      const quoted = [...node.type.getText(file).matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1] as string);
      out.set(node.name.text, { alias: true, members: quoted });
    }
  }
  return out;
}

const tsFiles = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === 'node_modules' || name === 'dist') continue;
    if (statSync(p).isDirectory()) tsFiles(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) out.push(p);
  }
  return out;
};

const allPorts = (): Map<string, Discovered> => {
  const all = new Map<string, Discovered>();
  for (const f of readdirSync(PORTS_DIR).filter((n) => n.endsWith('.ts')))
    for (const [name, d] of discoverPorts(readFileSync(join(PORTS_DIR, f), 'utf8'))) all.set(name, d);
  return all;
};

/** Ports (by name) in `classes` that are not discovered, and discovered ports with no class. */
export function classificationGaps(
  discovered: ReadonlyMap<string, Discovered>,
  classes: Readonly<Record<string, Classification>>,
): string[] {
  return [
    ...[...discovered.keys()]
      .filter((n) => classes[n] === undefined)
      .map((n) => `${n}: a port with no classification`),
    ...Object.keys(classes)
      .filter((n) => !discovered.has(n))
      .map((n) => `${n}: classified but no such port`),
  ];
}

/** Unclassified methods of a guarded port, and exempt entries naming no method. */
export function methodGaps(
  port: string,
  members: readonly string[],
  exempt: Readonly<Record<string, string>>,
): string[] {
  return Object.keys(exempt)
    .filter((m) => !members.includes(m))
    .map((m) => `${port}.${m}: exempt but not a method of the port`);
}

export const referencesPort = (source: string, port: string): boolean =>
  new RegExp(`\\b${port}\\b`).test(source);

// ---- the fake L0 ------------------------------------------------------------------------------------------------------------------
const db: Database = new Kysely({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

/** An inner port that fails the test if a vendor round trip is ever reached. */
const reached = (): never =>
  new Proxy({} as never, {
    get: (_t, key) => () => {
      throw new Error(`the vendor was reached: ${String(key)}`);
    },
  });

async function throwsUnderL0(call: () => unknown): Promise<boolean> {
  try {
    await runTx(db, 'COMMERCE', async () => {
      await call();
    });
    return false;
  } catch (error) {
    return error instanceof VendorCallUnderL0Error;
  }
}

describe('[T8 P9 M-5][T4-G2 9.5] every vendor port refuses a call under L0', () => {
  const discovered = allPorts();

  it('every port of infra-ports is classified, and no classification is stale', () => {
    expect(classificationGaps(discovered, CLASSES)).toEqual([]);
  });

  it('CONTROL: a new port, and a classification with no port, are named', () => {
    const withNew = new Map(discovered).set('BlobSignerPort', { alias: false, members: ['sign'] });
    expect(classificationGaps(withNew, CLASSES)).toEqual(['BlobSignerPort: a port with no classification']);
    expect(
      classificationGaps(discovered, { ...CLASSES, GonePort: { kind: 'not-a-vendor', reason: 'x' } }),
    ).toEqual(['GonePort: classified but no such port']);
  });

  const guardedCalls: Record<string, () => Record<string, unknown>> = {
    PaymentPort: () => guardPaymentsAgainstL0(reached()) as unknown as Record<string, unknown>,
    PaymentReadPort: () => guardPaymentReadsAgainstL0(reached()),
    BotProtectionPort: () => guardBotProtectionAgainstL0(reached()) as unknown as Record<string, unknown>,
    VaultBlobReaderPort: () => guardBlobReaderAgainstL0(reached()) as unknown as Record<string, unknown>,
  };

  for (const [port, cls] of Object.entries(CLASSES)) {
    if (cls.kind !== 'guarded') continue;
    it(`${port}: every method throws VendorCallUnderL0Error under L0 (exempt: ${Object.keys(cls.exempt).join(', ') || 'none'}), and an unclassified method fails`, async () => {
      const members = discovered.get(port)?.members ?? [];
      expect(members.length, 'the port has no methods: the discovery is blind').toBeGreaterThan(0);
      expect(methodGaps(port, members, cls.exempt)).toEqual([]);
      const guarded = guardedCalls[port]?.() ?? {};
      for (const m of members) {
        if (cls.exempt[m] !== undefined) continue;
        const fn = guarded[m];
        expect(
          typeof fn,
          `${port}.${m} is not wrapped by the L0 guard (classify it as exempt with a reason, or wrap it)`,
        ).toBe('function');
        expect(await throwsUnderL0(() => (fn as () => unknown)()), `${port}.${m}`).toBe(true);
      }
      // the same call outside any transaction reaches the (failing) inner port: the throw above came from the guard, not the inner
      for (const m of members) {
        if (cls.exempt[m] !== undefined) continue;
        expect(() => (guarded[m] as () => unknown)(), `${port}.${m} outside L0`).toThrow(
          /the vendor was reached/,
        );
      }
    });
  }

  it('InviteMailPort.send throws under L0', async () => {
    const guarded = guardInviteMailAgainstL0(reached());
    expect(await throwsUnderL0(() => guarded.send({} as never))).toBe(true);
  });

  it('CONTROL: an unwrapped method, and a stale exempt entry, are named', async () => {
    const unwrapped = { listRefunds: guardPaymentReadsAgainstL0(reached()).listRefunds };
    expect(await throwsUnderL0(() => (unwrapped.listRefunds as () => unknown)())).toBe(true);
    expect(typeof (unwrapped as Record<string, unknown>)['listDisputes']).toBe('undefined');
    expect(methodGaps('PaymentPort', ['a'], { b: 'stale' })).toEqual([
      'PaymentPort.b: exempt but not a method of the port',
    ]);
    // an unguarded call really does not throw (the control that the guard, not the harness, throws)
    expect(await throwsUnderL0(() => 1)).toBe(false);
  });

  it('an UNGUARDED vendor port is referenced nowhere in commerce code', () => {
    const offenders: string[] = [];
    for (const f of tsFiles(COMMERCE_SRC)) {
      const text = readFileSync(f, 'utf8');
      for (const [port, cls] of Object.entries(CLASSES))
        if (cls.kind === 'unguarded-vendor' && referencesPort(text, port))
          offenders.push(`${f.slice(ROOT.length + 1)}: ${port}`);
    }
    expect(offenders).toEqual([]);
  });

  it('CONTROL: a commerce file naming an unguarded vendor port is found', () => {
    expect(
      referencesPort('import type { TelegramPort } from "@prometheus/infra-ports";', 'TelegramPort'),
    ).toBe(true);
    expect(referencesPort('const x = 1;', 'TelegramPort')).toBe(false);
  });
});

/**
 * [T8 P6-5, C26] The wiki-curator's vendor ports (crawler fetch and render, extraction, the model router, the snapshot store) need no L0 decorator because the curator process never takes L0 at all:
 * no commerce transaction and no L0 lock statement in its sources.
 */
describe('[T8 P6-5][C26] the wiki-curator never holds L0, so none of its vendor calls can run under it', () => {
  const TAKES_L0 = /\bL0_(ADVISORY_KEY|ACQUIRE_SQL)\b|'COMMERCE'|\b7401\b|\brunTx\b|AgainstL0/;

  it('no curator source takes L0', () => {
    const files = tsFiles(join(ROOT, 'apps/wiki-curator/src'));
    expect(files.length, 'the scan is blind').toBeGreaterThan(40);
    expect(files.filter((f) => TAKES_L0.test(readFileSync(f, 'utf8')))).toEqual([]);
  });

  it('CONTROL: the commerce sources that do take L0 are found by the same scan', () => {
    expect(tsFiles(COMMERCE_SRC).some((f) => TAKES_L0.test(readFileSync(f, 'utf8')))).toBe(true);
    expect(TAKES_L0.test("await runTx(db, 'COMMERCE', work);")).toBe(true);
  });
});
