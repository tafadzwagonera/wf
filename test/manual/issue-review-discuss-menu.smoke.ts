import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { PtyRunResult, PtyStep } from './support/plan-chat-pty-harness';
import {
  buildReviewResponse, cleanupResolutionHarness, distMainPath, setupResolutionHarness,
} from './support/review-resolution-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();
const harness = setupResolutionHarness('wf-review-discuss-', {
  review: [buildReviewResponse([])], plan: [{ text: 'unused' }], implement: [{ text: 'unused' }],
});

try {
  const outputPath = path.join(harness.tempRoot, 'output.bin');
  const resultPath = path.join(harness.tempRoot, 'result.json');
  const scenarioPath = path.join(harness.tempRoot, 'scenario.json');
  const steps: PtyStep[] = [
    { name: 'discuss', waitFor: 'Discuss the review', send: '\r' },
    { name: 'chat', waitFor: 'turns left', send: 'exit\r' },
    { name: 'exit', waitFor: 'Discuss the review', send: '\u001b[B\r' },
  ];
  fs.writeFileSync(scenarioPath, JSON.stringify({
    argv: ['node', distMainPath, 'issue:review'], cwd: harness.repoDir,
    env: {
      ...process.env, HOME: harness.homeDir, WF_SKIP_CLI_VERSION_CHECK: '1', TERM: 'xterm-256color',
      PATH: `${harness.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
    },
    cols: 160, rows: 40, timeoutSeconds: 90, steps, outputPath, resultPath,
  }));
  const run = spawnSync('python3', ['-I', path.join(__dirname, 'support', 'pty-driver.py'), scenarioPath], {
    encoding: 'utf-8', timeout: 105_000,
  });
  if (!fs.existsSync(resultPath)) throw new Error(`PTY driver failed: ${run.stderr}`);
  const result: PtyRunResult = JSON.parse(fs.readFileSync(resultPath, 'utf-8'));
  const output = fs.readFileSync(outputPath, 'utf-8');
  const success = result.exitCode === 0 && !result.timedOut && !result.failure
    && Boolean(result.marks['exit']) && output.includes('Code review complete');
  if (success) pass('discussion returns to the menu and Exit stage completes the review');
  else fail('discussion menu flow', `${JSON.stringify(result)}\n${output.slice(-3000)}`);
} finally {
  cleanupResolutionHarness(harness);
}

summarise(counts);
