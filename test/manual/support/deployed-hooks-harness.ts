import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type GateRunResult } from './skill-gate-harness';
import { repoRoot } from './skills-sync-harness';

interface HookCommand {
  command: string;
}

interface HookEntry {
  matcher?: string;
  hooks: HookCommand[];
}

const deployedRepoPrefix = '~/Projects/wf';

export const seedHome = (home: string): void => {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }, null, 2));
};

export const runSyncHooks = (home: string): GateRunResult => {
  const result = spawnSync(
    path.join(repoRoot, 'node_modules', '.bin', 'ts-node'),
    ['-r', 'tsconfig-paths/register', 'scripts/sync-hooks.ts'],
    { cwd: repoRoot, env: { ...process.env, HOME: home }, encoding: 'utf8' },
  );
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

export const claudeCommandFor = (home: string, event: 'PreToolUse' | 'PostToolUse', matcher: string): string => {
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')) as {
    hooks: Record<string, HookEntry[]>;
  };
  const command = settings.hooks[event]?.find(entry => entry.matcher === matcher)?.hooks[0]?.command;
  if (!command) throw new Error(`No ${event} command for matcher ${matcher}`);
  return command;
};

export const codexStopCommandFor = (home: string, scriptName: string): string => {
  const hooks = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8')) as {
    hooks: { Stop: HookEntry[] };
  };
  const command = hooks.hooks.Stop[0].hooks.map(hook => hook.command).find(c => c.includes(scriptName));
  if (!command) throw new Error(`No Stop command containing ${scriptName}`);
  return command;
};

export const runDeployedCommand = (
  command: string,
  options: { home: string; input?: string },
): GateRunResult => {
  const result = spawnSync('bash', ['-c', command.replaceAll(deployedRepoPrefix, repoRoot)], {
    cwd: repoRoot,
    input: options.input ?? '',
    env: { ...process.env, HOME: options.home, WF_MANAGED_SESSION: '' },
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};
