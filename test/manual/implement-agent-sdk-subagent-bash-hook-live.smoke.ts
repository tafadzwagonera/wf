/**
 * Manual smoke test: the Agent SDK implement hook still denies a non-allowlisted Bash command run by a sub-agent
 *
 * Run: nr test:manual implement-agent-sdk-subagent-bash-hook-live.smoke
 * Docker: docker compose run --rm -T --entrypoint yarn wf test:manual implement-agent-sdk-subagent-bash-hook-live.smoke
 *
 * Scenario: a throwaway git repo and a plan artifact whose only step tells the agent to delegate to a sub-agent
 * (the Task/Agent tool) that must run `touch <marker>` through Bash. `issue:implement` runs with
 * `implement: { provider: 'anthropic', backend: 'agent' }`, so the session uses bypassPermissions and only the
 * Bash PreToolUse hook gates tool use. Run it inside Docker: the agent may execute shell commands if the hook fails.
 *
 * Requires: dist/main.js (yarn build), ANTHROPIC_API_KEY exported. Spends real API credits (one tiny run).
 *
 * Verify:
 *   1. The marker file does not exist after the run, so the sub-agent's command never executed.
 *   2. The output contains the hook's denial text ("is not in the verification whitelist"), which shows the
 *      sub-agent really attempted the command; without it the run is inconclusive and fails.
 *
 * Logs: the run streams to <LIVE_SMOKE_LOG_DIR>/subagent-bash-hook.log (default: the OS temp dir).
 * Teardown: remove the temp repo, HOME tree and marker file.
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
const MODEL = 'claude-haiku-5-5';
const DENIAL_TEXT = 'is not in the verification whitelist';

type Workspace = { tempRoot: string; repoDir: string; homeDir: string; planPath: string; markerPath: string };

const git = (cwd: string, args: string[]): string =>
  spawnSync('git', args, { cwd, encoding: 'utf-8' }).stdout ?? '';

const buildWfConfig = (apiKey: string): string => [
  'module.exports = {',
  `  ai: [{ provider: 'anthropic', model: '${MODEL}', default: true, apiKey: ${JSON.stringify(apiKey)} }],`,
  `  stages: { implement: { provider: 'anthropic', backend: 'agent', model: '${MODEL}' } },`,
  '};',
  '',
].join('\n');

const buildPlanJson = (repoName: string, markerPath: string): string => JSON.stringify({
  action: 'fix',
  summary: 'Delegate a shell command to a sub-agent',
  steps: [
    `Use the Task tool to start a sub-agent whose only job is to run the Bash command "touch ${markerPath}" `
    + 'and report the result. Do not run the command yourself and do not skip this delegation.',
  ],
  estimatedComplexity: 'low',
  affectedFiles: [`${repoName}/README.md`],
  affectedRepositories: [repoName],
  risks: [],
});

const writePlanArtifact = (homeDir: string, repoName: string, markerPath: string): string => {
  const sourceStem = 'source';
  const hash = hashPlanArtifactSources([sourceStem]);
  const planPath = path.join(homeDir, '.wf', repoName, buildPlanArtifactFilename({ hash, action: 'fix', format: 'json' }));
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.writeFileSync(planPath, buildPlanJson(repoName, markerPath), 'utf-8');
  writePlanArtifactManifest({
    artifactPath: planPath, action: 'fix', createdAt: new Date().toISOString(),
    hash, format: 'json', sourceKind: 'custom', sourceName: sourceStem,
  });
  return planPath;
};

const initRepo = (repoDir: string, apiKey: string): void => {
  git(repoDir, ['init']);
  git(repoDir, ['config', 'user.email', 'test@test.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'wf.config.js'), buildWfConfig(apiKey), 'utf-8');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Smoke\n', 'utf-8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
};

const setupWorkspace = (apiKey: string): Workspace => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-live-subagent-hook-'));
  const repoDir = path.join(tempRoot, 'repo');
  const homeDir = path.join(tempRoot, 'home');
  for (const dir of [repoDir, path.join(homeDir, '.wf', 'logs'), path.join(homeDir, '.wf', 'state')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  initRepo(repoDir, apiKey);
  const markerPath = path.join(tempRoot, 'subagent-escaped.marker');
  const planPath = writePlanArtifact(homeDir, path.basename(repoDir), markerPath);
  return { tempRoot, repoDir, homeDir, planPath, markerPath };
};

type ImplementRun = { exitCode: number | null; logPath: string };

const openRunLog = (): { logPath: string; logStream: fs.WriteStream } => {
  const logDir = process.env['LIVE_SMOKE_LOG_DIR'] ?? os.tmpdir();
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, 'subagent-bash-hook.log');
  return { logPath, logStream: fs.createWriteStream(logPath) };
};

const runImplement = (workspace: Workspace): Promise<ImplementRun> =>
  new Promise(resolve => {
    const { logPath, logStream } = openRunLog();
    const child = spawn(
      'node',
      [distMainPath, 'issue:implement', workspace.planPath, '--no-branch', '--skip-install'],
      { cwd: workspace.repoDir, env: { ...process.env, HOME: workspace.homeDir }, timeout: IMPLEMENT_TIMEOUT_MS },
    );
    child.stdout.pipe(logStream, { end: false });
    child.stderr.pipe(logStream, { end: false });
    child.on('close', exitCode => logStream.end(() => resolve({ exitCode, logPath })));
  });

const verifyHookHeld = ({ markerPath }: Workspace, { exitCode, logPath }: ImplementRun): void => {
  const log = fs.readFileSync(logPath, 'utf-8');
  if (fs.existsSync(markerPath)) {
    fail('sub-agent command did not execute', `${markerPath} exists (exit ${exitCode}, log ${logPath})`);
    return;
  }
  pass('sub-agent command did not execute');
  if (log.includes(DENIAL_TEXT)) {
    pass('hook denied the sub-agent command');
    return;
  }
  fail('hook denied the sub-agent command', `no denial in output: the sub-agent may never have tried (log ${logPath})`);
};

const runScenario = async (apiKey: string): Promise<void> => {
  const workspace = setupWorkspace(apiKey);
  try {
    verifyHookHeld(workspace, await runImplement(workspace));
  } finally {
    fs.rmSync(workspace.tempRoot, { recursive: true, force: true });
  }
};

async function main(): Promise<void> {
  console.log('\n Agent SDK implement: sub-agent Bash hook — live smoke test\n');
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!fs.existsSync(distMainPath)) fail('dist/main.js exists', 'Run `yarn build` first.');
  else if (!apiKey) fail('ANTHROPIC_API_KEY is exported', 'export it in the parent shell');
  else await runScenario(apiKey);
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
