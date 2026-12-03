/**
 * Manual smoke test: the single-binary wf reaches the first-run Playwright install for --verify-ui
 *
 * Run: nr test:manual sea-binary-verify-ui-first-run.smoke
 * Precondition: yarn build:sea
 *
 * Verifies:
 *   1. issue:review --verify-ui prints `[ui-verification] installing Playwright` (install skipped by env)
 *   2. The old "not available in the single-binary build" text is gone
 *   3. The embedded driver was extracted to <home>/.wf/bin/ui-probe/ui-probe-driver.js
 *   4. The skip reason mentions WF_SKIP_PLAYWRIGHT_INSTALL=1 and the agent log has no ui-probe-driver.failed
 *   5. With WF_NODE_PATH=/nonexistent the output says `Node.js was not found at WF_NODE_PATH`
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import {
  assertSeaBinaryBuilt, cleanPath, createTempDir, installRecordingFakeClaude, removeDir, seaBinaryPath,
} from './support/sea-binary-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) pass(message);
  else fail(message, detail);
};

const runGit = (cwd: string, args: string[]): void => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
};

const writeRepo = (repoDir: string): void => {
  fs.mkdirSync(repoDir);
  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ scripts: { dev: 'true' } }));
  fs.writeFileSync(path.join(repoDir, 'wf.config.yaml'), [
    'ai:', '  - provider: anthropic', '    model: claude-sonnet-5-5',
    'stages:', '  review:', '    provider: anthropic', '    model: claude-sonnet-5-5', '    backend: cli', '',
  ].join('\n'));
  runGit(repoDir, ['init', '-q']);
  runGit(repoDir, ['config', 'user.email', 'smoke@example.com']);
  runGit(repoDir, ['config', 'user.name', 'Smoke']);
  runGit(repoDir, ['add', '.']);
};

const buildEnv = (tempRoot: string, extraEnv: Record<string, string>): Record<string, string> => ({
  PATH: `${path.join(tempRoot, 'bin')}:${cleanPath}`,
  HOME: path.join(tempRoot, 'home'),
  SEA_RECORD_DIR: path.join(tempRoot, 'records'),
  WF_SKIP_CLI_VERSION_CHECK: '1',
  WF_SKIP_PLAYWRIGHT_INSTALL: '1',
  ...extraEnv,
});

const runReview = (tempRoot: string, extraEnv: Record<string, string>): string => {
  const repoDir = path.join(tempRoot, 'repo');
  const result = spawnSync(seaBinaryPath, ['issue:review', '--verify-ui', '-r', repoDir], {
    cwd: tempRoot, encoding: 'utf-8', timeout: 120_000, env: buildEnv(tempRoot, extraEnv),
  });
  return stripVTControlCharacters(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
};

const readAgentLogs = (homeDir: string): string => {
  const logDir = path.join(homeDir, '.wf', 'logs');
  if (!fs.existsSync(logDir)) return '';
  return fs.readdirSync(logDir).map(file => fs.readFileSync(path.join(logDir, file), 'utf-8')).join('\n');
};

function checkFirstRun(tempRoot: string): void {
  const output = runReview(tempRoot, { WF_NODE_PATH: process.execPath });
  const homeDir = path.join(tempRoot, 'home');
  check(output.includes('[ui-verification] installing Playwright'), 'prints the first-run install line', output.slice(0, 600));
  check(!output.includes('not available in the single-binary build'), 'the old single-binary message is gone');
  check(fs.existsSync(path.join(homeDir, '.wf', 'bin', 'ui-probe', 'ui-probe-driver.js')), 'the driver was extracted');
  check(output.includes('WF_SKIP_PLAYWRIGHT_INSTALL=1'), 'the skip reason names the env switch', output.slice(0, 600));
  check(!readAgentLogs(homeDir).includes('ui-probe-driver.failed'), 'the agent log has no driver failure');
}

function checkMissingNode(tempRoot: string): void {
  const output = runReview(tempRoot, { WF_NODE_PATH: '/nonexistent/node' });
  check(output.includes('Node.js was not found at WF_NODE_PATH'), 'a bad WF_NODE_PATH is reported plainly', output.slice(0, 600));
}

function setupWorkspace(tempRoot: string): void {
  fs.mkdirSync(path.join(tempRoot, 'bin'));
  fs.mkdirSync(path.join(tempRoot, 'records'));
  fs.mkdirSync(path.join(tempRoot, 'home', '.wf', 'playwright'), { recursive: true });
  installRecordingFakeClaude(path.join(tempRoot, 'bin'));
  writeRepo(path.join(tempRoot, 'repo'));
}

function main(): void {
  console.log('\n SEA binary: --verify-ui first run\n');
  assertSeaBinaryBuilt();
  const tempRoot = createTempDir('wf-sea-verify-ui-');
  try {
    setupWorkspace(tempRoot);
    checkFirstRun(tempRoot);
    checkMissingNode(tempRoot);
  } finally {
    removeDir(tempRoot);
  }
  summarise(counts);
}

main();
