import * as fs from 'node:fs';
import {
  countSpawns, readPrompt, readWfLogs, runImplement, setupImplementHarness,
  type FakeClaudeMode, type ImplementHarness, type RunResult,
} from './implement-cli-harness';

export const phaseSteps = {
  One: 'Update src/a.ts for phase One',
  Two: 'Update src/b.ts for phase Two',
  Three: 'Update src/c.ts for phase Three',
};

const plannedFiles = ['src/a.ts', 'src/b.ts', 'src/c.ts'];

export type PhaseSkipRun = {
  harness: ImplementHarness;
  result: RunResult;
  log: string;
  implementerPrompts: string[];
  fidelityPrompts: string[];
};

const addThreePhases = (planPath: string): void => {
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  plan.phases = [
    { label: 'One', stepIndices: [0], filePaths: ['repo/src/a.ts'] },
    { label: 'Two', stepIndices: [1], filePaths: ['repo/src/b.ts'] },
    { label: 'Three', stepIndices: [2], filePaths: ['repo/src/c.ts'] },
  ];
  fs.writeFileSync(planPath, JSON.stringify(plan), 'utf8');
};

const isFidelityPrompt = (prompt: string): boolean => prompt.includes('## Plan step') && prompt.includes('## Your task');
const isAssessorPrompt = (prompt: string): boolean => prompt.includes('Index each step ONLY by its [Plan step N] tag');

const readPrompts = (harness: ImplementHarness): string[] =>
  Array.from({ length: countSpawns(harness) }, (_, index) => readPrompt(harness, index + 1));

const buildHarness = (mode: FakeClaudeMode, stepVerification?: Record<string, unknown>): ImplementHarness => {
  const harness = setupImplementHarness(`wf-phase-skip-${mode}-`, mode, plannedFiles, {
    steps: Object.values(phaseSteps),
    estimatedComplexity: 'medium',
    ...(stepVerification && { stepVerification }),
  });
  addThreePhases(harness.planPath);
  return harness;
};

export const runPhaseSkipScenario = (
  mode: FakeClaudeMode, stepVerification?: Record<string, unknown>,
): PhaseSkipRun => {
  const harness = buildHarness(mode, stepVerification);
  const result = runImplement(harness, 120_000);
  const prompts = readPrompts(harness);
  return {
    harness,
    result,
    log: readWfLogs(harness),
    implementerPrompts: prompts.filter(prompt => !isFidelityPrompt(prompt) && !isAssessorPrompt(prompt)),
    fidelityPrompts: prompts.filter(isFidelityPrompt),
  };
};
