import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiProviderError, ConfigurationError } from '../../../common/utils/errors';
import { AppError, ERROR_CODE } from '../../../common/errors/app.error';
import { formatPlanRisks } from '../../../common/utils/plan-risk';
import { planStepDescriptions } from '../../../common/utils/plan-steps';
import type { PlanProblem, ProviderSessionIdCallback } from '../../../common/types/agent.schema';
import {
  type CanUseTool,
  type PermissionResult,
  type HookCallback,
  type SDKResultMessage,
  type Settings,
  type SettingSource,
  SDKMessage
} from '@anthropic-ai/claude-agent-sdk';
import { raceChatTurnBounds, resolveStageTurnTimeouts, withActivity } from '../turn-bounds';
import { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { colors } from '../../../common/presentation/theme';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { isWritablePathWithinRoot } from '../../../common/utils/path-within-root';
import type {
  TicketArtifact,
  PlanArtifact,
  ImplementerOptions,
  ImplementerBackend,
  VerificationScript,
  VerificationOutcome,
} from '../../../common/types/agent.schema';
import { loadAnthropicAgentSdk } from './load-anthropic-agent-sdk';
import { isStaleResumeError } from '../stale-resume-error';
import { appendToLogFile } from '../../../common/logger/log-file-writer';
import { isNodeOnPath, locateClaudeExecutable } from './locate-claude-executable';
import { isSeaRuntime } from '../../../common/utils/runtime-assets';
import { estimateAnthropicModelUsageCost, formatLlmCostLine } from '../llm-cost';
import { buildSkillPromptFragment } from '../../../skills';
import { detectVerificationStatus, resolveSkippedSteps, printVerificationReport, STALL_THRESHOLD } from './verification-report';
import { formatStageTag } from '../../../common/presentation/stage-tag';
import { logFileSummary } from './file-summary';
import { buildFinalMessageField } from './final-message';
import {
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_ANTHROPIC_MECHANICAL_MODEL,
  resolveModelRouting,
  resolveProviderModel,
  normalizeCommand,
  buildAllowedCommands,
  stripRepoPrefix,
  isGlobPattern,
  loadClaudeContext,
  discoverChangedFiles,
  buildBehavioralContext,
  resolveInitialUserPrompt,
  buildContinuationSkillFragment,
  buildContinuationTaskBrief,
  resolveLoadedSkillNames,
  buildImplementerRulesSection,
  continuationTail,
  parseNoChangeDeclarations,
  acceptNoChangeDeclarations,
  collectPlanProblems,
  type BuildTaskBriefParams,
} from './shared-routing';
import {
  buildUiDesignComplianceSystemPromptSection,
  formatUiDesignScreenshotPathsPromptSection,
} from '../prompt-fragments';

const claudeCodeTools = ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'TodoWrite', 'Task', 'Agent'] as const;
const DELETE_FILE_SERVER_NAME = 'wf';
const DELETE_FILE_TOOL_NAME = `mcp__${DELETE_FILE_SERVER_NAME}__DeleteFile`;
export const ANTHROPIC_AGENT_LABEL = 'claude-agent-sdk';
const MAX_CONTINUATION_PASSES = 15;
const MAX_CONSECUTIVE_IDLE_PASSES = 3;
const FALLBACK_VERIFICATION_LABEL = 'verification command';

type ActivityState = {
  planProblems?: PlanProblem[];
  lastVerificationCommand?: string;
  verificationScripts?: VerificationScript[];
  verificationOutcomes?: VerificationOutcome[];
};

const isAlwaysAllowedTool = (toolName: string): boolean => toolName !== 'Bash';

const isAllowedCommand = (command: string, allowedCommands: Set<string>): boolean =>
  allowedCommands.has(command);

const shellMetaCharacters = new Set([...';&|<>$`()*?!\\"\'{}[]~#\n']);

const isPlainPath = (value: string): boolean =>
  value.length > 0 && !value.startsWith('-') && ![...value].some(char => shellMetaCharacters.has(char));

const isPlainMoveSegment = (segment: string): boolean => {
  const [executable, ...paths] = segment.split(' ');
  return executable === 'mv' && paths.length === 2 && paths.every(isPlainPath);
};

const isPlainMakeDirectorySegment = (segment: string): boolean => {
  const [executable, flag, ...paths] = segment.split(' ');
  return executable === 'mkdir' && flag === '-p' && paths.length === 1 && paths.every(isPlainPath);
};

/**
 * Accepts only `mv <source> <destination>` and `mkdir -p <path>`, optionally joined by ` && `, the shape plans use
 * for relocations. Other shell syntax is rejected here because the hook sees the raw command string; the sandbox in
 * `buildSandboxConfig` is what keeps the move inside the repository.
 */
const isPlainMoveCommand = (command: string): boolean =>
  command.split(' && ').every(segment => isPlainMoveSegment(segment) || isPlainMakeDirectorySegment(segment));

const denyUnallowedCommand = (command: string, allowedCommands: Set<string>, presenter: CliPresenter) => {
  presenter.agentLine(ANTHROPIC_AGENT_LABEL, `Verification denied: ${command}`, 'error');
  const allowed = [...allowedCommands].join(', ') || '(none configured)';
  return {
    behavior: 'deny' as const,
    message: `Bash command "${command}" is not in the verification whitelist. Allowed commands: ${allowed}.`,
    interrupt: true,
  };
};

export const buildCanUseTool = (
  allowedCommands: Set<string>, activityState: ActivityState, presenter: CliPresenter,
): CanUseTool =>
  async (toolName, input) => {
    if (isAlwaysAllowedTool(toolName)) return { behavior: 'allow' };
    const command = normalizeCommand(input['command']);
    if (!command) return { behavior: 'deny', message: 'Bash command missing a command string.', interrupt: true };
    if (isPlainMoveCommand(command)) return { behavior: 'allow' };
    if (!isAllowedCommand(command, allowedCommands)) return denyUnallowedCommand(command, allowedCommands, presenter);
    activityState.lastVerificationCommand = command;
    presenter.agentLine(ANTHROPIC_AGENT_LABEL, `Verification running: ${command}`, 'accent');
    return { behavior: 'allow' };
  };

const buildDenyHookOutput = (decision: Extract<PermissionResult, { behavior: 'deny' }>) => ({
  ...(decision.interrupt && { continue: false, stopReason: decision.message }),
  hookSpecificOutput: {
    hookEventName: 'PreToolUse' as const,
    permissionDecision: 'deny' as const,
    permissionDecisionReason: decision.message,
  },
});

