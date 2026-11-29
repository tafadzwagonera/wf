/**
 * Manual smoke test: a Jaccard-matched prior plan is reported to the user in the plan command's output
 * while still being injected into the plan-stage prompt.
 *
 * Run (after `yarn build`): nr test:manual plan-correlation-report-printed.smoke
 *
 * Scenarios (both without `--silent`, plan stage on the claude CLI backend, temp repo, prior plan artifact
 * seeded under `~/.wf/repo/jira/` sharing keywords with the source content):
 *   A. `node dist/main.js issue:plan --action fix --custom-plan <source.md>`
 *   B. `node dist/main.js issue --action fix --custom-plan <source.md> --repos repo --no-branch --to plan`
 *
 * Verify, for each scenario:
 *   1. The command exits 0.
 *   2. The output contains "Correlated prior plans (repo):".
 *   3. The output has a line "  - <seeded filename> [fix] overlap 0.XX / 1 (<matched on>)".
 *   4. The plan-turn prompt still contains "Prior plan correlation (repo):".
 *
 * Wire up: support/plan-cli-harness.ts + support/plan-artifact-seed.ts. Requires `yarn build`.
 * Teardown: the harness temp root is removed.
 */
import * as path from 'node:path';
import {
  cleanupPlanHarness, readPlanPrompt, runPlanCli, runWfCli, setupPlanHarness, type PlanHarness, type PlanRunResult,
} from './support/plan-cli-harness';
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

const SOURCE_CONTENT
  = 'Fix AuthService: session token validation fails in src/auth/middleware.ts, surfacing ECONNREFUSED under load.';

const priorPlan = {
  action: 'fix',
  summary: 'Fix AuthService session handling',
  steps: [{ description: 'Patch src/auth/middleware.ts token refresh' }],
  estimatedComplexity: 'medium',
  affectedFiles: ['src/auth/middleware.ts'],
  risks: [{ description: 'ECONNREFUSED on session timeout', severity: 'medium' }],
};

const escapeRegExp = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

const buildReportLinePattern = (filename: string): RegExp => new RegExp(
  String.raw`^\s+- ${escapeRegExp(filename)} \[fix\] overlap \d\.\d{2} \/ 1 `
  + String.raw`\((?:file paths and symbols|problem wording|file paths, symbols and problem wording)\)$`,
  'm'
);

type Scenario = { name: string; run: (harness: PlanHarness) => PlanRunResult };

const customPlanArgs = (harness: PlanHarness): string[] =>
  ['--action', 'fix', '--custom-plan', path.join(harness.repoDir, 'source.md')];

const scenarios: Scenario[] = [
  { name: 'issue:plan', run: harness => runPlanCli(harness, customPlanArgs(harness)) },
  {
    name: 'issue --to plan',
    run: harness =>
      runWfCli(harness, ['issue', ...customPlanArgs(harness), '--repos', 'repo', '--no-branch', '--to', 'plan']),
  },
];

const seedPriorPlan = (harness: PlanHarness): string => seedPlanArtifact({
  artifactDir: path.join(harness.homeDir, '.wf', 'repo', 'jira'),
  sourceName: 'AUTH-1',
  action: 'fix',
  plan: priorPlan,
}).artifactPath;

const runScenario = (harness: PlanHarness, scenario: Scenario): void => {
  const seededPath = seedPriorPlan(harness);
  const result = scenario.run(harness);
  const tail = result.output.slice(-1200);
  assert(`${scenario.name}: command exits 0`, result.exitCode === 0, tail);
  assert(`${scenario.name}: output contains the correlation header`,
    result.output.includes('Correlated prior plans (repo):'), tail);
  assert(`${scenario.name}: output contains a scored report line for the seeded plan`,
    buildReportLinePattern(path.basename(seededPath)).test(result.output), tail);
  assert(`${scenario.name}: prompt still contains the Prior plan correlation header`,
    readPlanPrompt(harness, 1).includes('Prior plan correlation (repo):'));
};

const main = async (): Promise<void> => {
  console.log('\n plan correlation: report printed to the user\n');
  for (const scenario of scenarios) {
    const harness = setupPlanHarness('wf-plan-correlation-report-', plan, { 'source.md': SOURCE_CONTENT });
    try {
      runScenario(harness, scenario);
    } finally {
      cleanupPlanHarness(harness);
    }
  }
  summarise(counts);
};

main().catch(err => {
  console.error(err);
  process.exit(1);
});
