/**
 * Manual smoke test (live): the real Codex CLI accepts wf's wf_investigator `-c` overrides on `exec resume`
 *
 * Run (after `yarn build`; costs real Codex usage): nr test:manual codex-resume-role-overrides-live.smoke
 *
 * Scenario: `node dist/main.js issue:review --silent --skip-verification` with the review stage on the real Codex
 * CLI backend, on an uncommitted change built to draw several warnings. When the review dispatches fewer
 * investigators than its warnings need, wf resumes the Codex session with the role overrides; a rejected `-c` on
 * resume would surface as `review.delegation.retry-failed`. When no shortfall occurs the resume checks are SKIPPED,
 * never counted as passes.
 *
 * Config under test:
 *   stages: { review: { provider: 'openai', backend: 'cli', model: DEFAULT_OPENAI_MECHANICAL_MODEL } }
 *
 * Verify:
 *   1. `codex --version` reports a version and `codex exec resume --help` lists `-c, --config`.
 *   2. The review command exits 0.
 *   3. The wf log records `review.delegation.count required=N seen=M`; when it also has
 *      `review.delegation.shortfall`, it has no `review.delegation.retry-failed` line.
 *   4. No `wf-codex-role-*.toml` created during the run remains in os.tmpdir().
 *
 * Wire up: support/review-cli-harness.ts for the temp repo and isolated HOME/WF_HOME; the real `codex` on PATH with
 * CODEX_HOME pinned to the user's real `~/.codex` so its auth still loads. Requires `yarn build`.
 * Teardown: the harness temp root is removed and the environment restored.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULT_OPENAI_MECHANICAL_MODEL } from '../../src/common/constants';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { colors } from './support/colors';
import {
  cleanupReviewHarness, distMainPath, readWfLog, runReview, setupReviewHarness, type ReviewHarness,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const REVIEW_TIMEOUT_IN_MS = 15 * 60 * 1000;
const ROLE_FILE_PATTERN = /^wf-codex-role-.+\.toml$/;

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const skip = (label: string, reason: string): void => {
  console.log(colors.bold(`  SKIP  ${label} (${reason})`));
};

const liveConfig = [
  'module.exports = {',
  `  ai: [{ provider: 'openai', model: '${DEFAULT_OPENAI_MECHANICAL_MODEL}', default: true, apiKey: 'unused' }],`,
  `  stages: { review: { provider: 'openai', backend: 'cli', model: '${DEFAULT_OPENAI_MECHANICAL_MODEL}' } },`,
  '};',
  '',
].join('\n');

const buggyGreeter = [
  'exports.greet = (names) => names[0].toUpperCase();',
  'exports.last = (items) => items[items.length].trim();',
  'exports.parse = (text) => JSON.parse(text).value.length;',
  '',
].join('\n');

const checkCodexCli = (): boolean => {
  const version = spawnSync('codex', ['--version'], { encoding: 'utf-8' });
  const resumeHelp = spawnSync('codex', ['exec', 'resume', '--help'], { encoding: 'utf-8' });
  const hasVersion = version.status === 0 && version.stdout.trim().length > 0;
  assert('codex --version reports a version', hasVersion, version.stderr);
  assert('codex exec resume --help lists -c, --config', resumeHelp.stdout.includes('-c, --config'));
  return hasVersion;
};

const listRoleFiles = (): Set<string> =>
  new Set(fs.readdirSync(os.tmpdir()).filter(name => ROLE_FILE_PATTERN.test(name)));

const prepareRepo = (harness: ReviewHarness): void => {
  fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), liveConfig, 'utf-8');
  fs.writeFileSync(path.join(harness.repoDir, 'greeter.js'), buggyGreeter, 'utf-8');
};

const verifyRetryLog = (log: string): void => {
  const delegationLines = log.split('\n').filter(line => line.includes('review.delegation'));
  const countLines = delegationLines.filter(line => line.includes('review.delegation.count'));
  assert('the review logs its required and seen dispatch counts', countLines.length > 0, log.slice(-800));
  if (!log.includes('review.delegation.shortfall')) {
    skip('resumed retry did not fail', `no shortfall, so no resume ran: ${countLines.join(' | ')}`);
    return;
  }
  assert('resumed retry did not fail', !log.includes('review.delegation.retry-failed'), delegationLines.join('\n'));
};

const verifyResumeAcceptsOverrides = (harness: ReviewHarness): void => {
  const before = listRoleFiles();
  const { exitCode, output } = runReview(harness, REVIEW_TIMEOUT_IN_MS);
  assert('review command exits 0', exitCode === 0, output.slice(-1200));
  verifyRetryLog(readWfLog(harness));
  const leftovers = [...listRoleFiles()].filter(name => !before.has(name));
  assert('no role file from this run remains in the temp dir', leftovers.length === 0, leftovers.join(', '));
};

const runLiveReview = (): void => {
  const harness = setupReviewHarness('wf-codex-resume-live-', {});
  try {
    withEnv({ CODEX_HOME: process.env['CODEX_HOME'] ?? path.join(os.homedir(), '.codex') });
    prepareRepo(harness);
    verifyResumeAcceptsOverrides(harness);
  } finally {
    restoreEnv();
    cleanupReviewHarness(harness);
  }
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Codex resume role overrides (live) — smoke test\n')));
  if (!fs.existsSync(distMainPath)) fail('dist/main.js must exist', 'Run `yarn build` first.');
  if (fs.existsSync(distMainPath) && checkCodexCli()) runLiveReview();
  summarise(counts);
};

main();
