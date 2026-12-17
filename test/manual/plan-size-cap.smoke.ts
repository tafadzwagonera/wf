import * as fs from 'node:fs';
import { cleanupPlanHarness, distMainPath, runPlan, setupPlanHarness } from './support/plan-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const writtenPaths = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `repo/src/file${index}.ts`);

const createPlan = (paths: string[], phases?: { label: string; filePaths: string[] }[]) => ({
  action: 'fix', summary: 'Touch many files', estimatedComplexity: 'low', risks: [],
  steps: [{ description: 'Update the listed files' }],
  affectedFiles: paths.map(filePath => ({ filePath, status: 'found' })), affectedRepositories: ['repo'],
  ...(phases ? { phases: phases.map(phase => ({ ...phase, stepIndices: phase.label === 'One' ? [0] : [] })) } : {}),
});

const runScenario = (prefix: string, plan: ReturnType<typeof createPlan>) => {
  const harness = setupPlanHarness(prefix, plan, { 'src/file0.ts': 'export {};\n' });
  try {
    return runPlan(harness);
  } finally {
    cleanupPlanHarness(harness);
  }
};

const runWithinCapScenario = (): void => {
  const result = runScenario('wf-size-within-', createPlan(writtenPaths(14)));
  assert('14-path plan exits zero', result.exitCode === 0, result.output);
  assert('14-path plan has no size violation', !result.output.includes('plan-size-cap'), result.output);
};

const runUnphasedScenario = (): void => {
  const result = runScenario('wf-size-unphased-', createPlan(writtenPaths(20)));
  assert('20-path plan without phases names plan-size-cap', result.output.includes('plan-size-cap'), result.output);
};

const runPhasedScenario = (): void => {
  const paths = writtenPaths(20);
  const phases = [{ label: 'One', filePaths: paths.slice(0, 10) }, { label: 'Two', filePaths: paths.slice(10) }];
  const result = runScenario('wf-size-phased-', createPlan(paths, phases));
  assert('two phases of 10 exit zero', result.exitCode === 0, result.output);
  assert('two phases of 10 have no size or coverage violation',
    !/plan-size-cap|phase-size-cap|phase-file-coverage/.test(result.output), result.output);
};

const runOversizedPhaseScenario = (): void => {
  const paths = writtenPaths(16);
  const result = runScenario('wf-size-phase-cap-', createPlan(paths, [{ label: 'One', filePaths: paths }]));
  assert('16-path phase names phase-size-cap', result.output.includes('phase-size-cap'), result.output);
};

const runCeilingScenario = (): void => {
  const result = runScenario('wf-size-ceiling-', createPlan(writtenPaths(50)));
  assert('50-path plan exits nonzero', result.exitCode !== null && result.exitCode !== 0, result.output);
  assert('50-path plan names plan-size-ceiling', result.output.includes('plan-size-ceiling'), result.output);
  assert('50-path plan asks to split the source', result.output.includes('split the source'), result.output);
};

if (fs.existsSync(distMainPath)) {
  runWithinCapScenario();
  runUnphasedScenario();
  runPhasedScenario();
  runOversizedPhaseScenario();
  runCeilingScenario();
} else {
  fail('compiled CLI exists', 'Run yarn build first.');
}
summarise(counts);
