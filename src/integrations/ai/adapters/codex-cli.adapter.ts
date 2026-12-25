import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { colors } from '../../../common/presentation/theme';
import * as path from 'node:path';
import type { BuildTaskBriefParams, PlanProblem, ProviderSessionIdCallback } from '../../../common/types/agent.schema';
import { AiProviderError } from '../../../common/utils/errors';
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
import { DEFAULT_OPENAI_MODEL, DEFAULT_OPENAI_MECHANICAL_MODEL, resolveModelRouting, resolveProviderModel, discoverChangedFiles, redGreenWorkflowInstruction, collectPlanProblems, planProblemInstruction, buildTaskBrief, resolveLoadedSkillNames } from './shared-routing';
import { buildSystemPrompt } from './anthropic-agent.adapter';
import { formatUiDesignScreenshotPathsPromptSection } from '../prompt-fragments';
import { buildSkillPromptFragment, fragmentIncludesSkill, TDD_SKILL_ID } from '../../../skills/skill-content';
import { assertCodexCliAvailable, buildCodexCliArgs, CLI_INACTIVITY_TIMEOUT_MS, CLI_TIMEOUT_MS, spawnCodex, type CodexCliMessage } from './codex-cli-runner';
import {
  printVerificationReport, getEnforcedFailures, hasInterruptedOutcome,
  advanceVerificationStall, buildVerificationFixPrompt, runProgrammaticVerification, type FailureSetHistory,
  countFailureUnits, partitionFailures, STALL_THRESHOLD,
} from './verification-report';
import { createStallTracker, DEFAULT_STALL_WINDOW, type StallTracker } from '../../../common/stall/stall-tracker';
import { appendStyleCheckAfterPolicy } from './style-check-verification';
import type { WfStyleCheckConfig } from '../../../common/types/config.schema';
import { logFileSummary } from './file-summary';
import { buildFinalMessageField } from './final-message';
import { diffSnapshots, logFileChange, readHeadContent, trySnapshotChangedFiles, type FileSnapshot } from './bash-file-changes';
import { truncateLogText, LOG_TEXT_MAX, LOG_AGENT_TEXT_MAX } from '../log-text';

const CODEX_ADAPTER_LABEL = 'codex-cli';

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

type CodexSessionResult = {
  sessionId?: string;
  verificationOutcomes: VerificationOutcome[];
  modelsUsed: string[];
  verificationPassCount: number;
  planProblems: PlanProblem[];
  finalMessage?: string;
};

type AssistantBlock = { type: string; name?: string; input?: Record<string, unknown> };

type ActivityState = {
  lastVerificationCommand?: string;
  verificationOutcomes: VerificationOutcome[];
  planProblems: PlanProblem[];
};

type CodexVerificationLoopParams = {
  params: GenerateAndVerifyParams;
  activityState: ActivityState;
  touchedFiles: Set<string>;
  sessionId: string | undefined;
  model: string;
  repoDir: string;
  skillNames?: string[];
};

type StreamContext = {
  cliArgs: string[];
  repoDir: string;
  implementPrompt: string;
  touchedFiles: Set<string>;
  activityState: ActivityState;
  verificationScripts: VerificationScript[];
  planStepCount: number;
  wallClockMs: number;
  inactivityMs: number;
  onProviderSessionId?: ProviderSessionIdCallback;
};

const buildPriorStagePreamble = (options: ImplementerOptions): string =>
  options.priorStageSummary
    ? `<prior-stage-context>\n${options.priorStageSummary}\n</prior-stage-context>\n\nNote: The above is background context from a previous workflow stage.\nYour current stage's instructions take precedence over any conflicting details above.\n\n`
    : '';

const buildCodexRawSystemPrompt = (params: GenerateAndVerifyParams, repoDir: string): string =>
  buildSystemPrompt({ repoDir, conventionsSection: params.conventionsSection });

const buildCodexSkillFragment = async (params: GenerateAndVerifyParams): Promise<string> =>
  params.skillNames?.length ? await buildSkillPromptFragment(params.skillNames, CODEX_ADAPTER_LABEL, colors.cyan) : '';

