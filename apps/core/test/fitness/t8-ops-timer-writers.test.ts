import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * [ENG-T8 gate R5][ARCHITECT M-6] The timer fences of the ops-api login (0041) are allow-lists made from what its routes write to `apps.due_timer`. This test pins the code they were made from: every
 * function in a file the ops-api process loads that writes the table, and every function there that calls one a caller's transaction can use (`...In`; the others are the core's own jobs). A line that appears here for the first time is a writer the fences may refuse with a 42501
 * at run time: drive its route in `t8-p13b-fences.it.ts` ("T1") before adding it. (The database's own definers write timers too; they are in the migrations.)
 */
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const ENTRIES = ['composition/ops-api.ts', 'http/ops-app.ts', 'ops-server-prod.ts'];

/** The files a process loads from `entries`: relative imports and re-exports, without those that are types only. */
function closure(
  entries: readonly string[],
  read: (file: string) => string | undefined,
): Map<string, string> {
  const seen = new Map<string, string>();
  const queue = [...entries];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    const source = seen.has(file) ? undefined : read(file);
    if (source === undefined) continue;
    seen.set(file, source);
    for (const s of ts.createSourceFile(file, source, ts.ScriptTarget.Latest).statements) {
      const typeOnly = ts.isImportDeclaration(s)
        ? s.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
        : ts.isExportDeclaration(s) && s.isTypeOnly;
      if (typeOnly || !(ts.isImportDeclaration(s) || ts.isExportDeclaration(s))) continue;
      const spec = s.moduleSpecifier;
      if (spec !== undefined && ts.isStringLiteral(spec) && spec.text.startsWith('.'))
        queue.push(join(dirname(file), spec.text).replaceAll('\\', '/').replace(/\.js$/, '.ts'));
    }
  }
  return seen;
}

const RAW_WRITE = /(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+apps\.due_timer\b/i;
const BUILDER_WRITE = new Set(['insertInto', 'updateTable', 'deleteFrom', 'mergeInto']);

/** Every `visit`ed node with the name of the function, method or property it is written in. */
function inFunctions(source: string, visit: (node: ts.Node, within: string) => void): void {
  const walk = (node: ts.Node, within: string): void => {
    const named =
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ((ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) &&
        node.initializer !== undefined &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)));
    const name = named && node.name !== undefined && ts.isIdentifier(node.name) ? node.name.text : within;
    visit(node, name);
    ts.forEachChild(node, (child) => walk(child, name));
  };
  walk(ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true), '(module)');
}

export function timerWriters(files: ReadonlyMap<string, string>): { writers: string[]; callers: string[] } {
  const writers = new Set<string>();
  const names = new Set<string>();
  for (const [file, source] of files)
    inFunctions(source, (node, within) => {
      const builder =
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        BUILDER_WRITE.has(node.expression.name.text) &&
        node.arguments[0] !== undefined &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text.startsWith('apps.due_timer');
      const raw =
        (ts.isTemplateExpression(node) || ts.isStringLiteralLike(node)) && RAW_WRITE.test(node.getText());
      if (!builder && !raw) return;
      writers.add(`${file}#${within}`);
      if (within.endsWith('In')) names.add(within);
    });
  const callers = new Set<string>();
  for (const [file, source] of files)
    inFunctions(source, (node, within) => {
      if (!ts.isCallExpression(node)) return;
      const called = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : '';
      if (names.has(called)) callers.add(`${file}#${within} -> ${called}`);
    });
  return { writers: [...writers].sort(), callers: [...callers].sort() };
}

const readSource = (file: string): string | undefined => {
  const path = join(SRC, file);
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
};

