import { packageManagerScriptArgSeparator, type PackageManager } from './detect-repo-conventions';

export interface RunnerInvocation {
  script: string;
}

const npmBuiltInScripts = ['test', 'start', 'stop', 'restart'];

const toInvocation = (script: string | undefined): RunnerInvocation | null => script ? { script } : null;

const runnerPrefixes: Record<PackageManager, (script: string) => string> = {
  npm: script => `npm run ${script}`,
  yarn: script => `yarn ${script}`,
  deno: script => `deno task ${script}`,
  pnpm: script => `pnpm run ${script}`,
  bun: script => `bun run ${script}`,
};

export const formatRunnerInvocation = (packageManager: PackageManager, script: string, args?: string): string => {
  const runner = runnerPrefixes[packageManager](script);
  return args ? `${runner}${packageManagerScriptArgSeparator(packageManager)}${args}` : runner;
};

export const withWorkingDirectory = (command: string, dir: string | undefined): string =>
  dir && dir !== '.' ? `cd ${dir} && ${command}` : command;

const parseNpmInvocation = (second: string | undefined, third: string | undefined): RunnerInvocation | null => {
  if (second === 'run') return toInvocation(third);
  return second && npmBuiltInScripts.includes(second) ? { script: second } : null;
};

const parseRunInvocation = (second: string | undefined, third: string | undefined): RunnerInvocation | null =>
  second === 'run' ? toInvocation(third) : null;

const parseYarnInvocation = (second: string | undefined, third: string | undefined): RunnerInvocation | null =>
  toInvocation(second === 'run' ? third : second);

const parseDenoInvocation = (second: string | undefined, third: string | undefined): RunnerInvocation | null =>
  second === 'task' ? toInvocation(third) : null;

const runnerParsers: Record<string, typeof parseNpmInvocation> = {
  npm: parseNpmInvocation,
  yarn: parseYarnInvocation,
  pnpm: parseRunInvocation,
  bun: parseRunInvocation,
  deno: parseDenoInvocation,
};

export const parseRunnerInvocation = (command: string): RunnerInvocation | null => {
  const [runner, second, third] = command.trim().split(/\s+/);
  if (!runner) return null;
  if (runner === 'nr' || runner === 'npx') {
    return second ? { script: second } : null;
  }
  return runnerParsers[runner]?.(second, third) ?? null;
};
