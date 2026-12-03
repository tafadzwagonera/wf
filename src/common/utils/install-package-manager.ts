import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { appendToLogFile } from '../logger/log-file-writer';
import type { PackageManager } from '../types/detection.schema';
import { findExecutableOnPath } from './find-executable-on-path';

const INSTALL_TIMEOUT_MS = 5 * 60_000;
const OUTPUT_TAIL_LINES = 20;
const LOG_CONTEXT = 'detect';

export const NODE_ADVISORY = 'npm comes with Node. Install Node LTS from https://nodejs.org/en/download '
  + 'or run nvm install --lts, then rerun.';

export interface InstallCommand {
  command: string;
  args: string[];
}

export interface CommandRunResult {
  exitCode: number | null;
  outputTail: string;
}

export type RunInstallCommand = (
  command: InstallCommand, onSpawn?: (kill: () => void) => void,
) => Promise<CommandRunResult>;

export type InstallOutcome
  = | { ok: true; commands: string[]; nodeBinDir?: string }
    | { ok: false; detail: string; commands: string[] };

export interface InstallPackageManagerParams {
  packageManager: PackageManager;
  version?: string;
  run?: RunInstallCommand;
  onCommand?: (commandLine: string) => void;
  onSpawn?: (kill: () => void) => void;
}

export const packageManagerInstallers: Record<PackageManager, string> = {
  npm: 'advisory only; wf never installs Node',
  yarn: 'Corepack (corepack enable, corepack prepare), else npm install -g',
  pnpm: 'Corepack (corepack enable, corepack prepare), else npm install -g',
  bun: 'official installer (curl -fsSL https://bun.sh/install | bash)',
  deno: 'official installer (curl -fsSL https://deno.land/install.sh | sh)',
};

const shellInstallers: Partial<Record<PackageManager, string>> = {
  bun: 'curl -fsSL https://bun.sh/install | bash',
  deno: 'curl -fsSL https://deno.land/install.sh | sh',
};

export const formatInstallCommand = ({ command, args }: InstallCommand): string => [command, ...args].join(' ');

const appendTail = (tail: string[], chunk: string): string[] =>
  [...tail, ...chunk.split('\n').filter(Boolean)].slice(-OUTPUT_TAIL_LINES);

const createTailBuffer = (): { push: (text: string) => void; read: () => string } => {
  let completeLines: string[] = [];
  let partial = '';
  return {
    push: text => {
      const pieces = (partial + text).split('\n');
      partial = pieces.pop() ?? '';
      completeLines = appendTail(completeLines, pieces.join('\n'));
    },
    read: () => appendTail(completeLines, partial).join('\n'),
  };
};

const forwardAndTail = (stream: NodeJS.WriteStream, onChunk: (text: string) => void) => (chunk: Buffer): void => {
  stream.write(chunk);
  onChunk(chunk.toString());
};

export const runInstallCommand: RunInstallCommand = ({ command, args }, onSpawn) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: os.homedir(), env: process.env, stdio: ['inherit', 'pipe', 'pipe'], timeout: INSTALL_TIMEOUT_MS,
    });
    onSpawn?.(() => child.kill('SIGTERM'));
    const tail = createTailBuffer();
    child.stdout?.on('data', forwardAndTail(process.stdout, tail.push));
    child.stderr?.on('data', forwardAndTail(process.stderr, tail.push));
    child.once('error', reject);
    child.once('close', exitCode => resolve({ exitCode, outputTail: tail.read() }));
  });

const resolveSystemNodeBinDir = (): string | undefined => {
  const nodePath = process.env.WF_NODE_PATH || findExecutableOnPath('node');
  return nodePath ? path.dirname(nodePath) : undefined;
};

const toolBeside = (binDir: string, tool: string): string | undefined => {
  const candidate = path.join(binDir, tool);
  return fs.existsSync(candidate) ? candidate : undefined;
};

const defaultCorepackVersion = (packageManager: PackageManager): string => (packageManager === 'yarn' ? 'stable' : 'latest');

const corepackCommands = (corepack: string, spec: string): InstallCommand[] => [
  { command: corepack, args: ['enable'] },
  { command: corepack, args: ['prepare', spec, '--activate'] },
];

const failureDetail = (command: InstallCommand, result: CommandRunResult): string =>
  `${formatInstallCommand(command)} exited with code ${result.exitCode ?? 'unknown'}\n${result.outputTail}`.trim();

const runSequence = async (
  commands: InstallCommand[], params: InstallPackageManagerParams,
): Promise<{ ok: true } | { ok: false; detail: string }> => {
  const run = params.run ?? runInstallCommand;
  for (const command of commands) {
    params.onCommand?.(formatInstallCommand(command));
    const result = await run(command, params.onSpawn).catch((error: unknown): CommandRunResult => ({
      exitCode: null, outputTail: error instanceof Error ? error.message : String(error),
    }));
    if (result.exitCode !== 0) return { ok: false, detail: failureDetail(command, result) };
  }
  return { ok: true };
};

const installViaCorepack = async (
  params: InstallPackageManagerParams, corepack: string,
): Promise<{ ok: boolean; commands: string[] }> => {
  const { packageManager, version } = params;
  const commands = corepackCommands(corepack, `${packageManager}@${version ?? defaultCorepackVersion(packageManager)}`);
  const result = await runSequence(commands, params);
  if (!result.ok) appendToLogFile('WARN', `package-manager.corepack_failed pm=${packageManager}`, LOG_CONTEXT);
  return { ok: result.ok, commands: commands.map(formatInstallCommand) };
};

