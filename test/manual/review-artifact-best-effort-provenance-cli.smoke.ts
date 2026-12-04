/**
 * Manual smoke test: a CLI-backed review artifact keeps the provenance the trace reported
 *
 * Run (after `yarn build`): nr test:manual review-artifact-best-effort-provenance-cli.smoke
 *
 * Scenario: a user runs `wf issue --to review` with the cli backend. A fake `claude` replays a review whose trace
 * is best-effort (then evidence-based), and the user reads the saved review artifact under ~/.wf/<repo>/.
 *
 * Verifies:
 *   1. The command exits 0 for a best-effort trace and the artifact says Provenance: best-effort
 *   2. That artifact does not say Provenance: evidence-based
 *   3. For an evidence-based trace the artifact says Provenance: evidence-based
 *
 * Wire up: support/commit-stage-cli-harness.ts (temp repo, fake `claude` on PATH, isolated HOME, AI stub).
 * Teardown: the scenario temp root and stub server are removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  cleanupCommitScenario, createCommitScenario, GENERATED_SUBJECT, runIssueAsync, setAgentReview,
  startCommitStub, stopCommitStub, type CommitStub,
} from './support/commit-stage-cli-harness';
import { distMainPath } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const PLAN_NAME = '2026-11-12-proj-4220-provenance';

const traceReview = (traceProvenance: string): Record<string, unknown> => ({
  summary: 'Smoke review',
  issues: [],
  suggestions: [],
  approved: true,
  traceProvenance,
  callStack: [{ frame: 'implementedHelper()' }],
  stateTransition: { from: 'before', to: 'after', steps: [{ frame: 'implementedHelper()' }] },
});

type ScenarioResult = { exitCode: number | null; artifact: string };

async function runScenario(stub: CommitStub, traceProvenance: string): Promise<ScenarioResult> {
  const scenario = createCommitScenario('wf-provenance-', PLAN_NAME, { estimatedComplexity: 'medium' });
  try {
    setAgentReview(scenario, traceReview(traceProvenance), 'export const implementedHelper = () => 1;\n');
    const result = await runIssueAsync(scenario, stub.baseUrl, { to: 'review' });
    const dir = path.join(scenario.harness.homeDir, '.wf', path.basename(scenario.harness.repoDir));
    const name = fs.existsSync(dir) ? fs.readdirSync(dir).find(file => file.endsWith('-review.md')) : undefined;
    return { exitCode: result.exitCode, artifact: name ? fs.readFileSync(path.join(dir, name), 'utf-8') : result.output };
  } finally {
    cleanupCommitScenario(scenario);
  }
}

function verifyBestEffort({ exitCode, artifact }: ScenarioResult): void {
  assert('best-effort review exits 0', exitCode === 0, String(exitCode));
  assert('artifact says Provenance: best-effort', artifact.includes('Provenance: best-effort'), artifact.slice(-600));
  assert('artifact does not say Provenance: evidence-based', !artifact.includes('Provenance: evidence-based'));
}

function verifyEvidenceBased({ artifact }: ScenarioResult): void {
  assert('artifact says Provenance: evidence-based', artifact.includes('Provenance: evidence-based'),
    artifact.slice(-600));
}

async function main(): Promise<void> {
  if (!fs.existsSync(distMainPath)) {
    console.error('dist/main.js must exist before running this smoke test. Run `yarn build` first.');
    process.exit(1);
  }
  console.log('\n CLI review artifact provenance\n');
  const stub = await startCommitStub(GENERATED_SUBJECT);
  try {
    verifyBestEffort(await runScenario(stub, 'best-effort'));
    verifyEvidenceBased(await runScenario(stub, 'evidence-based'));
  } finally {
    await stopCommitStub(stub);
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
