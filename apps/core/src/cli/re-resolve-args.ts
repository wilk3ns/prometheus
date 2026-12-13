import { parseArgs } from 'node:util';
import { APPLICATION_NOTE_CODES, type ApplicationNoteCode } from '@prometheus/contracts';

/** Parsed `ops:re-resolve` command line (pure). */
export interface ReResolveCommand {
  readonly applicationId: string;
  readonly note: ApplicationNoteCode;
}

export class ReResolveUsageError extends Error {
  override readonly name = 'ReResolveUsageError';
}

const USAGE = [
  'usage (run as migrator_local; SET ROLE migrator is taken by the tool):',
  `  ops:re-resolve --application <uuid> --note ${APPLICATION_NOTE_CODES.join('|')}`,
].join('\n');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseReResolveArgs(argv: readonly string[]): ReResolveCommand {
  let values;
  try {
    values = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: { application: { type: 'string' }, note: { type: 'string' } },
    }).values;
  } catch {
    throw new ReResolveUsageError(USAGE);
  }
  const note = APPLICATION_NOTE_CODES.find((c) => c === values.note);
  if (values.application === undefined || !UUID.test(values.application) || note === undefined)
    throw new ReResolveUsageError(USAGE);
  return { applicationId: values.application, note };
}
