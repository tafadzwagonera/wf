/**
 * Manual smoke test: issue:implement adds the "check unverified assumptions" instruction only when a plan risk starts
 * with `Unverified assumption:`
 *
 * Run (after `nest build`): nr test:manual implement-unverified-assumption-instruction.smoke
 *
 * Scenario: `node dist/main.js issue:implement <plan>` on the claude CLI backend with a fake `claude` that records its
 * prompt. Run A: the saved plan carries `[high, risk 0.4] Unverified assumption: the vendor API paginates` and
 * `[low, risk 0.2] Shared module touched`. Run B: only the second risk.
 *
 * Verify:
 *   1. Run A exits 0 and its implement prompt lists both risks under `Risks and considerations:`.
 *   2. Run A's prompt contains `were not confirmed during planning; check each against the code`.
 *   3. Run A's prompt contains `confirmed or wrong, with file:line`.
 *   4. Run A's prompt contains the `PLAN-PROBLEM: <step number from the Plan steps list>` format after the risk list.
 *   5. Run B exits 0 and its prompt lists `Shared module touched`.
 *   6. Run B's prompt does not contain `were not confirmed during planning`.
 *
 * Wire up: support/implement-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME).
 * Requires `nest build`.
 * Teardown: the temp roots are removed.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import {
  cleanupHarness, distMainPath, readPrompt, runImplement, setupImplementHarness, type ImplementHarness,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const unverifiedRisk = { description: 'Unverified assumption: the vendor API paginates', severity: 'high', risk: 0.4 };
const plainRisk = { description: 'Shared module touched', severity: 'low', risk: 0.2 };

const seedRisks = (harness: ImplementHarness, risks: Record<string, unknown>[]): void => {
  const plan = JSON.parse(fs.readFileSync(harness.planPath, 'utf-8'));
  fs.writeFileSync(harness.planPath, JSON.stringify({ ...plan, risks }), 'utf-8');
};

const runWithRisks = (prefix: string, risks: Record<string, unknown>[]) => {
  const harness = setupImplementHarness(prefix, 'noop', ['src/a.ts']);
  seedRisks(harness, risks);
  const result = runImplement(harness);
  return { harness, ...result, prompt: readPrompt(harness, 1) };
};

const assertRunAPrompt = (prompt: string): void => {
  const hasBothRisks = prompt.includes('Risks and considerations:')
    && prompt.includes('[high, risk 0.4] Unverified assumption: the vendor API paginates')
    && prompt.includes('[low, risk 0.2] Shared module touched');
  assert('run A lists both risks', hasBothRisks, prompt.slice(0, 800));
  const instructionAt = prompt.indexOf('were not confirmed during planning; check each against the code');
  assert('run A carries the check instruction', instructionAt >= 0);
  assert('run A asks for the outcome with file:line', prompt.includes('confirmed or wrong, with file:line'));
  const formatAt = prompt.indexOf('PLAN-PROBLEM: <step number from the Plan steps list>', instructionAt);
  assert('run A reuses the PLAN-PROBLEM format after the risk list', instructionAt >= 0 && formatAt > instructionAt);
};

const verifyRunA = (): void => {
  const { harness, exitCode, output, prompt } = runWithRisks('wf-unverified-a-', [unverifiedRisk, plainRisk]);
  try {
    assert('run A exits 0', exitCode === 0, output.slice(-600));
    assertRunAPrompt(prompt);
  } finally {
    cleanupHarness(harness);
  }
};

const verifyRunB = (): void => {
  const { harness, exitCode, output, prompt } = runWithRisks('wf-unverified-b-', [plainRisk]);
  try {
    assert('run B exits 0', exitCode === 0, output.slice(-600));
    assert('run B lists the plain risk', prompt.includes('Shared module touched'), prompt.slice(0, 800));
    assert('run B has no check instruction', !prompt.includes('were not confirmed during planning'));
  } finally {
    cleanupHarness(harness);
  }
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Implement unverified-assumption instruction — smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `nest build` first.');
  } else {
    verifyRunA();
    verifyRunB();
  }
  summarise(counts);
};

main();
