/**
 * Manual smoke test: a prior plan artifact below the Jaccard threshold is listed as a related
 * prior plan but excluded from the scored "Prior plan correlation" section injected into the
 * prompt
 *
 * Run (after `yarn build`): nr test:manual plan-correlation-below-threshold-excluded.smoke
 *
 * Scenario: same CLI surface as plan-correlation-jaccard-match-injected (`node dist/main.js
 * issue:plan --action fix --custom-plan <source.md> --silent`), but the seeded prior plan
 * artifact shares no file paths, component names, or error-pattern keywords with the current
 * source content, so the intersection is empty and correlatePlans scores it below the default
 * 0.2 Jaccard threshold. This proves the threshold actually gates injection rather than every
 * discovered plan being dumped into the prompt regardless of relevance.
 *
 * Verify:
 *   1. The plan command exits 0.
 *   2. The plan-turn prompt contains "Related prior plans (repo):" (the artifact was discovered).
 *   3. The plan-turn prompt does NOT contain "Prior plan correlation (repo):" (no scored match).
 *   4. The unrelated prior plan's summary does not appear inside any "(overlap: " line.
 *
 * Wire up: support/plan-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME) +
 * support/plan-artifact-seed.ts to seed a prior plan artifact at `<HOME>/.wf/repo/jira/` before
 * the plan command runs. Requires `yarn build`.
 * Teardown: the harness temp root (repo, bin, home, prompts) is removed.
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

const SOURCE_CONTENT = 'Fix AuthService: session token validation fails in src/auth/middleware.ts.';
const UNRELATED_PLAN_SUMMARY = 'Add CSV export to reporting dashboard';

const priorPlan = {
  action: 'feature',
  summary: UNRELATED_PLAN_SUMMARY,
  steps: [{ description: 'Add export button to src/reporting/dashboard.tsx' }],
  estimatedComplexity: 'low',
  affectedFiles: ['src/reporting/dashboard.tsx'],
  risks: [],
};

const verifyCorrelationExcluded = (prompt: string): void => {
  assert('prompt contains the Related prior plans header', prompt.includes('Related prior plans (repo):'),
    prompt.slice(0, 400));
  assert('prompt omits the Prior plan correlation header', !prompt.includes('Prior plan correlation (repo):'),
    prompt.slice(0, 400));

  const overlapLines = prompt.split('\n').filter(line => line.includes('(overlap: '));
  assert('no overlap line mentions the unrelated plan', !overlapLines.some(line => line.includes(UNRELATED_PLAN_SUMMARY)),
    overlapLines.join('\n'));
};

const runScenario = (harness: ReturnType<typeof setupPlanHarness>): void => {
  seedPlanArtifact({
    artifactDir: path.join(harness.homeDir, '.wf', 'repo', 'jira'),
    sourceName: 'REPORT-1',
    action: 'feature',
    plan: priorPlan,
  });

  const result = runPlan(harness);
  assert('plan command exits 0', result.exitCode === 0, result.output.slice(0, 800));
  verifyCorrelationExcluded(readPlanPrompt(harness, 1));
};

const main = async (): Promise<void> => {
  console.log('\n plan correlation: below-threshold plan excluded from correlation section\n');
  const harness = setupPlanHarness('wf-plan-correlation-below-threshold-', plan, { 'source.md': SOURCE_CONTENT });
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
