// CSS Modules (ADR-S-T7-05) for this package's own typecheck and build (also covers ui-tokens primitives read from source); apps get the
// same shape from vite/client.
declare module '*.module.css' {
  const classes: { readonly [name: string]: string };
  export default classes;
}
