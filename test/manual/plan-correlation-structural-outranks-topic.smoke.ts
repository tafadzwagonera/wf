/**
 * Manual smoke test: a structural prior-plan match is listed before a higher-scoring topic-only
 * match in the real plan prompt
 *
 * Run (after `yarn build`): nr test:manual plan-correlation-structural-outranks-topic.smoke
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan <source.md> --silent` with two
 * prior plans seeded under `~/.wf/repo/jira/`. The structural plan shares the `PricingService` class
 * (structural Jaccard 0.33) and no topic words. The topic plan shares no class or path but shares four
 * topic words (topic Jaccard 0.67), so it scores higher yet must still be listed second.
 *
 * Verify:
 *   1. The plan command exits 0.
 *   2. The plan-turn prompt contains "Prior plan correlation (repo):".
 *   3. The structural plan's match line appears before the topic plan's match line.
 *   4. The structural plan's line contains "shared: PricingService".
 *   5. The topic plan's line has no "shared:" clause and is followed by a "Similar problem:" line.
 *
 * Wire up: support/plan-cli-harness.ts + support/plan-artifact-seed.ts (seeded twice). Requires `yarn build`.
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

const SOURCE_CONTENT = 'PricingService continuation stall evidence truncation';
const STRUCTURAL_SUMMARY = 'Patch PricingService rates';
const TOPIC_SUMMARY = 'evidence truncation continuation stall';

const structuralPlan = {
  action: 'fix',
  summary: STRUCTURAL_SUMMARY,
  steps: [{ description: 'Patch PricingService rates and tax' }],
  estimatedComplexity: 'low',
  affectedFiles: ['src/billing/rates.ts', 'src/billing/tax.ts'],
  risks: [],
};

const topicPlan = {
  action: 'fix',
  summary: TOPIC_SUMMARY,
  steps: [{ description: 'Bound evidence truncation continuation stall' }],
  estimatedComplexity: 'low',
  affectedFiles: ['src/q.ts'],
  risks: [],
};

const matchLineIndex = (prompt: string, summary: string): number => prompt.indexOf(`] ${summary} (overlap:`);

const verifyOrdering = (prompt: string): void => {
  assert('prompt contains the Prior plan correlation header', prompt.includes('Prior plan correlation (repo):'),
    prompt.slice(0, 600));
  const structuralIndex = matchLineIndex(prompt, STRUCTURAL_SUMMARY);
  const topicIndex = matchLineIndex(prompt, TOPIC_SUMMARY);
  assert('both plans have a match line', structuralIndex >= 0 && topicIndex >= 0, prompt.slice(0, 800));
  assert('structural match is listed before the topic-only match', structuralIndex >= 0 && structuralIndex < topicIndex);
  assert('structural line lists the shared class',
    /Patch PricingService rates \(overlap: \d+\.\d+, shared: [^)]*PricingService/.test(prompt));
  assert('topic line has no shared clause', new RegExp(`${TOPIC_SUMMARY} \\(overlap: \\d+\\.\\d+\\)`).test(prompt));
  assert('topic line is followed by Similar problem',
    new RegExp(`${TOPIC_SUMMARY} \\(overlap: [^\\n]*\\n  Similar problem: `).test(prompt));
};

const runScenario = (harness: ReturnType<typeof setupPlanHarness>): void => {
  const artifactDir = path.join(harness.homeDir, '.wf', 'repo', 'jira');
  seedPlanArtifact({ artifactDir, sourceName: 'PRICE-1', action: 'fix', plan: structuralPlan });
  seedPlanArtifact({ artifactDir, sourceName: 'STALL-1', action: 'fix', plan: topicPlan });

  const result = runPlan(harness);
  assert('plan command exits 0', result.exitCode === 0, result.output.slice(0, 800));
  verifyOrdering(readPlanPrompt(harness, 1));
};

const main = async (): Promise<void> => {
  console.log('\n plan correlation: structural match outranks topic-only match\n');
  const harness = setupPlanHarness('wf-plan-correlation-rank-', plan, { 'source.md': SOURCE_CONTENT });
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
