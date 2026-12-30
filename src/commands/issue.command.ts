import { Command, CommandRunner, Option } from 'nest-commander';
import { parseJiraApiMode, setJiraApiModeOverride } from '../integrations/jira/jira-api-mode-override';
import type { JiraApiMode } from '../integrations/jira/jira-api-mode-override';
import type { PlanRisk } from '../common/types/ai.schema';
import { formatPlanRisk } from '../common/utils/plan-risk';
import { formatApprovalVerdict } from '../common/presentation/approval-verdict';
import { formatIssueLabel } from '../common/utils/risk-adjusted-severity';
import {
  buildReviewResolutionTicket, filterReviewIssues, findRepeatedIssues, createResolutionDiffDir, saveResolutionDiff,
  buildReviewResolutionChoices, toSeverityFilter, deriveRepoReviewScope, ReviewPresenter,
  type ReviewSeverityFilter, type ReviewResolutionChoice,
} from '../review';
import type { CodeIssue } from '../common/types/review.schema';
import { ensureWfHome } from '../common/utils/ensure-wf-home';
import { ConversationService } from '../integrations/ai/conversation/conversation.service';
import { ConversationContext, WorkflowStage as ConvWorkflowStage } from '../integrations/ai/conversation/interfaces';
import { DryRunPreviewService } from '../common/preview/dry-run-preview.service';
import { buildTicketMarkdownPreview } from '../common/preview/preview.helpers';
import { ValidationError } from '../common/utils/errors';
import { parsePositiveIntegerFlag } from './parse-positive-integer-flag';
import { assertUsableBranchNamePattern } from '../integrations/git/branch-name';
import { resolveCommitPolicy } from '../common/utils/implement-commit-policy';
import { extractTicketKeyFromSourceName } from '../common/utils/commit-ticket-key';
import type { CommitFormat } from '../workflows/stages/commit-stage.service';
import { executeAsyncWithCatch } from '../common/utils/execute-with-catch';
import { dedupeRepoDirs, withDedupedRepos } from '../common/utils/dedupe-repo-dirs';
import { assertReposResolvable, isRepoResolvable, resolveRepoBasePath, scaffoldNewRepo, toRepoBasenames, toRepoKeys } from '../agents/utils';
import { resolveArtifactDir, resolveCustomArtifactDir } from '../common/utils/wf-paths';
import {
  buildPlanArtifactFilename,
  buildPlanArtifactManifestPath,
  buildSyntheticTicketArtifact,
  hashPlanArtifactSources,
  isPlanToken,
  parsePlanArtifact,
  readPlanArtifactManifest,
  resolvePlanArtifactReference as resolvePlanArtifactReferenceInDir,
  resolvePlanToken,
} from '../common/utils/plan-artifact';
import { resolveCustomSourcePath } from '../common/utils/custom-source';
import { Inject, Optional } from '@nestjs/common';
import { resolveCommitScopeSummary } from '../common/utils/resolve-commit-scope-summary';
import { resolveCustomReviewArtifactPath, resolveReviewArtifactPath } from '../common/utils/resolve-review-summary';
import { deriveCommitDescriptionPath } from '../common/utils/commit-description-artifact';
import { GitService } from '../integrations/git/git.service';
import { getLoadedWfConfig, initializeWfConfig } from '../config/wf-config-loader';
import { parseReposOption } from './utils/repos-option';
import { ConfigService } from '@nestjs/config';
import { AiService } from '../integrations/ai/ai.service';
import { withRepoLock } from '../common/utils/repo-lock';
import { COMMAND_DOCS } from '../common/docs/command-docs.registry';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { colors } from '../common/presentation/theme';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AgentOrchestrator } from '../agents/agent-orchestrator.service';
import { warnIfImplementationIncomplete } from '../implement/implementation-completion/completion-guard';
import {
  TicketArtifact,
  PlanArtifact,
  ReviewArtifact,
  ResolutionAction,
  ImplementerOptions,
  ImplementerResult,
} from '../agents/interfaces';
import type { ModelRouting, ResolutionHistory } from '../agents/interfaces';
import type { ProviderSessionIdCallback, RecordsCallback } from '../common/types/agent.schema';
import { isResumableBackend, logStageLifecycle, SessionService } from '../common/session/session.service';
import { collectPriorRecords } from '../common/session/session-records';
import type { PlanTokenResolution } from '../common/types/plan-artifact.schema';
import type {
  ProviderSessionCandidate, SessionState, SessionValidationResult, StageConfigFingerprint,
} from '../common/types/session.schema';
import { resolveDefaultStageBackend, type StageBackendDefaultStageName } from '../config/stage-backend-defaults';
import { resolveProviderModel } from '../integrations/ai/adapters/shared-routing';
import * as crypto from 'node:crypto';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { createPackageManagerPrompts, ensurePackageManagerAvailable } from '../common/utils/ensure-package-manager-available';
import { resolveUiDesignScreenshots } from '../common/utils/resolve-ui-design-screenshots';
import { selectProviderSession, type ProviderSessionSelection } from '../common/utils/provider-session-prompt';
import { PromptService } from '../common/presentation/prompt.service';
import type { Autopilot } from '../common/types/autopilot.schema';
import { resolveAutopilot } from '../autopilot/resolve-autopilot';
import { ReviewResolutionDecisionService } from '../autopilot/resolution-decision.service';

const wfConfigExtensions = ['.ts', '.mts', '.js', '.mjs', '.json', '.yaml', '.yml'];

type ReviewLoopContext = {
  resumeProviderSessionId?: string;
  loadedSkills?: string[];
  priorStageSummary?: string;
  forkSession?: boolean;
  estimatedComplexity?: string;
  passCount?: number;
};

const validModelRouting: ModelRouting[] = ['auto', 'default', 'mechanical'];
enum WorkflowStage {
  FETCH = 'fetch',
  PLAN = 'plan',
  IMPLEMENT = 'implement',
  REVIEW = 'review',
  COMMIT = 'commit',
}

const stageOrder = [
  WorkflowStage.FETCH,
  WorkflowStage.PLAN,
  WorkflowStage.IMPLEMENT,
  WorkflowStage.REVIEW,
  WorkflowStage.COMMIT,
];

export const FORK_PASS_THRESHOLD = 5;

export const shouldForkReviewSession = (
  estimatedComplexity: string | undefined,
  passCount: number | undefined,
  resumeSessionId: string | undefined
): boolean => {
  if (!resumeSessionId) return false;
  if (estimatedComplexity === 'high') return true;
  return passCount !== undefined && passCount > FORK_PASS_THRESHOLD;
};

export const resolveReviewResumeId = (
  selection: ProviderSessionSelection | undefined,
  resumeId: string | undefined
): string | undefined => {
  if (selection?.kind === 'provided') return resumeId;
  if (selection?.kind === 'latest' && selection.stage === 'review') return resumeId;
  return undefined;
};

type UiDesignScreenshotsOption = { uiDesignScreenshots?: boolean | string[] } | undefined;

export const isUiDesignScreenshotsRequested = (options: UiDesignScreenshotsOption): boolean =>
  options?.uiDesignScreenshots !== undefined && options.uiDesignScreenshots !== false;

const designConformanceOption = (options: UiDesignScreenshotsOption): { designConformanceRequested?: true } =>
  isUiDesignScreenshotsRequested(options) ? { designConformanceRequested: true } : {};

interface IssueOptions {
  jiraApiMode?: JiraApiMode;
  action?: string;
  autoPilot?: boolean;
  branch?: boolean;
  branchNamePattern?: string;
  concurrency?: number;
  customPlan?: string;
  dryRun?: boolean;
  force?: boolean;
  from?: string;
  modelRouting?: string;
  noBranch?: boolean;
  stayOnCurrentBranch?: boolean;
  pr?: boolean;
  repos?: string[];
  sessionId?: string;
  silent?: boolean;
  sonar?: boolean;
  figma?: boolean;
  uiDesignScreenshots?: boolean | string[];
  skipInstall?: boolean;
  ticketKey?: string;
  to?: string;
  tracker?: string;
}

type PrepareStageSessionParams = {
  sessionState: SessionState | undefined;
  stage: string;
  options: IssueOptions | undefined;
};

type ClosingCommitContext = {
  implementerResult: ImplementerResult | undefined;
  planArtifact: PlanArtifact | undefined;
  reposDirtyBeforeImplement: (string | undefined)[];
};

interface ResolvedWorkflowContext {
  action: ResolutionAction | undefined;
  customSourcePath?: string;
  fromStage: WorkflowStage;
  options: IssueOptions;
  preloadedSession?: SessionState;
  planTokenResolution?: PlanTokenResolution;
  repoBaseDir: string;
  repos: (string | undefined)[];
  skipExisting: boolean;
  stagesToRun: WorkflowStage[];
  ticketKey: string;
  toStage: WorkflowStage;
  trackerDir: string;
  trackerName: string;
}

interface StageSessionResult {
  providerSessionSelection?: ProviderSessionSelection;
  sessionContext: { resumeProviderSessionId?: string; loadedSkills?: string[]; priorStageSummary?: string };
  sessionState: SessionState | undefined;
}

interface DryRunStageCounters {
  terminalLines: string[];
  totalApiCalls: number;
  totalFilesCreated: number;
}

type InteractiveChatOptions = {
  artifactDir: string;
  repoDir: string;
  stage: ConvWorkflowStage;
  ticketKey: string;
  trackerName?: string;
  // workflowState is intentionally typed `any` — it carries heterogeneous stage outputs
  workflowState: any;
};

type ImplementSessionContext = {
  resumeProviderSessionId?: string;
  loadedSkills?: string[];
  priorStageSummary?: string;
  onRecords?: RecordsCallback;
  onProviderSessionId?: ProviderSessionIdCallback;
};

type ImplementStageResult = {
  implementerResult: ImplementerResult | undefined;
  sessionState: SessionState | undefined;
  earlyReturn: boolean;
  expandedRepos: (string | undefined)[];
  primaryRepoSessionId?: string;
};

type ResolutionRound = {
  issues: CodeIssue[];
  planPath?: string;
  diffPath?: string;
};

type ResolutionLoop = {
  round: number;
  diffDir?: string;
  previousRound?: ResolutionRound;
};

type ResolveReviewIssuesArgs = {
  repo: string | undefined;
  reviewArtifact: ReviewArtifact;
  severityFilter: ReviewSeverityFilter;
  reviewContext: ReviewRepoContext;
};

const buildResolutionHistory = (
  previousRound: ResolutionRound | undefined, issues: CodeIssue[]
): ResolutionHistory | undefined => previousRound && {
  previousPlanPath: previousRound.planPath,
  previousDiffPath: previousRound.diffPath,
  repeatedIssues: findRepeatedIssues({ previous: previousRound.issues, current: issues }),
};

const logRepeatedIssues = (round: number, repeated: number, total: number): void =>
  appendToLogFile('INFO', `review.history.repeated round=${round} repeated=${repeated} of=${total}`, 'review');

type SessionRef = {
  current: SessionState | undefined;
  pending: Promise<void>;
  update: (fn: (session: SessionState) => Promise<SessionState>) => Promise<void>;
};

const createSessionRef = (initial: SessionState | undefined): SessionRef => {
  const ref: SessionRef = {
    current: initial,
    pending: Promise.resolve(),
    update: fn => {
      const run = ref.pending.then(async () => {
        ref.current &&= await fn(ref.current);
      });
      ref.pending = run.catch(() => undefined);
      return run;
    },
  };
  return ref;
};

const withPriorRecords = <T extends { priorStageSummary?: string }>(
  context: T, sessionRef: SessionRef, stage: string, repoKey: string
): T => {
  const records = sessionRef.current ? collectPriorRecords(sessionRef.current, stage, repoKey) : '';
  if (!records) return context;
  return { ...context, priorStageSummary: [context.priorStageSummary, records].filter(Boolean).join('\n\n') };
};

type ReviewRunIdentity = {
  ticketKey: string;
  primaryRepo: string | undefined;
  trackerName: string;
  isCustomSource: boolean;
};

type CommitRepoFlags = {
  isMultiRepo: boolean;
  isCustomSource: boolean;
  reviewRepos?: (string | undefined)[];
};

type ReviewRepoContext = {
  isCustomSource: boolean;
  trackerName: string;
  isMultiRepo: boolean;
  options: IssueOptions;
  planArtifact: PlanArtifact | undefined;
  primaryRepo?: string;
  regenerate?: boolean;
  repos: (string | undefined)[];
  sessionContext: ReviewLoopContext;
  ticketArtifact: TicketArtifact;
  ticketKey: string;
};

type ReviewCollectionState = {
  reviewArtifacts: ReviewArtifact[];
  sessionRef: SessionRef;
  repoKeys: string[];
  onProviderSessionId?: ProviderSessionIdCallback;
};

const runNestedStage = async <T>(
  stage: string, fields: Record<string, string>, run: () => Promise<T>
): Promise<T> => {
  const startedAt = Date.now();
  logStageLifecycle('stage.start', { stage, ...fields });
  const result = await run();
  logStageLifecycle('stage.complete', { stage, ...fields, elapsedMs: Date.now() - startedAt });
  return result;
};

@Command({
  name: 'issue',
  description:
    'Complete workflow: fetch, plan, implement, review, and commit. Use --from and --to to control stage range. '
    + 'Pass --repos to specify repositories: the first repo anchors artifact storage; remaining repos expand execution context. '
    + 'Resuming from `--from implement` can accept a hashed plan token or a hashed plan filename; if `--action` is provided, it is validated against the resolved artifact. '
    + 'When `--session-id` is provided, the command resumes saved workflow metadata and rejects a redundant positional plan token.',
  arguments: '[plan-token]',
  options: { isDefault: false },
})
export class IssueCommand extends CommandRunner {
  @Optional()
  @Inject(CliPresenter)
  private readonly presenter: CliPresenter = new CliPresenter();

  constructor(
    private readonly conversationService: ConversationService,
    private readonly configService: ConfigService,
    private readonly dryRunPreview: DryRunPreviewService,
    private readonly agents: AgentOrchestrator,
    private readonly aiService: AiService,
    private readonly sessionService: SessionService,
    private readonly reviewPresenter: ReviewPresenter,
  ) {
    super();
  }

  @Inject(ReviewResolutionDecisionService)
  private readonly reviewResolutionDecisionService: ReviewResolutionDecisionService;

  @Inject(PromptService)
  private readonly promptService: PromptService;

  @Inject(GitService)
  private readonly gitService: GitService;

  @Option({
    flags: '-a, --action <action>',
    description:
      'Resolution action type (feature|fix|investigate) - required for PLAN stage, optional when resuming from a hashed plan artifact; '
      + 'also scopes the diff-grounded commit description generated during the REVIEW stage',
  })
  parseAction(val: string): string {
    return val;
  }

  @Option({
    flags: '--auto-pilot',
    description: 'Answer plan chat, stay-on-branch pull, provider-session and review-resolution prompts automatically (defaults overridable by autopilot in wf.config)',
  })
  parseAutoPilot(): boolean {
    return true;
  }

  @Option({
    flags: '--concurrency <n>',
    description: 'Override stages.implement.planStepVerification.concurrency (max parallel spec-fidelity AI calls, default 2) for this run',
  })
  parseConcurrency(val: string): number {
    return parsePositiveIntegerFlag('--concurrency', val);
  }

