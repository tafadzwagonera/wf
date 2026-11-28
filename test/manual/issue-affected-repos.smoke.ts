/**
 * Manual Test Script for issue --repos feature
 *
 * Run: nr test:manual issue-affected-repos.smoke.ts
 *
 * Tests repository resolution logic: explicit CLI flag, AI-inferred fallback,
 * and deduplication.
 *
 * All tests exercise the real IMPLEMENT stage in a temp directory.
 * No external APIs are called (PLAN stage is pre-seeded via plan fixtures).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { IssueCommand } from '../../src/commands/issue.command';
import type { ResolutionAction } from '../../src/common/types/agent.schema';
import { createReporter, summarise } from './support/reporter';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { seedPlanArtifact } from './support/plan-artifact-seed';

const { counts, pass, fail } = createReporter();

type OutputCaptureHandles = {
  originalStdoutWrite: (...args: unknown[]) => unknown;
  originalStderrWrite: (...args: unknown[]) => unknown;
  originalExit: (...args: unknown[]) => unknown;
};
type TestFixtures = { tmpRoot: string; homeDir: string; cleanup: () => void };

type FixtureOptions = {
  ticketKey: string;
  platformName?: string;
  planAffectedRepositories?: string[];
  repos?: string[];
  action?: string;
  artifactRepoName?: string;
};

function createPlatformDir(tmpRoot: string, platformName: string, action: string, opts: FixtureOptions): void {
  const { ticketKey, planAffectedRepositories, artifactRepoName, repos } = opts;
  const artifactRepo = artifactRepoName ?? repos?.[0] ?? path.basename(tmpRoot);
  const platformDir = path.join(tmpRoot, 'home', '.wf', artifactRepo, platformName);
  fs.mkdirSync(platformDir, { recursive: true });
  fs.writeFileSync(
    path.join(platformDir, `${ticketKey}.md`),
    `# ${ticketKey}: Test ticket\n\n**Type:** Task\n**Status:** Open\n\n## Description\n\nTest ticket for affected-repos tests.\n`,
    'utf-8'
  );
  const plan: Record<string, any> = { action, summary: 'Test plan', steps: ['Step 1'], estimatedComplexity: 'low' };
  if (planAffectedRepositories) plan.affectedRepositories = planAffectedRepositories;
  seedPlanArtifact({ artifactDir: platformDir, sourceName: ticketKey, action: action as ResolutionAction, plan });
}

function initGitRepo(tmpRoot: string): void {
  execSync('git init', { cwd: tmpRoot, stdio: 'ignore' });
  execSync('git config user.email "test@test.com"', { cwd: tmpRoot, stdio: 'ignore' });
  execSync('git config user.name "Test"', { cwd: tmpRoot, stdio: 'ignore' });
  execSync('git commit --allow-empty -m "init"', { cwd: tmpRoot, stdio: 'ignore' });
}

function createPlanRepoDirs(tmpRoot: string, repoNames: string[] = []): void {
  for (const repoName of new Set(repoNames)) fs.mkdirSync(path.join(tmpRoot, repoName), { recursive: true });
}

function makeFixtures(opts: FixtureOptions): { tmpRoot: string; homeDir: string; cleanup: () => void } {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-'));
  createPlatformDir(tmpRoot, opts.platformName ?? 'jira', opts.action ?? 'fix', opts);
  initGitRepo(tmpRoot);
  createPlanRepoDirs(tmpRoot, [...(opts.planAffectedRepositories ?? []), ...(opts.repos ?? [])]);
  return { tmpRoot, homeDir: path.join(tmpRoot, 'home'), cleanup: () => fs.rmSync(tmpRoot, { recursive: true, force: true }) };
}

function makeChunkCapture(
  orig: (...args: unknown[]) => unknown,
  target: string[],
): (...args: unknown[]) => unknown {
  return (chunk: unknown, ...args: unknown[]) => {
    target.push(typeof chunk === 'string' ? chunk : String(chunk));
    return orig(chunk, ...args);
  };
}

function installOutputCapture(stdoutChunks: string[], stderrChunks: string[]): OutputCaptureHandles {
  const originalStdoutWrite = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => unknown;
  const originalStderrWrite = process.stderr.write.bind(process.stderr) as (...args: unknown[]) => unknown;
  const originalExit = process.exit.bind(process) as (...args: unknown[]) => unknown;
  (process.stdout.write as any) = makeChunkCapture(originalStdoutWrite, stdoutChunks);
  (process.stderr.write as any) = makeChunkCapture(originalStderrWrite, stderrChunks);
  (process.exit as any) = (code?: number) => {
    throw new Error(`process.exit(${code ?? 0})`);
  };
  return { originalStdoutWrite, originalStderrWrite, originalExit };
}

function restoreOutputCapture(originals: OutputCaptureHandles): void {
  (process.stdout.write as any) = originals.originalStdoutWrite;
  (process.stderr.write as any) = originals.originalStderrWrite;
  (process.exit as any) = originals.originalExit;
}

const captureOutput = async (fn: () => Promise<void>): Promise<{ output: string }> => {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const originals = installOutputCapture(stdoutChunks, stderrChunks);
  try {
    await fn();
  } catch (err: any) {
    // Swallow — may be from our mocked process.exit or a handled command error.
  } finally {
    restoreOutputCapture(originals);
  }
  return { output: stdoutChunks.join('') + stderrChunks.join('') };
};

async function runTestScenario(command: IssueCommand, fixtures: TestFixtures,
  runOptions: Record<string, any>): Promise<string> {
  const originalCwd = process.cwd();
  process.chdir(fixtures.tmpRoot);
  withEnv({ HOME: fixtures.homeDir, WF_HOME: path.join(fixtures.homeDir, '.wf') });
  try {
    const { output } = await captureOutput(() => command.run([], runOptions as any));
    return output;
  } finally {
    process.chdir(originalCwd);
    restoreEnv();
    fixtures.cleanup();
  }
}

function rejectsUnresolvableRepo(output: string, repo: string): boolean {
  return output.includes('ValidationError')
    && output.includes(`Repository '${repo}' not found. Searched:`)
    && !output.includes('STAGE 3: Implementation Guide');
}

async function checkTest1(command: IssueCommand): Promise<void> {
  console.log('Test 1: explicit --repos naming a missing repo → ValidationError, no IMPLEMENT stage');
  const fixtures = makeFixtures({ ticketKey: 'TEST-1' });
  const output = await runTestScenario(command, fixtures, { ticketKey: 'TEST-1', from: 'implement', to: 'implement', action: 'fix', repos: ['repo-a'] });
  if (rejectsUnresolvableRepo(output, 'repo-a')) {
    pass('Missing repo-a is rejected with a ValidationError before IMPLEMENT runs');
  } else {
    fail(`Test 1: expected ValidationError for repo-a. Output:\n${output}`);
  }
}

async function checkTest2(command: IssueCommand): Promise<void> {
  console.log('Test 2: empty --repos; plan repositories do not trigger a required-option error');
  const fixtures = makeFixtures({ ticketKey: 'TEST-2', planAffectedRepositories: ['repo-b'], action: 'fix' });
  const output = await runTestScenario(command, fixtures, { ticketKey: 'TEST-2', from: 'implement', to: 'implement', action: 'fix', repos: [] });
  const commanderRequiredError = output.includes('required option') && output.includes('--repos');
  if (commanderRequiredError || !output.includes('STAGE 3: Implementation Guide')) {
    fail(`Test 2: expected IMPLEMENT output without a required-option error. Output:\n${output}`);
  } else {
    pass('Empty --repos still runs IMPLEMENT without a required-option error');
  }
}

async function checkTest3(command: IssueCommand): Promise<void> {
  console.log('Test 3: explicit multi-repos + multi-repo plan → issue orchestration proceeds (no single-repo error)');
  const fixtures = makeFixtures({ ticketKey: 'TEST-3', planAffectedRepositories: ['repo-b', 'repo-c'], repos: ['repo-a', 'repo-b'], action: 'fix' });
  const output = await runTestScenario(command, fixtures, { ticketKey: 'TEST-3', from: 'implement', to: 'implement', action: 'fix', repos: ['repo-a', 'repo-b'] });
  const hasMultiRepoError = output.includes('issue:implement only verifies a single repository');
  if (hasMultiRepoError || !output.includes('STAGE 3: Implementation Guide')) {
    fail(`Test 3: expected IMPLEMENT to run for each repo without a single-repo error. Output:\n${output}`);
  } else {
    pass('Multi-repo issue orchestration proceeds without the single-repo boundary error');
  }
}

async function checkTest4(command: IssueCommand): Promise<void> {
  console.log('Test 4: single missing --repos value → ValidationError, no IMPLEMENT stage');
  const fixtures = makeFixtures({ ticketKey: 'TEST-4' });
  const output = await runTestScenario(command, fixtures, { ticketKey: 'TEST-4', from: 'implement', to: 'implement', action: 'fix', repos: ['only-repo'] });
  if (rejectsUnresolvableRepo(output, 'only-repo')) {
    pass('Missing only-repo is rejected with a ValidationError before IMPLEMENT runs');
  } else {
    fail(`Test 4: expected ValidationError for only-repo. Output:\n${output}`);
  }
}

async function checkTest5(command: IssueCommand): Promise<void> {
  console.log('Test 5: REVIEW stage shows repositories in scope');
  const fixtures = makeFixtures({ ticketKey: 'TEST-5', planAffectedRepositories: ['review-repo'], action: 'fix', artifactRepoName: 'review-repo' });
  const output = await runTestScenario(command, fixtures, { ticketKey: 'TEST-5', from: 'review', to: 'review', action: 'fix', repos: ['review-repo'] });
  if (output.includes('STAGE 4: Code Review') && output.includes('review-repo')) {
    pass('REVIEW stage shows repositories in scope');
  } else {
    fail(`Test 5: review-repo not found in REVIEW output. Output:\n${output}`);
  }
}

async function checkTest6(command: IssueCommand): Promise<void> {
  console.log('Test 6: multi-repo → STAGE 3 header appears exactly once');
  const fixtures = makeFixtures({ ticketKey: 'TEST-6', repos: ['repo-a', 'repo-b'], action: 'fix' });
  const output = await runTestScenario(command, fixtures, { ticketKey: 'TEST-6', from: 'implement', to: 'implement', action: 'fix', repos: ['repo-a', 'repo-b'] });
  const headerCount = (output.match(/STAGE 3: Implementation Guide/g) ?? []).length;
  if (headerCount === 1) {
    pass('Multi-repo: STAGE 3 header appears exactly once');
  } else {
    fail(`Test 6: expected 1 header, got ${headerCount}.\n${output}`);
  }
}

async function checkTest7(command: IssueCommand): Promise<void> {
  console.log('Test 7: omit --repos → command falls back to cwd');
  const fixtures = makeFixtures({ ticketKey: 'TEST-7', action: 'fix' });
  const output = await runTestScenario(command, fixtures, { ticketKey: 'TEST-7', from: 'implement', to: 'implement', action: 'fix' });
  const commanderRequiredError = output.includes('required option') && output.includes('--repos');
  if (commanderRequiredError) {
    fail(`Test 7: got required-option error. Output:\n${output}`);
  } else {
    pass('Omitting --repos does not produce a "required" error');
  }
}

async function checkTest8(command: IssueCommand): Promise<void> {
  console.log('Test 8: unresolvable later --repos token → ValidationError before any stage runs');
  const fixtures = makeFixtures({ ticketKey: 'TEST-8', repos: ['repo-a'], action: 'fix' });
  const output = await runTestScenario(command, fixtures, { ticketKey: 'TEST-8', from: 'implement', to: 'implement', action: 'fix', repos: ['repo-a', 'no-such-repo-xyzzy'] });
  if (rejectsUnresolvableRepo(output, 'no-such-repo-xyzzy')) {
    pass('Unresolvable later --repos token fails loudly before IMPLEMENT runs');
  } else {
    fail(`Test 8: expected ValidationError for no-such-repo-xyzzy and no STAGE 3 header. Output:\n${output}`);
  }
}

async function main(): Promise<void> {
  console.log('🧪 Testing issue --repos feature\n');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const command = app.get(IssueCommand);
  await checkTest1(command);
  await checkTest2(command);
  await checkTest3(command);
  await checkTest4(command);
  await checkTest5(command);
  await checkTest6(command);
  await checkTest7(command);
  await checkTest8(command);
  await app.close();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
