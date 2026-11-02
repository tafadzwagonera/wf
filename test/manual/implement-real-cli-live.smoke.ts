/**
 * Manual smoke test: issue:implement edits README.md through the REAL Claude and Codex CLIs
 *
 * Run: nr test:manual implement-real-cli-live.smoke
 * Docker: docker compose run --rm -T --entrypoint yarn wf test:manual implement-real-cli-live.smoke
 *
 * Scenario: for each provider, a throwaway git repo holds a one-line README.md and a plan artifact that
 * appends a marker line to it. `issue:implement` runs with `implement: { backend: 'cli' }` against the real
 * `claude` / `codex` binaries on PATH. wf strips ANTHROPIC_API_KEY / OPENAI_API_KEY from headless children,
 * so each CLI is authenticated inside the isolated HOME instead: Claude through an `apiKeyHelper` script,
 * Codex through `codex login --with-api-key`.
 *
 * Requires: dist/main.js (yarn build), real `claude` and `codex` on PATH, ANTHROPIC_API_KEY and OPENAI_API_KEY
 * exported. Spends real API credits (two tiny edits).
 *
 * Verify (per provider):
 *   1. The CLI authenticates headlessly with no API key in its environment.
 *   2. issue:implement exits 0.
 *   3. README.md ends with the marker line the plan asked for.
 *   4. README.md is the only file changed in the repo.
 *
 * Logs: each run streams to <LIVE_SMOKE_LOG_DIR>/<provider>.log (default: the OS temp dir) so it can be tailed.
 * Teardown: remove the temp repo, HOME tree and credential files.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  buildPlanArtifactFilename,
  hashPlanArtifactSources,
  writePlanArtifactManifest,
} from '../../src/common/utils/plan-artifact';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const projectRoot = path.resolve(__dirname, '../..');
const distMainPath = path.join(projectRoot, 'dist', 'main.js');
const IMPLEMENT_TIMEOUT_MS = 10 * 60 * 1000;

type Provider = 'anthropic' | 'openai';

type Scenario = {
  provider: Provider;
  binary: string;
  keyEnvName: string;
  model: string;
  markerLine: string;
};

type Workspace = {
  tempRoot: string;
  repoDir: string;
  homeDir: string;
  planPath: string;
};

const scenarios: Scenario[] = [
  {
    provider: 'anthropic', binary: 'claude', keyEnvName: 'ANTHROPIC_API_KEY',
    model: 'claude-haiku-5-5', markerLine: 'Live smoke marker: claude',
  },
  {
    provider: 'openai', binary: 'codex', keyEnvName: 'OPENAI_API_KEY',
    model: 'gpt-5.6-luna', markerLine: 'Live smoke marker: codex',
  },
];

const git = (cwd: string, args: string[]): string =>
  spawnSync('git', args, { cwd, encoding: 'utf-8' }).stdout ?? '';

const buildWfConfig = (scenario: Scenario): string => [
  'module.exports = {',
  '  ai: [',
  `    { provider: '${scenario.provider}', model: '${scenario.model}', default: true, apiKey: 'unused' },`,
  '  ],',
  '  stages: {',
  `    implement: { provider: '${scenario.provider}', backend: 'cli' },`,
  '  },',
  '};',
  '',
].join('\n');

const buildPlanJson = (repoName: string, scenario: Scenario): string => JSON.stringify({
  action: 'fix',
  summary: 'Append a marker line to README.md',
  steps: [`Append the exact line "${scenario.markerLine}" as a new final line of README.md. Change nothing else.`],
  estimatedComplexity: 'low',
  affectedFiles: [`${repoName}/README.md`],
  affectedRepositories: [repoName],
  risks: [],
});

const initRepo = (repoDir: string, scenario: Scenario): void => {
  git(repoDir, ['init']);
  git(repoDir, ['config', 'user.email', 'test@test.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'wf.config.js'), buildWfConfig(scenario), 'utf-8');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Smoke\n', 'utf-8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
};

const writePlanArtifact = (homeDir: string, repoName: string, scenario: Scenario): string => {
  const sourceStem = 'source';
  const hash = hashPlanArtifactSources([sourceStem]);
  const planPath = path.join(homeDir, '.wf', repoName, buildPlanArtifactFilename({ hash, action: 'fix', format: 'json' }));
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.writeFileSync(planPath, buildPlanJson(repoName, scenario), 'utf-8');
  writePlanArtifactManifest({
    artifactPath: planPath, action: 'fix', createdAt: new Date().toISOString(),
    hash, format: 'json', sourceKind: 'custom', sourceName: sourceStem,
  });
  return planPath;
};

const setupWorkspace = (scenario: Scenario): Workspace => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `wf-live-${scenario.binary}-`));
  const repoDir = path.join(tempRoot, 'repo');
  const homeDir = path.join(tempRoot, 'home');
  for (const dir of [repoDir, path.join(homeDir, '.wf', 'logs'), path.join(homeDir, '.wf', 'state')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  initRepo(repoDir, scenario);
  const planPath = writePlanArtifact(homeDir, path.basename(repoDir), scenario);
  return { tempRoot, repoDir, homeDir, planPath };
};

const authenticateClaude = (homeDir: string, apiKey: string): void => {
  const helperPath = path.join(homeDir, 'claude-key-helper.sh');
  fs.writeFileSync(helperPath, `#!/bin/sh\necho ${apiKey}\n`, { mode: 0o700 });
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: helperPath }));
};

const authenticateCodex = (homeDir: string, apiKey: string): boolean =>
  spawnSync('codex', ['login', '--with-api-key'], {
    input: apiKey, env: { ...process.env, HOME: homeDir }, encoding: 'utf-8',
  }).status === 0;

const buildKeylessEnv = (scenario: Scenario, homeDir: string): NodeJS.ProcessEnv => {
  const { [scenario.keyEnvName]: _omitted, ...rest } = process.env;
  return { ...rest, HOME: homeDir };
};

const probeAuthenticatedCli = (scenario: Scenario, homeDir: string): boolean => {
  const args = scenario.binary === 'claude'
    ? ['-p', 'Reply with the single word OK', '--model', scenario.model]
    : ['exec', '--skip-git-repo-check', '--model', scenario.model, 'Reply with the single word OK'];
  const probe = spawnSync(scenario.binary, args, {
    env: buildKeylessEnv(scenario, homeDir), encoding: 'utf-8', timeout: 120_000, input: '',
  });
  return probe.status === 0 && /\bOK\b/.test(probe.stdout ?? '');
};

const authenticate = (scenario: Scenario, homeDir: string, apiKey: string): boolean => {
  if (scenario.binary === 'claude') {
    authenticateClaude(homeDir, apiKey);
    return true;
  }
  return authenticateCodex(homeDir, apiKey);
};

type ImplementRun = { exitCode: number | null; logPath: string };

const runImplement = (scenario: Scenario, workspace: Workspace): Promise<ImplementRun> =>
  new Promise(resolve => {
    const logDir = process.env['LIVE_SMOKE_LOG_DIR'] ?? os.tmpdir();
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, `${scenario.provider}.log`);
    const logStream = fs.createWriteStream(logPath);
    const child = spawn(
      'node',
      [distMainPath, 'issue:implement', workspace.planPath, '--no-branch', '--skip-install'],
      { cwd: workspace.repoDir, env: buildKeylessEnv(scenario, workspace.homeDir), timeout: IMPLEMENT_TIMEOUT_MS },
    );
    child.stdout.pipe(logStream, { end: false });
    child.stderr.pipe(logStream, { end: false });
    child.on('close', exitCode => logStream.end(() => resolve({ exitCode, logPath })));
  });

const readLogTail = (logPath: string): string => fs.readFileSync(logPath, 'utf-8').slice(-1200);

const verifyReadme = (scenario: Scenario, repoDir: string): void => {
  const lines = fs.readFileSync(path.join(repoDir, 'README.md'), 'utf-8').trimEnd().split('\n');
  if (lines.at(-1) === scenario.markerLine) {
    pass(`${scenario.binary}: README.md ends with "${scenario.markerLine}"`);
    return;
  }
  fail(`${scenario.binary}: README.md ends with "${scenario.markerLine}"`, `last line: ${lines.at(-1)}`);
};

const verifyOnlyReadmeChanged = (scenario: Scenario, repoDir: string): void => {
  const changed = git(repoDir, ['status', '--porcelain']).split('\n').filter(Boolean).map(line => line.slice(3));
  const unexpected = changed.filter(file => file !== 'README.md');
  if (changed.includes('README.md') && unexpected.length === 0) {
    pass(`${scenario.binary}: README.md is the only changed file`);
    return;
  }
  fail(`${scenario.binary}: README.md is the only changed file`, `changed: ${JSON.stringify(changed)}`);
};

const authenticateAndProbe = (scenario: Scenario, homeDir: string, apiKey: string): boolean => {
  if (!authenticate(scenario, homeDir, apiKey)) {
    fail(`${scenario.binary}: login succeeds`, `${scenario.binary} login exited non-zero`);
    return false;
  }
  if (!probeAuthenticatedCli(scenario, homeDir)) {
    fail(`${scenario.binary}: authenticates headlessly without ${scenario.keyEnvName}`, 'probe prompt got no OK reply');
    return false;
  }
  pass(`${scenario.binary}: authenticates headlessly without ${scenario.keyEnvName}`);
  return true;
};

const verifyRun = (scenario: Scenario, { exitCode, logPath }: ImplementRun): void => {
  if (exitCode === 0) {
    pass(`${scenario.binary}: issue:implement exits 0 (log: ${logPath})`);
    return;
  }
  fail(`${scenario.binary}: issue:implement exits 0`, `exitCode=${exitCode} log=${logPath}\n${readLogTail(logPath)}`);
};

const runWorkspace = async (scenario: Scenario, workspace: Workspace, apiKey: string): Promise<void> => {
  if (!authenticateAndProbe(scenario, workspace.homeDir, apiKey)) return;
  verifyRun(scenario, await runImplement(scenario, workspace));
  verifyReadme(scenario, workspace.repoDir);
  verifyOnlyReadmeChanged(scenario, workspace.repoDir);
};

const runScenario = async (scenario: Scenario): Promise<void> => {
  console.log(`\n issue:implement via real ${scenario.binary} CLI (${scenario.model})\n`);
  const apiKey = process.env[scenario.keyEnvName];
  if (!apiKey) {
    fail(`${scenario.binary}: ${scenario.keyEnvName} is exported`, 'export it in the parent shell');
    return;
  }
  const workspace = setupWorkspace(scenario);
  try {
    await runWorkspace(scenario, workspace, apiKey);
  } finally {
    fs.rmSync(workspace.tempRoot, { recursive: true, force: true });
  }
};

const verifyPreconditions = (): boolean => {
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js exists', 'Run `yarn build` first.');
    return false;
  }
  pass('dist/main.js exists');
  const missing = scenarios.filter(({ binary }) => spawnSync('sh', ['-c', `command -v ${binary}`]).status !== 0);
  for (const { binary } of missing) fail(`real ${binary} is on PATH`, `install the ${binary} CLI`);
  return missing.length === 0;
};

async function main(): Promise<void> {
  console.log('\n issue:implement against the real Claude and Codex CLIs\n');
  if (verifyPreconditions()) {
    for (const scenario of scenarios) await runScenario(scenario);
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
