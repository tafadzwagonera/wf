/**
 * Manual smoke test: the planner's tool calls are printed while UI verification plans scenarios
 *
 * Run (after `yarn build && yarn playwright:install`):
 *   nr test:manual issue-review-ui-verification-planner-progress.smoke
 *
 * Scenario: a user runs `issue:review --verify-ui` through the compiled CLI on an uncommitted edit in a temp git
 * repo. A fake `claude` answers the probe-planning call with a `Bash` tool call running `curl`, then the plan. The
 * printed output must show that tool call before the scenarios run, and `--silent` must hide it.
 *
 * Verifies:
 *   1. The review exits 0
 *   2. The output has a `Running: Bash(curl -s http://localhost:` line
 *   3. That line comes before `[ui-verification] running 1 scenario(s)`
 *   4. It appears once, so the main review turn does not repeat it
 *   5. With `--silent` the line is absent
 *
 * Wire up: support/review-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME).
 * Teardown: the harness temp root is removed via cleanupReviewHarness.
 */
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { cleanupReviewHarness, runReviewCli, setupReviewHarness } from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';
import { restoreEnv, withEnv } from '../../src/common/testing/env';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const TOOL_LINE_PREFIX = 'Running: Bash(curl -s http://localhost:';
const RUNNING_LINE = '[ui-verification] running 1 scenario(s)';

const probePlan = {
  scenarios: [{
    name: 'title',
    route: '/',
    steps: [{ action: 'expectText', text: 'hello there' }, { action: 'screenshot' }],
  }],
};

const review = { summary: 'Planner progress smoke review', issues: [], suggestions: [], approved: true };

const serverSource = (port: number): string => [
  "const http = require('node:http');",
  `http.createServer((req, res) => res.end('<h1>hello there</h1>')).listen(${port}, '127.0.0.1');`,
  '',
].join('\n');

const resolveBrowsersPath = (): string => {
  if (process.env['PLAYWRIGHT_BROWSERS_PATH']) return process.env['PLAYWRIGHT_BROWSERS_PATH'];
  return process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
    : path.join(os.homedir(), '.cache', 'ms-playwright');
};

const findFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

const buildUiConfig = (port: number): string =>
  `backend: 'cli', verifyUi: { serve: { command: 'node server.js', url: 'http://127.0.0.1:${port}', `
  + 'readyTimeoutMs: 30000 }, scenarioTimeoutMs: 30000 }';

const runReview = async (extraArgs: string[]): Promise<{ exitCode: number | null; output: string }> => {
  const port = await findFreePort();
  const harness = setupReviewHarness('wf-review-ui-planner-progress-', review, {
    probePlan, probeToolCommand: `curl -s http://localhost:${port}/`, extraReviewConfig: buildUiConfig(port),
  });
  try {
    fs.writeFileSync(path.join(harness.repoDir, 'server.js'), serverSource(port));
    const result = runReviewCli(harness, [...extraArgs, '--skip-verification', '--output', 'review.md'], 240_000);
    return { exitCode: result.exitCode, output: stripVTControlCharacters(result.output) };
  } finally {
    cleanupReviewHarness(harness);
  }
};

const countOccurrences = (text: string, part: string): number => text.split(part).length - 1;

const verifyPrinted = async (): Promise<void> => {
  const { exitCode, output } = await runReview(['--verify-ui']);
  assert('review exits 0', exitCode === 0, output.slice(0, 800));
  assert('the planner curl call is printed', output.includes(TOOL_LINE_PREFIX), output.slice(0, 800));
  const toolIndex = output.indexOf(TOOL_LINE_PREFIX);
  const isBeforeScenarios = output.includes(RUNNING_LINE) && toolIndex < output.indexOf(RUNNING_LINE);
  assert('the curl line comes before the scenarios run', isBeforeScenarios, output.slice(0, 800));
  assert('the curl line appears once', countOccurrences(output, TOOL_LINE_PREFIX) === 1,
    String(countOccurrences(output, TOOL_LINE_PREFIX)));
};

const verifySilent = async (): Promise<void> => {
  const { output } = await runReview(['--verify-ui', '--silent']);
  assert('--silent hides the curl line', !output.includes(TOOL_LINE_PREFIX), output.slice(0, 800));
};

async function main(): Promise<void> {
  console.log('\n issue:review planner progress (precondition: yarn build && yarn playwright:install)\n');
  withEnv({ PLAYWRIGHT_BROWSERS_PATH: resolveBrowsersPath() });
  try {
    await verifyPrinted();
    await verifySilent();
  } finally {
    restoreEnv();
  }
  summarise(counts);
}

main();
