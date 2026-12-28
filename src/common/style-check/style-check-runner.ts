import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { listChangedFiles } from '../../integrations/ai/adapters/shared-routing';
import { commandFailurePatterns } from '../../integrations/ai/adapters/verification-report';
import { WF_TOOLING_PATH_PATTERN } from '../constants';
import { appendToLogFile } from '../logger/log-file-writer';
import type { CliPresenter } from '../presentation/cli-presenter.service';
import type { WfStyleCheckConfig } from '../types/config.schema';
import type { VerificationOutcome } from '../types/agent.schema';
import { detectPackageManager } from '../utils/detect-repo-conventions';
import { getWfHomeDir } from '../utils/wf-paths';
import {
  countAddedLinesInRange, intersectsAddedLines, readAddedLineRanges, type AddedLines,
} from './changed-line-ranges';
import {
  FUNCTION_LENGTH_RULE,
  STYLE_CHECK_DEFAULT_MAX_FUNCTION_LINES,
  STYLE_CHECK_FILE_EXTENSIONS,
  buildStyleCheckConfig,
  renderStyleCheckConfigSource,
} from './style-check-config';

export const STYLE_CHECK_OUTCOME_ID = 'wf-style';
export const STYLE_CHECK_MAX_REPORTED_FINDINGS = 20;
const LOG_CONTEXT = 'style-check';
const INSTALLED_MARKER = '.installed';
const TOOL_FOLDER_VERSION = 'eslint-10.16.0';
const INSTALL_TIMEOUT_MS = 300_000;
const ESLINT_TIMEOUT_MS = 120_000;
const MAX_BUFFER_BYTES = 50 * 1024 * 1024;
const MAX_FAILURE_DETAIL_CHARS = 300;
const MAX_FINDING_MESSAGE_CHARS = 160;
const toolDependencies = {
  eslint: '10.16.0',
  'eslint-plugin-unicorn': '72.0.0',
  typescript: '5.9.3',
  'typescript-eslint': '8.57.0',
};

export interface StyleCheckParams {
  repoDir: string;
  config: WfStyleCheckConfig | undefined;
  presenter: CliPresenter;
}

interface EslintFileResult {
  filePath: string;
  messages: { line: number; endLine?: number; message: string; ruleId: string | null }[];
}

const getToolDir = (): string => path.join(getWfHomeDir(), 'tools', 'style-check', TOOL_FOLDER_VERSION);

const getEslintBinary = (toolDir: string): string => path.join(toolDir, 'node_modules', '.bin', 'eslint');

const skipped = (command: string, reason: string): VerificationOutcome => {
  appendToLogFile('INFO', `style-check.skipped reason=${reason}`, LOG_CONTEXT);
  return { id: STYLE_CHECK_OUTCOME_ID, command, policy: 'enforced', status: 'skipped', output: reason };
};

const describeFailure = (result: SpawnSyncReturns<string>): string => {
  const detail = result.error?.message ?? result.stderr ?? '';
  return `exit=${result.status ?? 'none'} ${detail.trim().slice(0, MAX_FAILURE_DETAIL_CHARS)}`.trim();
};

const hasStyleCheckExtension = (file: string): boolean => STYLE_CHECK_FILE_EXTENSIONS.includes(path.extname(file));

const isCheckableFile = (file: string, repoDir: string): boolean =>
  hasStyleCheckExtension(file) && !WF_TOOLING_PATH_PATTERN.test(file) && fs.existsSync(path.join(repoDir, file));

const findCheckableFiles = async (params: StyleCheckParams): Promise<string[] | undefined> => {
  const changed = await listChangedFiles(params.repoDir, params.presenter);
  return changed && [...changed].filter(file => isCheckableFile(file, params.repoDir));
};

let installFailure: string | undefined;

export const resetStyleCheckInstallFailure = (): void => {
  installFailure = undefined;
};

const isInstalled = (toolDir: string): boolean => fs.existsSync(path.join(toolDir, INSTALLED_MARKER));

