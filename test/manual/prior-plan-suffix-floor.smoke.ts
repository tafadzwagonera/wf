/**
 * Manual Test: prior plan paths shorten to two segments at most, except prefix-plus-filename paths
 *
 * Run (after `yarn build`): nr test:manual prior-plan-suffix-floor.smoke
 *
 * Scenario (worktree repo-feature with a root a.ts and src/c.ts but no src/a.ts; claude CLI stub;
 * `node dist/main.js issue --action fix --custom-plan source.md --no-branch --to plan`): the prior plan lists
 * `repo/src/a.ts`, `repo/a.ts` and `repo/src/c.ts`.
 *
 * Verify:
 *   1. exit 0 and "unreadable source paths:" names exactly `repo/src/a.ts`
 *   2. the plan-turn prompt contains the root a.ts snippet and the src/c.ts snippet
 *   3. the root a.ts snippet appears once
 *
 * Wire up: support/plan-suffix-scenario.ts on top of the plan CLI harness. Requires `yarn build`.
 * Teardown: the worktree is removed, then the harness temp root.
 */
import { readPlanPrompt } from './support/plan-cli-harness';
import { runSuffixScenario, type SuffixRun } from './support/plan-suffix-scenario';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  (condition ? pass(label) : fail(label, detail));

const ROOT_A_MARKER = 'SUFFIX_FLOOR_ROOT_A_MARKER';
const C_MARKER = 'SUFFIX_FLOOR_C_MARKER';

const check = ({ exitCode, output, harness }: SuffixRun): void => {
  const tail = output.slice(-1500);
  const prompt = readPlanPrompt(harness, 1);
  const unreadableLine = output.split('\n').find(line => line.includes('unreadable source paths:'));
  assert('1: exits 0', exitCode === 0, tail);
  assert('1: only repo/src/a.ts is unreadable',
    unreadableLine?.trim() === 'unreadable source paths: repo/src/a.ts', unreadableLine);
  assert('2: prompt contains the root a.ts snippet', prompt.includes(ROOT_A_MARKER));
  assert('2: prompt contains the src/c.ts snippet', prompt.includes(C_MARKER));
  assert('3: root a.ts snippet appears once', prompt.split(ROOT_A_MARKER).length === 2);
};

const main = (): void => {
  console.log('\n prior plan: suffix floor\n');
  runSuffixScenario({
    worktreeFiles: { 'a.ts': `export const rootA = '${ROOT_A_MARKER}';\n`, 'src/c.ts': `export const c = '${C_MARKER}';\n` },
    priorPlanPaths: ['repo/src/a.ts', 'repo/a.ts', 'repo/src/c.ts'],
  }, check);
  summarise(counts);
};

main();
