/**
 * Manual smoke test: the UI probe planning call tells the planner to confirm routes with curl before using them
 *
 * Run (after `yarn build && yarn playwright:install`): nr test:manual issue-review-ui-verification-route-check.smoke
 *
 * Scenario: a user runs `issue:review --verify-ui` through the compiled CLI on an uncommitted edit in a temp git
 * repo. A fake `claude` on PATH answers the probe-planning call and the main review call. The test reads the probe
 * call the fake recorded and checks the planner instructions about routes.
 *
 * Verifies:
 *   1. The review exits 0 and exactly one call carries the probe-plan schema
 *   2. The probe prompt tells the planner to request each route with curl
 *   3. The probe prompt drops routes that return 404 or whose body shows a page-not-found message
 *   4. The probe prompt forbids invented record names and unconfirmed scenarios
 *   5. The probe call's system prompt allows read-only GET requests
 *   6. The probe call allows the Bash tool
 *
 * Wire up: support/review-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME).
 * Teardown: the harness temp root is removed via cleanupReviewHarness.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  cleanupReviewHarness, countReviewSpawns, readAllowedTools, readReviewPrompt, runReviewCli, setupReviewHarness,
  type ReviewHarness,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';
import { restoreEnv, withEnv } from '../../src/common/testing/env';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const probePlan = {
  scenarios: [{
    name: 'title',
    route: '/',
    steps: [{ action: 'expectText', text: 'hello there' }, { action: 'screenshot' }],
  }],
};

const review = { summary: 'Route check smoke review', issues: [], suggestions: [], approved: true };

const serverSource = [
  "const http = require('node:http');",
  "const port = Number(process.argv[process.argv.indexOf('--port') + 1]);",
  "http.createServer((req, res) => res.end('<h1 data-testid=\"title\">hello there</h1>')).listen(port, '127.0.0.1');",
  '',
].join('\n');

const resolveBrowsersPath = (): string => {
  if (process.env['PLAYWRIGHT_BROWSERS_PATH']) return process.env['PLAYWRIGHT_BROWSERS_PATH'];
  return process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
    : path.join(os.homedir(), '.cache', 'ms-playwright');
};

const setupHarness = (): ReviewHarness => {
  const harness = setupReviewHarness('wf-review-ui-route-check-', review, {
    probePlan, extraReviewConfig: "backend: 'cli'",
  });
  fs.writeFileSync(path.join(harness.repoDir, 'server.js'), serverSource);
  fs.writeFileSync(path.join(harness.repoDir, 'package.json'), JSON.stringify({ scripts: { dev: 'node server.js' } }));
  fs.writeFileSync(path.join(harness.repoDir, 'yarn.lock'), '');
  return harness;
};

const probeCalls = (harness: ReviewHarness): string[] =>
  Array.from({ length: countReviewSpawns(harness) }, (_, index) => readReviewPrompt(harness, index + 1))
    .filter(prompt => prompt.includes('"scenarios"'));

function verifyRouteInstructions(probe: string): void {
  assert('probe prompt asks for a curl request per route', probe.includes('request <baseUrl><route> with curl'));
  assert('probe prompt drops 404 and page-not-found routes',
    probe.includes('drop routes that return 404 or whose body shows a page-not-found message'));
  assert('probe prompt forbids invented record names', probe.includes('Never invent record names'));
  assert('probe prompt drops unconfirmed scenarios',
    probe.includes('leave a scenario out when its route cannot be confirmed'));
}

function verifyProbePermissions(probe: string): void {
  assert('probe system prompt allows read-only GET requests', probe.includes('read-only GET requests'));
  assert('probe call allows the Bash tool', readAllowedTools(probe).split(',').includes('Bash'), readAllowedTools(probe));
}

function main(): void {
  console.log('\n issue:review UI probe route check (precondition: yarn build && yarn playwright:install)\n');
  withEnv({ PLAYWRIGHT_BROWSERS_PATH: resolveBrowsersPath() });
  const harness = setupHarness();
  try {
    const result = runReviewCli(harness, ['--verify-ui', '--silent', '--skip-verification', '--output', 'review.md'], 180_000);
    const calls = probeCalls(harness);
    assert('review exits 0 with exactly one probe call', result.exitCode === 0 && calls.length === 1,
      `exit ${result.exitCode}, probe calls ${calls.length}: ${stripVTControlCharacters(result.output).slice(0, 600)}`);
    const probe = calls[0] ?? '';
    verifyRouteInstructions(probe);
    verifyProbePermissions(probe);
  } finally {
    cleanupReviewHarness(harness);
    restoreEnv();
  }
  summarise(counts);
}

main();
