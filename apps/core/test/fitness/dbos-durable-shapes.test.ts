import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { FORBIDDEN_KEY } from '../../../../packages/db/test/dbos-canary.js';

/**
 * [T6-G3][TC-18 1.2.2, 18a R-B] Compiler-API fitness test of the durable boundary: every `DBOS.runStep | registerWorkflow |
 * startWorkflow | send | setEvent | writeStream` call and every `DurableIo.step` / `durableStep` / `durableWorkflow` call in
 * `apps/core/src` has its argument and return types walked against the Durable allowlist (`durable-types.ts`), and a brand
 * may be minted with `as` only in the minting files. The compile-time gate (`Durable<T>`) is the first line; this walk is the
 * independent second line (it also catches a direct `DBOS.*` call that bypasses the helpers).
 */
const CORE = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = `${CORE}/src/`.replaceAll('\\', '/');
const DBOS_FUNNEL = `${SRC}durable/dbos.ts`;
const ERRORS_FILE = `${SRC}durable/errors.ts`;
const BRAND_MINTING_FILES = new Set([`${SRC}durable/durable-types.ts`, `${SRC}durable/keys.ts`]);
const BRAND_PROP =
  /^__@(uuidBrand|durableKeyBrand|sha256HexBrand|requirementCodeBrand|vendorConversationIdBrand|wikiNodeRefBrand)@/;
const FORBIDDEN_CLASSES = new Set([
  'Date',
  'Uint8Array',
  'Buffer',
  'ArrayBuffer',
  'Map',
  'Set',
  'Error',
  'RegExp',
  'Promise',
]);

/**
 * M-3: a durable shape may not carry a property NAMED like a canary key or a snapshot field, whatever its type (a `number` named
 * `gpa_normalized_100` is still the applicant's grade). The names are the canary scanner's key regex (the one definition of G9) and
 * every field of `MatchedProfileSnapshot`, read from the compiler, except `profile_version` (a counter that WF-02 compares).
 */
const SNAPSHOT_FIELDS_ALLOWED = new Set(['profile_version']);
let forbiddenNames: ReadonlySet<string> = new Set();
const isForbiddenName = (name: string): boolean => FORBIDDEN_KEY.test(name) || forbiddenNames.has(name);

function snapshotFieldNames(program: ts.Program): ReadonlySet<string> {
  const file = program
    .getSourceFiles()
    .find((sf) => sf.fileName.replaceAll('\\', '/').endsWith('/modules/apps/domain/profile-snapshot.ts'));
  if (file === undefined) return new Set();
  const checker = program.getTypeChecker();
  const symbol = checker.getSymbolAtLocation(file);
  const exported =
    symbol === undefined
      ? undefined
      : checker.getExportsOfModule(symbol).find((e) => e.getName() === 'MatchedProfileSnapshot');
  if (exported === undefined)
    throw new Error('MatchedProfileSnapshot not found: the name ban would be vacuous');
  return new Set(
    checker
      .getDeclaredTypeOfSymbol(exported)
      .getProperties()
      .map((p) => p.getName())
      .filter((n) => !SNAPSHOT_FIELDS_ALLOWED.has(n)),
  );
}

/** `expiry` is the verdict's enum word (`PARKED` | `NONE`) and nothing else (TC-22 TQ4). */
const isVerdictExpiry = (type: ts.Type): boolean =>
  type.isUnion() &&
  type.types.every((t) => t.isStringLiteral() && (t.value === 'PARKED' || t.value === 'NONE'));

interface Finding {
  readonly at: string;
  readonly path: string;
  readonly why: string;
}

function programOf(rootNames?: readonly string[]): ts.Program {
  const configPath = `${CORE}/tsconfig.json`;
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => undefined,
    },
  );
  if (parsed === undefined) throw new Error('tsconfig of apps/core did not parse');
  return ts.createProgram({
    rootNames: rootNames ?? parsed.fileNames.filter((f) => f.replaceAll('\\', '/').startsWith(SRC)),
    options: parsed.options,
  });
}

function isBrand(type: ts.Type): boolean {
  return (
    type.isIntersection() && type.types.some((t) => t.getProperties().some((p) => BRAND_PROP.test(p.name)))
  );
}

/** A generic is allowed only inside a wrapper whose own signature carries the `AssertDurable<T>` gate (its call sites are walked instead). */
function gated(type: ts.Type): boolean {
  const decl = type.getSymbol()?.declarations?.[0];
  let node: ts.Node | undefined = decl?.parent;
  while (node !== undefined && !ts.isFunctionLike(node)) node = node.parent;
  return node !== undefined && node.getText().includes('AssertDurable<');
}

