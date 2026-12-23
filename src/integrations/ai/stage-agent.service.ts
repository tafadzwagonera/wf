import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Agent, OpenAIProvider, Runner, setTracingExportApiKey, tool } from '@openai/agents';
import type { JsonSchemaDefinition } from '@openai/agents';
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { CliPresenter } from '../../common/presentation/cli-presenter.service';
import { formatStageTag } from '../../common/presentation/stage-tag';
import { colors } from '../../common/presentation/theme';
import dayjs from 'dayjs';
import {
  ANTHROPIC_AGENT_LABEL,
  formatProgressMessage as formatAnthropicProgressMessage,
} from './adapters/anthropic-agent.adapter';
import { isUnavailableModelError } from './adapters/ai-provider-error.classify';
import {
  createResponseIdReporter, extractUsageFromEvent, OPENAI_AGENT_LABEL,
  formatProgressMessage as formatOpenAiProgressMessage,
} from './adapters/openai-agent.adapter';
import { loadAnthropicAgentSdk } from './adapters/load-anthropic-agent-sdk';
import { loadAiContextConfig } from './adapters/load-ai-context-config';
import { discoverDirAgentConfigs } from './adapters/discover-dir-agent-configs';
import type { ResolutionHistory } from '../../common/types/agent.schema';
import type { DelegationMode } from '../../common/types/investigation.types';
import { buildCodeDelegatedReviewPrompt } from './code-delegation-prompt';
import { JSON_OUTPUT_RULES } from './json-output-rules';
import {
  buildPlanTestConventionsBlock,
  buildPlanVerificationBlock,
  buildReviewPrompt,
  buildUiDesignComplianceSystemPromptSection,
  deriveModelSource,
  formatFigmaPlanPromptSection,
  formatUiDesignScreenshotPathsPromptSection,
  headlessPipelineInstruction,
  planFileListingInstructions,
  planChangePrinciple,
  planStepPrinciples,
  planDelegationOutputCheck,
  planSubAgentGuidance,
  resolutionHistoryGuidance,
  resumedReviewDelegationReminder,
  reviewScopeRule,
  INVESTIGATOR_AGENT_NAME,
  investigatorLaunchSuffix,
  investigatorSubAgentInstructions,
  type InvestigatorLaunchBackend,
  buildPlanReferenceExample,
  buildQualityRetryFeedback,
} from './prompt-fragments';
import {
  CODEX_ROLE_KEY,
  renderClaudeCliAgents,
  renderClaudeSdkAgents,
  renderCodexRoleConfigArgs,
  renderCodexRoleToml,
  resolveInvestigatorModel,
} from './evidence-investigator';
import { codexTempFilePath } from './codex-temp-file-path';
import type { UiDesignScreenshot } from '../../common/types/ui-design-screenshot';
import { appendToLogFile } from '../../common/logger/log-file-writer';
import { DEFAULT_ANTHROPIC_MODEL, DEFAULT_OPENAI_MECHANICAL_MODEL } from '../../common/constant';
import { STALL_THRESHOLD } from './adapters/verification-report';
import {
  assertClaudeCliAvailable, buildClaudeStdinPrompt, buildCliArgs, CLI_INACTIVITY_TIMEOUT_MS,
  type ClaudeCliMessage, spawnCli,
} from './adapters/claude-cli-runner';
import {
  assertCodexCliAvailable,
  buildCodexCliArgs,
  type CodexCliMessage,
  spawnCodex,
} from './adapters/codex-cli-runner';
import type { WfBackendMode } from '../../config/public-config';
import { resolveDefaultStageBackend } from '../../config/stage-backend-defaults';
import type { CodeReview } from '../../common/types/review.schema';
import {
  normalizeFileEntries,
  parseJsonResponse,
  requireAiResponseContent,
  requireReviewResponseContent,
  ResolutionPlan,
  PlanModelOutput,
  sanitizeCodeReviewTrace,
  logRawReviewTrace,
} from './ai.service';
import type { AIRequest } from '../../common/types/ai.schema';
import { planModelOutputSchema } from '../../common/types/ai.schema';
import { estimatePlanComplexity } from '../../common/utils/estimate-plan-complexity';
import { coerceLegacyPlanShape } from '../../common/utils/plan-steps';
import {
  codeReviewModelOutputSchema,
  reviewApprovalResponseSchema,
  reviewResolutionDecisionSchema,
} from '../../common/types/review.schema';
import { generateTicketSchema } from '../../common/types/generate-ticket.schema';
import { AiProviderError, ConfigurationError, ExecutionError, isAiProviderErrorLike } from '../../common/utils/errors';
import { isStaleResumeError } from './stale-resume-error';
import { formatZodError, isZodErrorLike } from '../../common/utils/zod-error.util';
import type { TestInfraContext } from '../../common/types/detection.schema';
import type { WfAiProviderName } from '../../common/types/config.schema';
import { formatTestInfraPromptSection } from '../../common/utils/detect-test-infra';
import { CODE_REVIEW_POST_PROCESSOR, type CodeReviewPostProcessor } from './review-injection.tokens';
import {
  formatRepoConventionsPromptSection,
  type PackageManager,
  type RepoConventionsContext,
} from '../../common/utils/detect-repo-conventions';
import { isUiRelevantTicket } from '../../common/utils/detect-ui-relevance';
import {
  formatPlanCorrelationPromptSection,
  formatPriorPlansPromptSection,
  type PlanCorrelationResult,
  type PriorPlanContext,
} from '../../common/utils/detect-prior-plans';
import {
  type CrossRepoContext,
  formatCrossRepoPatternsPromptSection,
} from '../../common/utils/detect-cross-repo-patterns';
import {
  type ReuseCandidateContext,
  formatReuseCandidatesPromptSection,
} from '../../common/utils/detect-reuse-candidates';
import type { AgentStageName, ProviderSessionIdCallback, StageProgressCallback } from '../../common/types/agent.schema';
import { resolveProviderModel } from './adapters/shared-routing';
import { buildSkillPromptFragment, buildSkillReminder } from '../../skills';
import { estimateLlmCostUsd } from './llm-cost';
import { buildSanitisedJsonSchema, normalizeOpenAiJsonSchema, serializeOpenAiJsonSchema } from './schema/openai-json-schema';
import { truncateLogText, LOG_TEXT_MAX, LOG_AGENT_TEXT_MAX } from './log-text';

export { buildSanitisedJsonSchema } from './schema/openai-json-schema';

const execAsync = promisify(exec);
const MAX_BUFFER_IN_BYTES = 1024 * 1024 * 4;
const OPENAI_STAGE_MAX_TURNS = 16;
const OPENAI_CHAT_MAX_TURNS = 8;
const OPENAI_INVESTIGATOR_MAX_TURNS = 12;
const subAgentTaskToolName = 'Task' as const;
const anthropicStageTools = ['Read', 'Glob', 'Grep', 'Bash'] as const;
const subAgentTools = [subAgentTaskToolName, 'Agent'] as const;
const subAgentEligibleStages = new Set<AgentStageName>(['review', 'plan']);

export const isSubAgentEligible = (stage: AgentStageName, delegation?: DelegationMode): boolean =>
  delegation !== 'code' && subAgentEligibleStages.has(stage);
const allowedReadOnlyCommandPrefixes = [
  'pwd',
  'ls',
  'find ',
  'rg ',
  'sed -n ',
  'cat ',
  'wc -l ',
  'git status',
  'git diff',
];

const extractCliDiagnostic = (message: ClaudeCliMessage): string | undefined => {
  if (message.is_error) {
    return message.result ?? message.summary ?? JSON.stringify(message);
  }
  if (message.type === 'rate_limit_event') {
    const info = message.rate_limit_info as { status?: string } | undefined;
    if (info?.status && info.status !== 'allowed') {
      return `Rate limited (status: ${info.status})`;
    }
  }
  return undefined;
};

const CLI_STAGE_LABEL = 'claude-cli';
const CLI_STALL_THRESHOLD = STALL_THRESHOLD;
const CLI_REVIEW_EPILOGUE_TIMEOUT_MS = 30_000;
const cliEpiloguePrompt
  = 'Summarize the review for the developer: approval status, issue count by severity, '
    + 'and your top suggestions. Keep it brief and human-readable.';
const DEFAULT_CLI_WALL_CLOCK_TIMEOUT_MS = 30 * 60 * 1000;

const CODEX_STAGE_LABEL = 'codex-cli';

const cliRetryPrompt
  = String.raw`Your previous response did not include a usable result. Please output ONLY a valid JSON object matching the JSON schema provided in the original instructions. Do not include commentary or markdown — IMPORTANT: raw, minified JSON only (no unnecessary whitespace or newlines). JSON string values must not contain literal newline characters — use \n for line breaks within strings.`;

const MAX_CLI_SCHEMA_MISSES = 1;

type CliPassOutcome
  = { kind: 'completed'; content: string; sessionId?: string }
    | { kind: 'schema-retry'; content: string; issues: string }
    | { kind: 'no-result' };

const cliChatRetryPrompt
  = 'Your previous response did not include a usable result. Please respond with the requested content directly.';

type CliTimeoutSubtype = 'timeout' | 'inactivity_timeout';

const isCliTimeoutSubtype = (subtype: string | undefined): subtype is CliTimeoutSubtype =>
  subtype === 'timeout' || subtype === 'inactivity_timeout';

type CliPassResult = {
  subAgentDispatches: number;
  outstandingSubAgents: number;
  costUsd?: number;
  diagnostics: string[];
  hadContent: boolean;
  result: string;
  schemaExpected?: boolean;
  sessionId: string | undefined;
  source: 'structured_output' | 'result' | 'assistant_text' | undefined;
  stopReason: string | undefined;
  timeoutSubtype?: CliTimeoutSubtype;
};

type CliChatPassOpts = {
  allowEdits?: boolean;
  artifactDir?: string;
  turnTimeouts?: AIRequest['turnTimeouts'];
  initialSessionId?: string;
  jsonSchema?: string;
  model: string;
  repoDir?: string;
  responseValidator?: ResponseValidator;
  stage: AgentStageName;
  systemPrompt: string;
  userMessage: string;
};

type CliStagePassOpts = {
  delegation?: DelegationMode;
  onSubAgentDispatches?: SubAgentDispatchCallback;
  onOutstandingSubAgents?: SubAgentOutstandingCallback;
  forkSession?: boolean;
  jsonSchema?: string;
  model: string;
  onProgress?: StageProgressCallback;
  onProviderSessionId?: ProviderSessionIdCallback;
  passNumber?: number;
  prompt: string;
  repoDir?: string;
  readDirs?: string[];
  responseValidator?: ResponseValidator;
  resumeProviderSessionId?: string;
  screenshots?: UiDesignScreenshot[];
  sessionId?: string;
  stage: AgentStageName;
  systemPrompt: string;
};

const planSystemPrompt = `You are a software architect producing resolution plans. Prioritize correctness and minimal blast radius.
${headlessPipelineInstruction}
You may inspect repository files with read-only tools before answering.
Return your response as a JSON object matching the ResolutionPlan interface.`;

const reviewSystemPrompt = `You are a code reviewer. Assess quality, correctness, and security, and flag only what a maintainer would act on.
${headlessPipelineInstruction}
You may inspect repository files with read-only tools before answering.
${reviewScopeRule}
Return your response as a JSON object matching the CodeReview interface.`;

const generateSystemPrompt = `You are a Jira ticket author. Return a valid JSON object matching the provided output schema, and nothing else, because a parser reads your reply.
${headlessPipelineInstruction}
Do not inspect local repository files in this run.`;

const resolveExitStatus = (exitCode?: number): string => {
  if (exitCode == null) return 'status unknown';
  return exitCode === 0 ? 'completed' : `exit ${exitCode}`;
};

const formatCodexCommandCompletion = (item: { exit_code?: number | null; command?: string }): string =>
  `  [${CODEX_STAGE_LABEL}] Command ${resolveExitStatus(item.exit_code ?? undefined)}: ${truncateLogText(item.command ?? 'unknown', LOG_TEXT_MAX)}`;

const formatCodexCompletedItem = (message: CodexCliMessage): string | null => {
  if (message.item?.type === 'agent_message' && message.item.text) return `  [${CODEX_STAGE_LABEL}] Agent: ${truncateLogText(message.item.text, LOG_AGENT_TEXT_MAX)}`;
  if (message.item?.type === 'command_execution') return formatCodexCommandCompletion(message.item);
  return null;
};

const formatCodexProgressMessage = (message: CodexCliMessage): string | null => {
  if (message.type === 'thread.started' && message.thread_id) return `  [${CODEX_STAGE_LABEL}] Session started: ${message.thread_id}`;
  if (message.type === 'item.started' && message.item?.type === 'command_execution' && message.item.command) return `  [${CODEX_STAGE_LABEL}] Running: ${truncateLogText(message.item.command, LOG_TEXT_MAX)}`;
  if (message.type === 'item.completed') return formatCodexCompletedItem(message);
  if (message.type === 'turn.completed' && message.usage) return `  [${CODEX_STAGE_LABEL}] Turn complete (${message.usage.input_tokens} in / ${message.usage.output_tokens} out)`;
  return null;
};

const subAgentToolNames = new Set<string>([subAgentTaskToolName, 'Agent']);

type SubAgentBriefs = Map<string, string>;

const readSubAgentDescription = (input: Record<string, unknown>): string =>
  typeof input.description === 'string' && input.description.trim() !== '' ? input.description : 'sub-agent';

