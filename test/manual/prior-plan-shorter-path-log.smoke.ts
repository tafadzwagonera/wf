/**
 * Manual Test: a shortened-path match is recorded in the wf log; an exact match is not
 *
 * Run (after `yarn build`): nr test:manual prior-plan-shorter-path-log.smoke
 *
 * Scenario (worktree repo-feature with src/a.ts and src/b.ts; claude CLI stub;
 * `node dist/main.js issue --action fix --custom-plan source.md --no-branch --to plan`): the prior plan lists
 * `repo/src/a.ts` (needs shortening) and `src/b.ts` (matches as written).
 *
 * Verify:
 *   1. exit 0
 *   2. the wf log has one "prior-plans.snippet.resolved-shorter-path" line with original=repo/src/a.ts and
 *      resolved=src/a.ts
 *   3. no such line mentions src/b.ts
 *
 * Wire up: support/plan-suffix-scenario.ts; the log lands in the harness HOME/.wf/logs. Requires `yarn build`.
 * Teardown: the worktree is removed, then the harness temp root.
 */
import { runSuffixScenario, type SuffixRun } from './support/plan-suffix-scenario';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  (condition ? pass(label) : fail(label, detail));

const RESOLVED_LINE = 'prior-plans.snippet.resolved-shorter-path';

const check = ({ exitCode, output, logText }: SuffixRun): void => {
  const resolvedLines = logText.split('\n').filter(line => line.includes(RESOLVED_LINE));
  assert('1: exits 0', exitCode === 0, output.slice(-1500));
  assert('2: one resolved-shorter-path line', resolvedLines.length === 1, resolvedLines.join('\n'));
  assert('2: it names original and resolved paths',
    Boolean(resolvedLines[0]?.includes('original=repo/src/a.ts resolved=src/a.ts')), resolvedLines[0]);
  assert('3: no line mentions src/b.ts', !resolvedLines.some(line => line.includes('src/b.ts')));
};

const main = (): void => {
  console.log('\n prior plan: shorter-path log line\n');
  runSuffixScenario({
    worktreeFiles: { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n' },
    priorPlanPaths: ['repo/src/a.ts', 'src/b.ts'],
  }, check);
  summarise(counts);
};

main();
