/**
 * Manual smoke test: `stages.implement.delegation: 'code'` pre-checks the plan's assumptions before the first phase
 *
 * Run: nr test:manual implement-assumption-precheck.smoke
 *
 * Scenario: `issue:implement` on the claude CLI backend with a one-step plan whose risks hold an unverified
 * assumption. The fake claude answers the identify prompt with one claim for step 1, answers the investigator brief
 * with a refuted report citing src/a.ts:1, and edits src/a.ts when it implements.
 *
 * Config under test:
 *   stages: { implement: { provider: 'anthropic', backend: 'cli', delegation: 'code' } }
 *
 * Verify:
 *   1. The wf log records `implement.precheck.refuted step=1`.
 *   2. The implementer prompt carries the "Assumption pre-check" section with the refuted report.
 *   3. The persisted implement-verification run file carries a plan problem for step 1 citing src/a.ts:1.
 *
 * Wire up: temp git repo plus fake `claude` on PATH (support/implement-cli-harness.ts); requires `yarn build`.
 * Teardown: the temp root is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import {
  cleanupHarness, countSpawns, distMainPath, readPrompt, readWfLogs, runImplement, setupImplementHarness,
  type ImplementHarness, type RunResult,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';
import { restoreEnv, withEnv } from '../../src/common/testing/env';

const { counts, pass, fail } = createReporter();

const RISK = 'Unverified assumption: helper foo exists in src/a.ts';

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

type PlanProblemRecord = { step: number; reason: string; instead: string };

const readPlanProblems = (harness: ImplementHarness): PlanProblemRecord[] => {
  const dir = path.join(harness.homeDir, '.wf', 'state', 'implement-verification', path.basename(harness.repoDir));
  if (!fs.existsSync(dir)) return [];
  const [newest] = fs.readdirSync(dir)
    .filter(name => name.endsWith('.json'))
    .map(name => ({ filePath: path.join(dir, name), mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return newest ? JSON.parse(fs.readFileSync(newest.filePath, 'utf-8')).run?.planProblems ?? [] : [];
};

const findImplementerPrompt = (harness: ImplementHarness): string =>
  Array.from({ length: countSpawns(harness) }, (_, index) => readPrompt(harness, index + 1))
    .find(prompt => prompt.includes('Assumption pre-check')) ?? '';

const assertPrecheckOutcome = (harness: ImplementHarness, { exitCode, output }: RunResult): void => {
  const logs = readWfLogs(harness);
  const problems = readPlanProblems(harness);
  assert('compiled issue:implement exits successfully', exitCode === 0, output.slice(-800));
  assert('log records the refuted claim for step 1', logs.includes('implement.precheck.refuted step=1'), logs.slice(-800));
  assert('implementer prompt carries the assumption pre-check section', findImplementerPrompt(harness).includes('refuted'));
  assert(
    'plan problem for step 1 cites src/a.ts:1',
    problems.some(problem => problem.step === 1 && problem.reason.includes('src/a.ts:1')),
    JSON.stringify(problems),
  );
};

const verifyPrecheck = (): void => {
  const harness = setupImplementHarness('wf-assumption-precheck-', 'assumptionPrecheck', ['src/a.ts'], {
    delegation: 'code',
    risks: [RISK],
    stepVerification: { enabled: false },
  });
  try {
    assertPrecheckOutcome(harness, runImplement(harness));
  } finally {
    cleanupHarness(harness);
  }
};

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Implement assumption pre-check — live smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  withEnv({ ANTHROPIC_API_KEY: undefined });
  try {
    verifyPrecheck();
  } finally {
    restoreEnv();
  }
  summarise(counts);
};

main();
