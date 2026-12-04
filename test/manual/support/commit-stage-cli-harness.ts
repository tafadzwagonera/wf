import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { once } from 'node:events';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  cleanupHarness, distMainPath, setupImplementHarness,
  type ImplementHarness, type PlanOverrides, type RunResult,
} from './implement-cli-harness';
import type { PtyRunResult, PtyStep } from './plan-chat-pty-harness';

export const GENERATED_SUBJECT = 'Validate country code';

const driverPath = path.join(__dirname, 'pty-driver.py');

const COMMIT_MSG_HOOK = [
  '#!/bin/sh',
  'first_line=$(head -n 1 "$1")',
  'echo "$first_line" | grep -Eq \'^[A-Z]+-[0-9]+: .+$\' || {',
  '  echo "commit-msg hook rejected: $first_line" >&2',
  '  exit 1',
  '}',
  '',
].join('\n');

const FAKE_CLAUDE_SOURCE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === '--version') { console.log('2.1.316 (Claude Code)'); process.exit(0); }
const { commits, edits, review, editText } = JSON.parse(fs.readFileSync(path.join(__dirname, 'commit-agent.json'), 'utf8'));
fs.readFileSync(0, 'utf8');
const emit = message => console.log(JSON.stringify(message));
const structured = output => emit({
  type: 'result', subtype: 'success', is_error: false, result: '', structured_output: output, session_id: 's1', num_turns: 1,
});
const schemaIndex = process.argv.indexOf('--json-schema');
const schemaArg = schemaIndex === -1 ? '' : process.argv[schemaIndex + 1];
if (schemaArg.includes('"steps"') && !schemaArg.includes('"approved"')) {
  const repo = path.basename(process.cwd());
  structured({
    action: 'fix', summary: 'Fake plan', steps: ['Edit src/a.ts'], estimatedComplexity: 'medium',
    affectedFiles: [repo + '/src/a.ts'], affectedRepositories: [repo], risks: [],
  });
} else if (schemaArg.includes('"suggestions"') && schemaArg.includes('"approved"')) {
  structured(review ?? {
    summary: 'Looks good', issues: [], suggestions: [], approved: true, traceProvenance: 'unavailable',
  });
} else {
  const countFile = path.join(__dirname, 'implement-calls.txt');
  if (!schemaArg) fs.appendFileSync(countFile, 'x');
  const isImplementCall = !schemaArg && fs.readFileSync(countFile, 'utf8').length === 1;
  if (edits && isImplementCall) {
    fs.appendFileSync('src/a.ts', editText ?? '// implemented\\n');
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: path.resolve('src/a.ts') } }] } });
    if (commits) require('node:child_process').execSync('git add -A && git commit -q -m "PROJ-4220: Agent commit"');
  }
  emit({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's1', num_turns: 1 });
}
`;

export type CommitScenario = {
  harness: ImplementHarness;
  sourceName: string;
};

export type CommitStub = {
  server: http.Server;
  baseUrl: string;
  requestCount: () => number;
  lastPrompt: () => string;
  setMessage: (message: string) => void;
};

const anthropicMessage = (text: string): string => JSON.stringify({
  id: 'msg_stub', type: 'message', role: 'assistant', model: 'claude-stub',
  content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 5 },
});

const boundBaseUrl = (server: http.Server): string => {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stub server failed to bind');
  return `http://127.0.0.1:${address.port}`;
};

type StubState = { message: string; requests: number; prompt: string };

const createStubServer = (state: StubState): http.Server => http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', chunk => chunks.push(Buffer.from(chunk)));
  req.on('end', () => {
    state.requests += 1;
    state.prompt = Buffer.concat(chunks).toString('utf-8');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(anthropicMessage(state.message));
  });
});