  @Option({
    flags: '--branch-name-pattern <pattern>',
    description: 'Override the enforced branch name validation regex from git.branchNamePattern config; must compile as a valid regex',
  })
  parseBranchNamePattern(val: string): string {
    return val;
  }

  @Option({
    flags: '-c, --custom-plan <source.md>',
    description: 'Path to a custom markdown plan source; skips the fetch stage',
  })
  parseCustomPlan(val: string): string {
    return val;
  }

  @Option({
    flags: '--dry-run',
    description: 'Preview the full workflow without making changes',
  })
  parseDryRun(): boolean {
    return true;
  }

  @Option({
    flags: '--figma',
    description: 'Enable Figma link extraction during PLAN and design-conformance checks during IMPLEMENT and REVIEW, overriding stages.plan.figma, stages.implement.figma, and stages.review.figma config',
  })
  parseFigma(): boolean {
    return true;
  }

  @Option({
    flags: '--force',
    description: 'Force refetch and recreate all local artifacts, ignoring any cached files. Cannot be combined with --session-id.',
  })
  parseForce(): boolean {
    return true;
  }

  @Option({
    flags: '--from <stage>',
    description:
      'Start from stage (fetch|plan|implement|review|commit) — defaults to `fetch` when `--ticket-key` is provided, `plan` when `--custom-plan` is provided, `implement` when a plan token is provided, or the saved session stage when `--session-id` is used',
  })
  parseFrom(val: string): string {
    return val;
  }

  @Option({
    flags: '--model-routing <mode>',
    description:
      'Model selection strategy for implement stage: auto (complexity, targeted-write, step-count, and pattern routing), default (force default model), mechanical (force cheaper model). Defaults to auto.',
  })
  parseModelRouting(val: string): string {
    if (!validModelRouting.includes(val as ModelRouting)) {
      throw new ValidationError(
        `Invalid --model-routing value: ${val}. Must be one of: ${validModelRouting.join(', ')}`
      );
    }
    return val;
  }

  @Option({
    flags: '--no-branch',
    description: 'Suppress branch creation; work directly on the current branch',
  })
  parseNoBranch(): boolean {
    return false;
  }

  @Option({
    flags: '--pr',
    description: 'After the COMMIT stage, print a hint to run wf issue:pr',
  })
  parsePr(): boolean {
    return true;
  }

  @Option({
    flags: '-r, --repos <repos...>',
    description:
      'Space-separated repositories; the first repository reference acts as both the artefact repository and execution context. The remaining repository references are strictly execution contexts for a multi-repository issue; with --custom-plan the source is located from the first repository only and a warning names the others. Names resolve from cwd, a sibling directory, then $WF_REPOS_DIR (default: $HOME/Apps, Projects, apps, projects). Optional inside a repos dir where cwd is the anchor, otherwise the first repo is the anchor and is confirmed. Every repository must resolve locally or the command exits with an error.',
  })
  parseRepos(val: string | string[], previous: string[] = []): string[] {
    return parseReposOption(val, previous);
  }

  @Option({
    flags: '--session-id <id>',
    description:
      'Resume a wf session by UUID (persisted to ~/.wf/state/sessions/); resumes saved workflow metadata and cannot be combined with a positional plan token',
  })
  parseSessionId(val: string): string {
    return val;
  }

  @Option({
    flags: '-s, --silent',
    description: 'Suppress decorative output and interactive prompts. Emits only artifact paths (per stage) for piping',
  })
  parseSilent(): boolean {
    return true;
  }

  @Option({
    flags: '--skip-install',
    description: 'Skip automatic dependency install after branch pull',
  })
  parseSkipInstall(): boolean {
    return true;
  }

  @Option({
    flags: '--sonar',
    description: 'Enable the SonarQube CLI scan during the REVIEW stage, overriding stages.review.sonar config',
  })
  parseSonar(): boolean {
    return true;
  }

  @Option({
    flags: '-k, --ticket-key <key>',
    description: 'Ticket key to run the full workflow for (e.g. PROJ-2971)',
  })
  parseTicketKey(val: string): string {
    return val;
  }

  @Option({
    flags: '--to <stage>',
    description: 'Stop at stage (fetch|plan|implement|review|commit) - defaults to commit. '
      + 'A run that ends before commit still commits for low/medium complexity plans',
  })
  parseTo(val: string): string {
    return val;
  }

  @Option({
    flags: '-t, --tracker <tracker>',
    description: 'Tracker to use (jira|github|bitbucket)',
  })
  parseTracker(val: string): string {
    return val;
  }

  @Option({
    flags: '--ui-design-screenshots [files...]',
    description: 'Local design screenshots (PNG/JPEG/WebP) injected during plan generation; paths stored in the plan artifact and re-read at implement and review time. On the agent and CLI plan backends the paths are also appended to the plan prompt and their directories made readable. Also turns on the advisory design conformance check in the implement stage, overriding enabled and merging with the rest of stages.implement.designConformance (maxScreenshots, stallWindow, provider, model and backend; unset values fall back to stages.implement). Mutually exclusive with --figma.',
  })
  parseUiDesignScreenshots(val: string, previous: string[] = []): string[] {
    return [...previous, val];
  }

  @Option({
    flags: '--jira-api-mode <legacy|scoped>',
    description: 'Override Jira API mode for this run',
  })
  parseJiraApiMode(value: string): JiraApiMode {
    return parseJiraApiMode(value);
  }

  async run(passedParams: string[], options?: IssueOptions): Promise<void> {
    setJiraApiModeOverride(options?.jiraApiMode);
    await ensureWfHome(this.promptService);
    if (options?.branch === false) {
      options.noBranch = true;
    }

    await executeAsyncWithCatch({ fn: async () => {
      const ctx = await this.validateAndResolveInputs(passedParams, options);

      if (ctx.options?.dryRun) {
        return this.previewDryRun(ctx);
      }

      this.printWorkflowHeader(ctx);
      await withRepoLock(ctx.repoBaseDir, () => this.executeWorkflow(ctx));
    } });
  }

  private async validateAndResolveInputs(
    passedParams: string[], options?: IssueOptions
  ): Promise<ResolvedWorkflowContext> {
    if (!options?.silent) this.presenter.commandHeader(COMMAND_DOCS['issue']);

    const planToken = passedParams[0];
    if (planToken && options?.sessionId) {
      throw new ValidationError('Provide either --session-id or a plan token, not both');
    }
    if (options?.force && options?.sessionId) {
      throw new ValidationError(
        '--force and --session-id are mutually exclusive.\n'
        + '  Sessions are immutable — use --force without --session-id to start fresh,\n'
        + '  or use --session-id without --force to resume an existing session.'
      );
    }
    const { options: mergedOptions, preloadedSession } = await this.loadAndMergeSessionDefaults(options);
    const validatedOptions = this.validateInputExclusions(planToken, withDedupedRepos(mergedOptions));
    return this.buildResolvedWorkflowContext(planToken, validatedOptions, preloadedSession);
  }

  private async loadAndMergeSessionDefaults(
    options?: IssueOptions
  ): Promise<{ options?: IssueOptions; preloadedSession?: SessionState }> {
    if (!options?.sessionId) return { options };

    const session = await this.sessionService.load(options.sessionId);
    if (!session) return this.resetMissingSessionOption(options);
    if (this.sessionService.isExpired(session)) return this.resetExpiredSessionOption(options);

    const mergedOptions = { ...options };
    this.applySessionSourceDefaults(mergedOptions, session);
    this.applySessionStageDefaults(mergedOptions, session);

    return { options: mergedOptions, preloadedSession: session };
  }

  private resolveValidatedAnchorDir(repos?: string[]): string {
    assertReposResolvable(repos ?? []);
    return resolveRepoBasePath(repos?.[0]);
  }

  private buildResolvedWorkflowContext(
    planToken: string | undefined,
    validatedOptions: IssueOptions,
    preloadedSession?: SessionState
  ): ResolvedWorkflowContext {
    const { fromStage, toStage, stagesToRun } = this.resolveStageRange(validatedOptions);
    const trackerName = validatedOptions?.tracker || getLoadedWfConfig().tracker;
    const repoBaseDir = this.resolveValidatedAnchorDir(validatedOptions.repos);
    const trackerDir = resolveArtifactDir(repoBaseDir, trackerName);
    const { ticketKey, customSourcePath, planTokenResolution } = this.resolveSourceInputs(
      planToken, validatedOptions, stagesToRun, repoBaseDir, trackerDir
    );
    return {
      ticketKey, action: this.resolveAction(validatedOptions?.action, stagesToRun),
      fromStage, toStage, stagesToRun, trackerName, repoBaseDir, trackerDir,
      repos: validatedOptions.repos?.length ? validatedOptions.repos : [undefined],
      skipExisting: !validatedOptions?.force, customSourcePath, planTokenResolution,
      options: validatedOptions, preloadedSession,
    };
  }

  private async resetMissingSessionOption(
    options: IssueOptions
  ): Promise<{ options: IssueOptions; preloadedSession?: SessionState }> {
    if (!options.sessionId) return { options };
    await this.handleMissingSession(options.sessionId);
    return { options: { ...options, sessionId: undefined } };
  }

  private resetExpiredSessionOption(
    options: IssueOptions
  ): { options: IssueOptions; preloadedSession?: SessionState } {
    this.presenter.note('warning', `  Session ${options.sessionId} expired — starting fresh`, 0);
    return { options: { ...options, sessionId: undefined } };
  }

  private applySessionSourceDefaults(options: IssueOptions, session: SessionState): void {
    const sourceType = session.sourceType ?? (session.customPlanRef ? 'custom' : 'ticket');
    if (sourceType === 'custom') {
      if (session.customPlanRef) options.customPlan ??= session.customPlanRef;
      else options.ticketKey ??= session.ticketKey;
      return;
    }

    options.ticketKey ??= session.ticketKey;
  }

  private applySessionStageDefaults(options: IssueOptions, session: SessionState): void {
    options.action ??= session.action ?? undefined;
    options.to ??= session.toStage ?? 'commit';
    options.from ??= this.sessionService.inferNextStage(session) ?? undefined;
  }

  private validateInputExclusions(planToken: string | undefined, options?: IssueOptions): IssueOptions {
    this.assertMutualExclusions(planToken, options);
    this.assertBranchNamePatternFlag(options?.branchNamePattern);
    return this.resolveFromStage(planToken, options);
  }

  private assertBranchNamePatternFlag(pattern?: string): void {
    assertUsableBranchNamePattern(pattern, '--branch-name-pattern');
  }

  // eslint-disable-next-line max-lines-per-function
  private assertMutualExclusions(planToken: string | undefined, options?: IssueOptions): void {
    if (options?.noBranch && options?.branchNamePattern) {
      throw new ValidationError(
        '--no-branch and --branch-name-pattern are mutually exclusive.\n'
        + '  Use --no-branch to stay on the current branch, or\n  Use --branch-name-pattern <pattern> to validate a generated branch name.'
      );
    }
    if (options?.figma && options?.uiDesignScreenshots !== undefined) {
      throw new ValidationError(
        '--figma and --ui-design-screenshots are mutually exclusive.\n'
        + '  Use --figma to pull design context from Figma links embedded in the ticket, or\n'
        + '  Use --ui-design-screenshots to supply local design screenshots.'
      );
    }
    if (options?.ticketKey && options?.customPlan) {
      throw new ValidationError('Provide either --ticket-key or --custom-plan, not both');
    }
    if (planToken && options?.customPlan) {
      throw new ValidationError('Provide either a plan token or --custom-plan, not both');
    }
    if (!options?.ticketKey && !options?.customPlan && !planToken) {
      throw new ValidationError(
        'Provide --ticket-key <key>, --custom-plan <source.md>, or a plan token\n'
        + 'Usage: wf issue [plan-token] --from <stage> [--to <stage>] [options]\n'
        + 'Example: wf issue -k PROJ-2971 --from fetch --to review --action fix'
      );
    }
  }

  private defaultFromStage(planToken: string | undefined, options: IssueOptions): string | undefined {
    if (planToken && isPlanToken(planToken)) return 'implement';
    if (options.customPlan) return 'plan';
    if (options.ticketKey) return 'fetch';
    return undefined;
  }

  private resolveFromStage(planToken: string | undefined, options?: IssueOptions): IssueOptions {
    const given = options ?? {} as IssueOptions;
    const resolved = given.from ? given : { ...given, from: this.defaultFromStage(planToken, given) };
    if (!resolved.from) {
      throw new ValidationError(
        '--from option is required\n'
        + 'Usage: wf issue [plan-token] --from <stage> [--to <stage>] [options]\n'
        + 'Stages: fetch|plan|implement|review|commit\n'
        + 'Example: wf issue -k PROJ-2971 --from fetch --to review --action fix'
      );
    }
    return resolved;
  }

  private resolveStageRange(options: IssueOptions): {
    fromStage: WorkflowStage; toStage: WorkflowStage; stagesToRun: WorkflowStage[];
  } {
    let fromStage = this.parseStage(this.requireFromStage(options));
    const toStage = options.to ? this.parseStage(options.to) : WorkflowStage.COMMIT;

    if (options?.customPlan && fromStage === WorkflowStage.FETCH) {
      this.presenter.note('warning', '⚠  Custom plans skip the fetch stage; starting from plan.', 0);
      fromStage = WorkflowStage.PLAN;
    }

    if (stageOrder.indexOf(fromStage) > stageOrder.indexOf(toStage)) {
      throw new ValidationError(
        `Invalid stage range: --from ${fromStage} --to ${toStage}. `
        + `The --from stage must come before or equal the --to stage.`
      );
    }

    return { fromStage, toStage, stagesToRun: this.getStagesToRun(fromStage, toStage) };
  }

  private isCustomSourceRun(ctx: Pick<ResolvedWorkflowContext, 'customSourcePath' | 'planTokenResolution'>): boolean {
    return Boolean(ctx.customSourcePath) || ctx.planTokenResolution?.kind === 'custom';
  }

  private resolveSourceInputs(
    planToken: string | undefined, options: IssueOptions,
    stagesToRun: WorkflowStage[], repoBaseDir: string, trackerDir: string
  ): { ticketKey: string; customSourcePath?: string; planTokenResolution?: PlanTokenResolution } {
    let ticketKey = options?.ticketKey ?? planToken ?? '';

    let customSourcePath: string | undefined;
    if (options?.customPlan) {
      if (!options.customPlan.toLowerCase().endsWith('.md')) {
        throw new ValidationError('--custom-plan only accepts Markdown (.md) sources');
      }
      this.warnWhenExtraReposAreNotSearched(options);
      customSourcePath = resolveCustomSourcePath(options.customPlan, repoBaseDir);
      ticketKey = path.basename(options.customPlan, '.md');
    }

    const planTokenResolution = this.resolvePlanTokenIfNeeded(planToken, options, stagesToRun, trackerDir, repoBaseDir);
    if (planTokenResolution?.kind === 'ticket') ticketKey = planTokenResolution.ticketKey;
    if (planTokenResolution?.kind === 'custom') ticketKey = planTokenResolution.sourceName;

    return { ticketKey, customSourcePath, planTokenResolution };
  }

