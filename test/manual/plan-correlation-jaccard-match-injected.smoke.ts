/**
 * Manual smoke test: a prior plan artifact with sufficient keyword overlap is Jaccard-matched
 * and its implementation steps, risks, and affected files are injected into the real plan-stage
 * prompt
 *
 * Run (after `yarn build`): nr test:manual plan-correlation-jaccard-match-injected.smoke
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan <source.md> --silent` with
 * the plan stage on the claude CLI backend and a temp git repo. A prior plan artifact is seeded
 * under `~/.wf/repo/jira/` sharing keywords with the current source content. A fake `claude`
 * records the plan turn's stdin prompt and returns a minimal valid plan.
 *
 * Verify:
 *   1. The plan command exits 0.
 *   2. The plan-turn prompt contains "Prior plan correlation (repo):".
 *   3. It contains a match line for the seeded plan's summary with an "(overlap: 0.XX" score.
 *   4. The overlap score is >= 0.20 (the default Jaccard threshold).
 *   5. It lists the shared file-path keyword.
 *   6. It contains "Affected: src/auth/middleware.ts".
 *   7. It contains the seeded risk description.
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

const JACCARD_THRESHOLD = 0.2;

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

const extractOverlapScore = (prompt: string): number | undefined => {
  const match = /\(overlap: (\d+\.\d+)/.exec(prompt);
  return match ? Number(match[1]) : undefined;
};

const verifyCorrelationInjected = (prompt: string): void => {
  assert('prompt contains the Prior plan correlation header', prompt.includes('Prior plan correlation (repo):'),
    prompt.slice(0, 400));
  assert('prompt contains the matched plan summary', prompt.includes('Fix AuthService session handling'));

  const overlapScore = extractOverlapScore(prompt);
  assert('prompt contains a parsable overlap score', overlapScore !== undefined, prompt.slice(0, 400));
  assert(`overlap score (${overlapScore}) is >= ${JACCARD_THRESHOLD}`,
    overlapScore !== undefined && overlapScore >= JACCARD_THRESHOLD);

  assert('prompt lists the shared file-path keyword', prompt.includes('src/auth/middleware.ts'));
  assert('prompt contains the Affected line', prompt.includes('Affected: src/auth/middleware.ts'));
  assert('prompt contains the seeded risk description', prompt.includes('ECONNREFUSED on session timeout'));
};

const runScenario = (harness: ReturnType<typeof setupPlanHarness>): void => {
  seedPlanArtifact({
    artifactDir: path.join(harness.homeDir, '.wf', 'repo', 'jira'),
    sourceName: 'AUTH-1',
    action: 'fix',
    plan: priorPlan,
  });

  const result = runPlan(harness);
  assert('plan command exits 0', result.exitCode === 0, result.output.slice(0, 800));
  verifyCorrelationInjected(readPlanPrompt(harness, 1));
};

const main = async (): Promise<void> => {
  console.log('\n plan correlation: Jaccard-matched plan injected into prompt\n');
  const harness = setupPlanHarness('wf-plan-correlation-match-', plan, { 'source.md': SOURCE_CONTENT });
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