describe('[R5][ARCHITECT M-6] who writes apps.due_timer in the ops-api process', () => {
  const files = closure(ENTRIES, readSource);

  it('the writers and their callers are the ones the timer fences were made for', () => {
    expect(files.size).toBeGreaterThan(100);
    expect(timerWriters(files)).toMatchInlineSnapshot(`
      {
        "callers": [
          "modules/apps/infra/admin/application-ops.ts#closeIneligible -> cancelTimersIn",
          "modules/apps/infra/kysely-apps-store.ts#closeApplicationForSwapIn -> cancelTimersIn",
          "modules/apps/infra/kysely-blueprint-store.ts#applyIn -> scheduleTimersIn",
          "modules/apps/infra/kysely-blueprint-store.ts#scheduleColdEscalation -> scheduleTimerIn",
          "modules/apps/infra/kysely-blueprint-store.ts#scheduleConsolidatedNotice -> scheduleTimerIn",
          "modules/apps/infra/kysely-stage6-store.ts#armPortalCheckIn -> scheduleTimerIn",
          "modules/apps/infra/kysely-stage6-store.ts#decide -> cancelTimersIn",
          "modules/apps/infra/kysely-stage6-store.ts#markSubmittedIn -> cancelTimersIn",
          "modules/apps/infra/kysely-stage6-store.ts#muteReminders -> cancelTimersIn",
          "modules/apps/infra/kysely-stage6-store.ts#setReminders -> cancelTimersIn",
          "modules/commerce/infra/admin/manual-refund.ts#selfApprove -> armIn",
          "modules/commerce/infra/admin/order-ops.ts#enqueue -> armIn",
          "modules/commerce/infra/admin/settlement-admin.ts#resolve -> settleEffectsIn",
          "modules/commerce/infra/admin/settlement-admin.ts#retryNow -> nudgeIn",
          "modules/commerce/infra/credit-ledger.ts#scheduleCreditExpiryIn -> scheduleTimerIn",
          "modules/commerce/infra/kysely-order-store.ts#createOrderIn -> scheduleTimerIn",
          "modules/commerce/infra/kysely-order-store.ts#regenerateLink -> cancelTimersIn",
          "modules/commerce/infra/kysely-order-store.ts#regenerateLink -> scheduleTimerIn",
          "modules/commerce/infra/kysely-post-payment-store.ts#vest -> scheduleTimerIn",
          "modules/commerce/infra/obligation-store.ts#enqueueIn -> armIn",
          "modules/commerce/infra/obligation-store.ts#enqueueIn -> nudgeIn",
          "modules/commerce/infra/obligation-store.ts#retime -> retimeIn",
          "modules/commerce/infra/obligation-store.ts#settleIn -> retireTimerIn",
          "modules/commerce/infra/obligation-store.ts#settleOpenIn -> retireTimerIn",
          "modules/commerce/infra/order-cancel.ts#cancelOpenOrderIn -> cancelTimersIn",
          "modules/commerce/infra/paid-commit.ts#apply -> cancelTimersIn",
          "modules/commerce/infra/paid-commit.ts#commitPaid -> cancelTimersIn",
          "modules/commerce/infra/paid-commit.ts#revokeLinks -> cancelTimersIn",
          "modules/commerce/infra/paid-commit.ts#rewardIn -> scheduleTimerIn",
          "modules/commerce/infra/refund-approver.ts#approve -> armIn",
          "modules/commerce/infra/resolution-events.ts#headResolved -> pullTimersForwardIn",
          "modules/commerce/infra/scenario-a-entry.ts#enterIn -> scheduleTimerIn",
          "modules/commerce/infra/scenario-a-store.ts#autoResolve -> scheduleTimerIn",
          "modules/commerce/infra/scenario-a-store.ts#chooseIn -> cancelTimersIn",
          "modules/commerce/infra/scenario-a-store.ts#chooseIn -> pullTimersForwardIn",
          "modules/commerce/infra/settlement-store.ts#disputeIn -> scheduleTimerIn",
          "modules/commerce/infra/settlement-store.ts#rearmProcessingIn -> retimeIn",
          "modules/commerce/infra/settlement-store.ts#scheduleExpiryOfAvailableHeadsIn -> scheduleTimerIn",
          "modules/commerce/infra/settlement/kysely-audit-store.ts#repair -> armIn",
          "modules/commerce/infra/settlement/kysely-audit-store.ts#repair -> reopenRefundIn",
          "modules/commerce/infra/settlement/kysely-resolution-store.ts#commitLocked -> settleEffectsIn",
          "modules/commerce/infra/settlement/kysely-webhook-store.ts#refundEvent -> nudgeIn",
          "modules/commerce/infra/settlement/kysely-webhook-store.ts#refundEvent -> reopenRefundIn",
          "modules/commerce/infra/settlement/settle-effects.ts#settleEffectsIn -> armIn",
          "modules/commerce/settlement/handlers.ts#refund -> refundSucceededIn",
          "modules/intake/infra/kysely-intake-store.ts#acquireVoiceSlot -> scheduleTimerIn",
          "modules/vault/infra/kysely-document-store.ts#armPurgeTimersIn -> scheduleTimersIn",
          "modules/vault/infra/kysely-document-store.ts#clearStaleRetentionClocks -> cancelTimersForTargetsIn",
          "modules/vault/infra/kysely-document-store.ts#setClockIn -> cancelTimersForTargetsIn",
          "modules/vault/infra/kysely-handover-store.ts#insertExport -> scheduleTimerIn",
        ],
        "writers": [
          "modules/apps/infra/kysely-apps-store.ts#cancelTimersForTargetsIn",
          "modules/apps/infra/kysely-apps-store.ts#cancelTimersIn",
          "modules/apps/infra/kysely-apps-store.ts#claimDue",
          "modules/apps/infra/kysely-apps-store.ts#markFired",
          "modules/apps/infra/kysely-apps-store.ts#pullTimersForwardIn",
          "modules/apps/infra/kysely-apps-store.ts#recordFailure",
          "modules/apps/infra/kysely-apps-store.ts#scheduleTimerIn",
          "modules/apps/infra/kysely-apps-store.ts#scheduleTimersIn",
          "modules/apps/infra/kysely-apps-store.ts#suppressIfStale",
          "modules/apps/infra/kysely-blueprint-store.ts#cancelConsolidatedNotice",
          "modules/commerce/infra/obligation-store.ts#armIn",
          "modules/commerce/infra/obligation-store.ts#claim",
          "modules/commerce/infra/obligation-store.ts#nudgeIn",
          "modules/commerce/infra/obligation-store.ts#rearm",
          "modules/commerce/infra/obligation-store.ts#reopenRefundIn",
          "modules/commerce/infra/obligation-store.ts#retimeIn",
          "modules/commerce/infra/obligation-store.ts#retireTimerIn",
          "modules/commerce/infra/obligation-store.ts#vendorPending",
          "modules/commerce/infra/settlement-store.ts#refundSucceededIn",
          "modules/commerce/infra/settlement/kysely-audit-store.ts#repair",
          "modules/commerce/infra/settlement/kysely-webhook-store.ts#disputeEvent",
          "modules/commerce/infra/settlement/settle-effects.ts#settleEffectsIn",
        ],
      }
    `);
  });

  it('FAILING CONTROL: a new route adapter that writes the table, by the builder, by raw SQL or through a helper, is named', () => {
    const planted = new Map<string, string>([
      [
        'modules/apps/infra/admin/new-route.ts',
        `import { cancelTimersIn } from '../kysely-apps-store.js';
         export class NewRoute {
           async arm(trx) { await trx.insertInto('apps.due_timer').values({}).execute(); }
           async move(trx) { await sql\`UPDATE apps.due_timer SET run_at = now() WHERE id = \${id}\`.execute(trx); }
           async end(trx) { await cancelTimersIn(trx, id); }
         }`,
      ],
      ['composition/ops-api.ts', `import { NewRoute } from '../modules/apps/infra/admin/new-route.js';`],
      ...[...files].filter(([f]) => f !== 'composition/ops-api.ts'),
    ]);
    const now = timerWriters(files);
    const then = timerWriters(closure(['composition/ops-api.ts', ...files.keys()], (f) => planted.get(f)));
    const file = 'modules/apps/infra/admin/new-route.ts';
    expect(then.writers.filter((w) => !now.writers.includes(w))).toEqual([`${file}#arm`, `${file}#move`]);
    expect(then.callers.filter((c) => !now.callers.includes(c))).toEqual([`${file}#end -> cancelTimersIn`]);
  });
});
