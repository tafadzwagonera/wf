import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { colors } from '../../../common/presentation/theme';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PlanProblem } from '../../../common/types/agent.schema';
import type { UiDesignScreenshot } from '../../../common/types/ui-design-screenshot';
import { AiProviderError, ExecutionError } from '../../../common/utils/errors';
import { DIFF_LINE_CAP, findLineNumber, formatEditDiffLines } from '../../../common/utils/edit-diff-lines';
import { diffSnapshots, logFileChange, readHeadContent, trySnapshotChangedFiles, type FileSnapshot } from './bash-file-changes';
import { formatPlanRisks } from '../../../common/utils/plan-risk';
import { planStepDescriptions } from '../../../common/utils/plan-steps';
import type {
  TicketArtifact,
  PlanArtifact,
  ImplementerOptions,
  ImplementerBackend,
  VerificationScript,
  VerificationOutcome,
} from '../../../common/types/agent.schema';
import type { VerificationSkipCache } from './verification-skip/verification-skip';
import {
  printVerificationReport, getEnforcedFailures, hasInterruptedOutcome,
  advanceVerificationStall, buildVerificationFixPrompt, runProgrammaticVerification, type FailureSetHistory,
  countFailureUnits, detectVerificationStatus, partitionFailures, STALL_THRESHOLD,
} from './verification-report';
import { createStallTracker, DEFAULT_STALL_WINDOW, type StallTracker } from '../../../common/stall/stall-tracker';
import { appendStyleCheckAfterPolicy } from './style-check-verification';
import type { WfStyleCheckConfig } from '../../../common/types/config.schema';
import { logFileSummary } from './file-summary';
import { buildFinalMessageField } from './final-message';
import {
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_ANTHROPIC_MECHANICAL_MODEL,
  resolveModelRouting,
  resolveProviderModel,
  stripRepoPrefix,
  isGlobPattern,
  loadClaudeContext,
  discoverChangedFiles,
  buildContinuationSkillFragment,
  buildContinuationTaskBrief,
  resolveLoadedSkillNames,
  resolveInitialUserPrompt,
  continuationTail,
  parseNoChangeDeclarations,
  acceptNoChangeDeclarations,
  collectPlanProblems,
  buildAllowedCommands,
  type BuildPlanContextParams,
} from './shared-routing';
import {
  ANTHROPIC_AGENT_LABEL,
  buildSystemPrompt, computeStallThreshold, formatProgressMessage, formatActivityMessages, resolveProgressColor,
} from './anthropic-agent.adapter';
import {
  assertClaudeCliAvailable,
  buildClaudeStdinPrompt,
  buildCliArgs,
  CLI_INACTIVITY_TIMEOUT_MS,
  CLI_TIMEOUT_MS,
  spawnCli,
  type ClaudeCliMessage,
} from './claude-cli-runner';
import { estimateAnthropicModelUsageCost, formatLlmCostLine } from '../llm-cost';
import { buildSkillPromptFragment } from '../../../skills';
import { truncateLogText, LOG_TEXT_MAX } from '../log-text';
import { appendToLogFile } from '../../../common/logger/log-file-writer';

const printLines = (lines: readonly string[], presenter: CliPresenter): void => {
  for (const line of lines) presenter.printValue(line, { logToFile: false });
};

const CLI_ADAPTER_LABEL = 'claude-cli';
const implementFileTools = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Skill'];
const buildImplementToolPolicy = (verificationScripts: VerificationScript[]): string[] => [
  ...implementFileTools,
  'Bash(mkdir *)',
  'Bash(mv *)',
  ...[...buildAllowedCommands(verificationScripts)].map(command => `Bash(${command})`),
];
type ActivityState = {
  lastVerificationCommand?: string;
  verificationCommandsByToolUseId?: Map<string, string>;
  verificationOutcomes: VerificationOutcome[];
  planProblems: PlanProblem[];
  bashToolUseIds?: Set<string>;
  fileToolUseIds?: Set<string>;
  changeBaseline?: FileSnapshot | null;
};

type ToolBlock = {
  type: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
};

type ResultBlock = {
  type: string;
  content?: string;
  is_error?: boolean;
  tool_use_id?: string;
};

type GenerateAndVerifyParams = {
  ticket: TicketArtifact;
  planArtifact: PlanArtifact;
  options: ImplementerOptions;
  verificationScripts: VerificationScript[];
  repoFiles: string[];
  contextFiles?: string[];
  repoName: string;
  trackedFilePaths: string[];
  conventionsSection?: string;
  skillNames?: string[];
  allSkillNames?: string[];
  tddConfigured?: boolean;
  figmaContextSection?: string;
  uiDesignScreenshotPaths?: string[];
  assumptionEvidence?: string;
  verificationPassOffset?: number;
  getChangeSignature?: () => Promise<string>;
  verificationSkipCache?: VerificationSkipCache;
  onVerificationStart?: () => void;
};

type CliSessionParams = {
  options: ImplementerOptions;
  repoFiles: string[];
  repoName: string;
  repoDir: string;
  additionalRepoDirs: string[];
  appendSystemPrompt: string;
  model: string;
  verificationScripts: VerificationScript[];
  taskBriefParams: BuildPlanContextParams;
  planStepCount: number;
  uiDesignScreenshotPaths?: string[];
  verificationPassOffset?: number;
  getChangeSignature?: () => Promise<string>;
  verificationSkipCache?: VerificationSkipCache;
  onVerificationStart?: () => void;
};

type ContinuationLoopParams = {
  sessionId: string | undefined;
  initialText: string;
  repoFiles: string[];
  repoName: string;
  touchedFiles: Set<string>;
  notApplicableFiles: Set<string>;
  appendSystemPrompt: string;
  model: string;
  repoDir: string;
  additionalRepoDirs: string[];
  activityState: ActivityState;
  verificationScripts: VerificationScript[];
  taskBriefParams: BuildPlanContextParams;
  planStepCount: number;
  uiDesignScreenshotPaths?: string[];
  verificationPassOffset?: number;
  getChangeSignature?: () => Promise<string>;
  verificationSkipCache?: VerificationSkipCache;
  onVerificationStart?: () => void;
};

