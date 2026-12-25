/**
 * Manual smoke test (live): --save is a no-op for PR URL reviews, which cache under the ticket key like -k
 *
 * Run: WF_SMOKE_BITBUCKET_PR_URL=<url> WF_SMOKE_BITBUCKET_TICKET_KEY=<KEY> \
 *      WF_SMOKE_ATLASSIAN_EMAIL=<email> WF_SMOKE_BITBUCKET_TOKEN=<token> \
 *      WF_SMOKE_BITBUCKET_WORKSPACE=<workspace> \
 *      nr test:manual issue-review-save-flag-noop-for-pr-url-live.smoke
 *
 * Calls the real Bitbucket API once to read the pull request's ticket key; no AI call is made because
 * <KEY>-review.md is seeded into an isolated WF_HOME, so the review is served from the cache.
 * Skips with exit 0 when any of the variables above is missing.
 *
 * Verifies:
 *   1. `issue:review <pr-url> --save my-plan -s` exits 0 and prints the absolute path of <KEY>-review.md
 *   2. The path is under $WF_HOME/<repo-basename>/<tracker>/
 *   3. No *my-plan-review* or *local-review* file exists under $WF_HOME
 *   4. A second run prints the same path in under 10 seconds (cached, not regenerated)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  cleanupReviewHarness, runReviewCli, setupReviewHarness, type ReviewHarness,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const maxCachedRunInMs = 10_000;
const requiredVariables = [
  'WF_SMOKE_BITBUCKET_PR_URL', 'WF_SMOKE_BITBUCKET_TICKET_KEY', 'WF_SMOKE_ATLASSIAN_EMAIL',
  'WF_SMOKE_BITBUCKET_TOKEN', 'WF_SMOKE_BITBUCKET_WORKSPACE',
] as const;

const writeBitbucketConfig = (harness: ReviewHarness): void => {
  const config = [
    'module.exports = {',
    "  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' }],",
    "  stages: { review: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6' } },",
    '  atlassian: {',
    `    email: ${JSON.stringify(process.env['WF_SMOKE_ATLASSIAN_EMAIL'])},`,
    `    bitbucket: { apiToken: ${JSON.stringify(process.env['WF_SMOKE_BITBUCKET_TOKEN'])}, `
    + `workspace: ${JSON.stringify(process.env['WF_SMOKE_BITBUCKET_WORKSPACE'])} },`,
    '  },',
    '};',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), config, 'utf-8');
};

const listFilesUnder = (dir: string): string[] =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
        entry.isDirectory() ? listFilesUnder(path.join(dir, entry.name)) : [path.join(dir, entry.name)])
    : [];

const findSavedPath = (output: string): string | undefined =>
  output.split('\n').map(line => line.trim()).find(line => path.isAbsolute(line) && line.endsWith('-review.md'));

const runWithPrUrl = (harness: ReviewHarness, prUrl: string) =>
  runReviewCli(harness, [prUrl, '-r', harness.repoDir, '--save', 'my-plan', '-s', '--skip-verification']);

const checkSavedUnderTicketKey = (harness: ReviewHarness, prUrl: string, key: string, seededPath: string): void => {
  const { exitCode, output } = runWithPrUrl(harness, prUrl);
  const savedPath = findSavedPath(output);
  if (exitCode === 0 && savedPath === seededPath) pass(`PR review resolved to ${key}-review.md`);
  else fail(`PR review should resolve to ${seededPath}`, output);
  const stray = listFilesUnder(path.join(harness.homeDir, '.wf'))
    .filter(file => /my-plan-review|local-review/.test(path.basename(file)));
  if (stray.length === 0) pass('no my-plan or local-review file was written');
  else fail('no my-plan or local-review file should be written', stray.join(', '));
};

const checkSecondRunIsCached = (harness: ReviewHarness, prUrl: string, seededPath: string): void => {
  const startedAt = Date.now();
  const { output } = runWithPrUrl(harness, prUrl);
  const elapsedInMs = Date.now() - startedAt;
  if (findSavedPath(output) === seededPath && elapsedInMs < maxCachedRunInMs) {
    pass(`second run served the cached review in ${elapsedInMs} ms`);
  } else fail('second run should print the same path in under 10 seconds', `${elapsedInMs} ms\n${output}`);
};

const seedCachedReview = (harness: ReviewHarness, key: string): string => {
  const seededPath = path.join(harness.homeDir, '.wf', path.basename(harness.repoDir), 'jira', `${key}-review.md`);
  fs.mkdirSync(path.dirname(seededPath), { recursive: true });
  fs.writeFileSync(seededPath, 'seeded review', 'utf-8');
  return seededPath;
};

const runLiveChecks = (): void => {
  const prUrl = process.env['WF_SMOKE_BITBUCKET_PR_URL'] as string;
  const key = process.env['WF_SMOKE_BITBUCKET_TICKET_KEY'] as string;
  const harness = setupReviewHarness('wf-save-pr-live-', {
    summary: 'seeded', issues: [], suggestions: [], approved: true,
  });
  try {
    writeBitbucketConfig(harness);
    const seededPath = seedCachedReview(harness, key);
    checkSavedUnderTicketKey(harness, prUrl, key, seededPath);
    checkSecondRunIsCached(harness, prUrl, seededPath);
  } finally {
    cleanupReviewHarness(harness);
  }
};

async function main(): Promise<void> {
  const missing = requiredVariables.filter(name => !process.env[name]);
  if (missing.length > 0) {
    console.log(`SKIP  live Bitbucket smoke test: set ${missing.join(', ')}`);
    return;
  }
  runLiveChecks();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
