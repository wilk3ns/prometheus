import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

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
      const v = violation(
        checker,
        checker.getTypeOfSymbolAtLocation(prop, decl),
        `${path}.${prop.getName()}`,
        seen,
      );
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

function scan(program: ts.Program, files: readonly ts.SourceFile[]): { findings: Finding[]; sites: number } {
  const checker = program.getTypeChecker();
  const findings: Finding[] = [];
  let sites = 0;
  const where = (node: ts.Node): string => {
    const sf = node.getSourceFile();
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
    return `${relative(CORE, sf.fileName)}:${line + 1}`;
  };
  const report = (node: ts.Node, v: { path: string; why: string } | undefined): void => {
    sites += 1;
    if (v !== undefined) findings.push({ at: where(node), path: v.path, why: v.why });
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
    report(node, v?.why === 'unrecognised type' && inGatedWrapper(node) ? undefined : v);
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
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText();
      const inFunnel = node.getSourceFile().fileName.replaceAll('\\', '/') === DBOS_FUNNEL;
      if (/^DBOS\.(runStep|registerWorkflow)$/.test(callee) && !inFunnel) {
        sites += 1;
        findings.push({
          at: where(node),
          path: callee,
          why: 'direct DBOS call: use durableStep / durableWorkflow',
        });
      } else if (/^DBOS\.(send|setEvent|writeStream)$/.test(callee)) {
        const arg = node.arguments[1];
        if (arg !== undefined) checkType(node, checker.getTypeAtLocation(arg), `${callee}(payload)`);
      } else if (/^(durableStep|durableWorkflow)$/.test(callee) || /\.step$/.test(callee)) {
        const isStep = callee === 'durableStep' || (callee.endsWith('.step') && node.arguments.length >= 2);
        const receiver = ts.isPropertyAccessExpression(node.expression)
          ? checker.getTypeAtLocation(node.expression.expression).getSymbol()?.getName()
          : undefined;
        const fn = node.arguments[1];
        if (
          fn !== undefined &&
          (callee !== 'durableStep' && callee.endsWith('.step') ? receiver === 'DurableIo' : true)
        ) {
          if (isStep)
            checkType(
              node,
              callbackReturn(checker, fn),
              `${callee}(${node.arguments[0]?.getText() ?? ''}) -> output`,
            );
          else {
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
        node.arguments.forEach((a, i) => checkType(node, checker.getTypeAtLocation(a), `start arg ${i}`));
        const options = node.expression.arguments[1];
        if (options !== undefined && ts.isObjectLiteralExpression(options)) {
          for (const p of options.properties) {
            if (ts.isPropertyAssignment(p) && p.name.getText() === 'workflowID')
              checkType(node, checker.getTypeAtLocation(p.initializer), 'workflowID');
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const sf of files) visit(sf);
  return { findings, sites };
}

describe('[T6-G3][TC-18 1.2] DBOS durable-boundary shapes', () => {
  it('apps/core/src: 0 findings over every durable call site (and the walk is not vacuous)', () => {
    const program = programOf();
    const files = program.getSourceFiles().filter((sf) => sf.fileName.replaceAll('\\', '/').startsWith(SRC));
    const { findings, sites } = scan(program, files);
    expect(findings.map((f) => `${f.at} ${f.path}: ${f.why}`)).toEqual([]);
    expect(sites).toBeGreaterThan(40);
  }, 120_000);

  it('control: test/fitness/fixtures/leaky.ts (outside src) yields exactly its three leaks: step output, workflow argument, template-literal key', () => {
    const fixture = resolve(CORE, 'test/fitness/fixtures/leaky.ts');
    const program = programOf([fixture]);
    const sf = program.getSourceFile(fixture);
    if (sf === undefined) throw new Error('fixture did not load');
    const { findings } = scan(program, [sf]);
    expect(findings.map((f) => f.path.replace(/\(.*\)/, '()'))).toEqual([
      'io.step() -> output.email',
      expect.stringMatching(/^workflow arg 0\./),
      'workflowID',
    ]);
  }, 120_000);
});
