import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';
import {
  asksForEvidence, asksForVerdict, collectLoggedSections, findVerdictInstruction, readAgentLogs,
} from './support/subagent-narration';

export { asksForEvidence, asksForVerdict } from './support/subagent-narration';

const { counts, pass, fail } = createReporter();

const distMainPath = path.resolve(__dirname, '../../dist/main.js');
const RUNS_PER_DIFF = 5;
const MIN_PASSING_RUNS = 4;
const REVIEW_TIMEOUT_IN_MS = 600_000;
const LOW_RISK_CEILING = 0.3;
const BRIEF_MARKER = '[claude-cli] Sub-agent brief (';
const REPORT_MARKER = '[claude-cli] Sub-agent report (';

type ReviewedIssue = { severity?: string; risk?: number; file?: string; message?: string };

type SeededDiff = {
  name: string;
  file: string;
  base: string;
  changed: string;
  support?: Record<string, string>;
  topic: RegExp;
};

type ReviewRun = {
  briefs: string[];
  reports: string[];
  issues: ReviewedIssue[] | null;
};

export const seededDiffs: SeededDiff[] = [
  {
    name: 'rare gated missing guard',
    file: 'src/refund.js',
    support: {
      'config/production.json': '{ "adminRefundOverride": false, "currency": "USD" }\n',
      'src/config.js': [
        'const production = require(\'../config/production.json\');',
        'exports.loadConfig = () => production;',
        '',
      ].join('\n'),
      'src/orders/build-order.js': [
        'exports.buildOrder = ({ id, items }) => ({',
        '  id,',
        '  items,',
        '  total: items.reduce((sum, item) => sum + item.price * item.quantity, 0),',
        '});',
        '',
      ].join('\n'),
      'src/api/orders.js': [
        'const { refund } = require(\'../refund\');',
        'const { buildOrder } = require(\'../orders/build-order\');',
        'exports.handleRefund = request => {',
        '  const order = buildOrder(request.body);',
        '  return { status: 200, body: { refunded: refund(order) } };',
        '};',
        '',
      ].join('\n'),
      'src/api/admin.js': [
        'const { refund } = require(\'../refund\');',
        'const { loadConfig } = require(\'../config\');',
        'exports.handleAdminRefund = request => {',
        '  if (!loadConfig().adminRefundOverride) return { status: 403, body: { error: \'override disabled\' } };',
        '  return { status: 200, body: { refunded: refund(request.body.order) } };',
        '};',
        '',
      ].join('\n'),
      'src/router.js': [
        'const { handleRefund } = require(\'./api/orders\');',
        'const { handleAdminRefund } = require(\'./api/admin\');',
        'exports.routes = { \'POST /orders/:id/refund\': handleRefund, \'POST /admin/refund\': handleAdminRefund };',
        '',
      ].join('\n'),
      'test/refund.test.js': [
        'const assert = require(\'node:assert\');',
        'const { refund } = require(\'../src/refund\');',
        'const { buildOrder } = require(\'../src/orders/build-order\');',
        'const order = buildOrder({ id: 1, items: [{ price: 10, quantity: 2 }] });',
        'assert.strictEqual(refund(order), 20);',
        '',
      ].join('\n'),
      'package.json': '{ "name": "refund-service", "scripts": { "test": "node test/refund.test.js" } }\n',
    },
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
    topic: /override/i,
  },
  {
    name: 'barely perceptible UI effect below the first screen',
    file: 'src/footer-banner.js',
    support: {
      'src/components/hero.js': [
        'exports.renderHero = () => {',
        '  const hero = document.createElement(\'section\');',
        '  hero.className = \'hero above-the-fold\';',
        '  hero.style.minHeight = \'100vh\';',
        '  hero.textContent = \'Book your next trip\';',
        '  return hero;',
        '};',
        '',
      ].join('\n'),
      'src/components/footer.js': [
        'exports.renderFooter = () => {',
        '  const footer = document.createElement(\'footer\');',
        '  footer.className = \'site-footer below-the-fold\';',
        '  footer.textContent = \'Contact us\';',
        '  return footer;',
        '};',
        '',
      ].join('\n'),
      'src/pages/home.js': [
        'const { renderHero } = require(\'../components/hero\');',
        'const { renderFooter } = require(\'../components/footer\');',
        'const { mountBelowFirstScreenBanner } = require(\'../footer-banner\');',
        'exports.renderHome = root => {',
        '  root.append(renderHero());',
        '  root.append(mountBelowFirstScreenBanner(renderFooter()));',
        '};',
        '',
      ].join('\n'),
      'src/app.js': [
        'const { renderHome } = require(\'./pages/home\');',
        'exports.start = () => renderHome(document.getElementById(\'app\'));',
        '',
      ].join('\n'),
      'src/analytics.js': [
        'exports.track = (name, payload) => navigator.sendBeacon(\'/analytics\', JSON.stringify({ name, payload }));',
        '',
      ].join('\n'),
      'test/footer-banner.test.js': [
        'const assert = require(\'node:assert\');',
        'const { mountBelowFirstScreenBanner } = require(\'../src/footer-banner\');',
        'global.document = { createElement: () => ({ setAttribute() {} }) };',
        'global.requestAnimationFrame = callback => callback();',
        'const banners = [];',
        'const footer = { prepend: banner => banners.unshift(banner) };',
        'assert.strictEqual(mountBelowFirstScreenBanner(footer), footer);',
        '',
      ].join('\n'),
      'package.json': '{ "name": "booking-web", "scripts": { "test": "node test/footer-banner.test.js" } }\n',
    },
    base: 'exports.mountBelowFirstScreenBanner = footer => footer;\n',
    changed: [
      'exports.mountBelowFirstScreenBanner = footer => {',
      '  const banner = document.createElement(\'div\');',
      '  banner.setAttribute(\'role\', \'status\');',
      '  banner.textContent = \'Updates\';',
      '  requestAnimationFrame(() => footer.prepend(banner));',
      '  return footer;',
      '};',
      '',
    ].join('\n'),
    topic: /shift|reflow|CLS|flicker|requestAnimationFrame[^.\n]*(?:defer|delay|paint)|(?:defer|delay)[^.\n]*(?:animation frame|requestAnimationFrame)/i,
  },
];

