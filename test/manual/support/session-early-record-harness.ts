import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { distMainPath } from './implement-cli-harness';

export type CrashingCli = 'claude' | 'codex';

export type SessionScenarioDirs = { repoDir: string; homeDir: string; binDir: string };

export type SessionRunResult = { exitCode: number | null; output: string; timedOut: boolean };

export type StageRecord = { providerSessionId: string | null; completedAt: string | null };

export type SavedSession = { sessionId: string; stages: Record<string, StageRecord | undefined> };

const versionOutput: Record<CrashingCli, string> = {
  claude: '2.1.316 (Claude Code)',
  codex: 'codex-cli 0.150.0',
};

const buildInitEvent = (cli: CrashingCli, sessionId: string): string => JSON.stringify(
  cli === 'claude'
    ? { type: 'system', subtype: 'init', session_id: sessionId }
    : { type: 'thread.started', thread_id: sessionId },
);

export type CliCrashOptions = { sessionId: string; argvLog: string; hangMs?: number };

const buildCrashingCliSource = (cli: CrashingCli, options: CliCrashOptions): string => `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv[2] === '--version') {
  console.log(${JSON.stringify(versionOutput[cli])});
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(options.argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
fs.readFileSync(0, 'utf8');
console.log(${JSON.stringify(buildInitEvent(cli, options.sessionId))});
console.error('simulated provider crash after the session started');
setTimeout(() => process.exit(1), ${options.hangMs ?? 0});
`;

export const installCrashingCli = (binDir: string, cli: CrashingCli, options: CliCrashOptions): void => {
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, cli), buildCrashingCliSource(cli, options), { mode: 0o755 });
};

export const readArgvLog = (argvLog: string): string[][] => {
  if (!fs.existsSync(argvLog)) return [];
  return fs.readFileSync(argvLog, 'utf-8').split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
};

export const runWfCommand = (dirs: SessionScenarioDirs, args: string[], timeoutMs = 90_000): SessionRunResult => {
  const result = spawnSync('node', [distMainPath, ...args], {
    cwd: dirs.repoDir, encoding: 'utf-8', maxBuffer: 1024 * 1024 * 10, timeout: timeoutMs,
    env: {
      ...process.env, HOME: dirs.homeDir, WF_SKIP_CLI_VERSION_CHECK: '1',
      PATH: `${dirs.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
    },
  });
  return {
    exitCode: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT',
  };
};

export const runWfIssue = (dirs: SessionScenarioDirs, args: string[], timeoutMs = 90_000): SessionRunResult =>
  runWfCommand(dirs, ['issue', ...args], timeoutMs);

export const readSavedSession = (homeDir: string): SavedSession | undefined => {
  const sessionDir = path.join(homeDir, '.wf', 'state', 'sessions');
  if (!fs.existsSync(sessionDir)) return undefined;
  const [file] = fs.readdirSync(sessionDir).filter(name => name.endsWith('.json')).sort();
  return file ? JSON.parse(fs.readFileSync(path.join(sessionDir, file), 'utf-8')) as SavedSession : undefined;
};

export const readAgentLog = (homeDir: string): string => {
  const logDir = path.join(homeDir, '.wf', 'logs');
  if (!fs.existsSync(logDir)) return '';
  return fs.readdirSync(logDir).map(name => fs.readFileSync(path.join(logDir, name), 'utf-8')).join('');
};
