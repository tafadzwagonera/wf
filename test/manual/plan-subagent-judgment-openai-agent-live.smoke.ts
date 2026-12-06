/**
 * Manual smoke test (live, OpenAI): the plan stage on the OpenAI agent backend delegates
 * investigation to the `Task` sub-agent for a multi-area ticket, logs briefs and reports to
 * the agent log, and keeps judgment in the main agent
 *
 * Run (after `yarn build`): nr test:manual plan-subagent-judgment-openai-agent-live.smoke
 *
 * Calls the real OpenAI API; requires OPENAI_API_KEY. Skips with exit 0 when it is absent.
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan <source.md>` against a temp
 * repo with two areas (src/api and src/billing) and a source that asks for a change touching
 * both plus one risk hypothesis. Runs 3 times (override with WF_PLAN_SMOKE_RUNS); each rule must
 * hold in at least 2 runs.
 *
 * Config under test:
 *   stages: { plan: { provider: 'openai', backend: 'agent', model: 'gpt-5.6-luna' } }
 *
 * Verifies:
 *   1. issue:plan exits 0 and prints the saved plan artifact path.
 *   2. stdout shows a `[openai-agent] Running: Task(` line and the agent log contains a `Sub-agent brief (` block.
 *   3. Every brief asks for evidence and none asks for a verdict.
 *   4. A `Sub-agent report (` block in the agent log cites at least one file:line.
 *   5. Every risk in the saved plan carries a non-empty evidence array.
 *   6. No narration line carries a `[claude-cli]` or `[claude-agent-sdk]` label.
 *
 * Wire up: support/plan-cli-harness.ts with the OpenAI config written over wf.config.js and the
 * two-area repo files seeded; brief/report parsing from support/subagent-narration.ts.
 * Requires `yarn build`.
 * Teardown: the harness temp root is removed after each run.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { colors } from './support/colors';
import { cleanupPlanHarness, distMainPath, runPlanCli, setupPlanHarness } from './support/plan-cli-harness';
import {
  asksForEvidence, asksForVerdict, collectLoggedSections, findVerdictInstruction, readAgentLogs,
} from './support/subagent-narration';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const DEFAULT_RUNS = 3;
const RUNS = Number(process.env['WF_PLAN_SMOKE_RUNS'] ?? DEFAULT_RUNS);
const MIN_PASSING_RUNS = Math.min(2, RUNS);
const PLAN_TIMEOUT_IN_MS = 600_000;
const LABEL = '[openai-agent]';
const BRIEF_MARKER = `${LABEL} Sub-agent brief (`;
const REPORT_MARKER = `${LABEL} Sub-agent report (`;
const TASK_MARKER = `${LABEL} Running: Task(`;
const FILE_LINE_PATTERN = /[\w./-]+:\d+\b/;
const PLAN_SAVED_PATTERN = /Plan saved to: (.+)/;

type PlanRisk = { description?: string; evidence?: unknown[] | null };
type PlanRun = {
  exitCode: number | null; output: string; briefs: string[]; reports: string[]; risks: PlanRisk[] | null;
};
type Rule = { label: string; satisfies: (run: PlanRun) => boolean };

const repoFiles: Record<string, string> = {
  'package.json': '{ "name": "refund-service", "scripts": { "test": "node test/refund.test.js" } }\n',
  'src/billing/calculate.js': [
    'exports.calculateRefund = order => order.items.reduce((sum, item) => sum + item.price * item.quantity, 0);',
    '',
  ].join('\n'),
  'src/billing/currency.js': [
    "exports.formatAmount = (amount, currency = 'USD') => `${currency} ${amount.toFixed(2)}`;",
    '',
  ].join('\n'),
  'src/api/refund.js': [
    "const { calculateRefund } = require('../billing/calculate');",
    "const { formatAmount } = require('../billing/currency');",
    'exports.handleRefund = request => {',
    '  const amount = calculateRefund(request.body.order);',
    '  return { status: 200, body: { refunded: formatAmount(amount) } };',
    '};',
    '',
  ].join('\n'),
  'src/api/router.js': [
    "const { handleRefund } = require('./refund');",
    "exports.routes = { 'POST /orders/:id/refund': handleRefund };",
    '',
  ].join('\n'),
  'test/refund.test.js': [
    "const assert = require('node:assert');",
    "const { handleRefund } = require('../src/api/refund');",
    'const response = handleRefund({ body: { order: { items: [{ price: 10, quantity: 2 }] } } });',
    "assert.strictEqual(response.body.refunded, 'USD 20.00');",
    '',
  ].join('\n'),
};

const sourceText = [
  '# Apply a restocking fee to refunds',
  '',
  'Refunds must deduct a 10% restocking fee. The fee belongs in the billing area',
  '(src/billing/calculate.js) and the API response in src/api/refund.js must expose both the gross',
  'amount and the fee as formatted strings.',
  '',
  'Risk hypothesis to validate: the refund route is the only caller of calculateRefund, and the',
  'existing test asserts the exact formatted amount, so changing the return shape may break it.',
  '',
].join('\n');

const buildConfig = (): string => [
  'module.exports = {',
  '  ai: [',
  "    { provider: 'openai', model: 'gpt-5.6-luna', default: true, apiKey: process.env.OPENAI_API_KEY },",
  '  ],',
  '  stages: {',
  "    plan: { provider: 'openai', backend: 'agent', model: 'gpt-5.6-luna' },",
  '  },',
  '};',
  '',
].join('\n');

const readSavedPlanRisks = (output: string): PlanRisk[] | null => {
  const match = PLAN_SAVED_PATTERN.exec(output);
  const planPath = match?.[1]?.trim();
  if (!planPath || !fs.existsSync(planPath)) return null;
  const parsed: unknown = JSON.parse(fs.readFileSync(planPath, 'utf-8'));
  const risks = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)['risks'] : undefined;
  return Array.isArray(risks) ? risks as PlanRisk[] : [];
};

const toPlanRun = (exitCode: number | null, rawOutput: string, agentLog: string): PlanRun => {
  const output = stripVTControlCharacters(rawOutput);
  return {
    exitCode, output,
    briefs: collectLoggedSections(agentLog, BRIEF_MARKER), reports: collectLoggedSections(agentLog, REPORT_MARKER),
    risks: readSavedPlanRisks(output),
  };
};

const planOnce = (): PlanRun => {
  const harness = setupPlanHarness('wf-plan-subagent-openai-live-', {}, repoFiles);
  const sourcePath = path.join(harness.repoDir, 'source.md');
  try {
    fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), buildConfig(), 'utf-8');
    fs.writeFileSync(sourcePath, sourceText, 'utf-8');
    const result = runPlanCli(harness, ['--action', 'fix', '--custom-plan', sourcePath], PLAN_TIMEOUT_IN_MS);
    return toPlanRun(result.exitCode, result.output, readAgentLogs(harness.homeDir));
  } finally {
    cleanupPlanHarness(harness);
  }
};

const foreignLabels = ['[claude-cli]', '[claude-agent-sdk]'];

const isEvidenceOnlyBrief = (brief: string): boolean => asksForEvidence(brief) && !asksForVerdict(brief);

const hasEvidence = (risk: PlanRisk): boolean => Array.isArray(risk.evidence) && risk.evidence.length > 0;

const rules: Rule[] = [
  { label: 'plan exits 0 and saves an artifact', satisfies: run => run.exitCode === 0 && run.risks !== null },
  { label: 'a Task call is narrated and a sub-agent brief is logged',
    satisfies: run => run.output.includes(TASK_MARKER) && run.briefs.length > 0 },
  { label: 'every brief asks for evidence and none asks for a verdict',
    satisfies: run => run.briefs.length > 0 && run.briefs.every(isEvidenceOnlyBrief) },
  { label: 'a sub-agent report cites file:line',
    satisfies: run => run.reports.some(report => FILE_LINE_PATTERN.test(report)) },
  { label: 'every saved risk carries evidence', satisfies: run => run.risks !== null && run.risks.every(hasEvidence) },
  { label: 'no narration line carries a Claude label',
    satisfies: run => !run.output.split('\n').some(line => foreignLabels.some(label => line.includes(label))) },
];

const describeRun = (run: PlanRun): string => JSON.stringify({
  exitCode: run.exitCode,
  briefs: run.briefs.map(brief => brief.slice(0, 400)),
  verdictInstructions: run.briefs.map(findVerdictInstruction).filter(snippet => snippet !== undefined),
  reports: run.reports.map(report => report.slice(0, 200)),
  risks: run.risks?.map(risk => ({ description: risk.description, evidence: risk.evidence?.length ?? 0 })),
  tail: run.output.slice(-400),
});

const reportRule = (rule: Rule, runs: PlanRun[]): void => {
  const passing = runs.filter(rule.satisfies).length;
  const summary = `${rule.label}: ${passing} of ${RUNS} runs (need ${MIN_PASSING_RUNS})`;
  if (passing >= MIN_PASSING_RUNS) pass(summary);
  else fail(summary, runs.map(describeRun).join('\n      '));
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Plan sub-agent judgment stays with the main agent (live, OpenAI agent) — smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `yarn build` first.');
    return summarise(counts);
  }
  if (!process.env['OPENAI_API_KEY']) {
    console.log(colors.yellow('  SKIP  OPENAI_API_KEY is not set; nothing to verify.'));
    return;
  }
  const runs = Array.from({ length: RUNS }, planOnce);
  for (const rule of rules) reportRule(rule, runs);
  summarise(counts);
};

main();