  private warnWhenExtraReposAreNotSearched(options: IssueOptions): void {
    const [primaryRepo, ...otherRepos] = options.repos ?? [];
    if (!primaryRepo || otherRepos.length === 0) return;
    this.presenter.note(
      'warning',
      `--custom-plan uses only the first --repos value "${primaryRepo}" to locate the source; not searched: ${otherRepos.join(', ')}`,
      { indent: 0, stream: 'stderr', logToFile: false },
    );
  }

  private resolvePlanTokenIfNeeded(
    planToken: string | undefined, options: IssueOptions,
    stagesToRun: WorkflowStage[], trackerDir: string, repoBaseDir: string
  ): PlanTokenResolution | undefined {
    const laterStages = new Set([WorkflowStage.IMPLEMENT, WorkflowStage.REVIEW, WorkflowStage.COMMIT]);
    if (!planToken || options?.ticketKey || options?.customPlan) return undefined;
    if (!stagesToRun.some(s => laterStages.has(s))) return undefined;

    if (['fetch', 'plan'].includes(this.requireFromStage(options).toLowerCase())) {
      throw new ValidationError(
        'A plan token is only valid when resuming from --from implement or later.\n'
        + 'A plan token references a plan artifact that already exists.\n'
        + 'Use --ticket-key instead when running from the fetch or plan stage.'
      );
    }

    return resolvePlanToken(planToken, trackerDir, repoBaseDir);
  }

  private requireFromStage(options: IssueOptions): string {
    if (!options.from) {
      throw new ValidationError('Internal error: workflow stage resolution completed without a --from value.');
    }
    return options.from;
  }

  private resolveAction(raw?: string, stagesToRun?: WorkflowStage[]): ResolutionAction | undefined {
    if (!raw) {
      if (stagesToRun?.includes(WorkflowStage.PLAN)) {
        throw new ValidationError(
          'Error: --action is required when running PLAN stage.\n' + 'Specify: --action <feature|fix|investigate>'
        );
      }
      return undefined;
    }

    const validActions: ResolutionAction[] = ['feature', 'fix', 'investigate'];
    if (!validActions.includes(raw as ResolutionAction)) {
      throw new ValidationError(`Invalid action: ${raw}. Must be one of: ${validActions.join(', ')}`);
    }
    return raw as ResolutionAction;
  }

  private printWorkflowHeader(ctx: ResolvedWorkflowContext): void {
    if (ctx.options?.silent) return;

    this.presenter.accent(colors.bold('\n🚀 Complete Issue Workflow'));
    this.presenter.separator({ glyph: '═' });
    this.presenter.progress(`Ticket: ${ctx.ticketKey}`);
    this.presenter.progress(`Platform: ${ctx.trackerName}`);
    if (ctx.action) {
      this.presenter.progress(`Action: ${ctx.action}`);
    }
    this.presenter.progress(`Stages: ${ctx.fromStage} → ${ctx.toStage}\n`);
  }

  private async executeWorkflow(ctx: ResolvedWorkflowContext): Promise<void> {
    let sessionState = await this.initializeSession(ctx, ctx.preloadedSession);
    const artifacts = await this.resolveWorkflowArtifacts(ctx, sessionState);
    sessionState = artifacts.sessionState;

    const stageResult = await this.runWorkflowStages(ctx, artifacts, sessionState);

    if (stageResult.earlyReturn) return;
    if (stageResult.sessionState) await this.sessionService.markComplete(stageResult.sessionState);
    this.printWorkflowComplete(ctx);
  }

  private async resolveWorkflowArtifacts(
    ctx: ResolvedWorkflowContext, sessionState: SessionState | undefined
  ): Promise<{
    ticketArtifact: TicketArtifact; planArtifact: PlanArtifact | undefined;
    action: ResolutionAction | undefined; sessionState: SessionState | undefined;
  }> {
    const initial = await this.resolveInitialArtifacts(ctx, sessionState);
    const finalSession = await this.finalizePlanSession(initial.planArtifact, initial.sessionState);
    const loaded = await this.loadSkippedPlan(
      ctx, initial.ticketArtifact, initial.planArtifact, initial.action, finalSession
    );

    return { ...initial, planArtifact: loaded.planArtifact, sessionState: loaded.sessionState };
  }

  // eslint-disable-next-line max-lines-per-function
  private async resolveInitialArtifacts(
    ctx: ResolvedWorkflowContext, sessionState: SessionState | undefined
  ): Promise<{
    ticketArtifact: TicketArtifact; planArtifact: PlanArtifact | undefined;
    action: ResolutionAction | undefined; sessionState: SessionState | undefined;
  }> {
    let { action } = ctx;
    let ticketArtifact!: TicketArtifact;
    let planArtifact: PlanArtifact | undefined;

    const custom = await this.resolveCustomPlanToken(ctx.planTokenResolution, sessionState);
    if (custom) {
      ({ action, ticketArtifact, planArtifact, sessionState } = custom);
      sessionState = await this.persistResolvedSessionAction(sessionState, action);
    }

    if (!planArtifact) ticketArtifact = await this.resolveTicketArtifact(ctx);

    if (!planArtifact && action && ctx.stagesToRun.includes(WorkflowStage.PLAN)) {
      const result = await this.executePlanStage(ticketArtifact, action, ctx, sessionState);
      planArtifact = result.planArtifact;
      sessionState = result.sessionState;
      sessionState = await this.persistResolvedSessionAction(sessionState, action);
    }

    return { ticketArtifact, planArtifact, action, sessionState };
  }

  private async loadSkippedPlan(
    ctx: ResolvedWorkflowContext, ticketArtifact: TicketArtifact,
    planArtifact: PlanArtifact | undefined, action: ResolutionAction | undefined,
    sessionState: SessionState | undefined
  ): Promise<{ planArtifact: PlanArtifact | undefined; sessionState: SessionState | undefined }> {
    const planConsumers = new Set([WorkflowStage.IMPLEMENT, WorkflowStage.REVIEW]);
    const needsPlan = ctx.stagesToRun.some(s => planConsumers.has(s));
    if (planArtifact || !needsPlan) return { planArtifact, sessionState };

    const loaded = await this.agents.planner.loadFromDisk(
      ticketArtifact.path, action, ctx.options?.silent, ctx.repoBaseDir
    );
    return { planArtifact: loaded, sessionState };
  }

  private async finalizePlanSession(
    planArtifact: PlanArtifact | undefined, sessionState: SessionState | undefined
  ): Promise<SessionState | undefined> {
    if (sessionState?.stages['plan'] && !sessionState.stages['plan'].completedAt) {
      sessionState = await this.sessionService.recordStageComplete(
        sessionState, 'plan', planArtifact?.plan?.summary ?? null
      );
    }
    return sessionState;
  }

  private async ensurePackageManagers(repos: Array<string | undefined>, silent?: boolean): Promise<void> {
    const repoDirs = [...new Set(repos.map(repo => resolveRepoBasePath(repo)))];
    for (const repoDir of repoDirs) await ensurePackageManagerAvailable({
      repoDir, silent, prompts: createPackageManagerPrompts(this.promptService), presenter: this.presenter,
    });
  }

  // eslint-disable-next-line max-lines-per-function
  private async runWorkflowStages(
    ctx: ResolvedWorkflowContext,
    artifacts: { ticketArtifact: TicketArtifact; planArtifact: PlanArtifact | undefined },
    sessionState: SessionState | undefined
  ): Promise<{ sessionState: SessionState | undefined; earlyReturn: boolean }> {
    const { stagesToRun, options } = ctx;
    const { ticketArtifact, planArtifact } = artifacts;

    const primaryRepo = ctx.repos[0];
    if (stagesToRun.includes(WorkflowStage.IMPLEMENT) || stagesToRun.includes(WorkflowStage.REVIEW)) {
      await this.ensurePackageManagers(ctx.repos, options?.silent);
    }
    const reposDirtyBeforeImplement = await this.findReposDirtyBeforeImplement(ctx, planArtifact);
    let implementerResult: ImplementerResult | undefined;
    if (stagesToRun.includes(WorkflowStage.IMPLEMENT) && planArtifact) {
      const result = await this.executeImplementStage(
        ticketArtifact, planArtifact, ctx.repos, options, sessionState, primaryRepo
      );
      implementerResult = result.implementerResult;
      sessionState = result.sessionState;
      ctx.repos = result.expandedRepos;
      if (result.earlyReturn) return { sessionState, earlyReturn: true };
    }

    const skipReview = implementerResult?.type === 'implementation'
      && !implementerResult.hasChanges;

    if (stagesToRun.includes(WorkflowStage.REVIEW) && planArtifact?.action !== 'investigate' && !skipReview) {
      const result = await this.executeReviewStage(
        ticketArtifact, planArtifact, ctx.repos, options, sessionState,
        implementerResult, {
          ticketKey: ctx.ticketKey, primaryRepo, trackerName: ctx.trackerName,
          isCustomSource: this.isCustomSourceRun(ctx),
        }
      );
      sessionState = result.sessionState;
    } else if (skipReview && !options?.silent) {
      this.presenter.progress('\n  Skipping review -- no file changes from implementation');
    }

    if (stagesToRun.includes(WorkflowStage.COMMIT) && planArtifact?.action !== 'investigate') {
      await this.executeCommitStage(
        ctx.ticketKey, planArtifact, ctx.repos, options, ctx.trackerName, this.isCustomSourceRun(ctx), ctx.repos
      );
    }

    await this.enforceCommitPolicyAfterLastStage(ctx, { implementerResult, planArtifact, reposDirtyBeforeImplement });

    return { sessionState, earlyReturn: false };
  }

  private async findReposDirtyBeforeImplement(
    ctx: ResolvedWorkflowContext, planArtifact: PlanArtifact | undefined
  ): Promise<(string | undefined)[]> {
    if (!this.isClosingCommitApplicable(ctx, planArtifact)) return [];
    return this.filterReposWithUncommittedChanges(ctx.repos);
  }

  private async enforceCommitPolicyAfterLastStage(
    ctx: ResolvedWorkflowContext,
    { implementerResult, planArtifact, reposDirtyBeforeImplement }: ClosingCommitContext
  ): Promise<void> {
    if (!this.isClosingCommitApplicable(ctx, planArtifact)) return;
    if (implementerResult?.type === 'implementation' && !implementerResult.hasChanges) return;

    this.reportReposSkippedForPriorChanges(ctx, reposDirtyBeforeImplement);
    const cleanBefore = ctx.repos.filter(repo => !reposDirtyBeforeImplement.includes(repo));
    const dirtyRepos = await this.filterReposWithUncommittedChanges(cleanBefore);
    if (dirtyRepos.length === 0) return;

    if (!ctx.options?.silent) {
      this.presenter.progress(
        `Commit policy allowed and stage range ends at ${ctx.toStage}: committing remaining changes`
      );
    }
    await this.executeCommitStage(
      ctx.ticketKey, planArtifact, dirtyRepos, ctx.options, ctx.trackerName, this.isCustomSourceRun(ctx), ctx.repos
    );
  }

  private isClosingCommitApplicable(ctx: ResolvedWorkflowContext, planArtifact: PlanArtifact | undefined): boolean {
    if (!planArtifact || planArtifact.action === 'investigate') return false;
    if (ctx.stagesToRun.includes(WorkflowStage.COMMIT)) return false;
    if (!ctx.stagesToRun.includes(WorkflowStage.IMPLEMENT)) return false;
    return resolveCommitPolicy(planArtifact.plan?.estimatedComplexity).allowsCommit;
  }

  private reportReposSkippedForPriorChanges(ctx: ResolvedWorkflowContext, repos: (string | undefined)[]): void {
    if (ctx.options?.silent) return;
    for (const repo of repos) {
      this.presenter.progress(
        `Not committing ${repo ?? 'the current directory'}: it already had uncommitted changes before implement started`
      );
    }
  }

  private async filterReposWithUncommittedChanges(repos: (string | undefined)[]): Promise<(string | undefined)[]> {
    const dirtyRepos: (string | undefined)[] = [];
    for (const repo of repos) {
      const status = await this.gitService.getStatus(resolveRepoBasePath(repo));
      if (status.files.length > 0) dirtyRepos.push(repo);
    }
    return dirtyRepos;
  }

  private printWorkflowComplete(ctx: ResolvedWorkflowContext): void {
    if (ctx.options?.silent) return;
    this.presenter.printValue(colors.bold(colors.green('\n✔ Workflow Complete!')));
    this.presenter.separator({ glyph: '═' });
    this.presenter.accent(colors.bold('\n🎯 Done!\n'));
    if (ctx.options?.pr) {
      this.presenter.accent(`\n  ℹ  Run: wf issue:pr ${ctx.ticketKey} to create a pull request`);
    }
  }

  private previewDryRun(ctx: ResolvedWorkflowContext): void {
    this.dryRunPreview.showHeader('issue', ctx.ticketKey);
    this.presenter.progress(`   Stages : ${ctx.fromStage} → ${ctx.toStage}  |  Platform: ${ctx.trackerName}\n`);

    const counters: DryRunStageCounters = { totalApiCalls: 0, totalFilesCreated: 0, terminalLines: [] };
    const trackerDir = resolveArtifactDir(ctx.repoBaseDir, ctx.trackerName);

    for (const stage of ctx.stagesToRun) {
      const ai = this.resolveAiPreviewContext(stage);
      this.previewDryRunStage(stage, ctx, ai, trackerDir, counters);
    }

    this.showDryRunSummary(counters);
  }

  private resolveAiPreviewContext(stage: string): { endpoint: string; platform: string } {
    return {
      platform: this.aiService.getProviderDisplayName(stage),
      endpoint: this.aiService.getProviderEndpoint(stage),
    };
  }

  private previewDryRunStage(
    stage: WorkflowStage, ctx: ResolvedWorkflowContext,
    ai: { endpoint: string; platform: string }, trackerDir: string,
    counters: DryRunStageCounters
  ): void {
    this.dryRunPreview.showStageHeader(stage);

    if (this.isSkippedInvestigationStage(stage, ctx.action)) {
      this.dryRunPreview.showSkipped('investigation workflow ends at IMPLEMENT stage');
      return;
    }

    this.dispatchStageDryRun(stage, ctx, ai, trackerDir, counters);
  }

  private isSkippedInvestigationStage(stage: WorkflowStage, action?: ResolutionAction): boolean {
    const skippable = new Set([WorkflowStage.REVIEW, WorkflowStage.COMMIT]);
    return action === 'investigate' && skippable.has(stage);
  }

  // eslint-disable-next-line max-lines-per-function
  private dispatchStageDryRun(
    stage: WorkflowStage, ctx: ResolvedWorkflowContext,
    ai: { endpoint: string; platform: string }, trackerDir: string,
    counters: DryRunStageCounters
  ): void {
    switch (stage) {
      case WorkflowStage.FETCH:
        this.previewDryRunFetch(ctx.ticketKey, ctx.trackerName, trackerDir, ctx.skipExisting, counters);
        break;
      case WorkflowStage.PLAN:
        this.previewDryRunPlan(
          ctx.ticketKey, ctx.action, trackerDir, ai.endpoint, ai.platform, ctx.skipExisting, counters
        );
        break;
      case WorkflowStage.IMPLEMENT:
        this.previewDryRunImplement(
          ctx.ticketKey, ctx.action, trackerDir, ai.endpoint, ai.platform, ctx.repos, counters
        );
        break;
      case WorkflowStage.REVIEW:
        this.previewDryRunReview({
          ticketKey: ctx.ticketKey, trackerName: ctx.trackerName, trackerDir,
          aiEndpoint: ai.endpoint, aiPlatformName: ai.platform,
          repos: ctx.repos, skipExisting: ctx.skipExisting,
        }, counters);
        break;
      case WorkflowStage.COMMIT:
        this.previewDryRunCommit(ctx.ticketKey, ctx.repos, counters);
        break;
    }
  }

