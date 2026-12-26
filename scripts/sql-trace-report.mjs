/**
 * The judgement of one vitest JSON report for `trace:check` (R1 early read M-17): vitest's exit status alone calls a skipped integration test green, so the guard reads the report. Pure, so it has its own
 * failing controls. A run is acceptable only when every expected file ran, no test in it is skipped, todo or failed, and at least one test passed.
 */
const normalise = (path) => path.replace(/\\/g, '/');

/** @returns {string[]} the problems, empty when the report is acceptable */
export function reportProblems(report, expectedFiles) {
  const problems = [];
  const results = Array.isArray(report?.testResults) ? report.testResults : [];
  for (const file of expectedFiles)
    if (!results.some((r) => normalise(String(r.name)).endsWith(`/${file}`)))
      problems.push(`${file}: the report has no result for it (the file did not run)`);
  let passed = 0;
  for (const result of results)
    for (const test of Array.isArray(result.assertionResults) ? result.assertionResults : []) {
      if (test.status === 'passed') passed += 1;
      else
        problems.push(
          `${normalise(String(result.name)).split('/').slice(-1)[0]}: "${String(test.fullName)}" is ${String(test.status)}, not passed`,
        );
    }
  if (passed === 0) problems.push('no test passed (an empty run proves nothing)');
  return problems;
}

/** `prometheus_<name>_it` and never the shared integration database: the databases `trace:check --database` may reset. */
export function scratchDatabaseProblem(name) {
  if (name === 'prometheus_it')
    return 'prometheus_it is the shared integration database: name a scratch database such as prometheus_trace_it';
  if (!/^prometheus_[a-z0-9]+(?:_[a-z0-9]+)*_it$/.test(name))
    return `${name} is not a scratch database name (prometheus_<name>_it, lower case letters, digits and underscores)`;
  return undefined;
}