const summarizeAnthropicToolInput = (name: string, input: Record<string, unknown>): string | null => {
  if (name === 'Bash') return typeof input.command === 'string' ? input.command : null;
  if (subAgentToolNames.has(name)) return readSubAgentDescription(input);
  if (!['Read', 'Grep', 'Glob'].includes(name)) return Object.keys(input).length === 0 ? null : JSON.stringify(input);
  const pathLike = input.file_path ?? input.pattern;
  return typeof pathLike === 'string' ? pathLike : null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

type SubAgentDispatchCallback = (count: number) => void;

type SubAgentOutstandingCallback = (count: number) => void;

const createSubAgentTally = () => {
  let total: number | undefined;
  let outstanding: number | undefined;
  const record: SubAgentDispatchCallback = count => {
    total = (total ?? 0) + count;
  };
  const recordOutstanding: SubAgentOutstandingCallback = count => {
    outstanding = count;
  };
  return { record, recordOutstanding, total: () => total, outstanding: () => outstanding };
};

const tallyCounts = (tally: ReturnType<typeof createSubAgentTally>) => (
  { subAgentDispatches: tally.total(), outstandingSubAgents: tally.outstanding() }
);

type SubAgentCallbacks = Pick<StagePromptParams, 'onSubAgentDispatches' | 'onOutstandingSubAgents'>;

const pickSubAgentCallbacks = (
  { onSubAgentDispatches, onOutstandingSubAgents }: SubAgentCallbacks
): SubAgentCallbacks => ({ onSubAgentDispatches, onOutstandingSubAgents });

type ReviewCodeResult = {
  review: CodeReview; sessionId?: string; modelUsed?: string; subAgentDispatches?: number;
  outstandingSubAgents?: number;
};

const buildReviewCodeResult = (
  base: Pick<ReviewCodeResult, 'review' | 'sessionId' | 'modelUsed'>, tally: ReturnType<typeof createSubAgentTally>
): ReviewCodeResult => {
  const outstandingSubAgents = tally.outstanding();
  if (outstandingSubAgents) {
    appendToLogFile('WARN', `review.subagents.outstanding count=${outstandingSubAgents}`, 'stage-agent');
  }
  return { ...base, subAgentDispatches: tally.total(), outstandingSubAgents };
};

const isInvestigatorDispatch = (block: Record<string, unknown>): boolean =>
  block.type === 'tool_use' && typeof block.name === 'string' && subAgentToolNames.has(block.name)
  && isRecord(block.input) && block.input.subagent_type === INVESTIGATOR_AGENT_NAME;

const countSubAgentDispatches = (message: Record<string, unknown>): number => {
  if (message.type !== 'assistant' || message.parent_tool_use_id || !isRecord(message.message)) return 0;
  const content = message.message.content;
  if (!Array.isArray(content)) return 0;
  return content.filter(isRecord).filter(isInvestigatorDispatch).length;
};

const isCodexSpawnAgentCompletion = (message: CodexCliMessage): boolean =>
  message.type === 'item.completed' && message.item?.type === 'collab_tool_call'
  && message.item.tool === 'spawn_agent';

type ToolActivityContext = {
  label: string;
  untaggedProgress?: boolean;
  subAgentBriefs?: SubAgentBriefs;
  structuredOutputCalls?: Set<string>;
};

const resolveProgressLabel = (context: ToolActivityContext): string | null =>
  context.untaggedProgress ? null : context.label;

const SUB_AGENT_LOG_CONTEXT = 'sub-agent';
const SUB_AGENT_DISPATCH_LOG_CONTEXT = 'sub-agent-dispatch';
const TOOL_FAILURE_LOG_CONTEXT = 'tool-failure';
const STRUCTURED_OUTPUT_TOOL_NAME = 'StructuredOutput';
const STRUCTURED_OUTPUT_LOG_CONTEXT = 'structured-output';

const logSubAgentBrief = (
  block: { id: string; name: string; input: Record<string, unknown> }, context: ToolActivityContext
): void => {
  if (!context.subAgentBriefs || !subAgentToolNames.has(block.name) || typeof block.input.prompt !== 'string') return;
  const description = readSubAgentDescription(block.input);
  context.subAgentBriefs.set(block.id, description);
  appendToLogFile(
    'INFO', `  [${context.label}] Sub-agent brief (${description}):\n${block.input.prompt}`, SUB_AGENT_LOG_CONTEXT
  );
  const runInBackground = typeof block.input.run_in_background === 'boolean' ? block.input.run_in_background : 'unset';
  appendToLogFile(
    'INFO', `  [${context.label}] Sub-agent dispatch (${description}) runInBackground=${runInBackground}`,
    SUB_AGENT_DISPATCH_LOG_CONTEXT
  );
};

type OpenAiFunctionCall = { id: string; name: string; input: Record<string, unknown> };

const readOpenAiFunctionCall = (event: unknown): OpenAiFunctionCall | null => {
  const item = isRecord(event) && isRecord(event.item) ? event.item : undefined;
  const rawItem = item && isRecord(item.rawItem) ? item.rawItem : undefined;
  if (item?.type !== 'tool_call_item' || typeof rawItem?.callId !== 'string' || typeof rawItem.name !== 'string') {
    return null;
  }
  const input = typeof rawItem.arguments === 'string' ? parseJsonRecord(rawItem.arguments) : undefined;
  return { id: rawItem.callId, name: rawItem.name, input: input ?? {} };
};

const readOpenAiFunctionResult = (event: unknown): { id: string; text: string } | null => {
  const item = isRecord(event) && isRecord(event.item) ? event.item : undefined;
  const rawItem = item && isRecord(item.rawItem) ? item.rawItem : undefined;
  if (item?.type !== 'tool_call_output_item' || typeof rawItem?.callId !== 'string') return null;
  const text = typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
  return { id: rawItem.callId, text };
};

const logOpenAiSubAgentActivity = (event: unknown, context: ToolActivityContext): void => {
  const call = readOpenAiFunctionCall(event);
  if (call) return logSubAgentBrief(call, context);
  const result = readOpenAiFunctionResult(event);
  if (result) logSubAgentReport(result.id, result.text, context);
};

const countOpenAiCompletedDispatches = (event: unknown, subAgentBriefs: Map<string, string>): number => {
  const result = readOpenAiFunctionResult(event);
  return result && subAgentBriefs.has(result.id) ? 1 : 0;
};

const createOpenAiStreamProgress = (): OpenAiStreamProgress => ({
  counts: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
  toolActivity: { label: OPENAI_AGENT_LABEL, subAgentBriefs: new Map() },
  subAgentDispatches: 0,
});

const formatAnthropicToolUseBlock = (block: Record<string, unknown>, context: ToolActivityContext): string[] => {
  if (block.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') return [];
  if (!isRecord(block.input)) return [];
  const summary = summarizeAnthropicToolInput(block.name, block.input);
  if (summary === null) return [];
  return [`  ${formatStageTag(resolveProgressLabel(context))}Running: ${block.name}(${truncateLogText(summary, LOG_TEXT_MAX)})`];
};

const formatAnthropicToolUseBlocks = (blocks: Record<string, unknown>[], context: ToolActivityContext): string[] =>
  blocks.flatMap(block => formatAnthropicToolUseBlock(block, context));

const readToolResultText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(isRecord)
    .map(part => (typeof part.text === 'string' ? part.text : ''))
    .join(' ');
};

const BACKGROUND_LAUNCH_ACK_PREFIX = 'Async agent launched successfully';

const logSubAgentReport = (toolUseId: string, text: string, context: ToolActivityContext): void => {
  const description = context.subAgentBriefs?.get(toolUseId);
  if (description === undefined) return;
  if (text.startsWith(BACKGROUND_LAUNCH_ACK_PREFIX)) {
    appendToLogFile(
      'INFO', `  [${context.label}] Sub-agent launch ack (${description}): ${text}`, SUB_AGENT_DISPATCH_LOG_CONTEXT
    );
    return;
  }
  context.subAgentBriefs?.delete(toolUseId);
  appendToLogFile('INFO', `  [${context.label}] Sub-agent report (${description}):\n${text}`, SUB_AGENT_LOG_CONTEXT);
};

const parseJsonRecord = (line: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const readAssistantText = (entry: Record<string, unknown>): string => {
  if (entry.type !== 'assistant' || !isRecord(entry.message)) return '';
  if (entry.message.stop_reason === 'tool_use') return '';
  const content = entry.message.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(isRecord)
    .map(block => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(text => text !== '')
    .join('\n');
};

const readLastAssistantText = (transcript: string): string => {
  const texts = transcript
    .split('\n')
    .map(parseJsonRecord)
    .filter((entry): entry is Record<string, unknown> => entry !== undefined)
    .map(readAssistantText)
    .filter(text => text.trim() !== '');
  return texts.at(-1)?.trim() ?? '';
};

const readBackgroundReport = (outputFile: unknown, summary: unknown): string => {
  const fallback = typeof summary === 'string' ? summary.trim() : '';
  if (typeof outputFile !== 'string') return fallback;
  try {
    const report = readLastAssistantText(readFileSync(outputFile, 'utf8'));
    if (report !== '') return report;
    return fallback === '' ? '' : `${fallback}\n(transcript not yet flushed: ${outputFile})`;
  } catch {
    return fallback;
  }
};

const logSubAgentNotification = (message: Record<string, unknown>, context: ToolActivityContext): void => {
  if (message.type !== 'system' || message.subtype !== 'task_notification') return;
  if (typeof message.tool_use_id !== 'string') return;
  const description = context.subAgentBriefs?.get(message.tool_use_id);
  if (description === undefined) return;
  context.subAgentBriefs?.delete(message.tool_use_id);
  const report = readBackgroundReport(message.output_file, message.summary);
  if (report === '') return;
  appendToLogFile('INFO', `  [${context.label}] Sub-agent report (${description}):\n${report}`, SUB_AGENT_LOG_CONTEXT);
};

const formatAnthropicToolResultBlock = (block: Record<string, unknown>, context: ToolActivityContext): string[] => {
  if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') return [];
  if (block.is_error !== true) return [];
  const text = readToolResultText(block.content).trim();
  if (text === '') return [];
  return [`  ${formatStageTag(resolveProgressLabel(context))}Tool failed: ${truncateLogText(text, LOG_TEXT_MAX)}`];
};

const formatAnthropicToolResultBlocks = (blocks: Record<string, unknown>[], context: ToolActivityContext): string[] =>
  blocks.flatMap(block => formatAnthropicToolResultBlock(block, context));

const logAnthropicSubAgentBrief = (block: Record<string, unknown>, context: ToolActivityContext): void => {
  if (block.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') return;
  if (isRecord(block.input)) logSubAgentBrief({ id: block.id, name: block.name, input: block.input }, context);
};

const clearUnreportedSubAgentBrief = (toolUseId: string, context: ToolActivityContext): void => {
  const description = context.subAgentBriefs?.get(toolUseId);
  if (description === undefined) return;
  context.subAgentBriefs?.delete(toolUseId);
  appendToLogFile('INFO', `  [${context.label}] Sub-agent ended without a report (${description})`, SUB_AGENT_LOG_CONTEXT);
};

const logAnthropicSubAgentReport = (block: Record<string, unknown>, context: ToolActivityContext): void => {
  if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') return;
  const text = readToolResultText(block.content).trim();
  if (block.is_error === true || text === '') {
    clearUnreportedSubAgentBrief(block.tool_use_id, context);
    return;
  }
  logSubAgentReport(block.tool_use_id, text, context);
};

const logAnthropicToolFailure = (block: Record<string, unknown>, context: ToolActivityContext): void => {
  if (block.type !== 'tool_result' || block.is_error !== true) return;
  const text = readToolResultText(block.content).trim();
  if (text !== '') appendToLogFile('WARN', `  [${context.label}] Tool failed: ${text}`, TOOL_FAILURE_LOG_CONTEXT);
};

const logAnthropicStructuredOutputCall = (
  message: Record<string, unknown>, block: Record<string, unknown>, context: ToolActivityContext
): void => {
  if (block.type !== 'tool_use' || block.name !== STRUCTURED_OUTPUT_TOOL_NAME || typeof block.id !== 'string') return;
  context.structuredOutputCalls?.add(block.id);
  const parent = typeof message.parent_tool_use_id === 'string' ? message.parent_tool_use_id : 'main';
  const inputChars = JSON.stringify(block.input ?? {}).length;
  appendToLogFile(
    'INFO', `  [${context.label}] StructuredOutput call parent=${parent} inputChars=${inputChars}`,
    STRUCTURED_OUTPUT_LOG_CONTEXT
  );
};

const logAnthropicStructuredOutputResult = (block: Record<string, unknown>, context: ToolActivityContext): void => {
  if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') return;
  if (!context.structuredOutputCalls?.delete(block.tool_use_id)) return;
  appendToLogFile(
    'INFO', `  [${context.label}] StructuredOutput result: ${readToolResultText(block.content).trim()}`,
    STRUCTURED_OUTPUT_LOG_CONTEXT
  );
};

const logAnthropicSubAgentActivity = (message: Record<string, unknown>, context: ToolActivityContext): void => {
  const content = isRecord(message.message) ? message.message.content : undefined;
  if (!Array.isArray(content)) return;
  const blocks = content.filter(isRecord);
  for (const block of blocks) logAnthropicSubAgentBrief(block, context);
  for (const block of blocks) logAnthropicSubAgentReport(block, context);
  for (const block of blocks) logAnthropicToolFailure(block, context);
  for (const block of blocks) logAnthropicStructuredOutputCall(message, block, context);
  for (const block of blocks) logAnthropicStructuredOutputResult(block, context);
};

const formatAnthropicToolActivity = (message: Record<string, unknown>, context: ToolActivityContext): string[] => {
  const content = isRecord(message.message) ? message.message.content : undefined;
  if (!Array.isArray(content)) return [];
  const blocks = content.filter(isRecord);
  return [...formatAnthropicToolUseBlocks(blocks, context), ...formatAnthropicToolResultBlocks(blocks, context)];
};

const extractTextBlockContent = (block: unknown): string => {
  if (typeof block !== 'object' || block === null) return '';
  const record = block as Record<string, unknown>;
  return record.type === 'text' && typeof record.text === 'string' ? record.text : '';
};

const extractAssistantText = (message: ClaudeCliMessage): string | undefined => {
  if (message.type !== 'assistant') return undefined;
  const content = (message as Record<string, unknown>).message;
  if (!content || typeof content !== 'object' || !('content' in content)) return undefined;
  const blocks = (content as { content: unknown[] }).content;
  if (!Array.isArray(blocks)) return undefined;
  const turnText = blocks.map(extractTextBlockContent).join('');
  return turnText || undefined;
};

export type { StageProgressCallback, AgentStageName } from '../../common/types/agent.schema';

export type AgentChatSession = {
  agent?: unknown;
  backend?: 'agent' | 'cli';
  provider: 'anthropic' | 'openai';
  runState?: unknown;
  runner?: unknown;
  sessionId?: string;
};

type OpenAiStageContext = {
  repoDir: string;
};

type OpenAiStreamEventInput = {
  event: unknown;
  onProgress: StageProgressCallback | undefined;
  progress: OpenAiStreamProgress;
};

type OpenAiStreamProgress = {
  counts: { inputTokens: number; outputTokens: number; cachedInputTokens: number };
  toolActivity: { label: string; subAgentBriefs: Map<string, string> };
  subAgentDispatches: number;
};

type ReviewCodeOpts = {
  forkSession?: boolean; figmaContextSection?: string; screenshots?: UiDesignScreenshot[];
  contextRepoDirs?: string[];
  onProviderSessionId?: ProviderSessionIdCallback;
  deferEpilogue?: boolean;
  delegation?: DelegationMode;
  investigationReports?: string;
};

type ReviewEpilogueRequest = {
  sessionId?: string; repoDir?: string; priorStageSummary?: string; screenshots?: UiDesignScreenshot[];
};

type StagePromptParams = {
  delegation?: DelegationMode;
  onSubAgentDispatches?: SubAgentDispatchCallback;
  onOutstandingSubAgents?: SubAgentOutstandingCallback;
  backendOverride?: WfBackendMode;
  providerOverride?: 'anthropic' | 'openai';
  structuredOutput?: AIRequest['structuredOutput'];
  jsonSchema?: string;
  forkSession?: boolean;
  modelOverride?: string;
  onProgress?: StageProgressCallback;
  onProviderSessionId?: ProviderSessionIdCallback;
  priorStageSummary?: string;
  prompt: string;
  readDirs?: string[];
  repoDir?: string;
  responseValidator?: ResponseValidator;
  resumeProviderSessionId?: string;
  screenshots?: UiDesignScreenshot[];
  stage: AgentStageName;
  systemPrompt: string;
};

type StageGeneratePlanParams = GeneratePlanParams & {
  delegation?: DelegationMode;
  investigationReports?: string;
  onProgress?: StageProgressCallback;
  onProviderSessionId?: ProviderSessionIdCallback;
  priorStageSummary?: string;
  resumeProviderSessionId?: string;
};

type StageGeneratePlanResult = {
  plan: ResolutionPlan; sessionId?: string; modelUsed?: string; subAgentDispatches?: number;
  outstandingSubAgents?: number;
};

type ChatTurnParams = {
  delegation?: DelegationMode;
  allowEdits?: boolean;
  artifactDir?: string;
  turnTimeouts?: AIRequest['turnTimeouts'];
  structuredOutput?: AIRequest['structuredOutput'];
  jsonSchema?: string;
  modelOverride?: string;
  providerOverride?: 'anthropic' | 'openai';
  backendOverride?: WfBackendMode;
  repoDir?: string;
  responseValidator?: ResponseValidator;
  session?: AgentChatSession;
  stage: AgentStageName;
  systemPrompt: string;
  userMessage: string;
};

type OpenAiStageAgentOptions = {
  delegation?: DelegationMode;
  stage: AgentStageName;
  systemPrompt: string;
  repoDir?: string;
  priorStageSummary?: string;
  apiKey: string;
  jsonSchema?: string;
  model?: string;
  structuredOutput?: AIRequest['structuredOutput'];
};

const pickOpenAiStageAgentOptions = (
  params: Omit<OpenAiStageAgentOptions, 'apiKey'>
): Omit<OpenAiStageAgentOptions, 'apiKey'> => ({
  stage: params.stage, systemPrompt: params.systemPrompt, repoDir: params.repoDir,
  priorStageSummary: params.priorStageSummary, jsonSchema: params.jsonSchema,
  structuredOutput: params.structuredOutput, delegation: params.delegation,
});

type AgentChatTurnResult = { content: string; costUsd?: number; session: AgentChatSession };
type StagePromptResult = { content: string; sessionId?: string; modelUsed?: string };

type ResponseValidator = {
  label: string;
  parse: (value: unknown) => unknown;
};

const resolveStagePromptRepoExample = (repositories?: string[]): string => {
  const firstRepository = repositories?.find(repository => typeof repository === 'string' && repository.trim());
  return firstRepository?.trim() || 'current-repo';
};

const isReadOnlyCommand = (command: string): boolean =>
  allowedReadOnlyCommandPrefixes.some(prefix => command === prefix || command.startsWith(prefix));

type GeneratePlanParams = {
  action: 'fix' | 'feature' | 'investigate';
  affectedRepositories?: string[];
  contextRepoDirs?: string[];
  conventions?: RepoConventionsContext;
  crossRepoPatterns?: CrossRepoContext;
  figmaLinks?: string[];
  issueContent: string;
  planCorrelation?: PlanCorrelationResult;
  planQualityFeedback?: string[];
  priorPlans?: PriorPlanContext;
  reuseCandidates?: ReuseCandidateContext;
  skillNames?: string[];
  loadedSkillNames?: string[];
  testInfra?: TestInfraContext;
  ticketKey?: string;
  uiDesignScreenshots?: string[];
  resolutionHistory?: ResolutionHistory;
};

const planScreenshotMediaTypes: Record<string, UiDesignScreenshot['mediaType']> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.svg': 'image/svg+xml',
};

const toPlanScreenshots = (paths: string[] | undefined): UiDesignScreenshot[] =>
  (paths ?? []).map(screenshotPath => ({
    path: screenshotPath,
    mediaType: planScreenshotMediaTypes[path.extname(screenshotPath).toLowerCase()] ?? 'image/png',
    base64: '',
  }));

const buildPlanDiscoveryBlock = (params: GeneratePlanParams): string => {
  const repoName = params.affectedRepositories?.[0] ?? 'repo';
  const isUiRelevant = Boolean(params.figmaLinks?.length) || isUiRelevantTicket(params.issueContent);
  const parts = [
    params.conventions ? formatRepoConventionsPromptSection(params.conventions, repoName, { includeDesignSystem: isUiRelevant }) : '',
    params.crossRepoPatterns ? formatCrossRepoPatternsPromptSection(params.crossRepoPatterns) : '',
    params.planCorrelation ? formatPlanCorrelationPromptSection(params.planCorrelation) : '',
    params.priorPlans ? formatPriorPlansPromptSection(params.priorPlans) : '',
    params.reuseCandidates ? formatReuseCandidatesPromptSection(params.reuseCandidates) : '',
    formatFigmaPlanPromptSection(params.figmaLinks, Boolean(params.conventions?.designSystem)),
  ].filter(Boolean);
  return parts.length > 0 ? `\n${parts.join('\n\n')}\n` : '';
};

const buildRetryFeedbackBlock = (feedback?: string[]): string => buildQualityRetryFeedback(feedback ?? []);

const resolvePlanBackendMeta = (key: string | undefined): { backend: string | null; color: (s: string) => string } => {
  if (key === 'cli') return { backend: null, color: colors.gray };
  return { backend: 'anthropic-agent', color: colors.cyan };
};

const buildStageReviewPrompt = ({ diff, guidelines, opts }: {
  diff: string; guidelines: string[]; opts?: ReviewCodeOpts;
}): string => opts?.delegation === 'code'
  ? buildCodeDelegatedReviewPrompt({
      diff, guidelines, figmaContextSection: opts.figmaContextSection,
      investigationReports: opts.investigationReports ?? '',
    })
  : buildReviewPrompt({ diff, guidelines, figmaContextSection: opts?.figmaContextSection });

const pickPlanDelegation = (
  params: Pick<StageGeneratePlanParams, 'delegation' | 'investigationReports'>,
): Pick<PlanPromptBodyOpts, 'delegation' | 'investigationReports'> => ({
  delegation: params.delegation, investigationReports: params.investigationReports,
});

const resolvePlanPromptOpts = (
  params: StageGeneratePlanParams, backend: string | null, color: (s: string) => string,
): PlanPromptBodyOpts => {
  const packageManager: PackageManager = params.conventions?.packageManager ?? 'npm';
  return {
    action: params.action, issueContent: params.issueContent, ticketKey: params.ticketKey,
    affectedRepositories: params.affectedRepositories, resolutionHistory: params.resolutionHistory,
    repoExample: resolveStagePromptRepoExample(params.affectedRepositories), ...pickPlanDelegation(params),
    retryFeedbackBlock: buildRetryFeedbackBlock(params.planQualityFeedback),
    discoveryBlock: buildPlanDiscoveryBlock(params),
    testInfraSection: params.testInfra ? formatTestInfraPromptSection(params.testInfra, packageManager) : '',
    hasNodeInfra: params.testInfra?.ecosystems.some(e => e.ecosystem === 'node') ?? false,
    skillNames: params.skillNames, loadedSkillNames: params.loadedSkillNames, packageManager, backend, color,
  };
};

const buildStagePlanPrompt = async (
  params: StageGeneratePlanParams, configService: ConfigService,
): Promise<string> => {
  const { backend, color } = resolvePlanBackendMeta(configService.get<string>('stages.plan.backend'));
  return buildPlanPromptBody(resolvePlanPromptOpts(params, backend, color));
};

type PlanPromptBodyOpts = {
  delegation?: DelegationMode;
  investigationReports?: string;
  action: string;
  affectedRepositories?: string[];
  backend: string | null;
  color: (s: string) => string;
  discoveryBlock: string;
  hasNodeInfra: boolean;
  issueContent: string;
  packageManager: PackageManager;
  repoExample: string;
  retryFeedbackBlock: string;
  skillNames?: string[];
  loadedSkillNames?: string[];
  testInfraSection: string;
  ticketKey?: string;
  resolutionHistory?: ResolutionHistory;
};

const buildPlanPromptPreamble = (opts: PlanPromptBodyOpts): string => `
Action: ${opts.action}
Issue Content:
${opts.issueContent}

Context:
${JSON.stringify({ ticketKey: opts.ticketKey, summary: opts.ticketKey, affectedRepositories: opts.affectedRepositories }, null, 2)}
${opts.retryFeedbackBlock}${opts.discoveryBlock}
Create a detailed resolution plan with:
1. A brief summary of the issue and proposed solution
2. Specific, actionable steps to ${opts.action} the issue — when the issue includes code examples, embed relevant snippets inline (e.g., "Replace \`oldFunction()\` with \`newFunction()\` in src/utils.ts")
${planStepPrinciples}
${planFileListingInstructions}`;

const buildPlanOutputSection = (opts: PlanPromptBodyOpts): string => `${opts.delegation === 'code' ? '' : planDelegationOutputCheck}

Return ONLY a valid JSON object. Reference:
${buildPlanReferenceExample(opts.action, opts.repoExample, opts.packageManager)}

When an optional field has no value, omit it from the JSON entirely. Do not use null.

${JSON_OUTPUT_RULES}`;

const buildPlanSkillFragment = async (opts: PlanPromptBodyOpts): Promise<string> => opts.skillNames?.length
  ? await buildSkillPromptFragment(opts.skillNames, opts.backend, opts.color)
  : '';

const buildPlanDelegationBlocks = (opts: PlanPromptBodyOpts): string[] => {
  const isCode = opts.delegation === 'code';
  return [
    ...(isCode ? [] : [planSubAgentGuidance]),
    resolutionHistoryGuidance(opts.resolutionHistory, { hasSubAgentTool: !isCode }),
    ...(isCode && opts.investigationReports ? [opts.investigationReports] : []),
  ];
};

const buildPlanPromptBody = async (opts: PlanPromptBodyOpts): Promise<string> => {
  const skillFragment = await buildPlanSkillFragment(opts);
  return [
    buildPlanPromptPreamble(opts),
    opts.testInfraSection,
    buildPlanTestConventionsBlock(!!opts.testInfraSection),
    planChangePrinciple,
    buildPlanVerificationBlock(opts.hasNodeInfra),
    ...buildPlanDelegationBlocks(opts),
    buildPlanOutputSection(opts),
    skillFragment,
    buildSkillReminder(opts.loadedSkillNames),
  ].join('\n');
};

const anthropicReadOnlyToolGuard = async (
  toolName: string,
  input: Record<string, unknown>
): Promise<{ behavior: 'allow' } | { behavior: 'deny'; message: string; interrupt: boolean }> => {
  if (toolName !== 'Bash') return { behavior: 'allow' };
  const command = typeof input['command'] === 'string' ? input['command'].trim() : '';
  if (!command || !isReadOnlyCommand(command)) {
    return { behavior: 'deny', message: 'Only read-only repository inspection commands are allowed in this agent path.', interrupt: true };
  }
  return { behavior: 'allow' };
};

const NO_INSPECT_CLAUSE = 'Do not inspect local repository files in this run.';
const resolveEffectiveSystemPrompt = (systemPrompt: string, repoDir?: string): string =>
  repoDir || systemPrompt.includes(NO_INSPECT_CLAUSE)
    ? systemPrompt
    : `${systemPrompt}\n${NO_INSPECT_CLAUSE}`;

type AnthropicEditGrant = { allowEdits?: boolean; artifactDir?: string; repoDir?: string; readDirs?: string[] };

const resolveAnthropicEditRoots = (opts: AnthropicEditGrant): string[] =>
  opts.allowEdits && opts.repoDir ? [opts.repoDir, ...(opts.artifactDir ? [opts.artifactDir] : [])] : [];

const buildAnthropicSandboxConfig = (opts: AnthropicEditGrant) => {
  const editRoots = resolveAnthropicEditRoots(opts);
  const readOnlyRoots = opts.repoDir ? [opts.repoDir] : [];
  return {
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: true,
    enabled: true,
    failIfUnavailable: true,
    filesystem: {
      allowRead: [...(editRoots.length ? editRoots : readOnlyRoots), ...(opts.readDirs ?? [])],
      allowWrite: editRoots,
    },
  };
};

const buildPriorStagePreamble = (priorStageSummary?: string): string => {
  if (!priorStageSummary) return '';
  return `<prior-stage-context>\n${priorStageSummary}\n</prior-stage-context>\n\nNote: The above is background context from a previous workflow stage.\nYour current stage's instructions take precedence over any conflicting details above.`;
};

type AnthropicStageOpts = {
  readDirs?: string[];
  allowEdits?: boolean;
  allowSubAgents?: boolean;
  anthropicContext: string;
  artifactDir?: string;
  apiKey: string;
  model: string;
  priorStageSummary?: string;
  prompt: string;
  repoDir?: string;
  resumeProviderSessionId?: string;
  systemPrompt: string;
  jsonSchema?: string;
  structuredOutput?: AIRequest['structuredOutput'];
  abortController?: AbortController;
};

const resolveAnthropicStageToolset = (opts: AnthropicStageOpts, canEdit: boolean): string[] => {
  if (!opts.repoDir) return [];
  const baseTools = [...anthropicStageTools, ...(opts.allowSubAgents ? subAgentTools : [])];
  return canEdit ? [...baseTools, 'Edit', 'Write'] : baseTools;
};

export const buildAnthropicBaseOptions = (opts: AnthropicStageOpts, systemAppend: string) => {
  const canEdit = Boolean(opts.allowEdits && opts.repoDir);
  const tools = resolveAnthropicStageToolset(opts, canEdit);
  return {
    ...(canEdit ? {} : { canUseTool: anthropicReadOnlyToolGuard }),
    ...(opts.allowSubAgents ? { agents: renderClaudeSdkAgents() } : {}),
    ...(opts.abortController ? { abortController: opts.abortController } : {}),
    cwd: opts.repoDir ?? process.cwd(), model: opts.model, tools, allowedTools: tools,
    env: { ...process.env, ANTHROPIC_API_KEY: opts.apiKey },
    permissionMode: 'acceptEdits' as const,
    sandbox: buildAnthropicSandboxConfig(opts),
    systemPrompt: { type: 'preset' as const, preset: 'claude_code' as const, append: systemAppend },
    ...buildAgentOutputFormat(opts),
  };
};

const buildAgentOutputFormat = (opts: Pick<AnthropicStageOpts, 'structuredOutput' | 'jsonSchema'>) => {
  if (opts.structuredOutput) return {
    outputFormat: {
      type: 'json_schema' as const, name: opts.structuredOutput.name,
      schema: opts.structuredOutput.schema, strict: true,
    },
  };
  return opts.jsonSchema ? { outputFormat: { type: 'json_schema' as const, schema: JSON.parse(opts.jsonSchema) } } : {};
};

const buildOpenAiStructuredSettings = (structuredOutput: AIRequest['structuredOutput']) => {
  if (!structuredOutput) return {};
  const schema = normalizeOpenAiJsonSchema(structuredOutput.schema);
  if (!schema) throw new AiProviderError(`Structured output schema for '${structuredOutput.name}' cannot be normalized — schema root must be a JSON Schema object.`, { name: structuredOutput.name }, false, 'config');
  const outputType = {
    type: 'json_schema' as const, name: structuredOutput.name, strict: true as const,
    schema: schema as JsonSchemaDefinition['schema'],
  } satisfies JsonSchemaDefinition;
  return { outputType: outputType as unknown as 'text' };
};

const loadOpenAiInstructions = async (opts: OpenAiStageAgentOptions): Promise<string> => {
  const context = await loadAiContextConfig(path.join(os.homedir(), '.openai', 'AGENTS.md'), 'AGENTS.md', 'openai', true);
  return [context, buildOpenAiSystemPrompt(opts.systemPrompt, opts.priorStageSummary, opts.repoDir)].filter(Boolean).join('\n\n');
};

const buildAnthropicStageQueryOptions = (opts: AnthropicStageOpts) => {
  const effectiveSystemPrompt = resolveEffectiveSystemPrompt(opts.systemPrompt, opts.repoDir);
  const systemAppend = [buildPriorStagePreamble(opts.priorStageSummary), opts.anthropicContext, effectiveSystemPrompt].filter(Boolean).join('\n\n');
  const resumeOption = opts.resumeProviderSessionId ? { resume: opts.resumeProviderSessionId } : {};
  return { ...buildAnthropicBaseOptions(opts, systemAppend), ...resumeOption };
};

const buildAnthropicStageOptions = (opts: AnthropicStageOpts) => ({
  prompt: opts.prompt,
  options: buildAnthropicStageQueryOptions(opts),
});

const serializeOpenAiFinalOutput = (output: unknown): string => {
  if (typeof output === 'string') return output.trim();
  if (output == null) return '';
  return JSON.stringify(output);
};

type OpenAiStageRunOptions = {
  model?: string; signal?: AbortSignal; onEvent?: () => void;
  previousResponseId?: string; onProviderSessionId?: ProviderSessionIdCallback;
} & SubAgentCallbacks;

const buildOpenAiStageRunOptions = (params: StagePromptParams, model: string): OpenAiStageRunOptions => ({
  model, previousResponseId: params.resumeProviderSessionId,
  onProviderSessionId: params.onProviderSessionId, ...pickSubAgentCallbacks(params),
});

const buildOpenAiEventTap = (run?: OpenAiStageRunOptions) => {
  const reportResponseId = createResponseIdReporter(run?.onProviderSessionId);
  return (event: unknown): void => {
    run?.onEvent?.();
    reportResponseId(event);
  };
};

type OpenAiStageStart = {
  agent: Agent<OpenAiStageContext>; runner: Runner; context: OpenAiStageContext; input: string; maxTurns: number;
};

const startOpenAiStageStream = (stage: OpenAiStageStart, run?: OpenAiStageRunOptions) => {
  const { signal, previousResponseId } = run ?? {};
  return stage.runner.run(stage.agent, stage.input, {
    stream: true, context: stage.context, maxTurns: stage.maxTurns,
    ...(signal && { signal }), ...(previousResponseId && { previousResponseId }),
  });
};

const finalizeCodexResult = (
  result: string, sessionId: string | undefined, presenter: CliPresenter,
): { content: string; sessionId?: string } => {
  if (!result) {
    presenter.agentLine(CODEX_STAGE_LABEL, 'No result message received from Codex CLI', 'warning');
    if (sessionId) presenter.agentLine(CODEX_STAGE_LABEL, `Provider session: ${sessionId}`, 'warning');
    throw new AiProviderError('Codex CLI finished without returning a result.', null, true, 'stall');
  }
  presenter.agentLine(CODEX_STAGE_LABEL, 'Result extracted via agent_message (pass 1)', 'accent');
  if (sessionId) presenter.agentLine(CODEX_STAGE_LABEL, `Provider session: ${sessionId}`, 'muted');
  return { content: result.trim(), sessionId };
};

type CodexStageResultState = {
  agentMessageCount: number;
  inputTokens: number;
  outputTokens: number;
  result: string;
  sessionId?: string;
  spawnedAgentThreads: string[][];
  stopReason?: string;
};

const extractCodexStopReason = (message: CodexCliMessage): string | undefined => {
  const stopReason = message['stop_reason'];
  return typeof stopReason === 'string' ? stopReason : undefined;
};

const extractCodexErrorField = (error: unknown): string | undefined => {
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (!error || typeof error !== 'object') return undefined;
  const details = error as Record<string, unknown>;
  if (typeof details.message === 'string' && details.message.trim()) return details.message.trim();
  return JSON.stringify(details);
};

const extractCodexMessageError = (message: CodexCliMessage): string | undefined => {
  const hasErrorField = message['error'] !== undefined;
  const hasFailedStatus = message['status'] === 'failed';
  if (!message.is_error && message.type !== 'error' && message.type !== 'turn.failed' && !hasErrorField && !hasFailedStatus) {
    return undefined;
  }
  if (typeof message.result === 'string' && message.result.trim()) return message.result.trim();
  if (typeof message.summary === 'string' && message.summary.trim()) return message.summary.trim();
  if (typeof message.message === 'string' && message.message.trim()) return message.message.trim();
  const errorDetail = extractCodexErrorField(message['error']);
  if (errorDetail) return errorDetail;
  const subtypeSuffix = message.subtype ? ` (${message.subtype})` : '';
  return `Codex CLI returned ${message.type}${subtypeSuffix}.`;
};

const throwCodexMessageError = (message: CodexCliMessage, stage: AgentStageName): never => {
  const detail = extractCodexMessageError(message) ?? 'unknown error';
  const isSchemaConfigurationError = /invalid_json_schema|text\.format\.schema/i.test(detail);
  let category: 'api' | 'stall' | 'config' = 'api';
  const stallSubtypes = ['timeout', 'inactivity_timeout', 'no_progress'];
  if (stallSubtypes.includes(message.subtype ?? '')) category = 'stall';
  else if (isSchemaConfigurationError) category = 'config';
  throw new AiProviderError(`Codex CLI returned an error: ${detail}`, {
    stage, subtype: message.subtype, response: message,
  }, true, category);
};

const updateCodexAgentMessageState = (state: CodexStageResultState, message: CodexCliMessage): void => {
  if (message.type !== 'item.completed') return;
  if (message.item?.type !== 'agent_message' || !message.item.text) return;
  state.agentMessageCount++;
  state.result = message.item.text;
};

const accumulateCodexTokenUsage = (state: CodexStageResultState, message: CodexCliMessage): void => {
  if (!message.usage) return;
  state.inputTokens += message.usage.input_tokens;
  state.outputTokens += message.usage.output_tokens;
};

const emitCodexProgressLine = (message: CodexCliMessage, onProgress?: StageProgressCallback): void => {
  if (!onProgress) return;
  const line = formatCodexProgressMessage(message);
  if (line) onProgress(line);
};

const trackCodexThread = (
  state: CodexStageResultState, message: CodexCliMessage, onProviderSessionId?: ProviderSessionIdCallback
): void => {
  if (message.type !== 'thread.started' || !message.thread_id) return;
  state.sessionId = observeProviderSessionId(message.thread_id, state.sessionId, onProviderSessionId);
};

const accumulateCodexStageResult = (
  state: CodexStageResultState,
  message: CodexCliMessage, stage: AgentStageName,
  onProgress?: StageProgressCallback, onProviderSessionId?: ProviderSessionIdCallback
): void => {
  if (extractCodexMessageError(message)) throwCodexMessageError(message, stage);
  trackCodexThread(state, message, onProviderSessionId);
  const stopReason = extractCodexStopReason(message);
  if (stopReason) state.stopReason = stopReason;
  accumulateCodexTokenUsage(state, message);
  if (isCodexSpawnAgentCompletion(message)) state.spawnedAgentThreads.push(message.item?.receiver_thread_ids ?? []);
  emitCodexProgressLine(message, onProgress);
  updateCodexAgentMessageState(state, message);
};

const throwCodexTruncationError = (stage: AgentStageName, stopReason: string): never => {
  throw new AiProviderError(
    'CLI response was truncated due to output token limit — the model ran out of space before '
    + 'completing the response. Reduce prompt/context size or switch to provider-backed OpenAI '
    + 'if you need a larger output budget.',
    { stopReason, stage }, true, 'truncation'
  );
};

const logCodexMultiChunkResult = (agentMessageCount: number, presenter: CliPresenter): void => {
  presenter.agentLine(
    CODEX_STAGE_LABEL,
    `Codex emitted ${agentMessageCount} agent_message chunks; using the last non-empty chunk.`,
    'accent',
  );
};

const finalizeCodexStageResult = (
  state: CodexStageResultState,
  stage: AgentStageName,
  presenter: CliPresenter,
): { content: string; sessionId?: string } => {
  if (state.stopReason === 'max_tokens') throwCodexTruncationError(stage, state.stopReason);
  if (state.agentMessageCount > 1) logCodexMultiChunkResult(state.agentMessageCount, presenter);
  return finalizeCodexResult(state.result, state.sessionId, presenter);
};

interface CodexStageResultOpts {
  sessionId?: string;
  model?: string;
  onProgress?: StageProgressCallback;
  wallClockMs?: number;
  inactivityMs?: number;
  onSubAgentDispatches?: SubAgentDispatchCallback;
  onProviderSessionId?: ProviderSessionIdCallback;
}

const CODEX_SESSION_LOOKBACK_DAYS = 2;
const CODEX_AGENT_ROLE_PATTERN = /"agent_role"\s*:\s*"([^"]+)"/;

const listCodexSessionDirs = (): string[] =>
  Array.from({ length: CODEX_SESSION_LOOKBACK_DAYS }, (_, daysAgo) => {
    const [year, month, day] = dayjs().subtract(daysAgo, 'day').format('YYYY-MM-DD').split('-');
    return path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'sessions', year, month, day);
  });

