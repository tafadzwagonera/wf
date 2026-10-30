/**
 * Manual smoke test: a prior plan sharing only 2 topic words is excluded even though its topic
 * ratio passes the threshold
 *
 * Run (after `yarn build`): nr test:manual plan-correlation-topic-floor-excluded.smoke
 *
 * Scenario: same CLI surface as plan-correlation-topic-match-injected. The source has exactly two
 * topic words ("continuation stall") and the seeded plan contains only those two, so topic Jaccard is
 * 1.0 (>= 0.15) but the shared count (2) is below the floor of 3. No class, path, or error pattern is
 * shared.
 *
 * Verify:
 *   1. The plan command exits 0.
 *   2. The prompt contains "Related prior plans (repo):" (the artifact was discovered).
 *   3. The prompt does NOT contain "Prior plan correlation (repo):".
 *   4. The prompt does NOT contain "Similar problem:".
 *
 * Wire up: support/plan-cli-harness.ts + support/plan-artifact-seed.ts. Requires `yarn build`.
 * Teardown: the harness temp root is removed.
 */
import * as path from 'node:path';
import { cleanupPlanHarness, readPlanPrompt, runPlan, setupPlanHarness } from './support/plan-cli-harness';
import { seedPlanArtifact } from './support/plan-artifact-seed';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  (condition ? pass(label) : fail(label, detail));

const plan = {
  action: 'fix',
  summary: 'Smoke plan',
  steps: ['Add a note to repo/src/a.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/a.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

const SOURCE_CONTENT = 'continuation stall';

const priorPlan = {
  action: 'fix',
  summary: 'continuation stall',
  steps: [{ description: 'continuation stall' }],
  estimatedComplexity: 'low',
  affectedFiles: ['src/q.ts'],
  risks: [],
};

const verifyFloorExcluded = (prompt: string): void => {
  assert('prompt contains the Related prior plans header', prompt.includes('Related prior plans (repo):'),
    prompt.slice(0, 600));
  assert('prompt omits the Prior plan correlation header', !prompt.includes('Prior plan correlation (repo):'),
    prompt.slice(0, 600));
  assert('prompt omits Similar problem', !prompt.includes('Similar problem:'));
};

const runScenario = (harness: ReturnType<typeof setupPlanHarness>): void => {
  seedPlanArtifact({
    artifactDir: path.join(harness.homeDir, '.wf', 'repo', 'jira'),
    sourceName: 'STALL-2',
    action: 'fix',
    plan: priorPlan,
  });

  const result = runPlan(harness);
  assert('plan command exits 0', result.exitCode === 0, result.output.slice(0, 800));
  verifyFloorExcluded(readPlanPrompt(harness, 1));
};

const main = async (): Promise<void> => {
  console.log('\n plan correlation: topic overlap below the shared-token floor excluded\n');
  const harness = setupPlanHarness('wf-plan-correlation-floor-', plan, { 'source.md': SOURCE_CONTENT });
  try {
    runScenario(harness);
  } finally {
    cleanupPlanHarness(harness);
  }
  summarise(counts);
};

main().catch(err => {
  console.error(err);
  process.exit(1);
});