export const startCommitStub = async (initialMessage: string): Promise<CommitStub> => {
  const state: StubState = { message: initialMessage, requests: 0, prompt: '' };
  const server = createStubServer(state);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    server,
    baseUrl: boundBaseUrl(server),
    requestCount: () => state.requests,
    lastPrompt: () => state.prompt,
    setMessage: next => {
      state.message = next;
    },
  };
};

export const stopCommitStub = async (stub: CommitStub): Promise<void> => {
  stub.server.close();
  await once(stub.server, 'close');
};

const CONFIG_STAGES = ['plan', 'review', 'implement'].map(
  stage => `    ${stage}: { provider: 'anthropic', backend: 'cli' },`
);

const writeCommitConfig = (repoDir: string, commitFormat?: string): void => {
  const lines = [
    'module.exports = {',
    ...(commitFormat ? [`  git: { commitFormat: '${commitFormat}' },`] : []),
    '  ai: [',
    "    { provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' },",
    '  ],',
    '  stages: {',
    ...CONFIG_STAGES,
    '  },',
    '};',
    '',
  ];
  fs.writeFileSync(path.join(repoDir, 'wf.config.js'), lines.join('\n'));
};

const commitBaseline = (repoDir: string, message: string): void => {
  execFileSync('git', ['add', '-A'], { cwd: repoDir });
  execFileSync('git', ['add', '-f', 'wf.config.js'], { cwd: repoDir });
  const staged = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf-8' });
  if (staged.trim() === '') return;
  execFileSync('git', ['commit', '--no-verify', '-q', '-m', message], { cwd: repoDir });
};

const writeAgentBehavior = (scenario: CommitScenario, behavior: { commits: boolean; edits: boolean }): void => {
  fs.writeFileSync(path.join(scenario.harness.binDir, 'commit-agent.json'), JSON.stringify(behavior));
};

export const setAgentReview = (
  scenario: CommitScenario, review: Record<string, unknown>, editText?: string,
): void => {
  const behaviorPath = path.join(scenario.harness.binDir, 'commit-agent.json');
  const behavior = JSON.parse(fs.readFileSync(behaviorPath, 'utf-8'));
  fs.writeFileSync(behaviorPath, JSON.stringify({ ...behavior, review, editText }));
};

export const setAgentEdits = (scenario: CommitScenario, edits: boolean): void =>
  writeAgentBehavior(scenario, { commits: false, edits });

export const setAgentCommits = (scenario: CommitScenario): void =>
  writeAgentBehavior(scenario, { commits: true, edits: true });

export const createCommitScenario = (
  prefix: string, sourceName: string, overrides: PlanOverrides = {},
): CommitScenario => {
  const harness = setupImplementHarness(prefix, 'noop', ['src/a.ts'], { ...overrides, sourceName });
  fs.writeFileSync(path.join(harness.binDir, 'claude'), FAKE_CLAUDE_SOURCE, { mode: 0o755 });
  writeCommitConfig(harness.repoDir);
  commitBaseline(harness.repoDir, 'add wf config');
  const hookPath = path.join(harness.repoDir, '.git', 'hooks', 'commit-msg');
  fs.writeFileSync(hookPath, COMMIT_MSG_HOOK, { mode: 0o755 });
  const scenario = { harness, sourceName };
  setAgentEdits(scenario, true);
  return scenario;
};

export const setCommitFormat = (scenario: CommitScenario, commitFormat: string): void => {
  writeCommitConfig(scenario.harness.repoDir, commitFormat);
  commitBaseline(scenario.harness.repoDir, 'set commit format');
};

export const writeTicketFixture = (scenario: CommitScenario, ticketKey: string): void => {
  const { harness } = scenario;
  const trackerDir = path.join(harness.homeDir, '.wf', path.basename(harness.repoDir), 'jira');
  fs.mkdirSync(trackerDir, { recursive: true });
  fs.writeFileSync(path.join(trackerDir, `${ticketKey}.md`), `# ${ticketKey}: Validate the country code\n\nDetails.\n`);
};