const codexImplementTail
  = `Implement the changes described above now. Read existing files, apply changes. After ALL edits are complete, run each command listed under "Verification commands:" exactly as written, in order. Do not modify or pipe the commands. ${planProblemInstruction}`;

const codexTddImplementTail
  = `Implement the changes described above now. Read existing files, apply changes. ${redGreenWorkflowInstruction} After all behaviors are green, run each verification command provided exactly as written, in order. Do not modify or pipe the commands. ${planProblemInstruction}`;

const buildCodexTaskBriefParams = (params: GenerateAndVerifyParams): BuildTaskBriefParams => ({
  ticketKey: params.ticket.ticketKey, repoName: params.repoName,
  repoFiles: params.repoFiles, trackedFilePaths: params.trackedFilePaths,
  verificationScripts: params.verificationScripts, planSteps: planStepDescriptions(params.planArtifact.plan.steps),
  planSummary: params.planArtifact.plan.summary, planAction: params.planArtifact.plan.action,
  planRisks: formatPlanRisks(params.planArtifact.plan.risks), assumptionEvidence: params.assumptionEvidence,
  contextFiles: params.contextFiles,
  figmaContextSection: params.figmaContextSection, phases: params.planArtifact.plan.phases ?? undefined,
});

const buildCodexImplementPrompt = async (params: GenerateAndVerifyParams, repoDir: string): Promise<string> => {
  const systemPrompt = buildCodexRawSystemPrompt(params, repoDir);
  const preamble = buildPriorStagePreamble(params.options);
  const screenshotPaths = params.uiDesignScreenshotPaths?.length
    ? `\n\n${formatUiDesignScreenshotPathsPromptSection(params.uiDesignScreenshotPaths)}`
    : '';
  const skillFragment = await buildCodexSkillFragment(params);
  const taskBrief = buildTaskBrief(buildCodexTaskBriefParams(params));
  const tddUsed = params.tddConfigured || fragmentIncludesSkill(skillFragment, TDD_SKILL_ID);
  const tail = tddUsed ? codexTddImplementTail : codexImplementTail;
  return `${preamble}${systemPrompt}\n\n${taskBrief}${screenshotPaths}${skillFragment}\n\n${tail}`;
};

const logCommandStarted = (message: CodexCliMessage, presenter: CliPresenter): boolean => {
  if (message.type !== 'item.started') return false;
  if (message.item?.type !== 'command_execution' || !message.item.command) return false;
  const cmd = truncateLogText(message.item.command, LOG_TEXT_MAX);
  presenter.agentLine(CODEX_ADAPTER_LABEL, `Running: ${cmd}`, 'accent');
  return true;
};

const logCommandCompleted = (message: CodexCliMessage, presenter: CliPresenter): boolean => {
  if (message.type !== 'item.completed') return false;
  if (message.item?.type !== 'command_execution') return false;
  const shortCmd = truncateLogText(message.item.command ?? 'unknown', LOG_TEXT_MAX);
  if (message.item.exit_code === 0) {
    presenter.agentLine(CODEX_ADAPTER_LABEL, `Command completed: ${shortCmd}`, 'success');
  } else if (message.item.exit_code == null) {
    presenter.agentLine(CODEX_ADAPTER_LABEL, `Command status unknown: ${shortCmd}`, 'muted');
  } else {
    presenter.agentLine(CODEX_ADAPTER_LABEL, `Command failed (exit ${message.item.exit_code}): ${shortCmd}`, 'error');
  }
  return true;
};

const logCodexCommandEvent = (message: CodexCliMessage, presenter: CliPresenter): boolean =>
  logCommandStarted(message, presenter) || logCommandCompleted(message, presenter);

const resolveBlockFilePath = (input: Record<string, unknown>): string => {
  if (typeof input['file_path'] === 'string') return input['file_path'];
  if (typeof input['path'] === 'string') return input['path'];
  return '';
};

