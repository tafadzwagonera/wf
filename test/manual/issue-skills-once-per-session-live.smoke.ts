/**
 * Manual Test: `wf issue --from plan --to implement` injects each configured skill once (live Claude CLI)
 *
 * Run: nr test:manual issue-skills-once-per-session-live.smoke
 * Docker: docker compose run --rm -T -v "$PWD/live-logs:/logs" -e LIVE_SMOKE_LOG_DIR=/logs \
 *   --entrypoint yarn wf test:manual issue-skills-once-per-session-live.smoke
 *
 * Verifies:
 *   1. The command exits 0 and README.md ends with the marker line the spec asked for
 *   2. The implement stage never injects test-driven-development again (one load per plan attempt; a plan-quality
 *      retry starts its own session, so it legitimately injects its skills once more), and coding-style loads once
 *   3. The implement stage logs one "already loaded in session, skipping" line for test-driven-development
 *   4. The implement stage reports the same provider session ID as the last plan attempt (the resume happened)
 *   5. The session file records loadedSkills on the plan and implement stages
 *
 * Calls the real `claude` CLI and spends real API credits. Needs dist/main.js (yarn build) and ANTHROPIC_API_KEY.
 * Skips when either `claude` or the key is missing.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const projectRoot = path.resolve(__dirname, '../..');
const distMainPath = path.join(projectRoot, 'dist', 'main.js');
const RUN_TIMEOUT_IN_MS = 15 * 60 * 1000;
const MODEL = 'claude-haiku-5-5';
const MARKER_LINE = 'Live skills marker';
const planSkills = ['test-driven-development', 'writing-plans'];
const implementSkills = ['coding-style', 'test-driven-development'];
const SKIP_LINE = "Skill('test-driven-development') already loaded in session, skipping";

type Workspace = { tempRoot: string; repoDir: string; homeDir: string; wfHome: string; specPath: string };
type Run = { exitCode: number | null; output: string; logPath: string };
type SessionFile = { stages: Record<string, { loadedSkills?: string[] }> };

const git = (cwd: string, args: string[]): string =>
  spawnSync('git', args, { cwd, encoding: 'utf-8' }).stdout ?? '';

const buildWfConfig = (): string => [
  'module.exports = {',
  `  ai: [{ provider: 'anthropic', model: '${MODEL}', default: true, apiKey: 'unused' }],`,
  '  stages: {',
  `    plan: { provider: 'anthropic', backend: 'cli', skills: ${JSON.stringify(planSkills)} },`,
  `    implement: { provider: 'anthropic', backend: 'cli', skills: ${JSON.stringify(implementSkills)} },`,
  '  },',
  '};',
  '',
].join('\n');

const buildSpec = (): string =>
  `# Add marker line\n\nAppend the exact line "${MARKER_LINE}" as the final line of README.md. Change nothing else.\n`;

const initRepo = (repoDir: string): void => {
  git(repoDir, ['init']);
  git(repoDir, ['config', 'user.email', 'test@test.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'wf.config.js'), buildWfConfig(), 'utf-8');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Live\n', 'utf-8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
};

const authenticateClaude = (homeDir: string, apiKey: string): void => {
  const helperPath = path.join(homeDir, 'claude-key-helper.sh');
  fs.writeFileSync(helperPath, `#!/bin/sh\necho ${apiKey}\n`, { mode: 0o700 });
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: helperPath }));
};

const setupWorkspace = (apiKey: string): Workspace => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-live-skills-'));
  const homeDir = path.join(tempRoot, 'home');
  const wfHome = path.join(homeDir, '.wf');
  const repoDir = path.join(tempRoot, 'workspace', 'repo');
  for (const dir of [repoDir, path.join(wfHome, 'repo'), path.join(wfHome, 'logs'), path.join(wfHome, 'state')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  initRepo(repoDir);
  const specPath = path.join(tempRoot, 'workspace', 'spec.md');
  fs.writeFileSync(specPath, buildSpec(), 'utf-8');
  authenticateClaude(homeDir, apiKey);
  return { tempRoot, repoDir, homeDir, wfHome, specPath };
};

const buildKeylessEnv = (workspace: Workspace): NodeJS.ProcessEnv => {
  const { ANTHROPIC_API_KEY: _omitted, ...rest } = process.env;
  return { ...rest, HOME: workspace.homeDir, WF_HOME: workspace.wfHome };
};

const buildWorkflowArgs = (workspace: Workspace): string[] => [
  distMainPath, 'issue', '--custom-plan', workspace.specPath, '--action', 'fix',
  '--from', 'plan', '--to', 'implement', '--no-branch', '-r', 'repo',
];

const openLogStream = (): { logPath: string; logStream: fs.WriteStream } => {
  const logDir = process.env['LIVE_SMOKE_LOG_DIR'] ?? os.tmpdir();
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, 'issue-skills-once.log');
  return { logPath, logStream: fs.createWriteStream(logPath) };
};

const spawnWorkflow = (workspace: Workspace): ChildProcessWithoutNullStreams =>
  spawn('node', buildWorkflowArgs(workspace), {
    cwd: path.dirname(workspace.repoDir), env: buildKeylessEnv(workspace), timeout: RUN_TIMEOUT_IN_MS,
  });

const buildRun = (exitCode: number | null, chunks: Buffer[], logPath: string): Run => ({
  exitCode, output: stripVTControlCharacters(Buffer.concat(chunks).toString('utf-8')), logPath,
});

const runWorkflow = (workspace: Workspace): Promise<Run> =>
  new Promise(resolve => {
    const { logPath, logStream } = openLogStream();
    const chunks: Buffer[] = [];
    const child = spawnWorkflow(workspace);
    const collect = (chunk: Buffer): void => {
      chunks.push(chunk);
      logStream.write(chunk);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.stdin.end();
    child.on('close', exitCode => logStream.end(() => resolve(buildRun(exitCode, chunks, logPath))));
  });

const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1;

const readAgentLogs = (wfHome: string): string => {
  const logDir = path.join(wfHome, 'logs');
  return fs.readdirSync(logDir).filter(name => name.startsWith('agent-'))
    .map(name => fs.readFileSync(path.join(logDir, name), 'utf-8')).join('\n');
};

const readSession = (wfHome: string): SessionFile | undefined => {
  const sessionDir = path.join(wfHome, 'state', 'sessions');
  const file = fs.existsSync(sessionDir) ? fs.readdirSync(sessionDir).find(name => name.endsWith('.json')) : undefined;
  return file ? JSON.parse(fs.readFileSync(path.join(sessionDir, file), 'utf-8')) as SessionFile : undefined;
};

const verifyExitAndReadme = (run: Run, repoDir: string): void => {
  if (run.exitCode === 0) pass(`wf issue exits 0 (log: ${run.logPath})`);
  else fail('wf issue exits 0', `exitCode=${run.exitCode}\n${run.output.slice(-1200)}`);
  const lastLine = fs.readFileSync(path.join(repoDir, 'README.md'), 'utf-8').trimEnd().split('\n').at(-1);
  if (lastLine === MARKER_LINE) pass(`README.md ends with "${MARKER_LINE}"`);
  else fail(`README.md ends with "${MARKER_LINE}"`, `last line: ${lastLine}`);
};

const loadedCount = (text: string, skill: string): number => countOccurrences(text, `Skill('${skill}') loaded`);

const verifyLoadedLines = (label: string, text: string): void => {
  const planAttempts = loadedCount(text, 'writing-plans');
  const tddLoads = loadedCount(text, 'test-driven-development');
  const styleLoads = loadedCount(text, 'coding-style');
  if (planAttempts >= 1) pass(`${label}: the plan stage loaded writing-plans ${planAttempts} time(s)`);
  else fail(`${label}: the plan stage loaded writing-plans`, 'found 0');
  const tddLabel = `${label}: test-driven-development loaded once per plan attempt, never by implement`;
  if (tddLoads === planAttempts) pass(tddLabel);
  else fail(tddLabel, `plan attempts=${planAttempts} loads=${tddLoads}`);
  if (styleLoads === 1) pass(`${label}: coding-style loaded exactly once`);
  else fail(`${label}: coding-style loaded exactly once`, `found ${styleLoads}`);
};

const verifySkipLine = (label: string, text: string): void => {
  const skips = countOccurrences(text, SKIP_LINE);
  if (skips === 1) pass(`${label}: implement logs the skip line once`);
  else fail(`${label}: implement logs the skip line once`, `found ${skips}`);
};

const verifySameProviderSession = (output: string): void => {
  const ids = [...output.matchAll(/Provider session: (\S+)/g)].map(match => match[1]);
  const [implementId, planId] = [ids.at(-1), ids.at(-2)];
  if (ids.length >= 2 && implementId === planId) pass(`implement resumed the last plan session ${planId}`);
  else fail('implement resumed the last plan session', `ids: ${JSON.stringify(ids)}`);
};

const verifySessionFile = (wfHome: string): void => {
  const session = readSession(wfHome);
  const plan = session?.stages['plan']?.loadedSkills ?? [];
  const implement = session?.stages['implement']?.loadedSkills ?? [];
  const planOk = planSkills.every(skill => plan.includes(skill));
  const implementOk = implementSkills.every(skill => implement.includes(skill));
  if (planOk && implementOk) pass('session file records loadedSkills for plan and implement');
  else fail('session file records loadedSkills', `plan=${JSON.stringify(plan)} implement=${JSON.stringify(implement)}`);
};

const verifyRun = (run: Run, workspace: Workspace): void => {
  const agentLog = readAgentLogs(workspace.wfHome);
  verifyExitAndReadme(run, workspace.repoDir);
  verifyLoadedLines('stdout', run.output);
  verifyLoadedLines('agent log', agentLog);
  verifySkipLine('stdout', run.output);
  verifySkipLine('agent log', agentLog);
  verifySameProviderSession(run.output);
  verifySessionFile(workspace.wfHome);
};

const canRun = (): boolean => {
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js exists', 'Run `yarn build` first.');
    return false;
  }
  const hasClaude = spawnSync('sh', ['-c', 'command -v claude']).status === 0;
  if (hasClaude && process.env['ANTHROPIC_API_KEY']) return true;
  console.log('  SKIP  needs the real `claude` CLI on PATH and ANTHROPIC_API_KEY exported');
  return false;
};

async function main(): Promise<void> {
  console.log('\n wf issue --from plan --to implement: each skill injected once (live Claude CLI)\n');
  if (canRun()) {
    const workspace = setupWorkspace(process.env['ANTHROPIC_API_KEY'] ?? '');
    try {
      verifyRun(await runWorkflow(workspace), workspace);
    } finally {
      fs.rmSync(workspace.tempRoot, { recursive: true, force: true });
    }
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