type SinglePassParams = {
  passNumber: number;
  sessionId: string;
  currentUnvisited: string[];
  promptOverride?: string;
  appendSystemPrompt?: string;
  model: string;
  repoDir: string;
  additionalRepoDirs: string[];
  touchedFiles: Set<string>;
  activityState: ActivityState;
  totalPlanned?: number;
  taskBriefParams?: BuildPlanContextParams;
  screenshots?: UiDesignScreenshot[];
  tools: string[];
};

type ToolBlockLogParams = {
  block: ToolBlock;
  repoDir: string;
  activityState: ActivityState;
  touchedFiles?: Set<string>;
};

const buildCliSystemPrompt = (
  priorStageSummary: string | undefined,
  claudeContext: string | null,
  systemPrompt: string
): string => {
  const preamble = priorStageSummary
    ? `<prior-stage-context>\n${priorStageSummary}\n</prior-stage-context>\n\nNote: The above is background context from a previous workflow stage.\nYour current stage's instructions take precedence over any conflicting details above.`
    : '';
  return [preamble, claudeContext ? `Repo AI context:\n${claudeContext}` : '', systemPrompt]
    .filter(Boolean)
    .join('\n\n');
};

const collectTouchedFiles = (message: ClaudeCliMessage, repoDir: string, touchedFiles: Set<string>): void => {
  if (!message.files) return;
  for (const { filename } of message.files) {
    const absolutePath = path.isAbsolute(filename) ? filename : path.resolve(repoDir, filename);
    touchedFiles.add(path.relative(repoDir, absolutePath));
  }
};

const logCliResultSummary = (message: ClaudeCliMessage, presenter: CliPresenter): void => {
  const summary = message.result?.trim();
  if (!summary) return;
  presenter.section('\n  Summary:');
  for (const line of summary.split('\n')) {
    if (line.trim()) presenter.accent(`    ${line}`);
  }
};

/**
 * Describes why the CLI failed. An errored result has no `result` string — the detail
 * lives in `errors` and the cause in `terminal_reason` — so reading `result` alone
 * renders every failure as "unknown error". Falls back through progressively weaker
 * sources rather than discarding what the CLI did report.
 *
 * @param message - A result-type CLI message with is_error set
 * @returns Human-readable failure description
 */
const describeCliFailure = (message: ClaudeCliMessage): string => {
  const parts = [
    message.result,
    message.errors?.length ? message.errors.join('; ') : undefined,
    message.terminal_reason ? `terminal_reason=${message.terminal_reason}` : undefined,
    message.subtype ? `subtype=${message.subtype}` : undefined,
    message.num_turns ? `turns=${message.num_turns}` : undefined,
  ].filter(Boolean);
  return parts.length ? parts.join(' | ') : 'unknown error';
};

const logCliCost = (message: ClaudeCliMessage, heading: string, presenter: CliPresenter): void => {
  const estimate = estimateAnthropicModelUsageCost(message.modelUsage);
  if (estimate && estimate.totalUsd > 0) {
    presenter.accent(formatLlmCostLine({ label: CLI_ADAPTER_LABEL, heading, estimate }));
    return;
  }
  if (message.total_cost_usd && message.total_cost_usd > 0) {
    presenter.agentLine(CLI_ADAPTER_LABEL, `${heading}: $${message.total_cost_usd.toFixed(4)} USD`, 'accent');
  }
};

const logCliResult = (message: ClaudeCliMessage, sessionId: string | undefined, presenter: CliPresenter): void => {
  if (message.is_error) throw new AiProviderError(`Claude CLI failed: ${describeCliFailure(message)}`);
  logCliResultSummary(message, presenter);
  if (message.num_turns) {
    presenter.agentLine(CLI_ADAPTER_LABEL, `Agent completed in ${message.num_turns} turn(s).`, 'success');
  }
  logCliCost(message, 'Cost', presenter);
  if (sessionId) {
    presenter.agentLine(CLI_ADAPTER_LABEL, `Provider session: ${sessionId}`, 'muted');
  }
};

const processCliStream = (
  message: ClaudeCliMessage,
  repoDir: string,
  sessionId: string | undefined,
  touchedFiles: Set<string>,
  presenter: CliPresenter): string | undefined => {
  const updatedSession = message.session_id ?? sessionId;
  collectTouchedFiles(message, repoDir, touchedFiles);
  if (message.type === 'result') logCliResult(message, updatedSession, presenter);
  return updatedSession;
};

type CliContinuationPromptParams = {
  currentUnvisited: string[];
  totalPlanned: number;
  passNumber: number;
  taskBriefParams: BuildPlanContextParams;
  hasScreenshots?: boolean;
};

const SCREENSHOT_REMINDER = 'Design screenshots are still available; re-open them with your file-reading tool.';

const buildContinuationPrompt = (p: CliContinuationPromptParams): string => {
  const completed = p.totalPlanned - p.currentUnvisited.length;
  const unvisitedLines = p.currentUnvisited.map(f => `- ${f}`).join('\n');
  return [
    `Progress: ${completed}/${p.totalPlanned} files modified (pass ${p.passNumber})`,
    buildContinuationTaskBrief(p.taskBriefParams),
    `\nContinue implementing the remaining plan steps. The following planned files are still unmodified:\n\n${unvisitedLines}`,
    ...(p.hasScreenshots ? [SCREENSHOT_REMINDER] : []),
    continuationTail,
  ].join('\n');
};

const logContinuationPassResult = (passNumber: number, message: ClaudeCliMessage, presenter: CliPresenter): void => {
  if (message.type !== 'result') return;
  const outcome = message.is_error
    ? colors.yellow(`  [${CLI_ADAPTER_LABEL}] Pass ${passNumber} completed with errors — continuing`)
    : colors.green(`  [${CLI_ADAPTER_LABEL}] Pass ${passNumber} completed in ${message.num_turns ?? '?'} turn(s).`);
  presenter.printValue(outcome);
  logCliCost(message, `Pass ${passNumber} cost`, presenter);
};

type StallCheckParams = {
  previousWorkload: number;
  stalledPasses: number;
  currentUnvisited: string[];
  threshold: number;
};

const checkStallCondition = (
  { previousWorkload, stalledPasses, currentUnvisited, threshold }: StallCheckParams,
  presenter: CliPresenter): number => {
  const updated = currentUnvisited.length < previousWorkload ? 0 : stalledPasses + 1;
  if (updated < threshold) return updated;
  presenter.note('warning', `\n  [${CLI_ADAPTER_LABEL}] Workload not decreasing after ${threshold} passes — stopping`, 0);
  const remaining = `  [${CLI_ADAPTER_LABEL}] Remaining: ${currentUnvisited.length} planned file(s) not touched: ${currentUnvisited.join(', ')}`;
  presenter.note('warning', remaining, 0);
  return -1;
};