  private showDryRunSummary(counters: DryRunStageCounters): void {
    this.dryRunPreview.showSummary({
      apiCallCount: counters.totalApiCalls,
      fileCreatedCount: counters.totalFilesCreated,
      fileModifiedCount: 0,
      gitOperationCount: 0,
      terminalOutputLines: counters.terminalLines,
    });
    this.dryRunPreview.showValidationResult();
  }

  private previewDryRunFetch(
    ticketKey: string, trackerName: string, trackerDir: string,
    skipExisting: boolean, counters: DryRunStageCounters
  ): void {
    const ticketPath = path.join(trackerDir, `${ticketKey}.md`);
    const exists = fs.existsSync(ticketPath);

    if (skipExisting && exists) {
      this.dryRunPreview.showSkipped('artifact exists');
      return;
    }

    this.previewFetchApiAndFile(ticketKey, trackerName, ticketPath, exists);
    counters.totalApiCalls++;
    counters.totalFilesCreated++;
    counters.terminalLines.push(`✔ Ticket fetched and saved to: ${ticketPath}`);
  }

  private previewFetchApiAndFile(
    ticketKey: string, trackerName: string, ticketPath: string, exists: boolean
  ): void {
    this.dryRunPreview.previewApiCall({
      method: 'GET', endpoint: `/${trackerName}/issues/${ticketKey}`,
      platform: trackerName, description: `Fetch ticket ${ticketKey}`,
      estimatedResponse: '200 OK — ticket data',
    });
    this.dryRunPreview.previewFileWrite({
      filePath: ticketPath, operation: exists ? 'overwrite' : 'create',
      sizeEstimate: '1–5 KB', format: 'markdown',
      contentPreview: buildTicketMarkdownPreview(ticketKey),
    });
  }

  // eslint-disable-next-line max-lines-per-function
  private previewDryRunPlan(
    ticketKey: string,
    action: ResolutionAction | undefined,
    trackerDir: string,
    aiEndpoint: string,
    aiPlatformName: string,
    skipExisting: boolean,
    counters: DryRunStageCounters
  ): void {
    const defaultAction = action ?? 'feature';
    const resolvedPlan = this.safePlanResolve(ticketKey, trackerDir, defaultAction);
    const planPath = resolvedPlan?.artifactPath ?? this.buildDefaultPlanPath(ticketKey, trackerDir, defaultAction);

    if (skipExisting && resolvedPlan) {
      this.dryRunPreview.showSkipped('artifact exists');
      return;
    }

    this.previewPlanApiCall(aiEndpoint, aiPlatformName, defaultAction);
    this.previewPlanFileWrite(planPath, resolvedPlan !== null, defaultAction);
    counters.totalApiCalls++;
    counters.totalFilesCreated++;
    counters.terminalLines.push('✔ Plan saved to: ' + planPath);
  }

  private buildDefaultPlanPath(ticketKey: string, trackerDir: string, action: ResolutionAction): string {
    const planHash = hashPlanArtifactSources([ticketKey]);
    return path.join(trackerDir, buildPlanArtifactFilename({ hash: planHash, action, format: 'json' }));
  }

  private previewPlanApiCall(endpoint: string, platform: string, action: ResolutionAction): void {
    this.dryRunPreview.previewApiCall({
      method: 'POST', endpoint, platform,
      description: `Generate ${action} plan`,
      estimatedResponse: `{\n  "action": "${action}",\n  "steps": ["<step 1>", "..."],\n  "affectedFiles": ["<file>", "..."]\n}`,
    });
  }

  private previewPlanFileWrite(planPath: string, artifactExists: boolean, action: ResolutionAction): void {
    this.dryRunPreview.previewFileWrite({
      filePath: planPath,
      operation: artifactExists ? 'overwrite' : 'create',
      sizeEstimate: '2–8 KB',
      format: 'json',
      contentPreview: `{\n  "action": "${action}",\n  "estimatedComplexity": "medium",\n  "summary": "<summary>",\n  "steps": [\n    "<step 1>",\n    "<step 2>",\n    ...\n  ]\n}`,
    });
  }

  // eslint-disable-next-line max-lines-per-function
  private previewDryRunImplement(
    ticketKey: string,
    action: ResolutionAction | undefined,
    trackerDir: string,
    aiEndpoint: string,
    aiPlatformName: string,
    repos: (string | undefined)[],
    counters: DryRunStageCounters
  ): void {
    if (action === 'investigate') {
      this.previewInvestigateDryRun(ticketKey, trackerDir, aiEndpoint, aiPlatformName, counters);
      return;
    }

    for (const repo of repos) {
      this.printRepoSubheader(repos, repo);
      this.dryRunPreview.showNoSideEffects();
      this.presenter.progress('     Displays: branch name, implementation steps, affected files');
      counters.totalApiCalls++;
      counters.totalFilesCreated++;
      counters.terminalLines.push(`✔ Implementation guide displayed for: ${repo ?? 'current directory'}`);
    }
  }

  private previewInvestigateDryRun(
    ticketKey: string, trackerDir: string, endpoint: string, platform: string, counters: DryRunStageCounters
  ): void {
    const findingsPath = path.join(trackerDir, `${ticketKey}-plan-investigate-findings-and-recommendations.json`);
    const responseJson = '{\n  "action": "investigate",\n  "summary": "<investigation summary>",\n  "findings": ["<finding 1>", "..."],\n  "recommendations": ["<recommendation 1>", "..."],\n  "conclusion": "<conclusion>"\n}';
    this.dryRunPreview.previewApiCall({
      method: 'POST', endpoint, platform,
      description: 'Generate investigation findings and recommendations',
      estimatedResponse: responseJson,
    });
    const contentPreview = '{\n  "action": "investigate",\n  "summary": "<summary>",\n  "findings": ["<finding>"],\n  "recommendations": ["<recommendation>"],\n  "conclusion": "<conclusion>"\n}';
    this.dryRunPreview.previewFileWrite({
      filePath: findingsPath,
      operation: fs.existsSync(findingsPath) ? 'overwrite' : 'create',
      sizeEstimate: '2–6 KB', format: 'json', contentPreview,
    });
    counters.totalApiCalls++;
    counters.totalFilesCreated++;
    counters.terminalLines.push('✔ Investigation findings saved to: ' + findingsPath);
  }

  private printRepoSubheader(repos: (string | undefined)[], repo: string | undefined): void {
    if (repos.length <= 1) return;
    this.presenter.accent(colors.bold(`\n  ── ${repo ?? 'current directory'} ──`));
  }

  // eslint-disable-next-line max-lines-per-function
  private previewDryRunReview(
    opts: {
      ticketKey: string; trackerName: string; trackerDir: string;
      aiEndpoint: string; aiPlatformName: string;
      repos: (string | undefined)[]; skipExisting: boolean;
    },
    counters: DryRunStageCounters
  ): void {
    const { ticketKey, trackerName, trackerDir, repos, skipExisting } = opts;
    for (const repo of repos) {
      this.printRepoSubheader(repos, repo);
      const repoPlatformDir = repo ? resolveArtifactDir(resolveRepoBasePath(repo), trackerName) : trackerDir;
      const reviewPath = path.join(repoPlatformDir, `${ticketKey}-review.md`);
      const artifactExists = fs.existsSync(reviewPath);

      if (skipExisting && artifactExists) {
        this.dryRunPreview.showSkipped('artifact exists');
        continue;
      }

      this.previewReviewApiAndFile(opts.aiEndpoint, opts.aiPlatformName, reviewPath, artifactExists, counters);
    }
  }

  private previewReviewApiAndFile(
    endpoint: string, platform: string, reviewPath: string, artifactExists: boolean, counters: DryRunStageCounters
  ): void {
    this.dryRunPreview.previewApiCall({
      method: 'POST', endpoint, platform,
      description: 'Review code changes (git diff)',
      estimatedResponse: '{\n  "summary": "<review summary>",\n  "approved": true,\n  "issues": [],\n  "suggestions": ["..."]\n}',
    });
    this.dryRunPreview.previewFileWrite({
      filePath: reviewPath,
      operation: artifactExists ? 'overwrite' : 'create',
      sizeEstimate: '2–5 KB',
      format: 'markdown',
      contentPreview: 'Code Review Report\nContext: <source>\n\n## Summary\n<AI review summary>\n\n## Issues Found\n(none)\n\nStatus: ✔ Approved',
    });
    counters.totalApiCalls++;
    counters.totalFilesCreated++;
    counters.terminalLines.push('✔ Review complete', '  Summary: <AI review summary>', '  Status: ✔ Approved');
  }

  private previewDryRunCommit(
    ticketKey: string,
    repos: (string | undefined)[],
    counters: DryRunStageCounters
  ): void {
    for (const repo of repos) {
      this.printRepoSubheader(repos, repo);
      this.dryRunPreview.showNoSideEffects();
      this.presenter.progress('     Displays: commit commands — user confirms before execution');
      counters.terminalLines.push('✔ Commit message generated', '  Message: ' + ticketKey + ': <AI-generated>');
    }
  }

  private async initializeSession(
    ctx: ResolvedWorkflowContext,
    preloadedSession?: SessionState
  ): Promise<SessionState | undefined> {
    const { options, ticketKey } = ctx;
    let sessionState: SessionState | undefined = preloadedSession;
    let wfSessionId: string | undefined = options.sessionId;
    ({ sessionState, wfSessionId } = await this.loadRequestedSession(sessionState, wfSessionId));
    this.validateSessionOwnership(sessionState, wfSessionId, ticketKey);
    ({ sessionState } = this.dropExpiredSession(sessionState, wfSessionId));
    sessionState ||= await this.createNewSession(ctx);
    this.printSessionId(sessionState.sessionId, options?.silent);
    return sessionState;
  }

  private async loadRequestedSession(
    sessionState: SessionState | undefined,
    wfSessionId: string | undefined
  ): Promise<{ sessionState: SessionState | undefined; wfSessionId: string | undefined }> {
    if (wfSessionId && !sessionState) sessionState = (await this.sessionService.load(wfSessionId)) ?? undefined;
    if (wfSessionId && !sessionState) {
      await this.handleMissingSession(wfSessionId);
      wfSessionId = undefined;
    }
    return { sessionState, wfSessionId };
  }

  private dropExpiredSession(
    sessionState: SessionState | undefined,
    wfSessionId: string | undefined
  ): { sessionState: SessionState | undefined; wfSessionId: string | undefined } {
    if (!sessionState || !this.sessionService.isExpired(sessionState)) return { sessionState, wfSessionId };
    this.presenter.note('warning', `  Session ${wfSessionId} expired — starting fresh`, 0);
    return { sessionState: undefined, wfSessionId: undefined };
  }

  private async handleMissingSession(sessionId: string): Promise<void> {
    if (!this.isInteractiveSession()) {
      throw new ValidationError(`Session ${sessionId} not found. Omit --session-id to start a new session.`);
    }
    const proceed = await this.promptService.confirm({
      message: `Session ${sessionId} not found. Start a new session?`, default: false,
    });
    if (!proceed) {
      throw new ValidationError(`Session ${sessionId} not found — aborting`);
    }
  }

  private validateSessionOwnership(
    sessionState: SessionState | undefined, sessionId: string | undefined, ticketKey: string
  ): void {
    if (!sessionState) return;
    if (sessionState.ticketKey !== ticketKey) {
      throw new ValidationError(`Session ${sessionId} belongs to ${sessionState.ticketKey}, not ${ticketKey}`);
    }
  }

  private async createNewSession(ctx: ResolvedWorkflowContext): Promise<SessionState> {
    const sourceType = ctx.customSourcePath || ctx.planTokenResolution?.kind === 'custom' ? 'custom' : 'ticket';
    const sessionState: SessionState = {
      sessionId: crypto.randomUUID(),
      ticketKey: ctx.ticketKey,
      toStage: ctx.toStage,
      action: ctx.action ?? null,
      sourceType,
      customPlanRef: ctx.options.customPlan ?? null,
      sourceBranch: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
      stages: {},
    };
    await this.sessionService.save(sessionState);
    return sessionState;
  }

  private printSessionId(sessionId: string | undefined, silent?: boolean): void {
    if (!silent) this.presenter.progress(`  wf session: ${sessionId}`);
    if (silent && sessionId) this.presenter.printValue(`session:${sessionId}`);
  }

  private async persistResolvedSessionAction(
    sessionState: SessionState | undefined,
    action: ResolutionAction | undefined
  ): Promise<SessionState | undefined> {
    if (!sessionState || !action || sessionState.action) return sessionState;
    const updatedSession: SessionState = {
      ...sessionState,
      action,
      updatedAt: new Date().toISOString(),
    };
    await this.sessionService.save(updatedSession);
    return updatedSession;
  }

  /**
   * Resolve a custom plan token into its ticket artifact, plan artifact,
   * and action — recording the plan stage as complete in the session.
   */
  private async buildCustomPlanArtifact(
    artifactPath: string,
    resolvedAction: ResolutionAction,
    plan: PlanArtifact['plan']
  ): Promise<PlanArtifact> {
    return { plan, action: resolvedAction, path: artifactPath };
  }

  private async resolveCustomPlanToken(
    planTokenResolution: PlanTokenResolution | undefined,
    sessionState: SessionState | undefined
  ): Promise<{
    action: ResolutionAction;
    ticketArtifact: TicketArtifact;
    planArtifact: PlanArtifact;
    sessionState: SessionState | undefined;
  } | null> {
    if (planTokenResolution?.kind !== 'custom') return null;
    const plan = parsePlanArtifact(fs.readFileSync(planTokenResolution.artifactPath, 'utf-8'), planTokenResolution.artifactPath);
    const filename = path.basename(planTokenResolution.artifactPath);
    let resolvedAction = planTokenResolution.action;
    if (plan.action !== planTokenResolution.action)
      resolvedAction = await this.resolveCustomTokenActionMismatch(plan.action, planTokenResolution.action, filename);
    const ticketArtifact = buildSyntheticTicketArtifact(planTokenResolution.artifactPath, plan);
    const planArtifact = await this.buildCustomPlanArtifact(planTokenResolution.artifactPath, resolvedAction, plan);
    sessionState = await this.recordCustomPlanSession(sessionState, planArtifact);
    return { action: resolvedAction, ticketArtifact, planArtifact, sessionState };
  }

