/**
 * Manual smoke test: a prior plan artifact that shares no file paths, class names, or error
 * patterns with the current source content but shares topic vocabulary is matched by the topic
 * channel and rendered as a "Similar problem:" line in the real plan-stage prompt
 *
 * Run (after `yarn build`): nr test:manual plan-correlation-topic-match-injected.smoke
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan <source.md> --silent` with
 * the plan stage on the claude CLI backend and a temp git repo. A prior plan artifact is seeded
 * under `~/.wf/repo/jira/` describing the same kind of problem (evidence budget truncation
 * stalling a continuation) in unrelated files. A fake `claude` records the plan turn's stdin
 * prompt and returns a minimal valid plan.
 *
 * Verify:
 *   1. The plan command exits 0.
 *   2. The plan-turn prompt contains "Prior plan correlation (repo):".
 *   3. It contains a match line for the seeded plan's summary with an "(overlap: 0.XX" score.
 *   4. It contains a "Similar problem:" line listing the shared topic words.
 *   5. The match line has no empty "shared: )" clause.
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

const SOURCE_CONTENT
  = 'Continuation stall: evidence budget truncation drops findings during long sessions.';
const PRIOR_PLAN_SUMMARY = 'Fix evidence budget truncation continuation stall';

const priorPlan = {
  action: 'fix',
  summary: PRIOR_PLAN_SUMMARY,
  steps: [{ description: 'Cap evidence budget so truncation never stalls continuation' }],
  estimatedComplexity: 'low',
  affectedFiles: ['src/other/thing.ts'],
  risks: [],
};

const verifyTopicMatchInjected = (prompt: string): void => {
  assert('prompt contains the Prior plan correlation header', prompt.includes('Prior plan correlation (repo):'),
    prompt.slice(0, 400));
  assert('prompt contains the matched plan summary with an overlap score',
    new RegExp(`${PRIOR_PLAN_SUMMARY} \\(overlap: \\d+\\.\\d+`).test(prompt), prompt.slice(0, 400));
  assert('prompt contains a Similar problem line', prompt.includes('Similar problem: '), prompt.slice(0, 400));
  assert('Similar problem line lists a shared topic word',
    /Similar problem: .*\b(?:evidence|truncation|continuation)\b/.test(prompt));
  assert('match line has no empty shared clause', !prompt.includes('shared: )'));
};

const runScenario = (harness: ReturnType<typeof setupPlanHarness>): void => {
  seedPlanArtifact({
    artifactDir: path.join(harness.homeDir, '.wf', 'repo', 'jira'),
    sourceName: 'STALL-1',
    action: 'fix',
    plan: priorPlan,
  });

  const result = runPlan(harness);
  assert('plan command exits 0', result.exitCode === 0, result.output.slice(0, 800));
  verifyTopicMatchInjected(readPlanPrompt(harness, 1));
};

const main = async (): Promise<void> => {
  console.log('\n plan correlation: topic-matched plan injected as Similar problem\n');
  const harness = setupPlanHarness('wf-plan-correlation-topic-', plan, { 'source.md': SOURCE_CONTENT });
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