type ContinuationLoopResult = { sessionId: string | undefined; passCount: number; lastText: string };

type ContinuationPassOutcome = { sessionId: string | undefined; madeProgress: boolean; resultText: string };

type SinglePassResult = { sessionId: string | undefined; wrote: boolean; resultText: string };

const hasReachedNoOpCutoff = (noOpPasses: number, presenter: CliPresenter): boolean => {
  if (noOpPasses < STALL_THRESHOLD) return false;
  presenter.agentLine(CLI_ADAPTER_LABEL, `No file changes across ${STALL_THRESHOLD} passes — stopping`, 'warning');
  return true;
};

const buildContinuationPassParams = (
  p: ContinuationLoopParams, pass: Pick<SinglePassParams, 'passNumber' | 'sessionId' | 'currentUnvisited'>,
): SinglePassParams => ({
  ...pass,
  appendSystemPrompt: undefined, model: p.model, repoDir: p.repoDir,
  additionalRepoDirs: p.additionalRepoDirs, touchedFiles: p.touchedFiles, activityState: p.activityState,
  totalPlanned: p.repoFiles.filter(f => !isGlobPattern(f)).length,
  taskBriefParams: p.taskBriefParams,
  screenshots: p.uiDesignScreenshotPaths?.map(toScreenshot),
  tools: buildImplementToolPolicy(p.verificationScripts),
});

const acceptPassDeclarations = (p: ContinuationLoopParams, resultText: string): number =>
  acceptNoChangeDeclarations({
    declared: parseNoChangeDeclarations(resultText),
    repoName: p.repoName,
    plannedFiles: p.repoFiles,
    touchedFiles: p.touchedFiles,
    notApplicableFiles: p.notApplicableFiles,
  });

const logSdkProgressEvent = (
  message: ClaudeCliMessage, repoDir: string, activityState: ActivityState, presenter: CliPresenter): boolean => {
  const progressLine = formatProgressMessage(message as never);
  if (!progressLine) return false;
  const label = progressLine.replace(`[${ANTHROPIC_AGENT_LABEL}]`, `[${CLI_ADAPTER_LABEL}]`);
  presenter.printValue(resolveProgressColor(message as never)(label));
  for (const line of formatActivityMessages(message as never, repoDir, activityState)) {
    presenter.accent(line.replace(`[${ANTHROPIC_AGENT_LABEL}]`, `[${CLI_ADAPTER_LABEL}]`));
  }
  return true;
};

const logCliProgressEvent = (
  message: ClaudeCliMessage, repoDir: string, activityState: ActivityState, presenter: CliPresenter): boolean => {
  if (message.type === 'system' && message.subtype === 'task_progress' && message.last_tool_name === 'Skill') {
    const raw = message.summary ?? message.description;
    const summary = (typeof raw === 'string' ? raw : '').trim();
    if (summary) presenter.agentLine(CLI_ADAPTER_LABEL, `Skill: ${summary}`, 'muted');
    return true;
  }
  if (logSdkProgressEvent(message, repoDir, activityState, presenter)) return true;
  const activityLines = formatActivityMessages(message as never, repoDir, activityState);
  for (const line of activityLines) {
    presenter.accent(line.replace(`[${ANTHROPIC_AGENT_LABEL}]`, `[${CLI_ADAPTER_LABEL}]`));
  }
  return activityLines.length > 0;
};

const stringInput = (input: Record<string, unknown>, key: string): string =>
  typeof input[key] === 'string' ? input[key] : '';

const readFileOrUndefined = (absolutePath: string): string | undefined => {
  try {
    return fs.readFileSync(absolutePath, 'utf-8');
  } catch {
    return undefined;
  }
};

const findEditStartLine = (content: string | undefined, oldString: string): number | undefined =>
  content === undefined ? undefined : findLineNumber(content, oldString);

const buildWriteDiffLines = (input: Record<string, unknown>): string[] =>
  formatEditDiffLines({
    oldText: '',
    newText: stringInput(input, 'content'),
    startLine: 1,
    filePath: stringInput(input, 'file_path'),
    maxLines: DIFF_LINE_CAP,
  });

const buildEditDiffLines = (input: Record<string, unknown>, absolutePath: string): string[] => {
  const content = readFileOrUndefined(absolutePath);
  return formatEditDiffLines({
    oldText: stringInput(input, 'old_string'),
    newText: stringInput(input, 'new_string'),
    startLine: findEditStartLine(content, stringInput(input, 'old_string')),
    filePath: stringInput(input, 'file_path'),
    fileText: content,
    maxLines: DIFF_LINE_CAP,
  });
};

const buildWriteEditDiffLines = (toolName: string, input: Record<string, unknown>, absolutePath: string): string[] =>
  toolName === 'Write' ? buildWriteDiffLines(input) : buildEditDiffLines(input, absolutePath);

const logWriteEditEvent = (
  toolName: string,
  input: Record<string, unknown>,
  repoDir: string,
  touchedFiles: Set<string> | undefined,
  presenter: CliPresenter): boolean => {
  const filePath = typeof input['file_path'] === 'string' ? input['file_path'] : '';
  if (!filePath) return false;
  const relativePath = path.isAbsolute(filePath) ? path.relative(repoDir, filePath) : filePath;
  const action = toolName === 'Write' ? 'created' : 'updated';
  presenter.agentLine(CLI_ADAPTER_LABEL, `File ${action}: ${relativePath}`, 'muted');
  printLines(buildWriteEditDiffLines(toolName, input, path.resolve(repoDir, filePath)), presenter);
  touchedFiles?.add(relativePath);
  return true;
};

const trackToolUse = (ids: 'bashToolUseIds' | 'fileToolUseIds', block: ToolBlock, activityState: ActivityState): void => {
  if (!block.id) return;
  activityState[ids] ??= new Set();
  activityState[ids].add(block.id);
};

const captureChangeBaseline = (repoDir: string, activityState: ActivityState, presenter: CliPresenter): void => {
  if (activityState.changeBaseline !== undefined) return;
  activityState.changeBaseline = trySnapshotChangedFiles(repoDir, CLI_ADAPTER_LABEL, presenter);
};

