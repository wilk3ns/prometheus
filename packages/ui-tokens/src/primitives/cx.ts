/** Joins CSS Module class names, skipping the falsy ones. */
export const cx = (...parts: readonly (string | false | null | undefined)[]): string =>
  parts.filter((part): part is string => typeof part === 'string' && part !== '').join(' ');
