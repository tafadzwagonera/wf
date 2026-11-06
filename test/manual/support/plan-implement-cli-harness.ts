import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

export const projectRoot = path.resolve(__dirname, '../../..');
export const distMainPath = path.join(projectRoot, 'dist', 'main.js');
export const PLAN_SESSION_ID = 'plan-session';

export type PlanImplementHarness = {
  tempRoot: string;
  workspaceDir: string;
  repoDir: string;
  repoDirs: string[];
  binDir: string;
  homeDir: string;
  promptDir: string;
  countFile: string;
  specPath: string;
};

export type PlanImplementOptions = {
  plan: Record<string, unknown>;
  planSkills: string[];
  implementSkills: string[];
  repos?: string[];
};

export type PromptRun = { prompt: string; cwd: string; args: string[] };

export type RunResult = { exitCode: number | null; output: string };

const fakeClaudeSource = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === '--version') {
  console.log('2.1.316 (Claude Code)');
  process.exit(0);
}
const { plan, countFile, promptDir, sessionId } = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenario.json'), 'utf8'));
fs.appendFileSync(countFile, 'x\\n');
const n = fs.readFileSync(countFile, 'utf8').split('\\n').filter(Boolean).length;
const emit = message => console.log(JSON.stringify(message));
let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  const fullPrompt = process.argv.slice(2).join('\\n') + '\\n' + input;
  fs.writeFileSync(path.join(promptDir, n + '.txt'), fullPrompt);
  fs.writeFileSync(path.join(promptDir, n + '.meta.json'), JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));
  const isImplementer = /Implement the changes described above|Progress:|enforced verification commands failed/.test(fullPrompt);
  if (isImplementer && fullPrompt.includes('enforced verification commands failed')) {
    fs.writeFileSync('fixed.marker', 'fixed\\n');
    emit({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: path.resolve('fixed.marker') } }] },
    });
  }
  const result = isImplementer ? 'done' : JSON.stringify(plan);
  emit({ type: 'result', subtype: 'success', is_error: false, result, session_id: sessionId + '-' + path.basename(process.cwd()), num_turns: 1 });
});
`;

const buildConfig = ({ planSkills, implementSkills }: PlanImplementOptions): string => [
  'module.exports = {',
  '  ai: [',
  "    { provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' },",
  '  ],',
  '  stages: {',
  `    plan: { provider: 'anthropic', backend: 'cli', skills: ${JSON.stringify(planSkills)} },`,
  `    implement: { provider: 'anthropic', backend: 'cli', skills: ${JSON.stringify(implementSkills)} },`,
  '  },',
  '};',
  '',
].join('\n');

const git = (cwd: string, args: string[]): void => {
  spawnSync('git', args, { cwd, stdio: 'pipe' });
};

const DEFAULT_REPOS = ['repo'];

const createLayout = (tempRoot: string, repos: string[]): PlanImplementHarness => ({
  tempRoot,
  workspaceDir: path.join(tempRoot, 'workspace'),
  repoDir: path.join(tempRoot, 'workspace', repos[0]),
  repoDirs: repos.map(repo => path.join(tempRoot, 'workspace', repo)),
  binDir: path.join(tempRoot, 'bin'),
  homeDir: path.join(tempRoot, 'home'),
  promptDir: path.join(tempRoot, 'prompts'),
  countFile: path.join(tempRoot, 'spawn-count.txt'),
  specPath: path.join(tempRoot, 'workspace', 'spec.md'),
});

const makeDirectories = (harness: PlanImplementHarness): void => {
  const wfHome = path.join(harness.homeDir, '.wf');
  const dirs = [
    ...harness.repoDirs, harness.binDir, harness.promptDir,
    ...harness.repoDirs.map(repoDir => path.join(wfHome, path.basename(repoDir))),
    path.join(wfHome, 'logs'), path.join(wfHome, 'state'),
  ];
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
};

const installFakeClaude = (harness: PlanImplementHarness, plan: Record<string, unknown>): void => {
  const { countFile, promptDir } = harness;
  fs.writeFileSync(countFile, '');
  fs.writeFileSync(
    path.join(harness.binDir, 'scenario.json'),
    JSON.stringify({ plan, countFile, promptDir, sessionId: PLAN_SESSION_ID }),
  );
  fs.writeFileSync(path.join(harness.binDir, 'claude'), fakeClaudeSource, { mode: 0o755 });
};

const initRepo = (repoDir: string, options: PlanImplementOptions): void => {
  git(repoDir, ['init']);
  git(repoDir, ['config', 'user.email', 'test@test.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'wf.config.js'), buildConfig(options), 'utf-8');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Smoke\n', 'utf-8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
};

const writeSpec = (harness: PlanImplementHarness): void => {
  fs.writeFileSync(harness.specPath, '# Add a marker file\n\nCreate fixed.marker in the repository root.\n', 'utf-8');
};

export const setupPlanImplementHarness = (prefix: string, options: PlanImplementOptions): PlanImplementHarness => {
  const harness = createLayout(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), options.repos ?? DEFAULT_REPOS);
  makeDirectories(harness);
  installFakeClaude(harness, options.plan);
  for (const repoDir of harness.repoDirs) initRepo(repoDir, options);
  writeSpec(harness);
  return harness;
};

const buildCliEnv = (harness: PlanImplementHarness): NodeJS.ProcessEnv => ({
  ...process.env,
  HOME: harness.homeDir,
  PATH: `${harness.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
  WF_SKIP_CLI_VERSION_CHECK: '1',
});

export const runPlanThroughImplement = (harness: PlanImplementHarness, timeoutMs = 180_000): RunResult => {
  const args = [
    distMainPath, 'issue', '--custom-plan', harness.specPath, '--action', 'fix',
    '--from', 'plan', '--to', 'implement', '--no-branch',
    '-r', ...harness.repoDirs.map(repoDir => path.basename(repoDir)),
  ];
  const result = spawnSync('node', args, {
    cwd: harness.workspaceDir, env: buildCliEnv(harness), encoding: 'utf-8',
    maxBuffer: 1024 * 1024 * 10, timeout: timeoutMs, input: '',
  });
  return { exitCode: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
};

export const readPrompts = (harness: PlanImplementHarness): string[] => {
  const count = fs.readFileSync(harness.countFile, 'utf-8').split('\n').filter(Boolean).length;
  return Array.from({ length: count }, (_unused, index) => {
    const promptPath = path.join(harness.promptDir, `${index + 1}.txt`);
    return fs.existsSync(promptPath) ? fs.readFileSync(promptPath, 'utf-8') : '';
  });
};

export const readPromptRuns = (harness: PlanImplementHarness): PromptRun[] =>
  readPrompts(harness).map((prompt, index) => {
    const metaPath = path.join(harness.promptDir, `${index + 1}.meta.json`);
    const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf-8')) : { cwd: '', args: [] };
    return { prompt, cwd: fs.realpathSync(meta.cwd || '.'), args: meta.args };
  });

export const cleanupPlanImplementHarness = (harness: PlanImplementHarness): void => {
  fs.rmSync(harness.tempRoot, { recursive: true, force: true });
};
