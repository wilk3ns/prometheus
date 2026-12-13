// Structural on purpose: `vite` is not resolvable from scripts/ (each app owns its own vite), and an unresolved import in a declaration
// file silently degrades to `any` under skipLibCheck. This shape is assignable to vite's Plugin.
export interface NoNodeBuiltinsPlugin {
  name: string;
  enforce: 'pre';
  applyToEnvironment(environment: { name: string }): boolean;
  resolveId(this: { error(message: string): never }, source: string, importer: string | undefined): null;
}

/** Fails a client build that resolves a Node built-in (see no-node-builtins.mjs). */
export function noNodeBuiltins(): NoNodeBuiltinsPlugin;