const processAssistantBlock = (
  block: AssistantBlock, repoDir: string, touchedFiles: Set<string>, presenter: CliPresenter): boolean => {
  if (block.type !== 'tool_use' || !block.name) return false;
  if (!['write', 'edit', 'Write', 'Edit'].includes(block.name)) return false;
  const filePath = resolveBlockFilePath(block.input ?? {});
  if (!filePath) return false;
  const relativePath = path.isAbsolute(filePath) ? path.relative(repoDir, filePath) : filePath;
  touchedFiles.add(relativePath);
  presenter.agentLine(CODEX_ADAPTER_LABEL, `File updated: ${relativePath}`, 'muted');
  return true;
};

const logCodexAssistantBlocks = (
  message: CodexCliMessage, repoDir: string, touchedFiles: Set<string>, presenter: CliPresenter): boolean => {
  if (message.type !== 'assistant') return false;
  const innerMessage = message.message as { content?: AssistantBlock[] } | undefined;
  const blocks = innerMessage?.content;
  if (!Array.isArray(blocks)) return false;
  let wrote = false;
  for (const block of blocks) if (processAssistantBlock(block, repoDir, touchedFiles, presenter)) wrote = true;
  return wrote;
};

const logAgentSummary = (message: CodexCliMessage, presenter: CliPresenter): void => {
  if (message.type !== 'item.completed' || message.item?.type !== 'agent_message') return;
  const summary = message.item.text?.trim();
  if (!summary) return;
  presenter.section('\n  Summary:');
  for (const line of summary.split('\n')) {
    if (line.trim()) presenter.accent(`    ${line}`);
  }
};

const trackMessageFiles = (message: CodexCliMessage, repoDir: string, touchedFiles: Set<string>): boolean => {
  if (!message.files || message.files.length === 0) return false;
  for (const { filename } of message.files) {
    const absolutePath = path.isAbsolute(filename) ? filename : path.resolve(repoDir, filename);
    touchedFiles.add(path.relative(repoDir, absolutePath));
  }
  return true;
};

const logAgentMessageText = (message: CodexCliMessage, presenter: CliPresenter): boolean => {
  if (message.type !== 'item.completed' || message.item?.type !== 'agent_message') return false;
  if (!message.item.text) return false;
  const text = truncateLogText(message.item.text, LOG_AGENT_TEXT_MAX);
  presenter.agentLine(CODEX_ADAPTER_LABEL, `Agent: ${text}`, 'accent');
  return true;
};

const matchVerificationScript = (
  command: string, scripts: VerificationScript[],
): VerificationScript | undefined =>
  scripts.find(s => command.includes(s.command) || s.command.includes(command));

const applyCodexVerificationOutcome = (
  message: CodexCliMessage,
  activityState: ActivityState,
  verificationScripts: VerificationScript[],
): void => {
  if (message.type !== 'item.completed' || message.item?.type !== 'command_execution') return;
  const command = message.item.command;
  if (!command || message.item.exit_code == null) return;
  const script = matchVerificationScript(command, verificationScripts);
  if (!script) return;
  const status = message.item.exit_code === 0 ? 'passed' : 'failed';
  activityState.verificationOutcomes.push({ id: script.id, command, policy: script.policy, status });
};

/**
 * A terminal error from the codex runner (timeout, inactivity_timeout, no_progress) ends
 * the message stream with no further activity — silently continuing here would let the
 * implement stage report success on a killed, incomplete run.
 */
const describeTerminalCodexMessage = (message: CodexCliMessage): string => {
  const subtypeSuffix = message.subtype ? ` (${message.subtype})` : '';
  return `Codex CLI returned ${message.type}${subtypeSuffix}.`;
};

const throwOnTerminalCodexError = (message: CodexCliMessage): void => {
  if (!message.is_error) return;
  const detail = message.result ?? describeTerminalCodexMessage(message);
  throw new AiProviderError(`Codex CLI returned an error: ${detail}`, { subtype: message.subtype }, true, 'stall');
};