  /**
   * Warn about a custom plan token action mismatch and let the user pick the correct action.
   *
   * @param planAction - The action stored inside the plan file
   * @param requestedAction - The action from the CLI flag or plan filename
   * @param filename - The basename of the plan file (for display)
   * @returns The action the user selected
   * @throws ValidationError when the session is non-interactive
   */
  private async resolveCustomTokenActionMismatch(
    planAction: ResolutionAction,
    requestedAction: ResolutionAction,
    filename: string
  ): Promise<ResolutionAction> {
    this.presenter.note('warning', `  ⚠  Plan token action mismatch for ${filename}: plan contains '${planAction}', requested '${requestedAction}'.`, 0);
    if (!this.isInteractiveSession()) {
      throw new ValidationError(`Plan token action mismatch: '${filename}' contains '${planAction}' but '${requestedAction}' was requested. Pass the correct --action or re-run interactively to choose.`);
    }
    return this.promptService.select<ResolutionAction>({
      message: 'Which action should be used?',
      choices: [
        { name: `Use '${planAction}' (from plan file)`, value: planAction },
        { name: `Use '${requestedAction}' (from plan token)`, value: requestedAction },
      ],
      default: planAction,
    });
  }

  private async recordCustomPlanSession(
    sessionState: SessionState | undefined, planArtifact: PlanArtifact
  ): Promise<SessionState | undefined> {
    if (!sessionState) return sessionState;
    const started = await this.recordStageStart(sessionState, 'plan');
    return this.sessionService.recordStageComplete(started, 'plan', planArtifact.plan.summary ?? null);
  }

  /**
   * Resolve the ticket artifact from the custom source, fetcher, or disk.
   */
  private async resolveTicketArtifact(ctx: ResolvedWorkflowContext): Promise<TicketArtifact> {
    if (ctx.customSourcePath) {
      return this.loadCustomSourceArtifact(ctx.ticketKey, ctx.customSourcePath, ctx.repoBaseDir);
    }
    if (ctx.stagesToRun.includes(WorkflowStage.FETCH)) {
      return this.fetchTicketArtifact(ctx);
    }
    return this.loadTicketFromDisk(ctx);
  }

  private loadCustomSourceArtifact(ticketKey: string, sourcePath: string, repoBaseDir: string): TicketArtifact {
    return {
      ticketKey,
      content: fs.readFileSync(sourcePath, 'utf-8'),
      path: path.join(resolveCustomArtifactDir(repoBaseDir), `${ticketKey}.md`),
    };
  }

  private async fetchTicketArtifact(ctx: ResolvedWorkflowContext): Promise<TicketArtifact> {
    const artifact = await this.agents.fetcher.execute(ctx.ticketKey, {
      trackerName: ctx.trackerName, repo: ctx.options?.repos?.[0],
      skipExisting: ctx.skipExisting, baseDir: ctx.repoBaseDir, silent: ctx.options?.silent,
    });
    if (ctx.options?.silent) this.presenter.printValue(artifact.path);
    return artifact;
  }

  private loadTicketFromDisk(ctx: ResolvedWorkflowContext): TicketArtifact {
    const artifact = this.agents.fetcher.loadFromDisk(
      ctx.ticketKey, ctx.trackerName, ctx.repoBaseDir, ctx.options?.silent
    );
    if (ctx.options?.silent) this.presenter.printValue(artifact.path);
    return artifact;
  }

  /**
   * Execute the plan stage: generate a plan and offer interactive chat when the plan is fresh.
   */
  private async executePlanStage(
    ticketArtifact: TicketArtifact, action: ResolutionAction,
    ctx: ResolvedWorkflowContext, sessionState: SessionState | undefined
  ): Promise<{ planArtifact: PlanArtifact; sessionState: SessionState | undefined }> {
    sessionState &&= await this.recordStageStart(sessionState, 'plan');

    const planSessionRef = createSessionRef(sessionState);
    const planArtifact = await this.generatePlanArtifact({
      ticketArtifact, action, ctx, onProviderSessionId: this.createEarlySessionRecorder(planSessionRef, 'plan'),
    });
    await planSessionRef.pending;
    sessionState = await this.recordPlanSession(planSessionRef.current, planArtifact);
    await this.offerPlanChat(ticketArtifact, planArtifact, ctx);

    return { planArtifact, sessionState };
  }

  private async recordPlanSession(
    sessionState: SessionState | undefined, planArtifact: PlanArtifact
  ): Promise<SessionState | undefined> {
    if (sessionState && planArtifact.sessionId) {
      sessionState = await this.sessionService.recordProviderSessionId(sessionState, 'plan', planArtifact.sessionId);
    }
    if (sessionState && planArtifact.sessionId) {
      const planSkills = getLoadedWfConfig().stages?.plan?.skills ?? [];
      sessionState = await this.sessionService.recordLoadedSkills(sessionState, 'plan', planSkills);
    }
    if (sessionState && planArtifact.modelUsed) {
      sessionState = await this.sessionService.recordStageModels(sessionState, 'plan', [planArtifact.modelUsed]);
    }
    return sessionState;
  }

  private async generatePlanArtifact({ ticketArtifact, action, ctx, onProviderSessionId }: {
    ticketArtifact: TicketArtifact; action: ResolutionAction; ctx: ResolvedWorkflowContext;
    onProviderSessionId?: ProviderSessionIdCallback;
  }): Promise<PlanArtifact> {
    const uiDesignScreenshots = this.resolvePlanScreenshots(ctx, ticketArtifact.ticketKey);
    const planArtifact = await this.agents.planner.execute(ticketArtifact, {
      action, skipExisting: ctx.skipExisting,
      affectedRepositories: ctx.options?.repos ? toRepoBasenames(ctx.options.repos) : [path.basename(ctx.repoBaseDir)],
      repoDir: ctx.repoBaseDir,
      contextRepoDirs: this.resolveContextRepoDirs(ctx.options?.repos?.[0], ctx.options?.repos ?? []),
      silent: ctx.options?.silent,
      sourceKind: ctx.customSourcePath ? 'custom' : 'ticket',
      uiDesignScreenshots,
      figma: ctx.options?.figma,
      onProviderSessionId,
    });
    if (ctx.options?.silent) this.presenter.printValue(planArtifact.path);
    return planArtifact;
  }

  private resolvePlanScreenshots(
    ctx: ResolvedWorkflowContext, identifier: string
  ): string[] | undefined {
    const rawScreenshots = ctx.options?.uiDesignScreenshots;
    if (!Array.isArray(rawScreenshots) && !rawScreenshots) return undefined;
    return resolveUiDesignScreenshots(
      Array.isArray(rawScreenshots) ? rawScreenshots : [], ctx.repoBaseDir, identifier
    );
  }

  private async offerPlanChat(
    ticketArtifact: TicketArtifact, planArtifact: PlanArtifact, ctx: ResolvedWorkflowContext
  ): Promise<void> {
    if (ctx.options?.silent || !this.isInteractiveSession() || planArtifact.fromCache) return;
    const autopilot = this.resolveIssueAutopilot(ctx.options);
    if (autopilot.enabled) {
      appendToLogFile('INFO', `autopilot.answer prompt=planChat answer=${autopilot.config.planChat}`, 'autopilot');
      return;
    }
    let planAction = await this.promptPlanChatAction();
    while (planAction === 'discuss') {
      await this.startInteractiveChat({
        ticketKey: ticketArtifact.ticketKey, stage: 'plan' as ConvWorkflowStage,
        workflowState: { ticketContent: ticketArtifact.content, plan: planArtifact.plan },
        repoDir: resolveRepoBasePath(ctx.repos[0]), trackerName: ctx.trackerName,
        artifactDir: path.dirname(ticketArtifact.path),
      });
      planAction = await this.promptPlanChatAction();
    }
  }

  private promptPlanChatAction(): Promise<'discuss' | 'exit'> {
    return this.promptService.select<'discuss' | 'exit'>({
      message: 'What would you like to do with the plan?',
      choices: [{ name: 'Discuss the plan', value: 'discuss' }, { name: 'Exit stage', value: 'exit' }],
    });
  }

  private async recordStageStart(sessionState: SessionState, stage: string): Promise<SessionState> {
    return this.sessionService.recordStageStart(
      sessionState, stage, this.resolveStageFingerprint(stage), this.resolveStageModel(stage)
    );
  }

  private async executeImplementStage(
    ticketArtifact: TicketArtifact,
    planArtifact: PlanArtifact,
    repos: (string | undefined)[],
    options: IssueOptions,
    sessionState: SessionState | undefined,
    primaryRepo: string | undefined
  ): Promise<ImplementStageResult> {
    const { sessionContext, sessionState: started } = await this.prepareImplementSession(sessionState, options);
    return this.runImplementStage(ticketArtifact, planArtifact, repos, options, sessionContext, primaryRepo, started);
  }

  // eslint-disable-next-line max-lines-per-function
  private async runImplementStage(
    ticketArtifact: TicketArtifact,
    planArtifact: PlanArtifact,
    repos: (string | undefined)[],
    options: IssueOptions,
    sessionContext: ImplementSessionContext,
    primaryRepo: string | undefined,
    sessionState: SessionState | undefined
  ): Promise<ImplementStageResult> {
    const expandedRepos = await this.prepareImplementRepos(repos, planArtifact, options);
    const result = await this.runImplementLoop(
      ticketArtifact, planArtifact, expandedRepos, options, sessionContext, primaryRepo, sessionState
    );
    sessionState = result.sessionState ?? sessionState;
    if (result.earlyReturn) return { ...result, expandedRepos, sessionState };
    sessionState = await this.finalizeImplementSession(
      sessionState, result.implementerResult, planArtifact, result.primaryRepoSessionId
    );
    return {
      implementerResult: result.implementerResult, sessionState,
      earlyReturn: false, expandedRepos, primaryRepoSessionId: result.primaryRepoSessionId,
    };
  }

  private async prepareImplementRepos(
    repos: (string | undefined)[],
    planArtifact: PlanArtifact,
    options: IssueOptions
  ): Promise<(string | undefined)[]> {
    const basePath = resolveRepoBasePath(repos[0]);
    const expandedRepos = await this.expandReposFromPlan(repos, planArtifact, basePath, options?.silent);
    this.printStageHeader(expandedRepos.length > 1, options?.silent, '🔧 STAGE 3: Implementation Guide');
    return expandedRepos;
  }

  private async prepareStageSession(
    { sessionState, stage, options }: PrepareStageSessionParams
  ): Promise<StageSessionResult> {
    if (!sessionState) return { sessionContext: {}, sessionState };

    const fingerprint = this.resolveStageFingerprint(stage);
    const validation = this.validateStageSession(sessionState, stage, fingerprint);
    const candidate = validation.providerSessionCandidate;
    const forcedChoice = this.resolveForcedSessionChoice(stage, options);
    const providerSessionSelection = await this.selectStageProviderSession({ fingerprint, candidate, forcedChoice });
    const started = await this.recordStageStart(sessionState, stage);
    return {
      providerSessionSelection,
      sessionContext: this.createStageSessionContext(
        providerSessionSelection, validation.priorSummary,
        this.resolveLoadedSkills(sessionState, stage, fingerprint, providerSessionSelection)
      ),
      sessionState: started,
    };
  }

  private logAutopilotSessionAnswer(
    { stage, options, prepared }: { stage: string; options: IssueOptions | undefined; prepared: StageSessionResult }
  ): void {
    const forcedChoice = this.resolveForcedSessionChoice(stage, options);
    if (!forcedChoice || !prepared.providerSessionSelection) return;
    const answer = prepared.sessionContext.resumeProviderSessionId ? 'latest' : 'new';
    const message = [
      `autopilot.answer prompt=${stage}Session`,
      `answer=${answer} configured=${forcedChoice}`,
    ].join(' ');
    appendToLogFile('INFO', message, 'autopilot');
  }

  private validateStageSession(
    sessionState: SessionState, stage: string, fingerprint: StageConfigFingerprint
  ): SessionValidationResult {
    const validation = this.sessionService.validateForStage(
      sessionState, stage, fingerprint, s => this.resolveStageFingerprint(s)
    );
    for (const w of validation.warnings) this.presenter.note('warning', `  ⚠ ${w}`, 0);
    return validation;
  }

  private createStageSessionContext(
    selection: ProviderSessionSelection, priorStageSummary: string | null, loadedSkills: string[]
  ): StageSessionResult['sessionContext'] {
    const resumeProviderSessionId = selection.kind === 'new' ? undefined : selection.providerSessionId;
    return { resumeProviderSessionId, loadedSkills, priorStageSummary: priorStageSummary ?? undefined };
  }

  private resolveLoadedSkills(
    sessionState: SessionState, stage: string, fingerprint: StageConfigFingerprint,
    selection: ProviderSessionSelection
  ): string[] {
    if (selection.kind !== 'latest') return [];
    return this.sessionService.getResumedLoadedSkills(sessionState, stage, fingerprint);
  }

  private async selectStageProviderSession({ fingerprint, candidate, forcedChoice }: {
    fingerprint: StageConfigFingerprint;
    candidate: ProviderSessionCandidate | null;
    forcedChoice: 'new' | 'latest' | undefined;
  }): Promise<ProviderSessionSelection> {
    return selectProviderSession({
      candidate: isResumableBackend(fingerprint) ? candidate : null, fingerprint,
      interactive: this.isInteractiveSession(), promptService: this.promptService, forcedChoice,
    });
  }

  private resolveForcedSessionChoice(stage: string, options: IssueOptions | undefined): 'new' | 'latest' | undefined {
    const autopilot = this.resolveIssueAutopilot(options);
    if (!autopilot.enabled) return undefined;
    if (stage === 'implement') return autopilot.config.implementSession;
    if (stage === 'review') return autopilot.config.reviewSession;
    return undefined;
  }

  private resolveIssueAutopilot(options: IssueOptions | undefined): Autopilot {
    return resolveAutopilot({ flag: options?.autoPilot === true, config: getLoadedWfConfig().autopilot });
  }

  private printStageHeader(isMultiRepo: boolean, silent: boolean | undefined, title: string): void {
    if (!isMultiRepo || silent) return;
    this.presenter.blank();
    this.presenter.heading(title);
    this.presenter.separator();
  }

  /**
   * Expands the repos list with new repositories declared in the plan.
   * Only repos listed in `plan.newRepositories` are scaffolded. Unresolvable
   * repos NOT declared as new are treated as errors (likely typos).
   *
   * @param repos - Current repos list from CLI options
   * @param planArtifact - The loaded plan artifact
   * @param baseDir - Base directory of the primary repository
   * @param silent - Whether to suppress console output
   * @returns Expanded repos list including scaffolded repos
   */
  private async expandReposFromPlan(
    repos: (string | undefined)[],
    planArtifact: PlanArtifact,
    baseDir: string,
    silent?: boolean
  ): Promise<(string | undefined)[]> {
    const newRepos = (planArtifact.plan.newRepositories ?? []).filter(r => !isRepoResolvable(r));
    this.validateUnresolvedRepos(planArtifact, newRepos);
    if (newRepos.length === 0) return repos;

    if (silent || !this.isInteractiveSession()) {
      for (const repo of newRepos) {
        const repoPath = scaffoldNewRepo(repo, baseDir);
        if (!silent) this.presenter.note('success', `  Scaffolded new repository: ${repoPath}`, 0);
      }
      return [...newRepos, ...repos];
    }

    const readyRepos = await this.promptManualRepoSetup(newRepos, baseDir);
    if (readyRepos.length === 0) return repos;
    return [...readyRepos, ...repos];
  }