const refreshChangeBaseline = (repoDir: string, activityState: ActivityState, presenter: CliPresenter): void => {
  activityState.changeBaseline &&= trySnapshotChangedFiles(repoDir, CLI_ADAPTER_LABEL, presenter);
};

const logBashFileChanges = (repoDir: string, activityState: ActivityState, presenter: CliPresenter): void => {
  const before = activityState.changeBaseline;
  if (!before) return;
  const after = trySnapshotChangedFiles(repoDir, CLI_ADAPTER_LABEL, presenter);
  activityState.changeBaseline = after;
  if (!after) return;
  const readHead = (relativePath: string): string | null => readHeadContent(repoDir, relativePath);
  for (const change of diffSnapshots({ before, after, readHead })) logFileChange(change, CLI_ADAPTER_LABEL, presenter);
};

const logBashEvent = (block: ToolBlock, activityState: ActivityState, presenter: CliPresenter): void => {
  const input = block.input ?? {};
  const command = typeof input['command'] === 'string' ? input['command'].trim() : '';
  if (!command) return;
  activityState.lastVerificationCommand = command;
  if (block.id) {
    activityState.verificationCommandsByToolUseId ??= new Map();
    activityState.verificationCommandsByToolUseId.set(block.id, command);
  }
  presenter.agentLine(CLI_ADAPTER_LABEL, `Verification running: ${command}`, 'accent');
};

const resolveReadTarget = (input: Record<string, unknown>): string => {
  if (typeof input['file_path'] === 'string') return input['file_path'];
  if (typeof input['pattern'] === 'string') return input['pattern'];
  return '';
};

const logReadEvent = (toolName: string, input: Record<string, unknown>, presenter: CliPresenter): void => {
  const target = resolveReadTarget(input);
  if (!target) return;
  const short = truncateLogText(target, LOG_TEXT_MAX);
  presenter.agentLine(CLI_ADAPTER_LABEL, `${toolName}: ${short}`, 'accent');
};

const resolveResultCommand = (block: ResultBlock, activityState: ActivityState): string | undefined => {
  if (block.tool_use_id) {
    const command = activityState.verificationCommandsByToolUseId?.get(block.tool_use_id);
    if (command !== undefined) activityState.verificationCommandsByToolUseId?.delete(block.tool_use_id);
    return command;
  }
  const fallback = activityState.lastVerificationCommand;
  activityState.lastVerificationCommand = undefined;
  return fallback;
};

const BASH_DENIAL_MARKER = 'has been denied because Claude Code is running in';

const logBashDenial = (command: string, content: string): void => {
  if (!content.includes(BASH_DENIAL_MARKER)) return;
  const reason = truncateLogText(content, LOG_TEXT_MAX);
  appendToLogFile('WARN', `bash.denied command=${truncateLogText(command, LOG_TEXT_MAX)} reason=${reason}`, CLI_ADAPTER_LABEL);
};

const logToolResultVerification = (
  block: ResultBlock,
  activityState: ActivityState,
  presenter: CliPresenter): void => {
  const content = typeof block.content === 'string' ? block.content : '';
  if (!content) return;
  const status = detectVerificationStatus(content, block.is_error);
  if (!status) return;
  const command = resolveResultCommand(block, activityState);
  if (!command) return;
  logBashDenial(command, content);
  const color = status === 'failed' ? colors.red : colors.green;
  presenter.printValue(color(`  [${CLI_ADAPTER_LABEL}] Verification ${status}: ${command}`));
};

const computeUnvisitedFiles = (
  repoFiles: string[], repoName: string, touchedFiles: Set<string>, notApplicableFiles: Set<string>,
): string[] =>
  repoFiles
    .map(f => stripRepoPrefix(f, repoName))
    .filter(f => !touchedFiles.has(f) && !notApplicableFiles.has(f) && !isGlobPattern(f));

const screenshotMediaTypes: Record<string, UiDesignScreenshot['mediaType']> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.svg': 'image/svg+xml',
};

const toScreenshot = (imgPath: string): UiDesignScreenshot => ({
  path: imgPath,
  mediaType: screenshotMediaTypes[path.extname(imgPath).toLowerCase()] ?? 'image/png',
  base64: '',
});

const buildImplementCliArgs = (p: CliSessionParams) =>
  buildCliArgs({
    prompt: resolveInitialUserPrompt(p.options.initialPromptOverride, p.taskBriefParams),
    appendSystemPrompt: p.appendSystemPrompt,
    model: p.model,
    cwd: p.repoDir,
    tools: buildImplementToolPolicy(p.verificationScripts),
    permissionMode: 'dontAsk',
    addDirs: p.additionalRepoDirs.length > 0 ? p.additionalRepoDirs : undefined,
    sessionId: p.options.resumeProviderSessionId,
    screenshots: p.uiDesignScreenshotPaths?.map(toScreenshot),
  });

const buildCliSystemPromptParams = (params: GenerateAndVerifyParams): Parameters<typeof buildSystemPrompt>[0] => ({
  repoDir: params.options.repoDir ?? process.cwd(),
  conventionsSection: params.conventionsSection,
});

const buildAppendSystemPrompt = async (
  params: GenerateAndVerifyParams, repoDir: string, presenter: CliPresenter,
): Promise<string> =>
  buildCliSystemPrompt(
    params.options.priorStageSummary,
    await loadClaudeContext(repoDir, presenter),
    buildSystemPrompt(buildCliSystemPromptParams(params)),
  );

const resolveAdditionalRepoDirs = (params: GenerateAndVerifyParams): string[] =>
  params.options.additionalRepoDirs ?? [];

const buildCliTaskBriefParams = (
  params: GenerateAndVerifyParams, repoDir: string, skillFragment: string, continuationSkillFragment: string,
): BuildPlanContextParams => ({
  ticketKey: params.ticket.ticketKey, repoDir, repoName: params.repoName,
  repoFiles: params.repoFiles, trackedFilePaths: params.trackedFilePaths,
  verificationScripts: params.verificationScripts, planSteps: planStepDescriptions(params.planArtifact.plan.steps),
  planSummary: params.planArtifact.plan.summary, planAction: params.planArtifact.plan.action,
  planRisks: formatPlanRisks(params.planArtifact.plan.risks), assumptionEvidence: params.assumptionEvidence,
  contextFiles: params.contextFiles,
  skillFragment: skillFragment.length > 0 ? skillFragment : undefined,
  continuationSkillFragment: continuationSkillFragment.length > 0 ? continuationSkillFragment : undefined,
  reminderSkillNames: resolveLoadedSkillNames(params, params.options),
  tddConfigured: params.tddConfigured,
  figmaContextSection: params.figmaContextSection,
  phases: params.planArtifact.plan.phases ?? undefined,
});

