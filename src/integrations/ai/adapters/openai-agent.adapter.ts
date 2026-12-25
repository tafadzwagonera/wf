import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiProviderError, ConfigurationError, ExecutionError, ValidationError } from '../../../common/utils/errors';
import { isWithinRoot, resolveWritablePath as resolveWritableAbsolutePath } from '../../../common/utils/path-within-root';
import { DIFF_LINE_CAP, findLineNumber, formatEditDiffLines, type EditDiffText } from '../../../common/utils/edit-diff-lines';
import { formatPlanRisks } from '../../../common/utils/plan-risk';
import { planStepDescriptions } from '../../../common/utils/plan-steps';
import {
  Agent,
  MaxTurnsExceededError,
  ModelBehaviorError,
  OpenAIProvider,
  Runner,
  RunContext,
  SystemError,
  ToolCallError,
  ToolTimeoutError,
  UserError,
  setTracingExportApiKey,
  tool,
} from '@openai/agents';
import type { StreamedRunResult, RunState } from '@openai/agents';
import { OpenAIResponsesCompactionSession } from '@openai/agents-openai';
import { raceChatTurnBounds, resolveStageTurnTimeouts } from '../turn-bounds';
import { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { colors } from '../../../common/presentation/theme';
import { estimateLlmCostUsd, formatLlmCostLine } from '../llm-cost';
import { appendToLogFile } from '../../../common/logger/log-file-writer';
import * as fs from 'node:fs/promises';
import { exec } from 'node:child_process';
import { glob } from 'glob';
import OpenAI from 'openai';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type {
  TicketArtifact,
  PlanArtifact,
  ImplementerOptions,
  ImplementerBackend,
  VerificationScript,
  VerificationOutcome,
} from '../../../common/types/agent.schema';
import { buildFinalMessageField } from './final-message';
import { resolveSkippedSteps, printVerificationReport, STALL_THRESHOLD } from './verification-report';
import {
  buildVerificationCommandOrder,
  buildVerificationProgressSignal,
  countDiagnosticLines,
  extractVerificationErrorClasses,
  type ImplementProgressVerificationSnapshot,
} from '../../../common/utils/implement-verification';
import { loadAiContextConfig } from './load-ai-context-config';
import {
  DEFAULT_OPENAI_MODEL,
  DEFAULT_OPENAI_MECHANICAL_MODEL,
  resolveModelRouting,
  normalizeCommand,
  buildAllowedCommands,
  stripRepoPrefix,
  isGlobPattern,
  buildBehavioralContext,
  buildTaskBrief,
  buildImplementerRulesSection,
  redGreenWorkflowInstruction,
  noChangeInstruction,
  planProblemInstruction,
  collectPlanProblems,
  parseNoChangeDeclarations,
  acceptNoChangeDeclarations,
  type BuildPlanContextParams,
} from './shared-routing';
import { TDD_SKILL_ID } from '../../../skills/skill-content';
import { buildSkillPromptFragment } from '../../../skills';
import { buildUiDesignComplianceSystemPromptSection } from '../prompt-fragments';
import type { ResolutionPlan } from '../ai.service';
import type { PlanProblem, ProviderSessionIdCallback } from '../../../common/types/agent.schema';
import { isStaleResumeError } from '../stale-resume-error';

const execAsync = promisify(exec);
const MAX_BUFFER_IN_BYTES = 1024 * 1024 * 10;
const MAX_GREP_LINE_LENGTH = 500;
const MAX_READ_LINES = 200;
export const OPENAI_AGENT_LABEL = 'openai-agent';
const MAX_VERIFICATION_OUTPUT_LINES = 200;
const COMPACTION_INPUT_TOKEN_CEILING = 80_000;
const STATE_PRUNING_TOKEN_CEILING = 120_000;
const DEFAULT_RETRY_DELAY_IN_MS = 30_000;
const STATE_PRUNING_KEEP_TAIL_ITEMS = 20;
const MAX_CONSECUTIVE_RATE_LIMIT_RETRIES = 5;
const MAX_CONTINUATION_PASSES = 15;
const MAX_CONSECUTIVE_IDLE_PASSES = 3;

const shellEscape = (value: string): string => "'" + value.replaceAll("'", String.raw`'\''`) + "'";

type WorkspaceRoot = { name: string; root: string };

type OpenAiImplementerContext = {
  repoDir: string;
  readRoots: WorkspaceRoot[];
  allowedVerificationCommands: Set<string>;
};

type ValidationFailure = { path: string; error: string; line?: number };

type ToolMutableState = {
  fileChangeStatus: Map<string, 'created' | 'updated' | 'deleted'>;
  changedFilesSinceLastVerification: Set<string>;
  validationFailures: ValidationFailure[];
  fileChangeEvents: number;
};

type VerifyCommandState = {
  verificationCommandOrder: Map<string, number>;
  previousSnapshot: ImplementProgressVerificationSnapshot | undefined;
  changedFiles: Set<string>;
  verificationScripts: VerificationScript[];
  verificationOutcomes: VerificationOutcome[];
  keepAlive: <T>(work: Promise<T>) => Promise<T>;
};

export type OpenAiUsageSummary = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  compacted: boolean;
};

type RawResponseUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  inputTokensDetails?: { cachedTokens?: number; cached_tokens?: number };
  requestUsageEntries?: Array<{ endpoint?: string }>;
};

type StreamLoopState = {
  usageSummary: OpenAiUsageSummary;
  fileChangeStatus: Map<string, string>;
  lastObservedInputTokens: number;
  consecutiveRateLimitAttempts: number;
  eventsInSegment: number;
  reportResponseId: (event: unknown) => void;
  touch: () => void;
  restartClock: () => void;
  readonly fileChangeEvents: number;
};

type StreamRunConfig = {
  runner: Runner;
  agent: Agent<OpenAiImplementerContext>;
  context: OpenAiImplementerContext;
  signal?: AbortSignal;
  compaction: OpenAIResponsesCompactionSession;
};

type RunItemShape = {
  type?: string;
  name?: string;
  status?: string;
  content?: Array<{ text?: string }>;
  rawItem?: {
    type?: string;
    name?: string;
    callId?: string;
    arguments?: string;
    content?: Array<{ text?: string }>;
  };
  output?: unknown;
};

type AgentClassification = { label: string; detail: string; recoverable: boolean };

type ExecError = { stdout?: string; stderr?: string; message?: string; code?: number };

type OaiAgent = Agent<OpenAiImplementerContext>;

type OaiStreamedRun = StreamedRunResult<OpenAiImplementerContext, OaiAgent>;

type GenerateAndVerifyParams = {
  ticket: TicketArtifact;
  planArtifact: PlanArtifact;
  verificationScripts: VerificationScript[];
  repoFiles: string[];
  contextFiles?: string[];
  repoName: string;
  trackedFilePaths: string[];
  conventionsSection?: string;
  skillNames?: string[];
  figmaContextSection?: string;
  uiDesignScreenshotPaths?: string[];
  assumptionEvidence?: string;
};

const findSafePruneIndex = (
  items: Array<Record<string, unknown>>,
  desiredCut: number
): number => {
  let cutIndex = desiredCut;
  while (cutIndex > 0) {
    const rawItem = items[cutIndex]?.rawItem as Record<string, unknown> | undefined;
    if (rawItem?.type === 'function_call') {
      cutIndex--;
      continue;
    }
    break;
  }
  return cutIndex;
};

const buildPruneSummary = (cutIndex: number, fileChangeStatus: Map<string, string>): string => {
  const changed = [...fileChangeStatus.entries()].map(([p, s]) => `${p} (${s})`).join(', ');
  return [
    `[Context pruned: ${cutIndex} earlier items removed to stay within context limits.]`,
    changed ? `Files changed so far: ${changed}` : '',
    'Continue from where you left off. Do not re-read files you have already edited unless needed.',
  ].filter(Boolean).join('\n');
};

const extractPrunableItems = (state: unknown): Array<Record<string, unknown>> | undefined => {
  const rec = state as Record<string, unknown> | undefined;
  const items = Array.isArray(rec?._generatedItems)
    ? (rec._generatedItems as Array<Record<string, unknown>>)
    : undefined;
  return items && items.length > STATE_PRUNING_KEEP_TAIL_ITEMS ? items : undefined;
};

const pruneStateIfNeeded = (
  state: unknown,
  lastObservedInputTokens: number,
  fileChangeStatus: Map<string, string>
): number => {
  if (lastObservedInputTokens < STATE_PRUNING_TOKEN_CEILING) return 0;
  const items = extractPrunableItems(state);
  if (!items) return 0;
  const cutIndex = findSafePruneIndex(items, items.length - STATE_PRUNING_KEEP_TAIL_ITEMS);
  if (cutIndex <= 0) return 0;
  const summary = buildPruneSummary(cutIndex, fileChangeStatus);
  items.splice(0, cutIndex, { rawItem: { role: 'user', content: summary }, type: 'message' });
  return cutIndex;
};

const truncateOutput = (output: string, maxLines: number): string => {
  const lines = output.split('\n');
  if (lines.length <= maxLines) return output;
  const kept = lines.slice(-maxLines);
  return `[... ${lines.length - maxLines} lines truncated — showing last ${maxLines} lines ...]\n${kept.join('\n')}`;
};