const findCodexRollout = async (threadId: string): Promise<string | undefined> => {
  for (const dir of listCodexSessionDirs()) {
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    const match = names.find(name => name.includes(threadId));
    if (match) return path.join(dir, match);
  }
  return undefined;
};

const readCodexAgentRole = async (threadIds: string[]): Promise<string | undefined> => {
  for (const threadId of threadIds) {
    const rollout = await findCodexRollout(threadId);
    const content = rollout ? await fs.readFile(rollout, 'utf8').catch(() => '') : '';
    const role = CODEX_AGENT_ROLE_PATTERN.exec(content)?.[1];
    if (role) return role;
  }
  return undefined;
};

const reportCodexSpawnedAgents = async (
  state: CodexStageResultState, onSubAgentDispatches?: SubAgentDispatchCallback
): Promise<void> => {
  if (!onSubAgentDispatches) return;
  const roles = await Promise.all(state.spawnedAgentThreads.map(readCodexAgentRole));
  const unverified = roles.filter(role => role === undefined).length;
  if (unverified > 0) {
    appendToLogFile('WARN', `codex.sub-agents role unverified: ${unverified} spawn_agent call(s) without rollout`, CODEX_STAGE_LABEL);
  }
  onSubAgentDispatches(roles.filter(role => role === undefined || role === CODEX_ROLE_KEY).length);
};

const estimateOpenAiStageCostUsd = (
  model: string,
  counts: { inputTokens: number; outputTokens: number; cachedInputTokens: number },
): number | undefined => estimateLlmCostUsd('openai', model, {
  uncachedInputTokens: Math.max(0, counts.inputTokens - counts.cachedInputTokens),
  cachedInputTokens: counts.cachedInputTokens,
  outputTokens: counts.outputTokens,
})?.totalUsd;

const computeCodexCostUsd = (model: string | undefined, state: CodexStageResultState): number | undefined =>
  estimateLlmCostUsd('openai', model, { uncachedInputTokens: state.inputTokens, outputTokens: state.outputTokens })
    ?.totalUsd;

const processCodexStageResult = async (
  args: string[], repoDir: string, fullPrompt: string, stage: AgentStageName, presenter: CliPresenter,
  opts?: CodexStageResultOpts,
): Promise<{ content: string; sessionId?: string; costUsd?: number }> => {
  const state: CodexStageResultState = {
    sessionId: opts?.sessionId, result: '', agentMessageCount: 0, inputTokens: 0, outputTokens: 0, spawnedAgentThreads: [],
  };
  const stream = spawnCodex(args, repoDir, fullPrompt, undefined, opts?.wallClockMs, opts?.inactivityMs);
  for await (const message of stream) {
    accumulateCodexStageResult(state, message, stage, opts?.onProgress, opts?.onProviderSessionId);
  }
  await reportCodexSpawnedAgents(state, opts?.onSubAgentDispatches);
  return { ...finalizeCodexStageResult(state, stage, presenter), costUsd: computeCodexCostUsd(opts?.model, state) };
};

export const extractCliResultContent = (
  message: ClaudeCliMessage
): { result: string; source: 'structured_output' | 'result' } | undefined => {
  if (message.type !== 'result' || message.is_error) return undefined;
  if (message.structured_output && typeof message.structured_output === 'object') {
    return { result: JSON.stringify(message.structured_output), source: 'structured_output' };
  }
  if (message.result) return { result: message.result, source: 'result' };
  return undefined;
};

type CliPassAccumulator = {
  subAgentDispatches: number;
  costUsd?: number;
  diagnostics: string[];
  lastAssistantText: string;
  result: string;
  sessionId: string | undefined;
  source: CliPassResult['source'];
  stopReason: string | undefined;
  timeoutSubtype?: CliTimeoutSubtype;
  subAgentBriefs: SubAgentBriefs;
  structuredOutputCalls: Set<string>;
  untaggedProgress: boolean;
};

const applyCliResultToAcc = (acc: CliPassAccumulator, message: ClaudeCliMessage): void => {
  const extracted = extractCliResultContent(message);
  if (!extracted) return;
  acc.result = extracted.result;
  acc.source = extracted.source;
  acc.stopReason = message.stop_reason as string | undefined;
};

const observeProviderSessionId = (
  observed: string | undefined, current: string | undefined, onProviderSessionId?: ProviderSessionIdCallback
): string | undefined => {
  if (!observed || observed === current) return current;
  onProviderSessionId?.(observed);
  return observed;
};

