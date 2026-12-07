/**
 * Manual smoke test: the second review resolution round hands the plan agent the round 1 plan, the round 1
 * implement diff and the issues the review found again.
 *
 * Run (after `yarn build`): nr test:manual review-resolution-plan-history.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --from plan --to review
 * --no-branch` driven through a PTY with a fake `claude` that records every spawn's prompt. The review reports the
 * same error twice, "Resolve all the issues" is selected both times, and the third review is clean. TMPDIR points at a
 * temp dir so the saved diffs can be found while the command runs.
 *
 * Verify:
 *   1. The first resolution plan prompt carries no resolution history.
 *   2. The second resolution plan prompt names a `round-1.diff` path under the temp dir.
 *   3. The second resolution plan prompt names the round 1 resolution plan, the second plan created in the run.
 *   4. The second resolution plan prompt lists the repeated issue text.
 *   5. No `wf-review-resolution-*` folder remains under the temp dir after exit.
 *   6. The command exits 0.
 *
 * Wire up: support/review-resolution-harness.ts (temp git repo, fake `claude`, isolated HOME, PTY driver) with
 * `fromStage: 'plan'`. Requires `yarn build`. Teardown: the harness temp root and the TMPDIR dir are removed.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import {
  buildImplementResponse,
  buildResolutionPlanResponse,
  buildReviewResponse,
  cleanupResolutionHarness,
  listSpawnPrompts,
  runIssueInPty,
  setupResolutionHarness,
  type ResolutionHarness,
} from './support/review-resolution-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  (condition ? pass(label) : fail(label, detail));

const repeatedIssue = { severity: 'error', risk: 1, message: 'greet is not friendly enough', file: 'greeter.js', line: 1 };
const HISTORY_MARKER = 'Resolution history';

const steps = [
  { name: 'anchor', waitFor: 'anchor repository', send: 'y\r' },
  { name: 'discuss', waitFor: 'discuss the plan', send: 'n\r' },
  { name: 'implementSession', waitFor: 'Select provider session', send: '\r' },
  { name: 'pull', waitFor: 'Pull latest changes', send: 'n\r' },
  { name: 'reviewSession', waitFor: 'Select provider session', send: '\r' },
  { name: 'resolve', waitFor: 'Resolve all the issues', send: '\r' },
  { name: 'resolveAgain', waitFor: 'Resolve all the issues', send: '\r' },
];

const diffFolderPrefix = 'wf-review-resolution-';
const roundOneDiffPattern = /\S*wf-review-resolution-\S+round-1\.diff/;

const findNamedDiff = (promptText: string): string | undefined => roundOneDiffPattern.exec(promptText)?.[0];

const listDiffFolders = (tmpRoot: string): string[] => fs.readdirSync(tmpRoot)
  .filter(entry => entry.startsWith(diffFolderPrefix));

const setupHarness = () => setupResolutionHarness('wf-review-plan-history-', {
  review: [buildReviewResponse([repeatedIssue]), buildReviewResponse([repeatedIssue]), buildReviewResponse([])],
  plan: [buildResolutionPlanResponse(), buildResolutionPlanResponse(), buildResolutionPlanResponse()],
  implement: [buildImplementResponse(), buildImplementResponse(), buildImplementResponse()],
}, { fromStage: 'plan' });

const previousPlanPathPattern = /Previous plan: (\S+)/;

const listPlanArtifactsOldestFirst = (artifactDir: string): string[] => fs.readdirSync(artifactDir)
  .filter(name => name.endsWith('-fix-plan.json'))
  .map(name => path.join(artifactDir, name))
  .sort((a, b) => fs.statSync(a).birthtimeMs - fs.statSync(b).birthtimeMs);

const isRoundOnePlanArtifact = (previousPlanPath: string | undefined, harness: ResolutionHarness): boolean =>
  previousPlanPath !== undefined && listPlanArtifactsOldestFirst(harness.artifactDir)[1] === previousPlanPath;

const assertSecondPlanHistory = (secondText: string, tmpRoot: string, harness: ResolutionHarness): void => {
  const namedDiff = findNamedDiff(secondText);
  const tail = secondText.slice(-1500);
  const previousPlanPath = previousPlanPathPattern.exec(secondText)?.[1];
  assert('second resolution plan names the round 1 diff under the temp dir',
    namedDiff?.startsWith(tmpRoot) ?? false, namedDiff ?? tail);
  assert('second resolution plan names the round 1 plan artifact', isRoundOnePlanArtifact(previousPlanPath, harness),
    previousPlanPath ?? tail);
  assert('second resolution plan lists the repeated issue', secondText.includes(repeatedIssue.message), tail);
};

const runScenario = (harness: ReturnType<typeof setupHarness>, tmpRoot: string): void => {
  const result = runIssueInPty(harness, steps);
  assert('command exits 0', result.exitCode === 0,
    `exit ${result.exitCode} ${result.failure ?? ''}\n${result.output.slice(-1500)}`);
  const [, firstResolutionPlan, secondResolutionPlan] = listSpawnPrompts(harness).filter(prompt => prompt.role === 'plan');
  assert('first resolution plan has no history', !(firstResolutionPlan?.text.includes(HISTORY_MARKER) ?? true));
  const secondText = secondResolutionPlan?.text ?? '';
  assertSecondPlanHistory(secondText, tmpRoot, harness);
  assert('no round diff folder remains after exit', listDiffFolders(tmpRoot).length === 0,
    listDiffFolders(tmpRoot).join(', '));
  const namedDiff = findNamedDiff(secondText);
  assert('the named round 1 diff is gone after exit', namedDiff !== undefined && !fs.existsSync(namedDiff), namedDiff);
};

const main = async (): Promise<void> => {
  console.log('\n review resolution plan history\n');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-plan-history-tmp-'));
  withEnv({ TMPDIR: tmpRoot });
  const harness = setupHarness();
  try {
    runScenario(harness, tmpRoot);
  } finally {
    cleanupResolutionHarness(harness);
    restoreEnv();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  summarise(counts);
};

main().catch(err => {
  console.error(err);
  process.exit(1);
});
