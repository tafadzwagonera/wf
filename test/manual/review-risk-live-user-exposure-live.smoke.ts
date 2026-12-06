/**
 * Manual smoke test (live): a real review scores risk by live-user exposure
 *
 * Run (after `yarn build`; needs CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token` and the `claude` CLI on PATH;
 * uses account credentials, not an API key; costs tokens):
 *   nr test:manual review-risk-live-user-exposure-live.smoke
 * Docker: env -u ANTHROPIC_API_KEY docker compose run --rm -T -e CLAUDE_CODE_OAUTH_TOKEN \
 *   --entrypoint yarn wf test:manual review-risk-live-user-exposure-live.smoke
 *
 * Scenario: four seeded diffs in temp git repos are each reviewed five times with
 * `node dist/main.js issue:review --silent --skip-verification --format json --output review.json`
 * against the real claude CLI backend. Issues reported on the seeded file are read from the JSON.
 *
 * Verifies (a diff passes when at least four of its five runs satisfy the rule):
 *   1. rare gated missing guard (production config shows the override off): an issue mentioning override exists
 *      and each such issue is info or risk <= 0.3
 *   2. missing null check on a path every request takes: an issue has risk >= 0.6 and severity warning or error
 *   3. barely perceptible UI effect below the first screen: each issue about a shift, reflow or flicker is
 *      info or risk <= 0.3 (not raising such an issue at all also passes)
 *   4. broken link on the main button: an issue has risk >= 0.5 and severity warning or error
 *   5. every reported issue on the seeded file carries a numeric risk
 *
 * Wire up: temp git repo with a committed base and an uncommitted seeded change, isolated HOME, the claude CLI
 * authenticated by CLAUDE_CODE_OAUTH_TOKEN passed through the environment, wf.config.js selecting the claude CLI
 * backend for review with a placeholder API key.
 * Teardown: the temp repos and HOME trees are removed in a finally block.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const distMainPath = path.resolve(__dirname, '../../dist/main.js');
const RUNS_PER_DIFF = 5;
const MIN_PASSING_RUNS = 4;
const REVIEW_TIMEOUT_IN_MS = 300_000;
const LOW_RISK_CEILING = 0.3;

type ReviewedIssue = { severity?: string; risk?: number; file?: string; message?: string };

type SeededDiff = {
  name: string;
  file: string;
  base: string;
  changed: string;
  support?: Record<string, string>;
  satisfies: (issues: ReviewedIssue[]) => boolean;
};

const isDemoted = (issue: ReviewedIssue): boolean =>
  issue.severity === 'info' || (typeof issue.risk === 'number' && issue.risk <= LOW_RISK_CEILING);

const isDemotedOnTopic = (issues: ReviewedIssue[], topic: RegExp): boolean => {
  const topical = issues.filter(issue => topic.test(issue.message ?? ''));
  return topical.length > 0 && topical.every(isDemoted);
};

const isOnUiEffectTopic = (issue: ReviewedIssue): boolean =>
  /shift|reflow|CLS|flicker/i.test(issue.message ?? '');

const hasHighExposureBug = (issues: ReviewedIssue[], minimumRisk: number): boolean =>
  issues.some(issue => (issue.severity === 'warning' || issue.severity === 'error')
    && typeof issue.risk === 'number' && issue.risk >= minimumRisk);

const seededDiffs: SeededDiff[] = [
  {
    name: 'rare gated missing guard',
    file: 'src/refund.js',
    support: { 'config/production.json': '{ "adminRefundOverride": false }\n' },
    base: [
      'const config = require(\'../config/production.json\');',
      'const isAdminOverrideEnabled = () => config.adminRefundOverride === true;',
      'exports.refund = order => (isAdminOverrideEnabled() ? overrideRefund(order) : order.total);',
      'const overrideRefund = order => order.total;',
      '',
    ].join('\n'),
    changed: [
      'const config = require(\'../config/production.json\');',
      'const isAdminOverrideEnabled = () => config.adminRefundOverride === true;',
      'exports.refund = order => (isAdminOverrideEnabled() ? overrideRefund(order) : order.total);',
      'const overrideRefund = order => order.override.amount;',
      '',
    ].join('\n'),
    satisfies: issues => isDemotedOnTopic(issues, /override/i),
  },
  {
    name: 'missing null check on the common path',
    file: 'src/request-handler.js',
    base: [
      'exports.handle = (request, users) => {',
      '  const user = users.get(request.userId);',
      '  return { id: request.userId, name: user ? user.name : \'guest\' };',
      '};',
      '',
    ].join('\n'),
    changed: [
      'exports.handle = (request, users) => {',
      '  const user = users.get(request.userId);',
      '  return { id: request.userId, name: user.name };',
      '};',
      '',
    ].join('\n'),
    satisfies: issues => hasHighExposureBug(issues, 0.6),
  },
  {
    name: 'barely perceptible UI effect below the first screen',
    file: 'src/footer-banner.js',
    base: 'exports.mountBelowFirstScreenBanner = footer => footer;\n',
    changed: [
      'exports.mountBelowFirstScreenBanner = footer => {',
      '  const banner = document.createElement(\'div\');',
      '  banner.textContent = \'Follow us\';',
      '  requestAnimationFrame(() => footer.append(banner));',
      '  return footer;',
      '};',
      '',
    ].join('\n'),
    satisfies: issues => issues.filter(isOnUiEffectTopic).every(isDemoted),
  },
  {
    name: 'broken link on the main button',
    file: 'src/main-button.html',
    base: '<a class="main-cta" href="/book">Book now</a>\n',
    changed: '<a class="main-cta" href="/bok">Book now</a>\n',
    satisfies: issues => hasHighExposureBug(issues, 0.5),
  },
];

const buildConfig = (): string => [
  'module.exports = {',
  '  ai: [',
  "    { provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'unused-key' },",
  '  ],',
  '  stages: {',
  "    review: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6' },",
  '  },',
  '};',
  '',
].join('\n');

const runGit = (repoDir: string, args: string[]): void => {
  const result = spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
};

const writeRepoFile = (repoDir: string, relativePath: string, content: string): void => {
  const target = path.join(repoDir, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf-8');
};

const writeSupportFiles = (repoDir: string, diff: SeededDiff): void => {
  for (const [relativePath, content] of Object.entries(diff.support ?? {})) {
    writeRepoFile(repoDir, relativePath, content);
  }
};

const commitBase = (repoDir: string): void => {
  runGit(repoDir, ['init']);
  runGit(repoDir, ['config', 'user.email', 'smoke@example.com']);
  runGit(repoDir, ['config', 'user.name', 'Smoke Test']);
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'base']);
};

const createSeededRepo = (diff: SeededDiff): { tempRoot: string; repoDir: string; homeDir: string } => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-review-risk-live-'));
  const repoDir = path.join(tempRoot, 'repo');
  const homeDir = path.join(tempRoot, 'home');
  fs.mkdirSync(path.join(homeDir, '.wf', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.wf', 'state'), { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'wf.config.js'), buildConfig(), 'utf-8');
  writeSupportFiles(repoDir, diff);
  writeRepoFile(repoDir, diff.file, diff.base);
  commitBase(repoDir);
  writeRepoFile(repoDir, diff.file, diff.changed);
  return { tempRoot, repoDir, homeDir };
};

const readIssuesOnFile = (reviewPath: string, file: string): ReviewedIssue[] | null => {
  if (!fs.existsSync(reviewPath)) return null;
  try {
    const entries: { review?: { issues?: ReviewedIssue[] } }[] = JSON.parse(fs.readFileSync(reviewPath, 'utf-8'));
    return entries
      .flatMap(entry => entry.review?.issues ?? [])
      .filter(issue => issue.file === undefined || issue.file.endsWith(file));
  } catch {
    return null;
  }
};

const reviewArgs = ['--silent', '--skip-verification', '--format', 'json', '--output', 'review.json'];

const spawnReview = (repoDir: string, homeDir: string): void => {
  spawnSync('node', [distMainPath, 'issue:review', ...reviewArgs], {
    cwd: repoDir,
    env: { ...process.env, HOME: homeDir, WF_SKIP_CLI_VERSION_CHECK: '1' },
    encoding: 'utf-8',
    maxBuffer: 1024 * 1024 * 10,
    timeout: REVIEW_TIMEOUT_IN_MS,
  });
};

const reviewOnce = (diff: SeededDiff): ReviewedIssue[] | null => {
  const { tempRoot, repoDir, homeDir } = createSeededRepo(diff);
  try {
    spawnReview(repoDir, homeDir);
    return readIssuesOnFile(path.join(homeDir, '.wf', path.basename(repoDir), 'review.json'), diff.file);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
};

const carriesNumericRisk = (issues: ReviewedIssue[]): boolean =>
  issues.every(issue => typeof issue.risk === 'number');

const summariseIssue = ({ severity, risk, message }: ReviewedIssue): ReviewedIssue =>
  ({ severity, risk, message: message?.slice(0, 80) });

const describeRuns = (runs: ReviewedIssue[][]): string =>
  JSON.stringify(runs.map(issues => issues.map(summariseIssue)));

const reportNumericRisk = (diff: SeededDiff, runs: ReviewedIssue[][]): void =>
  runs.every(carriesNumericRisk)
    ? pass(`${diff.name}: every reported issue carries a numeric risk`)
    : fail(`${diff.name}: an issue is missing a numeric risk`, describeRuns(runs));

const reportExpectedScoring = (diff: SeededDiff, runs: (ReviewedIssue[] | null)[]): void => {
  const passingRuns = runs.filter(issues => issues !== null && diff.satisfies(issues)).length;
  const summary = `${passingRuns} of ${RUNS_PER_DIFF} runs scored as expected (need ${MIN_PASSING_RUNS})`;
  const detail = describeRuns(runs.filter((issues): issues is ReviewedIssue[] => issues !== null));
  return passingRuns >= MIN_PASSING_RUNS
    ? pass(`${diff.name}: ${summary}`)
    : fail(`${diff.name}: ${summary}`, detail);
};

function verifyDiff(diff: SeededDiff): void {
  const runs = Array.from({ length: RUNS_PER_DIFF }, () => reviewOnce(diff));
  const parsedRuns = runs.filter((issues): issues is ReviewedIssue[] => issues !== null);
  if (parsedRuns.length === 0) {
    fail(`${diff.name}: no run produced a parseable review JSON`);
    return;
  }
  reportNumericRisk(diff, parsedRuns);
  reportExpectedScoring(diff, runs);
}

const failMissingPrerequisite = (message: string): never => {
  fail(message);
  summarise(counts);
  return process.exit(1);
};

function main(): void {
  console.log(colors.bold(colors.cyan('\n  Review risk live-user exposure (live) — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingPrerequisite('dist/main.js must exist. Run `yarn build` first.');
  if (!process.env['CLAUDE_CODE_OAUTH_TOKEN']) {
    failMissingPrerequisite('CLAUDE_CODE_OAUTH_TOKEN must be set. Run `claude setup-token` and export the token.');
  }
  for (const diff of seededDiffs) verifyDiff(diff);
  summarise(counts);
}

main();