const installViaNpmGlobal = async (params: InstallPackageManagerParams, npm: string): Promise<InstallOutcome> => {
  const global: InstallCommand = { command: npm, args: ['install', '-g', `${params.packageManager}@${params.version ?? 'latest'}`] };
  const result = await runSequence([global], params);
  const commands = [formatInstallCommand(global)];
  return result.ok ? { ok: true, commands } : { ok: false, detail: result.detail, commands };
};

const installWithNode = async (params: InstallPackageManagerParams, nodeBinDir: string): Promise<InstallOutcome> => {
  const corepack = toolBeside(nodeBinDir, 'corepack');
  const npm = toolBeside(nodeBinDir, 'npm');
  const viaCorepack = corepack ? await installViaCorepack(params, corepack) : { ok: false, commands: [] };
  if (viaCorepack.ok) return { ok: true, commands: viaCorepack.commands, nodeBinDir };
  if (!npm) {
    const detail = corepack ? 'corepack failed and npm was not found beside Node' : NODE_ADVISORY;
    return { ok: false, detail, commands: viaCorepack.commands };
  }
  const viaNpm = await installViaNpmGlobal(params, npm);
  const commands = [...viaCorepack.commands, ...viaNpm.commands];
  return viaNpm.ok ? { ok: true, commands, nodeBinDir } : { ok: false, detail: viaNpm.detail, commands };
};

const installWithShell = async (params: InstallPackageManagerParams, script: string): Promise<InstallOutcome> => {
  const command: InstallCommand = { command: 'sh', args: ['-c', script] };
  const result = await runSequence([command], params);
  const commands = [formatInstallCommand(command)];
  return result.ok ? { ok: true, commands } : { ok: false, detail: result.detail, commands };
};

/**
 * Install a package manager with its official installer; never uses Homebrew.
 *
 * @param params - The tool, an optional version, and hooks for running and reporting commands
 * @returns The commands that ran and whether they succeeded; npm is advisory and always reports failure
 */
export const installPackageManager = async (params: InstallPackageManagerParams): Promise<InstallOutcome> => {
  const { packageManager } = params;
  if (packageManager === 'npm') return { ok: false, detail: NODE_ADVISORY, commands: [] };
  const script = shellInstallers[packageManager];
  if (script) return installWithShell(params, script);
  const nodeBinDir = resolveSystemNodeBinDir();
  if (!nodeBinDir) return { ok: false, detail: NODE_ADVISORY, commands: [] };
  return installWithNode(params, nodeBinDir);
};

const resolveHomeSubdir = (envName: string, fallback: string): string => {
  const base = process.env[envName];
  return base ? path.join(base, 'bin') : fallback;
};

const defaultPnpmHomeSegments = (): string[] =>
  process.platform === 'darwin' ? ['Library', 'pnpm'] : ['.local', 'share', 'pnpm'];

const pnpmHome = (): string =>
  process.env.PNPM_HOME ?? path.join(os.homedir(), ...defaultPnpmHomeSegments());

interface InstalledTool {
  packageManager: PackageManager;
  nodeBinDir?: string;
}

const installedToolDirs = (params: InstalledTool): Array<string | undefined> => {
  switch (params.packageManager) {
    case 'bun': return [resolveHomeSubdir('BUN_INSTALL', path.join(os.homedir(), '.bun', 'bin'))];
    case 'deno': return [resolveHomeSubdir('DENO_INSTALL', path.join(os.homedir(), '.deno', 'bin'))];
    case 'pnpm': return [pnpmHome(), params.nodeBinDir];
    default: return [params.nodeBinDir];
  }
};

/**
 * Prepend the directory the just-installed package manager was written to onto this process's PATH.
 *
 * @param params - The package manager that was installed and the Node bin directory it was written to, when known
 * @returns The directories that were added
 */
export const refreshPathAfterInstall = (params: InstalledTool): string[] => {
  const candidates = installedToolDirs(params).filter((dir): dir is string => Boolean(dir));
  const current = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const existing = candidates.filter(dir => fs.existsSync(dir));
  const added = existing.filter(dir => !current.includes(dir));
  const rest = current.filter(dir => !existing.includes(dir));
  process.env.PATH = [...existing, ...rest].join(path.delimiter);
  return added;
};

const detectIndent = (raw: string): string => /^([\t ]+)\S/m.exec(raw)?.[1] ?? '  ';

/**
 * Append a `packageManager` field to package.json, preserving indent and line ending.
 *
 * @param params - The package.json path and the `<pm>@<version>` value to add
 */
export const pinPackageManagerField = (params: { packageJsonPath: string; value: string }): void => {
  const { packageJsonPath, value } = params;
  const raw = fs.readFileSync(packageJsonPath, 'utf-8');
  const firstNewline = raw.indexOf('\n');
  const lineEnding = firstNewline > 0 && raw[firstNewline - 1] === '\r' ? '\r\n' : '\n';
  JSON.parse(raw);
  const closingIndex = raw.lastIndexOf('}');
  const beforeClosing = raw.slice(0, closingIndex);
  const lastEntry = beforeClosing.trimEnd();
  const closingWhitespace = beforeClosing.slice(lastEntry.length) || lineEnding;
  const separator = lastEntry.endsWith('{') ? '' : ',';
  const keyLine = `${detectIndent(raw)}"packageManager": ${JSON.stringify(value)}`;
  const written = `${lastEntry}${separator}${lineEnding}${keyLine}${closingWhitespace}${raw.slice(closingIndex)}`;
  fs.writeFileSync(packageJsonPath, written);
};
