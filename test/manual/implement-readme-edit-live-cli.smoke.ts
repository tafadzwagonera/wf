/**
 * Manual smoke test: issue:implement edits README.md through the real Claude and Codex CLIs
 *
 * Run: nr test:manual implement-readme-edit-live-cli.smoke
 * Docker: docker compose run --rm -T -e CLAUDE_CODE_OAUTH_TOKEN \
 *   -e WF_LIVE_CODEX_AUTH_FILE=/codex-auth.json \
 *   -v "$WF_LIVE_CODEX_AUTH_FILE:/codex-auth.json:ro" --entrypoint yarn wf \
 *   test:manual implement-readme-edit-live-cli.smoke
 *
 * Scenario: for each CLI, a scratch git repo holds a one-line README.md and a plan that asks for one
 * extra line. issue:implement runs with `implement: { backend: 'cli' }` against the real `claude` or
 * `codex` binary on PATH, authenticated by account credentials (wf strips API keys from spawned CLIs).
 *
 * Auth inputs:
 *   - CLAUDE_CODE_OAUTH_TOKEN: token from `claude setup-token`, passed through to the claude process.
 *   - WF_LIVE_CODEX_AUTH_FILE: path to a Codex auth.json, copied into the scratch HOME as .codex/auth.json.
 *
 * Optional inputs:
 *   - WF_LIVE_CLI: `claude` or `codex` limits the run to one CLI.
 *   - WF_LIVE_CLAUDE_MODEL, WF_LIVE_CODEX_MODEL: override the models.
 *   - WF_LIVE_LOG_DIR: directory that receives one <cli>.log with the full run output.
 *
 * Verify (per CLI):
 *   1. The real binary reports a version and the credentials are present.
 *   2. The run exits 0.
 *   3. README.md in the scratch repo contains the requested marker line.
 *   4. README.md is the only tracked file the run modified.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { colors } from './support/colors';
import { distMainPath } from './support/implement-cli-harness';
import { seedPlanArtifact } from './support/plan-artifact-seed';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const RUN_TIMEOUT_MS = 10 * 60 * 1000;
const LOG_TAIL_CHARS = 1500;

type LiveScenario = {
  binary: 'claude' | 'codex';
  provider: 'anthropic' | 'openai';
  model: string;
  marker: string;
};

const liveScenarios: LiveScenario[] = [
  {
    binary: 'claude',
    provider: 'anthropic',
    model: process.env['WF_LIVE_CLAUDE_MODEL'] ?? 'claude-haiku-5-5',
    marker: 'Live smoke edit made by the Claude CLI.',
  },
  {
    binary: 'codex',
    provider: 'openai',
    model: process.env['WF_LIVE_CODEX_MODEL'] ?? 'gpt-5.4-mini',
    marker: 'Live smoke edit made by the Codex CLI.',
  },
];

type ScenarioWorkspace = {
  tempRoot: string;
  repoDir: string;
  homeDir: string;
  planPath: string;
};

const git = (cwd: string, args: string[]): string =>
  spawnSync('git', args, { cwd, encoding: 'utf-8' }).stdout ?? '';

const buildWfConfig = (scenario: LiveScenario): string => [
  'module.exports = {',
  '  ai: [',
  `    { provider: '${scenario.provider}', model: '${scenario.model}', default: true, apiKey: 'unused-key' },`,
  '  ],',
  '  stages: {',
  `    implement: { provider: '${scenario.provider}', backend: 'cli' },`,
  '  },',
  '};',
  '',
].join('\n');

const buildPlan = (repoName: string, scenario: LiveScenario): Record<string, unknown> => ({
  action: 'fix',
  summary: 'Append one line to README.md',
  steps: [
    `Append a new final line to ${repoName}/README.md with exactly this text: ${scenario.marker}`,
  ],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: `${repoName}/README.md`, status: 'found' }],
  affectedRepositories: [repoName],
  risks: [],
});

const initScratchRepo = (repoDir: string, scenario: LiveScenario): void => {
  git(repoDir, ['init']);
  git(repoDir, ['config', 'user.email', 'test@test.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'wf.config.js'), buildWfConfig(scenario), 'utf-8');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Smoke\n', 'utf-8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
};

const seedHome = (homeDir: string): void => {
  fs.mkdirSync(path.join(homeDir, '.wf', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.wf', 'state'), { recursive: true });
};

const seedPlan = (homeDir: string, repoDir: string, scenario: LiveScenario): string =>
  seedPlanArtifact({
    artifactDir: path.join(homeDir, '.wf', path.basename(repoDir)),
    sourceName: 'source',
    sourceKind: 'custom',
    action: 'fix',
    plan: buildPlan(path.basename(repoDir), scenario),
  }).artifactPath;

const createWorkspace = (scenario: LiveScenario): ScenarioWorkspace => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `wf-live-${scenario.binary}-`));
  const repoDir = path.join(tempRoot, 'repo');
  const homeDir = path.join(tempRoot, 'home');
  fs.mkdirSync(repoDir, { recursive: true });
  seedHome(homeDir);
  initScratchRepo(repoDir, scenario);
  return { tempRoot, repoDir, homeDir, planPath: seedPlan(homeDir, repoDir, scenario) };
};

const checkBinaryVersion = (scenario: LiveScenario): boolean => {
  const result = spawnSync(scenario.binary, ['--version'], { encoding: 'utf-8' });
  const version = (result.stdout ?? '').trim();
  if (result.status === 0 && version !== '') {
    pass(`real ${scenario.binary} binary reports "${version}"`);
    return true;
  }
  fail(`real ${scenario.binary} binary is on PATH`, result.error?.message ?? (result.stderr ?? '').trim());
  return false;
};

const prepareClaudeAuth = (): boolean => {
  if (process.env['CLAUDE_CODE_OAUTH_TOKEN']) {
    pass('CLAUDE_CODE_OAUTH_TOKEN is set');
    return true;
  }
  fail('CLAUDE_CODE_OAUTH_TOKEN is set', 'Run `claude setup-token` on the host and export the token before the run.');
  return false;
};

const prepareCodexAuth = (workspace: ScenarioWorkspace): boolean => {
  const authFile = process.env['WF_LIVE_CODEX_AUTH_FILE'];
  if (!authFile || !fs.existsSync(authFile) || !fs.statSync(authFile).isFile()) {
    fail('WF_LIVE_CODEX_AUTH_FILE points at a Codex auth.json file', `value=${authFile ?? '(unset)'}`);
    return false;
  }
  const codexHome = path.join(workspace.homeDir, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.copyFileSync(authFile, path.join(codexHome, 'auth.json'));
  pass('Codex auth.json copied into the scratch HOME');
  return true;
};

const prepareAuth = (scenario: LiveScenario, workspace: ScenarioWorkspace): boolean =>
  scenario.binary === 'claude' ? prepareClaudeAuth() : prepareCodexAuth(workspace);

const writeRunLog = (scenario: LiveScenario, output: string): string => {
  const logDir = process.env['WF_LIVE_LOG_DIR'] ?? path.join(os.tmpdir(), 'wf-live-smoke');
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, `${scenario.binary}.log`);
  fs.writeFileSync(logPath, output, 'utf-8');
  return logPath;
};

const runImplement = (workspace: ScenarioWorkspace): { exitCode: number | null; output: string } => {
  const result = spawnSync(
    'node',
    [distMainPath, 'issue:implement', workspace.planPath, '--no-branch', '--skip-install'],
    {
      cwd: workspace.repoDir,
      env: { ...process.env, HOME: workspace.homeDir },
      encoding: 'utf-8',
      maxBuffer: 1024 * 1024 * 50,
      timeout: RUN_TIMEOUT_MS,
    },
  );
  const timeoutNote = result.error ? `\n[spawn error] ${result.error.message}\n` : '';
  return { exitCode: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}${timeoutNote}` };
};

const verifyRun = (
  scenario: LiveScenario, workspace: ScenarioWorkspace, run: { exitCode: number | null; output: string },
): void => {
  const tail = run.output.slice(-LOG_TAIL_CHARS);
  if (run.exitCode === 0) pass(`${scenario.binary}: issue:implement exits 0`);
  else fail(`${scenario.binary}: issue:implement exits 0`, `exitCode=${run.exitCode}\n${tail}`);

  const readme = fs.readFileSync(path.join(workspace.repoDir, 'README.md'), 'utf-8');
  if (readme.includes(scenario.marker)) pass(`${scenario.binary}: README.md contains the marker line`);
  else fail(`${scenario.binary}: README.md contains the marker line`, `README.md:\n${readme}`);

  const modified = git(workspace.repoDir, ['diff', '--name-only', 'HEAD']).split('\n').filter(Boolean);
  if (modified.length === 1 && modified[0] === 'README.md') pass(`${scenario.binary}: only README.md was modified`);
  else fail(`${scenario.binary}: only README.md was modified`, `modified=${JSON.stringify(modified)}`);
};

const runScenario = (scenario: LiveScenario): void => {
  console.log(colors.bold(`\n${scenario.binary} (${scenario.provider} / ${scenario.model})`));
  const workspace = createWorkspace(scenario);
  try {
    if (!checkBinaryVersion(scenario) || !prepareAuth(scenario, workspace)) return;
    const run = runImplement(workspace);
    console.log(`  log: ${writeRunLog(scenario, run.output)}`);
    verifyRun(scenario, workspace, run);
  } finally {
    fs.rmSync(workspace.tempRoot, { recursive: true, force: true });
  }
};

const selectedScenarios = (): LiveScenario[] => {
  const only = process.env['WF_LIVE_CLI'];
  return only ? liveScenarios.filter(scenario => scenario.binary === only) : liveScenarios;
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  issue:implement README edit — live Claude and Codex CLI smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js exists', 'Run `yarn build` first.');
    process.exit(1);
  }
  pass('dist/main.js exists');
  for (const scenario of selectedScenarios()) runScenario(scenario);
  summarise(counts);
};

main();
