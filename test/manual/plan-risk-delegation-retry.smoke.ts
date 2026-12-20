/**
 * Manual smoke test: issue:plan retries once when a draft dispatches fewer `wf-investigator` sub-agents than
 * its risks need, with the `risk-evidence-delegation-required` feedback
 *
 * Run (after `yarn build`): nr test:manual plan-risk-delegation-retry.smoke
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan <source.md> --silent` in a temp git repo with
 * the plan stage on the claude CLI backend. A stub `claude` in its own temp bin dir, first on PATH, counts its
 * calls and streams the `Agent` tool_use blocks listed for each call before returning the plan.
 *   - Low-risk scenario: call 1 dispatches nothing; call 2 dispatches one `wf-investigator`.
 *   - Short-count scenario: two high risks; call 1 dispatches one `wf-investigator` and one `general-purpose`
 *     agent; call 2 dispatches two `wf-investigator` agents.
 *
 * Verify:
 *   1. The plan command exits 0 in both scenarios.
 *   2. The stub appends its call number to the counter file, which reads 1 then 2 (the stub ran twice).
 *   3. Low-risk scenario: the second prompt contains `[risk-evidence-delegation-required]` and the sentence
 *      grouping all low risks in one sub-agent; the first prompt does not contain the rule id.
 *   4. Short-count scenario: the second prompt contains the rule id, `expected 2, saw 1` and `wf-investigator`,
 *      so the general-purpose dispatch was not counted.
 *   5. Both spawns receive `--agents` whose JSON defines `wf-investigator` on haiku with Read, Glob and Grep only.
 *   6. A plan artifact was saved, with no `[plan-quality]` delegation risk because the retry met the requirement.
 *   7. Short-count scenario: the wf log records `plan.delegation.count required=2 seen=1`, then `required=2 seen=2`.
 *   8. Spawn 1 starts without `--resume`; spawn 2 continues the first attempt with `--resume sess-1`.
 *
 * Wire up: own temp root (repo, bin, home, prompts) and stub `claude`; PATH, HOME, WF_HOME and
 * WF_SKIP_CLI_VERSION_CHECK are set with withEnv/restoreEnv. Requires `yarn build`.
 * Teardown: the temp root is removed and the environment restored.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { colors } from './support/colors';
import { distMainPath } from './support/plan-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const RULE_ID = '[risk-evidence-delegation-required]';
const INVESTIGATOR = 'wf-investigator';
const LOW_SEVERITY_SENTENCE = 'one shared for all low risks';

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const investigatorDispatch = { subagent_type: INVESTIGATOR, description: 'Gather risk evidence', prompt: 'Cite file:line evidence.' };
const generalDispatch = { subagent_type: 'general-purpose', description: 'Look around', prompt: 'Explore.' };

type Scenario = { plan: Record<string, unknown>; calls: Array<{ toolUses: Array<Record<string, unknown>> }> };

const lowRiskPlan = {
  action: 'fix',
  summary: 'Smoke plan',
  steps: ['Add a note to repo/src/a.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/a.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [{ description: 'The note may be misplaced.', severity: 'low' }],
};

const highRiskPlan = {
  ...lowRiskPlan,
  risks: [
    { description: 'The note may break the first consumer.', severity: 'high' },
    { description: 'The note may break the second consumer.', severity: 'high' },
  ],
};

const lowRiskScenario: Scenario = {
  plan: lowRiskPlan,
  calls: [{ toolUses: [] }, { toolUses: [investigatorDispatch] }],
};
const shortCountScenario: Scenario = {
  plan: highRiskPlan,
  calls: [
    { toolUses: [investigatorDispatch, generalDispatch] },
    { toolUses: [investigatorDispatch, investigatorDispatch] },
  ],
};

type Layout = { root: string; repoDir: string; binDir: string; homeDir: string; promptDir: string; countFile: string };

const retryingClaudeSource = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === '--version') {
  console.log('2.1.316 (Claude Code)');
  process.exit(0);
}
const { plan, calls, countFile, promptDir } = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenario.json'), 'utf8'));
const n = fs.readFileSync(countFile, 'utf8').split('\\n').filter(Boolean).length + 1;
fs.appendFileSync(countFile, n + '\\n');
const emit = message => console.log(JSON.stringify({ session_id: 'sess-' + n, ...message }));
let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(promptDir, n + '.txt'), process.argv.slice(2).join('\\n') + '\\n' + input);
  const toolUses = (calls[n - 1] || { toolUses: [] }).toolUses;
  if (toolUses.length) {
    emit({ type: 'assistant', message: { content: toolUses.map((input, i) => (
      { type: 'tool_use', id: 'agent-' + n + '-' + i, name: 'Agent', input }
    )) } });
    emit({ type: 'user', message: { content: toolUses.map((_, i) => (
      { type: 'tool_result', tool_use_id: 'agent-' + n + '-' + i, content: 'Investigator report: no issues found.' }
    )) } });
  }
  emit({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(plan), num_turns: 1 });
});
`;

const wfConfigSource = [
  'module.exports = {',
  "  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' }],",
  "  stages: { plan: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6' } },",
  '};',
  '',
].join('\n');

const createLayout = (): Layout => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-plan-risk-retry-'));
  return {
    root,
    repoDir: path.join(root, 'repo'),
    binDir: path.join(root, 'bin'),
    homeDir: path.join(root, 'home'),
    promptDir: path.join(root, 'prompts'),
    countFile: path.join(root, 'spawn-count.txt'),
  };
};

const installRepo = (layout: Layout): void => {
  fs.mkdirSync(path.join(layout.repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(layout.repoDir, 'src', 'a.ts'), 'export {};\n');
  fs.writeFileSync(path.join(layout.repoDir, 'wf.config.js'), wfConfigSource);
  fs.writeFileSync(path.join(layout.repoDir, 'source.md'), '# Smoke source\n\nForces the CLI plan backend.\n');
  spawnSync('git', ['init', '--quiet'], { cwd: layout.repoDir });
};

const installStub = (layout: Layout, scenario: Scenario): void => {
  const { countFile, promptDir } = layout;
  for (const dir of [layout.binDir, layout.promptDir, path.join(layout.homeDir, '.wf', 'logs')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(countFile, '');
  fs.writeFileSync(path.join(layout.binDir, 'scenario.json'), JSON.stringify({ ...scenario, countFile, promptDir }));
  fs.writeFileSync(path.join(layout.binDir, 'claude'), retryingClaudeSource, { mode: 0o755 });
};

const runPlanCommand = (layout: Layout): { exitCode: number | null; output: string } => {
  withEnv({
    HOME: layout.homeDir,
    WF_HOME: path.join(layout.homeDir, '.wf'),
    PATH: `${layout.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
    WF_SKIP_CLI_VERSION_CHECK: '1',
  });
  const args = [distMainPath, 'issue:plan', '--action', 'fix', '--custom-plan', path.join(layout.repoDir, 'source.md'), '--silent'];
  const result = spawnSync('node', args, { cwd: layout.repoDir, encoding: 'utf-8', timeout: 90_000 });
  return { exitCode: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
};

const readPrompt = (layout: Layout, callNumber: number): string => {
  const promptPath = path.join(layout.promptDir, `${callNumber}.txt`);
  return fs.existsSync(promptPath) ? fs.readFileSync(promptPath, 'utf-8') : '';
};

const readCounterLines = (layout: Layout): string[] =>
  fs.readFileSync(layout.countFile, 'utf-8').split('\n').filter(Boolean);

const savedPlanArtifacts = (layout: Layout): string[] => {
  const dir = path.join(layout.homeDir, '.wf', 'repo');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith('-plan.json')).map(name => path.join(dir, name)) : [];
};

const readFlagValue = (recordedCall: string, flag: string): string | undefined => {
  const lines = recordedCall.split('\n');
  const flagIndex = lines.indexOf(flag);
  return flagIndex >= 0 ? lines[flagIndex + 1] ?? '' : undefined;
};

const readAgentsArg = (recordedCall: string): string => readFlagValue(recordedCall, '--agents') ?? '';

const isInvestigatorDefinition = (agentsJson: string): boolean => {
  try {
    const definition = JSON.parse(agentsJson)[INVESTIGATOR];
    return definition?.model === 'haiku' && JSON.stringify(definition.tools) === JSON.stringify(['Read', 'Glob', 'Grep']);
  } catch {
    return false;
  }
};

const readCountLines = (layout: Layout): string[] => {
  const logDir = path.join(layout.homeDir, '.wf', 'logs');
  return fs.readdirSync(logDir).flatMap(name => fs.readFileSync(path.join(logDir, name), 'utf-8').split('\n'))
    .filter(line => line.includes('plan.delegation.count'))
    .map(line => line.slice(line.indexOf('plan.delegation.count')));
};

const readArtifactRisks = (artifactPath: string): Array<{ description?: string }> =>
  JSON.parse(fs.readFileSync(artifactPath, 'utf-8')).risks ?? [];

const hasDelegationQualityRisk = (artifactPath: string): boolean =>
  readArtifactRisks(artifactPath).some(risk =>
    risk.description?.startsWith('[plan-quality]') && risk.description.includes('risk-evidence-delegation-required'));

const hasOutstandingSubAgentsRisk = (artifactPath: string): boolean =>
  readArtifactRisks(artifactPath).some(risk => risk.description?.includes('[plan-outstanding-subagents]'));

type PlanRun = { exitCode: number | null; output: string };

const withScenario = (scenario: Scenario, verify: (layout: Layout, run: PlanRun) => void): void => {
  const layout = createLayout();
  try {
    installRepo(layout);
    installStub(layout, scenario);
    const run = runPlanCommand(layout);
    verify(layout, run);
  } finally {
    restoreEnv();
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
};

function verifyCommonOutcome(label: string, layout: Layout, { exitCode, output }: PlanRun): void {
  assert(`${label}: plan command exits 0`, exitCode === 0, output.slice(-800));
  assert(`${label}: counter file reads 1 then 2`, readCounterLines(layout).join() === '1,2', readCounterLines(layout).join());
  for (const call of [1, 2]) {
    const agents = readAgentsArg(readPrompt(layout, call));
    assert(`${label}: spawn ${call} receives the wf-investigator --agents definition`, isInvestigatorDefinition(agents), agents.slice(0, 300));
  }
  const artifacts = savedPlanArtifacts(layout);
  assert(`${label}: a plan artifact was saved`, artifacts.length === 1, output.slice(-800));
  if (artifacts.length === 1) verifyArtifactRisks(label, artifacts[0]);
}

function verifyArtifactRisks(label: string, artifactPath: string): void {
  const descriptions = readArtifactRisks(artifactPath).map(risk => risk.description ?? '');
  assert(`${label}: artifact lists the plan's own risks`, descriptions.some(text => text.startsWith('The note may')), descriptions.join(' | '));
  assert(`${label}: artifact has no [plan-quality] delegation risk`, !hasDelegationQualityRisk(artifactPath));
  assert(`${label}: artifact has no plan-outstanding-subagents risk`, !hasOutstandingSubAgentsRisk(artifactPath));
}

function verifySessionContinuation(label: string, layout: Layout): void {
  const firstResume = readFlagValue(readPrompt(layout, 1), '--resume');
  const retryResume = readFlagValue(readPrompt(layout, 2), '--resume');
  assert(`${label}: spawn 1 starts a new session`, firstResume === undefined, String(firstResume));
  assert(`${label}: spawn 2 continues the first attempt session`, retryResume === 'sess-1', String(retryResume));
}

function verifyLowRiskRetry(): void {
  withScenario(lowRiskScenario, (layout, run) => {
    verifyCommonOutcome('low risk', layout, run);
    verifySessionContinuation('low risk', layout);
    const retryPrompt = readPrompt(layout, 2);
    assert('low risk: second prompt carries the rule id', retryPrompt.includes(RULE_ID), retryPrompt.slice(-600));
    assert('low risk: second prompt groups all low risks in one sub-agent', retryPrompt.includes(LOW_SEVERITY_SENTENCE));
    assert('low risk: first prompt does not carry the rule id', !readPrompt(layout, 1).includes(RULE_ID));
  });
}

function verifyShortCountRetry(): void {
  withScenario(shortCountScenario, (layout, run) => {
    verifyCommonOutcome('short count', layout, run);
    verifySessionContinuation('short count', layout);
    const retryPrompt = readPrompt(layout, 2);
    assert('short count: second prompt carries the rule id', retryPrompt.includes(RULE_ID), retryPrompt.slice(-600));
    assert('short count: second prompt reports expected 2, saw 1', retryPrompt.includes('expected 2, saw 1'), retryPrompt.slice(-600));
    const countLines = readCountLines(layout);
    const expectedCounts = ['plan.delegation.count required=2 seen=1', 'plan.delegation.count required=2 seen=2'];
    assert('short count: log records required=2 seen=1 then seen=2',
      JSON.stringify(countLines) === JSON.stringify(expectedCounts), countLines.join(' | '));
    assert('short count: retry instruction names wf-investigator', retryPrompt.includes(`Use the read-only ${INVESTIGATOR} sub-agent`));
  });
}

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

function main(): void {
  console.log(colors.bold(colors.cyan('\n  Plan risk delegation retry — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  verifyLowRiskRetry();
  verifyShortCountRetry();
  summarise(counts);
}

main();
