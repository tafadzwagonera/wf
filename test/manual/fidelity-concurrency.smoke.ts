/**
 * Manual smoke test: StepSpecFidelityService.verifyAll() with parallel and sequential fidelity calls.
 *
 * Requires a configured AI provider for the `implement` stage (live network calls).
 *
 * Builds a temp git repo with one uncommitted change, then calls `verifyAll` with 3 steps twice:
 * once with `{ concurrency: 2 }` and once with `{ concurrency: 1 }`. Both runs must return
 * `findingsPerStep` keys `[0, 1, 2]`, and the concurrent run must report no `provider` failure.
 * Both wall times are printed.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { StepSpecFidelityService } from '../../src/agents/step-spec-fidelity.service';
import type { StepFidelityVerificationResult } from '../../src/common/types/step-spec-fidelity.schema';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const steps = [
  { index: 0, text: 'Update src/foo.ts to export a constant named updatedValue' },
  { index: 1, text: 'Set updatedValue in src/foo.ts to 2' },
  { index: 2, text: 'Keep src/foo.ts as a single-line module' },
];

const initRepo = (repoDir: string): void => {
  const runGit = (...args: string[]): void => {
    execFileSync('git', args, { cwd: repoDir, stdio: 'ignore' });
  };
  runGit('init');
  runGit('config', 'user.email', 'wf@example.test');
  runGit('config', 'user.name', 'wf');
  fs.mkdirSync(path.join(repoDir, 'src'));
  fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'export const value = 1;\n');
  runGit('add', '.');
  runGit('commit', '-m', 'baseline');
  fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'export const updatedValue = 2;\n');
};

const timedVerify = async (
  service: StepSpecFidelityService, repoDir: string, concurrency: number,
): Promise<{ result: StepFidelityVerificationResult; elapsedInMs: number }> => {
  const startedAt = Date.now();
  const result = await service.verifyAll(steps, repoDir, { baseRef: 'HEAD', concurrency });
  return { result, elapsedInMs: Date.now() - startedAt };
};

const assertKeys = (label: string, result: StepFidelityVerificationResult): void => {
  const keys = [...result.findingsPerStep.keys()];
  if (JSON.stringify(keys) === JSON.stringify([0, 1, 2])) {
    pass(`${label} returned findingsPerStep keys [0,1,2]`);
  } else {
    fail(`${label} returned unexpected findingsPerStep keys`, JSON.stringify(keys));
  }
};

const assertNoProviderFailure = (result: StepFidelityVerificationResult): void => {
  const providerFailures = result.failures.filter(f => f.category === 'provider');
  if (providerFailures.length === 0) {
    pass('concurrent run reported no provider failure');
  } else {
    fail('concurrent run reported a provider failure', JSON.stringify(providerFailures));
  }
};

const compareRuns = async (service: StepSpecFidelityService, repoDir: string): Promise<void> => {
  const concurrent = await timedVerify(service, repoDir, 2);
  const sequential = await timedVerify(service, repoDir, 1);
  console.log(`  concurrency=2 wall time: ${concurrent.elapsedInMs} ms`);
  console.log(`  concurrency=1 wall time: ${sequential.elapsedInMs} ms`);
  assertKeys('concurrency=2', concurrent.result);
  assertKeys('concurrency=1', sequential.result);
  assertNoProviderFailure(concurrent.result);
};

const runBoth = async (repoDir: string): Promise<void> => {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
  try {
    await compareRuns(app.get(StepSpecFidelityService), repoDir);
  } finally {
    await app.close();
  }
};

const main = async (): Promise<void> => {
  console.log(colors.bold(colors.cyan('\n  fidelity concurrency smoke test\n')));
  withEnv({ WF_MANAGED_SESSION: '1' });
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-fidelity-concurrency-'));
  try {
    initRepo(repoDir);
    await runBoth(repoDir);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    restoreEnv();
  }
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
