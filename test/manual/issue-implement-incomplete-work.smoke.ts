import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanupHarness, distMainPath, runImplement, setupImplementHarness, styleCheckToolDir } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const configureAssessor = (binDir: string): void => {
  const executable = path.join(binDir, 'claude');
  const script = fs.readFileSync(executable, 'utf8')
    .replace(
      "let text = 'done';",
      "let text = 'done';\nif (n === 1) { fs.appendFileSync('src/a.ts', '\\nexport const smokeChange = 1;\\n'); toolUse('Edit', 'src/a.ts'); }",
    )
    .replace(
      "const statuses = mode.startsWith('planProblem')",
      "const statuses = mode === 'assessorRenumber' ? [done(999)] : mode.startsWith('planProblem')",
    );
  fs.writeFileSync(executable, script);
};

const createHarness = () => {
  const steps = Array.from({ length: 10 }, (_, index) => `Step ${index + 1}: update src/a.ts`);
  return setupImplementHarness('wf-incomplete-work-', 'assessorRenumber', ['src/a.ts'], {
    steps,
    estimatedComplexity: 'medium',
    stepVerification: { mode: 'push', stallWindow: 2 },
    verification: { targeted: [{
      id: 'stale-search', run: "bash -c '! git grep -I -i -q -F ABSENT_SMOKE_NEEDLE'", policy: 'enforced',
    }] },
  });
};

const runScenario = (): void => {
  const harness = createHarness();
  try {
    configureAssessor(harness.binDir);
    const result = runImplement(harness, 120_000);
    assert('unfinished work exits nonzero', result.exitCode !== null && result.exitCode !== 0, result.output);
    assert('error identifies unfinished steps', result.output.includes('unfinished steps'), result.output);
    assert('review does not start', !result.output.includes('Review stage'), result.output);
  } finally {
    cleanupHarness(harness);
  }
};

const configureDocumentationEdit = (binDir: string): void => {
  const executable = path.join(binDir, 'claude');
  const script = fs.readFileSync(executable, 'utf8').replace("let text = 'done';",
    "let text = 'done'; fs.appendFileSync('README.md', '\\nUpdated docs\\n'); toolUse('Edit', 'README.md');");
  fs.writeFileSync(executable, script);
};

const runDocumentationScenario = (): void => {
  const harness = setupImplementHarness('wf-docs-only-', 'noop', ['README.md'], {
    steps: ['Update README.md'], styleCheck: { enabled: true }, stepVerification: { enabled: false },
  });
  try {
    configureDocumentationEdit(harness.binDir);
    const result = runImplement(harness, 120_000);
    assert('documentation-only implementation succeeds', result.exitCode === 0, result.output);
    assert('documentation-only implementation does not install tooling', !fs.existsSync(styleCheckToolDir(harness)));
  } finally {
    cleanupHarness(harness);
  }
};

if (fs.existsSync(distMainPath)) {
  runScenario();
  runDocumentationScenario();
} else {
  fail('compiled CLI exists', 'Run yarn build first.');
}
summarise(counts);