const deduplicateRoots = (roots: WorkspaceRoot[]): WorkspaceRoot[] => {
  const unique: WorkspaceRoot[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const key = `${root.name}:${root.root}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(root);
  }
  return unique;
};

const toWorkspaceRoots = (repoDir: string, additionalRepoDirs: string[]): WorkspaceRoot[] => {
  const roots = [
    { name: path.basename(path.resolve(repoDir)), root: path.resolve(repoDir) },
    ...additionalRepoDirs.map(dir => ({
      name: path.basename(path.resolve(dir)),
      root: path.resolve(dir),
    })),
  ];
  return deduplicateRoots(roots);
};

const matchRootPrefix = (segments: string[], roots: WorkspaceRoot[]): string | undefined => {
  const [prefix, ...rest] = segments;
  const matched = roots.find(r => r.name === prefix);
  return matched && rest.length > 0 ? path.resolve(matched.root, rest.join(path.sep)) : undefined;
};

const resolveRepoPrefixedPath = (requestedPath: string, roots: WorkspaceRoot[], defaultRoot: string): string => {
  const trimmed = requestedPath.trim();
  if (!trimmed) throw new ValidationError('File path is required.');
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed);
  const segments = trimmed.split(/[\\/]/).filter(Boolean);
  return matchRootPrefix(segments, roots) ?? path.resolve(defaultRoot, trimmed);
};

const resolveReadablePath = (requestedPath: string, ctx: OpenAiImplementerContext): string => {
  const abs = resolveRepoPrefixedPath(requestedPath, ctx.readRoots, ctx.repoDir);
  if (!ctx.readRoots.some(r => isWithinRoot(abs, r.root))) {
    throw new ValidationError(`Read path is outside the allowed workspace roots: ${requestedPath}`, { path: requestedPath });
  }
  return abs;
};

const resolveWritablePath = (requestedPath: string, ctx: OpenAiImplementerContext): string =>
  resolveWritableAbsolutePath(
    resolveRepoPrefixedPath(requestedPath, ctx.readRoots, ctx.repoDir),
    ctx.readRoots[0]?.root ?? ctx.repoDir,
    requestedPath,
  );

const getToolContext = (runContext: RunContext<unknown> | undefined): OpenAiImplementerContext => {
  const ctx = runContext?.context as OpenAiImplementerContext | undefined;
  if (!ctx) throw new ExecutionError('OpenAI agent tool context is missing.');
  return ctx;
};

const parseResponseUsage = (response: unknown): OpenAiUsageSummary | null => {
  const usage = (response as Record<string, unknown> | null)?.usage as RawResponseUsage | undefined;
  if (!usage) return null;
  const cached = usage.inputTokensDetails?.cachedTokens ?? usage.inputTokensDetails?.cached_tokens ?? 0;
  const compacted = usage.requestUsageEntries?.some(e => e.endpoint === 'responses.compact') ?? false;
  return {
    inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0,
    totalTokens: usage.totalTokens ?? 0, cachedInputTokens: cached, compacted,
  };
};

const extractResponseDone = (event: unknown): Record<string, unknown> | null => {
  if (!event || typeof event !== 'object' || !('type' in event)) return null;
  if ((event as { type?: string }).type !== 'raw_model_stream_event') return null;
  const raw = event as { data?: { type?: string; response?: unknown } };
  return raw.data?.type === 'response_done' ? (raw.data.response ?? null) as Record<string, unknown> | null : null;
};

export const createResponseIdReporter = (onProviderSessionId?: ProviderSessionIdCallback) => {
  let lastReported: string | undefined;
  return (event: unknown): void => {
    const responseId = extractResponseDone(event)?.id;
    if (!onProviderSessionId || typeof responseId !== 'string' || responseId === lastReported) return;
    lastReported = responseId;
    onProviderSessionId(responseId);
  };
};

export const extractUsageFromEvent = (event: unknown): OpenAiUsageSummary | null => {
  const response = extractResponseDone(event);
  return response ? parseResponseUsage(response) : null;
};

const classifyByStatus = (
  status: number | undefined,
  error: unknown
): AgentClassification | null => {
  if (status === 429) {
    return { label: 'Rate limited', detail: error instanceof Error ? error.message : 'Too many requests (429)', recoverable: true };
  }
  if (status === 401 || status === 403) {
    return { label: 'Authentication error', detail: error instanceof Error ? error.message : `Authentication failed (${status})`, recoverable: false };
  }
  return null;
};

const classifyHttpStatusError = (error: unknown): AgentClassification | null => {
  if (!error || typeof error !== 'object' || !('status' in error)) return null;
  return classifyByStatus((error as { status?: number }).status, error);
};

const classifySdkError = (error: unknown): AgentClassification | null => {
  if (error instanceof MaxTurnsExceededError) return { label: 'Max turns exceeded', detail: error.message, recoverable: false };
  if (error instanceof ToolTimeoutError) return { label: 'Tool timeout', detail: error.message, recoverable: true };
  if (error instanceof ToolCallError) return { label: 'Tool call error', detail: error.message, recoverable: true };
  if (error instanceof ModelBehaviorError) return { label: 'Model behavior error', detail: error.message, recoverable: false };
  if (error instanceof UserError) return { label: 'User error', detail: error.message, recoverable: false };
  if (error instanceof SystemError) return { label: 'System error', detail: error.message, recoverable: false };
  return null;
};

export const classifyAgentError = (error: unknown): AgentClassification => {
  const sdk = classifySdkError(error);
  if (sdk) return sdk;
  const http = classifyHttpStatusError(error);
  if (http) return http;
  if (error instanceof Error && /rate limit/i.test(error.message)) {
    return { label: 'Rate limited', detail: error.message, recoverable: true };
  }
  return { label: 'Unknown error', detail: error instanceof Error ? error.message : 'unknown error', recoverable: false };
};

export const parseRetryDelayMs = (error: unknown): number => {
  if (!(error instanceof Error)) return DEFAULT_RETRY_DELAY_IN_MS;
  const match = new RegExp(/try again in (\d+(?:\.\d+)?)\s*(ms|s|seconds?)?/i).exec(error.message);
  if (!match) return DEFAULT_RETRY_DELAY_IN_MS;
  const value = Number.parseFloat(match[1]);
  if (Number.isNaN(value) || value <= 0) return DEFAULT_RETRY_DELAY_IN_MS;
  const unit = (match[2] ?? 's').toLowerCase();
  return unit === 'ms' ? Math.ceil(value) : Math.ceil(value * 1000);
};

const checkDuplicateConstructor = (
  node: import('typescript').Node,
  ts: typeof import('typescript')
): string | null => {
  if (!ts.isClassDeclaration(node)) return null;
  const name = node.name?.text ?? '<anonymous>';
  const ctors = node.members.filter(m => ts.isConstructorDeclaration(m) && m.body !== undefined);
  return ctors.length > 1
    ? `Class "${name}" has ${ctors.length} constructor declarations with bodies — merge parameters into a single constructor`
    : null;
};

const checkDuplicateImport = (
  node: import('typescript').Node,
  ts: typeof import('typescript')
): string | null => {
  if (!ts.isImportDeclaration(node) || !node.importClause?.namedBindings) return null;
  if (!ts.isNamedImports(node.importClause.namedBindings)) return null;
  const seen = new Map<string, string>();
  const mod = (node.moduleSpecifier as { text?: string }).text ?? '';
  for (const el of node.importClause.namedBindings.elements) {
    const key = `${el.name.text}::${mod}`;
    if (seen.has(key)) return `Duplicate import "${el.name.text}" from "${mod}"`;
    seen.set(key, el.name.text);
  }
  return null;
};

const visitTsNode = (
  node: import('typescript').Node,
  ts: typeof import('typescript')
): string | null =>
  checkDuplicateConstructor(node, ts)
  ?? checkDuplicateImport(node, ts)
  ?? ts.forEachChild(node, child => visitTsNode(child, ts))
  ?? null;

export const validateTypeScriptEdit = (filePath: string, content: string): string | null => {
  if (!/\.tsx?$/.test(filePath)) return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ts = require('typescript') as typeof import('typescript');
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const diag = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics;
  if (diag && diag.length > 0) {
    return `syntax error in ${filePath}: ${(diag[0] as { messageText?: string }).messageText ?? 'parse error'}`;
  }
  return visitTsNode(sf, ts);
};

const availableToolsBlock = `Available tools:
- read_file(path, offset?, limit?): read a file with optional line range (default: first ${MAX_READ_LINES} lines)
- write_file(path, content): write a full file into the primary repository only
- edit_file(path, old_string, new_string): surgically replace a unique string in a file
- delete_file(path): delete a file from the primary repository only
- move_file(from, to): move or rename a file inside the primary repository; plain mv is unavailable
- search_files(pattern, path?, file_glob?, max_results?): search file contents by regex
- find_files(pattern, path?, max_results?): find files by glob pattern
- verify_command(command): run a verification command only if it is on the whitelist`;

const implementerRulesSection = buildImplementerRulesSection({
  read: 'read_file', write: 'write_file', edit: 'edit_file',
  search: 'search_files', glob: 'find_files', verify: 'verify_command',
})
+ '\n- Use delete_file only when a file should be removed.';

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
<One row per plan step: \`step | file:line evidence | done or not done\`>`;

const buildScopedRules = (repoDir: string): string => [
  implementerRulesSection,
  `- Writes must stay scoped to the primary repository (${repoDir}).`,
  `- Reads may target ${repoDir} and any configured read-only sibling repositories.`,
].join('\n');

type SystemPromptParams = {
  repoDir: string;
  conventionsSection?: string;
};

const buildSystemPrompt = (p: SystemPromptParams): string => {
  const behavioralContext = buildBehavioralContext(p.repoDir);
  const conventionsPart = p.conventionsSection ? `\n\n${p.conventionsSection}` : '';
  const rules = buildScopedRules(p.repoDir);
  return `${behavioralContext}${conventionsPart}\n\n${availableToolsBlock}\n\n${rules}\n\n${implementerSummaryTemplate}`;
};

const addTokenCounts = (usage: OpenAiUsageSummary, summary: OpenAiUsageSummary): void => {
  summary.inputTokens += usage.inputTokens;
  summary.outputTokens += usage.outputTokens;
  summary.totalTokens += usage.totalTokens;
  summary.cachedInputTokens += usage.cachedInputTokens;
  if (usage.compacted) summary.compacted = true;
};

type AccumulateUsageParams = {
  usage: OpenAiUsageSummary;
  summary: OpenAiUsageSummary;
  runState: unknown;
  lastObservedInputTokens: number;
  fileChangeStatus: Map<string, string>;
};

const accumulateUsage = (p: AccumulateUsageParams, presenter: CliPresenter): number => {
  addTokenCounts(p.usage, p.summary);
  let observed = p.usage.compacted ? 0 : p.usage.inputTokens;
  const pruned = pruneStateIfNeeded(p.runState, observed, p.fileChangeStatus);
  if (pruned > 0) {
    presenter.agentLine(OPENAI_AGENT_LABEL, `State pruned: removed ${pruned} items (input was ${observed} tokens)`, 'warning');
    observed = 0;
  }
  return observed;
};

const formatRawModelEvent = (event: unknown): { message: string; isWarning?: boolean } | null => {
  const usage = extractUsageFromEvent(event);
  if (usage?.compacted) return { message: `  [${OPENAI_AGENT_LABEL}] Context compacted`, isWarning: true };
  if (usage && usage.totalTokens > 0) {
    return { message: `  [${OPENAI_AGENT_LABEL}] Response: ${usage.inputTokens} in / ${usage.outputTokens} out tokens` };
  }
  return null;
};

const formatRunItemByName = (
  name: string | undefined,
  item: { name?: string } | undefined
): { message: string } | null => {
  switch (name) {
    case 'message_output_created': return { message: `  [${OPENAI_AGENT_LABEL}] Message output started` };
    case 'handoff_requested': return { message: `  [${OPENAI_AGENT_LABEL}] Handoff requested` };
    case 'handoff_occurred': return { message: `  [${OPENAI_AGENT_LABEL}] Handoff occurred` };
    case 'tool_search_called': return { message: `  [${OPENAI_AGENT_LABEL}] Tool search called` };
    case 'tool_search_output_created': return { message: `  [${OPENAI_AGENT_LABEL}] Tool search completed` };
    case 'tool_approval_requested':
      return { message: `  [${OPENAI_AGENT_LABEL}] Tool approval requested: ${item?.name ?? 'unknown'}` };
    default: return null;
  }
};

const extractReasoningText = (item: RunItemShape): string =>
  item.content?.map(p => p.text).filter(Boolean).join(' ')
  || item.rawItem?.content?.map(p => p.text).filter(Boolean).join(' ')
  || '';

const TOOL_ARGUMENT_SUMMARY_KEYS = ['description', 'command', 'path', 'pattern', 'root'];

const TOOL_ARGUMENT_SUMMARY_MAX_LENGTH = 80;

const parseToolArguments = (args: string): unknown => {
  try {
    return JSON.parse(args);
  } catch {
    return undefined;
  }
};

const pickPreferredArgument = (parsed: unknown): string | undefined => {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const record = parsed as Record<string, unknown>;
  const key = TOOL_ARGUMENT_SUMMARY_KEYS.find(candidate => typeof record[candidate] === 'string');
  return key ? (record[key] as string) : undefined;
};

export const summarizeOpenAiToolArguments = (args: string | undefined): string => {
  if (!args) return '';
  const parsed = parseToolArguments(args);
  if (parsed === undefined) return '';
  return (pickPreferredArgument(parsed) ?? args).slice(0, TOOL_ARGUMENT_SUMMARY_MAX_LENGTH);
};

const formatRunItemByType = (item: RunItemShape): { message: string } | null => {
  const toolName = item.rawItem?.name ?? 'unknown';
  if (item.type === 'tool_call_item') {
    const summary = summarizeOpenAiToolArguments(item.rawItem?.arguments);
    return { message: `  [${OPENAI_AGENT_LABEL}] Running: ${toolName}(${summary})` };
  }
  if (item.type === 'tool_call_output_item') return { message: `  [${OPENAI_AGENT_LABEL}] Tool completed: ${toolName}` };
  if (item.type !== 'reasoning_item') return null;
  const text = extractReasoningText(item);
  return {
    message: text
      ? `  [${OPENAI_AGENT_LABEL}] Reasoning: ${text.trim().slice(0, 160)}`
      : `  [${OPENAI_AGENT_LABEL}] Reasoning updated`,
  };
};

const formatRunItemEvent = (
  eventName: string | undefined,
  item: RunItemShape | undefined
): { message: string; isWarning?: boolean } | null => {
  const byName = formatRunItemByName(eventName, item);
  if (byName) return byName;
  return item?.type ? formatRunItemByType(item) : null;
};

export const formatProgressMessage = (event: unknown): { message: string; isWarning?: boolean } | null => {
  if (!event || typeof event !== 'object' || !('type' in event)) return null;
  const eventType = (event as { type?: string }).type;
  if (eventType === 'raw_model_stream_event') {
    const raw = event as { data?: { type?: string } };
    return raw.data?.type === 'response_done' ? formatRawModelEvent(event) : null;
  }
  if (eventType === 'agent_updated_stream_event') {
    const agentEvt = event as { agent?: { name?: string } };
    return { message: `  [${OPENAI_AGENT_LABEL}] Agent updated: ${agentEvt.agent?.name ?? 'unknown'}` };
  }
  if (eventType !== 'run_item_stream_event') return null;
  const re = event as { name?: string; item?: RunItemShape };
  return formatRunItemEvent(re.name, re.item);
};

const formatSummarySection = (title: string, filePaths: string[], label: string): string[] => {
  if (filePaths.length === 0) return [];
  return [`  ${title}:`, ...filePaths.map(fp => `    - ${label}: ${fp}`)];
};

const buildReadFileResult = (rel: string, allLines: string[], offset: number, limit: number): string => {
  const total = allLines.length;
  const selected = allLines.slice(offset, offset + limit);
  const truncated = total > offset + limit;
  const numbered = selected.map((line, i) => `${offset + i + 1}: ${line}`).join('\n');
  return JSON.stringify({
    path: rel, totalLines: total, offset, linesReturned: selected.length,
    truncated, content: numbered,
    ...(truncated && { hint: `File has ${total} lines. Use offset=${offset + limit} to read the next section.` }),
  });
};

const executeReadFile = async (
  input: { path: string; offset: number; limit: number },
  runContext: RunContext<unknown> | undefined
): Promise<string> => {
  const ctx = getToolContext(runContext);
  const abs = resolveReadablePath(input.path, ctx);
  const content = await fs.readFile(abs, 'utf-8');
  const offset = Math.max(input.offset, 0);
  const limit = input.limit > 0 ? input.limit : MAX_READ_LINES;
  return buildReadFileResult(path.relative(ctx.repoDir, abs), content.split('\n'), offset, limit);
};

const fileExists = (filePath: string): Promise<boolean> =>
  fs.access(filePath).then(() => true).catch(() => false);

const readTextOrEmpty = (abs: string): Promise<string> =>
  fs.readFile(abs, 'utf-8').catch(() => '');

const printDiffLines = (lines: readonly string[], presenter: CliPresenter): void => {
  for (const line of lines) presenter.printValue(line, { logToFile: false });
};

const recordFileChange = (
  { rel, status, mutable, diff }: {
    rel: string;
    status: 'created' | 'updated' | 'deleted';
    mutable: ToolMutableState;
    diff?: EditDiffText;
  },
  presenter: CliPresenter): void => {
  mutable.fileChangeStatus.set(rel, status);
  mutable.changedFilesSinceLastVerification.add(rel);
  mutable.fileChangeEvents++;
  presenter.agentLine(OPENAI_AGENT_LABEL, `File ${status}: ${rel}`, 'muted');
  if (diff) printDiffLines(formatEditDiffLines({ ...diff, maxLines: DIFF_LINE_CAP }), presenter);
};

const executeWriteFile = async (
  input: { path: string; content: string }, runContext: RunContext<unknown> | undefined, mutable: ToolMutableState,
  presenter: CliPresenter): Promise<string> => {
  const ctx = getToolContext(runContext);
  const abs = resolveWritablePath(input.path, ctx);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  const existed = await fileExists(abs);
  const status = existed ? 'updated' : 'created';
  const oldText = existed ? await readTextOrEmpty(abs) : '';
  await fs.writeFile(abs, input.content, 'utf-8');
  const rel = path.relative(ctx.repoDir, abs);
  const diff = { oldText, newText: input.content, startLine: 1, filePath: rel, fileText: oldText };
  recordFileChange({ rel, status, mutable, diff }, presenter);
  return JSON.stringify({ path: rel, status });
};

const buildMissingFileResult = (repoDir: string, abs: string): string =>
  JSON.stringify({ path: path.relative(repoDir, abs), status: 'missing', message: 'File does not exist.' }, null, 2);

const executeDeleteFile = async (
  input: { path: string }, runContext: RunContext<unknown> | undefined, mutable: ToolMutableState,
  presenter: CliPresenter): Promise<string> => {
  const ctx = getToolContext(runContext);
  const abs = resolveWritablePath(input.path, ctx);
  if (!(await fileExists(abs))) return buildMissingFileResult(ctx.repoDir, abs);
  const oldText = await readTextOrEmpty(abs);
  await fs.unlink(abs);
  const rel = path.relative(ctx.repoDir, abs);
  const diff = { oldText, newText: '', startLine: 1, filePath: rel, fileText: oldText };
  recordFileChange({ rel, status: 'deleted', mutable, diff }, presenter);
  return JSON.stringify({ path: rel, status: 'deleted' });
};

const executeMoveFile = async (
  input: { from: string; to: string }, runContext: RunContext<unknown> | undefined, mutable: ToolMutableState,
  presenter: CliPresenter): Promise<string> => {
  const ctx = getToolContext(runContext);
  const source = resolveWritablePath(input.from, ctx);
  const destination = resolveWritablePath(input.to, ctx);
  if (!(await fileExists(source))) return buildMissingFileResult(ctx.repoDir, source);
  const from = path.relative(ctx.repoDir, source);
  const to = path.relative(ctx.repoDir, destination);
  if (await fileExists(destination)) {
    return JSON.stringify({ from, to, status: 'exists', message: 'Destination already exists.' });
  }
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.rename(source, destination);
  recordFileChange({ rel: from, status: 'deleted', mutable }, presenter);
  recordFileChange({ rel: to, status: 'created', mutable }, presenter);
  return JSON.stringify({ from, to, status: 'moved' });
};

const createVerificationSnapshot = (
  command: string, idx: number, exitCode: number, stdout: string, stderr: string
): ImplementProgressVerificationSnapshot => ({
  command, commandIndex: idx, exitCode,
  diagnosticLineCount: countDiagnosticLines(stdout, stderr),
  errorClasses: extractVerificationErrorClasses(stdout, stderr),
});

const buildSnapshot = (
  command: string, idx: number, exitCode: number, stdout: string, stderr: string, vs: VerifyCommandState
): unknown => {
  const snap = createVerificationSnapshot(command, idx, exitCode, stdout, stderr);
  const progress = buildVerificationProgressSignal({
    currentSnapshot: snap, previousSnapshot: vs.previousSnapshot,
    changedFilesSinceLastVerification: [...vs.changedFiles],
  });
  vs.previousSnapshot = snap;
  vs.changedFiles.clear();
  return progress;
};

const buildDenial = (command: string, allowed: string[], message: string): string =>
  JSON.stringify({ command, allowed: false, message, allowedCommands: allowed }, null, 2);

const handleVerifySuccess = (
  command: string, idx: number, stdout: string, stderr: string, vs: VerifyCommandState,
  presenter: CliPresenter): string => {
  const progress = buildSnapshot(command, idx, 0, stdout, stderr, vs);
  presenter.agentLine(OPENAI_AGENT_LABEL, `Verification passed: ${command}`, 'accent');
  const script = vs.verificationScripts.find(s => command.includes(s.command) || s.command.includes(command));
  vs.verificationOutcomes.push({ id: script?.id ?? 'unknown', command, policy: script?.policy ?? 'best_effort', status: 'passed' });
  return JSON.stringify({ command, allowed: true, exitCode: 0, progress });
};

const handleVerifyFailure = (
  command: string, idx: number, err: ExecError, vs: VerifyCommandState, presenter: CliPresenter,
): string => {
  const stdout = err.stdout?.trim?.() ?? '';
  const stderr = err.stderr?.trim?.() ?? err.message ?? '';
  const exitCode = err.code ?? 1;
  const progress = buildSnapshot(command, idx, exitCode, stdout, stderr, vs);
  presenter.agentLine(OPENAI_AGENT_LABEL, `Verification failed: ${command}`, 'error');
  const script = vs.verificationScripts.find(s => command.includes(s.command) || s.command.includes(command));
  vs.verificationOutcomes.push({ id: script?.id ?? 'unknown', command, policy: script?.policy ?? 'best_effort', status: 'failed' });
  return JSON.stringify({
    command, allowed: true, exitCode,
    stdout: truncateOutput(stdout, MAX_VERIFICATION_OUTPUT_LINES),
    stderr: truncateOutput(stderr, MAX_VERIFICATION_OUTPUT_LINES),
    progress,
  });
};

const runVerificationCommand = async (
  command: string, ctx: OpenAiImplementerContext, vs: VerifyCommandState,
  presenter: CliPresenter): Promise<string> => {
  presenter.agentLine(OPENAI_AGENT_LABEL, `Verification running: ${command}`, 'accent');
  const idx = vs.verificationCommandOrder.get(command) ?? -1;
  try {
    const { stdout, stderr } = await vs.keepAlive(
      execAsync(command, { cwd: ctx.repoDir, maxBuffer: MAX_BUFFER_IN_BYTES }),
    );
    return handleVerifySuccess(command, idx, stdout, stderr, vs, presenter);
  } catch (error: unknown) {
    return handleVerifyFailure(command, idx, error as ExecError, vs, presenter);
  }
};

const buildWhitelistDenial = (command: string, allowed: string[], presenter: CliPresenter): string => {
  presenter.agentLine(OPENAI_AGENT_LABEL, `Verification denied: ${command}`, 'error');
  const msg = `Command "${command}" is not in the verification whitelist. Allowed commands: ${allowed.join(', ') || '(none configured)'}.`;
  return buildDenial(command, allowed, msg);
};

const executeVerifyCommand = async (
  input: { command: string }, runContext: RunContext<unknown> | undefined, vs: VerifyCommandState,
  presenter: CliPresenter): Promise<string> => {
  const ctx = getToolContext(runContext);
  const command = normalizeCommand(input.command);
  const allowed = [...ctx.allowedVerificationCommands];
  if (!command) return buildDenial(command, allowed, 'Verification command missing a command string.');
  if (!ctx.allowedVerificationCommands.has(command)) return buildWhitelistDenial(command, allowed, presenter);
  return runVerificationCommand(command, ctx, vs, presenter);
};

const parseGrepLine = (
  line: string, repoDir: string
): { file: string; line: number; content: string } => {
  const c1 = line.indexOf(':');
  const c2 = line.indexOf(':', c1 + 1);
  if (c1 === -1 || c2 === -1) return { file: line, line: 0, content: '' };
  return {
    file: path.relative(repoDir, line.slice(0, c1)),
    line: Number.parseInt(line.slice(c1 + 1, c2), 10),
    content: line.slice(c2 + 1).slice(0, MAX_GREP_LINE_LENGTH),
  };
};

const parseGrepMatches = (
  stdout: string, repoDir: string, max: number
): Array<{ file: string; line: number; content: string }> =>
  stdout.split('\n').filter(Boolean).slice(0, max).map(line => parseGrepLine(line, repoDir));

const handleGrepSuccess = (
  stdout: string, repoDir: string, pattern: string, max: number, presenter: CliPresenter,
): string => {
  const matches = parseGrepMatches(stdout, repoDir, max);
  presenter.agentLine(OPENAI_AGENT_LABEL, `Search: ${matches.length} match(es) for "${pattern}"`, 'accent');
  return JSON.stringify({ pattern, matches, truncated: matches.length >= max });
};

const handleGrepError = (err: { code?: number; message?: string }, pattern: string): string => {
  if (err.code === 1) return JSON.stringify({ pattern, matches: [], truncated: false });
  return JSON.stringify({ pattern, matches: [], truncated: false, error: err.message ?? 'Search failed' });
};

const GREP_EXCLUDE_DIRS_ARG = ['node_modules', 'dist', '.git'].map(dir => `--exclude-dir=${dir}`).join(' ');

export const buildGrepCommand = (pattern: string, root: string, globArg: string, max: number): string =>
  `grep -rn -i -I ${GREP_EXCLUDE_DIRS_ARG} ${globArg} -m ${max} -E ${shellEscape(pattern)} ${shellEscape(root)}`;

const executeSearchFiles = async (
  input: { pattern: string; path: string; file_glob: string; max_results: number },
  runContext: RunContext<unknown> | undefined,
  presenter: CliPresenter): Promise<string> => {
  const ctx = getToolContext(runContext);
  const root = input.path ? resolveReadablePath(input.path, ctx) : ctx.repoDir;
  const globArg = input.file_glob ? `--include=${shellEscape(input.file_glob)}` : '';
  const cmd = buildGrepCommand(input.pattern, root, globArg, input.max_results);
  try {
    const { stdout } = await execAsync(cmd, { maxBuffer: MAX_BUFFER_IN_BYTES });
    return handleGrepSuccess(stdout, ctx.repoDir, input.pattern, input.max_results, presenter);
  } catch (error: unknown) {
    return handleGrepError(error as { code?: number; message?: string }, input.pattern);
  }
};

const executeFindFiles = async (
  input: { pattern: string; path: string; max_results: number },
  runContext: RunContext<unknown> | undefined,
  presenter: CliPresenter): Promise<string> => {
  const ctx = getToolContext(runContext);
  const root = input.path ? resolveReadablePath(input.path, ctx) : ctx.repoDir;
  const matches = await glob(input.pattern, { cwd: root, nodir: true });
  const truncated = matches.length > input.max_results;
  const files = matches.slice(0, input.max_results);
  presenter.agentLine(OPENAI_AGENT_LABEL, `Find: ${files.length} file(s) for "${input.pattern}"`, 'accent');
  return JSON.stringify({ pattern: input.pattern, files, truncated });
};

const buildEditContextSnippet = (content: string, line: number): string => {
  const allLines = content.split('\n');
  const start = Math.max(0, line - 6);
  const end = Math.min(allLines.length, line + 15);
  return allLines.slice(start, end).map((l, i) => `${start + i + 1}: ${l}`).join('\n');
};

const recordValidationFailure = (
  content: string, rel: string, valErr: string, line: number | undefined, failures: ValidationFailure[],
  presenter: CliPresenter): string => {
  failures.push({ path: rel, error: valErr, line });
  const location = line ? rel + ':' + line : rel;
  presenter.note('warning', `  [${OPENAI_AGENT_LABEL}] Edit validation failed: ` + location, 0);
  if (!line) return JSON.stringify({ error: valErr });
  return JSON.stringify({
    error: valErr,
    hint: 'Merge your changes into the existing declaration instead of adding a duplicate. The existing code around the edit site is shown below.',
    existing_code: buildEditContextSnippet(content, line),
  });
};

const handleEditValidationError = (
  content: string, oldString: string, rel: string, valErr: string, failures: ValidationFailure[],
  presenter: CliPresenter): string => {
  const idx = content.indexOf(oldString);
  const line = idx >= 0 ? content.substring(0, idx).split('\n').length : undefined;
  return recordValidationFailure(content, rel, valErr, line, failures, presenter);
};

const clearStaleFailures = (failures: ValidationFailure[], rel: string): void => {
  for (let i = failures.length - 1; i >= 0; i--) {
    if (failures[i].path === rel) failures.splice(i, 1);
  }
};

const checkEditPreconditions = (content: string, oldString: string): string | null => {
  const occurrences = content.split(oldString).length - 1;
  if (occurrences === 0) return JSON.stringify({ error: 'old_string not found in file' });
  if (occurrences > 1) {
    return JSON.stringify({ error: `old_string is ambiguous (${occurrences} occurrences); provide more surrounding context` });
  }
  return null;
};

const applyValidEdit = async (
  { abs, updated, rel, mutable, diff }: {
    abs: string;
    updated: string;
    rel: string;
    mutable: ToolMutableState;
    diff: EditDiffText;
  },
  presenter: CliPresenter): Promise<string> => {
  await fs.writeFile(abs, updated, 'utf-8');
  recordFileChange({ rel, status: 'updated', mutable, diff }, presenter);
  clearStaleFailures(mutable.validationFailures, rel);
  return JSON.stringify({ path: rel, status: 'updated' });
};

type EditFileInput = { path: string; old_string: string; new_string: string };

const buildEditDiff = (content: string, input: EditFileInput): EditDiffText => ({
  oldText: input.old_string,
  newText: input.new_string,
  startLine: findLineNumber(content, input.old_string),
  filePath: input.path,
  fileText: content,
});

const executeEditFile = async (
  input: EditFileInput, runContext: RunContext<unknown> | undefined, mutable: ToolMutableState,
  presenter: CliPresenter): Promise<string> => {
  const ctx = getToolContext(runContext);
  const abs = resolveWritablePath(input.path, ctx);
  const content = await fs.readFile(abs, 'utf-8');
  const precondErr = checkEditPreconditions(content, input.old_string);
  if (precondErr) return precondErr;
  const updated = content.replace(input.old_string, input.new_string);
  const rel = path.relative(ctx.repoDir, abs);
  const valErr = validateTypeScriptEdit(abs, updated);
  if (valErr) return handleEditValidationError(content, input.old_string, rel, valErr, mutable.validationFailures,
    presenter);
  const diff = buildEditDiff(content, input);
  return applyValidEdit({ abs, updated, rel, mutable, diff }, presenter);
};

const createReadFileTool = () => tool({
  name: 'read_file',
  description: 'Read a file from the repository workspace. Use offset/limit to read specific line ranges for large files.',
  parameters: z.object({ path: z.string().min(1), offset: z.number().default(0), limit: z.number().default(0) }),
  execute: executeReadFile,
});

const createWriteFileTool = (m: ToolMutableState, presenter: CliPresenter) => tool({
  name: 'write_file',
  description: 'Write a full file into the primary repository workspace.',
  parameters: z.object({ path: z.string().min(1), content: z.string() }),
  execute: (input, ctx) => executeWriteFile(input, ctx, m, presenter),
});

const createDeleteFileTool = (m: ToolMutableState, presenter: CliPresenter) => tool({
  name: 'delete_file',
  description: 'Delete a file from the primary repository workspace.',
  parameters: z.object({ path: z.string().min(1) }),
  execute: (input, ctx) => executeDeleteFile(input, ctx, m, presenter),
});

const createMoveFileTool = (m: ToolMutableState, presenter: CliPresenter) => tool({
  name: 'move_file',
  description: 'Move or rename a file inside the primary repository workspace. Fails if the destination exists.',
  parameters: z.object({ from: z.string().min(1), to: z.string().min(1) }),
  execute: (input, ctx) => executeMoveFile(input, ctx, m, presenter),
});

const createVerifyCommandTool = (vs: VerifyCommandState, presenter: CliPresenter) => tool({
  name: 'verify_command',
  description: 'Run an exact verification command only when it appears in the whitelist.',
  parameters: z.object({ command: z.string().min(1) }),
  execute: (input, ctx) => executeVerifyCommand(input, ctx, vs, presenter),
});

const createSearchFilesTool = (presenter: CliPresenter) => tool({
  name: 'search_files',
  description: 'Search file contents by regex pattern across the workspace.',
  parameters: z.object({
    pattern: z.string().min(1), path: z.string().default(''),
    file_glob: z.string().default(''), max_results: z.number().default(50),
  }),
  execute: (input, ctx) => executeSearchFiles(input, ctx, presenter),
});

const createFindFilesTool = (presenter: CliPresenter) => tool({
  name: 'find_files',
  description: 'Find files by glob pattern across the workspace.',
  parameters: z.object({ pattern: z.string().min(1), path: z.string().default(''), max_results: z.number().default(200) }),
  execute: (input, ctx) => executeFindFiles(input, ctx, presenter),
});

const createEditFileTool = (m: ToolMutableState, presenter: CliPresenter) => tool({
  name: 'edit_file',
  description: 'Replace a unique string in a file. old_string must appear exactly once.',
  parameters: z.object({ path: z.string().min(1), old_string: z.string().min(1), new_string: z.string() }),
  execute: (input, ctx) => executeEditFile(input, ctx, m, presenter),
});

const processStreamEvent = (
  event: unknown, run: OaiStreamedRun, loop: StreamLoopState, presenter: CliPresenter,
): void => {
  const usage = extractUsageFromEvent(event);
  if (usage) {
    loop.lastObservedInputTokens = accumulateUsage({
      usage, summary: loop.usageSummary, runState: run.state,
      lastObservedInputTokens: loop.lastObservedInputTokens, fileChangeStatus: loop.fileChangeStatus,
    }, presenter);
  }
  const fmt = formatProgressMessage(event);
  if (fmt) presenter.printValue(fmt.isWarning ? colors.yellow(fmt.message) : colors.cyan(fmt.message));
};

const drainStreamEvents = async (
  run: OaiStreamedRun, loop: StreamLoopState, presenter: CliPresenter,
): Promise<void> => {
  loop.eventsInSegment = 0;
  for await (const event of run) {
    loop.eventsInSegment++;
    loop.reportResponseId(event);
    loop.touch();
    processStreamEvent(event, run, loop, presenter);
  }
};

const resumeAfterRateLimit = async (
  error: unknown,
  run: OaiStreamedRun,
  config: StreamRunConfig
): Promise<OaiStreamedRun> => {
  const delayMs = parseRetryDelayMs(error);
  await new Promise(resolve => setTimeout(resolve, delayMs));
  return config.runner.run(config.agent, run.state, {
    stream: true, context: config.context, maxTurns: null, session: config.compaction,
    ...(config.signal && { signal: config.signal }),
  });
};

const throwAgentError = (cls: AgentClassification, label: string, presenter: CliPresenter): never => {
  presenter.agentLine(OPENAI_AGENT_LABEL, `${label}${cls.label}: ${cls.detail}`, 'error');
  throw new AiProviderError(`OpenAI agent run failed (${cls.label}): ${cls.detail}`);
};

const guardRateLimitRetry = (
  cls: AgentClassification, loop: StreamLoopState, label: string, presenter: CliPresenter,
): void => {
  if (!cls.recoverable || cls.label !== 'Rate limited') throwAgentError(cls, label, presenter);
  if (loop.eventsInSegment > 0) loop.consecutiveRateLimitAttempts = 0;
  loop.consecutiveRateLimitAttempts++;
  if (loop.consecutiveRateLimitAttempts > MAX_CONSECUTIVE_RATE_LIMIT_RETRIES) throwAgentError(cls, label, presenter);
};

const handleStreamRateLimitError = async (
  error: unknown, current: OaiStreamedRun, config: StreamRunConfig, loop: StreamLoopState, label: string,
  presenter: CliPresenter): Promise<OaiStreamedRun> => {
  guardRateLimitRetry(classifyAgentError(error), loop, label, presenter);
  const ms = parseRetryDelayMs(error);
  const retryMsg = `  [${OPENAI_AGENT_LABEL}] ${label}Rate limited — retrying in ${Math.ceil(ms / 1000)}s`
    + ` (attempt ${loop.consecutiveRateLimitAttempts}/${MAX_CONSECUTIVE_RATE_LIMIT_RETRIES})`;
  presenter.note('warning', retryMsg, 0);
  return resumeAfterRateLimit(error, current, config);
};

const runStreamWithRetry = async (
  run: OaiStreamedRun, config: StreamRunConfig, loop: StreamLoopState, label: string,
  presenter: CliPresenter): Promise<OaiStreamedRun> => {
  let current = run;
  while (true) {
    try {
      await drainStreamEvents(current, loop, presenter);
      if (loop.eventsInSegment > 0) loop.consecutiveRateLimitAttempts = 0;
      return current;
    } catch (error) {
      current = await handleStreamRateLimitError(error, current, config, loop, label, presenter);
    }
  }
};

const throwOnRunError = (
  run: OaiStreamedRun,
  label: string,
  presenter: CliPresenter): void => {
  if (!run.error) return;
  throwAgentError(classifyAgentError(run.error), label, presenter);
};

const logUsageSummary = (summary: OpenAiUsageSummary, model: string, presenter: CliPresenter): void => {
  if (summary.totalTokens <= 0) return;
  const cached = summary.cachedInputTokens > 0 ? ` (${summary.cachedInputTokens} cached)` : '';
  presenter.agentLine(OPENAI_AGENT_LABEL, `Usage: ${summary.inputTokens} input${cached} / ${summary.outputTokens} output tokens`, 'accent');
  const estimate = estimateLlmCostUsd('openai', model, {
    uncachedInputTokens: Math.max(0, summary.inputTokens - summary.cachedInputTokens),
    cachedInputTokens: summary.cachedInputTokens,
    outputTokens: summary.outputTokens,
  });
  if (estimate && estimate.totalUsd > 0) {
    presenter.accent(formatLlmCostLine({ label: OPENAI_AGENT_LABEL, heading: 'Cost', estimate }));
  }
};

const logFinalOutput = (finalOutput: string, presenter: CliPresenter): void => {
  if (!finalOutput) return;
  presenter.section('\n  Summary:');
  for (const line of finalOutput.split('\n')) {
    if (line.trim()) presenter.accent(`    ${line}`);
  }
};

const logCompletion = (
  run: OaiStreamedRun,
  summary: OpenAiUsageSummary,
  model: string,
  presenter: CliPresenter): void => {
  presenter.agentLine(OPENAI_AGENT_LABEL, `Agent completed in ${run.currentTurn} turn(s).`, 'success');
  logUsageSummary(summary, model, presenter);
  if (run.lastResponseId) presenter.agentLine(OPENAI_AGENT_LABEL, `Provider session: ${run.lastResponseId}`, 'muted');
  if (summary.compacted) presenter.accent(`  [${OPENAI_AGENT_LABEL}] Context compaction triggered during run`);
  presenter.note('success', '\n✔ OpenAI agent implementation complete', 0);
  logFinalOutput(typeof run.finalOutput === 'string' ? run.finalOutput.trim() : '', presenter);
};

export const computeWorkload = (
  fileChangeStatus: Map<string, string>, repoFiles: string[], repoName: string, failures: ValidationFailure[],
  notApplicableFiles: Set<string>,
): { total: number; unvisited: string[]; failureCount: number } => {
  const touched = new Set(fileChangeStatus.keys());
  const unvisited = repoFiles
    .map(f => stripRepoPrefix(f, repoName))
    .filter(f => !touched.has(f) && !notApplicableFiles.has(f) && !isGlobPattern(f));
  const failureCount = new Set(failures.map(f => `${f.path}:${f.error}`)).size;
  return { total: unvisited.length + failureCount, unvisited, failureCount };
};

const formatUniqueFailures = (failures: ValidationFailure[]): string => {
  const unique = new Map<string, ValidationFailure>();
  for (const f of failures) {
    const key = `${f.path}:${f.error}`;
    if (!unique.has(key)) unique.set(key, f);
  }
  return [...unique.values()].map(f => {
    const location = f.line ? f.path + ':' + f.line : f.path;
    return '- ' + location + ' — ' + f.error;
  }).join('\n');
};

const buildIncompleteWorkSections = (
  unvisited: string[], failureCount: number, failures: ValidationFailure[]
): string[] => {
  const sections: string[] = [];
  if (failureCount > 0) {
    sections.push('Structural edit failures (read each file, then merge changes correctly):\n' + formatUniqueFailures(failures));
  }
  if (unvisited.length > 0) {
    sections.push('Planned files not yet modified:\n' + unvisited.map(f => '- ' + f).join('\n'));
  }
  return sections;
};

type OaiContinuationPromptParams = {
  unvisited: string[];
  failureCount: number;
  failures: ValidationFailure[];
  totalPlanned: number;
  passNumber: number;
  taskBriefParams: BuildPlanContextParams;
};

export const buildContinuationPrompt = (p: OaiContinuationPromptParams): string => {
  const completed = p.totalPlanned - p.unvisited.length;
  const sections = buildIncompleteWorkSections(p.unvisited, p.failureCount, p.failures);
  return [
    `Progress: ${completed}/${p.totalPlanned} files modified (pass ${p.passNumber})`,
    buildTaskBrief(p.taskBriefParams),
    `\nContinue implementing the remaining plan steps. The following work is still incomplete:\n\n${sections.join('\n\n')}`,
    `\nFor each file listed above, read the full file first with read_file, then apply edit_file to complete the required changes. After addressing all listed files, search for the needle, case-insensitive, across the whole repository including non-code files, and continue editing until zero matches remain. ${noChangeInstruction} ${planProblemInstruction} Do not output any text or plan before calling your first tool.`,
  ].join('\n');
};

const computeStallThreshold = (concreteFileCount: number, configOverride?: number): number =>
  configOverride ?? Math.max(STALL_THRESHOLD, Math.ceil(concreteFileCount / 5));

const logStalledWorkload = (
  unvisited: string[], failureCount: number, threshold: number, presenter: CliPresenter,
): void => {
  const parts: string[] = [];
  if (failureCount > 0) parts.push(`${failureCount} unresolved edit validation failure(s)`);
  if (unvisited.length > 0) parts.push(`${unvisited.length} planned file(s) not touched: ${unvisited.join(', ')}`);
  presenter.note('warning', `\n  [${OPENAI_AGENT_LABEL}] Workload not decreasing after ${threshold} passes — stopping`, 0);
  presenter.agentLine(OPENAI_AGENT_LABEL, `Remaining: ${parts.join('; ')}`, 'warning');
};

const appendContinuationMessage = (state: unknown, prompt: string): void => {
  const s = state as Record<string, unknown> | undefined;
  if (!s?._generatedItems) return;
  (s._generatedItems as Array<Record<string, unknown>>).push({
    rawItem: { role: 'user', content: prompt }, type: 'message',
  });
};

const startContinuationRun = async (
  state: unknown,
  prompt: string,
  config: StreamRunConfig
): Promise<OaiStreamedRun> =>
  config.runner.run(
    config.agent,
    (state ?? prompt) as string | RunState<OpenAiImplementerContext, OaiAgent>,
    {
      stream: true, context: config.context, maxTurns: null, session: config.compaction,
      ...(config.signal && { signal: config.signal }),
    }
  );

const logOaiIdleDiagnostic = (run: OaiStreamedRun, passNumber: number, presenter: CliPresenter): void => {
  if (run.currentTurn > 1) return;
  const text = typeof run.finalOutput === 'string' ? run.finalOutput.slice(0, 200) : '';
  presenter.agentLine(OPENAI_AGENT_LABEL, `Pass ${passNumber + 1} produced no tool calls (idle). AI response: ${text || '(none)'}`, 'warning');
};

const runContinuationPass = async (
  passNumber: number, currentRun: OaiStreamedRun, prompt: string, config: StreamRunConfig, loop: StreamLoopState,
  presenter: CliPresenter): Promise<OaiStreamedRun> => {
  loop.restartClock();
  appendContinuationMessage(currentRun.state, prompt);
  loop.consecutiveRateLimitAttempts = 0;
  const label = `Pass ${passNumber} `;
  const initial = await startContinuationRun(currentRun.state, prompt, config);
  const run = await runStreamWithRetry(initial, config, loop, label, presenter);
  throwOnRunError(run, label, presenter);
  presenter.agentLine(OPENAI_AGENT_LABEL, `Pass ${passNumber + 1} completed in ${run.currentTurn} turn(s).`, 'success');
  logOaiIdleDiagnostic(run, passNumber, presenter);
  return run;
};

const logPassStart = (passNumber: number, unvisited: string[], failureCount: number, presenter: CliPresenter): void => {
  const reasons: string[] = [];
  if (failureCount > 0) reasons.push(`${failureCount} edit validation failure(s)`);
  if (unvisited.length > 0) reasons.push(`${unvisited.length} planned file(s) not touched`);
  presenter.note('warning', `\n  [${OPENAI_AGENT_LABEL}] Pass ${passNumber}: ${reasons.join(', ')} — continuing`, 0);
};

const updateStallCounter = (total: number, previous: number, stalled: number): number =>
  total < previous ? 0 : stalled + 1;

type ContinuationLoopParams = {
  run: OaiStreamedRun;
  config: StreamRunConfig;
  loop: StreamLoopState;
  repoFiles: string[];
  repoName: string;
  failures: ValidationFailure[];
  notApplicableFiles: Set<string>;
  taskBriefParams: BuildPlanContextParams;
  planProblems: PlanProblem[];
  planStepCount: number;
  stallThresholdOverride?: number;
};

type ContinuationState = {
  prev: number;
  stalled: number;
  passNum: number;
  cur: OaiStreamedRun;
  lastText: string;
  lastPassTurns?: number;
  lastPassMadeChanges?: boolean;
  idleCount: number;
  noWriteCount: number;
  threshold: number;
};

const handleOaiIdlePass = (state: ContinuationState, presenter: CliPresenter): boolean => {
  state.idleCount++;
  if (state.idleCount < MAX_CONSECUTIVE_IDLE_PASSES) return false;
  presenter.note('warning', `\n  [${OPENAI_AGENT_LABEL}] Stopping after ${MAX_CONSECUTIVE_IDLE_PASSES} consecutive idle passes`, 0);
  return true;
};

const handleOaiNoWritePasses = (state: ContinuationState, presenter: CliPresenter): boolean => {
  state.noWriteCount = state.lastPassMadeChanges === false ? state.noWriteCount + 1 : 0;
  if (state.noWriteCount < STALL_THRESHOLD) return false;
  presenter.note('warning', `\n  [${OPENAI_AGENT_LABEL}] No file changes across ${STALL_THRESHOLD} passes — stopping`, 0);
  return true;
};

const handleOaiActivePass = (
  wl: { total: number; unvisited: string[]; failureCount: number }, state: ContinuationState,
  presenter: CliPresenter): boolean => {
  state.idleCount = 0;
  if (handleOaiNoWritePasses(state, presenter)) return true;
  state.stalled = updateStallCounter(wl.total, state.prev, state.stalled);
  state.prev = wl.total;
  if (state.stalled < state.threshold) return false;
  logStalledWorkload(wl.unvisited, wl.failureCount, state.threshold, presenter);
  return true;
};

const shouldStopContinuation = (
  wl: { total: number; unvisited: string[]; failureCount: number }, state: ContinuationState,
  presenter: CliPresenter): boolean => {
  if (wl.total === 0) return true;
  const isIdle = state.lastPassTurns !== undefined && state.lastPassTurns <= 1;
  return isIdle ? handleOaiIdlePass(state, presenter) : handleOaiActivePass(wl, state, presenter);
};

const hasReachedOaiHardCap = (passNum: number, presenter: CliPresenter): boolean => {
  if (passNum < MAX_CONTINUATION_PASSES) return false;
  presenter.note('warning', `\n  [${OPENAI_AGENT_LABEL}] Reached hard cap of ${MAX_CONTINUATION_PASSES} continuation passes — stopping`, 0);
  return true;
};

const initOaiContinuationState = (p: ContinuationLoopParams, fileCount: number): ContinuationState => ({
  prev: Infinity, stalled: 0, passNum: 0, cur: p.run, lastText: finalOutputText(p.run), idleCount: 0, noWriteCount: 0,
  threshold: computeStallThreshold(fileCount, p.stallThresholdOverride),
});

const buildIterationPrompt = (
  p: ContinuationLoopParams, s: ContinuationState, wl: ReturnType<typeof computeWorkload>, fileCount: number
): string => buildContinuationPrompt({
  unvisited: wl.unvisited, failureCount: wl.failureCount, failures: p.failures,
  totalPlanned: fileCount, passNumber: s.passNum,
  taskBriefParams: p.taskBriefParams,
});

const finalOutputText = (run: OaiStreamedRun): string => typeof run.finalOutput === 'string' ? run.finalOutput : '';

const acceptPassDeclarations = (p: ContinuationLoopParams, run: OaiStreamedRun, presenter: CliPresenter): number => {
  collectPlanProblems(p.planProblems, finalOutputText(run), {
    stepCount: p.planStepCount, present: line => presenter.printValue(line),
  });
  return acceptNoChangeDeclarations({
    declared: parseNoChangeDeclarations(finalOutputText(run)),
    repoName: p.repoName,
    plannedFiles: p.repoFiles,
    touchedFiles: new Set(p.loop.fileChangeStatus.keys()),
    notApplicableFiles: p.notApplicableFiles,
  });
};

type LoopOutcome = { lastText: string; responseId?: string };

const runContinuationLoop = async (p: ContinuationLoopParams, presenter: CliPresenter): Promise<LoopOutcome> => {
  const fileCount = p.repoFiles.filter(f => !isGlobPattern(f)).length;
  const s = initOaiContinuationState(p, fileCount);
  while (!hasReachedOaiHardCap(s.passNum, presenter)) {
    const wl = computeWorkload(p.loop.fileChangeStatus, p.repoFiles, p.repoName, p.failures, p.notApplicableFiles);
    if (shouldStopContinuation(wl, s, presenter)) break;
    s.passNum++;
    logPassStart(s.passNum, wl.unvisited, wl.failureCount, presenter);
    const eventsBefore = p.loop.fileChangeEvents;
    s.cur = await runContinuationPass(s.passNum, s.cur, buildIterationPrompt(p, s, wl, fileCount), p.config, p.loop,
      presenter);
    s.lastPassTurns = s.cur.currentTurn;
    const passText = finalOutputText(s.cur);
    if (passText.trim()) s.lastText = passText;
    const accepted = acceptPassDeclarations(p, s.cur, presenter);
    s.lastPassMadeChanges = p.loop.fileChangeEvents > eventsBefore || accepted > 0;
  }
  return { lastText: s.lastText, responseId: s.cur.lastResponseId };
};

const collectSummaryPaths = (map: Map<string, string>, status: string): string[] =>
  [...map.entries()].filter(([, s]) => s === status).map(([p]) => p).sort((a, b) => a.localeCompare(b));

const buildFileSummaryLines = (status: Map<string, string>): string[] => [
  ...formatSummarySection('New files', collectSummaryPaths(status, 'created'), 'created'),
  ...formatSummarySection('Updated files', collectSummaryPaths(status, 'updated'), 'updated'),
  ...formatSummarySection('Deleted files', collectSummaryPaths(status, 'deleted'), 'deleted'),
];

const buildNotApplicableLines = (status: Map<string, string>, notApplicableFiles: Set<string>): string[] =>
  formatSummarySection(
    'No change required (agent-declared)',
    [...notApplicableFiles].filter(f => !status.has(f)).sort((a, b) => a.localeCompare(b)),
    'no change required',
  );

const logFileSummary = (
  status: Map<string, string>, notApplicableFiles: Set<string>, scripts: VerificationScript[], allowed: Set<string>,
  presenter: CliPresenter): void => {
  const lines = [...buildFileSummaryLines(status), ...buildNotApplicableLines(status, notApplicableFiles)];
  if (lines.length > 0) {
    presenter.section('\n  File summary:');
    for (const l of lines) presenter.accent(l);
  } else {
    presenter.progress('\n  File summary: no file changes were made.');
  }
  if (scripts.length > 0) {
    presenter.progress(`  Verification whitelist respected: ${[...allowed].join(', ') || '(none)'}`);
  }
};

const buildPriorStagePreamble = (summary?: string): string =>
  summary
    ? `<prior-stage-context>\n${summary}\n</prior-stage-context>\n\nNote: The above is background context from a previous workflow stage.\nYour current stage's instructions take precedence over any conflicting details above.\n\n`
    : '';

export const oaiImplementTail
  = `Implement ALL plan steps completely. Do not output any text at any point — every response must be a tool call. Start editing files immediately after minimal exploration. After ALL edits are complete, run each command listed under "Verification commands:" exactly as written, in order. Do not modify or pipe the commands. Output text only as the final summary after all work is done. ${planProblemInstruction}`;

export const oaiTddImplementTail
  = `Implement ALL plan steps completely. Do not output any text at any point — every response must be a tool call. Start editing files immediately after minimal exploration. ${redGreenWorkflowInstruction} After all behaviors are green, run each command listed under "Verification commands:" exactly as written, in order. Do not modify or pipe the commands. Output text only as the final summary after all work is done. ${planProblemInstruction}`;

const buildInitialPrompt = (
  taskBriefParams: BuildPlanContextParams, contextMd: string | null, tail: string,
): string =>
  [
    contextMd ? contextMd.trimEnd() : '',
    buildTaskBrief(taskBriefParams),
    tail,
  ].filter(Boolean).join('\n\n');

const resolveCompactionThreshold = (stepCount: number): number => {
  if (stepCount <= 5) return 10;
  if (stepCount <= 10) return 20;
  return 30;
};

const buildSystemPromptFromParams = (p: GenerateAndVerifyParams, repoDir: string): string =>
  buildSystemPrompt({ repoDir, conventionsSection: p.conventionsSection });

const createAllTools = (mutable: ToolMutableState, vs: VerifyCommandState, presenter: CliPresenter) => [
  createReadFileTool(), createWriteFileTool(mutable, presenter), createEditFileTool(mutable, presenter),
  createDeleteFileTool(mutable, presenter), createMoveFileTool(mutable, presenter),
  createSearchFilesTool(presenter), createFindFilesTool(presenter), createVerifyCommandTool(vs, presenter),
];

const resolveModel = (
  configService: ConfigService, modelRouting: string | undefined, plan?: ResolutionPlan
): { model: string; logMessage: string } => {
  const fallback = configService.get<string>('ai.model') || DEFAULT_OPENAI_MODEL;
  const fallbackPlan: ResolutionPlan = plan ?? {
    action: 'feature', summary: '', steps: [], estimatedComplexity: 'medium',
  };
  const result = resolveModelRouting({
    routing: (modelRouting ?? 'auto') as 'auto' | 'default' | 'mechanical',
    fallbackDefaultModel: fallback,
    defaultMechanicalModel: DEFAULT_OPENAI_MECHANICAL_MODEL,
    configService, plan: fallbackPlan, adapterLabel: OPENAI_AGENT_LABEL,
  });
  return { model: result.model, logMessage: result.logMessage };
};

const initOpenAiClient = (apiKey: string): { client: OpenAI; provider: OpenAIProvider } => {
  setTracingExportApiKey(apiKey);
  const client = new OpenAI({ apiKey });
  return { client, provider: new OpenAIProvider({ openAIClient: client }) };
};

const buildAgent = (
  model: string,
  instructions: string,
  tools: ReturnType<typeof tool>[]
): Agent<OpenAiImplementerContext> =>
  new Agent<OpenAiImplementerContext>({
    name: 'wf issue:implement openai backend',
    handoffDescription: 'Implements the selected ticket by editing workspace files and validating them with whitelisted verification commands.',
    instructions, model, tools, toolUseBehavior: 'run_llm_again', resetToolChoice: true,
  });

const buildCompactionSession = (
  client: OpenAI, model: string, stepCount: number, loop: StreamLoopState
): OpenAIResponsesCompactionSession => {
  const threshold = resolveCompactionThreshold(stepCount);
  return new OpenAIResponsesCompactionSession({
    client, model, compactionMode: 'auto',
    shouldTriggerCompaction: ({ compactionCandidateItems }) =>
      compactionCandidateItems.length >= threshold || loop.lastObservedInputTokens > COMPACTION_INPUT_TOKEN_CEILING,
  });
};

const buildOaiTaskBriefParams = (params: GenerateAndVerifyParams, repoDir: string): BuildPlanContextParams => ({
  ticketKey: params.ticket.ticketKey, repoDir, repoName: params.repoName,
  repoFiles: params.repoFiles, trackedFilePaths: params.trackedFilePaths,
  verificationScripts: params.verificationScripts, planSteps: planStepDescriptions(params.planArtifact.plan.steps),
  planSummary: params.planArtifact.plan.summary, planAction: params.planArtifact.plan.action,
  planRisks: formatPlanRisks(params.planArtifact.plan.risks), assumptionEvidence: params.assumptionEvidence,
  contextFiles: params.contextFiles,
  figmaContextSection: params.figmaContextSection,
  phases: params.planArtifact.plan.phases ?? undefined,
});

type OpenAiRunResult = {
  sessionId?: string; verificationOutcomes: VerificationOutcome[]; modelsUsed?: string[]; planProblems?: PlanProblem[];
  finalMessage?: string;
};

@Injectable()
export class OpenAIAgentAdapter implements ImplementerBackend {
  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter(),
  ) {}

  async generateAndVerify(
    params: GenerateAndVerifyParams & { options: ImplementerOptions }
  ): Promise<OpenAiRunResult> {
    const repoDir = params.options.repoDir ?? process.cwd();
    return raceChatTurnBounds({
      logLabel: OPENAI_AGENT_LABEL,
      turnTimeouts: resolveStageTurnTimeouts(this.configService, 'implement'),
      run: async ({ abortController, touch, restartClock, keepAlive }) => {
        const c = await this.buildRunComponents(params, repoDir, params.options, {
          signal: abortController.signal, touch, restartClock, keepAlive,
        });
        return this.executeAgentRun(params, c);
      },
    });
  }

  private buildRunResult(
    c: Awaited<ReturnType<OpenAIAgentAdapter['buildRunComponents']>>,
    verificationScripts: VerificationScript[],
    notApplicableFiles: Set<string>,
    planProblems: PlanProblem[],
    outcome: LoopOutcome,
  ): OpenAiRunResult {
    logFileSummary(
      c.mutable.fileChangeStatus, notApplicableFiles, verificationScripts, buildAllowedCommands(verificationScripts),
      this.presenter);
    const verificationOutcomes = resolveSkippedSteps(verificationScripts, c.vs.verificationOutcomes);
    printVerificationReport(verificationOutcomes, this.presenter);
    return {
      sessionId: outcome.responseId, verificationOutcomes, modelsUsed: [c.model], planProblems,
      ...buildFinalMessageField({ label: OPENAI_AGENT_LABEL, text: outcome.lastText, presenter: this.presenter }),
    };
  }

  private async executeAgentRun(
    params: GenerateAndVerifyParams & { options: ImplementerOptions },
    c: Awaited<ReturnType<OpenAIAgentAdapter['buildRunComponents']>>
  ): Promise<OpenAiRunResult> {
    const run = await this.runInitialStream(c, params.options.resumeProviderSessionId);
    logCompletion(run, c.loop.usageSummary, c.model, this.presenter);
    const notApplicableFiles = new Set<string>();
    const planProblems: PlanProblem[] = [];
    collectPlanProblems(planProblems, finalOutputText(run), {
      stepCount: params.planArtifact.plan.steps.length, present: line => this.presenter.printValue(line),
    });
    const outcome = await runContinuationLoop(
      this.buildContinuationLoopParams(params, c, { run, notApplicableFiles, planProblems }), this.presenter);
    return this.buildRunResult(c, params.verificationScripts, notApplicableFiles, planProblems, outcome);
  }

  private buildContinuationLoopParams(
    params: GenerateAndVerifyParams & { options: ImplementerOptions },
    c: Awaited<ReturnType<OpenAIAgentAdapter['buildRunComponents']>>,
    state: { run: OaiStreamedRun; notApplicableFiles: Set<string>; planProblems: PlanProblem[] },
  ): ContinuationLoopParams {
    return {
      ...state, config: c.config, loop: c.loop, repoFiles: params.repoFiles, repoName: params.repoName,
      failures: c.mutable.validationFailures, planStepCount: params.planArtifact.plan.steps.length,
      taskBriefParams: buildOaiTaskBriefParams(params, params.options.repoDir ?? process.cwd()),
    };
  }

  private async runInitialStream(
    c: Awaited<ReturnType<OpenAIAgentAdapter['buildRunComponents']>>, resumeResponseId: string | undefined
  ): Promise<OaiStreamedRun> {
    try {
      return await this.streamInitialRun(c, resumeResponseId);
    } catch (error) {
      if (!resumeResponseId || !isStaleResumeError(error)) throw error;
      const cause = (error instanceof Error ? error.message : String(error)).replaceAll(/\s+/g, ' ').slice(0, 300);
      const message = `issue.session.resume-fallback stage=implement provider=openai backend=agent cause=${cause}`
        + ` dropped-session=${resumeResponseId}`;
      this.presenter.agentLine(OPENAI_AGENT_LABEL, message, 'warning', { logToFile: false });
      appendToLogFile('WARN', message, OPENAI_AGENT_LABEL);
      return this.streamInitialRun(c, undefined);
    }
  }

  private async streamInitialRun(
    c: Awaited<ReturnType<OpenAIAgentAdapter['buildRunComponents']>>, previousResponseId: string | undefined
  ): Promise<OaiStreamedRun> {
    c.loop.restartClock();
    const started = await c.config.runner.run(c.agent, c.prompt, {
      stream: true, context: c.context, maxTurns: null, session: c.config.compaction,
      ...(c.config.signal && { signal: c.config.signal }),
      ...(previousResponseId && { previousResponseId }),
    });
    const run = await runStreamWithRetry(started, c.config, c.loop, '', this.presenter);
    throwOnRunError(run, '', this.presenter);
    return run;
  }

  private initProvider(options: ImplementerOptions, plan?: ResolutionPlan) {
    const apiKey = this.configService.get<string>('ai.openaiApiKey');
    if (!apiKey) throw new ConfigurationError('OpenAI agent backend requires `ai.openaiApiKey` to be configured.');
    const { client, provider } = initOpenAiClient(apiKey);
    const { model, logMessage } = resolveModel(this.configService, options.modelRouting, plan);
    this.presenter.accent(`  ${logMessage}`);
    return { apiKey, client, provider, model };
  }

  private initMutableState(scripts: VerificationScript[], keepAlive: <T>(work: Promise<T>) => Promise<T>) {
    const mutable: ToolMutableState = {
      fileChangeStatus: new Map(), changedFilesSinceLastVerification: new Set(), validationFailures: [],
      fileChangeEvents: 0,
    };
    const vs: VerifyCommandState = {
      verificationCommandOrder: buildVerificationCommandOrder(scripts),
      previousSnapshot: undefined, changedFiles: mutable.changedFilesSinceLastVerification,
      verificationScripts: scripts, verificationOutcomes: [], keepAlive,
    };
    return { mutable, vs };
  }

  private async buildRunComponents(
    params: GenerateAndVerifyParams, repoDir: string, options: ImplementerOptions,
    bounds: {
      signal: AbortSignal; touch: () => void; restartClock: () => void; keepAlive: <T>(work: Promise<T>) => Promise<T>;
    },
  ) {
    const { client, provider, model } = this.initProvider(options, params.planArtifact.plan);
    const { mutable, vs } = this.initMutableState(params.verificationScripts, bounds.keepAlive);
    const context = this.buildContext(repoDir, options.additionalRepoDirs ?? [], params.verificationScripts);
    const { agent, prompt } = await this.buildAgentAndPrompt(params, repoDir, model, mutable, vs, options);
    const loop = this.buildLoopState(mutable, options, bounds);
    const compaction = buildCompactionSession(client, model, params.planArtifact.plan.steps.length, loop);
    const runner = new Runner({ modelProvider: provider });
    const config: StreamRunConfig = { runner, agent, context, signal: bounds.signal, compaction };
    return { model, config, loop, mutable, vs, agent, prompt, context };
  }

  private buildContext(
    repoDir: string, additionalDirs: string[], scripts: VerificationScript[]
  ): OpenAiImplementerContext {
    return {
      repoDir, readRoots: toWorkspaceRoots(repoDir, additionalDirs),
      allowedVerificationCommands: buildAllowedCommands(scripts),
    };
  }

  private async buildAgentAndPrompt(
    params: GenerateAndVerifyParams, repoDir: string, model: string,
    mutable: ToolMutableState, vs: VerifyCommandState, options: ImplementerOptions
  ) {
    this.warnUnsupportedScreenshots(params.uiDesignScreenshotPaths);
    const agent = await this.createAgent(params, repoDir, model, mutable, vs, options);
    const contextMd = await loadAiContextConfig(
      path.join(os.homedir(), '.openai', 'AGENTS.md'), 'AGENTS.md', 'openai', true
    );
    const tail = params.skillNames?.includes(TDD_SKILL_ID) ? oaiTddImplementTail : oaiImplementTail;
    const prompt = options.initialPromptOverride
      ?? buildInitialPrompt(buildOaiTaskBriefParams(params, repoDir), contextMd, tail);
    return { agent, prompt };
  }

  private buildAgentSystemPrompt(params: GenerateAndVerifyParams, repoDir: string): string {
    const base = buildSystemPromptFromParams(params, repoDir);
    const compliance = buildUiDesignComplianceSystemPromptSection({
      uiDesignScreenshots: params.uiDesignScreenshotPaths,
    });
    return compliance ? `${base}\n\n${compliance}` : base;
  }

  private async createAgent(
    params: GenerateAndVerifyParams, repoDir: string, model: string,
    mutable: ToolMutableState, vs: VerifyCommandState, options: ImplementerOptions
  ): Promise<OaiAgent> {
    const sysPrompt = this.buildAgentSystemPrompt(params, repoDir);
    const preamble = buildPriorStagePreamble(options.priorStageSummary);
    const skillFragment = await this.buildSkillFragment(params);
    return buildAgent(model, `${preamble}${sysPrompt}${skillFragment}`, createAllTools(mutable, vs, this.presenter));
  }

  private warnUnsupportedScreenshots(uiDesignScreenshotPaths: string[] | undefined): void {
    if (!uiDesignScreenshotPaths?.length) return;
    const message = 'UI design screenshots are not supported on the OpenAI agent backend; '
      + `${uiDesignScreenshotPaths.length} screenshot(s) will not be visible to the agent.`;
    this.presenter.agentLine(OPENAI_AGENT_LABEL, message, 'warning', { logToFile: false });
    appendToLogFile('WARN', message, OPENAI_AGENT_LABEL);
  }

  private async buildSkillFragment(params: GenerateAndVerifyParams): Promise<string> {
    const skillPart = params.skillNames?.length ? await buildSkillPromptFragment(params.skillNames, OPENAI_AGENT_LABEL, colors.cyan) : '';
    const figmaPart = params.figmaContextSection ? `\n\n${params.figmaContextSection}` : '';
    return `${skillPart}${figmaPart}`;
  }

  private buildLoopState(
    mutable: ToolMutableState, options: ImplementerOptions,
    { touch, restartClock }: { touch: () => void; restartClock: () => void },
  ): StreamLoopState {
    return {
      touch,
      restartClock,
      reportResponseId: createResponseIdReporter(options.onProviderSessionId),
      usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, compacted: false },
      fileChangeStatus: mutable.fileChangeStatus,
      lastObservedInputTokens: 0, consecutiveRateLimitAttempts: 0, eventsInSegment: 0,
      get fileChangeEvents() { return mutable.fileChangeEvents; },
    };
  }
}
