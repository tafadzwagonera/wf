/**
 * Manual smoke test: issue:plan enforces RED:/GREEN: step labels when test-driven-development is a plan skill
 *
 * Run (after `yarn build`): nr test:manual tdd-red-green-gate.smoke
 *
 * Config under test:
 *   stages: { plan: { provider: 'anthropic', backend: 'cli', skills: ['test-driven-development'] } }
 *
 * Verify:
 *   1. Unlabelled first plan, RED:/GREEN: second plan: the repair prompt carries `tdd-red-green-labels` and no
 *      violation persists after the retry.
 *   2. Unlabelled plan on every call: the violation persists after the retry.
 *   3. Unlabelled spec step with a `tdd-red-green-labels` waiver: exactly one plan spawn.
 *
 * Wire up: support/plan-cli-harness.ts (temp repo, fake `claude` on PATH, isolated HOME); requires `yarn build`.
 * Teardown: the temp root (repo, bin, home, prompts) is removed.
 */
import * as fs from 'node:fs';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { colors } from './support/colors';
import {
  cleanupPlanHarness, countPlanSpawns, distMainPath, readPlanPrompt, runPlan, setupPlanHarness,
  type PlanHarness, type PlanRunResult, type PlanScenario,
} from './support/plan-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const RULE_ID = 'tdd-red-green-labels';
const PERSISTED_MESSAGE = 'Plan quality violations persisted after retry';

const buildPlan = (steps: string[], verification?: Record<string, unknown>): Record<string, unknown> => ({
  action: 'fix',
  summary: 'Add X',
  steps,
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/a.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
  ...(verification ? { verification } : {}),
});

const unlabelledSteps = ['Add src/a.spec.ts asserting X', 'Implement X in src/a.ts'];
const labelledSteps = ['RED: Add src/a.spec.ts asserting X', 'GREEN: Implement X in src/a.ts'];

const withHarness = <T>(plan: PlanScenario, fn: (harness: PlanHarness, result: PlanRunResult) => T): T => {
  const harness = setupPlanHarness('wf-tdd-red-green-', plan, { 'src/a.ts': 'export const a = 1;\n' }, [
    'test-driven-development',
  ]);
  try {
    return fn(harness, runPlan(harness));
  } finally {
    cleanupPlanHarness(harness);
  }
};

function verifyCorrectedRetrySucceeds(): void {
  withHarness([buildPlan(unlabelledSteps), buildPlan(labelledSteps)], (harness, { output }) => {
    assert('repair prompt carries the rule id', readPlanPrompt(harness, 2).includes(RULE_ID), output.slice(-800));
    assert('no violations remain', !output.includes(PERSISTED_MESSAGE), output.slice(-800));
    assert('exactly one repair retry ran', countPlanSpawns(harness) === 2, `spawns=${countPlanSpawns(harness)}`);
  });
}

function verifyUncorrectedPlanPersists(): void {
  withHarness(buildPlan(unlabelledSteps), (_harness, { output }) => {
    assert('violation persists when the plan is not fixed', output.includes(PERSISTED_MESSAGE), output.slice(-800));
  });
}

function verifyWaiverSuppresses(): void {
  const waivers = { waivers: [{ id: RULE_ID, reason: 'spec step intentionally unlabelled' }] };
  withHarness(buildPlan(unlabelledSteps, waivers), harness => {
    assert('waiver avoids the repair retry', countPlanSpawns(harness) === 1, `spawns=${countPlanSpawns(harness)}`);
  });
}

const verifyTddGate = (): void => {
  withEnv({ WF_SKIP_CLI_VERSION_CHECK: '1' });
  try {
    verifyCorrectedRetrySucceeds();
    verifyUncorrectedPlanPersists();
    verifyWaiverSuppresses();
  } finally {
    restoreEnv();
  }
  summarise(counts);
};

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

function main(): void {
  console.log(colors.bold(colors.cyan('\n  TDD RED/GREEN label plan gate — live smoke test\n')));
  const run = fs.existsSync(distMainPath) ? verifyTddGate : failMissingDist;
  run();
}

main();