const processCodexMessage = (
  message: CodexCliMessage, ctx: StreamContext,
  presenter: CliPresenter): { sessionId?: string; wrote: boolean } => {
  if (message.type === 'system' && message.summary)
    presenter.agentLine(CODEX_ADAPTER_LABEL, `${message.summary}`, 'muted');
  if (message.tool_name) presenter.agentLine(CODEX_ADAPTER_LABEL, `Tool: ${message.tool_name}`, 'muted');
  if (logCodexCommandEvent(message, presenter)) return { wrote: false };
  if (logAgentMessageText(message, presenter)) return { wrote: false };
  const wrote = [logCodexAssistantBlocks(message, ctx.repoDir, ctx.touchedFiles, presenter),
    trackMessageFiles(message, ctx.repoDir, ctx.touchedFiles)].some(Boolean);
  logAgentSummary(message, presenter);
  applyCodexVerificationOutcome(message, ctx.activityState, ctx.verificationScripts);
  const sessionId = message.type === 'thread.started' ? message.thread_id : undefined;
  return { sessionId, wrote };
};

type CodexStreamState = {
  sessionId: string | undefined; wrote: boolean; finalMessageText: string; changeBaseline: FileSnapshot | null;
};

const logCodexFileChanges = (
  message: CodexCliMessage, repoDir: string, state: CodexStreamState, presenter: CliPresenter,
): void => {
  if (message.type !== 'item.completed' || !['command_execution', 'file_change'].includes(message.item?.type ?? '')) return;
  const before = state.changeBaseline;
  if (!before) return;
  const after = trySnapshotChangedFiles(repoDir, CODEX_ADAPTER_LABEL, presenter);
  state.changeBaseline = after;
  if (!after) return;
  const readHead = (relativePath: string): string | null => readHeadContent(repoDir, relativePath);
  for (const change of diffSnapshots({ before, after, readHead })) {
    logFileChange(change, CODEX_ADAPTER_LABEL, presenter);
  }
};

const trackFinalAgentMessage = (message: CodexCliMessage, state: CodexStreamState): void => {
  if (message.type !== 'item.completed' || message.item?.type !== 'agent_message') return;
  state.finalMessageText = message.item.text ?? '';
};

const applyCodexMessage = (
  message: CodexCliMessage, ctx: StreamContext, state: CodexStreamState,
  presenter: CliPresenter): void => {
  throwOnTerminalCodexError(message);
  trackFinalAgentMessage(message, state);
  const result = processCodexMessage(message, ctx, presenter);
  logCodexFileChanges(message, ctx.repoDir, state, presenter);
  if (result.sessionId && result.sessionId !== state.sessionId) ctx.onProviderSessionId?.(result.sessionId);
  if (result.sessionId) state.sessionId = result.sessionId;
  if (result.wrote) state.wrote = true;
};

const processCodexStream = async (
  ctx: StreamContext,
  initialSessionId: string | undefined,
  presenter: CliPresenter): Promise<{ sessionId: string | undefined; wrote: boolean; finalMessageText: string }> => {
  const state: CodexStreamState = { sessionId: initialSessionId, wrote: false, finalMessageText: '',
    changeBaseline: trySnapshotChangedFiles(ctx.repoDir, CODEX_ADAPTER_LABEL, presenter),
  };
  for await (const message of spawnCodex(
    ctx.cliArgs, ctx.repoDir, ctx.implementPrompt, undefined, ctx.wallClockMs, ctx.inactivityMs,
  )) {
    applyCodexMessage(message, ctx, state, presenter);
  }
  collectPlanProblems(ctx.activityState.planProblems, state.finalMessageText, {
    stepCount: ctx.planStepCount, present: line => presenter.printValue(line),
  });
  return state;
};

