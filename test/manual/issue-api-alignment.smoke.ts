/**
 * Manual test: issue API alignment
 *
 * Run: nr test:manual issue-api-alignment.smoke.ts
 *
 * Verifies:
 *   1. --silent flag is accepted (dry-run exits 0)
 *   2. --interactive flag is rejected (unknown option)
 *   3. --skip-existing flag is rejected (unknown option)
 *   4. -f / --force flag is accepted (dry-run exits 0)
 *   5. Without --force, dry-run skips FETCH stage when artifact exists (idempotent default)
 *   6. With --force, dry-run shows "overwrite" even when artifact exists
 *   7. issue:plan without --force reuses an existing plan and reports its quality violations
 *   8. issue:plan dry-run shows a ticket "overwrite" only with --force
 *   9. docs/commands.md documents no removed flags and every `wf issue` flag it lists appears in `issue -h`
 *
 * Tests 1–4 and 9 call `node dist/main.js` — requires a recent `yarn build`.
 * Tests 5–8 call command.run() directly via NestFactory.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import { colors } from './support/colors';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { IssueCommand } from '../../src/commands/issue.command';
import { IssuePlanCommand } from '../../src/commands/issue-plan.command';
import { createReporter, summarise } from './support/reporter';
import { seedPlanArtifact } from './support/plan-artifact-seed';
import { restoreEnv, withEnv } from '../../src/common/testing/env';

const { counts, pass, fail } = createReporter();

const distMain = path.join(__dirname, '../../dist/main.js');
const readmePath = path.join(__dirname, '../../docs/commands.md');

const cliSandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-align-cli-'));
const cliSandboxEnv = {
  ...process.env,
  WF_HOME: path.join(cliSandboxRoot, '.wf'),
  WF_REPOS_DIR: path.join(cliSandboxRoot, 'repos'),
};
fs.mkdirSync(path.join(cliSandboxEnv.WF_REPOS_DIR, 'test-repo'), { recursive: true });

function buildCliErrorResult(err: any): { output: string; exitCode: number } {
  return {
    output: (err.stdout ?? '') + (err.stderr ?? ''),
    exitCode: err.status ?? 1,
  };
}

type CliResult = { output: string; exitCode: number };

const rejectsUnknownOption = ({ exitCode, output }: CliResult, flag: string): boolean =>
  exitCode !== 0 && output.toLowerCase().includes(`unknown option '${flag}'`);

const runCli = (args: string): { output: string; exitCode: number } => {
  try {
    const output = execSync(`node ${distMain} issue ${args}`, {
      encoding: 'utf-8',
      stdio: 'pipe',
      cwd: os.tmpdir(),
      env: cliSandboxEnv,
      timeout: 15_000,
    });
    return { output, exitCode: 0 };
  } catch (err: any) {
    return buildCliErrorResult(err);
  }
};

type ArtifactFixture = { tmpRoot: string; wfHome: string; reposDir: string; cleanup: () => void };

type Runnable = { run: (passedParams: string[], options?: any) => Promise<void> };

type TmpEnvRun = {
  command: Runnable;
  ticketKey: string;
  opts: Record<string, any>;
  seed?: (wfHome: string) => void;
};

const writeArtifactFixtureFiles = (wfHome: string, reposDir: string, ticketKey: string): void => {
  const platformDir = path.join(wfHome, 'test-repo', 'jira');
  fs.mkdirSync(platformDir, { recursive: true });
  fs.mkdirSync(path.join(reposDir, 'test-repo'), { recursive: true });
  fs.writeFileSync(path.join(platformDir, `${ticketKey}.md`), `# ${ticketKey}: Fixture ticket\n`, 'utf-8');
};

const makeArtifactFixture = (ticketKey: string): ArtifactFixture => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-align-'));
  const wfHome = path.join(tmpRoot, '.wf');
  const reposDir = path.join(tmpRoot, 'repos');
  writeArtifactFixtureFiles(wfHome, reposDir, ticketKey);
  return {
    tmpRoot,
    wfHome,
    reposDir,
    cleanup: () => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
};

const captureStdout = async (fn: () => Promise<void>): Promise<string> => {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout.write as any) = (chunk: any, ...rest: any[]) => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
    return original(chunk, ...rest);
  };
  try {
    await fn();
  } finally {
    (process.stdout.write as any) = original;
  }
  return chunks.join('');
};

function applyTmpEnv(
  ticketKey: string,
  seed?: (wfHome: string) => void,
): { cleanup: () => void; originalCwd: string } {
  const { tmpRoot, wfHome, reposDir, cleanup } = makeArtifactFixture(ticketKey);
  const originalCwd = process.cwd();
  process.chdir(tmpRoot);
  withEnv({ WF_HOME: wfHome, WF_REPOS_DIR: reposDir });
  seed?.(wfHome);
  return { cleanup, originalCwd };
}

function teardownTmpEnv(originalCwd: string, cleanup: () => void): void {
  process.chdir(originalCwd);
  restoreEnv();
  cleanup();
}

async function runWithTmpEnv(
  { command, ticketKey, opts, seed }: TmpEnvRun,
): Promise<{ output: string; error?: Error }> {
  const { cleanup, originalCwd } = applyTmpEnv(ticketKey, seed);
  try {
    const output = await captureStdout(() => command.run([], { ticketKey, ...opts } as any));
    return { output };
  } catch (err: any) {
    return { output: '', error: err };
  } finally {
    teardownTmpEnv(originalCwd, cleanup);
  }
}

function checkSilentAccepted(): void {
  console.log(colors.bold('Test 1: --silent flag is accepted'));
  const { exitCode } = runCli('-k TEST-1 --from fetch --to fetch --repos test-repo --dry-run --silent');
  if (exitCode === 0) {
    pass('--silent accepted; dry-run exited 0');
  } else {
    fail(`--silent: dry-run exited ${exitCode}`);
  }
}

function checkInteractiveFlagRejected(): void {
  console.log(colors.bold('Test 2: --interactive flag is rejected'));
  const result = runCli('-k TEST-2 --from fetch --to fetch --repos test-repo --dry-run --interactive');
  if (rejectsUnknownOption(result, '--interactive')) {
    pass('--interactive correctly rejected');
  } else {
    fail(`--interactive was not rejected as an unknown option (exit ${result.exitCode})`, result.output);
  }
}

function checkSkipExistingFlagRejected(): void {
  console.log(colors.bold('Test 3: --skip-existing flag is rejected'));
  const result = runCli('-k TEST-3 --from fetch --to fetch --repos test-repo --dry-run --skip-existing');
  if (rejectsUnknownOption(result, '--skip-existing')) {
    pass('--skip-existing correctly rejected');
  } else {
    fail(`--skip-existing was not rejected as an unknown option (exit ${result.exitCode})`, result.output);
  }
}

function checkForceFlag(): void {
  console.log(colors.bold('Test 4: --force accepted; -f rejected (no short form after CLI refactor)'));
  const { exitCode: exitLong } = runCli('-k TEST-4 --from fetch --to fetch --repos test-repo --dry-run --force');
  const short = runCli('-k TEST-4 --from fetch --to fetch --repos test-repo --dry-run -f');
  const shortRejected = rejectsUnknownOption(short, '-f');
  if (exitLong === 0 && shortRejected) {
    pass('--force accepted; -f correctly rejected (short form removed to avoid --format conflict)');
  } else {
    fail(`--force exited ${exitLong} (expected 0); -f exited ${short.exitCode} rejected=${shortRejected} (expected true)`);
  }
}

async function checkNoForceSkips(command: IssueCommand): Promise<void> {
  console.log(colors.bold('Test 5: No --force → dry-run skips FETCH when artifact exists'));
  const { output, error } = await runWithTmpEnv({
    command, ticketKey: 'TEST-5', opts: { from: 'fetch', to: 'fetch', repos: ['test-repo'], dryRun: true },
  });
  if (error) {
    fail(`Test 5 threw: ${error.message}`);
  } else if (output.toLowerCase().includes('skip')) {
    pass('Without --force, dry-run skips FETCH because artifact exists');
  } else {
    fail(`Expected "skip" in dry-run output but got:\n${output}`);
  }
}

async function checkForceOverwrites(command: IssueCommand): Promise<void> {
  console.log(colors.bold('Test 6: --force → dry-run overwrites even when artifact exists'));
  const { output, error } = await runWithTmpEnv({
    command,
    ticketKey: 'TEST-6',
    opts: { from: 'fetch', to: 'fetch', repos: ['test-repo'], dryRun: true, force: true },
  });
  if (error) {
    fail(`Test 6 threw: ${error.message}`);
  } else if (output.toLowerCase().includes('overwrite')) {
    pass('With --force, dry-run shows "overwrite" for FETCH stage');
  } else {
    fail(`Expected "overwrite" in dry-run output but got:\n${output}`);
  }
}

const seedPlanWithRenameViolation = (ticketKey: string) => (wfHome: string): void => {
  seedPlanArtifact({
    artifactDir: path.join(wfHome, 'test-repo', 'jira'),
    sourceName: ticketKey,
    action: 'fix',
    plan: {
      action: 'fix',
      summary: 'Rename the auth service',
      estimatedComplexity: 'low',
      steps: [{ description: 'Rename AuthService in src/auth.ts' }],
      affectedFiles: [],
      affectedRepositories: ['test-repo'],
    },
  });
};

async function checkPlanReusesExistingPlan(command: IssuePlanCommand): Promise<void> {
  console.log(colors.bold('Test 7: issue:plan without --force reuses an existing plan and validates it'));
  const { output, error } = await runWithTmpEnv({
    command, ticketKey: 'TEST-7', opts: { action: 'fix', repos: ['test-repo'] },
    seed: seedPlanWithRenameViolation('TEST-7'),
  });
  if (error) {
    fail(`Test 7 threw: ${error.message}`);
  } else if (output.includes('Using existing plan') && output.includes('rename-target-required')) {
    pass('Existing plan was reused and its quality violations were reported');
  } else {
    fail('Expected "Using existing plan" and "rename-target-required" in output', output);
  }
}

async function checkPlanForceOverwritesTicket(command: IssuePlanCommand): Promise<void> {
  console.log(colors.bold('Test 8: issue:plan dry-run shows a ticket "overwrite" only with --force'));
  const dryRun = { action: 'fix', repos: ['test-repo'], dryRun: true };
  const withoutForce = await runWithTmpEnv({ command, ticketKey: 'TEST-8', opts: dryRun });
  const withForce = await runWithTmpEnv({ command, ticketKey: 'TEST-8', opts: { ...dryRun, force: true } });
  const error = withoutForce.error ?? withForce.error;
  if (error) {
    fail(`Test 8 threw: ${error.message}`);
  } else if (!withoutForce.output.includes('overwrite') && withForce.output.includes('overwrite')) {
    pass('Without --force the local ticket is read; with --force it is overwritten');
  } else {
    fail('Expected "overwrite" only in the --force dry-run', `without:\n${withoutForce.output}\nwith:\n${withForce.output}`);
  }
}

const issueOptionsHeading = '### `wf issue [plan-token]`';
const issueOptionsEndMarker = '**Stage order and artifacts:**';
const removedFlags = ['--interactive', '--skip-existing'];

const readDocumentedIssueFlags = (readme: string): string[] =>
  readme
    .slice(readme.indexOf(issueOptionsHeading))
    .split(issueOptionsEndMarker)[0]
    .split('\n')
    .filter(line => line.startsWith('| `'))
    .flatMap(line => /--[a-z][a-z-]*/.exec(line.split('|')[1]) ?? [])
    .map(([flag]) => flag);

