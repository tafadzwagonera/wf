/**
 * Manual smoke test: issue:plan with `delegation: code` runs identify and investigator calls from wf, then one
 * synthesis call without sub-agents, and keeps a plan whose risk cites `[R1]`
 *
 * Run (after `yarn build`): nr test:manual plan-code-delegation.smoke
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan <source.md> --silent` in a temp git repo with
 * the plan stage on the claude CLI backend and `delegation: 'code'`. A stub `claude` in its own temp bin dir, first on
 * PATH, writes its argv and stdin to a file named by its pid and picks its reply from the `--model` value and the
 * stdin text, never from the call number:
 *   - `--model haiku`: an investigator call, answered with a confirmed report that cites a real file, line and quote.
 *   - stdin starting with `Ticket:`: the identify call, answered with one claim.
 *   - anything else: the synthesis call, answered with a plan whose risk note cites `[R1]`.
 *
 * Config under test:
 *   stages: { plan: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6', delegation: 'code' } }
 *
 * Verify:
 *   1. The plan command exits 0 and saves one plan artifact.
 *   2. A plan risk note contains `[R1]`, and no `plan-outstanding-subagents` or `risk-evidence-delegation-required`
 *      risk was added.
 *   3. The agent log contains `plan.delegation.gated mode=code` and `investigation.investigate.done`.
 *   4. At least one recorded call carries `--model haiku`, and the synthesis call carries no `--agents` argument.
 *
 * Wire up: own temp root (repo, bin, home, calls) and stub `claude`; PATH, HOME, WF_HOME and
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

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

type Layout = { root: string; repoDir: string; binDir: string; homeDir: string; callDir: string };
type RecordedCall = { kind: string; argv: string[]; stdin: string };

const sourceLine = 'export {};';

const identifyReply = {
  claims: [{ id: 'C1', kind: 'file', statement: 'repo/src/a.ts is the file to change', files: ['src/a.ts'], steps: [] }],
};

const investigatorReply = {
  verdict: 'confirmed',
  summary: 'src/a.ts exists and exports nothing yet.',
  evidence: [{ file: 'src/a.ts', line: 1, quote: sourceLine }],
};

const synthesisPlan = {
  action: 'fix',
  summary: 'Smoke plan',
  steps: ['Add a note to repo/src/a.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/a.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [{
    description: 'The note may be misplaced.',
    severity: 'low',
    evidence: [{ file: 'src/a.ts', line: 1, quote: sourceLine, note: '[R1] a.ts exports nothing yet' }],
  }],
};

const routedClaudeSource = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === '--version') {
  console.log('2.1.316 (Claude Code)');
  process.exit(0);
}
const { replies, callDir } = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenario.json'), 'utf8'));
const argv = process.argv.slice(2);
const modelIndex = argv.indexOf('--model');
const model = modelIndex >= 0 ? argv[modelIndex + 1] : '';
let stdin = '';
process.stdin.on('data', chunk => { stdin += chunk; });
process.stdin.on('end', () => {
  const kind = model === 'haiku' ? 'investigator' : stdin.trimStart().startsWith('Ticket:') ? 'identify' : 'synthesis';
  fs.writeFileSync(path.join(callDir, process.pid + '.json'), JSON.stringify({ kind, argv, stdin }));
  console.log(JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(replies[kind]),
    session_id: 'sess-' + process.pid, num_turns: 1,
  }));
});
`;

const wfConfigSource = [
  'module.exports = {',
  "  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' }],",
  "  stages: { plan: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6', delegation: 'code' } },",
  '};',
  '',
].join('\n');

const createLayout = (): Layout => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-plan-code-delegation-'));
  return {
    root,
    repoDir: path.join(root, 'repo'),
    binDir: path.join(root, 'bin'),
    homeDir: path.join(root, 'home'),
    callDir: path.join(root, 'calls'),
  };
};

const installRepo = (layout: Layout): void => {
  fs.mkdirSync(path.join(layout.repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(layout.repoDir, 'src', 'a.ts'), `${sourceLine}\n`);
  fs.writeFileSync(path.join(layout.repoDir, 'wf.config.js'), wfConfigSource);
  fs.writeFileSync(path.join(layout.repoDir, 'source.md'), '# Smoke source\n\nForces the CLI plan backend.\n');
  spawnSync('git', ['init', '--quiet'], { cwd: layout.repoDir });
};

const installStub = (layout: Layout): void => {
  for (const dir of [layout.binDir, layout.callDir, path.join(layout.homeDir, '.wf', 'logs')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const replies = { identify: identifyReply, investigator: investigatorReply, synthesis: synthesisPlan };
  fs.writeFileSync(path.join(layout.binDir, 'scenario.json'), JSON.stringify({ replies, callDir: layout.callDir }));
  fs.writeFileSync(path.join(layout.binDir, 'claude'), routedClaudeSource, { mode: 0o755 });
};

const runPlanCommand = (layout: Layout): { exitCode: number | null; output: string } => {
  withEnv({
    HOME: layout.homeDir,
    WF_HOME: path.join(layout.homeDir, '.wf'),
    PATH: `${layout.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
    WF_SKIP_CLI_VERSION_CHECK: '1',
  });
  const args = [distMainPath, 'issue:plan', '--action', 'fix', '--custom-plan', path.join(layout.repoDir, 'source.md'), '--silent'];
  const result = spawnSync('node', args, { cwd: layout.repoDir, encoding: 'utf-8', timeout: 120_000 });
  return { exitCode: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
};

const readRecordedCalls = (layout: Layout): RecordedCall[] =>
  fs.readdirSync(layout.callDir).map(name => JSON.parse(fs.readFileSync(path.join(layout.callDir, name), 'utf-8')));

const readAgentLog = (layout: Layout): string => {
  const logDir = path.join(layout.homeDir, '.wf', 'logs');
  return fs.readdirSync(logDir).filter(name => name.startsWith('agent-'))
    .map(name => fs.readFileSync(path.join(logDir, name), 'utf-8')).join('');
};

const savedPlanArtifacts = (layout: Layout): string[] => {
  const dir = path.join(layout.homeDir, '.wf', 'repo');
  return fs.existsSync(dir)
    ? fs.readdirSync(dir).filter(name => name.endsWith('-plan.json')).map(name => path.join(dir, name))
    : [];
};

type PlanRisk = { description?: string; evidence?: Array<{ note?: string }> };

const readArtifactRisks = (artifactPath: string): PlanRisk[] =>
  JSON.parse(fs.readFileSync(artifactPath, 'utf-8')).risks ?? [];

const riskNotes = (risk: PlanRisk): string[] => (risk.evidence ?? []).map(entry => entry.note ?? '');

const verifyArtifact = (layout: Layout, output: string): void => {
  const artifacts = savedPlanArtifacts(layout);
  assert('a plan artifact was saved', artifacts.length === 1, output.slice(-800));
  if (artifacts.length !== 1) return;
  const risks = readArtifactRisks(artifacts[0]);
  assert('a plan risk note contains [R1]', risks.some(risk => riskNotes(risk).some(note => note.includes('[R1]'))),
    JSON.stringify(risks));
  const descriptions = risks.map(risk => risk.description ?? '').join(' | ');
  assert('no plan-outstanding-subagents risk', !descriptions.includes('plan-outstanding-subagents'), descriptions);
  assert('no risk-evidence-delegation-required risk', !descriptions.includes('risk-evidence-delegation-required'), descriptions);
};

const verifyLog = (layout: Layout): void => {
  const log = readAgentLog(layout);
  assert('log contains plan.delegation.gated mode=code', log.includes('plan.delegation.gated mode=code'), log.slice(-800));
  assert('log contains investigation.investigate.done', log.includes('investigation.investigate.done'), log.slice(-800));
};

const verifyCalls = (layout: Layout): void => {
  const calls = readRecordedCalls(layout);
  const investigators = calls.filter(call => call.argv.join(' ').includes('--model haiku'));
  assert('at least one call carries --model haiku', investigators.length > 0, calls.map(call => call.kind).join(','));
  assert('the identify call ran once', calls.filter(call => call.kind === 'identify').length === 1,
    calls.map(call => call.kind).join(','));
  const synthesis = calls.filter(call => call.kind === 'synthesis');
  assert('exactly one synthesis call ran', synthesis.length === 1, calls.map(call => call.kind).join(','));
  assert('the synthesis call carries no --agents argument', synthesis.every(call => !call.argv.includes('--agents')),
    synthesis.map(call => call.argv.join(' ')).join('\n').slice(0, 400));
  assert('the synthesis prompt carries the rendered reports', synthesis.every(call => call.stdin.includes('[R1] confirmed')),
    synthesis[0]?.stdin.slice(-600));
};

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

const runSmoke = (layout: Layout): void => {
  installRepo(layout);
  installStub(layout);
  const { exitCode, output } = runPlanCommand(layout);
  assert('plan command exits 0', exitCode === 0, output.slice(-800));
  verifyArtifact(layout, output);
  verifyLog(layout);
  verifyCalls(layout);
};

function main(): void {
  console.log(colors.bold(colors.cyan('\n  Plan code delegation — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  const layout = createLayout();
  try {
    runSmoke(layout);
  } finally {
    restoreEnv();
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
  summarise(counts);
}

main();
