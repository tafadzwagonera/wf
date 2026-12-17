import * as fs from 'node:fs';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import {
  cleanupHarness, countSpawns, distMainPath, readPrompt, readWfLogs, runImplement, setupImplementHarness,
  type ImplementHarness, type RunResult,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const phaseOneStep = 'Update src/a.ts for the first phase';
const phaseTwoStep = 'Update src/b.ts for the second phase';
const phaseOneCheck = "bash -c 'test -f MISSING_PHASE_ONE_MARKER'";

const addPhases = (planPath: string): void => {
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  plan.phases = [
    { label: 'One', stepIndices: [0], filePaths: ['repo/src/a.ts'], verifyAfter: [phaseOneCheck] },
    { label: 'Two', stepIndices: [1], filePaths: ['repo/src/b.ts'], verifyAfter: ["bash -c 'true'"] },
  ];
  fs.writeFileSync(planPath, JSON.stringify(plan), 'utf8');
};

const promptsOf = (harness: Parameters<typeof readPrompt>[0]): string[] =>
  Array.from({ length: countSpawns(harness) }, (_, index) => readPrompt(harness, index + 1));

const createHarness = () => setupImplementHarness('wf-phase-gate-', 'noop', ['src/a.ts', 'src/b.ts'], {
  steps: [phaseOneStep, phaseTwoStep],
  estimatedComplexity: 'medium',
  stepVerification: { enabled: false },
  verification: { targeted: [
    { id: 'phase-one', run: phaseOneCheck, policy: 'enforced' },
    { id: 'phase-two', run: "bash -c 'true'", policy: 'enforced' },
  ] },
});

const assertPhasesContinued = (harness: ImplementHarness, { exitCode, output }: RunResult): void => {
  const prompts = promptsOf(harness).join('\n---\n');
  const logs = readWfLogs(harness);
  assert('failed phase check still exits zero', exitCode === 0, output);
  assert('phase One prompt carries its own step', prompts.includes(phaseOneStep), prompts);
  assert('phase Two prompt carries its step', prompts.includes(phaseTwoStep), prompts);
  assert('output warns for phase One', output.includes('Phase "One": Implementation verification incomplete: phase-one'), output);
  assert('log records the phase warning', /\[WARN\] \[implement-completion\] Implementation verification incomplete: phase-one/.test(logs), logs);
  assert('output does not stop the phase', !output.includes('did not finish') && !output.includes(`wf issue:implement ${harness.planPath}`), output);
};

const runScenario = (): void => {
  const harness = createHarness();
  try {
    addPhases(harness.planPath);
    assertPhasesContinued(harness, runImplement(harness, 120_000));
  } finally {
    cleanupHarness(harness);
  }
};

withEnv({ ANTHROPIC_API_KEY: undefined });
try {
  if (fs.existsSync(distMainPath)) {
    runScenario();
  } else {
    fail('compiled CLI exists', 'Run yarn build first.');
  }
} finally {
  restoreEnv();
}
summarise(counts);
