/**
 * Manual Test: wf config clean asks before deleting in a terminal
 *
 * Run: nr test:manual config-clean-interactive-confirm.smoke
 * Precondition: yarn build (the CLI runs from dist/)
 *
 * Verifies:
 *   1. dist/main.js is newer than src/commands/config-clean.command.ts (no stale build)
 *   2. Answering "n": "Delete 1 session(s)?" is shown with the "(y/N)" default
 *   3. Answering "n": "Aborted." is printed, the exit code is non-zero and the session file is kept
 *   4. Answering "y": "Deleted 1 session(s)" is printed, the exit code is 0 and the session file is removed
 *   5. Pressing Enter only: the default No applies, "Aborted." is printed and the file is kept
 *
 * Overlap: config-clean.smoke.ts covers --force and the non-interactive error; this test covers the prompt.
 * Wire up: the compiled CLI runs in a pseudo-terminal (support/pty-driver.py) with WF_HOME in a temp dir.
 * Teardown: the temp WF_HOME is removed.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildSessionFileName } from '../../src/common/utils/session-file-name';
import { isNewerThan, runCliInPty, type PtyCliResult } from './support/pty-cli-run';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const projectRoot = path.resolve(__dirname, '../..');
const distMain = path.join(projectRoot, 'dist', 'main.js');
const PROMPT_TEXT = 'Delete 1 session(s)?';

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) pass(message);
  else fail(message, detail);
};

const sessionDir = (wfHome: string): string => path.join(wfHome, 'state', 'sessions');

const createSession = (wfHome: string, sessionId: string): string => {
  const now = new Date().toISOString();
  const session = {
    sessionId, ticketKey: 'SMOKE-CONFIRM', toStage: null, action: null, sourceType: null, customPlanRef: null,
    createdAt: now, updatedAt: now, completedAt: null, stages: {},
  };
  fs.mkdirSync(sessionDir(wfHome), { recursive: true });
  const filePath = path.join(sessionDir(wfHome), buildSessionFileName(session));
  fs.writeFileSync(filePath, JSON.stringify(session, null, 2));
  return filePath;
};

const answerPrompt = (wfHome: string, sessionId: string, answer: string): PtyCliResult => runCliInPty({
  argv: ['node', distMain, 'config', 'clean', '--session-id', sessionId],
  cwd: os.tmpdir(),
  env: { ...process.env, WF_HOME: wfHome },
  steps: [{ name: 'confirm', waitFor: PROMPT_TEXT, send: answer }],
  workDir: wfHome,
});

const checkDeclined = (wfHome: string): void => {
  const sessionFile = createSession(wfHome, 'smoke-confirm-no');
  const run = answerPrompt(wfHome, 'smoke-confirm-no', 'n\r');
  check(run.failure === null && run.output.includes('(y/N)'), '"n": the prompt shows the (y/N) default',
    run.failure ?? run.output.slice(0, 400));
  const isAborted = run.output.includes('Aborted.') && run.exitCode !== null && run.exitCode !== 0;
  check(isAborted, '"n": "Aborted." is printed and the exit code is non-zero', `exit: ${run.exitCode}`);
  check(fs.existsSync(sessionFile), '"n": the session file is kept');
};

const checkAccepted = (wfHome: string): void => {
  const sessionFile = createSession(wfHome, 'smoke-confirm-yes');
  const run = answerPrompt(wfHome, 'smoke-confirm-yes', 'y\r');
  const isDeleted = run.output.includes('Deleted 1 session(s)') && run.exitCode === 0;
  check(isDeleted, '"y": "Deleted 1 session(s)" is printed and the exit code is 0',
    `exit: ${run.exitCode}\n${run.output.slice(-400)}`);
  check(!fs.existsSync(sessionFile), '"y": the session file is removed');
};

const checkDefaultNo = (wfHome: string): void => {
  const sessionFile = createSession(wfHome, 'smoke-confirm-enter');
  const run = answerPrompt(wfHome, 'smoke-confirm-enter', '\r');
  check(run.output.includes('Aborted.'), 'Enter only: the default No aborts', run.output.slice(-400));
  check(fs.existsSync(sessionFile), 'Enter only: the session file is kept');
};

const main = (): void => {
  console.log('\n config clean interactive confirm\n');
  const commandSource = path.join(projectRoot, 'src', 'commands', 'config-clean.command.ts');
  check(isNewerThan(distMain, [commandSource]), 'dist/main.js is newer than config-clean.command.ts',
    'run yarn build first');
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-clean-confirm-'));
  try {
    checkDeclined(wfHome);
    checkAccepted(wfHome);
    checkDefaultNo(wfHome);
  } finally {
    fs.rmSync(wfHome, { recursive: true, force: true });
  }
  summarise(counts);
};

main();
