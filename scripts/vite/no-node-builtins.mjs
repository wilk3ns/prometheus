// Browser bundles never reach a Node built-in (ADR-S-T7-01). Vite only *warns* and externalizes `node:*` imports for the browser, which
// turns a server-only module pulled in by accident (e.g. through a workspace barrel) into a runtime crash; this plugin makes it a
// build error instead. It applies to the client environment only: Astro's server build legitimately uses Node.
import { builtinModules } from 'node:module';

const BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

/** @returns {import('vite').Plugin} */
export function noNodeBuiltins() {
  return {
    name: 'prometheus:no-node-builtins',
    enforce: 'pre',
    applyToEnvironment: (environment) => environment.name === 'client',
    resolveId(source, importer) {
      if (BUILTINS.has(source) || BUILTINS.has(source.split('/')[0] ?? ''))
        this.error(
          `Node built-in "${source}" imported by ${importer ?? '(entry)'}: browser code cannot use it`,
        );
      return null;
    },
  };
}