export const buildBashAllowlistHook = (
  allowedCommands: Set<string>, activityState: ActivityState, presenter: CliPresenter,
): HookCallback => {
  const canUseTool = buildCanUseTool(allowedCommands, activityState, presenter);
  return async (input, _toolUseId, { signal }) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    const decision = await canUseTool(
      input.tool_name, toolInput, { signal, toolUseID: input.tool_use_id } as Parameters<CanUseTool>[2]
    );
    return decision?.behavior === 'deny' ? buildDenyHookOutput(decision) : {};
  };
};

const buildBashAllowlistHooks = (
  allowedCommands: Set<string>, activityState: ActivityState, presenter: CliPresenter,
) => ({
  PreToolUse: [{ matcher: 'Bash', hooks: [buildBashAllowlistHook(allowedCommands, activityState, presenter)] }],
});

const resolveRepoPath = (repoDir: string, rawPath: string): string =>
  path.isAbsolute(rawPath) ? rawPath : path.resolve(repoDir, rawPath);

type DeleteFileResult = { deleted: boolean; message: string };

const findDeletionRefusal = async (repoDir: string, absolutePath: string, rawPath: string): Promise<string | null> => {
  if (absolutePath === path.resolve(repoDir) || !isWritablePathWithinRoot(absolutePath, repoDir)) {
    return `Delete path is outside the primary repository: ${rawPath}`;
  }
  const stats = await fs.lstat(absolutePath).catch(() => undefined);
  if (!stats) return `File does not exist: ${rawPath}`;
  return stats.isDirectory() ? `Path is a directory, not a file: ${rawPath}` : null;
};

export const deleteRepoFile = async (
  repoDir: string, rawPath: string, touchedFiles: Set<string>,
  presenter: CliPresenter): Promise<DeleteFileResult> => {
  const absolutePath = path.resolve(resolveRepoPath(repoDir, rawPath));
  const refusal = await findDeletionRefusal(repoDir, absolutePath, rawPath);
  if (refusal) return { deleted: false, message: refusal };
  await fs.unlink(absolutePath);
  const relativePath = path.relative(repoDir, absolutePath);
  touchedFiles.add(relativePath);
  presenter.agentLine(ANTHROPIC_AGENT_LABEL, `File deleted: ${relativePath}`, 'muted');
  return { deleted: true, message: `Deleted ${relativePath}` };
};

type AnthropicSdkModule = Awaited<ReturnType<typeof loadAnthropicAgentSdk>>;

const buildDeleteFileMcpServer = (
  sdk: AnthropicSdkModule, repoDir: string, touchedFiles: Set<string>, presenter: CliPresenter,
) =>
  sdk.createSdkMcpServer({
    name: DELETE_FILE_SERVER_NAME,
    tools: [
      sdk.tool(
        'DeleteFile',
        'Delete one file inside the primary repository. Refuses paths outside the repository root.',
        { path: z.string().min(1) },
        async args => {
          const result = await deleteRepoFile(repoDir, args.path, touchedFiles, presenter);
          return { content: [{ type: 'text' as const, text: result.message }], isError: !result.deleted };
        },
      ),
    ],
  });

const collectPersistedFiles = (message: SDKMessage, repoDir: string, touchedFiles: Set<string>): void => {
  if (message.type !== 'system' || message.subtype !== 'files_persisted') return;
  for (const { filename } of message.files) {
    const absolutePath = resolveRepoPath(repoDir, filename);
    touchedFiles.add(path.relative(repoDir, absolutePath));
  }
};

type SystemMessage = Extract<SDKMessage, { type: 'system' }>;

const formatTaskProgress = (
  message: Extract<SystemMessage, { subtype: 'task_progress' }>, label: string | null
): string => {
  const summary = message.summary?.trim() || message.description.trim();
  const lastToolLabel = message.last_tool_name ? ` · last tool: ${message.last_tool_name}` : '';
  return `  ${formatStageTag(label)}Task progress: ${summary}${lastToolLabel}`;
};

const formatApiRetry = (message: Extract<SystemMessage, { subtype: 'api_retry' }>, label: string | null): string => {
  const errorLabel = message.error_status ? `HTTP ${message.error_status}` : 'connection error';
  return `  ${formatStageTag(label)}API retry: attempt ${message.attempt}/${message.max_retries} after ${errorLabel} (${message.retry_delay_ms}ms backoff)`;
};

const formatSystemEvent = (message: SystemMessage, label: string | null): string | null => {
  if (message.subtype === 'task_progress') return formatTaskProgress(message, label);
  if (message.subtype === 'api_retry') return formatApiRetry(message, label);
  if (message.subtype === 'status') return message.status ? `  ${formatStageTag(label)}Status: ${message.status}` : null;
  if (message.subtype === 'compact_boundary') {
    const meta = message.compact_metadata;
    return `  ${formatStageTag(label)}Context compacted (${meta.trigger}, ${meta.pre_tokens} tokens before)`;
  }
  if (message.subtype === 'session_state_changed') return `  ${formatStageTag(label)}Session state: ${message.state}`;
  return null;
};

export const formatProgressMessage = (
  message: SDKMessage, label: string | null = ANTHROPIC_AGENT_LABEL
): string | null => {
  if (message.type === 'system') return formatSystemEvent(message, label);

  if (message.type === 'tool_progress') {
    const elapsedSeconds = message.elapsed_time_seconds.toFixed(1);
    const taskLabel = message.task_id ? ` · task: ${message.task_id}` : '';
    return `  ${formatStageTag(label)}Tool progress: ${message.tool_name} (${elapsedSeconds}s)${taskLabel}`;
  }

  if (message.type === 'rate_limit_event') {
    return `  ${formatStageTag(label)}Rate limit: updated`;
  }

  return null;
};

