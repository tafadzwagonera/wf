/**
 * Manual smoke test: issue:review runs Playwright UI verification through the Claude CLI backend
 *
 * Run (after `yarn build && yarn playwright:install`): nr test:manual issue-review-ui-verification-cli.smoke
 *
 * Scenario: a user has `stages.review.verifyUi.serve` configured and reviews an uncommitted edit in a temp git repo
 * through the compiled CLI. A fake `claude` binary answers the read-only probe-planning call with one scenario and
 * the main review call with an issue that cites a screenshot. wf starts a tiny static server from the config, runs
 * the scenario in Chromium, hands the evidence folder to the review turn, and stops the server afterwards. A second
 * run with `backend: 'agent'` must skip with one logged reason and make no probe call.
 *
 * Verifies:
 *   1. The command exits 0 and exactly one extra claude call carries a `--json-schema` containing "scenarios"
 *   2. That probe call uses `--permission-mode plan`, tools Read,Glob,Grep,Bash,Skill and names the base URL
 *   3. The main review call has `--add-dir <...>/review-evidence/latest` and the UI verification evidence section
 *   4. scenario files exist (result.json status passed, console.json, screenshot-1.png, snapshot-1.txt)
 *   5. The written review has `UI evidence: title/screenshot-1.png` and the issue is not marked unverified
 *   6. The dev-server port no longer answers after the command exits
 *   7. With `backend: 'agent'` no probe call is made and the agent log contains `ui-verification.skip`
 *   8. With only `backend: 'cli'`, `--verify-ui` infers `yarn dev --port 47193` from package.json, prints it, keeps a
 *      screenshot-final.png, and sends one probe call naming http://localhost:47193
 *   9. Without the flag and without `verifyUi`, no probe call is made and no `[ui-verification]` line prints
 *  10. The old `ui` config key fails the review with a message naming `stages.review.verifyUi`
 *
 * Wire up: support/review-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME).
 * Teardown: the harness temp root is removed via cleanupReviewHarness.
 */
import * as fs from 'node:fs';
import * as net from 'node:net';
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

const serverSource = (port: number): string => [
  "const http = require('node:http');",
  `http.createServer((req, res) => res.end('<h1 data-testid="title">hello there</h1>')).listen(${port}, '127.0.0.1');`,
  '',
].join('\n');

const probePlan = {
  scenarios: [{
    name: 'title',
    route: '/',
    steps: [{ action: 'expectText', text: 'hello there' }, { action: 'screenshot' }],
  }],
};

const review = {
  summary: 'UI smoke review',
  issues: [{
    severity: 'warning', risk: 0.9, message: 'Title copy changed', file: 'greeter.js', line: 1,
    uiEvidence: [{ scenario: 'title', file: 'screenshot-1.png', note: 'heading renders' }],
  }],
  suggestions: [],
  approved: true,
};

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

const answers = (url: string): Promise<boolean> =>
  fetch(url, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false);

const buildUiConfig = (port: number, backend: 'cli' | 'agent'): string =>
  `backend: '${backend}', verifyUi: { serve: { command: 'node server.js', url: 'http://127.0.0.1:${port}', readyTimeoutMs: 30000 }, scenarioTimeoutMs: 30000 }`;

const setupHarness = async (backend: 'cli' | 'agent'): Promise<{ harness: ReviewHarness; port: number }> => {
  const port = await findFreePort();
  const harness = setupReviewHarness('wf-review-ui-verification-', review, {
    probePlan, extraReviewConfig: buildUiConfig(port, backend),
  });
  fs.writeFileSync(path.join(harness.repoDir, 'server.js'), serverSource(port));
  return { harness, port };
};

const callsWithSchema = (harness: ReviewHarness): number[] =>
  Array.from({ length: countReviewSpawns(harness) }, (_, index) => index + 1)
    .filter(call => readReviewPrompt(harness, call).includes('"scenarios"'));

const evidenceDir = (harness: ReviewHarness): string =>
  path.join(harness.homeDir, '.wf', path.basename(harness.repoDir), 'review-evidence', 'latest');

function verifyProbeCall(harness: ReviewHarness, baseUrl: string): void {
  const probeCalls = callsWithSchema(harness);
  assert('exactly one call carries the probe-plan schema', probeCalls.length === 1, `calls: ${probeCalls.join(',')}`);
  const probe = readReviewPrompt(harness, probeCalls[0] ?? 0);
  assert('probe call uses plan mode', probe.includes('--permission-mode\nplan'), probe.slice(0, 400));
  assert('probe call allows only read-only tools', readAllowedTools(probe) === 'Read,Glob,Grep,Bash,Skill', readAllowedTools(probe));
  assert('probe prompt names the base URL', probe.includes(baseUrl), baseUrl);
}

function verifyMainCall(harness: ReviewHarness): void {
  const main = Array.from({ length: countReviewSpawns(harness) }, (_, index) => readReviewPrompt(harness, index + 1))
    .find(prompt => prompt.includes('## UI verification evidence'));
  assert('main review prompt carries the evidence section', main !== undefined);
  assert('main review call adds the evidence folder', (main ?? '').includes(`--add-dir\n${evidenceDir(harness)}`),
    (main ?? '').slice(0, 600));
}

function verifyEvidenceFiles(harness: ReviewHarness): void {
  const scenarioDir = path.join(evidenceDir(harness), 'title');
  for (const file of ['result.json', 'console.json', 'screenshot-1.png', 'snapshot-1.txt']) {
    assert(`evidence file ${file} exists`, fs.existsSync(path.join(scenarioDir, file)));
  }
  const result = JSON.parse(fs.readFileSync(path.join(scenarioDir, 'result.json'), 'utf-8'));
  assert('scenario result is passed', result.status === 'passed', JSON.stringify(result));
}

