// G4 / ux/01 §5.1: the pay. shell's initial JS + CSS is at most 110 KB gzipped (Baku 4G, WhatsApp WebView). An Astro integration
// (astro.config.mjs): every web-public build measures its own /pay/index.html and FAILS over budget.
//
// What counts: everything the shell needs to render a payable order, i.e. the transitive closure, from /pay/index.html, of every
// `/_astro/*.js|css` it links and every chunk those files import, statically or dynamically (Vite's `__vite__mapDeps` lists included).
// That is an UPPER BOUND: it includes the payment adapter chunk and the Parent Pulse, which load after first paint. Each file is gzipped
// at level 9 on its own (as served). Not counted: fonts (`font-display: swap`, preloaded separately) and Stripe.js itself, which is a
// vendor script from js.stripe.com that the Stripe adapter loads after the order renders (reported by the journey, not by this gate).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

export const PAY_BUDGET_GZ_BYTES = 110 * 1024;

const ASSET = /(?:\/|\.\/|")(?:_astro\/)?([\w.-]+\.(?:js|css))(?=["'`)\s,])/g;

/** @param {string} dir dist/client @returns {{ files: { file: string, gz: number }[], totalGz: number }} */
export function measurePayShell(dir) {
  const shell = join(dir, 'pay', 'index.html');
  if (!existsSync(shell))
    throw new Error(`pay-budget: ${shell} does not exist (web-public must emit /pay/index.html)`);
  const html = readFileSync(shell, 'utf8');
  const queue = [...html.matchAll(/(?:src|href)="\/_astro\/([\w.-]+\.(?:js|css))"/g)].map((m) => m[1] ?? '');
  const seen = new Set();
  const files = [];
  while (queue.length > 0) {
    const name = queue.shift() ?? '';
    if (seen.has(name)) continue;
    seen.add(name);
    const path = join(dir, '_astro', name);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8');
    files.push({ file: name, gz: gzipSync(text, { level: 9 }).length });
    if (name.endsWith('.js')) for (const m of text.matchAll(ASSET)) if (m[1] !== undefined) queue.push(m[1]);
  }
  if (files.length === 0)
    throw new Error('pay-budget: the shell links no /_astro asset: nothing was measured');
  return { files, totalGz: files.reduce((sum, f) => sum + f.gz, 0) };
}

/** @returns {import('astro').AstroIntegration} the gate, run after every web-public build (prod, local-edge and probe alike) */
export function payBudgetGate() {
  return {
    name: 'prometheus:pay-budget-gate',
    hooks: {
      'astro:build:done': ({ dir, logger }) => {
        const { files, totalGz } = measurePayShell(fileURLToPath(dir));
        const kb = (/** @type {number} */ b) => `${(b / 1024).toFixed(1)} KB`;
        const detail = files
          .sort((a, b) => b.gz - a.gz)
          .map((f) => `${kb(f.gz)} ${f.file}`)
          .join(', ');
        if (totalGz > PAY_BUDGET_GZ_BYTES)
          throw new Error(
            `pay. shell is ${kb(totalGz)} gzipped, over its ${kb(PAY_BUDGET_GZ_BYTES)} budget (ux/01 §5.1, G4): ${detail}`,
          );
        logger.info(
          `pay. shell ${kb(totalGz)} gzipped initial JS + CSS (budget ${kb(PAY_BUDGET_GZ_BYTES)}): ${detail}`,
        );
      },
    },
  };
}