const extractVerificationCommand = (summary: string, fallbackCommand?: string): string => {
  const backtickMatch = new RegExp(/`([^`]+)`/).exec(summary);
  if (backtickMatch?.[1]) {
    return backtickMatch[1].trim();
  }

  const quoteMatch = new RegExp(/["']([^"']+)["']/).exec(summary);
  if (quoteMatch?.[1]) {
    return quoteMatch[1].trim();
  }

  const ranMatch = new RegExp(/(?:ran|run|executed)\s+([a-z0-9:_./@=-]+(?:\s+[a-z0-9:_./@=-]+)*)/i).exec(summary);
  if (ranMatch?.[1]) {
    return ranMatch[1].trim().replace(/[.]+$/, '');
  }

  return fallbackCommand ?? FALLBACK_VERIFICATION_LABEL;
};

const formatFilesPersistedMessages = (
  message: Extract<SystemMessage, { subtype: 'files_persisted' }>,
  repoDir: string
): string[] =>
  message.files.map(({ filename }) => {
    const relativePath = path.relative(repoDir, resolveRepoPath(repoDir, filename));
    return `  [${ANTHROPIC_AGENT_LABEL}] File updated: ${relativePath}`;
  });

const formatToolUseSummaryMessage = (
  message: Extract<SDKMessage, { type: 'tool_use_summary' }>,
  activityState: ActivityState
): string[] => {
  const outcome = detectVerificationStatus(message.summary);
  if (!outcome) return [];
  const command = extractVerificationCommand(message.summary, activityState.lastVerificationCommand);
  activityState.lastVerificationCommand = command;
  return [`  [${ANTHROPIC_AGENT_LABEL}] Verification ${outcome}: ${command}`];
};

export const formatActivityMessages = (
  message: SDKMessage,
  repoDir: string,
  activityState: ActivityState
): string[] => {
  if (message.type === 'system' && message.subtype === 'files_persisted') {
    return formatFilesPersistedMessages(message, repoDir);
  }
  if (message.type === 'tool_use_summary') return formatToolUseSummaryMessage(message, activityState);
  return [];
};

const isWarningMessage = (message: SDKMessage): boolean =>
  message.type === 'system' && (message.subtype === 'api_retry' || message.subtype === 'status');

const isTaskProgressMessage = (message: SDKMessage): boolean =>
  message.type === 'system' && message.subtype === 'task_progress';

export const resolveProgressColor = (message: SDKMessage): typeof colors.cyan => {
  if (isWarningMessage(message)) return colors.yellow;
  if (isTaskProgressMessage(message)) return colors.gray;
  return colors.cyan;
};

const logProgressMessage = (message: SDKMessage, presenter: CliPresenter): boolean => {
  const formattedMessage = formatProgressMessage(message);
  if (!formattedMessage) return false;
  presenter.printValue(resolveProgressColor(message)(formattedMessage));
  return true;
};

const anthropicToolsBlock = `Available tools:
- Read(file_path, offset?, limit?): read a file with optional line range
- Write(file_path, content): write a full file into the primary repository only
- Edit(file_path, old_string, new_string): surgically replace a unique string in a file
- Glob(pattern, path?): find files by glob pattern
- Grep(pattern, path?, glob?): search file contents by regex
- Bash(command): run a verification command only if it is on the whitelist, or a plain \`mv source destination\` / \`mkdir -p path\` (joined by &&)
- ${DELETE_FILE_TOOL_NAME}(path): delete one file inside the primary repository (use for orphaned files)
- Skill(skill, args?): invoke a specialized skill (e.g. plan-quality, executing-plans) when one applies to the current task`;

const implementerRulesSection = buildImplementerRulesSection({
  read: 'Read', write: 'Write', edit: 'Edit', search: 'Grep', glob: 'Glob', verify: 'Bash',
});

const implementerSummaryTemplate = `### What I changed
<Bullet list of actual edits made. If nothing was changed, write: "No file content changes were required.">

### Verification run
<Bullet list of commands run with ✔ (pass) or ✖ (fail). Omit if no commands ran.>

### Files
- **Updated:** <comma-separated list or "none">
- **New:** <comma-separated list or "none">
- **Deleted:** <comma-separated list or "none">

### Assumptions / risk note
<Any assumptions made or risks identified. Write "None." if there are none.>

### Step table
<One row per plan step: \`step | file:line evidence | done or not done\`>` as const;

const assembleSystemPrompt = (
  behavioralContext: string,
  repoDir: string,
  conventionsSection?: string,
): string =>
  [
    behavioralContext,
    conventionsSection ?? '',
    `\nWrites must stay scoped to the primary repository (${repoDir}).`,
    `Reads may target ${repoDir} and any configured read-only sibling repositories.\n`,
    `${anthropicToolsBlock}\n\n${implementerRulesSection}`,
    implementerSummaryTemplate,
  ].join('\n\n');

type SystemPromptParams = {
  repoDir: string;
  conventionsSection?: string;
};

export const buildSystemPrompt = (p: SystemPromptParams): string =>
  assembleSystemPrompt(buildBehavioralContext(p.repoDir), p.repoDir, p.conventionsSection);

type SdkOptionsParams = {
  repoDir: string;
  additionalRepoDirs: string[];
  uiDesignScreenshotPaths: string[];
  model: string;
  apiKey: string;
  claudeContext: string | null;
  priorStageSummary?: string;
  systemPromptBody: string;
  allowedCommands: Set<string>;
  activityState: ActivityState;
  deleteFileServer: ReturnType<typeof buildDeleteFileMcpServer>;
};

const buildSystemPromptAppend = (
  priorStageSummary: string | undefined,
  claudeContext: string | null,
  systemPromptBody: string
): string => {
  const priorStagePreamble = priorStageSummary
    ? `<prior-stage-context>\n${priorStageSummary}\n</prior-stage-context>\n\nNote: The above is background context from a previous workflow stage.\nYour current stage's instructions take precedence over any conflicting details above.`
    : '';
  return [
    priorStagePreamble ? `\n\n${priorStagePreamble}` : '',
    claudeContext ? `\n\nRepo AI context:\n${claudeContext}` : '',
    `\n\n${systemPromptBody}`,
  ].join('');
};

const resolveScreenshotReadDirs = (uiDesignScreenshotPaths: string[], presenter: CliPresenter): string[] => {
  const dirs = [...new Set(uiDesignScreenshotPaths.map(screenshotPath => path.dirname(screenshotPath)))];
  if (dirs.length > 0) {
    presenter.agentLine(ANTHROPIC_AGENT_LABEL, `Granting read access to design screenshot directories: ${dirs.join(', ')}`, 'accent');
  }
  return dirs;
};

const buildSandboxConfig = (
  repoDir: string, additionalRepoDirs: string[], uiDesignScreenshotPaths: string[], presenter: CliPresenter,
) => ({
  enabled: true,
  failIfUnavailable: true,
  allowUnsandboxedCommands: false,
  autoAllowBashIfSandboxed: true,
  filesystem: {
    allowRead: [
      resolveRepoPath(repoDir, '.'),
      ...additionalRepoDirs.map(dir => resolveRepoPath(repoDir, dir)),
      ...resolveScreenshotReadDirs(uiDesignScreenshotPaths, presenter),
    ],
    allowWrite: [resolveRepoPath(repoDir, '.')],
  },
});

const buildClaudeCodeSettings = (repoDir: string): Settings => ({
  claudeMdExcludes: [path.join(repoDir, 'CLAUDE.md'), path.join(repoDir, '.claude', 'CLAUDE.md')],
  autoCompactWindow: 20000,
});

