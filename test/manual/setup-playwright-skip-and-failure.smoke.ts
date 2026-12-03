/**
 * Manual smoke test: `wf setup:playwright` exits 0 when the install is skipped or cannot run
 *
 * Run (after `yarn build`): nr test:manual setup-playwright-skip-and-failure.smoke
 *
 * Verifies:
 *   1. With WF_SKIP_PLAYWRIGHT_INSTALL=1 the command exits 0 and prints the skip reason
 *   2. The skip run leaves a pre-seeded .wf-playwright-version unchanged
 *   3. With no npm or npx on PATH the command exits 0 and names `npm was not found on PATH`
 *   4. Neither run leaves .install.lock under <home>/.wf/playwright/
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const distMain = path.join(__dirname, '../../dist/main.js');

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) pass(message);
  else fail(message, detail);
};

const runSetup = (homeDir: string, pathValue: string, extraEnv: Record<string, string>) => {
  const env = { PATH: pathValue, HOME: homeDir, WF_SKIP_CLI_VERSION_CHECK: '1', ...extraEnv };
  const result = spawnSync(process.execPath, [distMain, 'setup:playwright'], {
    cwd: os.tmpdir(), encoding: 'utf-8', env, timeout: 60_000,
  });
  return { exitCode: result.status, output: stripVTControlCharacters(`${result.stdout ?? ''}\n${result.stderr ?? ''}`) };
};

function checkSkipRun(homeDir: string, installDir: string): void {
  const versionFile = path.join(installDir, '.wf-playwright-version');
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(versionFile, '1.0.0');
  const result = runSetup(homeDir, '/usr/bin:/bin', { WF_SKIP_PLAYWRIGHT_INSTALL: '1' });
  check(result.exitCode === 0, 'skip run exits 0', `exit ${result.exitCode}: ${result.output.slice(0, 400)}`);
  check(result.output.includes('WF_SKIP_PLAYWRIGHT_INSTALL=1'), 'skip run prints the skip reason', result.output.slice(0, 400));
  check(fs.readFileSync(versionFile, 'utf-8') === '1.0.0', 'skip run leaves the version file unchanged');
  check(!fs.existsSync(path.join(installDir, '.install.lock')), 'skip run leaves no install lock');
}

function checkNoNpmRun(homeDir: string, installDir: string, toolDir: string): void {
  fs.symlinkSync(process.execPath, path.join(toolDir, 'node'));
  const result = runSetup(homeDir, toolDir, {});
  check(result.exitCode === 0, 'no-npm run exits 0', `exit ${result.exitCode}: ${result.output.slice(0, 400)}`);
  check(result.output.includes('npm was not found on PATH'), 'no-npm run names npm', result.output.slice(0, 400));
  check(!fs.existsSync(path.join(installDir, '.install.lock')), 'no-npm run leaves no install lock');
}

function main(): void {
  console.log('\n setup:playwright skip and failure paths\n');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-setup-playwright-'));
  const homeDir = path.join(tempRoot, 'home');
  const toolDir = path.join(tempRoot, 'tools');
  fs.mkdirSync(homeDir);
  fs.mkdirSync(toolDir);
  const installDir = path.join(homeDir, '.wf', 'playwright');
  try {
    checkSkipRun(homeDir, installDir);
    checkNoNpmRun(homeDir, installDir, toolDir);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
  summarise(counts);
}

main();
