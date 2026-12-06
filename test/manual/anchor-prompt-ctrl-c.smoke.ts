/**
 * Manual Test: Ctrl+C at the anchor-repository prompt behaves as it did before the PromptService change
 *
 * Run: nr test:manual anchor-prompt-ctrl-c.smoke
 * Precondition: yarn build (the CLI runs from dist/)
 *
 * Verifies:
 *   1. dist/main.js is newer than src/bootstrap/confirm-anchor.ts (no stale build)
 *   2. One Ctrl+C: both builds reach the prompt and end on their own with a real exit status
 *   3. One Ctrl+C: the current build's exit status matches the baseline's
 *   4. One Ctrl+C: the current build prints no "Cannot find module", "Unexpected Error" or stack trace
 *   5. One Ctrl+C: neither build prints the decline message or goes past the anchor step
 *
 * One press already ends the process in the baseline, so a second press has no running process to reach.
 *
 * Wire up: the baseline is HEAD built in a git worktree that borrows this repo's node_modules. Both builds run
 * `node <dist>/main.js issue ABC-1 -r api` in a pseudo-terminal (support/pty-driver.py) outside WF_REPOS_DIR.
 * Set WF_SMOKE_KEEP_BASELINE=1 to keep the baseline worktree for the next run.
 * Teardown: temp dirs are removed, and the baseline worktree too unless WF_SMOKE_KEEP_BASELINE=1.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isNewerThan, runCliInPty, type PtyCliResult, type PtyCliStep } from './support/pty-cli-run';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const projectRoot = path.resolve(__dirname, '../..');
const currentMain = path.join(projectRoot, 'dist', 'main.js');
const PROMPT_TEXT = 'Is api the anchor repository?';
const CTRL_C = '\u0003';
const CRASH_PATTERN = /Cannot find module|Unexpected Error|\n\s+at /;
const PAST_ANCHOR_PATTERN = /is not the anchor repository|Fetching|ConfigurationError/;
const shouldKeepBaseline = process.env['WF_SMOKE_KEEP_BASELINE'] === '1';

type Layout = { root: string; reposDir: string; outsideDir: string; wfHome: string };

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) pass(message);
  else fail(message, detail);
};

const git = (args: string[], cwd = projectRoot): string =>
  execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();

const baselineDir = (): string => path.join(os.tmpdir(), `wf-anchor-ctrlc-baseline-${git(['rev-parse', '--short', 'HEAD'])}`);

const buildBaseline = (dir: string): string => {
  const baselineMain = path.join(dir, 'dist', 'main.js');
  if (fs.existsSync(baselineMain)) return baselineMain;
  execFileSync('git', ['worktree', 'add', '--detach', dir, 'HEAD'], { cwd: projectRoot, stdio: 'ignore' });
  fs.symlinkSync(path.join(projectRoot, 'node_modules'), path.join(dir, 'node_modules'));
  execFileSync('yarn', ['build'], { cwd: dir, stdio: 'ignore' });
  return baselineMain;
};

const removeBaseline = (dir: string): void => {
  if (shouldKeepBaseline || !fs.existsSync(dir)) return;
  git(['worktree', 'remove', '--force', dir]);
};

const createLayout = (): Layout => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wf-anchor-ctrlc-')));
  const layout = {
    root, reposDir: path.join(root, 'repos'), outsideDir: path.join(root, 'outside'), wfHome: path.join(root, 'wf-home'),
  };
  fs.mkdirSync(path.join(layout.reposDir, 'api'), { recursive: true });
  fs.mkdirSync(layout.outsideDir, { recursive: true });
  for (const dir of ['logs', 'state']) fs.mkdirSync(path.join(layout.wfHome, dir), { recursive: true });
  return layout;
};

const pressCtrlC = (layout: Layout, distMain: string): PtyCliResult => {
  const steps: PtyCliStep[] = [{ name: 'ctrl-c', waitFor: PROMPT_TEXT, send: CTRL_C }];
  return runCliInPty({
    argv: ['node', distMain, 'issue', 'ABC-1', '-r', 'api'],
    cwd: layout.outsideDir,
    env: { ...process.env, WF_REPOS_DIR: layout.reposDir, WF_HOME: layout.wfHome },
    steps,
    workDir: layout.root,
    timeoutSeconds: 30,
  });
};

const describeRun = (label: string, run: PtyCliResult): string =>
  `${label}: exit ${run.exitCode}, timedOut ${run.timedOut}, failure ${run.failure}\n${run.output.slice(-300)}`;

const checkSinglePress = (layout: Layout, baselineMain: string): void => {
  const baseline = pressCtrlC(layout, baselineMain);
  const current = pressCtrlC(layout, currentMain);
  const bothEnded = [baseline, current].every(run => run.failure === null && !run.timedOut && run.exitCode !== null);
  check(bothEnded, 'one Ctrl+C: both builds reach the prompt and end with a real exit status',
    `${describeRun('baseline', baseline)}\n${describeRun('current', current)}`);
  check(current.exitCode === baseline.exitCode, `one Ctrl+C: exit code matches the baseline (${baseline.exitCode})`,
    `current: ${current.exitCode}`);
  check(!CRASH_PATTERN.test(current.output), 'one Ctrl+C: no crash or stack trace', current.output.slice(-400));
  const isStoppedAtAnchor = !PAST_ANCHOR_PATTERN.test(current.output) && !PAST_ANCHOR_PATTERN.test(baseline.output);
  check(isStoppedAtAnchor, 'one Ctrl+C: neither build goes past the anchor step', current.output.slice(-400));
};

const main = (): void => {
  console.log('\n Ctrl+C at the anchor-repository prompt\n');
  check(isNewerThan(currentMain, [path.join(projectRoot, 'src', 'bootstrap', 'confirm-anchor.ts')]),
    'dist/main.js is newer than confirm-anchor.ts', 'run yarn build first');
  const dir = baselineDir();
  const layout = createLayout();
  try {
    const baselineMain = buildBaseline(dir);
    checkSinglePress(layout, baselineMain);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
    removeBaseline(dir);
  }
  summarise(counts);
};

main();