const buildSdkSystemPrompt = (
  priorStageSummary: string | undefined,
  claudeContext: string | null,
  systemPromptBody: string
) => ({
  type: 'preset' as const,
  preset: 'claude_code' as const,
  append: buildSystemPromptAppend(priorStageSummary, claudeContext, systemPromptBody),
});

const scriptExecutablePattern = /\.m?js$/;

const assertScriptRunnable = (executable: string): void => {
  if (!scriptExecutablePattern.test(executable) || isNodeOnPath()) return;
  throw new AppError(
    ERROR_CODE.CONFIGURATION_ERROR,
    `\`claude\` resolves to the script ${executable}, which needs \`node\` on PATH. `
    + 'Install the native Claude Code binary or add node to PATH.'
  );
};

const resolveSeaClaudeExecutable = (): string => {
  const executable = locateClaudeExecutable();
  if (!executable) {
    throw new AppError(
      ERROR_CODE.CONFIGURATION_ERROR,
      'The wf binary needs the Claude Code CLI for Agent SDK stages, but `claude` was not found on PATH. '
      + 'Install Claude Code and make sure `claude` is on PATH.'
    );
  }
  assertScriptRunnable(executable);
  return executable;
};

export const buildSdkOptions = (params: SdkOptionsParams, presenter: CliPresenter) => {
  const { repoDir, additionalRepoDirs, model, apiKey, claudeContext, priorStageSummary, systemPromptBody } = params;
  return {
    cwd: repoDir, model,
    tools: [...claudeCodeTools], allowedTools: [...claudeCodeTools, DELETE_FILE_TOOL_NAME],
    mcpServers: { [DELETE_FILE_SERVER_NAME]: params.deleteFileServer },
    permissionMode: 'bypassPermissions' as const, allowDangerouslySkipPermissions: true,
    agentProgressSummaries: true,
    hooks: buildBashAllowlistHooks(params.allowedCommands, params.activityState, presenter),
    settingSources: ['project'] as SettingSource[], settings: buildClaudeCodeSettings(repoDir),
    systemPrompt: buildSdkSystemPrompt(priorStageSummary, claudeContext, systemPromptBody),
    env: { ...process.env, ANTHROPIC_API_KEY: apiKey },
    ...(isSeaRuntime() && { pathToClaudeCodeExecutable: resolveSeaClaudeExecutable() }),
    sandbox: buildSandboxConfig(repoDir, additionalRepoDirs, params.uiDesignScreenshotPaths, presenter),
  };
};

const trackVerificationOutcome = (message: SDKMessage, activityState: ActivityState): void => {
  if (message.type !== 'tool_use_summary') return;
  if (!activityState.verificationOutcomes) return;
  const summary = (message as { summary?: string }).summary ?? '';
  const status = detectVerificationStatus(summary);
  if (!status) return;
  const command = activityState.lastVerificationCommand ?? 'unknown command';
  const script = activityState.verificationScripts?.find(
    s => command.includes(s.command) || s.command.includes(command),
  );
  if (!script) return;
  activityState.verificationOutcomes.push({
    id: script.id, command, policy: script.policy, status,
  });
};

const handleSdkMessage = (
  message: SDKMessage,
  repoDir: string,
  touchedFiles: Set<string>,
  activityState: ActivityState,
  presenter: CliPresenter): SDKResultMessage | undefined => {
  if (logProgressMessage(message, presenter)) return undefined;
  collectPersistedFiles(message, repoDir, touchedFiles);
  const isFilesPersisted = message.type === 'system' && message.subtype === 'files_persisted';
  const activityColor = isFilesPersisted ? colors.gray : colors.cyan;
  for (const m of formatActivityMessages(message, repoDir, activityState)) presenter.printValue(activityColor(m));
  trackVerificationOutcome(message, activityState);
  return message.type === 'result' ? message : undefined;
};

const drainSdkMessages = async (
  session: AsyncIterable<SDKMessage>,
  repoDir: string,
  touchedFiles: Set<string>,
  activityState: ActivityState,
  presenter: CliPresenter): Promise<SDKResultMessage | undefined> => {
  for await (const message of session) {
    const result = handleSdkMessage(message, repoDir, touchedFiles, activityState, presenter);
    if (result) return result;
  }
  return undefined;
};

type SdkSession = AsyncIterable<SDKMessage> & { close(): void };

const reportSdkSessionIds = (session: SdkSession, onProviderSessionId?: ProviderSessionIdCallback): SdkSession => {
  if (!onProviderSessionId) return session;
  const tapped = (async function* () {
    let observed: string | undefined;
    for await (const message of session) {
      const sessionId = (message as { session_id?: string }).session_id;
      if (sessionId && sessionId !== observed) {
        observed = sessionId;
        onProviderSessionId(sessionId);
      }
      yield message;
    }
  })();
  return Object.assign(tapped, { close: () => session.close() });
};

const runSdkSession = async (
  session: AsyncIterable<SDKMessage> & { close(): void },
  repoDir: string,
  touchedFiles: Set<string>,
  activityState: ActivityState,
  presenter: CliPresenter): Promise<SDKResultMessage | undefined> => {
  try {
    return await drainSdkMessages(session, repoDir, touchedFiles, activityState, presenter);
  } finally {
    session.close();
  }
};

const logSdkCost = (result: SDKResultMessage, heading: string, presenter: CliPresenter): void => {
  const estimate = estimateAnthropicModelUsageCost(result.modelUsage);
  if (estimate && estimate.totalUsd > 0) {
    presenter.accent(formatLlmCostLine({ label: ANTHROPIC_AGENT_LABEL, heading, estimate }));
    return;
  }
  if (result.total_cost_usd > 0) {
    presenter.agentLine(ANTHROPIC_AGENT_LABEL, `${heading}: $${result.total_cost_usd.toFixed(4)} USD`, 'accent');
  }
};

const logSdkUsage = (result: SDKResultMessage, presenter: CliPresenter): void => {
  const usage = result.usage;
  if (usage) {
    const cachedLabel = usage.cache_read_input_tokens == null ? '' : ` (${usage.cache_read_input_tokens} cached)`;
    presenter.agentLine(ANTHROPIC_AGENT_LABEL, `Usage: ${usage.input_tokens} input${cachedLabel} / ${usage.output_tokens} output tokens`, 'accent');
  }
  logSdkCost(result, 'Cost', presenter);
};