const buildInitialSkillFragment = async (params: GenerateAndVerifyParams): Promise<string> =>
  params.skillNames?.length ? await buildSkillPromptFragment(params.skillNames, CLI_ADAPTER_LABEL, colors.gray) : '';

const createCliSessionParams = async (
  params: GenerateAndVerifyParams, repoDir: string, model: string, appendSystemPrompt: string,
): Promise<Omit<CliSessionParams, 'planStepCount'>> => {
  const skillFragment = await buildInitialSkillFragment(params);
  const continuationSkillFragment = await buildContinuationSkillFragment(params.allSkillNames, skillFragment);
  return {
    options: params.options, repoFiles: params.repoFiles, repoName: params.repoName,
    repoDir, appendSystemPrompt, model,
    additionalRepoDirs: resolveAdditionalRepoDirs(params),
    verificationScripts: params.verificationScripts,
    taskBriefParams: buildCliTaskBriefParams(params, repoDir, skillFragment, continuationSkillFragment),
    uiDesignScreenshotPaths: params.uiDesignScreenshotPaths,
    getChangeSignature: params.getChangeSignature,
    verificationSkipCache: params.verificationSkipCache,
    onVerificationStart: params.onVerificationStart,
  };
};

const buildCliFixPrompt = (p: ContinuationLoopParams, codeFailures: VerificationOutcome[]): string =>
  buildVerificationFixPrompt(codeFailures, p.repoFiles, p.taskBriefParams.reminderSkillNames);

const buildPassCliArgs = (p: SinglePassParams, continuationPrompt: string) =>
  buildCliArgs({
    prompt: continuationPrompt,
    appendSystemPrompt: p.appendSystemPrompt,
    model: p.model,
    cwd: p.repoDir,
    sessionId: p.sessionId,
    tools: p.tools,
    permissionMode: 'dontAsk',
    addDirs: p.additionalRepoDirs.length > 0 ? p.additionalRepoDirs : undefined,
    screenshots: p.screenshots,
  });

interface VerificationFixState {
  outcomes: VerificationOutcome[];
  codeFailures: VerificationOutcome[];
  sessionId: string | undefined;
  failureHistory: FailureSetHistory;
  stalled: number;
  readOnly: number;
  passNumber: number;
  exhausted: boolean;
  interrupted: boolean;
  lastText: string;
  changeTracker: StallTracker;
}

type VerificationPass = Pick<VerificationFixState, 'outcomes' | 'codeFailures' | 'interrupted'>;

/**
 * Claude CLI headless mode (`claude -p`) implementer backend.
 * Spawns the Claude CLI as a subprocess with `--permission-mode dontAsk` and a verification-only Bash allowlist
 * and streams NDJSON progress messages.
 */