const writeToolManifest = (dir: string): void => {
  const manifest = { name: 'wf-style-check', private: true, dependencies: toolDependencies };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(dir, '.yarnrc.yml'), 'nodeLinker: node-modules\n');
};

const stageInstall = (stagingDir: string, params: StyleCheckParams): string | undefined => {
  fs.mkdirSync(stagingDir, { recursive: true });
  writeToolManifest(stagingDir);
  const packageManager = detectPackageManager(params.repoDir);
  const installMinutes = INSTALL_TIMEOUT_MS / 60_000;
  params.presenter.progress(`  Installing ESLint for the style check (one-time, needs network, up to ${installMinutes} minutes)...`);
  const startedAt = Date.now();
  const install = spawnSync(packageManager, ['install'], {
    cwd: stagingDir, encoding: 'utf8', timeout: INSTALL_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES,
  });
  if (install.error || install.status !== 0) return `${packageManager} install failed ${describeFailure(install)}`;
  appendToLogFile('INFO', `style-check.install-completed durationMs=${Date.now() - startedAt}`, LOG_CONTEXT);
  fs.writeFileSync(path.join(stagingDir, INSTALLED_MARKER), '');
  return undefined;
};

const removeStagingDir = (stagingDir: string): void => {
  try {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    appendToLogFile('WARN', `style-check.cleanup-failed path=${stagingDir} reason=${reason}`, LOG_CONTEXT);
  }
};

const replaceStaleToolDir = (stagingDir: string, toolDir: string): void => {
  const staleDir = `${toolDir}.stale-${randomUUID()}`;
  try {
    fs.renameSync(toolDir, staleDir);
    fs.renameSync(stagingDir, toolDir);
  } catch (error) {
    if (!isInstalled(toolDir)) throw error;
  } finally {
    removeStagingDir(staleDir);
  }
};

const promoteStagedInstall = (stagingDir: string, toolDir: string): void => {
  try {
    fs.renameSync(stagingDir, toolDir);
  } catch (error) {
    if (isInstalled(toolDir)) return;
    if (!fs.existsSync(toolDir)) throw error;
    replaceStaleToolDir(stagingDir, toolDir);
  }
};