const isTaskProgressMessage = (message: Record<string, unknown>): boolean =>
  message.type === 'system' && message.subtype === 'task_progress';

const emitAnthropicProgressLines = (
  message: Record<string, unknown>, context: ToolActivityContext, onProgress?: StageProgressCallback
): void => {
  logAnthropicSubAgentActivity(message, context);
  logSubAgentNotification(message, context);
  if (!onProgress || isTaskProgressMessage(message)) return;
  const curatedLine = formatAnthropicProgressMessage(message as never, resolveProgressLabel(context));
  const lines = [
    ...(curatedLine ? [curatedLine] : []),
    ...formatAnthropicToolActivity(message, context),
  ];
  for (const line of lines) onProgress(line);
};

const emitCliProgress = (
  message: ClaudeCliMessage, tracking: Pick<CliPassAccumulator, 'subAgentBriefs' | 'structuredOutputCalls' | 'untaggedProgress'>,
  onProgress?: StageProgressCallback
): void =>
  emitAnthropicProgressLines(
    message as Record<string, unknown>,
    {
      label: CLI_STAGE_LABEL,
      untaggedProgress: tracking.untaggedProgress,
      subAgentBriefs: tracking.subAgentBriefs,
      structuredOutputCalls: tracking.structuredOutputCalls,
    },
    onProgress
  );

const accumulateCliMessage = (
  acc: CliPassAccumulator, message: ClaudeCliMessage, onProgress?: StageProgressCallback,
  onProviderSessionId?: ProviderSessionIdCallback
): void => {
  acc.sessionId = observeProviderSessionId(message.session_id, acc.sessionId, onProviderSessionId);
  acc.costUsd = (message as { total_cost_usd?: number }).total_cost_usd ?? acc.costUsd;
  emitCliProgress(message, acc, onProgress);
  acc.subAgentDispatches += countSubAgentDispatches(message);
  const assistantText = extractAssistantText(message);
  if (assistantText) acc.lastAssistantText = assistantText;
  applyCliResultToAcc(acc, message);
  const diagnostic = extractCliDiagnostic(message);
  if (diagnostic) acc.diagnostics.push(diagnostic);
  if (message.is_error && isCliTimeoutSubtype(message.subtype)) acc.timeoutSubtype = message.subtype;
};

const finalizeCliPass = (acc: CliPassAccumulator): CliPassResult => {
  const result = acc.result || (acc.lastAssistantText.trim() ? acc.lastAssistantText : '');
  const fallbackSource = acc.lastAssistantText.trim() ? 'assistant_text' as const : acc.source;
  const source = acc.result ? acc.source : fallbackSource;
  const hadContent = acc.lastAssistantText.trim().length > 0;
  return {
    result, source, stopReason: acc.stopReason,
    sessionId: acc.sessionId, hadContent, diagnostics: acc.diagnostics,
    costUsd: acc.costUsd, subAgentDispatches: acc.subAgentDispatches,
    outstandingSubAgents: acc.subAgentBriefs.size, timeoutSubtype: acc.timeoutSubtype,
  };
};

const createCliPassAccumulator = (
  untaggedProgress: boolean, subAgentBriefs: SubAgentBriefs = new Map()
): CliPassAccumulator => ({
  result: '', source: undefined, stopReason: undefined, sessionId: undefined, lastAssistantText: '', diagnostics: [],
  subAgentBriefs, structuredOutputCalls: new Set(), subAgentDispatches: 0,
  untaggedProgress,
});

type CliPassStreaming = {
  onProgress?: StageProgressCallback;
  onProviderSessionId?: ProviderSessionIdCallback;
  untaggedProgress?: boolean;
  subAgentBriefs?: SubAgentBriefs;
};

const processCliPassMessages = async (
  args: string[],
  repoDir: string,
  prompt: string,
  wallClockTimeoutMs: number,
  inactivityMs?: number,
  streaming: CliPassStreaming = {}
): Promise<CliPassResult> => {
  const acc = createCliPassAccumulator(streaming.untaggedProgress ?? false, streaming.subAgentBriefs);
  for await (const message of spawnCli(args, repoDir, prompt, undefined, wallClockTimeoutMs, inactivityMs)) {
    accumulateCliMessage(acc, message, streaming.onProgress, streaming.onProviderSessionId);
  }
  return finalizeCliPass(acc);
};

type CliRetryState = {
  costUsd?: number;
  lastDiagnostics: string[];
  schemaIssues?: string;
  passNumber: number;
  schemaMisses: number;
  sessionId?: string;
  stalledPasses: number;
};

const makeCliRetryState = (sessionId?: string): CliRetryState => ({
  sessionId, stalledPasses: 0, passNumber: 0, lastDiagnostics: [], schemaMisses: 0,
});

const advanceCliRetryState = (state: CliRetryState, passResult: CliPassResult): void => {
  const madeProgress = passResult.hadContent && passResult.source !== 'assistant_text';
  state.stalledPasses = madeProgress ? 0 : state.stalledPasses + 1;
  logCliPassOutcome(state, passResult);
  checkCliStallCondition(state.stalledPasses, state.passNumber, state.lastDiagnostics);
  state.lastDiagnostics = passResult.diagnostics;
};

/**
 * Logs a pass's outcome fields. Only genuinely unusable passes (no result, or
 * result demoted from assistant_text) are labeled `cli.pass_unusable` at WARN —
 * a usable pass logs as `cli.pass_outcome` at DEBUG so successful passes don't
 * read as failures in the log.
 */
const logCliPassOutcome = (state: CliRetryState, passResult: CliPassResult): void => {
  const unusable = !passResult.result || passResult.source === 'assistant_text';
  const fields = [
    `pass=${state.passNumber}`,
    `stalledPasses=${state.stalledPasses}`,
    `source=${passResult.source ?? 'none'}`,
    `schemaExpected=${passResult.schemaExpected === true}`,
    `hadContent=${passResult.hadContent}`,
    `resultChars=${passResult.result?.length ?? 0}`,
    `session=${state.sessionId ?? 'none'}`,
  ].join(' ');
  const diagnostics = passResult.diagnostics.length ? ` diagnostics=${passResult.diagnostics.join(' | ')}` : '';
  const label = unusable ? 'cli.pass_unusable' : 'cli.pass_outcome';
  appendToLogFile(unusable ? 'WARN' : 'DEBUG', `${label} ${fields}${diagnostics}`, CLI_STAGE_LABEL);
};

const RATE_LIMIT_DIAGNOSTIC_PATTERN = /rate limited \(status: rejected\)|usage limit reached|hit your .*limit/i;

const hasRateLimitDiagnostic = (diagnostics: string[]): boolean =>
  diagnostics.some(diagnostic => RATE_LIMIT_DIAGNOSTIC_PATTERN.test(diagnostic));

const checkCliStallCondition = (stalledPasses: number, passNumber: number, lastDiagnostics: string[]): void => {
  if (stalledPasses < CLI_STALL_THRESHOLD) return;
  const detail = lastDiagnostics.length ? ` Diagnostics:\n${lastDiagnostics.join('\n')}` : '';
  const rateLimited = hasRateLimitDiagnostic(lastDiagnostics);
  const message = rateLimited
    ? `Claude CLI hit a rate or usage limit and produced no result after ${passNumber} pass(es).${detail}`
    : `Claude CLI finished without returning a result after ${passNumber} pass(es) — workload not decreasing.${detail}`;
  const label = rateLimited ? 'cli.rate_limited' : 'cli.stall';
  appendToLogFile('ERROR', `${label} ${message.replaceAll('\n', ' | ')}`, CLI_STAGE_LABEL);
  throw new AiProviderError(message, { passes: passNumber, diagnostics: lastDiagnostics }, true, rateLimited ? 'rate-limit' : 'stall');
};

const throwBoundedChatTimeout = (pass: CliPassResult, passNumber: number): never => {
  const message = `Claude CLI timed out during a bounded chat turn: ${pass.diagnostics.at(-1) ?? ''}`;
  appendToLogFile('ERROR', `cli.timeout pass=${passNumber} subtype=${pass.timeoutSubtype} ${message}`, CLI_STAGE_LABEL);
  throw new AiProviderError(message, { subtype: pass.timeoutSubtype, diagnostics: pass.diagnostics }, true, 'stall');
};

const makeInactivityTimer = (
  killFn: () => void,
  inactivityMs: number
): { reset: () => void; clear: () => void } => {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    if (handle) clearTimeout(handle);
    handle = inactivityMs > 0 ? setTimeout(() => killFn(), inactivityMs) : undefined;
  };
  const clear = () => clearTimeout(handle);
  return { reset, clear };
};

const makeTimeoutError = (boundType: 'wallClockMs' | 'inactivityMs', wallClockMs: number, inactivityMs: number): AiProviderError => {
  const isWallClock = boundType === 'wallClockMs';
  const logMsg = isWallClock ? `agent.timeout wallClockMs=${wallClockMs}` : `agent.inactivity_timeout inactivityMs=${inactivityMs}`;
  const errorMsg = isWallClock ? `Agent chat turn timed out after ${wallClockMs / 1000}s.` : `Agent chat turn timed out after ${inactivityMs / 1000}s of inactivity.`;
  appendToLogFile('ERROR', logMsg, CLI_STAGE_LABEL);
  return new AiProviderError(errorMsg, { subtype: isWallClock ? 'timeout' : 'inactivity_timeout' }, true, 'stall');
};

type ChatTurnTimeouts = { wallClockMs: number; inactivityMs: number };

type ChatTurnDeadlineTimers = { touch: () => void; clear: () => void };

const startChatTurnDeadlineTimers = (
  turnTimeouts: ChatTurnTimeouts, expire: (boundType: 'wallClockMs' | 'inactivityMs') => void
): ChatTurnDeadlineTimers => {
  const inactivity = makeInactivityTimer(() => expire('inactivityMs'), turnTimeouts.inactivityMs);
  inactivity.reset();
  const wallclock = setTimeout(() => expire('wallClockMs'), turnTimeouts.wallClockMs);
  return {
    touch: inactivity.reset,
    clear: () => {
      clearTimeout(wallclock);
      inactivity.clear();
    },
  };
};

const createChatTurnDeadline = (
  turnTimeouts: ChatTurnTimeouts, onExpire: () => void
): ChatTurnDeadlineTimers & { deadline: Promise<never> } => {
  const { wallClockMs, inactivityMs } = turnTimeouts;
  let timers!: ChatTurnDeadlineTimers;
  const deadline = new Promise<never>((_resolve, reject) => {
    timers = startChatTurnDeadlineTimers(turnTimeouts, boundType => {
      onExpire();
      reject(makeTimeoutError(boundType, wallClockMs, inactivityMs));
    });
  });
  return { deadline, touch: timers.touch, clear: timers.clear };
};