  private async promptManualRepoSetup(newRepos: string[], baseDir: string): Promise<string[]> {
    const resolved = newRepos.map(r => ({ name: r, dir: path.resolve(baseDir, '..', r) }));
    this.presenter.requireNewRepositories(resolved);
    const ready = await this.promptService.confirm({
      message: 'Have you created the directories and config files listed above?', default: false,
    });
    if (!ready) return [];
    this.validateNewReposExist(resolved);
    this.presenter.confirmNewRepositories(resolved);
    return resolved.map(r => r.name);
  }

  private validateNewReposExist(resolved: Array<{ name: string; dir: string }>): void {
    const missing = resolved
      .map(r => {
        const dirExists = fs.existsSync(r.dir);
        const configExists = dirExists && wfConfigExtensions.some(ext =>
          fs.existsSync(path.join(r.dir, `wf.config${ext}`))
        );
        if (dirExists && configExists) return null;
        return `${r.name} (${dirExists ? 'wf.config.* not found' : 'directory not found'}: ${r.dir})`;
      })
      .filter((entry): entry is string => entry !== null);
    if (missing.length === 0) return;

    this.presenter.missingRepositories(missing);
    throw new ValidationError(
      'Cannot proceed — new repositories must have both a directory and a wf.config.* file. '
      + `Missing: ${missing.join(', ')}`
    );
  }

  /**
   * Throws if any repo in `affectedRepositories` is unresolvable and not
   * declared in `newRepositories`.
   */
  private validateUnresolvedRepos(planArtifact: PlanArtifact, newRepos: string[]): void {
    const allRepos = planArtifact.plan.affectedRepositories ?? [];
    const newSet = new Set(newRepos);
    const invalid = allRepos.filter(r => !isRepoResolvable(r) && !newSet.has(r));
    if (invalid.length === 0) return;
    throw new ValidationError(
      `Plan references repositories not found locally: ${invalid.join(', ')}. `
      + 'If these are new repos, add them to the plan\'s newRepositories field.'
    );
  }

  private buildImplementerOptions(
    repo: string | undefined, repos: (string | undefined)[], options: IssueOptions, isMultiRepo: boolean,
    sessionContext: ImplementSessionContext,
    planArtifact?: PlanArtifact
  ): ImplementerOptions {
    return {
      trackerName: options?.tracker || getLoadedWfConfig().tracker,
      repoDir: resolveRepoBasePath(repo),
      additionalRepoDirs: repos
        .filter((r): r is string => r !== undefined && r !== repo)
        .map(r => resolveRepoBasePath(r)),
      suppressHeader: isMultiRepo, allowMultiRepoScope: isMultiRepo, modelRouting: options.modelRouting as ModelRouting,
      silent: options.silent, noBranch: options.noBranch, stayOnCurrentBranch: options.stayOnCurrentBranch,
      branchNamePattern: options.branchNamePattern, skipInstall: options.skipInstall,
      isNewRepo: planArtifact?.plan.newRepositories?.includes(repo ?? '') ?? false,
      figma: options?.figma, concurrency: options.concurrency, ...designConformanceOption(options),
      autopilot: this.resolveIssueAutopilot(options),
      ...sessionContext,
    };
  }

  // eslint-disable-next-line max-lines-per-function
  private async runImplementLoop(
    ticketArtifact: TicketArtifact, planArtifact: PlanArtifact,
    repos: (string | undefined)[], options: IssueOptions,
    sessionContext: ImplementSessionContext,
    primaryRepo: string | undefined,
    sessionState?: SessionState
  ): Promise<{
    implementerResult: ImplementerResult | undefined;
    earlyReturn: boolean;
    primaryRepoSessionId?: string;
    sessionState: SessionState | undefined;
  }> {
    const isMultiRepo = repos.length > 1;
    const repoKeys = toRepoKeys(repos);
    const sessionRef = createSessionRef(sessionState);
    let implementerResult: ImplementerResult | undefined;
    let anyHasChanges = false;
    let primaryRepoSessionId: string | undefined;
    let earlyResult: { implementerResult: ImplementerResult | undefined; earlyReturn: boolean } | undefined;
    try {
      for (const [index, repo] of repos.entries()) {
        await initializeWfConfig(resolveRepoBasePath(repo));
        if (isMultiRepo && !options?.silent) this.printRepoSubheader(repos, repo);
        const onRecords = this.createRecordsRecorder(sessionRef, 'implement', repoKeys[index]);
        const scopedContext: ImplementSessionContext = {
          ...withPriorRecords(
            this.scopeSessionContextToRepo(sessionContext, repo, primaryRepo), sessionRef, 'implement', repoKeys[index]
          ),
          ...(onRecords && { onRecords }),
          ...this.primaryRepoSessionRecorder(sessionRef, repo, primaryRepo),
        };
        const result = await this.executeRepoImplementation(
          ticketArtifact, planArtifact, repo, repos, options, isMultiRepo, scopedContext
        );
        if (result.implementerResult?.type === 'implementation'
          && resolveRepoBasePath(repo) === resolveRepoBasePath(primaryRepo)) {
          primaryRepoSessionId = result.implementerResult.sessionId;
          if (primaryRepoSessionId) {
            const providerSessionId = primaryRepoSessionId;
            await sessionRef.update(session => this.sessionService.recordProviderSessionId(session, 'implement', providerSessionId));
            const { resolvedSkills = [] } = result.implementerResult;
            const loadedSkills = [...sessionContext.loadedSkills ?? [], ...resolvedSkills];
            await sessionRef.update(session => this.sessionService.recordLoadedSkills(session, 'implement', loadedSkills));
          }
        }
        if (result.earlyReturn) {
          earlyResult = result;
          break;
        }
        ({ implementerResult, anyHasChanges } = this.mergeImplementResult(result.implementerResult, anyHasChanges));
      }
    } finally {
      await sessionRef.pending;
    }
    if (earlyResult) return { ...earlyResult, primaryRepoSessionId, sessionState: sessionRef.current };
    return {
      ...this.finalizeImplementResult(implementerResult, anyHasChanges), primaryRepoSessionId,
      sessionState: sessionRef.current,
    };
  }

  private mergeImplementResult(
    result: ImplementerResult | undefined, accumulator: boolean
  ): { implementerResult: ImplementerResult | undefined; anyHasChanges: boolean } {
    if (result?.type === 'implementation' && result.hasChanges) {
      return { implementerResult: result, anyHasChanges: true };
    }
    return { implementerResult: result, anyHasChanges: accumulator };
  }

  private finalizeImplementResult(
    result: ImplementerResult | undefined, anyHasChanges: boolean
  ): { implementerResult: ImplementerResult | undefined; earlyReturn: boolean } {
    if (result?.type === 'implementation') {
      result = { ...result, hasChanges: anyHasChanges };
    }
    return { implementerResult: result, earlyReturn: false };
  }

  private async executeRepoImplementation(
    ticketArtifact: TicketArtifact, planArtifact: PlanArtifact,
    repo: string | undefined, repos: (string | undefined)[],
    options: IssueOptions, isMultiRepo: boolean,
    sessionContext: ImplementSessionContext
  ): Promise<{ implementerResult: ImplementerResult | undefined; earlyReturn: boolean }> {
    const implOpts = this.buildImplementerOptions(
      repo, repos, options, isMultiRepo, sessionContext, planArtifact);
    const result = await this.agents.implementer.execute(ticketArtifact, planArtifact, implOpts);
    for (const warning of warnIfImplementationIncomplete(result)) this.presenter.note('warning', `⚠ ${warning}`, 0);
    if (result?.type === 'investigation') {
      this.presenter.printValue(colors.bold(colors.green('\n✔ Investigation workflow complete — no further stages will run')));
      return { implementerResult: result, earlyReturn: true };
    }
    return { implementerResult: result, earlyReturn: false };
  }

  private async recordImplementSession(
    sessionRef: SessionRef, result: ImplementerResult | undefined, primaryRepoSessionId: string | undefined
  ): Promise<void> {
    const resumableSessionId = primaryRepoSessionId
      ?? (result?.type === 'implementation' ? result.sessionId : undefined);
    if (!resumableSessionId) return;
    await sessionRef.update(session => this.sessionService.recordProviderSessionId(session, 'implement', resumableSessionId));
    if (primaryRepoSessionId || result?.type !== 'implementation') return;
    const { resolvedSkills = [] } = result;
    await sessionRef.update(session => this.sessionService.recordLoadedSkills(session, 'implement', resolvedSkills));
  }

  private async finalizeImplementSession(
    sessionState: SessionState | undefined, result: ImplementerResult | undefined,
    planArtifact: PlanArtifact, primaryRepoSessionId: string | undefined
  ): Promise<SessionState | undefined> {
    const sessionRef = createSessionRef(sessionState);
    await this.recordImplementSession(sessionRef, result, primaryRepoSessionId);
    if (result?.type === 'implementation' && result.modelsUsed?.length) {
      const { modelsUsed } = result;
      await sessionRef.update(session => this.sessionService.recordStageModels(session, 'implement', modelsUsed));
    }
    if (result?.type === 'implementation') {
      await sessionRef.update(session => this.recordSessionSourceBranch(session, planArtifact));
    }
    await sessionRef.update(session => this.sessionService.recordStageComplete(session, 'implement', null));
    return sessionRef.current;
  }

  /**
   * Copies the source branch ImplementerAgent already recorded onto the plan's manifest
   * (best-effort, at branch-creation time) onto the session too — so a later, possibly
   * separate-process `issue:review` run can recover it via `SessionService.findByTicketKey`,
   * a reliable anchor regardless of invocation path, unlike re-deriving it from git state.
   */
  private async recordSessionSourceBranch(
    sessionState: SessionState, planArtifact: PlanArtifact
  ): Promise<SessionState> {
    const manifest = readPlanArtifactManifest(buildPlanArtifactManifestPath(planArtifact.path));
    if (!manifest?.sourceBranch) return sessionState;
    return this.sessionService.recordSourceBranch(sessionState, manifest.sourceBranch);
  }

  private async executeReviewStage(
    ticketArtifact: TicketArtifact, planArtifact: PlanArtifact | undefined,
    repos: (string | undefined)[], options: IssueOptions, sessionState: SessionState | undefined,
    implementerResult: ImplementerResult | undefined, reviewRun: ReviewRunIdentity
  ): Promise<{ reviewArtifact: ReviewArtifact | null; sessionState: SessionState | undefined }> {
    const passCount = implementerResult?.type === 'implementation' ? implementerResult.passCount : undefined;
    const estimatedComplexity = planArtifact?.plan.estimatedComplexity;
    const { prepared, forkSession } = await this.resolveReviewFork({
      sessionState, implementerResult, planArtifact, options,
    });
    this.printStageHeader(repos.length > 1, options?.silent, '🔍 STAGE 4: Code Review');
    const { reviewArtifact, sessionState: loopState } = await this.runReviewLoop(
      ticketArtifact, planArtifact, repos, options,
      { ...prepared.sessionContext, forkSession, estimatedComplexity, passCount },
      reviewRun, prepared.sessionState
    );
    sessionState = loopState;
    sessionState &&= await this.sessionService.recordStageComplete(sessionState, 'review', null);
    return { reviewArtifact, sessionState };
  }

  /**
   * @param sessionState - current workflow session state
   * @param implementerResult - result from the implement stage (passCount)
   * @param planArtifact - plan artifact carrying estimatedComplexity
   * @returns prepared session context and whether the review CLI session should be forked
   */
  private async resolveReviewFork({ sessionState, implementerResult, planArtifact, options }: {
    sessionState: SessionState | undefined;
    implementerResult: ImplementerResult | undefined;
    planArtifact: PlanArtifact | undefined;
    options: IssueOptions | undefined;
  }): Promise<{ prepared: StageSessionResult; forkSession: boolean }> {
    const prepared = await this.prepareReviewSession(sessionState, options);
    const passCount = implementerResult?.type === 'implementation' ? implementerResult.passCount : undefined;
    const forkSession = shouldForkReviewSession(
      planArtifact?.plan.estimatedComplexity, passCount, prepared.sessionContext.resumeProviderSessionId
    );
    return { prepared, forkSession };
  }

  private async recordReviewProviderSession(sessionRef: SessionRef, artifact: ReviewArtifact | null): Promise<void> {
    if (!artifact?.sessionId) return;
    const { sessionId } = artifact;
    await sessionRef.update(session => this.sessionService.recordProviderSessionId(session, 'review', sessionId));
  }

  private async prepareReviewSession(
    sessionState: SessionState | undefined, options: IssueOptions | undefined
  ): Promise<StageSessionResult> {
    const prepared = await this.prepareStageSession({ sessionState, stage: 'review', options });
    const resumeId = resolveReviewResumeId(
      prepared.providerSessionSelection, prepared.sessionContext.resumeProviderSessionId
    );
    const result: StageSessionResult = {
      providerSessionSelection: prepared.providerSessionSelection,
      sessionContext: { ...prepared.sessionContext, resumeProviderSessionId: resumeId },
      sessionState: prepared.sessionState,
    };
    this.logAutopilotSessionAnswer({ stage: 'review', options, prepared: result });
    return result;
  }

  private async prepareImplementSession(
    sessionState: SessionState | undefined, options: IssueOptions | undefined
  ): Promise<StageSessionResult> {
    const prepared = await this.prepareStageSession({ sessionState, stage: 'implement', options });
    this.logAutopilotSessionAnswer({ stage: 'implement', options, prepared });
    return prepared;
  }

  private async runReviewLoop(
    ticketArtifact: TicketArtifact, planArtifact: PlanArtifact | undefined,
    repos: (string | undefined)[], options: IssueOptions,
    sessionContext: ReviewLoopContext,
    reviewRun: ReviewRunIdentity,
    sessionState: SessionState | undefined
  ): Promise<{ reviewArtifact: ReviewArtifact | null; sessionState: SessionState | undefined }> {
    const reviewContext = this.createReviewRepoContext(
      ticketArtifact, planArtifact, repos, options, sessionContext, reviewRun
    );
    const { reviewArtifacts, sessionState: updated } = await this.collectReviewArtifacts(
      repos, reviewContext, sessionState
    );
    return { reviewArtifact: reviewArtifacts.at(-1) ?? null, sessionState: updated };
  }

  private async recordAndPresentReviewArtifact(
    { reviewArtifact, reviewContext, sessionRef, repo, round }: {
      reviewArtifact: ReviewArtifact; reviewContext: ReviewRepoContext; sessionRef: SessionRef;
      repo: string | undefined; round: number;
    }
  ): Promise<ReviewResolutionChoice> {
    await this.recordReviewProviderSession(sessionRef, reviewArtifact);
    if (reviewArtifact.modelUsed) {
      const { modelUsed } = reviewArtifact;
      await sessionRef.update(session => this.sessionService.recordStageModels(session, 'review', [modelUsed]));
    }
    return this.persistAndPresentReview({
      ticketArtifact: reviewContext.ticketArtifact, planArtifact: reviewContext.planArtifact,
      reviewArtifact, reviewContext, repo, round,
    });
  }

