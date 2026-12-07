/**
 * Manual smoke test: UI verification dismisses a dialog that mounts several seconds after the page loads
 *
 * Run (after `yarn build && yarn playwright:install`): nr test:manual issue-review-ui-verification-late-dialog.smoke
 *
 * Scenario: a user configures `verifyUi.dismissSelectors` for an icon-only close button and reviews an uncommitted
 * edit through the compiled CLI. The page served by `serve.command` mounts a covering dialog and the only button the
 * scenario clicks five seconds after load, the way a post-hydration prompt does. A fake `claude` answers the probe
 * call with a scenario that clicks the button and expects the text it writes.
 *
 * Verifies:
 *   1. The review exits 0
 *   2. The scenario result.json status is passed, so the late dialog was dismissed before the click
 *   3. The final snapshot no longer lists the dialog
 *   4. On a page that never shows a dialog the same config passes without waiting for the selector to appear
 *   5. When closing the first dialog mounts a second one, both are dismissed and the scenario passes
 *   6. A dialog that takes 1.5 seconds to animate closed is dismissed and the scenario passes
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
  cleanupReviewHarness, runReviewCli, setupReviewHarness, type ReviewHarness, type ReviewRunResult,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';
import { restoreEnv, withEnv } from '../../src/common/testing/env';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const DIALOG_DELAY_IN_MS = 5000;

const pageHtml = [
  '<body><script>',
  'setTimeout(() => {',
  "  document.body.insertAdjacentHTML('beforeend',",
  `    '<button id="go">Go</button><div role="dialog" style="position:fixed;inset:0;background:#fff">`,
  `<button aria-label="Close"></button></div>');`,
  "  document.querySelector('[aria-label=Close]').onclick = () => document.querySelector('[role=dialog]').remove();",
  "  document.getElementById('go').onclick = () => { document.body.insertAdjacentHTML('beforeend', '<p>clicked</p>'); };",
  `}, ${DIALOG_DELAY_IN_MS});`,
  '</script></body>',
].join('');

const chainedDialogPageHtml = [
  '<body><script>',
  'const dialog = label => `<div role="dialog" style="position:fixed;inset:0;background:#fff">',
  '<button aria-label="Close" data-label="${label}"></button></div>`;',
  'const mountFirst = () => {',
  "  document.body.insertAdjacentHTML('beforeend', '<button id=go>Go</button>' + dialog('first'));",
  "  document.getElementById('go').onclick = () => document.body.insertAdjacentHTML('beforeend', '<p>clicked</p>');",
  "  document.querySelector('[data-label=first]').onclick = () => {",
  "    document.querySelector('[role=dialog]').remove();",
  "    document.body.insertAdjacentHTML('beforeend', dialog('second'));",
  "    document.querySelector('[data-label=second]').onclick = () => document.querySelector('[role=dialog]').remove();",
  '  };',
  '};',
  `setTimeout(mountFirst, ${DIALOG_DELAY_IN_MS});`,
  '</script></body>',
].join('\n');

const slowClosingDialogPageHtml = [
  '<body><style>.closing button{transition:transform 1.5s;transform:translateX(40px)}</style>',
  '<button id=go>Go</button>',
  '<div role="dialog" style="position:fixed;inset:0;background:#fff"><button aria-label="Close"></button></div>',
  '<script>',
  "document.getElementById('go').onclick = () => document.body.insertAdjacentHTML('beforeend', '<p>clicked</p>');",
  "document.querySelector('[aria-label=Close]').onclick = () => {",
  "  const dialog = document.querySelector('[role=dialog]');",
  "  dialog.classList.add('closing');",
  '  setTimeout(() => dialog.remove(), 1500);',
  '};',
  '</script></body>',
].join('');

const noDialogPageHtml = [
  '<body><button id="go" onclick="document.body.insertAdjacentHTML(',
  "'beforeend', '<p>clicked</p>')\">Go</button></body>",
].join('');

const MAX_NO_DIALOG_DURATION_IN_MS = 8000;

const serverSource = (port: number, html: string): string => [
  "const http = require('node:http');",
  `http.createServer((req, res) => res.end(${JSON.stringify(html)})).listen(${port}, '127.0.0.1');`,
  '',
].join('\n');

const probePlan = {
  scenarios: [{
    name: 'late dialog',
    route: '/',
    steps: [{ action: 'click', selector: '#go' }, { action: 'expectText', text: 'clicked' }],
  }],
};

const review = { summary: 'Late dialog smoke review', issues: [], suggestions: [], approved: true };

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
  + 'readyTimeoutMs: 30000 }, '
  + `scenarioTimeoutMs: 40000, dismissSelectors: ['[role=dialog] button[aria-label="Close"]'] }`;

const evidenceDir = (harness: ReviewHarness): string =>
  path.join(harness.homeDir, '.wf', path.basename(harness.repoDir), 'review-evidence', 'latest');

type ScenarioResult = { status?: string; durationMs?: number };

type ScenarioRun = { scenario: ScenarioResult; snapshot: string; output: string; exitCode: number | null };

const readIfExists = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '');

const collectRun = (harness: ReviewHarness, result: ReviewRunResult): ScenarioRun => {
  const scenarioDir = path.join(evidenceDir(harness), 'late-dialog');
  return {
    scenario: JSON.parse(readIfExists(path.join(scenarioDir, 'result.json')) || '{}'),
    snapshot: readIfExists(path.join(scenarioDir, 'snapshot-final.txt')),
    output: stripVTControlCharacters(result.output),
    exitCode: result.exitCode,
  };
};

const runScenario = async (html: string): Promise<ScenarioRun> => {
  const port = await findFreePort();
  const harness = setupReviewHarness('wf-review-ui-late-dialog-', review, {
    probePlan, extraReviewConfig: buildUiConfig(port),
  });
  try {
    fs.writeFileSync(path.join(harness.repoDir, 'server.js'), serverSource(port, html));
    const args = ['--silent', '--skip-verification', '--output', 'review.md'];
    return collectRun(harness, runReviewCli(harness, args, 240_000));
  } finally {
    cleanupReviewHarness(harness);
  }
};

const verifyLateDialog = async (): Promise<void> => {
  const late = await runScenario(pageHtml);
  assert('review exits 0', late.exitCode === 0, late.output.slice(0, 800));
  assert('scenario passed after the late dialog was dismissed', late.scenario.status === 'passed',
    JSON.stringify(late.scenario));
  assert('final snapshot no longer lists the dialog', !late.snapshot.includes('dialog'), late.snapshot.slice(0, 400));
};

const verifyNoDialog = async (): Promise<void> => {
  const none = await runScenario(noDialogPageHtml);
  assert('scenario passes on a page without a dialog', none.scenario.status === 'passed', JSON.stringify(none.scenario));
  assert('a page without a dialog does not wait for the selector',
    (none.scenario.durationMs ?? Number.POSITIVE_INFINITY) < MAX_NO_DIALOG_DURATION_IN_MS,
    String(none.scenario.durationMs));
};

const verifyChainedDialogs = async (): Promise<void> => {
  const chained = await runScenario(chainedDialogPageHtml);
  assert('scenario passes when a second dialog mounts after the first closes', chained.scenario.status === 'passed',
    JSON.stringify(chained.scenario));
  assert('no dialog remains after both are dismissed', !chained.snapshot.includes('dialog'), chained.snapshot.slice(0, 400));
};

const verifySlowClosingDialog = async (): Promise<void> => {
  const slow = await runScenario(slowClosingDialogPageHtml);
  assert('a slowly closing dialog is dismissed and the click lands', slow.scenario.status === 'passed',
    JSON.stringify(slow.scenario));
};

async function main(): Promise<void> {
  console.log('\n issue:review late dialog dismissal (precondition: yarn build && yarn playwright:install)\n');
  withEnv({ PLAYWRIGHT_BROWSERS_PATH: resolveBrowsersPath() });
  try {
    await verifyLateDialog();
    await verifyNoDialog();
    await verifyChainedDialogs();
    await verifySlowClosingDialog();
  } finally {
    restoreEnv();
  }
  summarise(counts);
}

main();
