/**
 * Manual Test: prior plan paths carrying another worktree's or the main repo's folder name still load snippets
 *
 * Run (after `yarn build`): nr test:manual prior-plan-foreign-worktree-prefix.smoke
 *
 * Scenarios (worktree repo-feature cut from repo and sitting beside it in WF_REPOS_DIR, claude CLI stub,
 * `node dist/main.js issue --action fix --custom-plan source.md --no-branch --to plan`, no -r):
 *   A. prior plan paths `repo/src/a.ts` and `repo-other-feature/src/b.ts`, both files exist in the worktree
 *   B. control: prior plan path `repo-other-feature/src/missing.ts`, no such file
 *
 * Verify:
 *   A1. exit 0 and the output has "Correlated prior plans (repo-feature):"
 *   A2. the output has no "unreadable source paths:" line
 *   A3. the plan-turn prompt contains the content of src/a.ts and src/b.ts
 *   B1. the output lists exactly `repo-other-feature/src/missing.ts` under "unreadable source paths:"
 *
 * Wire up: support/plan-suffix-scenario.ts on top of the plan CLI harness. Requires `yarn build`.
 * Teardown: the worktree is removed, then the harness temp root.
 */
import { readPlanPrompt } from './support/plan-cli-harness';
import { runSuffixScenario, WORKTREE_NAME, type SuffixRun } from './support/plan-suffix-scenario';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  (condition ? pass(label) : fail(label, detail));

const A_MARKER = 'FOREIGN_PREFIX_A_MARKER';
const B_MARKER = 'FOREIGN_PREFIX_B_MARKER';

const checkLoadedScenario = ({ exitCode, output, harness }: SuffixRun): void => {
  const tail = output.slice(-1500);
  const prompt = readPlanPrompt(harness, 1);
  assert('A1: exits 0 with the correlation header',
    exitCode === 0 && output.includes(`Correlated prior plans (${WORKTREE_NAME}):`), tail);
  assert('A2: no unreadable source paths line', !output.includes('unreadable source paths:'), tail);
  assert('A3: prompt contains the src/a.ts snippet', prompt.includes(A_MARKER));
  assert('A3: prompt contains the src/b.ts snippet', prompt.includes(B_MARKER));
};

const checkControlScenario = ({ output }: SuffixRun): void => {
  const unreadableLine = output.split('\n').find(line => line.includes('unreadable source paths:'));
  assert('B1: lists exactly the missing path as unreadable',
    unreadableLine?.trim() === 'unreadable source paths: repo-other-feature/src/missing.ts', unreadableLine);
};

const main = (): void => {
  console.log('\n prior plan: foreign worktree prefix\n');
  runSuffixScenario({
    worktreeFiles: { 'src/a.ts': `export const a = '${A_MARKER}';\n`, 'src/b.ts': `export const b = '${B_MARKER}';\n` },
    priorPlanPaths: ['repo/src/a.ts', 'repo-other-feature/src/b.ts'],
  }, checkLoadedScenario);
  runSuffixScenario({ worktreeFiles: {}, priorPlanPaths: ['repo-other-feature/src/missing.ts'] }, checkControlScenario);
  summarise(counts);
};

main();