const logSdkSummary = (result: SDKResultMessage, presenter: CliPresenter): void => {
  const summary = result.subtype === 'success' ? result.result.trim() : '';
  if (summary) {
    presenter.section('\n  Summary:');
    for (const line of summary.split('\n')) {
      if (line.trim()) presenter.accent(`    ${line}`);
    }
  }
};

const logSdkCompletion = (result: SDKResultMessage, presenter: CliPresenter): void => {
  presenter.agentLine(ANTHROPIC_AGENT_LABEL, `Agent completed in ${result.num_turns} turn(s).`, 'success');
  logSdkUsage(result, presenter);
  if (result.session_id) presenter.agentLine(ANTHROPIC_AGENT_LABEL, `Provider session: ${result.session_id}`, 'muted');
  logSdkSummary(result, presenter);
};

const assertPassSuccess = (result: SDKResultMessage, passLabel: string): void => {
  if (result.subtype !== 'success') {
    const errorSummary = 'errors' in result && result.errors.length > 0 ? result.errors.join('; ') : 'unknown error';
    throw new AiProviderError(`Claude Agent SDK ${passLabel} failed (${result.subtype}): ${errorSummary}`);
  }
};

const validateAndLogPassResult = (
  iterationResult: SDKResultMessage, passNumber: number, presenter: CliPresenter,
): string => {
  const label = `pass ${passNumber + 1}`;
  assertPassSuccess(iterationResult, label);
  if (iterationResult.is_error) {
    presenter.agentLine(ANTHROPIC_AGENT_LABEL, `Pass ${passNumber + 1} completed with errors — continuing to next pass`, 'warning');
  }
  presenter.agentLine(ANTHROPIC_AGENT_LABEL, `Pass ${passNumber + 1} completed in ${iterationResult.num_turns} turn(s).`, 'success');
  logSdkCost(iterationResult, `Pass ${passNumber + 1} cost`, presenter);
  return iterationResult.session_id;
};

type SdkQueryFn = (
  opts: { prompt: string; options: Record<string, unknown> }
) => AsyncIterable<SDKMessage> & { close(): void };

type ContinuationPromptParams = {
  currentUnvisited: string[];
  totalPlanned: number;
  passNumber: number;
  taskBriefParams: BuildTaskBriefParams;
  conventionsSection?: string;
};

const buildContinuationPrompt = (p: ContinuationPromptParams): string => {
  const completed = p.totalPlanned - p.currentUnvisited.length;
  const unvisitedLines = p.currentUnvisited.map(f => `- ${f}`).join('\n');
  return [
    `Progress: ${completed}/${p.totalPlanned} files modified (pass ${p.passNumber})`,
    buildContinuationTaskBrief(p.taskBriefParams),
    p.conventionsSection ? `\n${p.conventionsSection}` : '',
    `\nContinue implementing the remaining plan steps. The following planned files are still unmodified (listed in recommended implementation order):\n\n${unvisitedLines}`,
    continuationTail,
  ].join('\n');
};

const logIdlePassDiagnostic = (result: SDKResultMessage, passNumber: number, presenter: CliPresenter): void => {
  const text = result.subtype === 'success' ? result.result?.slice(0, 200) : '';
  presenter.agentLine(ANTHROPIC_AGENT_LABEL, `Pass ${passNumber} produced no tool calls (idle). AI response: ${text || '(none)'}`, 'warning');
};

type ContinuationPassResult = { sessionId: string; numTurns: number; madeChanges: boolean; resultText: string };

type ContinuationPassParams = {
  query: SdkQueryFn;
  sdkOptions: Record<string, unknown>;
  sessionId: string;
  currentUnvisited: string[];
  repoFiles: string[];
  repoName: string;
  touchedFiles: Set<string>;
  notApplicableFiles: Set<string>;
  activityState: ActivityState;
  planStepCount: number;
  passNumber: number;
  totalPlanned: number;
  taskBriefParams: BuildTaskBriefParams;
  conventionsSection?: string;
};

const buildPassPromptParams = (p: ContinuationPassParams): ContinuationPromptParams => ({
  currentUnvisited: p.currentUnvisited, totalPlanned: p.totalPlanned, passNumber: p.passNumber,
  taskBriefParams: p.taskBriefParams, conventionsSection: p.conventionsSection,
});

const finalizeContinuationResult = (
  result: SDKResultMessage | undefined, passNumber: number, madeChanges: boolean,
  presenter: CliPresenter): ContinuationPassResult => {
  if (!result) throw new AiProviderError(`Claude Agent SDK pass ${passNumber} finished without returning a result.`);
  if (result.num_turns !== undefined && result.num_turns <= 1) logIdlePassDiagnostic(result, passNumber, presenter);
  return { sessionId: validateAndLogPassResult(result, passNumber - 1,
    presenter), numTurns: result.num_turns ?? 2, madeChanges, resultText: successResultText(result) };
};

const successResultText = (result: SDKResultMessage | undefined): string =>
  result?.subtype === 'success' ? result.result : '';

export const collectResultPlanProblems = (
  activityState: ActivityState, result: SDKResultMessage | undefined, planStepCount: number, presenter?: CliPresenter,
): void => {
  activityState.planProblems ??= [];
  collectPlanProblems(activityState.planProblems, successResultText(result), {
    stepCount: planStepCount, present: line => presenter?.printValue(line),
  });
};

const acceptPassDeclarations = (p: ContinuationPassParams, result: SDKResultMessage | undefined): number =>
  acceptNoChangeDeclarations({
    declared: parseNoChangeDeclarations(successResultText(result)),
    repoName: p.repoName,
    plannedFiles: p.repoFiles,
    touchedFiles: p.touchedFiles,
    notApplicableFiles: p.notApplicableFiles,
  });

const runContinuationPass = async (
  p: ContinuationPassParams, presenter: CliPresenter,
): Promise<ContinuationPassResult> => {
  const repoDir = p.sdkOptions['cwd'] as string;
  presenter.note('warning', `\n  [${ANTHROPIC_AGENT_LABEL}] Pass ${p.passNumber}: ${p.currentUnvisited.length} planned file(s) not touched — continuing`, 0);
  const session = p.query({
    prompt: buildContinuationPrompt(buildPassPromptParams(p)),
    options: { ...p.sdkOptions, resume: p.sessionId },
  });
  const touchedBefore = p.touchedFiles.size;
  const result = await runSdkSession(session, repoDir, p.touchedFiles, p.activityState, presenter);
  await discoverChangedFiles(repoDir, p.touchedFiles, presenter);
  const accepted = acceptPassDeclarations(p, result);
  collectResultPlanProblems(p.activityState, result, p.planStepCount, presenter);
  return finalizeContinuationResult(result, p.passNumber, p.touchedFiles.size > touchedBefore || accepted > 0,
    presenter);
};