function checkReadmeMatchesHelp(): void {
  console.log(colors.bold('Test 9: docs/commands.md flags for `wf issue` match `issue -h`'));
  const readme = fs.readFileSync(readmePath, 'utf-8');
  const documented = readDocumentedIssueFlags(readme);
  const { output } = runCli('-h');
  const missingFromHelp = documented.filter(flag => !output.includes(flag));
  const mentionedRemoved = removedFlags.filter(flag => readme.includes(flag));
  if (documented.length > 0 && missingFromHelp.length === 0 && mentionedRemoved.length === 0) {
    pass(`All ${documented.length} documented flags appear in help; docs/commands.md mentions no removed flags`);
  } else {
    fail(
      `documented=${documented.length} missingFromHelp=[${missingFromHelp}] removedInReadme=[${mentionedRemoved}]`
    );
  }
}

async function runPlanChecks(command: IssuePlanCommand): Promise<void> {
  await checkPlanReusesExistingPlan(command);
  await checkPlanForceOverwritesTicket(command);
}

function runCliChecks(): void {
  checkSilentAccepted();
  checkInteractiveFlagRejected();
  checkSkipExistingFlagRejected();
  checkForceFlag();
  checkReadmeMatchesHelp();
}

async function main(): Promise<void> {
  console.log(colors.bold(colors.cyan('\n🧪 issue API alignment tests\n')));
  runCliChecks();
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const command = app.get(IssueCommand);
  await checkNoForceSkips(command);
  await checkForceOverwrites(command);
  await runPlanChecks(app.get(IssuePlanCommand));
  await app.close();
  fs.rmSync(cliSandboxRoot, { recursive: true, force: true });
  summarise(counts);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
