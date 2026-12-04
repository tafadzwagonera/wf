import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { PtyRunResult, PtyStep } from './support/plan-chat-pty-harness';
import {
  buildReviewResponse, cleanupResolutionHarness, distMainPath, setupResolutionHarness, type ResolutionHarness,
} from './support/review-resolution-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const writeScenario = (harness: ResolutionHarness, steps: PtyStep[]): void => {
  const outputPath = path.join(harness.tempRoot, 'output.bin');
  const resultPath = path.join(harness.tempRoot, 'result.json');
  const scenarioPath = path.join(harness.tempRoot, 'scenario.json');
  fs.writeFileSync(scenarioPath, JSON.stringify({
    argv: ['node', distMainPath, 'issue:review'], cwd: harness.repoDir,
    env: {
      ...process.env, HOME: harness.homeDir, WF_SKIP_CLI_VERSION_CHECK: '1', TERM: 'xterm-256color',
      PATH: `${harness.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
    },
    cols: 160, rows: 40, timeoutSeconds: 90, steps, outputPath, resultPath,
  }));
};

const runPtyScenario = (harness: ResolutionHarness, steps: PtyStep[]): PtyRunResult => {
  const outputPath = path.join(harness.tempRoot, 'output.bin');
  const resultPath = path.join(harness.tempRoot, 'result.json');
  const scenarioPath = path.join(harness.tempRoot, 'scenario.json');
  writeScenario(harness, steps);
  const run = spawnSync('python3', ['-I', path.join(__dirname, 'support', 'pty-driver.py'), scenarioPath], {
    encoding: 'utf-8', timeout: 105_000,
  });
  if (!fs.existsSync(resultPath)) throw new Error(`PTY driver failed: ${run.stderr}`);
  return { ...JSON.parse(fs.readFileSync(resultPath, 'utf-8')), output: fs.readFileSync(outputPath, 'utf-8') };
};

const runScenario = (steps: PtyStep[]): PtyRunResult => {
  const harness = setupResolutionHarness('wf-review-repeat-', {
    review: [buildReviewResponse([])], plan: [{ text: 'unused' }], implement: [{ text: 'unused' }],
  });
  try {
    return runPtyScenario(harness, steps);
  } finally {
    cleanupResolutionHarness(harness);
  }
};

const repeatedDiscussion: PtyStep[] = [
  { name: 'discuss1', waitFor: 'Discuss the review', send: '\r' },
  { name: 'chat1', waitFor: 'turns left', send: 'exit\r' },
  { name: 'discuss2', waitFor: 'Discuss the review', send: '\r' },
  { name: 'chat2', waitFor: 'turns left', send: 'exit\r' },
  { name: 'exit', waitFor: 'Discuss the review', send: '\u001b[B\r' },
];
const immediateExit: PtyStep[] = [
  { name: 'exit', waitFor: 'Discuss the review', send: '\u001b[B\r' },
];

const check = (label: string, result: PtyRunResult, expectedChats: number): void => {
  const chatCount = result.output.split('turns left').length - 1;
  const success = result.exitCode === 0 && !result.timedOut && !result.failure
    && Boolean(result.marks['exit']) && result.output.includes('Exit stage')
    && result.output.includes('Code review complete') && chatCount === expectedChats;
  if (success) pass(label);
  else fail(label, `${JSON.stringify(result)}\n${result.output.slice(-3000)}`);
};

check('two discussions return to the menu before exiting', runScenario(repeatedDiscussion), 2);
check('exit stage completes without opening chat', runScenario(immediateExit), 0);
summarise(counts);
