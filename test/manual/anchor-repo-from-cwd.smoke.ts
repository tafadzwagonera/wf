/**
 * Manual Test Script for anchor repo resolution from cwd
 *
 * Run: nr test:manual anchor-repo-from-cwd.smoke
 *
 * Verifies that:
 *   1. Inside a WF_REPOS_DIR child with no -r, no anchor warning or error is raised
 *   2. Outside any repos dir, non-TTY, with -r, a warning is printed and logged at WARN level
 *   3. From a directory nested below a repos dir child, the run exits non-zero and logs at ERROR level
 *   4. Any other command from the nested directory fails the same way, and with -r the message does not say to pass -r
 *   5. From a repo root or an outside dir, non-multi-repo commands and --detect runs are not touched by the anchor step
 *   5. The built confirmAnchor loads inquirer and returns the typed yes/no answer
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const distMain = path.join(__dirname, '../../dist/main.js');
const runTimeoutInMs = 60_000;

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
  logContent: string;
}

function readLog(wfHome: string): string {
  const logDir = path.join(wfHome, 'logs');
  if (!fs.existsSync(logDir)) return '';
  return fs
    .readdirSync(logDir)
    .filter(name => name.startsWith('agent-'))
    .map(name => fs.readFileSync(path.join(logDir, name), 'utf-8'))
    .join('\n');
}

function runCli(args: string[], cwd: string, reposDir: string): CliRun {
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-anchor-home-'));
  const env = { ...process.env, WF_REPOS_DIR: reposDir, WF_HOME: wfHome };
  const options = { cwd, encoding: 'utf-8' as const, stdio: ['ignore', 'pipe', 'pipe'] as const, timeout: runTimeoutInMs, env };
  const { status, stdout, stderr } = spawnSync('node', [distMain, ...args], { ...options, stdio: [...options.stdio] });
  return { status, stdout: stdout ?? '', stderr: stderr ?? '', logContent: readLog(wfHome) };
}

const anchorOrConfigErrorPattern = /ConfigurationError|Run from the repo root|anchor repository|not found\. Searched/;

function check(isOk: boolean, label: string, detail: string): void {
  if (isOk) pass(label);
  else fail(label, detail);
}

function combinedOutput(run: CliRun): string {
  return `${run.stdout}${run.stderr}`;
}

function checkInsideWithoutRepos(reposDir: string, repoRoot: string): void {
  const run = runCli(['issue:plan', '-k', 'ANCHOR-1'], repoRoot, reposDir);
  check(
    !anchorOrConfigErrorPattern.test(combinedOutput(run)),
    'inside repos dir without -r: no anchor or config error',
    combinedOutput(run)
  );
  check(!/\[anchor\]/.test(run.logContent), 'inside repos dir without -r: no anchor entries in agent log', run.logContent);
}

function checkOutsideNonInteractive(reposDir: string): void {
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-anchor-outside-'));
  const run = runCli(['issue:plan', '-k', 'ANCHOR-1', '-r', 'api'], outsideDir, reposDir);
  const failedAnchorPattern = /ConfigurationError|Run from the repo root|not found\. Searched/;
  check(!failedAnchorPattern.test(combinedOutput(run)), 'outside non-TTY: anchor check did not abort the run', combinedOutput(run));
  const warningPattern = /using 'api' \(first -r repo\) as the anchor repository/;
  check(warningPattern.test(run.stderr), 'outside non-TTY: warning printed on stderr', run.stderr);
  check(/\[WARN\] \[anchor\]/.test(run.logContent), 'outside non-TTY: WARN line appended to agent log', run.logContent);
}

function checkNestedDirectory(reposDir: string, repoRoot: string): void {
  const nestedDir = path.join(repoRoot, 'src');
  fs.mkdirSync(nestedDir, { recursive: true });
  const run = runCli(['issue:plan', '-k', 'ANCHOR-1'], nestedDir, reposDir);
  if (run.status !== null && run.status !== 0 && run.stderr.includes('Run from the repo root')) {
    pass('nested dir: exits non-zero with repo root guidance');
  } else {
    fail('nested dir: expected non-zero exit with repo root guidance', `status=${run.status}\n${combinedOutput(run)}`);
  }
  if (/\[ERROR\] \[anchor\]/.test(run.logContent)) {
    pass('nested dir: ERROR line appended to agent log');
  } else {
    fail('nested dir: ERROR line missing from agent log', run.logContent);
  }
}

function checkNestedAppliesToEveryCommand(reposDir: string, repoRoot: string): void {
  const nestedDir = path.join(repoRoot, 'src');
  const other = runCli(['issue:review', '-k', 'ANCHOR-1'], nestedDir, reposDir);
  check(other.status !== 0 && other.stderr.includes('Run from the repo root'), 'nested dir: issue:review also rejected', combinedOutput(other));
  const withRepos = runCli(['issue:review', '-k', 'ANCHOR-1', '-r', 'api'], nestedDir, reposDir);
  const isRejected = withRepos.status !== 0 && withRepos.stderr.includes('Run from the repo root');
  check(isRejected && !withRepos.stderr.includes('or pass -r'), 'nested dir with -r: rejected without suggesting -r', combinedOutput(withRepos));
  const detect = runCli(['issue:plan', '--detect', 'test-infra', '-f', 'json', '-o', 'out.json'], nestedDir, reposDir);
  check(detect.status !== 0 && detect.stderr.includes('Run from the repo root'), 'nested dir: issue:plan --detect also rejected', combinedOutput(detect));
}

function checkNestedInEveryCommand(reposDir: string, repoRoot: string): void {
  checkNestedDirectory(reposDir, repoRoot);
  checkNestedAppliesToEveryCommand(reposDir, repoRoot);
}

function checkNonMultiRepoCommandsUnaffected(reposDir: string, repoRoot: string): void {
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-anchor-unaffected-'));
  const probe = ['--anchor-smoke-probe'];
  const runs = [
    { label: 'repo root', cwd: repoRoot, args: ['issue:review', '-r', 'api', ...probe] },
    { label: 'outside dir', cwd: outsideDir, args: ['issue:review', '-r', 'api', ...probe] },
    { label: 'repo root --detect', cwd: repoRoot, args: ['issue:plan', '--detect', 'test-infra', ...probe] },
    { label: 'outside dir --detect', cwd: outsideDir, args: ['issue:plan', '--detect', 'test-infra', '-r', 'api', ...probe] },
  ];
  for (const { label, cwd, args } of runs) {
    const run = runCli(args, cwd, reposDir);
    const isUntouched = !anchorOrConfigErrorPattern.test(combinedOutput(run)) && !/\[anchor\]/.test(run.logContent);
    check(isUntouched, `${label}: ${args[0]} is unaffected by the anchor step`, combinedOutput(run) + run.logContent);
  }
}

function checkDefaultConfirm(): void {
  const script = "require(process.argv[1]).confirmAnchor('Is api the anchor repository?').then(r => console.log('ANSWER=' + r))";
  const distModule = path.join(__dirname, '../../dist/bootstrap/anchor-repo.js');
  for (const [input, expected] of [['y\n', 'true'], ['n\n', 'false']]) {
    const { stdout } = spawnSync('node', ['-e', script, distModule], { input, encoding: 'utf-8', timeout: runTimeoutInMs });
    check(stdout.includes(`ANSWER=${expected}`), `default confirm: answering ${input.trim()} returns ${expected}`, stdout);
  }
}

function createReposDir(): { reposDir: string; repoRoot: string } {
  const reposDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wf-anchor-repos-')));
  const repoRoot = path.join(reposDir, 'wf');
  fs.mkdirSync(path.join(reposDir, 'api'), { recursive: true });
  fs.mkdirSync(repoRoot, { recursive: true });
  return { reposDir, repoRoot };
}

function main(): void {
  console.log('🧪 Testing anchor repo resolution from cwd\n');
  if (!fs.existsSync(distMain)) {
    fail('dist/main.js missing; run `nest build` first');
    summarise(counts);
    return;
  }
  const { reposDir, repoRoot } = createReposDir();
  checkInsideWithoutRepos(reposDir, repoRoot);
  checkOutsideNonInteractive(reposDir);
  checkNestedInEveryCommand(reposDir, repoRoot);
  checkNonMultiRepoCommandsUnaffected(reposDir, repoRoot);
  checkDefaultConfirm();
  summarise(counts);
}

main();