/** The first violation of the allowlist inside `type`, or `undefined` when it is a Durable shape. */
function violation(
  checker: ts.TypeChecker,
  type: ts.Type,
  path: string,
  seen = new Set<ts.Type>(),
): { path: string; why: string } | undefined {
  if (seen.has(type)) return undefined;
  seen.add(type);
  const f = type.flags;
  if (f & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return { path, why: 'any / unknown' };
  if (f & (ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike)) return { path, why: 'bigint / symbol' };
  if (f & ts.TypeFlags.TemplateLiteral) return { path, why: 'template-literal type' };
  if (f & ts.TypeFlags.StringLiteral) return undefined;
  if (f & ts.TypeFlags.String) return { path, why: 'plain string' };
  if (
    f &
    (ts.TypeFlags.NumberLike |
      ts.TypeFlags.BooleanLike |
      ts.TypeFlags.Null |
      ts.TypeFlags.Undefined |
      ts.TypeFlags.Void)
  )
    return undefined;
  if (isBrand(type)) return undefined;
  if (type.isUnion()) {
    for (const member of type.types) {
      const v = violation(checker, member, path, seen);
      if (v !== undefined) return v;
    }
    return undefined;
  }
  const name = type.getSymbol()?.getName();
  if (name !== undefined && FORBIDDEN_CLASSES.has(name)) return { path, why: `${name}` };
  if (type.getCallSignatures().length > 0) return { path, why: 'function' };
  if (checker.isArrayType(type) || checker.isTupleType(type)) {
    for (const arg of checker.getTypeArguments(type as ts.TypeReference)) {
      const v = violation(checker, arg, `${path}[]`, seen);
      if (v !== undefined) return v;
    }
    return undefined;
  }
  if (f & ts.TypeFlags.TypeParameter) return gated(type) ? undefined : { path, why: 'ungated generic' };
  if (f & ts.TypeFlags.Object || type.isIntersection()) {
    if (checker.getIndexInfosOfType(type).length > 0) return { path, why: 'index signature' };
    const props = type.getProperties();
    if (props.length === 0) return { path, why: 'empty object type' };
    for (const prop of props) {
      const decl = prop.valueDeclaration ?? prop.declarations?.[0];
      if (decl === undefined) continue;
      const propType = checker.getTypeOfSymbolAtLocation(prop, decl);
      const propName = prop.getName();
      if (isForbiddenName(propName) || (propName === 'expiry' && !isVerdictExpiry(propType)))
        return { path: `${path}.${propName}`, why: 'property named like a canary key / snapshot field' };
      const v = violation(checker, propType, `${path}.${propName}`, seen);
      if (v !== undefined) return v;
    }
    return undefined;
  }
  return { path, why: 'unrecognised type' };
}

const awaited = (checker: ts.TypeChecker, type: ts.Type): ts.Type => checker.getAwaitedType(type) ?? type;

function callbackReturn(checker: ts.TypeChecker, fn: ts.Expression): ts.Type | undefined {
  const sig = checker.getTypeAtLocation(fn).getCallSignatures()[0];
  return sig === undefined ? undefined : awaited(checker, checker.getReturnTypeOfSignature(sig));
}

type SiteKind = 'step' | 'workflow' | 'direct' | 'payload' | 'start' | 'registeredError';
type Sites = Record<SiteKind, number>;
const noSites = (): Sites => ({ step: 0, workflow: 0, direct: 0, payload: 0, start: 0, registeredError: 0 });

/** The classes of the PII-free error registry: the base list of errors.ts and every class a `dbosIo(..., [Class])` binder passes. */
const CONSTANT_MESSAGE_CLASSES = ['WikiNodeRefInvalid'];

function registryClasses(program: ts.Program, files: readonly ts.SourceFile[]): Set<ts.Symbol> {
  const checker = program.getTypeChecker();
  const out = new Set<ts.Symbol>();
  const add = (e: ts.Expression): void => {
    const sym = checker.getSymbolAtLocation(e);
    if (sym === undefined) return;
    out.add(sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText() === 'dbosIo') {
      const list = node.arguments[1];
      if (list !== undefined && ts.isArrayLiteralExpression(list)) list.elements.forEach(add);
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText() === 'BASE_PII_FREE_ERRORS' &&
      node.initializer !== undefined &&
      ts.isArrayLiteralExpression(node.initializer)
    )
      node.initializer.elements.forEach(add);
    if (
      ts.isClassDeclaration(node) &&
      node.name !== undefined &&
      CONSTANT_MESSAGE_CLASSES.includes(node.name.text)
    ) {
      const sym = checker.getSymbolAtLocation(node.name);
      if (sym !== undefined) out.add(sym);
    }
    ts.forEachChild(node, visit);
  };
  files.forEach(visit);
  return out;
}

/** A type that can carry only code-authored text: a string / number / boolean literal, or a union of them (never plain `string`). */
function isLiteralOnly(type: ts.Type): boolean {
  if (type.isUnion()) return type.types.every(isLiteralOnly);
  return !!(
    type.flags &
    (ts.TypeFlags.StringLiteral |
      ts.TypeFlags.NumberLiteral |
      ts.TypeFlags.BooleanLiteral |
      ts.TypeFlags.Null |
      ts.TypeFlags.Undefined)
  );
}

/** A step / workflow name: a literal, a literal-typed expression, or a template whose parts are literal-typed or numbers (a loop counter). */
function isCodeAuthoredName(checker: ts.TypeChecker, node: ts.Expression): boolean {
  const partOk = (type: ts.Type): boolean => {
    if (type.isUnion()) return type.types.every(partOk);
    if (type.flags & ts.TypeFlags.TemplateLiteral)
      return (type as ts.TemplateLiteralType).types.every(partOk);
    return isLiteralOnly(type) || !!(type.flags & ts.TypeFlags.NumberLike);
  };
  if (ts.isTemplateExpression(node))
    return node.templateSpans.every((span) => partOk(checker.getTypeAtLocation(span.expression)));
  return partOk(checker.getTypeAtLocation(node));
}

function scan(
  program: ts.Program,
  files: readonly ts.SourceFile[],
  registry: ReadonlySet<ts.Symbol> = registryClasses(program, srcFiles(program)),
): { findings: Finding[]; sites: Sites } {
  const checker = program.getTypeChecker();
  const findings: Finding[] = [];
  const sites = noSites();
  const where = (node: ts.Node): string => {
    const sf = node.getSourceFile();
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
    return `${relative(CORE, sf.fileName)}:${line + 1}`;
  };
  const inGatedWrapper = (node: ts.Node): boolean => {
    let n: ts.Node | undefined = node.parent;
    while (n !== undefined && !ts.isFunctionLike(n)) n = n.parent;
    return n !== undefined && n.getText().includes('AssertDurable<');
  };
  const checkType = (node: ts.Node, type: ts.Type | undefined, path: string): void => {
    if (type === undefined) return;
    const v = violation(checker, type, path);
    // an unresolved generic result inside a wrapper that carries the `AssertDurable<T>` gate: its call sites are walked instead
    if (v === undefined || (v.why === 'unrecognised type' && inGatedWrapper(node))) return;
    findings.push({ at: where(node), path: v.path, why: v.why });
  };

  /** M-1: the `workflowID` of an options argument in every spelling: `{ workflowID: x }`, `{ workflowID }`, `{ ...opts }`, or a variable. */
  const checkWorkflowId = (node: ts.Node, options: ts.Expression | undefined): void => {
    if (options === undefined) return;
    if (!ts.isObjectLiteralExpression(options)) {
      const prop = checker.getPropertyOfType(checker.getTypeAtLocation(options), 'workflowID');
      if (prop !== undefined) checkType(node, checker.getTypeOfSymbolAtLocation(prop, options), 'workflowID');
      return;
    }
    for (const p of options.properties) {
      if (ts.isPropertyAssignment(p) && p.name.getText() === 'workflowID')
        checkType(node, checker.getTypeAtLocation(p.initializer), 'workflowID');
      else if (ts.isShorthandPropertyAssignment(p) && p.name.text === 'workflowID')
        checkType(node, checker.getTypeAtLocation(p.name), 'workflowID');
      else if (ts.isSpreadAssignment(p)) {
        const prop = checker.getPropertyOfType(checker.getTypeAtLocation(p.expression), 'workflowID');
        if (prop !== undefined) checkType(node, checker.getTypeOfSymbolAtLocation(prop, p), 'workflowID');
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isAsExpression(node) &&
      !BRAND_MINTING_FILES.has(node.getSourceFile().fileName.replaceAll('\\', '/'))
    ) {
      if (isBrand(checker.getTypeFromTypeNode(node.type)))
        findings.push({
          at: where(node),
          path: 'as',
          why: 'brand forged with `as` outside the minting files',
        });
    }
    // M-4: a registered PII-free error class is constructed with code-authored arguments only (its message crosses into dbos_core)
    if (ts.isNewExpression(node)) {
      const sym = checker.getSymbolAtLocation(node.expression);
      const target =
        sym !== undefined && sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
      if (target !== undefined && registry.has(target)) {
        sites.registeredError += 1;
        if (target.getName() === 'DurableStepFailed' || target.getName() === 'DurableWorkflowFailed') {
          // the sanitisers' own output (step / workflow name + a validated SQLSTATE): only durable/errors.ts builds it
          if (node.getSourceFile().fileName.replaceAll('\\', '/') !== ERRORS_FILE)
            findings.push({
              at: where(node),
              path: `new ${target.getName()}`,
              why: 'only the sanitisers of durable/errors.ts build DurableStepFailed / DurableWorkflowFailed',
            });
        } else
          (node.arguments ?? []).forEach((arg, i) => {
            if (!isLiteralOnly(checker.getTypeAtLocation(arg)))
              findings.push({
                at: where(node),
                path: `new ${node.expression.getText()}(arg ${i})`,
                why: 'a registered PII-free error class is built from a non-literal argument',
              });
          });
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText();
      const inFunnel = node.getSourceFile().fileName.replaceAll('\\', '/') === DBOS_FUNNEL;
      if (/^DBOS\.(runStep|registerWorkflow)$/.test(callee) && !inFunnel) {
        sites.direct += 1;
        findings.push({
          at: where(node),
          path: callee,
          why: 'direct DBOS call: use durableStep / durableWorkflow',
        });
      } else if (/^DBOS\.(send|setEvent|writeStream)$/.test(callee)) {
        sites.payload += 1;
        // send(destinationID, message, topic): the destination and the topic are durable too (M-1); setEvent / writeStream(key, value)
        const [first, second, third] = node.arguments;
        if (first !== undefined) checkType(node, checker.getTypeAtLocation(first), `${callee}(key)`);
        if (second !== undefined) checkType(node, checker.getTypeAtLocation(second), `${callee}(payload)`);
        if (third !== undefined) checkType(node, checker.getTypeAtLocation(third), `${callee}(topic)`);
      } else if (/^(durableStep|durableWorkflow)$/.test(callee) || /\.step$/.test(callee)) {
        const isStep = callee === 'durableStep' || (callee.endsWith('.step') && node.arguments.length >= 2);
        const receiver = ts.isPropertyAccessExpression(node.expression)
          ? checker.getTypeAtLocation(node.expression.expression).getSymbol()?.getName()
          : undefined;
        // durableWorkflow(name, fn) or durableWorkflow(name, { piiFree }, fn): the callback is the function-valued argument
        const fn =
          node.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a)) ??
          node.arguments[1];
        if (
          fn !== undefined &&
          (callee !== 'durableStep' && callee.endsWith('.step') ? receiver === 'DurableIo' : true)
        ) {
          // L-5: the name is recorded in dbos_core (operation_outputs.function_name): code-authored text only
          const nameArg = node.arguments[0];
          if (nameArg !== undefined && !isCodeAuthoredName(checker, nameArg))
            findings.push({
              at: where(node),
              path: `${callee}(name)`,
              why: 'a step / workflow name must be a literal or a template of literal-typed parts',
            });
          if (isStep) {
            sites.step += 1;
            checkType(
              node,
              callbackReturn(checker, fn),
              `${callee}(${node.arguments[0]?.getText() ?? ''}) -> output`,
            );
          } else {
            sites.workflow += 1;
            const sig = checker.getTypeAtLocation(fn).getCallSignatures()[0];
            if (sig !== undefined) {
              sig.getParameters().forEach((p, i) => {
                const decl = p.valueDeclaration ?? p.declarations?.[0];
                if (decl !== undefined)
                  checkType(node, checker.getTypeOfSymbolAtLocation(p, decl), `workflow arg ${i}`);
              });
              checkType(node, callbackReturn(checker, fn), 'workflow result');
            }
          }
        }
      } else if (
        ts.isCallExpression(node.expression) &&
        /^DBOS\.startWorkflow$/.test(node.expression.expression.getText())
      ) {
        // DBOS.startWorkflow(wf, { workflowID, queueName })(...args)
        sites.start += 1;
        node.arguments.forEach((a, i) => checkType(node, checker.getTypeAtLocation(a), `start arg ${i}`));
        checkWorkflowId(node, node.expression.arguments[1]);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const sf of files) visit(sf);
  return { findings, sites };
}

const srcFiles = (program: ts.Program): ts.SourceFile[] =>
  program.getSourceFiles().filter((sf) => sf.fileName.replaceAll('\\', '/').startsWith(SRC));

function loadFixture(name: string): { program: ts.Program; sf: ts.SourceFile } {
  const fixture = resolve(CORE, `test/fitness/fixtures/${name}`);
  const program = programOf([fixture]);
  forbiddenNames = snapshotFieldNames(programOf());
  const sf = program.getSourceFile(fixture);
  if (sf === undefined) throw new Error('fixture did not load');
  return { program, sf };
}

/** The durable call sites of apps/core/src: a new one changes this on purpose. */
const PINNED_SITES: Sites = {
  step: 37,
  workflow: 6,
  direct: 0,
  payload: 0,
  start: 7,
  registeredError: 8,
};

describe('[T6-G3][TC-18 1.2] DBOS durable-boundary shapes', () => {
  it('apps/core/src: 0 findings over every durable call site, with the site counts pinned EXACTLY (a new site is a conscious test change)', () => {
    const program = programOf();
    forbiddenNames = snapshotFieldNames(program);
    expect(forbiddenNames.has('gpa_normalized_100')).toBe(true);
    expect(forbiddenNames.has('profile_version')).toBe(false);
    const files = srcFiles(program);
    const registry = registryClasses(program, files);
    expect([...registry].map((s) => s.getName()).sort()).toEqual([
      'BlueprintCompileError',
      'DurableStepFailed',
      'DurableWorkflowFailed',
      'ExpiryNotParked',
      'WikiNodeRefInvalid',
      'WorkflowInterrupted',
    ]);
    const { findings, sites } = scan(program, files, registry);
    expect(findings.map((f) => `${f.at} ${f.path}: ${f.why}`)).toEqual([]);
    expect(sites).toEqual(PINNED_SITES);
  }, 120_000);

  it('control: test/fitness/fixtures/leaky.ts (outside src) yields exactly its three leaks: step output, workflow argument, template-literal key', () => {
    const { program, sf } = loadFixture('leaky.ts');
    const { findings } = scan(program, [sf]);
    expect(findings.map((f) => f.path.replace(/\(.*\)/, '()'))).toEqual([
      'io.step() -> output.email',
      expect.stringMatching(/^workflow arg 0\./),
      'workflowID',
    ]);
  }, 120_000);

  it("[M-3] control: a durable property NAMED like a canary key or a snapshot field is banned whatever its type ({ gpa_normalized_100: number } is the applicant's grade)", () => {
    const { program, sf } = loadFixture('leaky-names.ts');
    const { findings } = scan(program, [sf]);
    expect(findings.map((f) => f.path.replace(/\(.*\)/, '()'))).toEqual([
      'io.step() -> output.gpa_normalized_100',
      'io.step() -> output.target_degree',
      'io.step() -> output.expiry',
    ]);
    expect(new Set(findings.map((f) => f.why))).toEqual(
      new Set(['property named like a canary key / snapshot field']),
    );
  }, 120_000);

  it('[M-1] control: shorthand / spread / variable workflowID options and a DBOS.send destination or topic of plain strings are all found', () => {
    const { program, sf } = loadFixture('leaky-options.ts');
    const { findings } = scan(program, [sf]);
    expect(findings.map((f) => f.path)).toEqual([
      'workflowID',
      'workflowID',
      'workflowID',
      'DBOS.send(key)',
      'DBOS.send(topic)',
    ]);
  }, 120_000);

  it('[L-5] control: a step name built from a plain string is found; literals, literal unions and templates of literals and numbers pass; the options form of durableWorkflow is scanned', () => {
    const { program, sf } = loadFixture('leaky-step-names.ts');
    const { findings } = scan(program, [sf]);
    expect(findings.map((f) => f.path)).toEqual(['durableStep(name)', 'durableStep(name)', 'workflow arg 0']);
  }, 120_000);

  it('[M-4] control: a registered PII-free error class built from a non-literal argument is found; literal and literal-union arguments pass', () => {
    const { program, sf } = loadFixture('leaky-errors.ts');
    const { findings, sites } = scan(program, [sf]);
    expect(findings.map((f) => f.path)).toEqual([
      'new BlueprintCompileError(arg 0)',
      'new BlueprintCompileError(arg 0)',
      'new DurableStepFailed',
    ]);
    expect(sites.registeredError).toBe(5);
  }, 120_000);
});
