/**
 * Manual smoke test: a review reply that still uses error/warning/info is rejected
 *
 * Run: nr test:manual review-legacy-severity-rejected.smoke
 *
 * Scenario: a user runs `issue:review -f json -o <abs path>` through the compiled CLI
 * in a temp git repo. The model (a deterministic fake `claude` binary on PATH) replies
 * with a valid review except that the issue severity is the retired `error` word.
 *
 * Verifies:
 *   1. The run exits non-zero
 *   2. The output reports that the review could not be parsed
 *   3. No review file is written at the `-o` path
 *   4. A control run with the same reply using `"severity": "high"` exits 0 and writes the file
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReporter, summarise } from './support/reporter';

const projectRoot = path.resolve(__dirname, '../..');
const distMainPath = path.join(projectRoot, 'dist', 'main.js');
const { counts, pass, fail } = createReporter();

const buildReviewJson = (severity: string): string =>
  JSON.stringify({
    summary: 'One issue found',
    issues: [{ severity, risk: 0.5, message: 'Unguarded parse', file: 'src.ts', line: 3 }],
    suggestions: [],
    approved: true,
    traceProvenance: 'unavailable',
  });

const buildFakeClaudeScript = (responsePath: string): string => `#!/usr/bin/env node
const fs = require('fs');
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  const result = fs.readFileSync(${JSON.stringify(responsePath)}, 'utf-8');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result, session_id: 'sess-legacy-1' }));
});
`;

const buildConfigContent = (): string => [
  'module.exports = {',
  "  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' }],",
  "  stages: { review: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6' } },",
  '};',
  '',
].join('\n');

type Setup = { repoDir: string; homeDir: string; binDir: string; responsePath: string };

const gitEnvFor = (homeDir: string): NodeJS.ProcessEnv => ({
  ...process.env,
  HOME: homeDir,
  GIT_AUTHOR_NAME: 'wf',
  GIT_AUTHOR_EMAIL: 'wf@example.com',
  GIT_COMMITTER_NAME: 'wf',
  GIT_COMMITTER_EMAIL: 'wf@example.com',
});

function makeDirectories({ repoDir, homeDir, binDir }: Omit<Setup, 'responsePath'>): void {
  const stateDirs = [path.join(homeDir, '.wf', 'logs'), path.join(homeDir, '.wf', 'state')];
  for (const dir of [repoDir, binDir, ...stateDirs]) fs.mkdirSync(dir, { recursive: true });
}

function initRepoWithUncommittedLine(repoDir: string, homeDir: string): void {
  const env = gitEnvFor(homeDir);
  const trackedFile = path.join(repoDir, 'src.ts');
  execFileSync('git', ['init', '-q'], { cwd: repoDir, env });
  fs.writeFileSync(trackedFile, 'line 1\nline 2\n');
  execFileSync('git', ['add', 'src.ts'], { cwd: repoDir, env });
  execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: repoDir, env });
  fs.writeFileSync(trackedFile, 'line 1\nline 2\nconst data = JSON.parse(input);\n');
}

function installFakeClaude(binDir: string, responsePath: string): void {
  const claudePath = path.join(binDir, 'claude');
  fs.writeFileSync(claudePath, buildFakeClaudeScript(responsePath));
  fs.chmodSync(claudePath, 0o755);
}

function setupRepo(root: string): Setup {
  const setup = {
    repoDir: path.join(root, 'repo'),
    homeDir: path.join(root, 'home'),
    binDir: path.join(root, 'bin'),
    responsePath: path.join(root, 'response.json'),
  };
  makeDirectories(setup);
  initRepoWithUncommittedLine(setup.repoDir, setup.homeDir);
  fs.writeFileSync(path.join(setup.repoDir, 'wf.config.js'), buildConfigContent());
  installFakeClaude(setup.binDir, setup.responsePath);
  return setup;
}

function runReview(setup: Setup, outputPath: string, severity: string) {
  fs.writeFileSync(setup.responsePath, buildReviewJson(severity));
  const env = {
    ...process.env, HOME: setup.homeDir, WF_SKIP_CLI_VERSION_CHECK: '1',
    PATH: `${setup.binDir}${path.delimiter}${process.env.PATH ?? ''}`,
  };
  const result = spawnSync(
    'node',
    [distMainPath, 'issue:review', '-r', setup.repoDir, '-s', '--skip-verification', '-o', outputPath, '-f', 'json'],
    { cwd: setup.repoDir, env, encoding: 'utf-8', maxBuffer: 1024 * 1024 * 10 },
  );
  return { status: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
}

function checkLegacyRun(setup: Setup, outputPath: string): void {
  const { status, output } = runReview(setup, outputPath, 'error');
  if (status === 0) fail('legacy severity run should exit non-zero', output.slice(0, 400));
  else pass(`legacy severity run exits non-zero (${status})`);
  if (/parse code review|could not be corrected|parse error/i.test(output)) pass('output reports the review parse failure');
  else fail('output should report the review parse failure', output.slice(0, 600));
  if (fs.existsSync(outputPath)) fail('no review file should be written for a legacy reply', outputPath);
  else pass('no review file written');
}

function checkControlRun(setup: Setup, outputPath: string): void {
  const { status, output } = runReview(setup, outputPath, 'high');
  if (status === 0) pass('control run with "high" exits 0');
  else fail('control run with "high" should exit 0', output.slice(0, 600));
  if (fs.existsSync(outputPath)) pass('control run writes the review file');
  else fail('control run should write the review file', outputPath);
}

function requireDist(): void {
  if (fs.existsSync(distMainPath)) return;
  fail('dist/main.js must exist before running this smoke test', 'Run `nest build` first.');
  process.exit(1);
}

async function main(): Promise<void> {
  console.log('\nissue:review rejects retired severity words\n');
  requireDist();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-review-legacy-severity-'));
  try {
    const setup = setupRepo(root);
    checkLegacyRun(setup, path.join(root, 'legacy-output.json'));
    checkControlRun(setup, path.join(root, 'control-output.json'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