export const computeUnvisited = (
  repoFiles: string[], repoName: string, touchedFiles: Set<string>, notApplicableFiles: Set<string>,
): string[] =>
  repoFiles
    .map(f => stripRepoPrefix(f, repoName))
    .filter(f => !touchedFiles.has(f) && !notApplicableFiles.has(f) && !isGlobPattern(f));

export const computeStallThreshold = (concreteFileCount: number, configOverride?: number): number =>
  configOverride ?? Math.max(STALL_THRESHOLD, Math.ceil(concreteFileCount / 5));

const logStallWarning = (currentUnvisited: string[], threshold: number, presenter: CliPresenter): void => {
  presenter.note('warning', `\n  [${ANTHROPIC_AGENT_LABEL}] Workload not decreasing after ${threshold} passes — stopping`, 0);
  const remaining = currentUnvisited.join(', ');
  presenter.agentLine(ANTHROPIC_AGENT_LABEL, `Remaining: ${currentUnvisited.length} planned file(s) not touched: ${remaining}`, 'warning');
};

type ContinuationLoopState = {
  previousWorkload: number;
  stalledPasses: number;
  passNumber: number;
  sessionId: string;
  lastPassNumTurns?: number;
  lastPassMadeChanges?: boolean;
  consecutiveIdlePasses: number;
  consecutiveNoWritePasses: number;
  stallThreshold: number;
  lastText: string;
};

const handleIdlePass = (state: ContinuationLoopState, presenter: CliPresenter): boolean => {
  state.consecutiveIdlePasses++;
  if (state.consecutiveIdlePasses < MAX_CONSECUTIVE_IDLE_PASSES) return true;
  presenter.note('warning', `\n  [${ANTHROPIC_AGENT_LABEL}] Stopping after ${MAX_CONSECUTIVE_IDLE_PASSES} consecutive idle passes`, 0);
  return false;
};

const handleNoWritePasses = (state: ContinuationLoopState, presenter: CliPresenter): boolean => {
  state.consecutiveNoWritePasses = state.lastPassMadeChanges === false ? state.consecutiveNoWritePasses + 1 : 0;
  if (state.consecutiveNoWritePasses < STALL_THRESHOLD) return true;
  presenter.note('warning', `\n  [${ANTHROPIC_AGENT_LABEL}] No file changes across ${STALL_THRESHOLD} passes — stopping`, 0);
  return false;
};

const handleActivePass = (
  state: ContinuationLoopState, currentUnvisited: string[], presenter: CliPresenter,
): boolean => {
  state.consecutiveIdlePasses = 0;
  if (!handleNoWritePasses(state, presenter)) return false;
  state.stalledPasses = currentUnvisited.length < state.previousWorkload ? 0 : state.stalledPasses + 1;
  state.previousWorkload = currentUnvisited.length;
  if (state.stalledPasses < state.stallThreshold) return true;
  logStallWarning(currentUnvisited, state.stallThreshold, presenter);
  return false;
};

const advanceContinuationState = (
  state: ContinuationLoopState, currentUnvisited: string[], presenter: CliPresenter,
): boolean => {
  if (currentUnvisited.length === 0) return false;
  const isIdle = state.lastPassNumTurns !== undefined && state.lastPassNumTurns <= 1;
  const shouldContinue = isIdle
    ? handleIdlePass(state,
        presenter)
    : handleActivePass(state, currentUnvisited, presenter);
  if (!shouldContinue) return false;
  state.passNumber++;
  return true;
};

type ContinuationLoopParams = {
  query: SdkQueryFn;
  sdkOptions: Record<string, unknown>;
  repoFiles: string[];
  repoName: string;
  touchedFiles: Set<string>;
  notApplicableFiles: Set<string>;
  activityState: ActivityState;
  planStepCount: number;
  initialSessionId: string;
  initialText: string;
  taskBriefParams: BuildTaskBriefParams;
  conventionsSection?: string;
  stallThresholdOverride?: number;
};

const hasReachedHardCap = (passNumber: number, presenter: CliPresenter): boolean => {
  if (passNumber < MAX_CONTINUATION_PASSES) return false;
  presenter.note('warning', `\n  [${ANTHROPIC_AGENT_LABEL}] Reached hard cap of ${MAX_CONTINUATION_PASSES} continuation passes — stopping`, 0);
  return true;
};

const initContinuationState = (p: ContinuationLoopParams, stallThreshold: number): ContinuationLoopState => ({
  previousWorkload: Infinity, stalledPasses: 0, passNumber: 0, sessionId: p.initialSessionId,
  consecutiveIdlePasses: 0, consecutiveNoWritePasses: 0, stallThreshold, lastText: p.initialText,
});

const applyContinuationPassResult = (state: ContinuationLoopState, result: ContinuationPassResult): void => {
  state.sessionId = result.sessionId;
  state.lastPassNumTurns = result.numTurns;
  state.lastPassMadeChanges = result.madeChanges;
  if (result.resultText.trim()) state.lastText = result.resultText;
};

const buildContinuationPassParams = (
  p: ContinuationLoopParams, state: ContinuationLoopState, unvisited: string[], fileCount: number,
): ContinuationPassParams => ({
  query: p.query, sdkOptions: p.sdkOptions,
  sessionId: state.sessionId, currentUnvisited: unvisited,
  repoFiles: p.repoFiles, repoName: p.repoName,
  touchedFiles: p.touchedFiles, notApplicableFiles: p.notApplicableFiles, activityState: p.activityState,
  planStepCount: p.planStepCount,
  passNumber: state.passNumber, totalPlanned: fileCount,
  taskBriefParams: p.taskBriefParams, conventionsSection: p.conventionsSection,
});

type SessionOutcome = { sessionId: string; lastText: string };

const runSdkContinuationLoop = async (
  p: ContinuationLoopParams, presenter: CliPresenter,
): Promise<SessionOutcome> => {
  const fileCount = p.repoFiles.filter(f => !isGlobPattern(f)).length;
  const stallThreshold = computeStallThreshold(fileCount, p.stallThresholdOverride);
  const state = initContinuationState(p, stallThreshold);
  while (!hasReachedHardCap(state.passNumber, presenter)) {
    const unvisited = computeUnvisited(p.repoFiles, p.repoName, p.touchedFiles, p.notApplicableFiles);
    if (!advanceContinuationState(state, unvisited, presenter)) break;
    const passParams = buildContinuationPassParams(p, state, unvisited, fileCount);
    applyContinuationPassResult(state, await runContinuationPass(passParams, presenter));
  }
  logFileSummary(p.touchedFiles, p.notApplicableFiles, presenter);
  return { sessionId: state.sessionId, lastText: state.lastText };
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
};