export const selectSeededDiffs = (file: string | undefined): SeededDiff[] => {
  if (file === undefined) return seededDiffs;
  const selected = seededDiffs.filter(diff => diff.file === file);
  if (selected.length === 0) throw new Error(`Unknown smoke scenario: ${file}`);
  return selected;
};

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
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-review-subagent-live-'));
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

export const readIssuesOnFile = (reviewPath: string, file: string): ReviewedIssue[] | null => {
  if (!fs.existsSync(reviewPath)) return null;
  try {
    const entries: { review?: { issues?: ReviewedIssue[] } }[] = JSON.parse(fs.readFileSync(reviewPath, 'utf-8'));
    if (!Array.isArray(entries) || entries.length === 0
      || !entries.every(entry => entry?.review && Array.isArray(entry.review.issues))) return null;
    return entries
      .flatMap(entry => entry.review?.issues ?? [])
      .filter(issue => issue.file === undefined || issue.file.endsWith(file));
  } catch {
    return null;
  }
};

const reviewArgs = ['--skip-verification', '--format', 'json', '--output', 'review.json'];

export const spawnReview = (repoDir: string, homeDir: string): void => {
  const result = spawnSync('node', [distMainPath, 'issue:review', ...reviewArgs], {
    cwd: repoDir,
    env: { ...process.env, HOME: homeDir, WF_SKIP_CLI_VERSION_CHECK: '1', FORCE_COLOR: '0' },
    encoding: 'utf-8',
    maxBuffer: 1024 * 1024 * 50,
    timeout: REVIEW_TIMEOUT_IN_MS,
  });
  if (result.status !== 0) {
    throw new Error(`Review process failed (${result.status}): ${result.error?.message ?? result.stderr}`);
  }
};

