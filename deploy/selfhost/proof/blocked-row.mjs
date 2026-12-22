// The judgement of one "the curator cannot reach X" row of the smoke (T8 P6-7). It has three answers, not two: a target that the control (the same networks WITHOUT the rules) cannot reach either shows nothing
// about the rules, on whichever engine the smoke runs, so it is a declared SKIP: never a pass and never a failure.

/**
 * @param {string} inside what the probe in the curator's namespace said (`connected`, `timeout`, `ENOTFOUND`, ...)
 * @param {string} control what the same probe said without the rules
 * @returns {'PASS' | 'SKIP' | 'FAIL'} the rules DROP, so a proven block is a `timeout`; a connection from inside fails whatever the control says
 */
export function judgeBlocked(inside, control) {
  if (inside === 'connected') return 'FAIL';
  if (control !== 'connected') return 'SKIP';
  return inside === 'timeout' ? 'PASS' : 'FAIL';
}