const buildSystemPromptParams = (params: GenerateAndVerifyParams, repoDir: string): SystemPromptParams => ({
  repoDir, conventionsSection: params.conventionsSection,
});

const resolveRoutedModel = (
  params: GenerateAndVerifyParams, configService: ConfigService,
): { model: string; logMessage: string } => {
  const fallbackDefaultModel = resolveProviderModel(configService, 'anthropic', DEFAULT_ANTHROPIC_MODEL);
  return resolveModelRouting({
    routing: params.options.modelRouting ?? 'auto', fallbackDefaultModel,
    defaultMechanicalModel: DEFAULT_ANTHROPIC_MECHANICAL_MODEL, configService,
    plan: params.planArtifact.plan, adapterLabel: ANTHROPIC_AGENT_LABEL,
  });
};

const buildAgentSystemPrompt = (params: GenerateAndVerifyParams, repoDir: string): string => {
  const base = buildSystemPrompt(buildSystemPromptParams(params, repoDir));
  const compliance = buildUiDesignComplianceSystemPromptSection({
    uiDesignScreenshots: params.uiDesignScreenshotPaths,
  });
  return compliance ? `${base}\n\n${compliance}` : base;
};

const resolveModelAndPrompt = (
  params: GenerateAndVerifyParams, configService: ConfigService, repoDir: string,
  presenter: CliPresenter): { model: string; systemPromptBody: string } => {
  const modelRoutingResult = resolveRoutedModel(params, configService);
  presenter.accent(`  ${modelRoutingResult.logMessage}`);
  return { model: modelRoutingResult.model, systemPromptBody: buildAgentSystemPrompt(params, repoDir) };
};

type SessionOptionsInput = {
  params: GenerateAndVerifyParams;
  configService: ConfigService;
  allowedCommands: Set<string>;
  activityState: ActivityState;
  apiKey: string;
  touchedFiles: Set<string>;
  sdk: AnthropicSdkModule;
};

const resolveSessionOptions = async (input: SessionOptionsInput, presenter: CliPresenter) => {
  const { params, configService, allowedCommands, activityState, apiKey, touchedFiles, sdk } = input;
  const repoDir = params.options.repoDir ?? process.cwd();
  const claudeContext = await loadClaudeContext(repoDir, presenter);
  const { model, systemPromptBody } = resolveModelAndPrompt(params, configService, repoDir, presenter);
  return {
    model, repoDir,
    sdkOptions: buildSdkOptions({
      repoDir, additionalRepoDirs: params.options.additionalRepoDirs ?? [], model, apiKey, claudeContext,
      priorStageSummary: params.options.priorStageSummary, systemPromptBody, allowedCommands, activityState,
      uiDesignScreenshotPaths: params.uiDesignScreenshotPaths ?? [],
      deleteFileServer: buildDeleteFileMcpServer(sdk, repoDir, touchedFiles, presenter),
    }, presenter),
  };
};

type InitialSessionParams = {
  query: SdkQueryFn;
  sdkOptions: Record<string, unknown>;
  resumeSessionId: string | undefined;
  repoDir: string;
  touchedFiles: Set<string>;
  activityState: ActivityState;
  taskBriefParams: BuildTaskBriefParams;
  promptOverride?: string;
  onProviderSessionId?: ProviderSessionIdCallback;
};

const assertNoAgentError = (result: SDKResultMessage): void => {
  if (!result.is_error) return;
  const errorSummary = 'errors' in result && result.errors.length > 0 ? result.errors.join('; ') : 'unknown error';
  throw new AiProviderError(`Claude Agent SDK failed: ${errorSummary}`);
};

const runInitialSdkSession = async (p: InitialSessionParams, presenter: CliPresenter): Promise<SDKResultMessage> => {
  try {
    return await runInitialSdkSessionOnce(p, presenter);
  } catch (error) {
    if (!p.resumeSessionId || !isStaleResumeError(error)) throw error;
    const cause = (error instanceof Error ? error.message : String(error)).replaceAll(/\s+/g, ' ').slice(0, 300);
    const message = `issue.session.resume-fallback stage=implement provider=anthropic backend=agent cause=${cause}`
      + ` dropped-session=${p.resumeSessionId}`;
    presenter.agentLine(ANTHROPIC_AGENT_LABEL, message, 'warning', { logToFile: false });
    appendToLogFile('WARN', message, ANTHROPIC_AGENT_LABEL);
    return runInitialSdkSessionOnce({ ...p, resumeSessionId: undefined }, presenter);
  }
};

const runInitialSdkSessionOnce = async (
  p: InitialSessionParams, presenter: CliPresenter
): Promise<SDKResultMessage> => {
  const resumeOption = p.resumeSessionId ? { resume: p.resumeSessionId } : {};
  presenter.accent(colors.bold(`\n  [${ANTHROPIC_AGENT_LABEL}] Running agent loop in ${p.repoDir}...`));
  const sessionOptions = { ...p.sdkOptions, ...resumeOption };
  const prompt = resolveInitialUserPrompt(p.promptOverride, p.taskBriefParams);
  const session = reportSdkSessionIds(p.query({ prompt, options: sessionOptions }), p.onProviderSessionId);
  const finalResult = await runSdkSession(session, p.repoDir, p.touchedFiles, p.activityState, presenter);
  // Supplement files_persisted tracking with git-based discovery since
  // the SDK may not emit files_persisted for all writes in bypassPermissions mode.
  await discoverChangedFiles(p.repoDir, p.touchedFiles, presenter);
  if (!finalResult) throw new AiProviderError('Claude Agent SDK finished without returning a result.');
  assertPassSuccess(finalResult, 'initial session');
  assertNoAgentError(finalResult);
  return finalResult;
};

type AgentSessionParams = {
  query: SdkQueryFn;
  sdkOptions: Record<string, unknown>;
  params: GenerateAndVerifyParams;
  repoDir: string;
  touchedFiles: Set<string>;
  notApplicableFiles: Set<string>;
  activityState: ActivityState;
  planStepCount: number;
};

const joinContextSections = (...sections: Array<string | undefined>): string | undefined => {
  const joined = sections.filter(Boolean).join('\n\n');
  return joined.length > 0 ? joined : undefined;
};

const orUndefined = (fragment: string): string | undefined => (fragment.length > 0 ? fragment : undefined);