const resolveCodexModelRouting = (
  options: ImplementerOptions,
  planArtifact: PlanArtifact,
  configService: ConfigService,
) =>
  resolveModelRouting({
    routing: options.modelRouting ?? 'auto',
    fallbackDefaultModel: resolveProviderModel(configService, 'openai', DEFAULT_OPENAI_MODEL),
    defaultMechanicalModel: DEFAULT_OPENAI_MECHANICAL_MODEL,
    configService,
    plan: planArtifact.plan,
    adapterLabel: CODEX_ADAPTER_LABEL,
  });

const resolveCodexModel = (
  options: ImplementerOptions,
  planArtifact: PlanArtifact,
  configService: ConfigService,
  presenter: CliPresenter): string => {
  const result = resolveCodexModelRouting(options, planArtifact, configService);
  presenter.accent(`  ${result.logMessage}`);
  return result.model;
};

type RunCodexStreamResult = { sessionId: string | undefined; touchedFiles: Set<string>; finalMessageText: string };

const buildStreamContext = async (
  params: GenerateAndVerifyParams, repoDir: string, model: string, activityState: ActivityState,
  wallClockMs: number, inactivityMs: number,
): Promise<StreamContext> => {
  const implementPrompt = params.options.initialPromptOverride ?? await buildCodexImplementPrompt(params, repoDir);
  // TODO: live-test that the `--sandbox workspace-write` sandbox behind 'full-auto' allows `mkdir -p` and `mv`
  // inside the repo, as the Codex docs state. Untested: the Codex usage limit blocked the check on 2026-12-25.
  const cliArgs = buildCodexCliArgs({
    prompt: implementPrompt, model, cwd: repoDir, permissionMode: 'full-auto',
    sessionId: params.options.resumeProviderSessionId,
  });
  return {
    cliArgs, repoDir, implementPrompt, wallClockMs, inactivityMs,
    touchedFiles: new Set<string>(), activityState, verificationScripts: params.verificationScripts,
    planStepCount: params.planArtifact.plan.steps.length,
    onProviderSessionId: params.options.onProviderSessionId,
  };
};

const runCodexStream = async (
  params: GenerateAndVerifyParams, repoDir: string, model: string, activityState: ActivityState,
  wallClockMs: number, inactivityMs: number,
  presenter: CliPresenter): Promise<RunCodexStreamResult> => {
  const ctx = await buildStreamContext(params, repoDir, model, activityState, wallClockMs, inactivityMs);
  const { sessionId, finalMessageText }
    = await processCodexStream(ctx, params.options.resumeProviderSessionId, presenter);
  return { sessionId, touchedFiles: ctx.touchedFiles, finalMessageText };
};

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

