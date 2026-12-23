/**
 * Manual smoke test: issue:review with `delegation: code` investigates from wf, synthesises once without
 * sub-agents, blocks on findings that stay unbacked, and runs cli investigators one at a time
 *
 * Run (after `yarn build`): nr test:manual review-code-delegation.smoke
 *
 * Scenario: `node dist/main.js issue:review --silent --skip-verification` on an uncommitted change in a temp git
 * repo, with the review stage on the claude CLI backend and `delegation: 'code'`. A stub `claude` writes its argv,
 * stdin and start/end timestamps to a file named by its pid, and picks its reply from the `--model` value and the
 * stdin text, never from the call number:
 *   - `--model haiku`: an investigator call, answered with a confirmed report (after a short delay in case 3).
 *   - stdin starting with `Diff:`: the identify call, answered with one claim.
 *   - stdin containing `Code Changes:`: a synthesis call, answered per case.
 *   - anything else: the review epilogue, answered with plain text.
 *
 * Config under test:
 *   stages: { review: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6', delegation: 'code' } }
 *
 * Verify:
 *   1. Backed review: exits 0 and the log has `review.delegation.gated mode=code`.
 *   2. Unbacked twice: exits non-zero, the output has 'not backed by an investigation report' and the log has
 *      `investigation.blocked stage=review`.
 *   3. Serial cli: no two investigator intervals overlap and the log shows `limit=1`.
 *   4. In every case investigator calls carry `--model haiku` and synthesis calls carry no `--agents` argument.
 *
 * Wire up: own temp root (repo, bin, home, calls) and stub `claude`; distMainPath comes from
 * support/review-cli-harness.ts. Requires `yarn build`.
 * Teardown: each case's temp root is removed.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { colors } from './support/colors';
import { distMainPath } from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

type Layout = { root: string; repoDir: string; binDir: string; homeDir: string; callDir: string };
type RunResult = { exitCode: number | null; output: string };
type RecordedCall = { kind: string; argv: string[]; stdin: string; startMs: number; endMs: number };
type Case = { prefix: string; synthesis: Record<string, unknown>[]; investigatorDelayMs: number };

const CHANGED_LINE = "exports.greet = () => 'hello there';";
const citation = { file: 'greeter.js', line: 1, quote: CHANGED_LINE };

const identifyReply = {
  claims: [{ id: 'C1', kind: 'issue', statement: 'greet text changed without a test', files: ['greeter.js'], steps: [] }],
};

const investigatorReply = {
  verdict: 'confirmed',
  summary: 'greeter.js changed its greeting and no test covers it.',
  evidence: [citation],
};

const reviewReply = (issues: Record<string, unknown>[]) => ({
  summary: 'Smoke review', issues, suggestions: [], approved: true, traceProvenance: 'unavailable',
});

const backedIssue = {
  severity: 'warning', risk: 0.1, message: 'Greeting text changed without a test.', ...citation,
  entryPointTrace: { entryPoint: 'greet()', steps: [citation] },
  evidence: [{ ...citation, note: '[R1] confirmed: no test covers the greeting' }],
};

const unbackedIssue = { severity: 'info', message: 'Greeting wording is vague.' };

const routedClaudeSource = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === '--version') {
  console.log('2.1.316 (Claude Code)');
  process.exit(0);
}
const { replies, synthesis, callDir, investigatorDelayMs } = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'scenario.json'), 'utf8'),
);
const argv = process.argv.slice(2);
const modelIndex = argv.indexOf('--model');
const model = modelIndex >= 0 ? argv[modelIndex + 1] : '';
const startMs = Date.now();
let stdin = '';
process.stdin.on('data', chunk => { stdin += chunk; });
process.stdin.on('end', () => {
  const trimmed = stdin.trimStart();
  const kind = model === 'haiku' ? 'investigator'
    : trimmed.startsWith('Diff:') ? 'identify'
    : stdin.includes('Code Changes:') ? 'synthesis' : 'epilogue';
  const synthesisCalls = fs.readdirSync(callDir).filter(name => name.endsWith('.synthesis')).length;
  const reply = kind === 'synthesis' ? synthesis[Math.min(synthesisCalls, synthesis.length - 1)] : replies[kind];
  const respond = () => {
    const endMs = Date.now();
    fs.writeFileSync(path.join(callDir, process.pid + '.json'), JSON.stringify({ kind, argv, stdin, startMs, endMs }));
    if (kind === 'synthesis') fs.writeFileSync(path.join(callDir, process.pid + '.synthesis'), '');
    console.log(JSON.stringify({
      type: 'result', subtype: 'success', is_error: false,
      result: typeof reply === 'string' ? reply : JSON.stringify(reply),
      session_id: 'sess-' + process.pid, num_turns: 1,
    }));
  };
  if (kind === 'investigator' && investigatorDelayMs > 0) setTimeout(respond, investigatorDelayMs);
  else respond();
});
`;

const wfConfigSource = [
  'module.exports = {',
  "  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' }],",
  "  stages: { review: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6', delegation: 'code' } },",
  '};',
  '',
].join('\n');

const runGit = (repoDir: string, args: string[]): void => {
  const result = spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
};

const createLayout = (prefix: string): Layout => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    root,
    repoDir: path.join(root, 'repo'),
    binDir: path.join(root, 'bin'),
    homeDir: path.join(root, 'home'),
    callDir: path.join(root, 'calls'),
  };
};

const installRepo = (layout: Layout): void => {
  fs.mkdirSync(layout.repoDir, { recursive: true });
  fs.writeFileSync(path.join(layout.repoDir, 'wf.config.js'), wfConfigSource);
  fs.writeFileSync(path.join(layout.repoDir, 'greeter.js'), "exports.greet = () => 'hello';\n");
  runGit(layout.repoDir, ['init']);
  runGit(layout.repoDir, ['config', 'user.email', 'smoke@example.com']);
  runGit(layout.repoDir, ['config', 'user.name', 'Smoke Test']);
  runGit(layout.repoDir, ['add', '.']);
  runGit(layout.repoDir, ['commit', '-m', 'base']);
  fs.writeFileSync(path.join(layout.repoDir, 'greeter.js'), `${CHANGED_LINE}\n`);
};

const installStub = (layout: Layout, scenario: Case): void => {
  for (const dir of [layout.binDir, layout.callDir, path.join(layout.homeDir, '.wf', 'logs'), path.join(layout.homeDir, '.wf', 'state')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const replies = { identify: identifyReply, investigator: investigatorReply, epilogue: 'ok' };
  const { synthesis, investigatorDelayMs } = scenario;
  fs.writeFileSync(
    path.join(layout.binDir, 'scenario.json'),
    JSON.stringify({ replies, synthesis, investigatorDelayMs, callDir: layout.callDir }),
  );
  fs.writeFileSync(path.join(layout.binDir, 'claude'), routedClaudeSource, { mode: 0o755 });
};

const runReviewCommand = (layout: Layout): RunResult => {
  const env = {
    ...process.env,
    HOME: layout.homeDir,
    WF_HOME: path.join(layout.homeDir, '.wf'),
    PATH: `${layout.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
    WF_SKIP_CLI_VERSION_CHECK: '1',
  };
  const result = spawnSync('node', [distMainPath, 'issue:review', '--silent', '--skip-verification'], {
    cwd: layout.repoDir, env, encoding: 'utf-8', maxBuffer: 1024 * 1024 * 10, timeout: 120_000,
  });
  return { exitCode: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
};

const readRecordedCalls = (layout: Layout): RecordedCall[] =>
  fs.readdirSync(layout.callDir).filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(fs.readFileSync(path.join(layout.callDir, name), 'utf-8')));

const readAgentLog = (layout: Layout): string => {
  const logDir = path.join(layout.homeDir, '.wf', 'logs');
  return fs.readdirSync(logDir).filter(name => name.startsWith('agent-'))
    .map(name => fs.readFileSync(path.join(logDir, name), 'utf-8')).join('');
};

const verifyCallArgs = (label: string, layout: Layout): void => {
  const calls = readRecordedCalls(layout);
  const kinds = calls.map(call => call.kind).join(',');
  const investigators = calls.filter(call => call.kind === 'investigator');
  assert(`${label}: investigator calls ran`, investigators.length > 0, kinds);
  assert(`${label}: investigator calls carry --model haiku`,
    investigators.every(call => call.argv.join(' ').includes('--model haiku')), kinds);
  const synthesis = calls.filter(call => call.kind === 'synthesis');
  assert(`${label}: synthesis calls ran`, synthesis.length > 0, kinds);
  assert(`${label}: synthesis calls carry no --agents argument`,
    synthesis.every(call => !call.argv.includes('--agents')), synthesis[0]?.argv.join(' ').slice(0, 400));
};

const hasOverlap = (calls: RecordedCall[]): boolean =>
  calls.some((call, index) =>
    calls.slice(index + 1).some(other => call.startMs < other.endMs && other.startMs < call.endMs));

const withCase = (scenario: Case, verify: (layout: Layout, run: RunResult) => void): void => {
  const layout = createLayout(scenario.prefix);
  try {
    installRepo(layout);
    installStub(layout, scenario);
    verify(layout, runReviewCommand(layout));
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
};

const verifyBackedReview = (): void => {
  const scenario: Case = { prefix: 'wf-review-code-a-', synthesis: [reviewReply([backedIssue])], investigatorDelayMs: 0 };
  withCase(scenario, (layout, { exitCode, output }) => {
    assert('backed: review exits 0', exitCode === 0, output.slice(-800));
    const log = readAgentLog(layout);
    assert('backed: log has review.delegation.gated mode=code', log.includes('review.delegation.gated mode=code'), log.slice(-800));
    verifyCallArgs('backed', layout);
  });
};

const verifyBlockedReview = (): void => {
  const unbacked = reviewReply([unbackedIssue]);
  const scenario: Case = { prefix: 'wf-review-code-b-', synthesis: [unbacked, unbacked], investigatorDelayMs: 0 };
  withCase(scenario, (layout, { exitCode, output }) => {
    assert('blocked: review exits non-zero', exitCode !== 0 && exitCode !== null, `exit=${exitCode}`);
    assert('blocked: output names the missing backing', output.includes('not backed by an investigation report'), output.slice(-800));
    const log = readAgentLog(layout);
    assert('blocked: log has investigation.blocked stage=review', log.includes('investigation.blocked stage=review'), log.slice(-800));
    const synthesisCalls = readRecordedCalls(layout).filter(call => call.kind === 'synthesis');
    assert('blocked: synthesis ran exactly twice', synthesisCalls.length === 2, `calls=${synthesisCalls.length}`);
    verifyCallArgs('blocked', layout);
  });
};

const verifySerialInvestigators = (): void => {
  const scenario: Case = { prefix: 'wf-review-code-c-', synthesis: [reviewReply([backedIssue])], investigatorDelayMs: 300 };
  withCase(scenario, (layout, { exitCode, output }) => {
    assert('serial: review exits 0', exitCode === 0, output.slice(-800));
    const investigators = readRecordedCalls(layout).filter(call => call.kind === 'investigator');
    assert('serial: more than one investigator ran', investigators.length > 1, `investigators=${investigators.length}`);
    assert('serial: no two investigator intervals overlap', !hasOverlap(investigators),
      investigators.map(call => `${call.startMs}-${call.endMs}`).join(' '));
    const log = readAgentLog(layout);
    assert('serial: log shows limit=1', log.includes('limit=1'), log.slice(-800));
    verifyCallArgs('serial', layout);
  });
};

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Review code delegation — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  verifyBackedReview();
  verifyBlockedReview();
  verifySerialInvestigators();
  summarise(counts);
};

main();