  private async collectReviewArtifacts(
    repos: (string | undefined)[],
    reviewContext: ReviewRepoContext,
    sessionState: SessionState | undefined
  ): Promise<{ reviewArtifacts: ReviewArtifact[]; sessionState: SessionState | undefined }> {
    const sessionRef = createSessionRef(sessionState);
    const state: ReviewCollectionState = {
      reviewArtifacts: [], sessionRef, repoKeys: toRepoKeys(repos),
      onProviderSessionId: this.createEarlySessionRecorder(sessionRef, 'review'),
    };
    try {
      await this.reviewReposIntoState(repos, reviewContext, state);
    } finally {
      await sessionRef.pending;
    }
    return { reviewArtifacts: state.reviewArtifacts, sessionState: sessionRef.current };
  }

  private async reviewReposIntoState(
    repos: (string | undefined)[], reviewContext: ReviewRepoContext, state: ReviewCollectionState
  ): Promise<void> {
    for (const [index, repo] of repos.entries()) {
      try {
        await this.reviewRepoIntoState(repo, reviewContext, state, state.repoKeys[index]);
      } catch (error) {
        this.handleReviewLoopError(error, repo, repos, reviewContext.options);
      }
    }
  }

  private async reviewRepoIntoState(
    repo: string | undefined, reviewContext: ReviewRepoContext, state: ReviewCollectionState, repoKey: string
  ): Promise<void> {
    const loop: ResolutionLoop = { round: 0 };
    try {
      await this.runReviewResolutionLoop({ repo, reviewContext, state, repoKey }, loop);
    } finally {
      if (loop.diffDir) fs.rmSync(loop.diffDir, { recursive: true, force: true });
    }
  }

  private async runReviewResolutionLoop(
    { repo, reviewContext, state, repoKey }: {
      repo: string | undefined; reviewContext: ReviewRepoContext; state: ReviewCollectionState; repoKey: string;
    },
    loop: ResolutionLoop
  ): Promise<void> {
    const priorRecordsSource = { sessionRef: state.sessionRef, repoKey };
    let context = reviewContext;
    let reviewArtifact = await this.runReviewForRepo(repo, context, state.onProviderSessionId, priorRecordsSource);
    while (reviewArtifact) {
      const choice = await this.presentReviewRound({ reviewArtifact, context, state, repo, round: loop.round });
      if (choice !== 'resolve-all' && choice !== 'resolve-high-medium') return;
      await this.resolveNextRound(
        { repo, reviewArtifact, severityFilter: toSeverityFilter(choice), reviewContext: context }, loop
      );
      context = this.prepareReReviewContext(context);
      reviewArtifact = await this.runReviewForRepo(repo, context, state.onProviderSessionId, priorRecordsSource);
    }
  }

  private async presentReviewRound(
    { reviewArtifact, context, state, repo, round }: {
      reviewArtifact: ReviewArtifact; context: ReviewRepoContext; state: ReviewCollectionState;
      repo: string | undefined; round: number;
    }
  ): Promise<ReviewResolutionChoice> {
    const choice = await this.recordAndPresentReviewArtifact(
      { reviewArtifact, reviewContext: context, sessionRef: state.sessionRef, repo, round }
    );
    state.reviewArtifacts.push(reviewArtifact);
    return choice;
  }

  private reachedAutopilotRoundCap(autopilot: Autopilot, round: number): boolean {
    if (!autopilot.enabled || round < autopilot.config.maxResolutionRounds) return false;
    const reason = `max_rounds round=${round} / ${autopilot.config.maxResolutionRounds}`;
    appendToLogFile('INFO', `autopilot.answer prompt=reviewResolution answer=exit reason=${reason}`, 'autopilot');
    return true;
  }

  private prepareReReviewContext(context: ReviewRepoContext): ReviewRepoContext {
    return {
      ...context,
      regenerate: true,
      sessionContext: {
        ...context.sessionContext,
        ...this.startFreshResolutionSession('review'),
        resumeProviderSessionId: undefined,
        forkSession: false,
      },
    };
  }

  private async resolveNextRound(args: ResolveReviewIssuesArgs, loop: ResolutionLoop): Promise<void> {
    loop.diffDir ??= createResolutionDiffDir();
    loop.round += 1;
    loop.previousRound = await this.resolveReviewIssues(
      args, { round: loop.round, previousRound: loop.previousRound, diffDir: loop.diffDir }
    );
  }

  private async resolveReviewIssues(
    { repo, reviewArtifact, severityFilter, reviewContext }: ResolveReviewIssuesArgs,
    { round, previousRound, diffDir }: { round: number; previousRound: ResolutionRound | undefined; diffDir: string }
  ): Promise<ResolutionRound> {
    const repoDir = resolveRepoBasePath(repo);
    const repoName = path.basename(repoDir);
    const resolutionTicket = buildReviewResolutionTicket({
      reviewArtifact, originalPlan: reviewContext.planArtifact, severityFilter, repoName });
    const issues = filterReviewIssues(reviewArtifact.review.issues, severityFilter);
    const history = buildResolutionHistory(previousRound, issues);
    const resolutionPlan = await this.planAndImplementResolution(
      { repo, repoDir, resolutionTicket, reviewContext }, history
    );
    const diffPath = await this.saveRoundDiff({ repoDir, round, diffDir });
    logRepeatedIssues(round, history?.repeatedIssues.length ?? 0, issues.length);
    return { issues, planPath: resolutionPlan.path, diffPath };
  }

  private async planAndImplementResolution(
    { repo, repoDir, resolutionTicket, reviewContext }: {
      repo: string | undefined; repoDir: string; resolutionTicket: TicketArtifact; reviewContext: ReviewRepoContext;
    },
    history: ResolutionHistory | undefined
  ): Promise<PlanArtifact> {
    const lifecycleFields = { parent: 'review', ticket: resolutionTicket.ticketKey, repo: path.basename(repoDir) };
    const resolutionPlan = await runNestedStage(
      'plan', lifecycleFields,
      () => this.planReviewResolution(resolutionTicket, reviewContext, repoDir, history)
    );
    await runNestedStage('implement', lifecycleFields, () => this.implementReviewResolution(
      resolutionTicket, resolutionPlan, repo, reviewContext.options
    ));
    return resolutionPlan;
  }

  private async saveRoundDiff(
    { repoDir, round, diffDir }: { repoDir: string; round: number; diffDir: string }
  ): Promise<string | undefined> {
    const logger = { warn: (message: string) => appendToLogFile('WARN', message, 'review') };
    const diff = await this.gitService.getDiffFromRef('HEAD', repoDir).catch((error: unknown) => {
      logger.warn(`review.history.diff-failed round=${round} error=${error instanceof Error ? error.message : String(error)}`);
      return '';
    });
    if (!diff) {
      logger.warn(`review.history.empty-diff round=${round} repo=${path.basename(repoDir)}`);
      return undefined;
    }
    return saveResolutionDiff({ dir: diffDir, round, diff, logger });
  }

  private implementReviewResolution(
    resolutionTicket: TicketArtifact, resolutionPlan: PlanArtifact, repo: string | undefined, options: IssueOptions
  ): Promise<ImplementStageResult> {
    return this.runImplementStage(
      resolutionTicket, resolutionPlan, [repo], { ...options, noBranch: true, stayOnCurrentBranch: true },
      this.startFreshResolutionSession('implement'), repo, undefined
    );
  }

  private planReviewResolution(
    resolutionTicket: TicketArtifact, reviewContext: ReviewRepoContext, repoDir: string,
    resolutionHistory: ResolutionHistory | undefined
  ): Promise<PlanArtifact> {
    const { isCustomSource, options } = reviewContext;
    return this.agents.planner.execute(resolutionTicket, {
      action: 'fix', skipExisting: false, repoDir, affectedRepositories: [path.basename(repoDir)],
      sourceKind: isCustomSource ? 'custom' : 'ticket', silent: options?.silent, resolutionHistory,
      ...this.startFreshResolutionSession('plan'),
    });
  }

  private startFreshResolutionSession(stage: 'plan' | 'implement' | 'review'): { loadedSkills: string[] } {
    appendToLogFile('INFO', `issue.session.resolution-fresh stage=${stage}`, 'session');
    return { loadedSkills: [] };
  }

  /**
   * Persists a stage's provider session ID the moment the provider stream first
   * reports it, instead of waiting for the stage artifact. An interrupted or crashed
   * stage would otherwise leave `providerSessionId` null in the session file, making the
   * stage unresumable.
   */
  private createEarlySessionRecorder(sessionRef: SessionRef, stage: string): ProviderSessionIdCallback | undefined {
    if (!sessionRef.current) return undefined;
    return providerSessionId => {
      if (sessionRef.current?.stages[stage]?.providerSessionId === providerSessionId) return;
      sessionRef.update(session => this.sessionService.recordProviderSessionId(session, stage, providerSessionId))
        .catch((error: unknown) => appendToLogFile(
          'WARN',
          `issue.session.early-record-failed stage=${stage} session=${providerSessionId} `
          + `error=${error instanceof Error ? error.message : String(error)}`,
          'session'
        ));
    };
  }

  private primaryRepoSessionRecorder(
    sessionRef: SessionRef, repo: string | undefined, primaryRepo: string | undefined
  ): Pick<ImplementSessionContext, 'onProviderSessionId'> {
    if (resolveRepoBasePath(repo) !== resolveRepoBasePath(primaryRepo)) return {};
    const onProviderSessionId = this.createEarlySessionRecorder(sessionRef, 'implement');
    return onProviderSessionId ? { onProviderSessionId } : {};
  }

  private createRecordsRecorder(sessionRef: SessionRef, stage: string, repoKey: string): RecordsCallback | undefined {
    if (!sessionRef.current) return undefined;
    return records => {
      const stamped = records.map(record => ({ ...record, repo: repoKey }));
      sessionRef.update(session => this.sessionService.appendStageRecords(session, stage, repoKey, stamped))
        .catch((error: unknown) => appendToLogFile(
          'WARN',
          `issue.session.records-failed stage=${stage} repo=${repoKey} `
          + `error=${error instanceof Error ? error.message : String(error)}`,
          'session'
        ));
    };
  }

  private handleReviewLoopError(
    error: unknown,
    repo: string | undefined,
    repos: (string | undefined)[],
    options: IssueOptions
  ): void {
    if (repos.length <= 1 || this.resolveIssueAutopilot(options).enabled) throw error;
    const repoLabel = repo ?? path.basename(process.cwd());
    const errorMessage = error instanceof Error ? error.message : String(error);
    const message = `Review stage failed for ${repoLabel}: ${errorMessage}`;
    appendToLogFile(
      'WARN',
      `issue.review.repo_failed repo=${repoLabel} error=${errorMessage.replaceAll('\n', ' | ')}`,
      'review-stage'
    );
    if (!options?.silent) this.presenter.note('warning', `⚠ ${message}`, 0);
  }

  private scopeSessionContextToRepo<T extends { resumeProviderSessionId?: string; loadedSkills?: string[] }>(
    sessionContext: T,
    repo: string | undefined,
    primaryRepo: string | undefined
  ): T {
    if (!sessionContext.resumeProviderSessionId) return sessionContext;
    const isPrimary = resolveRepoBasePath(repo) === resolveRepoBasePath(primaryRepo);
    if (isPrimary) return sessionContext;
    appendToLogFile(
      'INFO',
      `issue.session.scope-skip repo=${repo ?? path.basename(process.cwd())} dropped-session=${sessionContext.resumeProviderSessionId}`,
      'session'
    );
    return { ...sessionContext, resumeProviderSessionId: undefined, loadedSkills: [] } as T;
  }

  private async runReviewForRepo(
    repo: string | undefined,
    reviewContext: ReviewRepoContext,
    onProviderSessionId?: ProviderSessionIdCallback,
    priorRecordsSource?: { sessionRef: SessionRef; repoKey: string }
  ): Promise<ReviewArtifact | null> {
    await initializeWfConfig(resolveRepoBasePath(repo));
    const { isMultiRepo, options, planArtifact, primaryRepo, repos, sessionContext, ticketArtifact } = reviewContext;
    if (isMultiRepo && !options?.silent) this.printRepoSubheader(repos, repo);
    const scopedContext = this.scopeReviewContext(sessionContext, { repo, primaryRepo, priorRecordsSource });
    const repoDir = resolveRepoBasePath(repo);
    const commitDescriptionPath = this.resolveCommitDescriptionPath(repoDir, reviewContext);
    return this.agents.reviewer.execute(ticketArtifact, {
      skipExisting: !(options?.force || reviewContext.regenerate), repoDir, multiRepo: isMultiRepo,
      contextRepoDirs: this.resolveContextRepoDirs(repo, repos), commitDescriptionPath,
      suppressHeader: isMultiRepo, silent: options?.silent,
      sonar: options?.sonar, figma: options?.figma, planArtifactPath: planArtifact?.path, action: planArtifact?.action,
      onProviderSessionId, ...scopedContext,
    });
  }

  private resolveContextRepoDirs(repo: string | undefined, repos: (string | undefined)[]): string[] {
    return dedupeRepoDirs({
      anchorDir: resolveRepoBasePath(repo),
      repoDirs: repos.filter(other => other !== repo).map(other => resolveRepoBasePath(other)),
    });
  }

  private resolveCommitDescriptionPath(
    repoDir: string, { isCustomSource, trackerName, ticketKey }: ReviewRepoContext
  ): string {
    const reviewPath = isCustomSource
      ? resolveCustomReviewArtifactPath(repoDir, ticketKey)
      : resolveReviewArtifactPath(repoDir, trackerName, ticketKey);
    return deriveCommitDescriptionPath(reviewPath);
  }

  private scopeReviewContext(
    sessionContext: ReviewLoopContext,
    { repo, primaryRepo, priorRecordsSource }: {
      repo: string | undefined;
      primaryRepo: string | undefined;
      priorRecordsSource?: { sessionRef: SessionRef; repoKey: string };
    }
  ): ReviewLoopContext {
    const repoScoped = this.scopeSessionContextToRepo(sessionContext, repo, primaryRepo);
    if (!priorRecordsSource) return repoScoped;
    const { sessionRef, repoKey } = priorRecordsSource;
    return withPriorRecords(repoScoped, sessionRef, 'review', repoKey);
  }

  private createReviewRepoContext(
    ticketArtifact: TicketArtifact,
    planArtifact: PlanArtifact | undefined,
    repos: (string | undefined)[],
    options: IssueOptions,
    sessionContext: ReviewLoopContext,
    { ticketKey, primaryRepo, trackerName, isCustomSource }: ReviewRunIdentity
  ): ReviewRepoContext {
    return {
      trackerName, isCustomSource, isMultiRepo: repos.length > 1, options, planArtifact,
      primaryRepo, repos, sessionContext, ticketArtifact, ticketKey,
    };
  }

  private async persistAndPresentReview(
    { ticketArtifact, planArtifact, reviewArtifact, reviewContext, repo, round }: {
      ticketArtifact: TicketArtifact; planArtifact: PlanArtifact | undefined; reviewArtifact: ReviewArtifact;
      reviewContext: ReviewRepoContext; repo?: string; round: number;
    }
  ): Promise<ReviewResolutionChoice> {
    const { options } = reviewContext;
    this.printReviewAndWarnings(reviewArtifact, reviewContext);
    this.agents.reviewer.persistArtifact(reviewArtifact, ticketArtifact.ticketKey);
    if (!options?.silent) this.presenter.progress('  Saved to ' + reviewArtifact.path);
    let choice = await this.promptReviewResolution({ reviewArtifact, options, repo, round });
    while (choice === 'discuss') {
      await this.startReviewChat(
        ticketArtifact, planArtifact, reviewArtifact, reviewContext.ticketKey, reviewContext.repos, options
      );
      choice = await this.promptReviewResolution({ reviewArtifact, options, repo, round });
    }
    return choice;
  }