const installToolFolder = (toolDir: string, params: StyleCheckParams): string | undefined => {
  const stagingDir = `${toolDir}.tmp-${randomUUID()}`;
  try {
    const failure = stageInstall(stagingDir, params);
    if (failure) return failure;
    promoteStagedInstall(stagingDir, toolDir);
    return undefined;
  } catch (error) {
    return `tool folder setup failed ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    removeStagingDir(stagingDir);
  }
};

const ensureToolFolder = (params: StyleCheckParams): { toolDir: string; failure?: string } => {
  const toolDir = getToolDir();
  if (installFailure) return { toolDir, failure: installFailure };
  if (isInstalled(toolDir)) return { toolDir };
  installFailure = installToolFolder(toolDir, params);
  return { toolDir, failure: installFailure };
};

const parseEslintOutput = (stdout: string): EslintFileResult[] | undefined => {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return Array.isArray(parsed) ? parsed as EslintFileResult[] : undefined;
  } catch {
    return undefined;
  }
};

const neutraliseCommandFailureText = (text: string): string =>
  commandFailurePatterns.reduce(
    (current, pattern) => current.replaceAll(
      new RegExp(pattern.source, 'gi'), match => match.replaceAll(' ', '\u00a0'),
    ),
    text,
  );

const formatFinding = (file: string, message: EslintFileResult['messages'][number]): string => {
  const text = neutraliseCommandFailureText(message.message.slice(0, MAX_FINDING_MESSAGE_CHARS));
  return `${file}:${message.line} ${message.ruleId ?? 'parse-error'} ${text}`;
};

type EslintMessage = EslintFileResult['messages'][number];

interface FindingScope {
  added: AddedLines;
  maxFunctionLines: number;
  isCountedLine: (lineNumber: number) => boolean;
}

const LINE_COUNT_PATTERN = /\((\d+)\)/;
const NON_CODE_PREFIXES = ['//', '/*', '*'];

const isCodeLine = (text: string): boolean => {
  const trimmed = text.trim();
  return trimmed !== '' && !NON_CODE_PREFIXES.some(prefix => trimmed.startsWith(prefix));
};

const buildCountedLinePredicate = (filePath: string, file: string): ((lineNumber: number) => boolean) => {
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split('\n');
    return lineNumber => isCodeLine(lines[lineNumber - 1] ?? '');
  } catch {
    appendToLogFile('WARN', `style-check.line-count-unavailable file=${file}`, LOG_CONTEXT);
    return () => true;
  }
};

const wasWithinLimitBeforeEdit = (message: EslintMessage, scope: FindingScope): boolean => {
  if (message.ruleId !== FUNCTION_LENGTH_RULE || message.endLine === undefined) return false;
  const span = { start: message.line, end: message.endLine };
  const reportedLines = Number.parseInt(LINE_COUNT_PATTERN.exec(message.message)?.[1] ?? '', 10);
  if (Number.isNaN(reportedLines)) {
    return span.end - span.start + 1 - countAddedLinesInRange(scope.added, span) <= scope.maxFunctionLines;
  }
  return reportedLines - countAddedLinesInRange(scope.added, span, scope.isCountedLine) <= scope.maxFunctionLines;
};

const isAttributableFinding = (message: EslintMessage, scope: FindingScope): boolean =>
  intersectsAddedLines(scope.added, { start: message.line, end: message.line })
  || wasWithinLimitBeforeEdit(message, scope);

const collectFileFindings = (
  result: EslintFileResult, file: string, scope: FindingScope,
): { lines: string[]; ignoredExisting: number } => {
  const kept = result.messages.filter(message => isAttributableFinding(message, scope));
  return {
    lines: kept.map(message => formatFinding(file, message)),
    ignoredExisting: result.messages.length - kept.length,
  };
};

const buildFileScope = (
  filePath: string, file: string, scope: { addedLines: Map<string, AddedLines>; maxFunctionLines: number },
): FindingScope => ({
  added: scope.addedLines.get(file) ?? 'all',
  maxFunctionLines: scope.maxFunctionLines,
  isCountedLine: buildCountedLinePredicate(filePath, file),
});

const collectFindings = (
  results: EslintFileResult[], repoDir: string,
  scope: { addedLines: Map<string, AddedLines>; maxFunctionLines: number },
): { lines: string[]; ignoredExisting: number } => {
  const realRepoDir = fs.realpathSync(repoDir);
  const collected = results.map(result => {
    const file = path.relative(realRepoDir, result.filePath);
    return collectFileFindings(result, file, buildFileScope(result.filePath, file, scope));
  });
  return {
    lines: collected.flatMap(entry => entry.lines),
    ignoredExisting: collected.reduce((total, entry) => total + entry.ignoredExisting, 0),
  };
};

const scopeFindings = (results: EslintFileResult[], files: string[], params: StyleCheckParams) => {
  const { byFile, diffFailure } = readAddedLineRanges({ repoDir: params.repoDir, files });
  if (diffFailure) appendToLogFile('WARN', `style-check.diff-unavailable reason=${diffFailure}`, LOG_CONTEXT);
  const maxFunctionLines = params.config?.maxFunctionLines ?? STYLE_CHECK_DEFAULT_MAX_FUNCTION_LINES;
  return collectFindings(results, params.repoDir, { addedLines: byFile, maxFunctionLines });
};

const buildCommand = (fileCount: number): string => `wf style check (eslint, ${fileCount} files)`;

const formatFindings = (lines: string[]): string => {
  const shown = lines.slice(0, STYLE_CHECK_MAX_REPORTED_FINDINGS);
  const hidden = lines.length - shown.length;
  return hidden > 0 ? [...shown, `+${hidden} more findings`].join('\n') : shown.join('\n');
};

const reportOutcome = (lines: string[], presenter: CliPresenter): void => {
  if (lines.length === 0) {
    presenter.outcome('success', '  Style check passed');
    return;
  }
  presenter.note('warning', `  Style check found ${lines.length} finding(s):`, 0);
  for (const line of lines) presenter.progress(`    ${line}`);
};

const failSkipped = (command: string, reason: string, presenter: CliPresenter): VerificationOutcome => {
  appendToLogFile('WARN', `style-check.failed reason=${reason}`, LOG_CONTEXT);
  presenter.note('warning', `  Style check could not run: ${reason}`, 0);
  return skipped(command, reason);
};

const spawnEslint = (
  toolDir: string, configPath: string, files: string[], repoDir: string,
): SpawnSyncReturns<string> => spawnSync(
  getEslintBinary(toolDir),
  ['--no-config-lookup', '-c', configPath, '--format', 'json', ...files],
  { cwd: repoDir, encoding: 'utf8', timeout: ESLINT_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES },
);

const runEslint = (
  toolDir: string, files: string[], params: StyleCheckParams,
): SpawnSyncReturns<string> => {
  const configPath = path.join(toolDir, `eslint.config.${randomUUID()}.mjs`);
  const entries = buildStyleCheckConfig({ maxFunctionLines: params.config?.maxFunctionLines });
  try {
    fs.writeFileSync(configPath, renderStyleCheckConfigSource(entries));
    return spawnEslint(toolDir, configPath, files, params.repoDir);
  } finally {
    fs.rmSync(configPath, { force: true });
  }
};

const logCompletion = (summary: string, lines: string[]): void => {
  appendToLogFile('INFO', `style-check.completed ${summary}`, LOG_CONTEXT);
  for (const line of lines) appendToLogFile('INFO', `style-check.finding ${line}`, LOG_CONTEXT);
};

const finishStyleCheck = (
  findings: { lines: string[]; ignoredExisting: number }, context: { command: string; startedAt: number },
  params: StyleCheckParams,
): VerificationOutcome => {
  const { lines, ignoredExisting } = findings;
  const durationMs = Date.now() - context.startedAt;
  logCompletion(`findings=${lines.length} ignoredExisting=${ignoredExisting} durationMs=${durationMs}`, lines);
  reportOutcome(lines, params.presenter);
  return {
    id: STYLE_CHECK_OUTCOME_ID, command: context.command, policy: 'enforced',
    status: lines.length > 0 ? 'failed' : 'passed',
    output: formatFindings(lines),
    findingCount: lines.length,
  };
};

const executeStyleCheck = (files: string[], params: StyleCheckParams): VerificationOutcome => {
  const command = buildCommand(files.length);
  const startedAt = Date.now();
  appendToLogFile('INFO', `style-check.started files=${files.length}`, LOG_CONTEXT);
  params.presenter.progress(`  Running style check on ${files.length} file(s)...`);

  const tool = ensureToolFolder(params);
  if (tool.failure) return failSkipped(command, tool.failure, params.presenter);

  const run = runEslint(tool.toolDir, files, params);
  const results = parseEslintOutput(run.stdout ?? '');
  if (!results) return failSkipped(command, `eslint produced no JSON ${describeFailure(run)}`, params.presenter);
  return finishStyleCheck(scopeFindings(results, files, params), { command, startedAt }, params);
};

const executeGuarded = (files: string[], params: StyleCheckParams): VerificationOutcome => {
  try {
    return executeStyleCheck(files, params);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return failSkipped(buildCommand(files.length), `unexpected error ${reason}`, params.presenter);
  }
};

export const runStyleCheck = async (params: StyleCheckParams): Promise<VerificationOutcome> => {
  if (params.config?.enabled !== true) {
    return skipped(buildCommand(0), 'not enabled: set stages.implement.styleCheck.enabled to true');
  }
  const files = await findCheckableFiles(params);
  if (!files) return skipped(buildCommand(0), 'changed-file discovery failed');
  if (files.length === 0) {
    appendToLogFile('INFO', 'style-check.completed no changed source files', LOG_CONTEXT);
    return { id: STYLE_CHECK_OUTCOME_ID, command: buildCommand(0), policy: 'enforced',
      status: 'passed', output: 'no changed source files' };
  }
  return executeGuarded(files, params);
};
