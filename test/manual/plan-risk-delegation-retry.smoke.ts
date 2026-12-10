/**
 * Manual smoke test: a plan with risks and no sub-agent dispatch is retried once with the
 * `risk-evidence-delegation-required` feedback
 *
 * Run (after `yarn build`): nr test:manual plan-risk-delegation-retry.smoke
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan <source.md> --silent` in a temp git repo with
 * the plan stage on the claude CLI backend. A stub `claude` in its own temp bin dir, first on PATH, counts its
 * calls. Call 1 returns a plan with one low-severity risk and no `Agent` call; call 2 streams an `Agent`
 * tool_use and then returns the same plan.
 *
 * Verify:
 *   1. The plan command exits 0.
 *   2. The stub appends its call number to the counter file, which reads 1 then 2 (the stub ran twice).
 *   3. The second prompt contains `[risk-evidence-delegation-required]` and the sentence grouping all low
 *      risks in one sub-agent.
 *   4. The first prompt does not contain the rule id.
 *   5. A plan artifact was saved.
 *
 * Wire up: own temp root (repo, bin, home, prompts) and stub `claude`; PATH, HOME and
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
const LOW_SEVERITY_SENTENCE = 'one shared for all low risks';

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const plan = {
  action: 'fix',
  summary: 'Smoke plan',
  steps: ['Add a note to repo/src/a.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/a.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [{ description: 'The note may be misplaced.', severity: 'low' }],
};

type Layout = { root: string; repoDir: string; binDir: string; homeDir: string; promptDir: string; countFile: string };

const retryingClaudeSource = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === '--version') {
  console.log('2.1.316 (Claude Code)');
  process.exit(0);
}
const { plan, countFile, promptDir, ruleId } = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenario.json'), 'utf8'));
const n = fs.readFileSync(countFile, 'utf8').split('\\n').filter(Boolean).length + 1;
fs.appendFileSync(countFile, n + '\\n');
const emit = message => console.log(JSON.stringify({ session_id: 'sess-' + n, ...message }));
let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(promptDir, n + '.txt'), process.argv.slice(2).join('\\n') + '\\n' + input);
  if (input.includes(ruleId)) {
    emit({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'agent-1', name: 'Agent', input: {
        description: 'Gather risk evidence', prompt: 'Cite file:line evidence for the risk.' } },
    ] } });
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

const installStub = (layout: Layout): void => {
  const { countFile, promptDir } = layout;
  for (const dir of [layout.binDir, layout.promptDir, path.join(layout.homeDir, '.wf', 'logs')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(countFile, '');
  fs.writeFileSync(path.join(layout.binDir, 'scenario.json'), JSON.stringify({ plan, countFile, promptDir, ruleId: RULE_ID }));
  fs.writeFileSync(path.join(layout.binDir, 'claude'), retryingClaudeSource, { mode: 0o755 });
};

const runPlanCommand = (layout: Layout): { exitCode: number | null; output: string } => {
  withEnv({
    HOME: layout.homeDir,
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
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith('-plan.json')) : [];
};

function verifyPrompts(layout: Layout): void {
  const retryPrompt = readPrompt(layout, 2);
  assert('second prompt carries the rule id', retryPrompt.includes(RULE_ID), retryPrompt.slice(-600));
  assert('second prompt groups all low risks in one sub-agent', retryPrompt.includes(LOW_SEVERITY_SENTENCE));
  assert('first prompt does not carry the rule id', !readPrompt(layout, 1).includes(RULE_ID));
}

function verifyRetryWithDelegationFeedback(): void {
  const layout = createLayout();
  try {
    installRepo(layout);
    installStub(layout);
    const { exitCode, output } = runPlanCommand(layout);
    assert('plan command exits 0', exitCode === 0, output.slice(-800));
    assert('counter file reads 2 after two appended calls', readCounterLines(layout).join() === '1,2');
    verifyPrompts(layout);
    assert('a plan artifact was saved', savedPlanArtifacts(layout).length === 1, output.slice(-800));
  } finally {
    restoreEnv();
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
}

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

function main(): void {
  console.log(colors.bold(colors.cyan('\n  Plan risk delegation retry — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  verifyRetryWithDelegationFeedback();
  summarise(counts);
}

main();