  private printReviewAndWarnings(reviewArtifact: ReviewArtifact, reviewContext: ReviewRepoContext): void {
    this.printReviewStatus(reviewArtifact, reviewContext.options?.silent);
    this.printOverwriteWarning(reviewArtifact, reviewContext);
  }

  private printOverwriteWarning(reviewArtifact: ReviewArtifact, reviewContext: ReviewRepoContext): void {
    if (!reviewContext.regenerate || reviewContext.options?.silent) return;
    this.presenter.note('warning', `⚠ Overwriting existing review artifact: ${reviewArtifact.path}`, 0);
  }

  private printReviewStatus(artifact: ReviewArtifact, silent?: boolean): void {
    if (silent) {
      this.presenter.printValue(artifact.path);
      return;
    }
    this.reviewPresenter.displayReview(artifact.review);
  }

  private async readStagedDiff(repoDir: string): Promise<string> {
    const diff = await this.gitService.getDiff(true, repoDir);
    appendToLogFile(
      'INFO', `autopilot.resolution_diff_read repoDir=${repoDir} bytes=${Buffer.byteLength(diff)}`, 'autopilot',
    );
    return diff;
  }

  /** Reads the staged diff, so it must run after ReviewerAgent has staged this repo. */
  private async answerReviewResolution(
    { autopilot, issues, repo }: {
      autopilot: Extract<Autopilot, { enabled: true }>; issues: CodeIssue[]; repo: string | undefined;
    }
  ): Promise<ReviewResolutionChoice> {
    if (autopilot.config.reviewResolution === 'exit') {
      appendToLogFile('INFO', 'autopilot.answer prompt=reviewResolution answer=exit reason=config', 'autopilot');
      return 'exit';
    }
    const repoDir = resolveRepoBasePath(repo);
    const diff = await this.readStagedDiff(repoDir);
    const allowedChoices: ReviewResolutionChoice[] = buildReviewResolutionChoices(issues)
      .map(choice => choice.value)
      .filter(value => value !== 'discuss');
    const choice = await this.reviewResolutionDecisionService.decide({ issues, diff, repoDir, allowedChoices });
    appendToLogFile('INFO', `autopilot.answer prompt=reviewResolution answer=${choice}`, 'autopilot');
    return choice;
  }

  private async promptReviewResolution(
    { reviewArtifact, options, repo, round }: {
      reviewArtifact: ReviewArtifact; options: IssueOptions; repo: string | undefined; round: number;
    }
  ): Promise<ReviewResolutionChoice> {
    const { issues } = reviewArtifact.review;
    if (issues.length === 0) return 'exit';
    const autopilot = this.resolveIssueAutopilot(options);
    if (autopilot.enabled) {
      if (this.reachedAutopilotRoundCap(autopilot, round)) return 'exit';
      return this.answerReviewResolution({ autopilot, issues, repo });
    }
    if (options?.silent || !this.isInteractiveSession()) return 'exit';
    return this.promptService.select<ReviewResolutionChoice>({
      message: 'What would you like to do with the review?', choices: buildReviewResolutionChoices(issues),
    });
  }

  private async startReviewChat(
    ticketArtifact: TicketArtifact, planArtifact: PlanArtifact | undefined,
    reviewArtifact: ReviewArtifact, ticketKey: string,
    repos: (string | undefined)[], options: IssueOptions
  ): Promise<void> {
    const trackerName = options?.tracker || getLoadedWfConfig().tracker;
    await this.startInteractiveChat({
      ticketKey, stage: 'review' as ConvWorkflowStage,
      workflowState: { ticketContent: ticketArtifact.content, plan: planArtifact?.plan, review: reviewArtifact.review },
      repoDir: resolveRepoBasePath(repos[0]), trackerName,
      artifactDir: path.dirname(ticketArtifact.path),
    });
  }

  private async commitForRepo(
    repo: string | undefined, ticketKey: string, planArtifact: PlanArtifact | undefined,
    options: IssueOptions, trackerName: string, { isMultiRepo, isCustomSource, reviewRepos = [repo] }: CommitRepoFlags
  ): Promise<void> {
    await initializeWfConfig(resolveRepoBasePath(repo));
    this.printRepoHeader(isMultiRepo, repo, options);
    const repoDir = resolveRepoBasePath(repo);
    const scopeSummary = await this.findCommitScopeSummary(repoDir, {
      isCustomSource, options, planArtifact, reviewRepos, ticketKey, trackerName,
    });
    const { commitTicketKey, commitFormat } = this.resolveCommitIdentity(ticketKey, isCustomSource);
    await this.agents.committer.execute({
      commitFormat,
      repoDir,
      silent: options?.silent,
      suppressHeader: isMultiRepo,
      ticketContext: scopeSummary,
      ticketKey: commitTicketKey,
    });
  }

  private async findCommitScopeSummary(
    repoDir: string,
    { isCustomSource, options, planArtifact, reviewRepos, ticketKey, trackerName }: {
      isCustomSource: boolean; options: IssueOptions; planArtifact: PlanArtifact | undefined;
      reviewRepos: (string | undefined)[]; ticketKey: string; trackerName: string;
    }
  ): Promise<string | undefined> {
    const stagedDiff = await this.gitService.getDiff(true, repoDir);
    const reviewArtifactPath = isCustomSource
      ? resolveCustomReviewArtifactPath(repoDir, ticketKey)
      : this.resolveScopedReviewArtifactPath({ repoDir, reviewRepos, ticketKey, trackerName });
    const scopeSummary = resolveCommitScopeSummary({
      repoBaseDir: repoDir, trackerName, ticketKey, knownPlanSummary: planArtifact?.plan?.summary, stagedDiff,
      ...(reviewArtifactPath && { reviewArtifactPath }),
    }) ?? undefined;
    if (scopeSummary && scopeSummary !== planArtifact?.plan?.summary && !options?.silent) {
      this.presenter.progress('  Using scope summary from prior review/plan');
    }
    return scopeSummary;
  }

  private resolveScopedReviewArtifactPath(
    { repoDir, reviewRepos, ticketKey, trackerName }: {
      repoDir: string; reviewRepos: (string | undefined)[]; ticketKey: string; trackerName: string;
    }
  ): string | undefined {
    if (reviewRepos.length < 2) return undefined;
    const reviewDirs = reviewRepos.map(repo => resolveRepoBasePath(repo));
    const repoScope = deriveRepoReviewScope({ repoDir, siblingDirs: reviewDirs.filter(dir => dir !== repoDir) });
    return resolveReviewArtifactPath(reviewDirs[0], trackerName, ticketKey, 'md', repoScope);
  }

  private resolveCommitIdentity(
    ticketKey: string, isCustomSource: boolean
  ): { commitTicketKey?: string; commitFormat?: CommitFormat } {
    if (!isCustomSource) return { commitTicketKey: ticketKey };
    const embeddedTicketKey = extractTicketKeyFromSourceName(ticketKey);
    if (embeddedTicketKey) return { commitTicketKey: embeddedTicketKey };
    return { commitFormat: this.configService.get<CommitFormat>('git.commitFormat') ?? 'conventional' };
  }

  private async executeCommitStage(
    ticketKey: string, planArtifact: PlanArtifact | undefined,
    repos: (string | undefined)[], options: IssueOptions, trackerName: string, isCustomSource: boolean,
    reviewRepos: (string | undefined)[] = repos
  ): Promise<void> {
    const isMultiRepo = repos.length > 1;
    this.printStageHeader(isMultiRepo, options?.silent, '💾 STAGE 5: Commit Changes');
    for (const repo of repos) {
      await this.commitForRepo(
        repo, ticketKey, planArtifact, options, trackerName, { isMultiRepo, isCustomSource, reviewRepos }
      );
    }
  }

  private printRepoHeader(isMultiRepo: boolean, repo: string | undefined, options: IssueOptions): void {
    if (isMultiRepo && !options?.silent) {
      this.presenter.accent(colors.bold(`\n  ── ${repo ?? 'current directory'} ──`));
    }
  }

  private parseStage(stage: string): WorkflowStage {
    const normalized = stage.toLowerCase();
    if (!Object.values(WorkflowStage).includes(normalized as WorkflowStage)) {
      throw new ValidationError(`Invalid stage: ${stage}. Must be one of: ${Object.values(WorkflowStage).join(', ')}`);
    }
    return normalized as WorkflowStage;
  }

  private getStagesToRun(from: WorkflowStage, to: WorkflowStage): WorkflowStage[] {
    const fromIndex = stageOrder.indexOf(from);
    const toIndex = stageOrder.indexOf(to);

    if (fromIndex > toIndex) {
      throw new ValidationError(`Invalid stage range: --from ${from} --to ${to}. 'from' must come before 'to'.`);
    }

    return stageOrder.slice(fromIndex, toIndex + 1);
  }

  /**
   * Start interactive chat session
   *
   * @param options - Ticket key, stage, workflow state (ticket content, plan, review), repo and artifact dirs
   */
  private async startInteractiveChat(options: InteractiveChatOptions): Promise<void> {
    const { ticketKey, stage, workflowState, repoDir, trackerName, artifactDir } = options;
    const context = this.buildConversationContext(options);

    let conversation = await this.conversationService.loadConversation(ticketKey, repoDir, trackerName, artifactDir);
    conversation ??= await this.conversationService.createConversation(ticketKey, context);

    const systemPrompt = this.buildChatSystemPrompt(stage, workflowState);
    await this.conversationService.startChatSession(conversation.conversationId, {
      systemPrompt, maxTurns: 20, exitCommands: ['exit', 'quit', 'continue'], stage, repoDir,
    });
  }

  private buildConversationContext(options: InteractiveChatOptions): ConversationContext {
    const { ticketKey, stage, workflowState, repoDir, trackerName, artifactDir } = options;
    return {
      ticketKey, stage, repoDir, trackerName, artifactDir,
      stageOutput: stage === 'plan' ? workflowState.plan : workflowState.review,
      workflowState: {
        ticketContent: workflowState.ticketContent,
        plan: workflowState.plan,
        review: workflowState.review,
      },
    };
  }

  /**
   * Build system prompt with workflow stage context
   *
   * @param stage - Current workflow stage
   * @param workflowState - State data
   * @returns System prompt with contextual information
   */

  private buildChatSystemPrompt(stage: ConvWorkflowStage, workflowState: any): string {
    const base = `You are an AI assistant helping a developer with a ticket workflow.\n`
      + `The developer is currently at the ${stage.toUpperCase()} stage.\n\n`
      + `Ticket Content:\n${workflowState.ticketContent}\n`;

    if (stage === 'plan' && workflowState.plan) return base + this.buildPlanPromptSuffix(workflowState.plan);
    if (stage === 'review' && workflowState.review) return base + this.buildReviewPromptSuffix(workflowState.review);
    return base;
  }

  private buildPlanPromptSuffix(plan: any): string {
    const formatStep = (s: { description: string }, i: number): string => '  ' + (i + 1) + '. ' + s.description;
    const resolveFilePath = (f: any): string => typeof f === 'string' ? f : f.filePath;
    const formatFile = (f: any): string => '  - ' + resolveFilePath(f);
    const formatRisk = (r: PlanRisk): string => '  - ' + formatPlanRisk(r);

    const steps = plan.steps.map(formatStep).join('\n');
    const files = plan.affectedFiles
      ? '\nFiles Affected:\n' + plan.affectedFiles.map(formatFile).join('\n')
      : '';
    const risks = plan.risks
      ? '\nRisks:\n' + plan.risks.map(formatRisk).join('\n')
      : '';
    return '\nGenerated Plan:\n- Summary: ' + plan.summary + '\n- Action: ' + plan.action + '\n'
      + '- Complexity: ' + plan.estimatedComplexity + '\n- Steps:\n' + steps + files + risks + '\n\n'
      + 'Help the developer refine the implementation plan, discuss the approach, or address concerns.';
  }

  private buildReviewPromptSuffix(review: any): string {
    const issues = review.issues.length > 0
      ? review.issues.map((i: any) => this.formatIssuePromptLine(i)).join('\n')
      : '  No issues found';
    const suggestions = review.suggestions.length > 0
      ? review.suggestions.map((s: string) => '  - ' + s).join('\n')
      : '  No suggestions';
    const verdict = formatApprovalVerdict(review);
    return '\nCode Review Results:\n- Summary: ' + review.summary + '\n- Status: ' + verdict + '\n\n'
      + 'Issues Found:\n' + issues + '\n\nSuggestions:\n' + suggestions + '\n\n'
      + 'Help the developer understand the review feedback, discuss issues, or suggest fixes.';
  }

  private formatIssuePromptLine(issue: any): string {
    let location = '';
    if (issue.file) {
      const lineRef = issue.line ? ':' + issue.line : '';
      location = ' (' + issue.file + lineRef + ')';
    }
    return '  ' + formatIssueLabel(issue) + issue.message + location;
  }

  /**
   * Resolve a repository name to a filesystem base path.
   *
   * Resolution order:
   *   1. Absolute path that exists on disk — used as-is
   *   2. Path relative to cwd that exists — resolved to absolute
   *   3. Sibling directory of cwd (../repo) that exists
   *   4. Falls back to cwd with a warning
   *
   * @returns Absolute base path to use for artifact storage
   * @param stage
   */

  /**
   * Resolve a plan artifact reference without throwing.
   * @returns The resolved reference, or null when no matching artifact exists
   */
  private safePlanResolve(
    ticketKey: string,
    artifactDir: string,
    action?: ResolutionAction
  ): ReturnType<typeof resolvePlanArtifactReferenceInDir> | null {
    try {
      return resolvePlanArtifactReferenceInDir(ticketKey, { artifactDir, action });
    } catch {
      return null;
    }
  }

  private resolveStageFingerprint(stage: string): StageConfigFingerprint {
    const provider = (this.configService.get<string>(`stages.${stage}.provider`)
      ?? this.configService.get<string>('ai.provider', 'anthropic')) as StageConfigFingerprint['provider'];
    const backend = (this.configService.get<string>(`stages.${stage}.backend`)
      ?? resolveDefaultStageBackend(stage as StageBackendDefaultStageName)) as StageConfigFingerprint['backend'];
    return { provider, backend, model: this.resolveStageModel(stage) };
  }

  private resolveStageModel(stage: string): string {
    const stageModel = this.configService.get<string>(`stages.${stage}.model`);
    if (stageModel) return stageModel;
    if (stage === 'implement') {
      const implementModels = this.configService.get<{ default?: string }>('stages.implement.models');
      if (implementModels?.default) return implementModels.default;
    }
    const provider = this.configService.get<string>(`stages.${stage}.provider`)
      ?? this.configService.get<string>('ai.provider', 'anthropic');
    return resolveProviderModel(this.configService, provider, '');
  }

  private isInteractiveSession(): boolean {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY);
  }
}
