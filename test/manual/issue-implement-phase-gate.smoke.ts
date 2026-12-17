import * as fs from 'node:fs';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import {
  cleanupHarness, countSpawns, distMainPath, readPrompt, runImplement, setupImplementHarness,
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

const runScenario = (): void => {
  const harness = createHarness();
  try {
    addPhases(harness.planPath);
    const { exitCode, output } = runImplement(harness, 120_000);
    const prompts = promptsOf(harness).join('\n---\n');
    assert('failed phase check exits nonzero', exitCode !== null && exitCode !== 0, output);
    assert('output names phase One', output.includes('Phase "One"'), output);
    assert('output prints the resume command', output.includes(`wf issue:implement ${harness.planPath}`), output);
    assert('phase One prompt carries its own step', prompts.includes(phaseOneStep), prompts);
    assert('no prompt carries phase Two step', !prompts.includes(phaseTwoStep), prompts);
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
