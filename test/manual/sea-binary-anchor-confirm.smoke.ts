/**
 * Manual Test: the single-file wf binary shows the anchor-repository prompt and handles the answer
 *
 * Run: nr test:manual sea-binary-anchor-confirm.smoke
 * Precondition: yarn build:sea
 *
 * Verifies:
 *   1. dist-bundle/wf is newer than the anchor-confirm sources (no stale binary)
 *   2. Answering "n": the prompt "Is api the anchor repository?" appears
 *   3. Answering "n": "is not the anchor repository" is printed and the exit code is non-zero
 *   4. Answering "n": no "Cannot find module" or "prompt.service" in the output
 *   5. Answering "y": the prompt appears, the run gets past the anchor step and never prints "Cannot find module"
 *
 * Wire up: the real binary runs in a pseudo-terminal (support/pty-driver.py) from a directory outside
 * WF_REPOS_DIR, so the pre-Nest anchor confirm is shown. PATH is /usr/bin:/bin, so neither node nor dist/ is used.
 * Teardown: the temp repos, outside and home directories are removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSeaBinaryBuilt, cleanPath, createTempDir, projectRoot, removeDir, seaBinaryPath } from './support/sea-binary-harness';
import { isNewerThan, runCliInPty, type PtyCliResult } from './support/pty-cli-run';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const PROMPT_TEXT = 'Is api the anchor repository?';
const DECLINED_TEXT = 'is not the anchor repository';
const MISSING_MODULE_PATTERN = /Cannot find module|prompt\.service/;

const anchorSources = [
  'src/bootstrap/confirm-anchor.ts', 'src/bootstrap/lazy-module.ts', 'scripts/sea/sea-entry.ts',
].map(source => path.join(projectRoot, source));

type Layout = { root: string; reposDir: string; outsideDir: string; homeDir: string };

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) pass(message);
  else fail(message, detail);
};

const createLayout = (): Layout => {
  const root = fs.realpathSync(createTempDir('wf-sea-anchor-'));
  const layout = {
    root,
    reposDir: path.join(root, 'repos'),
    outsideDir: path.join(root, 'outside'),
    homeDir: path.join(root, 'home'),
  };
  fs.mkdirSync(path.join(layout.reposDir, 'api'), { recursive: true });
  fs.mkdirSync(layout.outsideDir, { recursive: true });
  for (const dir of ['logs', 'state']) fs.mkdirSync(path.join(layout.homeDir, '.wf', dir), { recursive: true });
  return layout;
};

const answerAnchorPrompt = (layout: Layout, answer: string): PtyCliResult => runCliInPty({
  argv: [seaBinaryPath, 'issue', 'ABC-1', '-r', 'api'],
  cwd: layout.outsideDir,
  env: {
    PATH: cleanPath, HOME: layout.homeDir, WF_REPOS_DIR: layout.reposDir,
    WF_HOME: path.join(layout.homeDir, '.wf'),
  },
  steps: [{ name: 'anchor', waitFor: PROMPT_TEXT, send: answer }],
  workDir: layout.root,
});

const checkDeclined = (layout: Layout): void => {
  const run = answerAnchorPrompt(layout, 'n\r');
  check(run.failure === null, '"n": the anchor prompt appears', run.failure ?? run.output.slice(0, 400));
  const isDeclined = run.output.includes(DECLINED_TEXT) && run.exitCode !== null && run.exitCode !== 0;
  check(isDeclined, '"n": the decline message is printed and the exit code is non-zero',
    `exit: ${run.exitCode}, timedOut: ${run.timedOut}\n${run.output.slice(-400)}`);
  check(!MISSING_MODULE_PATTERN.test(run.output), '"n": no missing-module error', run.output.slice(-400));
};

const checkAccepted = (layout: Layout): void => {
  const run = answerAnchorPrompt(layout, 'y\r');
  check(run.failure === null, '"y": the anchor prompt appears', run.failure ?? run.output.slice(0, 400));
  const isPastAnchor = !run.output.includes(DECLINED_TEXT) && !MISSING_MODULE_PATTERN.test(run.output);
  check(isPastAnchor, '"y": the run gets past the anchor step without a missing-module error',
    run.output.slice(-400));
};

const main = (): void => {
  console.log('\n SEA binary anchor-repository prompt\n');
  assertSeaBinaryBuilt();
  check(isNewerThan(seaBinaryPath, anchorSources), 'dist-bundle/wf is newer than the anchor-confirm sources',
    'run yarn build:sea first');
  const layout = createLayout();
  try {
    checkDeclined(layout);
    checkAccepted(layout);
  } finally {
    removeDir(layout.root);
  }
  summarise(counts);
};

main();