export const removeCommitMsgHook = (scenario: CommitScenario): void => {
  fs.rmSync(path.join(scenario.harness.repoDir, '.git', 'hooks', 'commit-msg'), { force: true });
};

export const cleanupCommitScenario = (scenario: CommitScenario): void => {
  cleanupHarness(scenario.harness);
};

type CliOptions = { extraArgs?: string[]; extraEnv?: Record<string, string>; to?: string };

export const issueArgs = (scenario: CommitScenario, options: CliOptions = {}): string[] => [
  distMainPath, 'issue', scenario.harness.planPath, '--from', 'implement', '--to', options.to ?? 'implement',
  '-r', scenario.harness.repoDir, '--no-branch', '--skip-install', ...(options.extraArgs ?? []),
];

export const ticketIssueArgs = (scenario: CommitScenario, ticketKey: string, extra: string[] = []): string[] => [
  distMainPath, 'issue', '-k', ticketKey, '-t', 'jira', '--action', 'fix', '--from', 'plan', '--to', 'implement',
  '-r', scenario.harness.repoDir, '--no-branch', '--skip-install', ...extra,
];

const buildEnv = (harness: ImplementHarness, baseUrl: string, extraEnv: Record<string, string>): NodeJS.ProcessEnv => ({
  ...process.env,
  HOME: harness.homeDir,
  PATH: `${harness.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
  ANTHROPIC_BASE_URL: baseUrl,
  ANTHROPIC_API_KEY: 'test-key',
  WF_SKIP_CLI_VERSION_CHECK: '1',
  ...extraEnv,
});

const collectOutput = (child: ChildProcess): (() => string) => {
  let output = '';
  const append = (chunk: unknown): void => {
    output += String(chunk);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  return () => output;
};

type RunOptions = { extraEnv?: Record<string, string>; timeoutMs?: number };

const runCliAsync = (
  scenario: CommitScenario, baseUrl: string, args: string[], options: RunOptions,
): Promise<RunResult> => new Promise(resolve => {
  const { harness } = scenario;
  const child = spawn('node', args, {
    cwd: harness.repoDir, env: buildEnv(harness, baseUrl, options.extraEnv ?? {}), stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = collectOutput(child);
  const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 120_000);
  child.on('close', code => {
    clearTimeout(timer);
    resolve({ exitCode: code, output: output() });
  });
});

export const runIssueAsync = (
  scenario: CommitScenario, baseUrl: string, options: CliOptions & { timeoutMs?: number } = {},
): Promise<RunResult> => runCliAsync(scenario, baseUrl, issueArgs(scenario, options), options);

export const runTicketIssueAsync = (
  scenario: CommitScenario, baseUrl: string, ticketKey: string, options: { timeoutMs?: number } = {},
): Promise<RunResult> =>
  runCliAsync(scenario, baseUrl, ticketIssueArgs(scenario, ticketKey, ['--silent']), options);

const emptyPtyResult = (failure: string): PtyRunResult => ({
  exitCode: null, timedOut: true, failure, output: '', marks: {},
});

const readPtyResult = (resultPath: string, outputPath: string, driverStderr: string): PtyRunResult => {
  if (!fs.existsSync(resultPath)) return emptyPtyResult(`pty driver failed: ${driverStderr}`);
  const result = JSON.parse(fs.readFileSync(resultPath, 'utf-8'));
  return { ...result, output: fs.readFileSync(outputPath).toString('latin1') };
};

type PtyPaths = { outputPath: string; resultPath: string; scenarioPath: string };

const ptyPaths = (harness: ImplementHarness): PtyPaths => ({
  outputPath: path.join(harness.tempRoot, 'pty-output.bin'),
  resultPath: path.join(harness.tempRoot, 'pty-result.json'),
  scenarioPath: path.join(harness.tempRoot, 'pty-scenario.json'),
});

const writePtyScenario = (
  scenario: CommitScenario, baseUrl: string, steps: PtyStep[], paths: PtyPaths,
  options: CliOptions & { timeoutSeconds?: number },
): void => {
  const { harness } = scenario;
  fs.rmSync(paths.resultPath, { force: true });
  fs.writeFileSync(paths.scenarioPath, JSON.stringify({
    argv: ['node', ...issueArgs(scenario, options)], cwd: harness.repoDir,
    env: { ...buildEnv(harness, baseUrl, options.extraEnv ?? {}), TERM: 'xterm-256color' },
    cols: 120, rows: 40, timeoutSeconds: options.timeoutSeconds ?? 120, steps,
    outputPath: paths.outputPath, resultPath: paths.resultPath,
  }));
};

const runPtyDriver = (paths: PtyPaths): Promise<PtyRunResult> => new Promise(resolve => {
  const child = spawn('python3', ['-I', driverPath, paths.scenarioPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr = collectOutput(child);
  child.on('close', () => resolve(readPtyResult(paths.resultPath, paths.outputPath, stderr())));
});

export const runIssueInPty = (
  scenario: CommitScenario, baseUrl: string, steps: PtyStep[],
  options: CliOptions & { timeoutSeconds?: number } = {},
): Promise<PtyRunResult> => {
  const paths = ptyPaths(scenario.harness);
  writePtyScenario(scenario, baseUrl, steps, paths, options);
  return runPtyDriver(paths);
};

export const PROMPT_TEXT = 'Commit message:';

const ARROW_DOWN = '\u001B[B';

const anchorStep: PtyStep = { name: 'anchor', waitFor: 'the anchor repository?', send: 'y\r' };
const sessionStep: PtyStep = { name: 'session', waitFor: 'Select provider session', send: '\r' };
const pullStep: PtyStep = { name: 'pull', waitFor: 'Pull latest changes', send: 'n\r' };

export const preambleSteps: PtyStep[] = [anchorStep, sessionStep, pullStep];

export const silentPreambleSteps: PtyStep[] = [sessionStep, pullStep];

export const useMessageSteps: PtyStep[] = [...preambleSteps, { name: 'use', waitFor: PROMPT_TEXT, send: '\r' }];

export const editMessageSteps: PtyStep[] = [
  ...preambleSteps,
  { name: 'choose-edit', waitFor: PROMPT_TEXT, send: ARROW_DOWN },
  { name: 'confirm-edit', waitFor: 'Edit message', send: '\r' },
  { name: 'launch-editor', waitFor: 'Press <enter> to launch', send: '\r' },
];

const editorCounterPath = (scenario: CommitScenario): string =>
  path.join(scenario.harness.tempRoot, 'editor-calls.txt');

export const writeScriptedEditor = (
  scenario: CommitScenario, options: { message: string; emptyFirst?: boolean },
): string => {
  const editorPath = path.join(scenario.harness.tempRoot, 'editor.sh');
  const messagePath = path.join(scenario.harness.tempRoot, 'editor-message.txt');
  const counterPath = editorCounterPath(scenario);
  fs.rmSync(counterPath, { force: true });
  fs.writeFileSync(messagePath, `${options.message}\n`);
  const emptyFirstLines = options.emptyFirst
    ? [`if [ "$(wc -l < "${counterPath}")" -eq 1 ]; then : > "$1"; exit 0; fi`]
    : [];
  const lines = ['#!/bin/sh', `echo x >> "${counterPath}"`, ...emptyFirstLines, `cp "${messagePath}" "$1"`, ''];
  fs.writeFileSync(editorPath, lines.join('\n'), { mode: 0o755 });
  return editorPath;
};

export const editorEnv = (editorPath: string): Record<string, string> => ({ EDITOR: editorPath, VISUAL: editorPath });

export const editorCalls = (scenario: CommitScenario): number => {
  const counterPath = editorCounterPath(scenario);
  return fs.existsSync(counterPath) ? fs.readFileSync(counterPath, 'utf-8').split('\n').filter(Boolean).length : 0;
};