@Injectable()
export class ClaudeCliAdapter implements ImplementerBackend {
  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter(),
  ) {}

  async generateAndVerify(
    params: GenerateAndVerifyParams,
  ): Promise<{
    sessionId?: string; verificationOutcomes: VerificationOutcome[];
    passCount: number; modelsUsed: string[]; verificationPassCount: number; planProblems: PlanProblem[];
    finalMessage?: string;
  }> {
    assertClaudeCliAvailable();
    const sessionParams = await this.buildCliSessionParams(params);
    const result = await this.runCliSession(sessionParams);
    // Reported separately from the configured stage model: auto-routing may have selected the
    // mechanical model, in which case the configured one never ran.
    return { ...result, modelsUsed: [sessionParams.model] };
  }

  private async buildCliSessionParams(params: GenerateAndVerifyParams): Promise<CliSessionParams> {
    const { options } = params;
    const repoDir = options.repoDir ?? process.cwd();
    const modelRoutingResult = this.resolveCliModelRouting(options, params.planArtifact);
    this.presenter.accent(`  ${modelRoutingResult.logMessage}`);
    const appendSystemPrompt = await buildAppendSystemPrompt(params, repoDir, this.presenter);
    return {
      ...await createCliSessionParams(params, repoDir, modelRoutingResult.model, appendSystemPrompt),
      verificationPassOffset: params.verificationPassOffset,
      planStepCount: params.planArtifact.plan.steps.length,
    };
  }

  private resolveCliModelRouting(options: ImplementerOptions, planArtifact: PlanArtifact) {
    return resolveModelRouting({
      routing: options.modelRouting ?? 'auto',
      fallbackDefaultModel: resolveProviderModel(this.configService, 'anthropic', DEFAULT_ANTHROPIC_MODEL),
      defaultMechanicalModel: DEFAULT_ANTHROPIC_MECHANICAL_MODEL,
      configService: this.configService,
      plan: planArtifact.plan,
      adapterLabel: CLI_ADAPTER_LABEL,
    });
  }

  /**
   * Resolves the implement stage's wall-clock and inactivity timeouts from config.
   * Without this the hardcoded defaults apply, and `stages.implement.wallClockMs` /
   * `inactivityMs` are silently ignored even though the schema accepts them.
   *
   * @returns Wall-clock and inactivity timeouts in milliseconds
   */
  private resolveImplementTimeouts(): { wallClockMs: number; inactivityMs: number } {
    return {
      wallClockMs: this.configService.get<number>('stages.implement.wallClockMs', CLI_TIMEOUT_MS),
      inactivityMs: this.configService.get<number>(
        'stages.implement.inactivityMs',
        CLI_INACTIVITY_TIMEOUT_MS
      ),
    };
  }

  private async completeCliSession(
    p: CliSessionParams,
    sessionId: string | undefined,
    touchedFiles: Set<string>,
    activityState: ActivityState,
    initialText: string,
  ): Promise<{
    sessionId?: string; verificationOutcomes: VerificationOutcome[]; passCount: number; verificationPassCount: number;
    planProblems: PlanProblem[]; finalMessage?: string;
  }> {
    await discoverChangedFiles(p.repoDir, touchedFiles, this.presenter);
    const notApplicableFiles = new Set<string>();
    return this.finalizeCliSession({ ...p, sessionId, touchedFiles, notApplicableFiles, activityState, initialText });
  }

  private openImplementStream(p: CliSessionParams): AsyncGenerator<ClaudeCliMessage, void, undefined> {
    const { wallClockMs, inactivityMs } = this.resolveImplementTimeouts();
    const prompt = buildClaudeStdinPrompt({
      prompt: resolveInitialUserPrompt(p.options.initialPromptOverride, p.taskBriefParams),
      screenshots: p.uiDesignScreenshotPaths?.map(toScreenshot),
    });
    return spawnCli(buildImplementCliArgs(p), p.repoDir, prompt, undefined, wallClockMs, inactivityMs);
  }

  private async readImplementStream(
    p: CliSessionParams, activityState: ActivityState, touchedFiles: Set<string>,
  ): Promise<{ sessionId: string | undefined; resultText: string }> {
    let sessionId: string | undefined = p.options.resumeProviderSessionId;
    let resultText = '';
    for await (const message of this.openImplementStream(p)) {
      this.logCliMessage(message, p.repoDir, activityState, touchedFiles);
      const previous = sessionId;
      sessionId = processCliStream(message, p.repoDir, sessionId, touchedFiles, this.presenter);
      if (sessionId && sessionId !== previous) p.options.onProviderSessionId?.(sessionId);
      if (message.type === 'result' && !message.is_error) resultText = message.result ?? '';
    }
    return { sessionId, resultText };
  }

  private async runCliSession(
    p: CliSessionParams,
  ): Promise<{
    sessionId?: string; verificationOutcomes: VerificationOutcome[]; passCount: number; verificationPassCount: number;
    planProblems: PlanProblem[]; finalMessage?: string;
  }> {
    this.presenter.accent(colors.bold(`\n  [${CLI_ADAPTER_LABEL}] Running CLI agent in ${p.repoDir}...`));
    const touchedFiles = new Set<string>();
    const activityState: ActivityState = { verificationOutcomes: [], planProblems: [] };
    const { sessionId, resultText } = await this.readImplementStream(p, activityState, touchedFiles);
    collectPlanProblems(activityState.planProblems, resultText, {
      stepCount: p.planStepCount, present: line => this.presenter.printValue(line),
    });
    return this.completeCliSession(p, sessionId, touchedFiles, activityState, resultText);
  }

  private async finalizeCliSession(
    p: ContinuationLoopParams,
  ): Promise<{
    sessionId?: string; verificationOutcomes: VerificationOutcome[]; passCount: number; verificationPassCount: number;
    planProblems: PlanProblem[]; finalMessage?: string;
  }> {
    const { sessionId, passCount, lastText: loopLastText } = await this.runContinuationLoop(p);
    logFileSummary(p.touchedFiles, p.notApplicableFiles, this.presenter);
    const { outcomes, verificationPassCount, lastText: fixLastText }
      = await this.runProgrammaticVerificationLoop(p, sessionId);
    printVerificationReport(outcomes, this.presenter);
    return {
      sessionId, verificationOutcomes: outcomes, passCount, verificationPassCount,
      planProblems: p.activityState.planProblems,
      ...buildFinalMessageField({
        label: CLI_ADAPTER_LABEL, text: fixLastText || loopLastText, presenter: this.presenter,
      }),
    };
  }

  private async runVerificationFixPass(
    p: ContinuationLoopParams, passNumber: number, sessionId: string, codeFailures: VerificationOutcome[],
  ): Promise<SinglePassResult> {
    const result = await this.runSinglePass({
      passNumber: 100 + passNumber, sessionId, currentUnvisited: [],
      promptOverride: buildCliFixPrompt(p, codeFailures),
      appendSystemPrompt: undefined, model: p.model,
      repoDir: p.repoDir, additionalRepoDirs: p.additionalRepoDirs,
      touchedFiles: p.touchedFiles, activityState: p.activityState,
      tools: buildImplementToolPolicy(p.verificationScripts),
    });
    collectPlanProblems(p.activityState.planProblems, result.resultText, {
      stepCount: p.planStepCount, present: line => this.presenter.printValue(line),
    });
    if (result.sessionId) await discoverChangedFiles(p.repoDir, p.touchedFiles, this.presenter);
    return result;
  }

  private logSkippedCommandFailures(commandFailures: VerificationOutcome[]): void {
    for (const cf of commandFailures) {
      this.presenter.progress(`    [${CLI_ADAPTER_LABEL}] Skipping unfixable command: ${cf.command}`);
    }
  }

  private async tryReuseVerification(
    repoDir: string, scriptIds: readonly string[], passNumber: number, verificationSkipCache?: VerificationSkipCache,
  ): Promise<VerificationPass | undefined> {
    const reused = await verificationSkipCache?.tryReuse({ repoDir, scriptIds });
    if (!reused) return undefined;
    this.presenter.note('info', `\n  [${CLI_ADAPTER_LABEL}] verification.skipped reason=unchanged-signature pass=${passNumber}`, 0);
    const { codeFailures, commandFailures } = partitionFailures(getEnforcedFailures(reused));
    this.logSkippedCommandFailures(commandFailures);
    return { outcomes: reused, codeFailures, interrupted: hasInterruptedOutcome(reused) };
  }

  private async evaluateVerificationPass(
    scripts: VerificationScript[], repoDir: string, passNumber: number, verificationSkipCache?: VerificationSkipCache,
    onVerificationStart?: () => void,
  ): Promise<VerificationPass> {
    this.presenter.section(`\n  Running verification (pass ${passNumber})...`);
    onVerificationStart?.();
    const scriptIds = scripts.map(s => s.id) as readonly string[];
    const reused = await this.tryReuseVerification(repoDir, scriptIds, passNumber, verificationSkipCache);
    if (reused) return reused;
    const outcomes = await appendStyleCheckAfterPolicy({
      outcomes: await runProgrammaticVerification(scripts, repoDir, this.presenter),
      repoDir,
      config: this.configService.get<WfStyleCheckConfig>('stages.implement.styleCheck'),
      presenter: this.presenter,
    });
    await verificationSkipCache?.remember({ repoDir, scriptIds, outcomes });
    const { codeFailures, commandFailures } = partitionFailures(getEnforcedFailures(outcomes));
    this.logSkippedCommandFailures(commandFailures);
    return { outcomes, codeFailures, interrupted: hasInterruptedOutcome(outcomes) };
  }

  private logFixPassStart(passNumber: number, failureCount: number): void {
    this.presenter.note('warning', `\n  [${CLI_ADAPTER_LABEL}] Fix pass ${passNumber}: `
    + `${failureCount} enforced verification(s) failed — sending back for resolution`, 0);
  }

  private async attemptVerificationFix(
    p: ContinuationLoopParams, passNumber: number, sessionId: string, codeFailures: VerificationOutcome[],
  ): Promise<SinglePassResult> {
    this.logFixPassStart(passNumber, codeFailures.length);
    const fix = await this.runVerificationFixPass(p, passNumber, sessionId, codeFailures);
    if (!fix.wrote) this.presenter.agentLine(CLI_ADAPTER_LABEL, `No files written during fix pass — skipping re-verification`, 'muted');
    return fix;
  }

  private async initVerificationFixState(
    p: ContinuationLoopParams, sessionId: string | undefined
  ): Promise<VerificationFixState> {
    const passNumber = (p.verificationPassOffset ?? 0) + 1;
    const { outcomes, codeFailures, interrupted } = await this.evaluateVerificationPass(
      p.verificationScripts, p.repoDir, passNumber, p.verificationSkipCache, p.onVerificationStart,
    );
    return {
      outcomes, codeFailures, interrupted, sessionId, failureHistory: {}, stalled: 0, readOnly: 0,
      passNumber, exhausted: false, lastText: '',
      changeTracker: createStallTracker({ window: DEFAULT_STALL_WINDOW }),
    };
  }

  /**
   * Resolves the stall cap for the implement verification-fix loop from
   * `stages.implement.stallThresholdForVerificationFix`. Without this read the config field is
   * accepted by the schema but the loop silently uses the hardcoded default.
   */
  private resolveStallThreshold(): number {
    return this.configService.get<number>('stages.implement.stallThresholdForVerificationFix', STALL_THRESHOLD);
  }

  private shouldRunFixIteration(state: VerificationFixState): boolean {
    return !state.exhausted
      && !state.interrupted
      && state.codeFailures.length > 0
      && state.sessionId !== undefined
      && state.readOnly < this.resolveStallThreshold();
  }

  private async readChangeSignature(getChangeSignature?: () => Promise<string>): Promise<string | undefined> {
    if (!getChangeSignature) return undefined;
    try {
      return await getChangeSignature();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.presenter.note('warning', `\n  [${CLI_ADAPTER_LABEL}] verification.change-signature.failed error=${message}`, 0);
      return undefined;
    }
  }

  private async applySuccessfulFix(
    scripts: VerificationScript[], repoDir: string, state: VerificationFixState,
    getChangeSignature?: () => Promise<string>, verificationSkipCache?: VerificationSkipCache,
    onVerificationStart?: () => void,
  ): Promise<void> {
    state.readOnly = 0;
    const next = await this.evaluateVerificationPass(
      scripts, repoDir, ++state.passNumber, verificationSkipCache, onVerificationStart,
    );
    Object.assign(state, next);
    const progress = advanceVerificationStall({
      failures: state.codeFailures, history: state.failureHistory, stalled: state.stalled,
      adapterLabel: CLI_ADAPTER_LABEL, threshold: this.resolveStallThreshold(), presenter: this.presenter,
    });
    state.stalled = progress.stalled;
    state.failureHistory = progress.history;
    if (state.stalled < 0) state.exhausted = true;
    await this.recordChangeStall(state, getChangeSignature);
  }

  private async recordChangeStall(
    state: VerificationFixState, getChangeSignature?: () => Promise<string>,
  ): Promise<void> {
    const snapshotKey = await this.readChangeSignature(getChangeSignature);
    const verdict = state.changeTracker.record({ metric: countFailureUnits(state.codeFailures), snapshotKey });
    if (verdict !== 'identical-snapshot') return;
    this.presenter.note(
      'warning',
      `\n  [${CLI_ADAPTER_LABEL}] verification.stalled reason=${verdict} window=[${state.changeTracker.history.join(',')}]`,
      0,
    );
    state.exhausted = true;
  }

  private async runVerificationFixIteration(
    p: ContinuationLoopParams, state: VerificationFixState
  ): Promise<void> {
    state.readOnly++;
    const { sessionId } = state;
    if (!sessionId) return;
    const fix = await this.attemptVerificationFix(p, state.passNumber, sessionId, state.codeFailures);
    state.sessionId = fix.sessionId;
    if (fix.resultText.trim()) state.lastText = fix.resultText;
    if (!state.sessionId || !fix.wrote) return;
    await this.applySuccessfulFix(
      p.verificationScripts, p.repoDir, state, p.getChangeSignature, p.verificationSkipCache, p.onVerificationStart
    );
  }

  private async runProgrammaticVerificationLoop(
    p: ContinuationLoopParams, sessionId: string | undefined
  ): Promise<{ outcomes: VerificationOutcome[]; verificationPassCount: number; lastText: string }> {
    const state = await this.initVerificationFixState(p, sessionId);
    while (this.shouldRunFixIteration(state)) {
      await this.runVerificationFixIteration(p, state);
    }
    if (state.interrupted) {
      this.presenter.note('warning', `\n  [${CLI_ADAPTER_LABEL}] verification.fix-loop-stopped reason=interrupted`, 0);
    }
    const verificationPassCount = state.passNumber - (p.verificationPassOffset ?? 0);
    return { outcomes: state.outcomes, verificationPassCount, lastText: state.lastText };
  }

  private async runContinuationLoop(p: ContinuationLoopParams): Promise<ContinuationLoopResult> {
    let previousWorkload = Infinity, stalledPasses = 0, passNumber = 0, noOpPasses = 0, sessionId = p.sessionId;
    let lastText = p.initialText;
    const threshold = computeStallThreshold(p.repoFiles.filter(f => !isGlobPattern(f)).length);
    while (sessionId) {
      const currentUnvisited = computeUnvisitedFiles(p.repoFiles, p.repoName, p.touchedFiles, p.notApplicableFiles);
      stalledPasses = checkStallCondition({ previousWorkload, stalledPasses, currentUnvisited, threshold },
        this.presenter);
      if (currentUnvisited.length === 0 || stalledPasses === -1) break;
      previousWorkload = currentUnvisited.length;
      const pass = await this.executePassAndDiscover(p, ++passNumber, sessionId, currentUnvisited);
      sessionId = pass.sessionId;
      if (pass.resultText.trim()) lastText = pass.resultText;
      noOpPasses = pass.madeProgress ? 0 : noOpPasses + 1;
      if (hasReachedNoOpCutoff(noOpPasses, this.presenter)) break;
    }
    return { sessionId, passCount: passNumber, lastText };
  }

  private async executePassAndDiscover(
    p: ContinuationLoopParams, passNumber: number, sessionId: string, currentUnvisited: string[],
  ): Promise<ContinuationPassOutcome> {
    this.presenter.note('warning', `\n  [${CLI_ADAPTER_LABEL}] Pass ${passNumber}: ${currentUnvisited.length} planned file(s) not touched — continuing`, 0);
    const touchedBefore = p.touchedFiles.size;
    const pass = await this.runSinglePass(buildContinuationPassParams(p, { passNumber, sessionId, currentUnvisited }));
    await discoverChangedFiles(p.repoDir, p.touchedFiles, this.presenter);
    const accepted = acceptPassDeclarations(p, pass.resultText);
    collectPlanProblems(p.activityState.planProblems, pass.resultText, {
      stepCount: p.planStepCount, present: line => this.presenter.printValue(line),
    });
    const madeProgress = pass.wrote || p.touchedFiles.size > touchedBefore || accepted > 0;
    return { sessionId: pass.sessionId, madeProgress, resultText: pass.resultText };
  }

  private buildPassPrompt(p: SinglePassParams): string {
    if (!p.taskBriefParams) throw new ExecutionError('[claude-cli] taskBriefParams is required to build a continuation prompt');
    return buildContinuationPrompt({
      currentUnvisited: p.currentUnvisited, totalPlanned: p.totalPlanned ?? p.currentUnvisited.length,
      passNumber: p.passNumber, taskBriefParams: p.taskBriefParams,
      hasScreenshots: Boolean(p.screenshots?.length),
    });
  }

  private async runSinglePass(p: SinglePassParams): Promise<SinglePassResult> {
    const continuationPrompt = p.promptOverride ?? this.buildPassPrompt(p);
    const continueArgs = buildPassCliArgs(p, continuationPrompt);
    const { wallClockMs, inactivityMs } = this.resolveImplementTimeouts();
    const stream = spawnCli(continueArgs, p.repoDir, continuationPrompt, undefined, wallClockMs, inactivityMs);
    const result: SinglePassResult = { sessionId: p.sessionId, wrote: false, resultText: '' };
    for await (const message of stream) this.applyPassMessage(p, message, result);
    return result;
  }

  private applyPassMessage(p: SinglePassParams, message: ClaudeCliMessage, result: SinglePassResult): void {
    if (this.logCliMessage(message, p.repoDir, p.activityState, p.touchedFiles)) result.wrote = true;
    result.sessionId = processCliStream(message, p.repoDir, result.sessionId, p.touchedFiles, this.presenter);
    logContinuationPassResult(p.passNumber, message, this.presenter);
    if (message.type === 'result' && !message.is_error) result.resultText = message.result ?? '';
  }

  private logCliMessage(
    message: ClaudeCliMessage,
    repoDir: string,
    activityState: ActivityState,
    touchedFiles?: Set<string>,
  ): boolean {
    captureChangeBaseline(repoDir, activityState, this.presenter);
    if (logCliProgressEvent(message, repoDir, activityState, this.presenter)) return false;
    if (message.type === 'assistant') return this.logCliAssistantMessage(message, repoDir, activityState, touchedFiles);
    if (message.type === 'user') this.logCliToolResult(message, repoDir, activityState);
    return false;
  }

  private logCliAssistantMessage(
    message: ClaudeCliMessage,
    repoDir: string,
    activityState: ActivityState,
    touchedFiles?: Set<string>
  ): boolean {
    const contentBlocks = (message.message as { content?: ToolBlock[] } | undefined)?.content;
    if (!Array.isArray(contentBlocks)) return false;
    let wrote = false;
    for (const block of contentBlocks) {
      if (this.logAssistantToolBlock({ block, repoDir, activityState, touchedFiles })) wrote = true;
    }
    return wrote;
  }

  private logAssistantToolBlock(p: ToolBlockLogParams): boolean {
    const { block, repoDir, activityState, touchedFiles } = p;
    if (block.type !== 'tool_use' || !block.name) return false;
    const input = block.input ?? {};
    if (block.name === 'Write' || block.name === 'Edit') {
      trackToolUse('fileToolUseIds', block, activityState);
      return logWriteEditEvent(block.name, input, repoDir, touchedFiles, this.presenter);
    }
    if (block.name === 'Bash') this.logBashStart(block, activityState);
    if (block.name === 'Read' || block.name === 'Glob' || block.name === 'Grep') logReadEvent(block.name, input, this.presenter);
    if (block.name === 'Skill') this.logSkillBlock(input);
    return false;
  }

  private logBashStart(block: ToolBlock, activityState: ActivityState): void {
    logBashEvent(block, activityState, this.presenter);
    trackToolUse('bashToolUseIds', block, activityState);
  }

  private logSkillBlock(input: Record<string, unknown>): void {
    const skillName = typeof input['skill'] === 'string' ? input['skill'] : '';
    if (skillName) this.presenter.agentLine(CLI_ADAPTER_LABEL, `Skill: ${skillName}`, 'muted');
  }

  private logCliToolResult(
    message: ClaudeCliMessage,
    repoDir: string,
    activityState: ActivityState,
  ): void {
    const contentBlocks = (message.message as { content?: ResultBlock[] } | undefined)?.content;
    if (!Array.isArray(contentBlocks)) return;
    for (const block of contentBlocks) {
      if (block.type !== 'tool_result') continue;
      this.reportFileChangesFor(block, repoDir, activityState);
      logToolResultVerification(block, activityState, this.presenter);
    }
  }

  private reportFileChangesFor(block: ResultBlock, repoDir: string, activityState: ActivityState): void {
    if (!block.tool_use_id) return;
    if (activityState.bashToolUseIds?.delete(block.tool_use_id)) {
      logBashFileChanges(repoDir, activityState, this.presenter);
    } else if (activityState.fileToolUseIds?.delete(block.tool_use_id)) {
      refreshChangeBaseline(repoDir, activityState, this.presenter);
    }
  }
}
