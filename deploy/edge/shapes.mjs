/** A lower-case registrable domain with at least two labels (the same shape `@prometheus/runtime-config` accepts for `domain`). */
export const DOMAIN_SHAPE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
