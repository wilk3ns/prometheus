// Runs INSIDE the doc-sandbox image (mounted read-only by pades-probe.it.ts; never part of the image): the real tools, the real
// compiled runner and gates. argv: <mode> <name>... ; inputs are in /f, scratch in /jobs (tmpfs). One JSON line per input.
import console from 'node:console';
import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { gateSignatureShape, signatureDicts } from '/app/dist/pades-gates.js';
import { classifyPades, runRender, runRevisionDiff } from '/app/dist/pades-runner.js';
import { inspectPdf } from '/app/dist/pdf-inspect.js';

const [mode, ...names] = process.argv.slice(2);
const sh = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { exit: r.status, stdout: r.stdout, stderr: r.stderr };
};

for (const n of names) {
  const dir = await mkdtemp('/jobs/p-');
  await copyFile(`/f/${n}.pdf`, `${dir}/in.pdf`);
  const bytes = await readFile(`${dir}/in.pdf`);
  if (mode === 'raw') {
    // TC-23 probe record: pdfsig on prefix and full, with and without the baked NSS db; qpdf --show-xref format and exit codes
    const sig = (file, extra) => sh('pdfsig', ['-nocert', ...extra, file]);
    const br = /\/ByteRange\s*\[\s*0\s+\d+\s+(\d+)\s+(\d+)\s*\]/.exec(bytes.toString('latin1'));
    const end1 = br === null ? bytes.length : Number(br[1]) + Number(br[2]);
    await writeFile(`${dir}/prefix.pdf`, bytes.subarray(0, end1));
    const view = (r) => ({
      exit: r.exit,
      stderr: r.stderr.trim(),
      lines: r.stdout
        .split('\n')
        .filter((l) =>
          /Signature #|Signature Type|Signature Validation|document signed|Signed Ranges/.test(l),
        )
        .map((l) => l.trim()),
    });
    const xref = sh('qpdf', ['--show-xref', `${dir}/in.pdf`]);
    console.log(
      JSON.stringify({
        n,
        end1,
        pdfsig: {
          prefixNss: view(sig(`${dir}/prefix.pdf`, ['-nssdir', 'sql:/opt/pdfsig-nssdb'])),
          fullNss: view(sig(`${dir}/in.pdf`, ['-nssdir', 'sql:/opt/pdfsig-nssdb'])),
          prefixPlain: view(sig(`${dir}/prefix.pdf`, [])),
          fullPlain: view(sig(`${dir}/in.pdf`, [])),
        },
        qpdfXref: {
          exit: xref.exit,
          stderr: xref.stderr.trim(),
          head: xref.stdout.split('\n').slice(0, 3),
          compressed: xref.stdout
            .split('\n')
            .filter((l) => l.includes('compressed'))
            .slice(0, 2),
        },
        qpdfJsonExit: sh('qpdf', ['--json=2', '--json-stream-data=none', `${dir}/in.pdf`]).exit,
        subFilter: /\/SubFilter\s*(\/[\w.]+)/.exec(bytes.toString('latin1'))?.[1] ?? null,
      }),
    );
    continue;
  }
  const facts = await inspectPdf(dir, 'in.pdf');
  const shape = gateSignatureShape(bytes, signatureDicts(facts.qdoc));
  if (mode === 'facts') {
    if (!shape.ok || shape.path !== 'B-LT') throw new Error(`${n}: not a B-LT candidate`);
    await writeFile(`${dir}/prefix.pdf`, bytes.subarray(0, shape.end1));
    const j = (f) => JSON.parse(sh('qpdf', ['--json=2', '--json-stream-data=none', f]).stdout);
    console.log(
      JSON.stringify({
        n,
        o1: j(`${dir}/prefix.pdf`),
        o2: j(`${dir}/in.pdf`),
        x1: sh('qpdf', ['--show-xref', `${dir}/prefix.pdf`]).stdout,
        x2: sh('qpdf', ['--show-xref', `${dir}/in.pdf`]).stdout,
      }),
    );
    continue;
  }
  const out = {
    n,
    qpdfWarnings: facts.qpdfWarnings,
    active: facts.activeKeys,
    shape: shape.ok ? shape.path : shape.reason,
    classify: await classifyPades(dir, 'in.pdf', bytes, facts),
  };
  if (shape.ok && shape.path === 'B-LT') {
    await writeFile(`${dir}/prefix.pdf`, bytes.subarray(0, shape.end1));
    out.diffAlone = await runRevisionDiff(dir, 'in.pdf', 'prefix.pdf', facts);
    out.renderAlone = await runRender(dir, 'in.pdf', 'prefix.pdf');
  }
  console.log(JSON.stringify(out));
}