function verifyArtifact(harness: ReviewHarness): void {
  const artifact = path.join(harness.homeDir, '.wf', path.basename(harness.repoDir), 'review.md');
  const content = fs.existsSync(artifact) ? fs.readFileSync(artifact, 'utf-8') : '';
  assert('review output cites the UI evidence', content.includes('UI evidence: title/screenshot-1.png'), content.slice(0, 600));
  assert('the cited issue is not demoted', !content.includes('unverified'), content.slice(0, 600));
}

async function runCliScenario(): Promise<void> {
  const { harness, port } = await setupHarness('cli');
  try {
    const result = runReviewCli(harness, ['--silent', '--skip-verification', '--output', 'review.md'], 180_000);
    assert('review exits 0', result.exitCode === 0, stripVTControlCharacters(result.output).slice(0, 800));
    verifyProbeCall(harness, `http://127.0.0.1:${port}`);
    verifyMainCall(harness);
    verifyEvidenceFiles(harness);
    verifyArtifact(harness);
    assert('the dev server port is released after exit', !(await answers(`http://127.0.0.1:${port}`)));
  } finally {
    cleanupReviewHarness(harness);
  }
}

async function runAgentScenario(): Promise<void> {
  const { harness } = await setupHarness('agent');
  try {
    runReviewCli(harness, ['--silent', '--skip-verification'], 120_000);
    assert('agent backend makes no probe call', callsWithSchema(harness).length === 0);
    const logDir = path.join(harness.homeDir, '.wf', 'logs');
    const logs = fs.readdirSync(logDir).map(file => fs.readFileSync(path.join(logDir, file), 'utf-8')).join('\n');
    assert('agent log records ui-verification.skip', logs.includes('ui-verification.skip'), logs.slice(-600));
  } finally {
    cleanupReviewHarness(harness);
  }
}

const INFERRED_PORT = 47193;

const inferredServerSource = [
  "const http = require('node:http');",
  "const port = Number(process.argv[process.argv.indexOf('--port') + 1]);",
  "http.createServer((req, res) => res.end('<h1 data-testid=\"title\">hello there</h1>')).listen(port, '127.0.0.1');",
  '',
].join('\n');

const setupInferredHarness = (extraReviewConfig?: string): ReviewHarness => {
  const harness = setupReviewHarness('wf-review-ui-verify-flag-', review, { probePlan, extraReviewConfig });
  fs.writeFileSync(path.join(harness.repoDir, 'server.js'), inferredServerSource);
  fs.writeFileSync(path.join(harness.repoDir, 'package.json'), JSON.stringify({ scripts: { dev: 'node server.js' } }));
  fs.writeFileSync(path.join(harness.repoDir, 'yarn.lock'), '');
  return harness;
};

async function runVerifyUiFlagScenario(): Promise<void> {
  const harness = setupInferredHarness();
  try {
    const result = runReviewCli(harness, ['--verify-ui', '--skip-verification', '--output', 'review.md'], 180_000);
    const output = stripVTControlCharacters(result.output);
    assert('--verify-ui review exits 0', result.exitCode === 0, output.slice(0, 800));
    assert('the inferred command is printed', output.includes(`[ui-verification] serving with: yarn dev --port ${INFERRED_PORT}`),
      output.slice(0, 800));
    verifyProbeCall(harness, `http://localhost:${INFERRED_PORT}`);
    assert('screenshot-final.png is kept', fs.existsSync(path.join(evidenceDir(harness), 'title', 'screenshot-final.png')));
    assert('the inferred dev-server port is released', !(await answers(`http://127.0.0.1:${INFERRED_PORT}`)));
  } finally {
    cleanupReviewHarness(harness);
  }
}

function runNoFlagScenario(): void {
  const harness = setupInferredHarness();
  try {
    const result = runReviewCli(harness, ['--skip-verification', '--output', 'review.md'], 120_000);
    const output = stripVTControlCharacters(result.output);
    assert('review without the flag exits 0', result.exitCode === 0, output.slice(0, 800));
    assert('no probe call without the flag', callsWithSchema(harness).length === 0);
    assert('no [ui-verification] line without the flag', !output.includes('[ui-verification]'), output.slice(0, 800));
  } finally {
    cleanupReviewHarness(harness);
  }
}

function runOldKeyScenario(): void {
  const harness = setupInferredHarness("ui: { serve: { command: 'node server.js' } }");
  try {
    const result = runReviewCli(harness, ['--skip-verification'], 120_000);
    const output = stripVTControlCharacters(result.output);
    assert('the old ui key fails the review', result.exitCode === 1, `exit ${result.exitCode}: ${output.slice(0, 600)}`);
    assert('the failure names stages.review.verifyUi', output.includes('stages.review.verifyUi'), output.slice(0, 600));
  } finally {
    cleanupReviewHarness(harness);
  }
}

async function main(): Promise<void> {
  console.log('\n issue:review UI verification (precondition: yarn build && yarn playwright:install)\n');
  withEnv({ PLAYWRIGHT_BROWSERS_PATH: resolveBrowsersPath() });
  try {
    await runCliScenario();
    await runAgentScenario();
    await runVerifyUiFlagScenario();
    runNoFlagScenario();
    runOldKeyScenario();
  } finally {
    restoreEnv();
  }
  summarise(counts);
}

main();
