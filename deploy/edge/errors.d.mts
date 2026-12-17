export class EdgeConfigError extends Error {
  readonly code: string;
  readonly detail: string;
  constructor(code: string, detail: string);
}