const buildAgentSessionTaskBriefParams = (
  s: AgentSessionParams, skillFragment: string, continuationSkillFragment: string,
): BuildTaskBriefParams => ({
  ticketKey: s.params.ticket.ticketKey, repoName: s.params.repoName,
  repoFiles: s.params.repoFiles, contextFiles: s.params.contextFiles,
  trackedFilePaths: s.params.trackedFilePaths, verificationScripts: s.params.verificationScripts,
  planSteps: planStepDescriptions(s.params.planArtifact.plan.steps), planSummary: s.params.planArtifact.plan.summary,
  planRisks: formatPlanRisks(s.params.planArtifact.plan.risks), planAction: s.params.planArtifact.plan.action,
  assumptionEvidence: s.params.assumptionEvidence,
  skillFragment: orUndefined(skillFragment), continuationSkillFragment: orUndefined(continuationSkillFragment),
  reminderSkillNames: resolveLoadedSkillNames(s.params, s.params.options), tddConfigured: s.params.tddConfigured,
  figmaContextSection: joinContextSections(
    s.params.figmaContextSection, formatUiDesignScreenshotPathsPromptSection(s.params.uiDesignScreenshotPaths ?? []),
  ),
  phases: s.params.planArtifact.plan.phases,
});

const buildSdkContinuationParams = (
  s: AgentSessionParams, finalResult: SDKResultMessage, taskBriefParams: BuildTaskBriefParams,
): ContinuationLoopParams => ({
  query: s.query, sdkOptions: s.sdkOptions, repoFiles: s.params.repoFiles, repoName: s.params.repoName,
  touchedFiles: s.touchedFiles, notApplicableFiles: s.notApplicableFiles, activityState: s.activityState,
  planStepCount: s.planStepCount,
  initialSessionId: finalResult.session_id,
  initialText: successResultText(finalResult),
  taskBriefParams, conventionsSection: s.params.conventionsSection,
});

const withQueryBounds = (
  query: SdkQueryFn, bounds: { abortController: AbortController; touch: () => void; restartClock: () => void },
): SdkQueryFn => opts => {
  bounds.restartClock();
  const session = query({ ...opts, options: { ...opts.options, abortController: bounds.abortController } });
  return Object.assign(withActivity(session, bounds.touch), { close: () => session.close() });
};

const executeAgentSession = async (s: AgentSessionParams, presenter: CliPresenter): Promise<SessionOutcome> => {
  const skillFragment = s.params.skillNames?.length
    ? await buildSkillPromptFragment(s.params.skillNames, ANTHROPIC_AGENT_LABEL, colors.cyan)
    : '';
  const continuationSkillFragment = await buildContinuationSkillFragment(s.params.allSkillNames, skillFragment);
  const taskBriefParams = buildAgentSessionTaskBriefParams(s, skillFragment, continuationSkillFragment);
  const finalResult = await runInitialSdkSession({
    query: s.query, sdkOptions: s.sdkOptions, resumeSessionId: s.params.options.resumeProviderSessionId,
    repoDir: s.repoDir, touchedFiles: s.touchedFiles, activityState: s.activityState, taskBriefParams,
    promptOverride: s.params.options.initialPromptOverride,
    onProviderSessionId: s.params.options.onProviderSessionId,
  }, presenter);
  logSdkCompletion(finalResult, presenter);
  collectResultPlanProblems(s.activityState, finalResult, s.planStepCount, presenter);
  return runSdkContinuationLoop(buildSdkContinuationParams(s, finalResult, taskBriefParams), presenter);
};

/**
 * Claude Agent SDK-backed implementer backend.
 * The SDK drives the edit loop directly with built-in Read / Write / Edit / Bash
 * tools while this adapter constrains the working directory, filesystem access,
 * and Bash verification commands.
 */
@Injectable()
export class AnthropicAgentAdapter implements ImplementerBackend {
  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter(),
  ) {}

  private resolveApiKey(): string {
    const apiKey = this.configService.get<string>('ai.anthropicApiKey');
    if (!apiKey) throw new ConfigurationError('Anthropic Agent SDK backend requires `ai.anthropicApiKey` to be configured.');
    return apiKey;
  }

  private buildActivityState(params: GenerateAndVerifyParams): ActivityState {
    return { verificationScripts: params.verificationScripts, verificationOutcomes: [], planProblems: [] };
  }

  private async prepareSession(params: GenerateAndVerifyParams, activityState: ActivityState) {
    const sdk = await loadAnthropicAgentSdk();
    const touchedFiles = new Set<string>();
    const resolved = await resolveSessionOptions({
      params, configService: this.configService, activityState,
      allowedCommands: buildAllowedCommands(params.verificationScripts),
      apiKey: this.resolveApiKey(), touchedFiles, sdk,
    }, this.presenter);
    return { ...resolved, query: sdk.query as SdkQueryFn, touchedFiles };
  }

  private async buildAndExecuteSession(
    params: GenerateAndVerifyParams,
  ): Promise<{ sessionId: string; activityState: ActivityState; model: string; lastText: string }> {
    const activityState = this.buildActivityState(params);
    const { model, repoDir, sdkOptions, query, touchedFiles } = await this.prepareSession(params, activityState);
    const { sessionId, lastText } = await raceChatTurnBounds({
      logLabel: ANTHROPIC_AGENT_LABEL,
      turnTimeouts: resolveStageTurnTimeouts(this.configService, 'implement'),
      run: ({ abortController, touch, restartClock }) => executeAgentSession({
        query: withQueryBounds(query, { abortController, touch, restartClock }),
        sdkOptions: sdkOptions as Record<string, unknown>,
        params, repoDir, touchedFiles, notApplicableFiles: new Set<string>(), activityState,
        planStepCount: params.planArtifact.plan.steps.length,
      }, this.presenter),
    });
    return { sessionId, activityState, model, lastText };
  }

  async generateAndVerify(
    params: GenerateAndVerifyParams,
  ): Promise<{
    sessionId?: string; verificationOutcomes: VerificationOutcome[]; modelsUsed?: string[];
    planProblems?: PlanProblem[]; finalMessage?: string;
  }> {
    const { sessionId, activityState, model, lastText } = await this.buildAndExecuteSession(params);
    const verificationOutcomes = resolveSkippedSteps(
      params.verificationScripts, activityState.verificationOutcomes ?? []
    );
    printVerificationReport(verificationOutcomes, this.presenter);
    return {
      sessionId, verificationOutcomes, modelsUsed: [model], planProblems: activityState.planProblems ?? [],
      ...buildFinalMessageField({ label: ANTHROPIC_AGENT_LABEL, text: lastText, presenter: this.presenter }),
    };
  }
}