@Injectable()
export class CodexCliAdapter implements ImplementerBackend {
  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter(),
  ) {}

  private resolveImplementTimeouts(): { wallClockMs: number; inactivityMs: number } {
    return {
      wallClockMs: this.configService.get<number>('stages.implement.wallClockMs', CLI_TIMEOUT_MS),
      inactivityMs: this.configService.get<number>(
        'stages.implement.inactivityMs', CLI_INACTIVITY_TIMEOUT_MS,
      ),
    };
  }

  async generateAndVerify(
    params: GenerateAndVerifyParams,
  ): Promise<{
    sessionId?: string; verificationOutcomes: VerificationOutcome[];
    modelsUsed?: string[]; verificationPassCount: number; planProblems: PlanProblem[]; finalMessage?: string;
  }> {
    const repoDir = params.options.repoDir ?? process.cwd();
    assertCodexCliAvailable();
    const model = resolveCodexModel(params.options, params.planArtifact, this.configService, this.presenter);
    return this.runCodexSession(params, model, repoDir);
  }

  private async runCodexSession(
    params: GenerateAndVerifyParams, model: string, repoDir: string,
  ): Promise<CodexSessionResult> {
    this.presenter.accent(colors.bold(`\n  [${CODEX_ADAPTER_LABEL}] Running Codex CLI agent in ${repoDir}...`));
    const activityState: ActivityState = { verificationOutcomes: [], planProblems: [] };
    const { wallClockMs, inactivityMs } = this.resolveImplementTimeouts();
    const { sessionId, touchedFiles, finalMessageText } = await runCodexStream(
      params, repoDir, model, activityState, wallClockMs, inactivityMs,
      this.presenter);
    await discoverChangedFiles(repoDir, touchedFiles, this.presenter);
    const finalized = await this.finalizeCodexSession({
      params, activityState, touchedFiles, sessionId, model, finalMessageText,
    });
    return { ...finalized, modelsUsed: [model] };
  }

  private logSessionSummary(touchedFiles: Set<string>, sessionId: string | undefined): void {
    logFileSummary(touchedFiles, new Set(), this.presenter);
    if (sessionId) this.presenter.agentLine(CODEX_ADAPTER_LABEL, `Provider session: ${sessionId}`, 'muted');
  }

  private async finalizeCodexSession(p: {
    params: GenerateAndVerifyParams; activityState: ActivityState; touchedFiles: Set<string>;
    sessionId: string | undefined; model: string; finalMessageText: string;
  }): Promise<Omit<CodexSessionResult, 'modelsUsed'>> {
    const { params, activityState, touchedFiles, sessionId, model } = p;
    this.logSessionSummary(touchedFiles, sessionId);
    const repoDir = params.options.repoDir ?? process.cwd();
    const skillNames = resolveLoadedSkillNames(params, params.options);
    const { outcomes, verificationPassCount, lastText } = await this.runProgrammaticVerificationLoop({
      params, activityState, touchedFiles, sessionId, model, repoDir, skillNames,
    });
    printVerificationReport(outcomes, this.presenter);
    const { planProblems } = activityState;
    return {
      sessionId, verificationOutcomes: outcomes, verificationPassCount, planProblems,
      ...buildFinalMessageField({
        label: CODEX_ADAPTER_LABEL, text: lastText || p.finalMessageText, presenter: this.presenter,
      }),
    };
  }

  private logFixPassStart(passNumber: number, failureCount: number): void {
    this.presenter.note('warning', `\n  [${CODEX_ADAPTER_LABEL}] Fix pass ${passNumber}: `
    + `${failureCount} enforced verification(s) failed — sending back for resolution`, 0);
  }

  private async runCodexFixPass(p: {
    ctx: StreamContext; sessionId: string; model: string;
    codeFailures: VerificationOutcome[]; passNumber: number; repoFiles: string[]; skillNames?: string[];
  }): Promise<{ sessionId: string | undefined; wrote: boolean; finalMessageText: string }> {
    this.logFixPassStart(p.passNumber, p.codeFailures.length);
    const fixPrompt = buildVerificationFixPrompt(p.codeFailures, p.repoFiles, p.skillNames);
    const fixArgs = buildCodexCliArgs(
      { prompt: fixPrompt, model: p.model, cwd: p.ctx.repoDir, permissionMode: 'full-auto', sessionId: p.sessionId },
    );
    const fixCtx = { ...p.ctx, cliArgs: fixArgs, implementPrompt: fixPrompt };
    const { sessionId, wrote, finalMessageText } = await processCodexStream(fixCtx, p.sessionId, this.presenter);
    if (sessionId) await discoverChangedFiles(p.ctx.repoDir, p.ctx.touchedFiles, this.presenter);
    return { sessionId, wrote, finalMessageText };
  }

  private logSkippedCommandFailures(commandFailures: VerificationOutcome[]): void {
    for (const cf of commandFailures) {
      this.presenter.progress(`    [${CODEX_ADAPTER_LABEL}] Skipping unfixable command: ${cf.command}`);
    }
  }

  private async tryReuseVerification(
    repoDir: string, scriptIds: readonly string[], passNumber: number, verificationSkipCache?: VerificationSkipCache,
  ): Promise<VerificationPass | undefined> {
    const reused = await verificationSkipCache?.tryReuse({ repoDir, scriptIds });
    if (!reused) return undefined;
    this.presenter.note('info', `\n  [${CODEX_ADAPTER_LABEL}] verification.skipped reason=unchanged-signature pass=${passNumber}`, 0);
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

  private buildBaseStreamContext(
    params: GenerateAndVerifyParams, activityState: ActivityState, touchedFiles: Set<string>, repoDir: string,
  ): StreamContext {
    const { wallClockMs, inactivityMs } = this.resolveImplementTimeouts();
    return {
      cliArgs: [], repoDir, implementPrompt: '', touchedFiles,
      activityState, verificationScripts: params.verificationScripts,
      planStepCount: params.planArtifact.plan.steps.length,
      wallClockMs, inactivityMs,
    };
  }

  private async attemptCodexFix(
    ctx: StreamContext, p: CodexVerificationLoopParams,
    passNumber: number, sessionId: string, codeFailures: VerificationOutcome[],
  ): Promise<{ sessionId: string | undefined; wrote: boolean; finalMessageText: string }> {
    const fix = await this.runCodexFixPass({
      ctx, sessionId, model: p.model, codeFailures, passNumber, repoFiles: p.params.repoFiles,
      skillNames: p.skillNames,
    });
    if (!fix.wrote) this.presenter.agentLine(CODEX_ADAPTER_LABEL, `No files written during fix pass — skipping re-verification`, 'muted');
    return fix;
  }

  private async initVerificationFixState(p: CodexVerificationLoopParams): Promise<VerificationFixState> {
    const passNumber = (p.params.verificationPassOffset ?? 0) + 1;
    const { outcomes, codeFailures, interrupted } = await this.evaluateVerificationPass(
      p.params.verificationScripts, p.repoDir, passNumber, p.params.verificationSkipCache, p.params.onVerificationStart
    );
    return {
      outcomes, codeFailures, interrupted, sessionId: p.sessionId,
      failureHistory: {}, stalled: 0, readOnly: 0, passNumber, exhausted: false, lastText: '',
      changeTracker: createStallTracker({ window: DEFAULT_STALL_WINDOW }),
    };
  }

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
      this.presenter.note('warning', `\n  [${CODEX_ADAPTER_LABEL}] verification.change-signature.failed error=${message}`, 0);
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
      adapterLabel: CODEX_ADAPTER_LABEL, threshold: this.resolveStallThreshold(), presenter: this.presenter,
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
      `\n  [${CODEX_ADAPTER_LABEL}] verification.stalled reason=${verdict} window=[${state.changeTracker.history.join(',')}]`,
      0,
    );
    state.exhausted = true;
  }

  private async runVerificationFixIteration(
    ctx: StreamContext, p: CodexVerificationLoopParams, state: VerificationFixState
  ): Promise<void> {
    state.readOnly++;
    const { sessionId } = state;
    if (!sessionId) return;
    const fix = await this.attemptCodexFix(ctx, p, state.passNumber, sessionId, state.codeFailures);
    state.sessionId = fix.sessionId;
    if (fix.finalMessageText.trim()) state.lastText = fix.finalMessageText;
    if (!state.sessionId || !fix.wrote) return;
    await this.applySuccessfulFix(
      p.params.verificationScripts, p.repoDir, state,
      p.params.getChangeSignature, p.params.verificationSkipCache, p.params.onVerificationStart,
    );
  }

  private async runProgrammaticVerificationLoop(
    p: CodexVerificationLoopParams,
  ): Promise<{ outcomes: VerificationOutcome[]; verificationPassCount: number; lastText: string }> {
    const ctx = this.buildBaseStreamContext(p.params, p.activityState, p.touchedFiles, p.repoDir);
    const state = await this.initVerificationFixState(p);
    while (this.shouldRunFixIteration(state)) {
      await this.runVerificationFixIteration(ctx, p, state);
    }
    if (state.interrupted) {
      this.presenter.note('warning', `\n  [${CODEX_ADAPTER_LABEL}] verification.fix-loop-stopped reason=interrupted`, 0);
    }
    const verificationPassCount = state.passNumber - (p.params.verificationPassOffset ?? 0);
    return { outcomes: state.outcomes, verificationPassCount, lastText: state.lastText };
  }
}
