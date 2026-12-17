import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { cleanupPlanHarness, countPlanSpawns, distMainPath, runPlan, setupPlanHarness } from './support/plan-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const createPlan = () => ({
  action: 'fix', summary: 'Remove the stale token', estimatedComplexity: 'low', risks: [],
  steps: [{ description: 'Update repo/src/in-scope.ts' }],
  affectedFiles: ['repo/src/in-scope.ts'], affectedRepositories: ['repo'],
  verification: { targeted: [{
    id: 'stale-search', run: "bash -c '! git grep -I -i -q -F OBSOLETE_SMOKE_TOKEN'", policy: 'enforced',
  }] },
});

const initialiseRepository = (repoDir: string): void => {
  for (const args of [
    ['init', '-q'], ['config', 'user.email', 'smoke@example.com'], ['config', 'user.name', 'Smoke'],
    ['add', '-A'], ['commit', '-q', '-m', 'fixture'],
  ]) execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
};

const runScenario = (): void => {
  const harness = setupPlanHarness('wf-structural-checks-', createPlan(), {
    'src/in-scope.ts': 'export {};\n', 'docs/outside.md': 'OBSOLETE_SMOKE_TOKEN\n',
  });
  try {
    initialiseRepository(harness.repoDir);
    const result = runPlan(harness);
    assert('out-of-scope search exits nonzero', result.exitCode !== null && result.exitCode !== 0, result.output);
    assert('diagnostic identifies the outside file', result.output.includes('docs/outside.md'), result.output);
    assert('planner receives one repair opportunity', countPlanSpawns(harness) === 2, result.output);
  } finally {
    cleanupPlanHarness(harness);
  }
};

const runDirectoryScenario = (): void => {
  const plan = { ...createPlan(), affectedFiles: ['repo/src/'], verification: { targeted: [{
    id: 'literal-search', run: `bash -c '! git grep --no-index -F -q "obsolete token"'`, policy: 'enforced',
  }] } };
  const harness = setupPlanHarness('wf-structural-directory-', plan, { 'src/in-scope.ts': 'obsolete token\n' });
  try {
    initialiseRepository(harness.repoDir);
    const result = runPlan(harness);
    assert('directory search accepts matching descendants', result.exitCode === 0, result.output);
    assert('directory search needs no repair', countPlanSpawns(harness) === 1, result.output);
  } finally {
    cleanupPlanHarness(harness);
  }
};

const runSecondaryScenario = (): void => {
  const plan = { ...createPlan(), affectedRepositories: ['repo', 'other'], verification: { targeted: [{
    id: 'secondary-search', repo: 'other', run: '! git grep -q stale', policy: 'enforced',
  }] } };
  const harness = setupPlanHarness('wf-structural-secondary-', plan, { 'src/in-scope.ts': 'stale\n' });
  try {
    initialiseRepository(harness.repoDir);
    const result = runPlan(harness);
    assert('secondary repository is outside requested scope', result.exitCode !== 0, result.output);
    assert('secondary search reports incomplete inspection', result.output.includes('search-scope-uninspected'), result.output);
  } finally {
    cleanupPlanHarness(harness);
  }
};

const createExistencePlan = () => ({
  ...createPlan(),
  steps: [{ description: 'Create `src/x/index.ts` exporting the domain' }],
  affectedFiles: ['repo/src/x/index.ts'],
});

const runExistenceScenario = (): void => {
  const harness = setupPlanHarness('wf-structural-existence-', createExistencePlan(), { 'src/in-scope.ts': 'export {};\n' });
  try {
    initialiseRepository(harness.repoDir);
    const result = runPlan(harness);
    assert('missing existence check exits nonzero', result.exitCode !== null && result.exitCode !== 0, result.output);
    assert('diagnostic names the rule', result.output.includes('existence-check-required'), result.output);
  } finally {
    cleanupPlanHarness(harness);
  }
};

if (fs.existsSync(distMainPath)) {
  runScenario();
  runExistenceScenario();
  runDirectoryScenario();
  runSecondaryScenario();
} else {
  fail('compiled CLI exists', 'Run yarn build first.');
}
summarise(counts);
