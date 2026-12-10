/**
 * Manual smoke test: issue:plan does not flag a wrong-suffix test file that already exists in the repo
 *
 * Run (after `yarn build`): nr test:manual plan-test-file-suffix-found-file.smoke
 *
 * Scenario: a target repo detects `*.spec.ts` but keeps one old `src/legacy.test.ts`. A user runs
 * `node dist/main.js issue:plan --action fix --custom-plan source.md --silent` with a fake `claude` that returns a
 * plan whose step edits `repo/src/legacy.test.ts`. Whether `[test-file-suffix]` appears depends on the file's
 * affectedFiles entry.
 *
 * Config under test:
 *   stages: { plan: { provider: 'anthropic', backend: 'cli' } }
 *   repo: package.json + 4 `*.spec.ts` files + `src/legacy.test.ts` (fileSuffix detects as '.spec')
 *
 * Verify:
 *   1. The planner prompt shows the detected `*.spec.ts` suffix, so the rule is active.
 *   2. affectedFiles entry with status 'found': no `[test-file-suffix]` violation.
 *   3. affectedFiles entry with status 'to-create': violation naming the `*.spec.*` suffix.
 *   4. Plain string affectedFiles entry: violation.
 *   5. Found entry, but the step names a `*.test.ts` glob: violation.
 *   6. Every variant exits 0, because the rule is advisory.
 *
 * Wire up: support/plan-cli-harness.ts (temp repo, fake `claude` on PATH, isolated HOME); requires `yarn build`.
 * Teardown: each variant's temp root (repo, bin, home, prompts) is removed.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import {
  cleanupPlanHarness, distMainPath, readPlanPrompt, runPlan, setupPlanHarness,
  type PlanHarness, type PlanRunResult,
} from './support/plan-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const RULE_TAG = '[test-file-suffix]';
const SUFFIX_MESSAGE = 'Snippets must use the detected *.spec.* suffix';
const LEGACY_PATH = 'repo/src/legacy.test.ts';
const editStep = `Edit ${LEGACY_PATH} to cover the empty-input path.`;
const globStep = 'Never add *.test.ts files to repo/src.';

const specBody = "describe('unit', () => { it('works', () => { expect(1).toBe(1); }); });\n";
const files = {
  'package.json': JSON.stringify({ name: 'repo', devDependencies: { jest: '^30.0.0' } }),
  'src/legacy.ts': 'export {};\n',
  'src/a.spec.ts': specBody,
  'src/b.spec.ts': specBody,
  'src/c.spec.ts': specBody,
  'src/d.spec.ts': specBody,
  'src/legacy.test.ts': specBody,
};

const buildPlan = (step: string, affectedFiles: unknown[]): Record<string, unknown> => ({
  action: 'fix',
  summary: 'Cover the legacy path',
  steps: [step],
  estimatedComplexity: 'low',
  affectedFiles,
  affectedRepositories: ['repo'],
  risks: [],
});

const withHarness = <T>(plan: Record<string, unknown>, fn: (harness: PlanHarness, result: PlanRunResult) => T): T => {
  const harness = setupPlanHarness('wf-suffix-found-', plan, files);
  try {
    return fn(harness, runPlan(harness));
  } finally {
    cleanupPlanHarness(harness);
  }
};

const verifyExempt = (): void => {
  withHarness(buildPlan(editStep, [{ filePath: LEGACY_PATH, status: 'found' }]), (harness, { exitCode, output }) => {
    const prompt = readPlanPrompt(harness, 1);
    assert('planner prompt shows the detected *.spec.ts suffix', prompt.includes('Test file suffix: *.spec.ts'),
      'fileSuffix not detected as .spec');
    assert('found file: no suffix violation', !output.includes(RULE_TAG), output.slice(-800));
    assert('found file: exit 0', exitCode === 0, output.slice(-400));
  });
};

const verifyFlagged = (label: string, plan: Record<string, unknown>): void => {
  withHarness(plan, (_harness, { exitCode, output }) => {
    assert(`${label}: suffix violation reported`, output.includes(RULE_TAG) && output.includes(SUFFIX_MESSAGE),
      output.slice(-800));
    assert(`${label}: exit 0`, exitCode === 0, output.slice(-400));
  });
};

const verifySuffixGate = (): void => {
  verifyExempt();
  verifyFlagged('to-create file', buildPlan(editStep, [{ filePath: LEGACY_PATH, status: 'to-create' }]));
  verifyFlagged('plain string entry', buildPlan(editStep, [LEGACY_PATH]));
  verifyFlagged('glob beside a found file', buildPlan(globStep, [{ filePath: LEGACY_PATH, status: 'found' }]));
  summarise(counts);
};

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

function main(): void {
  console.log(colors.bold(colors.cyan('\n  Test file suffix found-file exemption — smoke test\n')));
  const run = fs.existsSync(distMainPath) ? verifySuffixGate : failMissingDist;
  run();
}

main();
