// CSS Modules (ADR-S-T7-05) for this package's own typecheck and build; apps get the same shape from vite/client.
declare module '*.module.css' {
  const classes: { readonly [name: string]: string };
  export default classes;
}

// Vite `?url` imports of the self-hosted font files (font-preloads.ts); apps get the same shape from vite/client.
declare module '*.woff2?url' {
  const url: string;
  export default url;
}