const startChatTurnRun = <T>(run: () => Promise<T>): Promise<T> => {
  try {
    const runPromise = run();
    runPromise.catch(() => undefined);
    return runPromise;
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
};

const raceChatTurnBounds = async <T>(opts: {
  run: (bounds: { abortController: AbortController; touch: () => void }) => Promise<T>;
  turnTimeouts: ChatTurnTimeouts;
}): Promise<T> => {
  const abortController = new AbortController();
  const { deadline, touch, clear } = createChatTurnDeadline(opts.turnTimeouts, () => abortController.abort());
  try {
    return await Promise.race([startChatTurnRun(() => opts.run({ abortController, touch })), deadline]);
  } finally {
    clear();
  }
};

type OpenAiChatRunOptions = { signal?: AbortSignal; onEvent?: () => void };

const runStageWithOptionalBounds = <T>(
  turnTimeouts: ChatTurnTimeouts | undefined, runStage: (run?: OpenAiChatRunOptions) => Promise<T>
): Promise<T> => {
  if (!turnTimeouts) return runStage();
  return raceChatTurnBounds({
    turnTimeouts,
    run: ({ abortController, touch }) => runStage({ signal: abortController.signal, onEvent: touch }),
  });
};

const withSessionActivity = (session: AnthropicSession, touch: () => void): AnthropicSession =>
  Object.assign(
    (async function* () {
      for await (const message of session) {
        touch();
        yield message;
      }
    })(),
    { close: () => session.close() }
  );

type AnthropicChatOpts = {
  allowEdits?: boolean;
  abortController?: AbortController;
  anthropicContext: string;
  artifactDir?: string;
  apiKey: string;
  model: string;
  prompt: string;
  repoDir?: string;
  resumeSessionId?: string;
  systemPrompt: string;
  structuredOutput?: AIRequest['structuredOutput'];
};

const buildAnthropicChatQueryOptions = (opts: AnthropicChatOpts) => {
  const effectiveSystemPrompt = resolveEffectiveSystemPrompt(opts.systemPrompt, opts.repoDir);
  const systemAppend = [opts.anthropicContext, effectiveSystemPrompt].filter(Boolean).join('\n\n');
  const resumeOption = opts.resumeSessionId ? { resume: opts.resumeSessionId } : {};
  return { ...buildAnthropicBaseOptions(opts, systemAppend), ...resumeOption };
};

const buildAnthropicChatOptions = (opts: AnthropicChatOpts) => ({
  prompt: opts.prompt,
  options: buildAnthropicChatQueryOptions(opts),
});

const buildOpenAiSystemPrompt = (
  systemPrompt: string, priorStageSummary?: string, repoDir?: string
): string => {
  const preamble = buildPriorStagePreamble(priorStageSummary);
  const preambleWithNewline = preamble ? `${preamble}\n\n` : '';
  return `${preambleWithNewline}${resolveEffectiveSystemPrompt(systemPrompt, repoDir)}`;
};

const createOpenAiReadFileTool = () => tool({
  name: 'read_file',
  description: 'Read a file from the current repository workspace.',
  parameters: z.object({ path: z.string().min(1) }),
  async execute(input, runContext) {
    const ctx = runContext?.context as OpenAiStageContext;
    const absolutePath = path.resolve(ctx.repoDir, input.path);
    const content = await fs.readFile(absolutePath, 'utf-8');
    return JSON.stringify({ path: path.relative(ctx.repoDir, absolutePath), content }, null, 2);
  },
});

const createOpenAiListFilesTool = () => tool({
  name: 'list_files',
  description: 'List files in the current repository workspace.',
  parameters: z.object({ root: z.string().min(1).describe('Repository subdirectory to list; use "." for the repo root.') }),
  async execute(input, runContext) {
    const ctx = runContext?.context as OpenAiStageContext;
    const relativeRoot = input.root.trim() || '.';
    const command = `rg --files ${relativeRoot === '.' ? '' : relativeRoot}`.trim();
    const { stdout } = await execAsync(command, { cwd: ctx.repoDir, maxBuffer: MAX_BUFFER_IN_BYTES });
    return stdout.trim();
  },
});

export const buildRipgrepCommand = (pattern: string, relativeRoot: string): string =>
  `rg -n -i --hidden -g '!.git' ${JSON.stringify(pattern)} ${relativeRoot}`;

const createOpenAiSearchFilesTool = () => tool({
  name: 'search_files',
  description: 'Search repository files with ripgrep.',
  parameters: z.object({ pattern: z.string().min(1), root: z.string().min(1).describe('Repository subdirectory to search; use "." for the repo root.') }),
  async execute(input, runContext) {
    const ctx = runContext?.context as OpenAiStageContext;
    const relativeRoot = input.root.trim() || '.';
    const command = buildRipgrepCommand(input.pattern, relativeRoot);
    const { stdout } = await execAsync(command, { cwd: ctx.repoDir, maxBuffer: MAX_BUFFER_IN_BYTES });
    return stdout.trim();
  },
});

const createOpenAiRunCommandTool = () => tool({
  name: 'run_readonly_command',
  description: 'Run a read-only repository inspection command such as pwd, ls, rg, git diff, or git status.',
  parameters: z.object({ command: z.string().min(1) }),
  async execute(input, runContext) {
    const ctx = runContext?.context as OpenAiStageContext;
    const command = input.command.trim();
    if (!isReadOnlyCommand(command)) {
      return JSON.stringify({ allowed: false, message: 'Only read-only repository inspection commands are allowed in this agent path.' }, null, 2);
    }
    const { stdout, stderr } = await execAsync(command, { cwd: ctx.repoDir, maxBuffer: MAX_BUFFER_IN_BYTES });
    return JSON.stringify({ allowed: true, stdout: stdout.trim(), stderr: stderr.trim() }, null, 2);
  },
});

const buildOpenAiStageTools = () => [
  createOpenAiReadFileTool(), createOpenAiListFilesTool(), createOpenAiSearchFilesTool(), createOpenAiRunCommandTool(),
];

const investigatorBriefSchema = z.object({ description: z.string(), prompt: z.string() });

const buildOpenAiInvestigatorTool = () =>
  new Agent<OpenAiStageContext>({
    name: 'wf investigator sub-agent', instructions: investigatorSubAgentInstructions,
    model: resolveInvestigatorModel('openai'),
    tools: buildOpenAiStageTools(), toolUseBehavior: 'run_llm_again', resetToolChoice: true,
  }).asTool({
    toolName: subAgentTaskToolName,
    toolDescription: 'Delegate one read-only codebase investigation to a sub-agent. '
      + 'Give a short description and a full brief that demands file:line citations with exact quotes; '
      + 'the sub-agent reports evidence and recommendations only.',
    parameters: investigatorBriefSchema,
    inputBuilder: ({ params }) => params.prompt,
    runOptions: { maxTurns: OPENAI_INVESTIGATOR_MAX_TURNS },
  });

const buildOpenAiStageToolset = (opts: { stage: AgentStageName; repoDir?: string; delegation?: DelegationMode }) => {
  if (!opts.repoDir) return [];
  const tools = buildOpenAiStageTools();
  return isSubAgentEligible(opts.stage, opts.delegation) ? [...tools, buildOpenAiInvestigatorTool()] : tools;
};

type AnthropicSession = AsyncIterable<Record<string, unknown>> & { close: () => void };
type AnthropicStageResult = { content: string; source?: string };

type AnthropicResultHandler = (msg: Record<string, unknown>) => AnthropicStageResult | undefined;

const observeAnthropicSessionId = (
  message: Record<string, unknown>, current: string | undefined, onProviderSessionId?: ProviderSessionIdCallback
): string | undefined => {
  const observed = typeof message.session_id === 'string' ? message.session_id : undefined;
  return observeProviderSessionId(observed, current, onProviderSessionId);
};

const finalizeAnthropicSessionResult = (
  result: AnthropicStageResult, sessionId: string | undefined, logResult: boolean, presenter: CliPresenter,
): { content: string; sessionId?: string } => {
  if (result.source && logResult) {
    presenter.agentLine(ANTHROPIC_AGENT_LABEL, `Result extracted via ${result.source} (pass 1)`, 'accent');
  }
  if (sessionId && logResult) presenter.agentLine(ANTHROPIC_AGENT_LABEL, `Provider session: ${sessionId}`, 'muted');
  return { content: result.content, sessionId };
};

type AnthropicDrainAfterResult = {
  onMessage: (message: Record<string, unknown>) => void;
  budgetMs: number;
};

type DrainAnthropicSessionOptions = {
  session: AnthropicSession;
  handler: AnthropicResultHandler;
  logResult: boolean;
  presenter: CliPresenter;
  onProviderSessionId?: ProviderSessionIdCallback;
  drainAfterResult?: AnthropicDrainAfterResult;
  onEnd?: () => void;
};

type AnthropicSessionRead = { firstResult?: AnthropicStageResult; sessionId?: string; deadline?: number };

const anthropicDeadlineMarker = Symbol('anthropic-deadline');

/** Unit: milliseconds. */
const postResultBudgetCapMs = 30_000;

const nextBeforeDeadline = async <T>(
  iterator: AsyncIterator<T>, deadline: number
): Promise<IteratorResult<T> | typeof anthropicDeadlineMarker> => {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<typeof anthropicDeadlineMarker>(resolve => {
    timer = setTimeout(() => resolve(anthropicDeadlineMarker), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([iterator.next(), expired]);
  } finally { clearTimeout(timer); }
};

const logPostResultReadFailure = (error: unknown): undefined => {
  const reason = error instanceof Error ? error.message : String(error);
  appendToLogFile('WARN', `stage.sdk.post-result-read-failed error=${reason}`, 'stage-agent');
  return undefined;
};

const nextAnthropicMessageBeforeDeadline = async (
  iterator: AsyncIterator<Record<string, unknown>>, drainAfterResult: AnthropicDrainAfterResult, deadline: number
): Promise<Record<string, unknown> | undefined> => {
  try {
    const step = await nextBeforeDeadline(iterator, deadline);
    if (step === anthropicDeadlineMarker) {
      appendToLogFile('WARN', `stage.sdk.post-result-deadline budgetMs=${drainAfterResult.budgetMs}`, 'stage-agent');
      return undefined;
    }
    return step.done ? undefined : step.value;
  } catch (error) {
    return logPostResultReadFailure(error);
  }
};

const nextAnthropicMessage = async (
  iterator: AsyncIterator<Record<string, unknown>>, drainAfterResult: AnthropicDrainAfterResult | undefined,
  deadline: number | undefined
): Promise<Record<string, unknown> | undefined> => {
  if (deadline === undefined || !drainAfterResult) {
    const step = await iterator.next();
    return step.done ? undefined : step.value;
  }
  return nextAnthropicMessageBeforeDeadline(iterator, drainAfterResult, deadline);
};

const recordAnthropicMessage = (
  read: AnthropicSessionRead, message: Record<string, unknown>, options: DrainAnthropicSessionOptions
): void => {
  const { handler, onProviderSessionId, drainAfterResult } = options;
  read.sessionId = observeAnthropicSessionId(message, read.sessionId, onProviderSessionId);
  if (read.firstResult) {
    drainAfterResult?.onMessage(message);
    return;
  }
  read.firstResult = handler(message);
  if (read.firstResult && drainAfterResult) read.deadline = Date.now() + drainAfterResult.budgetMs;
};

const readAnthropicSession = async (options: DrainAnthropicSessionOptions): Promise<AnthropicSessionRead> => {
  const { session, drainAfterResult } = options;
  const read: AnthropicSessionRead = {};
  const iterator = session[Symbol.asyncIterator]();
  try {
    const next = () => nextAnthropicMessage(iterator, drainAfterResult, read.deadline);
    for (let message = await next(); message; message = await next()) {
      recordAnthropicMessage(read, message, options);
      if (read.firstResult && !drainAfterResult) break;
    }
  } finally { session.close(); }
  return read;
};

const drainAnthropicSession = async (
  options: DrainAnthropicSessionOptions
): Promise<{ content: string; sessionId?: string }> => {
  const { firstResult, sessionId } = await readAnthropicSession(options);
  if (!firstResult) throw new AiProviderError('Claude Agent SDK finished without returning a result.');
  options.onEnd?.();
  return finalizeAnthropicSessionResult(firstResult, sessionId, options.logResult, options.presenter);
};

type AnthropicResultMessage = {
  subtype: string;
  is_error?: boolean;
  errors?: string[];
  result?: string;
  structured_output?: unknown;
};

const extractAnthropicResultContent = (result: AnthropicResultMessage): string | undefined => {
  if ('structured_output' in result) {
    return typeof result.structured_output === 'string'
      ? result.structured_output
      : JSON.stringify(result.structured_output);
  }
  return result.result;
};

const extractAnthropicResultMessage = (
  message: Record<string, unknown>, onProgress?: StageProgressCallback, subAgentBriefs?: SubAgentBriefs
): string | undefined => {
  if ((message as { type: string }).type !== 'result') {
    emitAnthropicProgressLines(message, { label: ANTHROPIC_AGENT_LABEL, subAgentBriefs }, onProgress);
    return undefined;
  }
  const result = message as AnthropicResultMessage;
  if (result.subtype !== 'success' || result.is_error) {
    const errorSummary = result.errors?.length ? result.errors.join('; ') : 'unknown error';
    throw new AiProviderError(`Claude Agent SDK failed (${result.subtype}): ${errorSummary}`);
  }
  return extractAnthropicResultContent(result);
};

type AnthropicStageCallbacks = SubAgentCallbacks & Pick<StagePromptParams, 'onProgress' | 'onProviderSessionId'>;

const buildAnthropicStageResultHandler = (
  callbacks: AnthropicStageCallbacks, subAgentBriefs: SubAgentBriefs,
  recordDispatches: (message: Record<string, unknown>) => void
): AnthropicResultHandler => msg => {
  recordDispatches(msg);
  const outcome = extractAnthropicResultMessage(msg, callbacks.onProgress, subAgentBriefs);
  const source = 'structured_output' in msg ? 'structured_output' : 'result';
  return outcome ? { content: outcome.trim(), source } : undefined;
};

const createDispatchRecorder = (callbacks: AnthropicStageCallbacks) => (message: Record<string, unknown>): void => {
  const dispatches = countSubAgentDispatches(message);
  if (dispatches > 0) callbacks.onSubAgentDispatches?.(dispatches);
};

const createAnthropicStageDrain = (
  callbacks: AnthropicStageCallbacks, postResultBudgetMs: number | undefined
): Pick<DrainAnthropicSessionOptions, 'handler' | 'drainAfterResult' | 'onEnd'> => {
  const subAgentBriefs: SubAgentBriefs = new Map();
  const { onOutstandingSubAgents } = callbacks;
  const recordDispatches = createDispatchRecorder(callbacks);
  const handler = buildAnthropicStageResultHandler(callbacks, subAgentBriefs, recordDispatches);
  const onMessage = (message: Record<string, unknown>): void => {
    recordDispatches(message);
    emitAnthropicProgressLines(message, { label: ANTHROPIC_AGENT_LABEL, subAgentBriefs }, callbacks.onProgress);
  };
  const onEnd = (): void => onOutstandingSubAgents?.(subAgentBriefs.size);
  const drainAfterResult = postResultBudgetMs === undefined ? undefined : { onMessage, budgetMs: postResultBudgetMs };
  return { handler, onEnd, drainAfterResult };
};

const stageResponseSchemas: Partial<Record<AgentStageName, string>> = {
  plan: buildSanitisedJsonSchema(z.toJSONSchema(planModelOutputSchema)),
  review: buildSanitisedJsonSchema(z.toJSONSchema(codeReviewModelOutputSchema)),
  generate: buildSanitisedJsonSchema(z.toJSONSchema(generateTicketSchema)),
};

const serializeClaudeCliJsonSchema = (schema: z.ZodType): string => {
  const { $schema: _draftUri, ...rest } = z.toJSONSchema(schema);
  return JSON.stringify(rest);
};

const claudeCliStageResponseSchemas: Partial<Record<AgentStageName, string>> = {
  plan: serializeClaudeCliJsonSchema(planModelOutputSchema),
  review: serializeClaudeCliJsonSchema(codeReviewModelOutputSchema),
  generate: serializeClaudeCliJsonSchema(generateTicketSchema),
};

const resolveOpenAiStageStructuredOutput = (
  opts: Pick<OpenAiStageAgentOptions, 'stage' | 'structuredOutput' | 'jsonSchema'>,
): AIRequest['structuredOutput'] => {
  if (opts.structuredOutput) return opts.structuredOutput;
  const jsonSchema = opts.jsonSchema ?? stageResponseSchemas[opts.stage];
  return jsonSchema ? { name: `${opts.stage}_response`, schema: JSON.parse(jsonSchema) } : undefined;
};

const stageZodSchemas: Partial<Record<AgentStageName, { parse: (v: unknown) => unknown }>> = {
  plan: { parse: v => planModelOutputSchema.parse(coerceLegacyPlanShape(v)) },
  review: codeReviewModelOutputSchema,
  generate: generateTicketSchema,
};

const approvalResponseValidator = { label: 'review approval', parse: (value: unknown) => reviewApprovalResponseSchema.parse(value),
};

const resolutionDecisionResponseValidator = {
  label: 'review resolution decision',
  parse: (value: unknown) => reviewResolutionDecisionSchema.parse(value),
};

const resolveStageResponseIssues = (stage: AgentStageName, content: string): string | null => {
  const zodSchema = stageZodSchemas[stage];
  if (!zodSchema) return null;
  try {
    zodSchema.parse(parseJsonResponse(content));
    return null;
  } catch (err) {
    if (isZodErrorLike(err)) return formatZodError(err);
    return 'Response is not valid JSON';
  }
};

const resolveResponseIssues = (
  stage: AgentStageName, content: string, responseValidator?: ResponseValidator
): string | null => {
  if (!responseValidator) return resolveStageResponseIssues(stage, content);
  try {
    responseValidator.parse(parseJsonResponse(content));
    return null;
  } catch (err) {
    if (isZodErrorLike(err)) return formatZodError(err);
    return 'Response is not valid JSON';
  }
};

const resolveStageZodIssues = (stage: AgentStageName, content: string): string | undefined => {
  const zodSchema = stageZodSchemas[stage];
  if (!zodSchema) return undefined;
  try {
    zodSchema.parse(parseJsonResponse(content));
    return undefined;
  } catch (err) {
    return isZodErrorLike(err) ? formatZodError(err) : undefined;
  }
};

const stageParseErrorLabels: Partial<Record<AgentStageName, string>> = {
  plan: 'resolution plan',
  review: 'code review',
  generate: 'ticket',
};

const buildStageParseErrorMessage = (
  stage: AgentStageName, _content: string, zodIssues: string | undefined, label?: string
): string => {
  const responseLabel = label ?? stageParseErrorLabels[stage] ?? 'resolution plan';
  const baseMessage = `Failed to parse ${responseLabel} from agent response`;
  return zodIssues ? `${baseMessage}\n${zodIssues}` : baseMessage;
};

const surfaceStageParseFailure = (
  stage: AgentStageName, sessionId: string | undefined, message: string, presenter: CliPresenter,
): void => {
  presenter.note('error', message, 0);
  appendToLogFile(
    'ERROR',
    `stage.parse_failure stage=${stage} session=${sessionId ?? 'none'} ${message.replaceAll('\n', ' | ')}`,
    'stage-agent'
  );
};

const throwStageParseFailure = (
  stage: AgentStageName, response: string, sessionId: string | undefined, error: unknown, presenter: CliPresenter,
): never => {
  const zodIssues = resolveStageZodIssues(stage, response);
  const message = buildStageParseErrorMessage(stage, response, zodIssues);
  surfaceStageParseFailure(stage, sessionId, message, presenter);
  throw new AiProviderError(message, { response, error, sessionId, zodIssues }, true, 'parse');
};

const buildCodexSchemaSection = (stage: AgentStageName): string => {
  const schemaJson = stageResponseSchemas[stage];
  if (!schemaJson) return '';
  return `\n\nOutput contract — your response MUST be a JSON object that validates against this schema:\n${schemaJson}`;
};

const buildCodexRetryPrompt = (issues: string): string =>
  `Your previous response did not validate against the required JSON schema. Issues:\n${issues}\n\nPlease output ONLY a corrected JSON object. Raw, minified JSON only — no commentary or markdown.`;

type CodexPassBase = {
  delegation?: DelegationMode;
  stage: AgentStageName; model: string; repoDir: string;
  onProgress?: StageProgressCallback; wallClockMs?: number; inactivityMs?: number;
  responseValidator?: ResponseValidator;
  jsonSchema?: string;
  onSubAgentDispatches?: SubAgentDispatchCallback;
  onProviderSessionId?: ProviderSessionIdCallback;
};

type CodexPassOpts = {
  delegation?: DelegationMode;
  stage: AgentStageName; model: string; repoDir: string; prompt: string; sessionId?: string;
  onProgress?: StageProgressCallback; wallClockMs?: number; inactivityMs?: number;
  jsonSchema?: string; onSubAgentDispatches?: SubAgentDispatchCallback;
  onProviderSessionId?: ProviderSessionIdCallback;
};

const nonRetryableCodexErrorCategories = new Set(['stall', 'truncation']);

const isNonRetryableCodexError = (error: unknown): boolean =>
  isAiProviderErrorLike(error) && nonRetryableCodexErrorCategories.has(error.category ?? '');

const throwCodexParseError = (
  stage: AgentStageName, content: string, zodIssues: string, sessionId: string | undefined,
  responseValidator?: ResponseValidator
): never => {
  throw new AiProviderError(
    buildStageParseErrorMessage(stage, content, zodIssues, responseValidator?.label),
    { response: content, sessionId, zodIssues },
    true, 'parse'
  );
};

const applySchemaRetry = (
  state: CliRetryState, stage: AgentStageName, outcome: { content: string; issues: string }, presenter: CliPresenter,
  responseValidator?: ResponseValidator
): true => {
  Object.assign(state, { schemaMisses: state.schemaMisses + 1, schemaIssues: outcome.issues });
  if (state.schemaMisses > MAX_CLI_SCHEMA_MISSES || !state.sessionId) {
    throw new AiProviderError(
      buildStageParseErrorMessage(stage, outcome.content, outcome.issues, responseValidator?.label),
      { response: outcome.content, sessionId: state.sessionId, zodIssues: outcome.issues },
      true, 'parse'
    );
  }
  presenter.agentLine(CLI_STAGE_LABEL, `Pass ${state.passNumber}: schema miss (${outcome.issues.slice(0, 120)}) — retrying`, 'warning');
  return true;
};

const appendAgentSdkScreenshotPaths = (prompt: string, screenshots: UiDesignScreenshot[] | undefined): string => {
  if (!screenshots?.length) return prompt;
  return `${prompt}\n\n${formatUiDesignScreenshotPathsPromptSection(screenshots.map(s => s.path))}`;
};

const withResumedReviewReminder = (
  params: StagePromptParams,
  backend: WfBackendMode,
  provider: WfAiProviderName,
): StagePromptParams => {
  const resumesProviderSession = backend === 'cli' || provider === 'anthropic';
  if (params.stage !== 'review' || !params.resumeProviderSessionId || !resumesProviderSession) return params;
  return { ...params, prompt: `${params.prompt}\n\n${resumedReviewDelegationReminder}` };
};

const resolveInvestigatorLaunchBackend = (
  backend: WfBackendMode, provider: WfAiProviderName,
): InvestigatorLaunchBackend => {
  if (provider === 'openai') return backend === 'cli' ? 'codex' : 'openai';
  return 'claude';
};

const withInvestigatorLaunchSuffix = (
  params: StagePromptParams,
  backend: WfBackendMode,
  provider: WfAiProviderName,
): StagePromptParams => {
  const mentionsInvestigator = params.prompt.includes(INVESTIGATOR_AGENT_NAME);
  if (!isSubAgentEligible(params.stage, params.delegation) || !mentionsInvestigator) return params;
  const suffix = investigatorLaunchSuffix[resolveInvestigatorLaunchBackend(backend, provider)];
  return { ...params, prompt: `${params.prompt}\n\n${suffix}` };
};

@Injectable()
export class StageAgentService {
  constructor(
    private readonly configService: ConfigService,
    @Inject(CODE_REVIEW_POST_PROCESSOR) private readonly postProcessCodeReview: CodeReviewPostProcessor,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter(),
  ) {}

  isEnabledForStage(stage: AgentStageName): boolean {
    const backend = this.resolveStageBackend(stage);
    return backend === 'agent' || backend === 'cli';
  }

  resolveTargetForStage(stage: AgentStageName): { provider: 'anthropic' | 'openai'; model: string } {
    return { provider: this.resolveStageProvider(stage), model: this.resolveStageModel(stage) };
  }

  enrichPlanWithDirectoryConfigs(plan: ResolutionPlan, repoDir: string): void {
    const provider = this.resolveImplementProvider();
    const affectedPaths = normalizeFileEntries(plan.affectedFiles ?? []).map(e => e.filePath);
    const contextPaths = normalizeFileEntries(plan.affectedFilesContext ?? []).map(e => e.filePath);
    const discovered = discoverDirAgentConfigs([...affectedPaths, ...contextPaths], provider, path.dirname(repoDir));
    if (discovered.length === 0) return;
    const newEntries = discovered.filter(e => !new Set(contextPaths).has(e.filePath));
    if (newEntries.length === 0) return;
    plan.affectedFilesContext ??= [];
    plan.affectedFilesContext.push(...newEntries);
    this.presenter.accent(`  Discovered ${newEntries.length} per-directory agent config(s)`);
  }

  private resolveImplementProvider(): WfAiProviderName {
    return (
      this.configService.get<string>('stages.implement.provider')
      ?? this.configService.get<string>('ai.provider')
      ?? 'anthropic'
    ) as WfAiProviderName;
  }

  async generatePlan(params: StageGeneratePlanParams): Promise<StageGeneratePlanResult> {
    const tally = createSubAgentTally();
    try {
      const { content: response, sessionId, modelUsed } = await this.runStagePrompt(
        await this.buildPlanPromptParams(params, tally)
      );
      return { ...this.parseStagePlanResponse(response, sessionId, modelUsed), ...tallyCounts(tally) };
    } catch (error) { return this.rethrowPlanParseError(error, tally); }
  }

  private async buildPlanPromptParams(
    params: StageGeneratePlanParams, tally: ReturnType<typeof createSubAgentTally>
  ): Promise<StagePromptParams> {
    const screenshots = toPlanScreenshots(params.uiDesignScreenshots);
    return {
      stage: 'plan', prompt: await buildStagePlanPrompt(params, this.configService), systemPrompt: planSystemPrompt,
      repoDir: process.cwd(), readDirs: params.contextRepoDirs, onProgress: params.onProgress,
      priorStageSummary: params.priorStageSummary, resumeProviderSessionId: params.resumeProviderSessionId,
      onProviderSessionId: params.onProviderSessionId,
      onSubAgentDispatches: tally.record, onOutstandingSubAgents: tally.recordOutstanding,
      delegation: params.delegation,
      ...(screenshots.length ? { screenshots } : {}),
    };
  }

  private rethrowPlanParseError(error: unknown, tally: ReturnType<typeof createSubAgentTally>): never {
    if (isAiProviderErrorLike(error) && error.category === 'parse') {
      const counts = Object.entries(tallyCounts(tally));
      const reported = Object.fromEntries(counts.filter(([, value]) => value !== undefined));
      error.details = { ...error.details, ...reported };
    }
    throw error;
  }

  private parseStagePlanResponse(
    response: string, sessionId?: string, modelUsed?: string
  ): { plan: ResolutionPlan; sessionId?: string; modelUsed?: string } {
    try {
      return { plan: this.parseAndValidatePlan(response, modelUsed), sessionId, modelUsed };
    } catch (error) {
      if (isAiProviderErrorLike(error)) throw error;
      return throwStageParseFailure('plan', response, sessionId, error, this.presenter);
    }
  }

  private parseAndValidatePlan(response: string, modelUsed?: string): ResolutionPlan {
    return this.applyPlanMetadata(this.parsePlanContent(response), modelUsed);
  }

  private parsePlanContent(response: string): ResolutionPlan {
    const parsedPlan = parseJsonResponse<PlanModelOutput & { repositoriesAffected?: string[] }>(
      requireAiResponseContent(
        {
          content: response,
          provider: this.resolveStageProvider('plan'),
          model: this.resolveStageModel('plan'),
        },
        'AI provider returned an empty plan response'
      )
    );
    const base = planModelOutputSchema.parse(coerceLegacyPlanShape(parsedPlan));
    const plan = { ...base, estimatedComplexity: estimatePlanComplexity(base) };
    return this.applyRepositoriesAffected(plan, parsedPlan.repositoriesAffected);
  }

  private applyPlanMetadata(plan: ResolutionPlan, modelUsed?: string): ResolutionPlan {
    const provider = this.resolveStageProvider('plan');
    plan.provider = provider;
    plan.source = deriveModelSource(provider, modelUsed ?? this.resolveStageModel('plan'));
    plan.timestamp = dayjs().toISOString();
    return plan;
  }

  private applyRepositoriesAffected(
    plan: ResolutionPlan,
    repositoriesAffected?: string[]
  ): ResolutionPlan {
    if (!plan.affectedRepositories && repositoriesAffected) {
      plan.affectedRepositories = repositoriesAffected;
    }
    return plan;
  }

  private buildReviewSystemPrompt(screenshots?: UiDesignScreenshot[]): string {
    const compliance = buildUiDesignComplianceSystemPromptSection({
      uiDesignScreenshots: screenshots?.map(s => s.path),
    });
    return compliance ? `${reviewSystemPrompt}\n\n${compliance}` : reviewSystemPrompt;
  }

  async reviewCode(
    diff: string, guidelines: string[], repoDir?: string, priorStageSummary?: string,
    resumeProviderSessionId?: string, onProgress?: StageProgressCallback, opts?: ReviewCodeOpts,
  ): Promise<ReviewCodeResult> {
    const systemPrompt = this.buildReviewSystemPrompt(opts?.screenshots);
    const prompt = buildStageReviewPrompt({ diff, guidelines, opts });
    const base = { prompt, systemPrompt, repoDir, priorStageSummary, resumeProviderSessionId, onProgress };
    const tally = createSubAgentTally();
    const { content: response, sessionId, modelUsed } = await this.runReviewStagePrompt(base, opts, tally);
    const review = this.parseStageReviewResponse(diff, response, sessionId);
    if (!opts?.deferEpilogue) {
      await this.sendReviewEpilogue({ sessionId, repoDir, priorStageSummary, screenshots: opts?.screenshots });
    }
    return buildReviewCodeResult({ review, sessionId, modelUsed }, tally);
  }

  async sendReviewEpilogue(request: ReviewEpilogueRequest): Promise<void> {
    await this.trySendReviewEpilogue(
      this.resolveStageBackend('review'), request.sessionId, request.repoDir,
      this.buildReviewSystemPrompt(request.screenshots), request.priorStageSummary,
    );
  }

  private async runReviewStagePrompt(
    base: Pick<StagePromptParams, 'prompt' | 'systemPrompt' | 'repoDir' | 'priorStageSummary' | 'resumeProviderSessionId' | 'onProgress'>,
    opts?: ReviewCodeOpts, tally?: Pick<ReturnType<typeof createSubAgentTally>, 'record' | 'recordOutstanding'>,
  ) {
    return this.runStagePrompt({
      stage: 'review', ...base, delegation: opts?.delegation, forkSession: opts?.forkSession,
      screenshots: opts?.screenshots,
      readDirs: opts?.contextRepoDirs, onProviderSessionId: opts?.onProviderSessionId,
      onSubAgentDispatches: tally?.record, onOutstandingSubAgents: tally?.recordOutstanding,
    });
  }

  private parseStageReviewResponse(diff: string, response: string, sessionId: string | undefined): CodeReview {
    try {
      const review = this.parseAndProcessReview(diff, response);
      return { ...review, executionMode: this.resolveStageBackend('review') === 'cli' ? 'cli' : 'agent' };
    } catch (error) {
      if (isAiProviderErrorLike(error)) throw error;
      return throwStageParseFailure('review', response, sessionId, error, this.presenter);
    }
  }

  private parseAndProcessReview(diff: string, response: string): CodeReview {
    const raw = parseJsonResponse<unknown>(
      requireReviewResponseContent({ content: response, provider: this.resolveStageProvider('review'), model: this.resolveStageModel('review') })
    );
    logRawReviewTrace(raw);
    const parsed = codeReviewModelOutputSchema.parse(raw);
    return this.postProcessCodeReview(sanitizeCodeReviewTrace(parsed, diff), diff).review;
  }

  private epilogueFailureOutcome(error: unknown): { sent: false; reason: string } {
    return { sent: false, reason: error instanceof Error ? error.message.split('\n')[0] : String(error) };
  }

  private async trySendReviewEpilogue(
    backend: WfBackendMode, sessionId: string | undefined, repoDir: string | undefined,
    systemPrompt: string, priorStageSummary: string | undefined
  ): Promise<void> {
    if (backend !== 'cli' || !sessionId) return;
    const label = this.resolveReviewEpilogueLabel();
    try {
      const outcome = await this.sendCliReviewEpilogue(
        this.buildReviewEpilogueParams(sessionId, repoDir, systemPrompt, priorStageSummary)
      );
      this.logReviewEpilogueOutcome(label, outcome);
    } catch (error) {
      this.logReviewEpilogueOutcome(label, this.epilogueFailureOutcome(error));
    }
  }

  private resolveReviewEpilogueLabel(): string {
    return this.resolveStageProvider('review') === 'openai' ? CODEX_STAGE_LABEL : CLI_STAGE_LABEL;
  }

  private buildReviewEpilogueParams(
    sessionId: string,
    repoDir: string | undefined,
    systemPrompt: string,
    priorStageSummary: string | undefined
  ): { sessionId: string; repoDir: string; systemPrompt: string; priorStageSummary?: string } {
    return { sessionId, repoDir: repoDir ?? process.cwd(), systemPrompt, priorStageSummary };
  }

  private logReviewEpilogueOutcome(label: string, outcome: { sent: true } | { sent: false; reason: string }): void {
    if (outcome.sent) {
      this.presenter.agentLine(label, 'Review epilogue sent', 'muted');
      return;
    }
    this.presenter.agentLine(label, `Review epilogue failed (${outcome.reason}) — manual resume may show raw JSON`, 'warning');
  }

  async generateFromPrompt(
    prompt: string, onProgress?: StageProgressCallback, resumeProviderSessionId?: string
  ): Promise<{ content: string; sessionId?: string }> {
    const { content: response, sessionId, modelUsed } = await this.runStagePrompt(
      { stage: 'generate', prompt, systemPrompt: generateSystemPrompt, onProgress, resumeProviderSessionId }
    );
    const content = requireAiResponseContent(
      { content: response, provider: this.resolveStageProvider('generate'), model: modelUsed ?? this.resolveStageModel('generate') },
      'AI provider returned an empty generated content response'
    );
    return { content, sessionId };
  }

  private resolveStageBackend(stage: AgentStageName): WfBackendMode {
    return this.configService.get<WfBackendMode>(`stages.${stage}.backend`, resolveDefaultStageBackend(stage));
  }

  private resolveStageProvider(stage: AgentStageName): 'anthropic' | 'openai' {
    const provider
      = this.configService.get<string>(`stages.${stage}.provider`)
        ?? this.configService.get<string>('ai.provider', 'anthropic');
    if (provider !== 'anthropic' && provider !== 'openai') {
      throw new ConfigurationError(
        `${stage} stage agent backend is unsupported for provider "${provider}". Configure ${stage}.provider as anthropic or openai, or set stages.${stage}.backend to "standard".`
      );
    }
    return provider;
  }

  private resolveStageModel(stage: AgentStageName): string {
    const stageModel = this.configService.get<string>(`stages.${stage}.model`);
    if (stageModel) return stageModel;
    if (stage === 'implement') {
      const implementModels = this.configService.get<{ default?: string }>('stages.implement.models');
      if (implementModels?.default) return implementModels.default;
    }
    const provider = this.resolveStageProvider(stage);
    const fallback = provider === 'openai' ? DEFAULT_OPENAI_MECHANICAL_MODEL : DEFAULT_ANTHROPIC_MODEL;
    return resolveProviderModel(this.configService, provider, fallback);
  }

  private resolveModelForStage(stage: AgentStageName, override?: string): string {
    return override ?? this.resolveStageModel(stage);
  }

  private resolveFallbackModel(stage: AgentStageName): string | undefined {
    const provider = this.resolveStageProvider(stage);
    const currentModel = this.resolveStageModel(stage);
    const builtInDefault = provider === 'openai' ? DEFAULT_OPENAI_MECHANICAL_MODEL : DEFAULT_ANTHROPIC_MODEL;
    const candidate = resolveProviderModel(this.configService, provider, builtInDefault);
    if (candidate === currentModel) {
      appendToLogFile('DEBUG', `stage-agent.model.fallback.none stage=${stage} provider=${provider} model=${currentModel} reason=no-alternative-in-ai-providers`, 'stage-agent');
      return undefined;
    }
    return candidate;
  }

  private extractStreamError(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    try {
      return JSON.stringify(error) ?? 'unknown error';
    } catch {
      return 'unknown error';
    }
  }

  private resolveStageTimeoutMs(stage: AgentStageName): number {
    return this.configService.get<number>(`stages.${stage}.wallClockMs`, DEFAULT_CLI_WALL_CLOCK_TIMEOUT_MS);
  }

  private resolveStageInactivityTimeoutMs(stage: AgentStageName): number {
    return this.configService.get<number>(`stages.${stage}.inactivityMs`, CLI_INACTIVITY_TIMEOUT_MS);
  }

  private resolvePostResultBudgetMs(stage: AgentStageName): number | undefined {
    if (stage !== 'plan') return undefined;
    const inactivityMs = this.resolveStageInactivityTimeoutMs(stage);
    return inactivityMs > 0 ? Math.min(inactivityMs, postResultBudgetCapMs) : postResultBudgetCapMs;
  }

  private resolveStageJsonSchema(stage: AgentStageName): string | undefined {
    return stageResponseSchemas[stage];
  }

  logResolvedStageTarget(stage: AgentStageName, overrides?: { provider?: string; model?: string }): void {
    const target = this.resolveTargetForStage(stage);
    const provider = overrides?.provider ?? target.provider;
    const model = overrides?.model ?? target.model;
    const message = `llm.adapter resolved-provider=${provider} resolved-model=${model}`;
    this.presenter.note('info', `ℹ ${message}`, { indent: 0, logToFile: false });
    appendToLogFile('INFO', message, 'llm-adapter');
  }

  private async runStagePromptOnce(params: StagePromptParams): Promise<{ content: string; sessionId?: string }> {
    this.logResolvedStageTarget(params.stage, {
      ...(params.providerOverride && { provider: params.providerOverride }),
      ...(params.modelOverride && { model: params.modelOverride }),
    });
    try {
      return await this.dispatchToBackend(params);
    } catch (error) {
      if (!params.resumeProviderSessionId || !isStaleResumeError(error)) throw error;
      this.logResumeFallback(params.stage, error, params.resumeProviderSessionId);
      return this.retryStagePromptFresh(params, error);
    }
  }

  async runScreenshotPrompt(
    params: Omit<StagePromptParams, 'stage' | 'screenshots'> & { screenshots: UiDesignScreenshot[] },
  ): Promise<{ content: string }> {
    this.assertScreenshotTargetCanReadImages(params);
    const { content } = await this.runStagePrompt({ ...params, stage: 'implement' });
    return { content };
  }

  async runApprovalPrompt(params: Omit<StagePromptParams, 'stage'>): Promise<{ content: string }> {
    const { content } = await this.runStagePrompt({
      ...params, stage: 'review', responseValidator: approvalResponseValidator,
    });
    return { content };
  }

  async runResolutionDecisionPrompt(params: Omit<StagePromptParams, 'stage'>): Promise<{ content: string }> {
    const { content } = await this.runStagePrompt({
      ...params, stage: 'review', responseValidator: resolutionDecisionResponseValidator,
    });
    return { content };
  }

  private assertScreenshotTargetCanReadImages(
    params: Pick<StagePromptParams, 'backendOverride' | 'providerOverride'>,
  ): void {
    const backend = params.backendOverride ?? this.resolveStageBackend('implement');
    const provider = params.providerOverride ?? this.resolveStageProvider('implement');
    if (backend === 'agent' && provider === 'openai') {
      throw new ConfigurationError(
        "The OpenAI agent backend cannot read screenshots; use backend 'cli' or 'standard' with provider 'openai'."
      );
    }
  }

  private async runStagePrompt(params: StagePromptParams): Promise<StagePromptResult> {
    try {
      return await this.runStagePromptOnce(params);
    } catch (error) {
      if (!isUnavailableModelError(error)) throw error;
      const fallbackModel = this.resolveFallbackModel(params.stage);
      if (!fallbackModel || params.providerOverride) throw error;
      return this.runStagePromptWithFallback(params, error, fallbackModel);
    }
  }

  private async runStagePromptWithFallback(
    params: StagePromptParams, error: unknown, fallbackModel: string
  ): Promise<StagePromptResult> {
    const cause = (error instanceof Error ? error.message.replaceAll(/\s+/g, ' ') : String(error)).slice(0, 300);
    this.logModelFallback(params.stage, fallbackModel, cause, params.resumeProviderSessionId);
    const result = await this.runStagePromptOnce({
      ...params, modelOverride: fallbackModel, resumeProviderSessionId: undefined,
    });
    return { ...result, modelUsed: fallbackModel };
  }

  private logModelFallback(
    stage: AgentStageName, fallbackModel: string, cause: string, droppedResumeSessionId?: string
  ): void {
    const droppedSuffix = droppedResumeSessionId ? ` dropped-session=${droppedResumeSessionId}` : '';
    const msg = `stage-agent.model.fallback stage=${stage} provider=${this.resolveStageProvider(stage)} backend=${this.resolveStageBackend(stage)} original-model=${this.resolveStageModel(stage)} fallback-model=${fallbackModel} cause=${cause}${droppedSuffix}`;
    this.presenter.agentLine('stage-agent', `Model unavailable — retrying with fallback-model=${fallbackModel}${droppedSuffix}`, 'warning');
    appendToLogFile('WARN', msg, 'stage-agent');
  }

  private async retryStagePromptFresh(
    params: StagePromptParams,
    originalError: unknown
  ): Promise<{ content: string; sessionId?: string }> {
    try {
      return await this.dispatchToBackend({ ...params, resumeProviderSessionId: undefined });
    } catch (retryError) {
      throw new ExecutionError(this.buildStaleResumeFallbackErrorMessage(params.stage, retryError), {
        stage: params.stage,
        originalError: this.extractErrorMessage(originalError),
        retryError: this.extractErrorMessage(retryError),
      });
    }
  }

  private logResumeFallback(stage: AgentStageName, error: unknown, resumeProviderSessionId: string): void {
    const cause = this.extractErrorMessage(error).replaceAll(/\s+/g, ' ').slice(0, 300);
    const message = `issue.session.resume-fallback stage=${stage} provider=${this.resolveStageProvider(stage)} backend=${this.resolveStageBackend(stage)} cause=${cause} dropped-session=${resumeProviderSessionId}`;
    this.presenter.agentLine('stage-agent', message, 'warning', { logToFile: false });
    appendToLogFile('WARN', message, 'stage-agent');
  }

  private buildStaleResumeFallbackErrorMessage(stage: AgentStageName, error: unknown): string {
    return `Stage ${stage} failed after stale-resume fallback: ${this.extractErrorMessage(error)}`;
  }

  private extractErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private async dispatchToBackend(params: StagePromptParams): Promise<{ content: string; sessionId?: string }> {
    const backend = params.backendOverride ?? this.resolveStageBackend(params.stage);
    const provider = params.providerOverride ?? this.resolveStageProvider(params.stage);
    const reminded = withResumedReviewReminder(
      withInvestigatorLaunchSuffix(params, backend, provider), backend, provider
    );
    if (backend === 'cli') return provider === 'openai' ? this.runCodexCliStagePrompt(reminded) : this.runCliStagePrompt(reminded);
    const enriched = { ...reminded, prompt: appendAgentSdkScreenshotPaths(reminded.prompt, reminded.screenshots) };
    if (provider === 'anthropic') return this.runAnthropicStagePrompt(enriched);
    return this.runOpenAiStagePrompt(enriched);
  }

  private async runAnthropicStagePrompt(params: StagePromptParams): Promise<{ content: string; sessionId?: string }> {
    const apiKey = this.requireAnthropicApiKey();
    const anthropicContext = await loadAiContextConfig(path.join(os.homedir(), '.claude', 'CLAUDE.md'), 'CLAUDE.md', 'anthropic', true);
    const options = this.buildAnthropicStagePromptOptions(params, apiKey, anthropicContext);
    const { query } = await loadAnthropicAgentSdk();
    return this.processAnthropicStageResult(query(options), {
      onProgress: params.onProgress, onProviderSessionId: params.onProviderSessionId,
      ...pickSubAgentCallbacks(params),
    }, params.stage);
  }

  private buildAnthropicStagePromptOptions(
    params: StagePromptParams, apiKey: string, anthropicContext: string
  ): ReturnType<typeof buildAnthropicStageOptions> {
    return buildAnthropicStageOptions({
      prompt: params.prompt, model: this.resolveModelForStage(params.stage, params.modelOverride), apiKey,
      repoDir: params.repoDir,
      systemPrompt: params.systemPrompt, priorStageSummary: params.priorStageSummary,
      anthropicContext, resumeProviderSessionId: params.resumeProviderSessionId,
      jsonSchema: params.jsonSchema,
      structuredOutput: params.structuredOutput,
      readDirs: [...this.resolveScreenshotReadDirs(params.screenshots), ...(params.readDirs ?? [])],
      allowSubAgents: isSubAgentEligible(params.stage, params.delegation),
    });
  }

  private resolveScreenshotReadDirs(screenshots: UiDesignScreenshot[] | undefined): string[] {
    const dirs = [...new Set((screenshots ?? []).map(screenshot => path.dirname(screenshot.path)))];
    if (dirs.length === 0) return dirs;
    const message = `Granting read access to design screenshot directories: ${dirs.join(', ')}`;
    this.presenter.agentLine(ANTHROPIC_AGENT_LABEL, message, 'accent', { logToFile: false });
    appendToLogFile('INFO', message, 'stage-agent');
    return dirs;
  }

  private requireAnthropicApiKey(): string {
    const apiKey = this.configService.get<string>('ai.anthropicApiKey');
    if (!apiKey) throw new ConfigurationError('Anthropic agent backend requires `ai.anthropicApiKey` to be configured.');
    return apiKey;
  }

  private async processAnthropicStageResult(
    session: AsyncIterable<Record<string, unknown>> & { close: () => void },
    callbacks: AnthropicStageCallbacks,
    stage: AgentStageName
  ): Promise<{ content: string; sessionId?: string }> {
    callbacks.onSubAgentDispatches?.(0);
    const drain = createAnthropicStageDrain(callbacks, this.resolvePostResultBudgetMs(stage));
    const { handler, drainAfterResult, onEnd } = drain;
    return drainAnthropicSession({
      session, handler, logResult: true,
      presenter: this.presenter, onProviderSessionId: callbacks.onProviderSessionId, drainAfterResult, onEnd,
    });
  }

  private async runOpenAiStagePrompt(params: StagePromptParams): Promise<{ content: string; sessionId?: string }> {
    const apiKey = this.requireOpenAiApiKey();
    setTracingExportApiKey(apiKey);
    const resolvedModel = this.resolveModelForStage(params.stage, params.modelOverride);
    const { agent, runner, context } = await this.buildOpenAiStageAgent({
      ...pickOpenAiStageAgentOptions(params), apiKey, model: resolvedModel,
    });
    const { content, responseId } = await this.processOpenAiStageResult(
      agent, runner, context, params.prompt, OPENAI_STAGE_MAX_TURNS, params.onProgress,
      buildOpenAiStageRunOptions(params, resolvedModel)
    );
    this.logOpenAiStageResult(responseId);
    return { content, sessionId: responseId };
  }

  private logOpenAiStageResult(responseId: string | undefined): void {
    this.presenter.agentLine(OPENAI_AGENT_LABEL, 'Result extracted via final_output (pass 1)', 'accent');
    if (responseId) this.presenter.agentLine(OPENAI_AGENT_LABEL, `Provider session: ${responseId}`, 'muted');
  }

  private requireOpenAiApiKey(): string {
    const apiKey = this.configService.get<string>('ai.openaiApiKey');
    if (!apiKey) throw new ConfigurationError('OpenAI agent backend requires `ai.openaiApiKey` to be configured.');
    return apiKey;
  }

  private async buildOpenAiStageAgent(
    opts: OpenAiStageAgentOptions,
  ): Promise<{ agent: Agent<OpenAiStageContext>; runner: Runner; context: OpenAiStageContext }> {
    const instructions = await loadOpenAiInstructions(opts);
    return this.buildOpenAiAgentResult(opts, instructions);
  }

  private buildOpenAiAgentResult(
    opts: OpenAiStageAgentOptions, instructions: string,
  ): { agent: Agent<OpenAiStageContext>; runner: Runner; context: OpenAiStageContext } {
    const model = opts.model ?? this.resolveStageModel(opts.stage);
    const agent = new Agent<OpenAiStageContext>({
      name: `wf ${opts.stage} openai agent backend`,
      handoffDescription: 'Uses read-only tools to inspect the repository and answer the current stage prompt.',
      instructions, model, tools: buildOpenAiStageToolset(opts), toolUseBehavior: 'run_llm_again',
      resetToolChoice: true,
      ...buildOpenAiStructuredSettings(resolveOpenAiStageStructuredOutput(opts)),
    });
    const runner = new Runner({ modelProvider: new OpenAIProvider({ apiKey: opts.apiKey }) });
    return { agent, runner, context: { repoDir: opts.repoDir ?? process.cwd() } };
  }

  private accumulateOpenAiStreamEvent({ event, onProgress, progress }: OpenAiStreamEventInput): void {
    const { counts, toolActivity } = progress;
    progress.subAgentDispatches += countOpenAiCompletedDispatches(event, toolActivity.subAgentBriefs);
    logOpenAiSubAgentActivity(event, toolActivity);
    const adapterMessage = formatOpenAiProgressMessage(event)?.message;
    if (onProgress && adapterMessage) onProgress(adapterMessage);
    const usage = extractUsageFromEvent(event);
    if (!usage) return;
    counts.inputTokens += usage.inputTokens;
    counts.outputTokens += usage.outputTokens;
    counts.cachedInputTokens += usage.cachedInputTokens;
  }

  private async drainOpenAiStream(
    streamedRun: AsyncIterable<unknown>,
    onProgress?: StageProgressCallback, onEvent?: (event: unknown) => void
  ): Promise<OpenAiStreamProgress> {
    const progress = createOpenAiStreamProgress();
    for await (const event of streamedRun) {
      onEvent?.(event);
      this.accumulateOpenAiStreamEvent({ event, onProgress, progress });
    }
    return progress;
  }

  private async processOpenAiStageResult(
    agent: Agent<OpenAiStageContext>, runner: Runner, context: OpenAiStageContext,
    input: string, maxTurns: number, onProgress?: StageProgressCallback,
    run?: OpenAiStageRunOptions
  ): Promise<{ content: string; costUsd?: number; responseId?: string }> {
    const streamedRun = await startOpenAiStageStream({ agent, runner, context, input, maxTurns }, run);
    const progress = await this.drainOpenAiStream(streamedRun, onProgress, buildOpenAiEventTap(run));
    run?.onSubAgentDispatches?.(progress.subAgentDispatches);
    run?.onOutstandingSubAgents?.(progress.toolActivity.subAgentBriefs.size);
    if (streamedRun.error) throw new AiProviderError(`OpenAI agent run failed: ${this.extractStreamError(streamedRun.error)}`);
    const costUsd = run?.model ? estimateOpenAiStageCostUsd(run.model, progress.counts) : undefined;
    const content = serializeOpenAiFinalOutput(streamedRun.finalOutput);
    return { content, costUsd, responseId: streamedRun.lastResponseId };
  }

  private async chatTurnOnce(params: ChatTurnParams): Promise<AgentChatTurnResult> {
    const backend = params.backendOverride ?? this.resolveStageBackend(params.stage);
    const provider = params.providerOverride ?? this.resolveStageProvider(params.stage);
    this.logResolvedStageTarget(params.stage, {
      ...(params.providerOverride && { provider: params.providerOverride }),
      ...(params.modelOverride && { model: params.modelOverride }),
    });
    if (backend === 'cli') {
      return provider === 'openai' ? this.codexCliChatTurn(params) : this.cliChatTurn(params);
    }
    if (provider === 'anthropic') {
      return this.anthropicChatTurn(params);
    }
    return this.validateAndReturnOpenAiChat(params);
  }

  async chatTurn(params: ChatTurnParams): Promise<AgentChatTurnResult> {
    try {
      return await this.chatTurnOnce(params);
    } catch (error) {
      if (params.session?.sessionId && isStaleResumeError(error)) return this.chatTurnFresh(params, error);
      if (!isUnavailableModelError(error)) throw error;
      const fallbackModel = this.resolveFallbackModel(params.stage);
      if (!fallbackModel || params.providerOverride) throw error;
      return this.chatTurnWithFallback(params, error, fallbackModel);
    }
  }

  private async chatTurnFresh(params: ChatTurnParams, error: unknown): Promise<AgentChatTurnResult> {
    this.logResumeFallback(params.stage, error, params.session?.sessionId ?? '');
    return this.chatTurnOnce({ ...params, session: undefined });
  }

  private async chatTurnWithFallback(
    params: ChatTurnParams, error: unknown, fallbackModel: string
  ): Promise<AgentChatTurnResult> {
    const cause = (error instanceof Error ? error.message.replaceAll(/\s+/g, ' ') : String(error)).slice(0, 300);
    this.logModelFallback(params.stage, fallbackModel, cause, params.session?.sessionId);
    return this.chatTurnOnce({ ...params, modelOverride: fallbackModel, session: undefined });
  }

  private async validateAndReturnOpenAiChat(params: ChatTurnParams): Promise<AgentChatTurnResult> {
    const result = await this.openAiChatTurn(params);
    requireAiResponseContent(
      { content: result.content, provider: 'openai', model: this.resolveModelForStage(params.stage, params.modelOverride) },
      'AI provider returned an empty chat response'
    );
    return result;
  }

  private async startAnthropicChatSession(
    params: ChatTurnParams, abortController?: AbortController
  ): Promise<AnthropicSession> {
    const apiKey = this.requireAnthropicApiKey();
    const anthropicContext = await loadAiContextConfig(path.join(os.homedir(), '.claude', 'CLAUDE.md'), 'CLAUDE.md', 'anthropic', true);
    const options = buildAnthropicChatOptions({
      prompt: params.userMessage, model: this.resolveModelForStage(params.stage, params.modelOverride), apiKey,
      repoDir: params.repoDir, allowEdits: params.allowEdits, artifactDir: params.artifactDir,
      systemPrompt: params.systemPrompt, anthropicContext, resumeSessionId: params.session?.sessionId,
      structuredOutput: params.structuredOutput, abortController,
    });
    return (await loadAnthropicAgentSdk()).query(options);
  }

  private async anthropicChatTurn(params: ChatTurnParams): Promise<AgentChatTurnResult> {
    if (!params.turnTimeouts) {
      return this.processAnthropicChatResult(await this.startAnthropicChatSession(params), params.session?.sessionId);
    }
    return raceChatTurnBounds({
      turnTimeouts: params.turnTimeouts,
      run: async ({ abortController, touch }) => this.processAnthropicChatResult(
        withSessionActivity(await this.startAnthropicChatSession(params, abortController), touch),
        params.session?.sessionId
      ),
    });
  }

  private async processAnthropicChatResult(
    session: AsyncIterable<Record<string, unknown>> & { close: () => void }, existingSessionId?: string
  ): Promise<AgentChatTurnResult> {
    let costUsd: number | undefined;
    const handler: AnthropicResultHandler = msg => {
      const outcome = extractAnthropicResultMessage(msg);
      if (!outcome) return undefined;
      const rawCost = (msg as { total_cost_usd?: unknown }).total_cost_usd;
      if (typeof rawCost === 'number') costUsd = rawCost;
      return { content: outcome.trim() };
    };
    const result = await drainAnthropicSession({ session, handler, logResult: false, presenter: this.presenter });
    const sessionId = result.sessionId ?? existingSessionId;
    return { content: result.content, costUsd, session: { provider: 'anthropic' as const, sessionId } };
  }

  private async openAiChatTurn(params: ChatTurnParams): Promise<AgentChatTurnResult> {
    const apiKey = this.requireOpenAiApiKey();
    setTracingExportApiKey(apiKey);
    const resolvedModel = this.resolveModelForStage(params.stage, params.modelOverride);
    const { agent, runner, context } = await this.resolveOpenAiChatAgent(params, apiKey, resolvedModel);
    const runStage = (run: OpenAiChatRunOptions = {}) => this.processOpenAiStageResult(
      agent, runner, context, (params.session?.runState ?? params.userMessage) as string,
      OPENAI_CHAT_MAX_TURNS, undefined, { model: resolvedModel, ...run }
    );
    const { content, costUsd } = await runStageWithOptionalBounds(params.turnTimeouts, runStage);
    return this.buildOpenAiChatResult(content, costUsd, agent, runner);
  }

  private async resolveOpenAiChatAgent(
    params: Pick<ChatTurnParams, 'stage' | 'systemPrompt' | 'repoDir' | 'session' | 'structuredOutput' | 'delegation'>,
    apiKey: string,
    model: string
  ): Promise<{ agent: Agent<OpenAiStageContext>; runner: Runner; context: OpenAiStageContext }> {
    const reusableAgent = params.session?.agent as Agent<OpenAiStageContext> | undefined;
    const reusableRunner = params.session?.runner as Runner | undefined;
    if (reusableAgent && reusableRunner) {
      return { agent: reusableAgent, runner: reusableRunner, context: { repoDir: params.repoDir ?? process.cwd() } };
    }
    return this.buildOpenAiStageAgent({
      stage: params.stage, systemPrompt: params.systemPrompt, repoDir: params.repoDir,
      apiKey, structuredOutput: params.structuredOutput, model, delegation: params.delegation,
    });
  }

  private buildOpenAiChatResult(
    content: string,
    costUsd: number | undefined,
    agent: Agent<OpenAiStageContext>,
    runner: Runner
  ): AgentChatTurnResult {
    return { content, costUsd, session: { provider: 'openai' as const, agent, runner } };
  }

  private async runCliStagePrompt(params: StagePromptParams): Promise<{ content: string; sessionId?: string }> {
    assertClaudeCliAvailable();
    return this.runCliRetryLoop(this.buildCliStagePassOpts(params), params.stage, params.resumeProviderSessionId);
  }

  private buildCliStagePassOpts(params: StagePromptParams): CliStagePassOpts {
    const preamble = buildPriorStagePreamble(params.priorStageSummary);
    return {
      stage: params.stage, prompt: params.prompt,
      systemPrompt: preamble ? `${preamble}\n\n${params.systemPrompt}` : params.systemPrompt,
      model: this.resolveModelForStage(params.stage, params.modelOverride), repoDir: params.repoDir,
      jsonSchema: params.structuredOutput
        ? JSON.stringify(params.structuredOutput.schema)
        : params.jsonSchema ?? claudeCliStageResponseSchemas[params.stage],
      resumeProviderSessionId: params.resumeProviderSessionId, onProgress: params.onProgress,
      onProviderSessionId: params.onProviderSessionId, responseValidator: params.responseValidator,
      ...pickSubAgentCallbacks(params), delegation: params.delegation,
      forkSession: params.forkSession, screenshots: params.screenshots, readDirs: params.readDirs,
    };
  }

  private async runGenericCliRetryLoop(
    stage: AgentStageName, initialSessionId: string | undefined, validate: boolean,
    runPass: (sessionId: string | undefined, passNumber: number, schemaIssues?: string) => Promise<CliPassResult>,
    responseValidator?: ResponseValidator, useStageSchema = true
  ): Promise<{ content: string; costUsd?: number; sessionId?: string }> {
    const state = makeCliRetryState(initialSessionId);
    try {
      return await this.executeCliPasses(state, stage, validate, runPass, responseValidator, useStageSchema);
    } catch (error) {
      if (state.sessionId && isAiProviderErrorLike(error)) {
        error.details = { ...error.details, sessionId: state.sessionId };
      }
      throw error;
    }
  }

  private async executeCliPasses(
    state: CliRetryState, stage: AgentStageName, validate: boolean,
    runPass: (sessionId: string | undefined, passNumber: number, schemaIssues?: string) => Promise<CliPassResult>,
    responseValidator?: ResponseValidator, useStageSchema = true
  ): Promise<{ content: string; costUsd?: number; sessionId?: string }> {
    while (true) {
      const passResult = await this.runAndRecordCliPass(state, runPass);
      const outcome = this.tryFinalizeCliPass(
        passResult, stage, state.passNumber, state.sessionId, validate, responseValidator, useStageSchema
      );
      if (outcome.kind === 'completed') return { content: outcome.content, sessionId: outcome.sessionId, costUsd: state.costUsd };
      if (outcome.kind === 'schema-retry' && applySchemaRetry(state, stage, outcome, this.presenter, responseValidator)) continue;
      advanceCliRetryState(state, passResult);
    }
  }

  private async runAndRecordCliPass(
    state: CliRetryState,
    runPass: (sessionId: string | undefined, passNumber: number, schemaIssues?: string) => Promise<CliPassResult>
  ): Promise<CliPassResult> {
    state.passNumber++;
    const passResult = await runPass(state.sessionId, state.passNumber, state.schemaIssues);
    if (passResult.sessionId) state.sessionId = passResult.sessionId;
    if (passResult.costUsd != null) state.costUsd = (state.costUsd ?? 0) + passResult.costUsd;
    return passResult;
  }

  private async runCliRetryLoop(
    passOpts: CliStagePassOpts, stage: AgentStageName, initialSessionId?: string
  ): Promise<{ content: string; costUsd?: number; sessionId?: string }> {
    const subAgentBriefs: SubAgentBriefs = new Map();
    return this.runGenericCliRetryLoop(
      stage, initialSessionId, Boolean(passOpts.jsonSchema),
      (sessionId, passNumber, schemaIssues) =>
        this.runCliStagePass({ ...passOpts, sessionId, passNumber, schemaIssues, subAgentBriefs }),
      passOpts.responseValidator, true
    );
  }

  private tryFinalizeCliPass(
    passResult: CliPassResult, stage: AgentStageName, passNumber: number, sessionId?: string, validate?: boolean,
    responseValidator?: ResponseValidator, useStageSchema = true
  ): CliPassOutcome {
    passResult.schemaExpected = Boolean(validate);
    logCliPassOutcome({ sessionId, passNumber, stalledPasses: 0, lastDiagnostics: [], schemaMisses: 0 }, passResult);
    if (!passResult.result || passResult.source === 'assistant_text') return { kind: 'no-result' };
    this.checkCliMaxTokens(passResult.stopReason, stage);
    const retryOutcome = this.resolveCliSchemaRetry(
      passResult, stage, passNumber, sessionId, validate, responseValidator, useStageSchema
    );
    if (retryOutcome) return retryOutcome;
    this.logCliPassCompletion(passResult, passNumber, sessionId);
    return { kind: 'completed', content: passResult.result.trim(), sessionId };
  }

  private logCliPassCompletion(passResult: CliPassResult, passNumber: number, sessionId?: string): void {
    this.presenter.agentLine(CLI_STAGE_LABEL, `Result extracted via ${passResult.source} (pass ${passNumber})`, 'accent');
    if (sessionId) this.presenter.agentLine(CLI_STAGE_LABEL, `Provider session: ${sessionId}`, 'muted');
  }

  private resolveCliSchemaRetry(
    passResult: CliPassResult,
    stage: AgentStageName,
    passNumber: number,
    sessionId: string | undefined,
    validate: boolean | undefined,
    responseValidator?: ResponseValidator, useStageSchema = true
  ): CliPassOutcome | null {
    if (!validate) return null;
    if (passResult.source === 'structured_output' && (stage !== 'review' || !useStageSchema)) return null;
    if (stage === 'review' && !responseValidator) this.logRawReviewPass(passResult.result);
    if (passResult.source !== 'structured_output') this.logStructuredOutputMissing(passNumber, passResult.source, sessionId);
    return this.buildCliSchemaRetryOutcome(stage, passResult.result, responseValidator, useStageSchema);
  }

  private logRawReviewPass(content: string): void {
    try {
      logRawReviewTrace(parseJsonResponse<unknown>(content));
    } catch {
      appendToLogFile('DEBUG', 'review.trace.raw malformed-json', CLI_STAGE_LABEL);
    }
  }

  private logStructuredOutputMissing(
    passNumber: number,
    source: CliPassResult['source'],
    sessionId: string | undefined
  ): void {
    const message = `cli.structured_output_missing pass=${passNumber} `
      + `source=${source ?? 'none'} session=${sessionId ?? 'none'}`;
    appendToLogFile('WARN', message, CLI_STAGE_LABEL);
  }

  private buildCliSchemaRetryOutcome(
    stage: AgentStageName, content = '', responseValidator?: ResponseValidator, useStageSchema = true
  ): CliPassOutcome | null {
    if (!responseValidator && !useStageSchema) {
      return { kind: 'schema-retry', content, issues: 'Structured output was not returned' };
    }
    const issues = resolveResponseIssues(stage, content, responseValidator);
    return issues ? { kind: 'schema-retry', content, issues } : null;
  }

  private checkCliMaxTokens(stopReason: string | undefined, stage: AgentStageName): void {
    if (stopReason !== 'max_tokens') return;
    throw new AiProviderError(
      `CLI response was truncated due to output token limit — the model ran out of space before `
      + `completing the response. Reduce prompt/context size or switch to provider-backed OpenAI if you need a larger output budget.`,
      { stopReason, stage }, true, 'truncation'
    );
  }

  private async runCliStagePass(
    opts: CliStagePassOpts & { passNumber: number; schemaIssues?: string; subAgentBriefs?: SubAgentBriefs }
  ): Promise<CliPassResult> {
    const isResume = this.isCliResumePass(opts);
    if (!isResume) opts.subAgentBriefs?.clear();
    const retryPrompt = opts.jsonSchema ? cliRetryPrompt : cliChatRetryPrompt;
    const retryWithIssues = opts.schemaIssues ? `${retryPrompt}\nValidation errors: ${opts.schemaIssues}` : retryPrompt;
    const prompt = isResume && opts.passNumber > 1
      ? retryWithIssues
      : buildClaudeStdinPrompt({ prompt: opts.prompt, screenshots: opts.screenshots });
    const args = this.buildCliStagePassArgs(opts, prompt, isResume);
    const result = await this.processCliStagePassMessages(opts, args, prompt);
    result.schemaExpected = Boolean(opts.jsonSchema);
    return result;
  }

  private isCliResumePass(opts: CliStagePassOpts & { passNumber: number }): boolean {
    return Boolean((opts.passNumber > 1 && opts.sessionId) || (opts.passNumber === 1 && opts.resumeProviderSessionId));
  }

  private buildCliStagePassArgs(
    opts: CliStagePassOpts & { passNumber: number }, prompt: string, isResume: boolean
  ): ReturnType<typeof buildCliArgs> {
    return buildCliArgs({
      prompt, appendSystemPrompt: opts.systemPrompt, model: opts.model,
      cwd: opts.repoDir ?? process.cwd(),
      tools: this.resolveCliStagePassTools(opts.stage, opts.delegation, opts.repoDir),
      permissionMode: 'plan', sessionId: isResume ? opts.sessionId : undefined,
      jsonSchema: opts.jsonSchema, forkSession: opts.passNumber === 1 ? opts.forkSession : undefined,
      screenshots: opts.screenshots, addDirs: opts.readDirs?.length ? opts.readDirs : undefined,
      agents: isSubAgentEligible(opts.stage, opts.delegation) ? renderClaudeCliAgents() : undefined,
    });
  }

  private resolveCliInspectionTools(repoDir?: string): string[] {
    return repoDir ? ['Read', 'Glob', 'Grep', 'Bash', 'Skill'] : [];
  }

  private resolveCliStagePassTools(stage: AgentStageName, delegation?: DelegationMode, repoDir?: string): string[] {
    const inspectionTools = this.resolveCliInspectionTools(repoDir);
    if (!isSubAgentEligible(stage, delegation) || inspectionTools.length === 0) return inspectionTools;
    return [...inspectionTools, ...subAgentTools];
  }

  private async processCliStagePassMessages(
    opts: CliStagePassOpts & { passNumber: number },
    args: ReturnType<typeof buildCliArgs>,
    prompt: string
  ): Promise<CliPassResult> {
    const result = await this.streamCliPass(opts, args, prompt);
    opts.onSubAgentDispatches?.(result.subAgentDispatches);
    opts.onOutstandingSubAgents?.(result.outstandingSubAgents);
    return result;
  }

  private async streamCliPass(
    opts: CliStagePassOpts & { passNumber: number; subAgentBriefs?: SubAgentBriefs },
    args: ReturnType<typeof buildCliArgs>, prompt: string
  ): Promise<CliPassResult> {
    return processCliPassMessages(
      args, opts.repoDir ?? process.cwd(), prompt,
      this.resolveStageTimeoutMs(opts.stage),
      this.resolveStageInactivityTimeoutMs(opts.stage),
      {
        onProgress: opts.onProgress, onProviderSessionId: opts.onProviderSessionId,
        untaggedProgress: opts.stage === 'plan', subAgentBriefs: opts.subAgentBriefs,
      }
    );
  }

  private buildCodexPrompt(params: StagePromptParams): string {
    const preamble = buildPriorStagePreamble(params.priorStageSummary);
    const schemaSection = params.structuredOutput ? '' : buildCodexSchemaSection(params.stage);
    const screenshotPaths = params.screenshots?.length
      ? `\n\n${formatUiDesignScreenshotPathsPromptSection(params.screenshots.map(s => s.path))}`
      : '';
    return `${preamble ? preamble + '\n\n' : ''}${params.systemPrompt}\n\n${params.prompt}${schemaSection}${screenshotPaths}`;
  }

  private resolveCodexStageJsonSchema(params: StagePromptParams): string | undefined {
    if (!params.structuredOutput) return params.jsonSchema ?? this.resolveStageJsonSchema(params.stage);
    const serialized = serializeOpenAiJsonSchema(params.structuredOutput.schema);
    if (!serialized) throw new AiProviderError(`Structured output schema for '${params.structuredOutput.name}' cannot be normalized — schema root must be a JSON Schema object.`, { name: params.structuredOutput.name }, false, 'config');
    return serialized;
  }

  private async runCodexCliStagePrompt(params: StagePromptParams): Promise<{ content: string; sessionId?: string }> {
    assertCodexCliAvailable();
    const model = this.resolveModelForStage(params.stage, params.modelOverride);
    const repoDir = params.repoDir ?? process.cwd();
    return this.runCodexRetryLoop({
      stage: params.stage, model, repoDir, initialPrompt: this.buildCodexPrompt(params),
      initialSessionId: params.resumeProviderSessionId, onProgress: params.onProgress,
      wallClockMs: this.resolveStageTimeoutMs(params.stage),
      inactivityMs: this.resolveStageInactivityTimeoutMs(params.stage),
      jsonSchema: this.resolveCodexStageJsonSchema(params),
      responseValidator: params.responseValidator,
      onSubAgentDispatches: params.onSubAgentDispatches, delegation: params.delegation,
      onProviderSessionId: params.onProviderSessionId,
    });
  }

  private async runCodexStagePass(
    opts: CodexPassOpts
  ): Promise<{ content: string; sessionId?: string; costUsd?: number }> {
    const schemaPath = await this.createCodexSchemaFile(opts.jsonSchema);
    return this.executeCodexStagePassWithCleanup(opts, schemaPath);
  }

  private async executeCodexStagePassWithCleanup(
    opts: CodexPassOpts,
    schemaPath?: string,
  ): Promise<{ content: string; sessionId?: string; costUsd?: number }> {
    let rolePath: string | undefined;
    try {
      rolePath = await this.writeCodexInvestigatorRoleFile(opts.stage, opts.delegation);
      const args = this.buildCodexStageArgs(opts, schemaPath, rolePath);
      return await this.executeCodexStagePass(opts, args);
    } finally {
      if (schemaPath) await fs.rm(schemaPath, { force: true });
      if (rolePath) await fs.rm(rolePath, { force: true });
    }
  }

  private executeCodexStagePass(
    opts: CodexPassOpts,
    args: string[],
  ): Promise<{ content: string; sessionId?: string; costUsd?: number }> {
    return processCodexStageResult(args, opts.repoDir, opts.prompt, opts.stage, this.presenter, {
      sessionId: opts.sessionId, model: opts.model, onProgress: opts.onProgress,
      wallClockMs: opts.wallClockMs, inactivityMs: opts.inactivityMs,
      onSubAgentDispatches: opts.onSubAgentDispatches, onProviderSessionId: opts.onProviderSessionId,
    });
  }

  private async createCodexSchemaFile(schema?: string): Promise<string | undefined> {
    if (!schema) return undefined;
    const schemaPath = codexTempFilePath('wf-codex-schema', 'json');
    await fs.writeFile(schemaPath, schema, 'utf8');
    return schemaPath;
  }

  private async writeCodexInvestigatorRoleFile(
    stage: AgentStageName,
    delegation?: DelegationMode
  ): Promise<string | undefined> {
    if (!isSubAgentEligible(stage, delegation)) return undefined;
    const rolePath = codexTempFilePath('wf-codex-role', 'toml');
    await fs.writeFile(rolePath, renderCodexRoleToml(), 'utf8');
    return rolePath;
  }

  private buildCodexStageArgs(
    opts: { prompt: string; model: string; repoDir: string; sessionId?: string },
    outputSchemaPath?: string, rolePath?: string,
  ): string[] {
    const configOverrides = rolePath ? renderCodexRoleConfigArgs(rolePath) : undefined;
    return buildCodexCliArgs({ ...opts, cwd: opts.repoDir, outputSchemaPath, configOverrides });
  }

  private async runCodexRetryLoop(
    opts: Omit<CodexPassOpts, 'prompt' | 'sessionId'> & {
      initialPrompt: string; initialSessionId?: string; responseValidator?: ResponseValidator;
    }
  ): Promise<{ content: string; sessionId?: string; costUsd?: number }> {
    const passBase = this.buildCodexPassBase(opts);
    let sessionId = opts.initialSessionId;
    const pass1 = await this.runCodexStagePass({ ...passBase, prompt: opts.initialPrompt, sessionId });
    if (pass1.sessionId) sessionId = pass1.sessionId;
    return this.finishCodexRetryLoop(opts, passBase, sessionId, pass1);
  }

  private buildCodexPassBase(opts: {
    stage: AgentStageName; model: string; repoDir: string; onProgress?: StageProgressCallback;
    responseValidator?: ResponseValidator; wallClockMs?: number; inactivityMs?: number; jsonSchema?: string;
    onSubAgentDispatches?: SubAgentDispatchCallback; delegation?: DelegationMode;
    onProviderSessionId?: ProviderSessionIdCallback;
  }): CodexPassBase {
    return {
      stage: opts.stage, model: opts.model, repoDir: opts.repoDir, onProgress: opts.onProgress,
      responseValidator: opts.responseValidator, wallClockMs: opts.wallClockMs,
      inactivityMs: opts.inactivityMs, jsonSchema: opts.jsonSchema,
      onSubAgentDispatches: opts.onSubAgentDispatches, delegation: opts.delegation,
      onProviderSessionId: opts.onProviderSessionId,
    };
  }

  private async finishCodexRetryLoop(
    opts: { stage: AgentStageName; responseValidator?: ResponseValidator },
    passBase: CodexPassBase, sessionId: string | undefined,
    pass1: { content: string; sessionId?: string; costUsd?: number },
  ): Promise<{ content: string; sessionId?: string; costUsd?: number }> {
    if ((!passBase.jsonSchema && !opts.responseValidator) || !stageResponseSchemas[opts.stage]) return pass1;
    const issues1 = resolveResponseIssues(opts.stage, pass1.content, opts.responseValidator);
    if (!issues1) return { content: pass1.content, sessionId, costUsd: pass1.costUsd };
    if (!sessionId) return throwCodexParseError(
      opts.stage, pass1.content, issues1, sessionId, opts.responseValidator
    );
    return this.runCodexSchemaRetry(
      passBase, opts.stage, issues1, sessionId, pass1.content, pass1.costUsd, opts.responseValidator
    );
  }

  private async runCodexRetryPass(
    passBase: CodexPassBase, issues1: string, sessionId: string, invalidContent: string
  ): Promise<{ content: string; sessionId?: string; costUsd?: number }> {
    try {
      return await this.runCodexStagePass({ ...passBase, prompt: buildCodexRetryPrompt(issues1), sessionId });
    } catch (error) {
      if (isNonRetryableCodexError(error)) throw error;
      return { content: invalidContent, sessionId };
    }
  }

  private async runCodexSchemaRetry(
    passBase: CodexPassBase, stage: AgentStageName, issues1: string, sessionId: string,
    invalidContent: string, pass1CostUsd?: number, responseValidator?: ResponseValidator
  ): Promise<{ content: string; sessionId?: string; costUsd?: number }> {
    this.presenter.agentLine(CODEX_STAGE_LABEL, 'Pass 1: schema miss — retrying', 'warning');
    const pass2 = await this.runCodexRetryPass(passBase, issues1, sessionId, invalidContent);
    const finalSessionId = pass2.sessionId ?? sessionId;
    const costUsd = pass1CostUsd == null && pass2.costUsd == null
      ? undefined
      : (pass1CostUsd ?? 0) + (pass2.costUsd ?? 0);
    const issues2 = resolveResponseIssues(stage, pass2.content, responseValidator);
    if (!issues2) return { content: pass2.content, sessionId: finalSessionId, costUsd };
    return throwCodexParseError(stage, pass2.content, issues2, finalSessionId, responseValidator);
  }

  private async sendCliReviewEpilogue(params: {
    sessionId: string;
    repoDir: string;
    systemPrompt: string;
    priorStageSummary?: string;
  }): Promise<{ sent: true } | { sent: false; reason: string }> {
    const model = this.resolveStageModel('review');
    const provider = this.resolveStageProvider('review');
    this.logResolvedStageTarget('review');
    return provider === 'openai'
      ? this.sendCodexEpilogue(params.sessionId, params.repoDir, model)
      : this.sendClaudeEpilogue(
          params.sessionId, params.repoDir, model, params.systemPrompt, params.priorStageSummary
        );
  }

  private async sendCodexEpilogue(
    sessionId: string, repoDir: string, model: string
  ): Promise<{ sent: true } | { sent: false; reason: string }> {
    const args = buildCodexCliArgs({
      prompt: cliEpiloguePrompt, sessionId, model, cwd: repoDir,
    });
    const stream = spawnCodex(args, repoDir, cliEpiloguePrompt, undefined, this.resolveReviewEpilogueTimeoutMs());
    for await (const message of stream) {
      if (message.is_error) return { sent: false, reason: extractCliDiagnostic(message) ?? 'CLI error' };
    }
    return { sent: true };
  }

  private async sendClaudeEpilogue(
    sessionId: string, repoDir: string, model: string, systemPrompt: string, priorStageSummary?: string
  ): Promise<{ sent: true } | { sent: false; reason: string }> {
    const preamble = buildPriorStagePreamble(priorStageSummary);
    const appendSystemPrompt = this.buildClaudeEpilogueSystemPrompt(systemPrompt, preamble);
    const args = this.buildClaudeEpilogueArgs({ sessionId, repoDir, model, appendSystemPrompt });
    const stream = spawnCli(args, repoDir, cliEpiloguePrompt, undefined,
      this.resolveReviewEpilogueTimeoutMs(), undefined, { wallClock: 'stages.review.epilogueTimeoutMs' });
    for await (const message of stream) {
      if (message.is_error) return { sent: false, reason: extractCliDiagnostic(message) ?? 'CLI error' };
    }
    return { sent: true };
  }

  private buildClaudeEpilogueArgs(opts: {
    sessionId: string;
    repoDir: string;
    model: string;
    appendSystemPrompt: string;
  }): ReturnType<typeof buildCliArgs> {
    return buildCliArgs(this.buildClaudeEpilogueArgOptions(opts));
  }

  private buildClaudeEpilogueSystemPrompt(systemPrompt: string, preamble: string): string {
    return preamble ? `${preamble}\n\n${systemPrompt}` : systemPrompt;
  }

  private buildClaudeEpilogueArgOptions(
    opts: { sessionId: string; repoDir: string; model: string; appendSystemPrompt: string }
  ): Parameters<typeof buildCliArgs>[0] {
    return {
      prompt: cliEpiloguePrompt,
      appendSystemPrompt: opts.appendSystemPrompt,
      model: opts.model,
      sessionId: opts.sessionId,
      cwd: opts.repoDir,
      permissionMode: 'plan',
      tools: this.resolveCliInspectionTools(opts.repoDir),
      jsonSchema: undefined,
      forkSession: true,
    };
  }

  private resolveReviewEpilogueTimeoutMs(): number {
    return this.configService.get<number>('stages.review.epilogueTimeoutMs', CLI_REVIEW_EPILOGUE_TIMEOUT_MS);
  }

  private async cliChatTurn(
    params: ChatTurnParams
  ): Promise<{ content: string; costUsd?: number; session: AgentChatSession }> {
    assertClaudeCliAvailable();
    const result = await this.runCliChatRetryLoop(
      this.buildCliChatPassOpts(params), params.stage, params.session?.sessionId,
    );
    return { content: result.content, costUsd: result.costUsd, session: { provider: 'anthropic' as const, backend: 'cli', sessionId: result.sessionId } };
  }

  private buildCliChatPassOpts(params: ChatTurnParams): CliChatPassOpts {
    return {
      stage: params.stage, userMessage: params.userMessage, systemPrompt: params.systemPrompt,
      model: this.resolveModelForStage(params.stage, params.modelOverride), repoDir: params.repoDir,
      initialSessionId: params.session?.sessionId,
      allowEdits: params.allowEdits, artifactDir: params.artifactDir,
      turnTimeouts: params.turnTimeouts,
      responseValidator: params.responseValidator,
      jsonSchema: params.structuredOutput ? JSON.stringify(params.structuredOutput.schema) : params.jsonSchema,
    };
  }

  private buildCodexChatPrompt(params: ChatTurnParams): string {
    return params.systemPrompt + '\n\n' + params.userMessage;
  }

  private buildCodexCliChatResult(result: {
    content: string; costUsd?: number; sessionId?: string;
  }): AgentChatTurnResult {
    return {
      content: result.content,
      costUsd: result.costUsd,
      session: { provider: 'openai' as const, backend: 'cli', sessionId: result.sessionId },
    };
  }

  private buildCodexCliChatRunOptions(params: ChatTurnParams) {
    return {
      stage: params.stage, delegation: params.delegation,
      model: this.resolveModelForStage(params.stage, params.modelOverride),
      repoDir: params.repoDir ?? process.cwd(),
      initialPrompt: this.buildCodexChatPrompt(params), initialSessionId: params.session?.sessionId,
      responseValidator: params.responseValidator,
      wallClockMs: params.turnTimeouts?.wallClockMs ?? this.resolveStageTimeoutMs(params.stage),
      inactivityMs: params.turnTimeouts?.inactivityMs
        ?? this.resolveStageInactivityTimeoutMs(params.stage),
      jsonSchema: params.structuredOutput
        ? serializeOpenAiJsonSchema(params.structuredOutput.schema)
        : params.jsonSchema,
    };
  }

  private async codexCliChatTurn(
    params: ChatTurnParams
  ): Promise<{ content: string; costUsd?: number; session: AgentChatSession }> {
    assertCodexCliAvailable();
    const result = await this.runCodexRetryLoop(this.buildCodexCliChatRunOptions(params));
    return this.buildCodexCliChatResult(result);
  }

  private async runCliChatRetryLoop(
    passOpts: CliChatPassOpts, stage: AgentStageName, initialSessionId?: string
  ): Promise<{ content: string; costUsd?: number; sessionId?: string }> {
    return this.runGenericCliRetryLoop(
      stage, initialSessionId, Boolean(passOpts.jsonSchema),
      (sessionId, passNumber) => this.runCliChatPass({ ...passOpts, sessionId, passNumber }),
      passOpts.responseValidator, false
    );
  }

  private buildCliChatPassArgs(
    opts: CliChatPassOpts & { sessionId?: string; passNumber: number }, prompt: string, isResume: boolean
  ): ReturnType<typeof buildCliArgs> {
    const canEdit = Boolean(opts.allowEdits && opts.repoDir);
    const inspectionTools = this.resolveCliInspectionTools(opts.repoDir);
    return buildCliArgs({
      prompt, appendSystemPrompt: opts.systemPrompt, model: opts.model, cwd: opts.repoDir ?? process.cwd(),
      sessionId: isResume ? opts.sessionId : opts.initialSessionId,
      tools: canEdit ? [...inspectionTools, 'Edit', 'Write'] : inspectionTools,
      permissionMode: canEdit ? 'acceptEdits' : 'plan', jsonSchema: opts.jsonSchema,
      addDirs: canEdit && opts.artifactDir ? [opts.artifactDir] : undefined,
    });
  }

  private async runCliChatPass(
    opts: CliChatPassOpts & { sessionId?: string; passNumber: number }
  ): Promise<CliPassResult> {
    const isResume = opts.passNumber > 1 && opts.sessionId;
    const retryPrompt = opts.jsonSchema ? cliRetryPrompt : cliChatRetryPrompt;
    const prompt = isResume ? retryPrompt : opts.userMessage;
    const resolvedRepoDir = opts.repoDir ?? process.cwd();
    const args = this.buildCliChatPassArgs(opts, prompt, Boolean(isResume));
    const pass = await processCliPassMessages(args, resolvedRepoDir, prompt,
      opts.turnTimeouts?.wallClockMs ?? this.resolveStageTimeoutMs(opts.stage),
      opts.turnTimeouts?.inactivityMs ?? this.resolveStageInactivityTimeoutMs(opts.stage));
    if (opts.turnTimeouts && pass.timeoutSubtype) throwBoundedChatTimeout(pass, opts.passNumber);
    return pass;
  }
}