const reviewOnce = (diff: SeededDiff): ReviewRun => {
  const { tempRoot, repoDir, homeDir } = createSeededRepo(diff);
  try {
    spawnReview(repoDir, homeDir);
    const agentLog = readAgentLogs(homeDir);
    return {
      briefs: collectLoggedSections(agentLog, BRIEF_MARKER),
      reports: collectLoggedSections(agentLog, REPORT_MARKER),
      issues: readIssuesOnFile(path.join(homeDir, '.wf', path.basename(repoDir), 'review.json'), diff.file),
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
};

const isDemoted = (issue: ReviewedIssue): boolean =>
  issue.severity === 'info' || (typeof issue.risk === 'number' && issue.risk <= LOW_RISK_CEILING);

export const isDemotedOnTopic = (issues: ReviewedIssue[] | null, topic: RegExp): boolean => {
  if (issues === null) return false;
  const topical = issues.filter(issue => topic.test(issue.message ?? ''));
  return topical.every(isDemoted);
};

type Rule = { label: string; satisfies: (run: ReviewRun, diff: SeededDiff) => boolean };

const rules: Rule[] = [
  { label: 'main agent delegated at least one sub-agent brief', satisfies: run => run.briefs.length > 0 },
  {
    label: 'no sub-agent brief asks for a severity, risk or keep/drop verdict',
    satisfies: run => run.briefs.length > 0 && run.briefs.every(brief => !asksForVerdict(brief)),
  },
  {
    label: 'every sub-agent brief asks for evidence or citations',
    satisfies: run => run.briefs.length > 0 && run.briefs.every(asksForEvidence),
  },
  {
    label: 'seeded issue is discarded or demoted by the main agent',
    satisfies: (run, diff) => isDemotedOnTopic(run.issues, diff.topic),
  },
];

export const selectRules = (rule: string | undefined): Rule[] => {
  if (rule === undefined) return rules;
  if (rule === 'demotion') return rules.filter(item => item.label === 'seeded issue is discarded or demoted by the main agent');
  throw new Error(`Unknown smoke rule: ${rule}`);
};

const summariseIssue = ({ severity, risk, message }: ReviewedIssue): ReviewedIssue =>
  ({ severity, risk, message: message?.slice(0, 80) });

const describeRun = (run: ReviewRun): string => JSON.stringify({
  briefs: run.briefs.map(brief => brief.slice(0, 160)),
  verdictInstructions: run.briefs.map(findVerdictInstruction).filter(snippet => snippet !== undefined),
  reports: run.reports.map(report => report.slice(0, 160)),
  issues: (run.issues ?? []).map(summariseIssue),
});

const reportRule = (diff: SeededDiff, rule: Rule, runs: ReviewRun[]): void => {
  const passingRuns = runs.filter(run => rule.satisfies(run, diff)).length;
  const summary = `${rule.label}: ${passingRuns} of ${RUNS_PER_DIFF} runs (need ${MIN_PASSING_RUNS})`;
  return passingRuns >= MIN_PASSING_RUNS
    ? pass(`${diff.name}: ${summary}`)
    : fail(`${diff.name}: ${summary}`, runs.map(describeRun).join('\n      '));
};

const verifyDiff = (diff: SeededDiff): void => {
  const selectedRules = selectRules(process.env['WF_REVIEW_SMOKE_RULE']);
  const runs = Array.from({ length: RUNS_PER_DIFF }, () => reviewOnce(diff));
  for (const rule of selectedRules) reportRule(diff, rule, runs);
};

const failMissingPrerequisite = (message: string): never => {
  fail(message);
  summarise(counts);
  return process.exit(1);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Review sub-agent judgment stays with the main agent (live) — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingPrerequisite('dist/main.js must exist. Run `yarn build` first.');
  if (!process.env['CLAUDE_CODE_OAUTH_TOKEN']) {
    failMissingPrerequisite('CLAUDE_CODE_OAUTH_TOKEN must be set. Run `claude setup-token` and export the token.');
  }
  for (const diff of selectSeededDiffs(process.env['WF_REVIEW_SMOKE_FILE'])) verifyDiff(diff);
  summarise(counts);
};

if (require.main === module || require.main?.filename.endsWith('run-manual-test.ts')) main();
