/**
 * Manual smoke test: the Similar problem line lists at most 10 topics and never lists all-digit tokens
 *
 * Run (after `yarn build`): nr test:manual plan-correlation-topic-line-capped-and-digitless.smoke
 *
 * Scenario: same CLI surface as plan-correlation-topic-match-injected. The source and one seeded prior
 * plan share 14 invented topic words plus three all-digit tokens and no class names or paths.
 *
 * Verify:
 *   1. The plan command exits 0.
 *   2. The prompt contains exactly one "Similar problem: " line.
 *   3. That line has exactly 10 comma-separated entries.
 *   4. No entry is all digits.
 *   5. The match line has no "shared:" clause.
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

const TOPIC_WORDS = Array.from({ length: 14 }, (_, i) => `qwrk${String.fromCharCode(97 + i)}x`);
const SHARED_TEXT = `${TOPIC_WORDS.join(' ')} 1405 944 1423`;

const priorPlan = {
  action: 'fix',
  summary: SHARED_TEXT,
  steps: [{ description: SHARED_TEXT }],
  estimatedComplexity: 'low',
  affectedFiles: ['src/q.ts'],
  risks: [],
};

const extractSimilarEntries = (prompt: string): string[] => {
  const match = /^ {2}Similar problem: (.*)$/m.exec(prompt);
  return match ? match[1].split(', ') : [];
};

const verifyTopicLine = (prompt: string): void => {
  const lineCount = prompt.split('\n').filter(line => line.startsWith('  Similar problem: ')).length;
  assert('prompt contains exactly one Similar problem line', lineCount === 1, prompt.slice(0, 800));
  const entries = extractSimilarEntries(prompt);
  assert(`Similar problem line has exactly 10 entries (got ${entries.length})`, entries.length === 10);
  assert('no entry is all digits', entries.every(entry => !/^\d+$/.test(entry)), entries.join(', '));
  assert('match line has no shared clause', !prompt.includes(', shared: '));
};

const runScenario = (harness: ReturnType<typeof setupPlanHarness>): void => {
  seedPlanArtifact({
    artifactDir: path.join(harness.homeDir, '.wf', 'repo', 'jira'),
    sourceName: 'STALL-3',
    action: 'fix',
    plan: priorPlan,
  });

  const result = runPlan(harness);
  assert('plan command exits 0', result.exitCode === 0, result.output.slice(0, 800));
  verifyTopicLine(readPlanPrompt(harness, 1));
};

const main = async (): Promise<void> => {
  console.log('\n plan correlation: Similar problem line capped and digit-free\n');
  const harness = setupPlanHarness('wf-plan-correlation-cap-', plan, { 'source.md': SHARED_TEXT });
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
