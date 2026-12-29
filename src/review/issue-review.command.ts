import { Command, CommandRunner, Option } from 'nest-commander';
import { parseJiraApiMode, setJiraApiModeOverride } from '../integrations/jira/jira-api-mode-override';
import type { JiraApiMode } from '../integrations/jira/jira-api-mode-override';
import { Injectable, Inject, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createPackageManagerPrompts, ensurePackageManagerAvailable } from '../common/utils/ensure-package-manager-available';
import { ensureWfHome } from '../common/utils/ensure-wf-home';
import type { CodeIssue, CodeReview } from '../common/types/review.schema';
import {
  AiService,
  REVIEW_VERDICT_APPROVED,
} from '../integrations/ai/ai.service';
import { buildCodeReviewPresentation } from './code-review-post-processing';
import { formatApprovalVerdict } from '../common/presentation/approval-verdict';
import { deriveRiskAdjustedSeverity, formatIssueLabel, isBlockingIssue } from '../common/utils/risk-adjusted-severity';
import { formatReviewCallStack, formatReviewStateTransition } from '../integrations/ai/review-trace';
import { ReviewPresenter } from './review-presenter.service';
import { GitService } from '../integrations/git/git.service';
import { IssueTrackerService } from '../integrations/issue-trackers/issue-tracker.service';
import { LoggerService } from '../common/logger/logger.service';
import { DryRunPreviewService } from '../common/preview/dry-run-preview.service';
import {
  ValidationError, ConfigurationError, ExecutionError, FileSystemError, GitError, isAiProviderErrorLike,
} from '../common/utils/errors';
import { executeAsyncWithCatch } from '../common/utils/execute-with-catch';
import { UniversalTicket } from '../common/dto/universal-ticket.dto';
import { assertReposResolvable, resolveRepoBasePath } from '../agents/utils';
import { resolveArtifactDir, resolveCustomArtifactDir } from '../common/utils/wf-paths';
import { resolveCustomSourcePath } from '../common/utils/custom-source';
import { dedupeRepoDirs, dedupeRepoInputs } from '../common/utils/dedupe-repo-dirs';
import { resolveExistingRepoDir } from '../common/utils/repo-resolution';
import { initializeWfConfig } from '../config/wf-config-loader';
import { resolveDefaultStageBackend } from '../config/stage-backend-defaults';
import { parseReposOption } from '../commands/utils/repos-option';
import { ReviewStageService } from './review-stage.service';
import { ConversationService } from '../integrations/ai/conversation/conversation.service';
import { ConversationContext } from '../common/types/conversation.schema';
import { formatEvidenceCitation } from '../common/types/review.schema';
import { SessionService } from '../common/session/session.service';
import { deriveReviewArtifactPath } from '../common/utils/plan-artifact';
import { retryOnTransient } from '../common/utils/retry-on-transient';
import { COMMAND_DOCS } from '../common/docs/command-docs.registry';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { colors } from '../common/presentation/theme';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as YAML from 'yaml';
import type { SonarScanResult } from './sonar-scanner';
import { SonarStageService } from './sonar-stage.service';
import { FigmaStageService, type FigmaResolveResult } from './figma-stage.service';
import {
  CommentPolicyStageService,
  mergeCommentPolicyIssues,
} from './comment-policy-stage.service';
import { buildFigmaContextSection, patternGroundingRule } from '../integrations/ai/prompt-fragments';
import { buildPreReviewContext } from './build-pre-review-context';
import type { PlanArtifactFormat as OutputFormat } from '../common/types/plan-artifact.schema';
import type { ReviewVerification, VerificationCommandResult } from '../common/utils/review-verification.types';
import { CommitDescriptionStageService } from '../workflows/stages/commit-description-stage.service';
import { deriveCommitDescriptionPath } from '../common/utils/commit-description-artifact';
import { findExistingReviewArtifact, listReviewArtifactVariants } from '../common/utils/resolve-review-summary';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { isGitHubHost } from '../integrations/issue-trackers/github/github-host';
import { PromptService } from '../common/presentation/prompt.service';

interface IssueReviewOptions {
  jiraApiMode?: JiraApiMode;
  format?: OutputFormat;
  force?: boolean;
  output?: string;
  save?: boolean | string;
  dryRun?: boolean;
  comment?: boolean;
  ticketKey?: string;
  tracker?: string;
  repos?: string[];
  contextRepoDirs?: string[];
  criteria?: string;
  replaceCriteria?: string;
  silent?: boolean;
  sessionId?: string;
  sonar?: boolean;
  sonarOnly?: boolean;
  figma?: string[];
  skipVerification?: boolean;
  estimatedComplexity?: string;
  passCount?: number;
  resumeSessionId?: string;
  priorStageSummary?: string;
  forkSession?: boolean;
  commentPolicy?: boolean;
}

interface ReviewTarget {
  title: string;
  diff: string;
  context: string;
  repoDir?: string;
  adapterName?: string;
  commentRef?: string;
  repoCount?: number;
}

interface ReviewChatOptions {
  artifactDir: string;
  conversationKey: string;
  repoDir: string;
  resumeProviderSessionId?: string;
  review: CodeReview;
  reviewContext: string;
}

interface ReviewedTarget extends ReviewTarget {
  review: CodeReview;
  verification: ReviewVerification;
}

interface DiscoveredPullRequestTarget {
  adapterName: string;
  commentRef: string;
  title: string;
  context: string;
  repoDir?: string;
}

interface PullRequestDiscoveryResult {
  pullRequests: DiscoveredPullRequestTarget[];
  attemptedLookupCount: number;
  missingRepoScopeErrors: string[];
}
const CRITERIA_HEADING_PATTERN = /^#+\s+(.*)$/;
const CRITERIA_BULLET_PATTERN = /^(?:[-*]|\d+\.)\s+(.*)$/;

interface CriteriaParseState {
  guidelines: string[];
  currentSection: string;
}

const applyCriteriaLine = (state: CriteriaParseState, rawLine: string): void => {
  const line = rawLine.trim();
  if (line.length === 0) return;

  const headingMatch = CRITERIA_HEADING_PATTERN.exec(line);
  if (headingMatch) {
    state.currentSection = headingMatch[1].trim();
    return;
  }

  const bulletMatch = CRITERIA_BULLET_PATTERN.exec(line);
  if (bulletMatch) {
    state.guidelines.push(state.currentSection ? `${state.currentSection}: ${bulletMatch[1]}` : bulletMatch[1]);
    return;
  }

  if (state.guidelines.length === 0) return;
  state.guidelines[state.guidelines.length - 1] += ` ${line}`;
};

/**
 * Parse markdown criteria into an array of guideline strings. Each top-level
 * bullet becomes one guideline, prefixed with its nearest heading for
 * context; a bullet's wrapped continuation lines are rejoined into that same
 * guideline rather than becoming separate entries.
 * @param content Raw markdown content of the criteria file
 * @returns Array of non-empty guideline strings
 */
const parseCriteriaMarkdown = (content: string): string[] => {
  const state: CriteriaParseState = { guidelines: [], currentSection: '' };
  for (const rawLine of content.split('\n')) applyCriteriaLine(state, rawLine);
  return state.guidelines;
};

/**
 * Load and parse a markdown criteria file into an array of guideline strings.
 * @param filePath Absolute or relative path to the criteria markdown file
 * @param baseDir Repo-aware base directory derived from the first `--repos` value
 * @returns Array of non-empty guideline strings
 */
const loadCriteriaFromFile = (filePath: string, baseDir: string): string[] => {
  const resolved = resolveCustomSourcePath(filePath, baseDir);

  if (path.extname(resolved).toLowerCase() !== '.md') {
    throw new ValidationError(`Criteria file must be a Markdown (.md) file: ${filePath}`);
  }

  if (!fs.existsSync(resolved)) {
    throw new FileSystemError(`Criteria file not found: ${resolved}`);
  }

  return parseCriteriaMarkdown(fs.readFileSync(resolved, 'utf-8'));
};

const reviewEstimatedResponse = '{\n  "summary": "<review summary>",\n  "approved": true,\n  "issues": [],\n  "suggestions": ["..."]\n}';

/**
 * Review code changes in the current or selected repositories, optionally
 * adding ticket context, reviewing ticket-associated pull requests, or
 * reviewing a pull request URL directly.
 */
@Injectable()
@Command({
  name: 'issue:review',
  description:
    'AI-powered code review of local changes, ticket-associated pull requests, or PR diffs. '
    + 'Each review includes nested trace provenance, issue-local suggestions, and diff-aligned inline comment anchors. Ticket-keyed reviews are cached to `<ticket>-review.<format>`, where the format comes from `-f/--format` or `stages.review.outputFormat` (default md); a cached artifact is served regardless of the format it was written in, and regenerating with `--force` under a different format replaces the stale variant so each ticket keeps exactly one review artifact. In `wf issue` multi-repo runs the artifact gains a repo-scope suffix — `<ticket>-<repo-basename>-review.<ext>`, one file per repository — so each repo\'s cached result is stored independently and the first repository\'s cached review is never served to subsequent repositories in the same run; standalone `issue:review` never adds the suffix, and mono-repo runs stay unscoped so the artifact shares its stem with the commit-description sidecar. '
    + 'Local reviews are saved to the anchor repo artifact directory only with `--save [custom-plan-stem]`; PR URL reviews are always saved and cached like ticket reviews, under the ticket key the platform API reports in the PR title or source branch (or `pr-<number>` when none is found), so `--save` is a no-op there; `-o/--output` writes an extra copy. '
    + 'The review rubric includes Accessibility (roles, focus states, screen-reader operability), Scope & necessity (replaces the former separate Scope and Necessity criteria), and Pattern grounding (checks flagged patterns against actual codebase conventions before raising an issue) among its default criteria. Approval requires no model veto (the reason is recorded in `approvalReason`) and no verified non-documentation `high` or `medium` issue with `risk` of 0.2 or above (a missing risk counts as 1, and unverified issues, whose claim the cited evidence does not back, never count); risk-adjusted severity colours the row but does not decide the verdict. '
    + 'Reviews are enriched with detected repo conventions (linter, formatter, language, TypeScript config, framework) and structured verification results; for eligible PR and single-repository reviews, lint, typecheck, and test run live in an invocation-scoped disposable git worktree after the exact reviewed diff is applied, leaving the target repository untouched. Verification records passed, failed, or not-run status and are persisted beside the review in Markdown, JSON, and YAML output. Use `--skip-verification` to bypass it. '
    + 'Blank or blocked AI review responses fail fast with provider-aware diagnostics instead of generic parse errors; Codex CLI schema/configuration rejections preserve the provider detail and are not reported as rate-limit failures. '
    + 'Runs the SonarQube CLI (`sonar analyze secrets` then `sonar analyze`) when `stages.review.sonar` is `true` or `--sonar` is passed; requires `sonar` on PATH and an authenticated `sonar auth status`. Scopes the scan to staged changes when present, otherwise to the merge-base diff against a source branch recovered from `--session-id`, a locally-persisted session for `--ticket-key`, a plan manifest, git reflog, or an interactive prompt, in that order. A bare `--ticket-key` with no matching local session, or any run where no base branch can be resolved, falls back to an unscoped `sonar analyze` and logs a WARN entry to the on-disk log with context `sonar-stage`; a recorded source-branch lookup that fails (for example an unreadable session directory) logs a WARN with the same context and the scan falls back to the development or upstream branch. Findings are reported and logged at WARN with context `sonar-scanner`, and review continues; a clean scan is confirmed too, both on the console and in the persisted log (at INFO), so it stays distinguishable from a scan that never ran; a missing CLI or auth/project misconfiguration continues the review without Sonar findings, leaving other targets in the same run unaffected. That failure warning is always logged at WARN with context `sonar-stage` and is not hidden by `--silent`. '
    + 'Use `--sonar-only` to run only the SonarQube scan for the anchor (first `-r`) repository; it skips AI review, verification, Figma, comments, and chat, prints findings directly, exits 0 for clean or finding-bearing scans, and propagates scan/setup failures through the normal error handler. '
    + 'CLI-backed review sessions send a final human-readable epilogue after parsing the JSON review; Claude CLI forks that epilogue session, while Codex CLI resumes the same session because its JSON exec path has no fork flag. '
    + 'Runs a Figma design-conformance check when `stages.review.figma` is `true` or `--figma` is passed; Figma frame links captured from the ticket description during `issue:plan` are stored in the plan manifest and re-read at review time to fetch design context via the Figma REST API, injecting frame name, dimensions, and screenshot URL into the review prompt so the reviewer model can evaluate visual conformance against the original frames. If all frame fetches fail despite valid links being present, a WARN is written to the on-disk agent log to distinguish network or token failures from the links-absent case. '
    + 'When `--ui-design-screenshots` was passed to `issue:plan` or `issue`, the resolved screenshot paths are stored in the plan artifact; at review time those paths are re-read and handed to the reviewer — base64-encoded as multimodal prompt content for API-backed providers, or as filesystem paths appended to the prompt (with each screenshot directory granted via `--add-dir`) for the Claude CLI backend — so the reviewer can check UI conformance against the original design files. '
    + 'When the review diff exceeds the summarisation threshold (default 80 000 chars), oversized per-file patches are batched into as few CLI calls as possible — grouping files within a 60 000-character chunk budget — rather than one call per file; each batch call returns `=== FILE: <path> ===`-delimited summaries and paths are normalised on both sides to avoid OS separator mismatches. Configure `stages.review.maxDiffLength` (integer ≥ 1) to override the 80 000-character threshold and `stages.review.epilogueTimeoutMs` (integer ≥ 0, default 30 000 ms) to adjust the CLI epilogue spawn timeout. Epilogue failures from `is_error` responses or spawn errors are surfaced in the console log with the first line of the extracted diagnostic so the root cause is visible without opening a log file.',
  arguments: '[pr-url]',
  options: { isDefault: false },
})
export class IssueReviewCommand extends CommandRunner {
  @Optional()
  @Inject(CliPresenter)
  private readonly presenter: CliPresenter = new CliPresenter();

  // eslint-disable-next-line max-params
  constructor(
    private readonly aiService: AiService,
    private readonly configService: ConfigService,
    private readonly gitService: GitService,
    private readonly issueTrackerService: IssueTrackerService,
    private readonly logger: LoggerService,
    private readonly dryRunPreview: DryRunPreviewService,
    private readonly reviewStageService: ReviewStageService,
    private readonly conversationService: ConversationService,
    private readonly reviewPresenter: ReviewPresenter,
    private readonly sessionService: SessionService,
    private readonly sonarStageService: SonarStageService,
    private readonly figmaStageService: FigmaStageService,
    private readonly commentPolicyStageService: CommentPolicyStageService,
    private readonly commitDescriptionStageService: CommitDescriptionStageService,
    private readonly promptService: PromptService
  ) {
    super();
  }

  @Option({
    flags: '--jira-api-mode <legacy|scoped>',
    description: 'Override Jira API mode for this run',
  })
  parseJiraApiMode(value: string): JiraApiMode {
    return parseJiraApiMode(value);
  }

  async run(passedParams: string[], options?: IssueReviewOptions): Promise<void> {
    setJiraApiModeOverride(options?.jiraApiMode);
    if (!options?.silent) {
      this.presenter.commandHeader(COMMAND_DOCS['issue:review']);
    }

    const source = passedParams[0];

    await executeAsyncWithCatch({ fn: async () => {
      const repos = dedupeRepoInputs(options?.repos ?? []);
      const [anchorInput, ...contextInputs] = repos;
      const repoInputs = anchorInput ? [anchorInput] : [];
      this.validateReviewInputs(source, options);
      const contextRepoDirs = this.resolveContextRepoDirs(anchorInput, contextInputs);
      await ensureWfHome(this.promptService);
      await this.executeReviewWorkflow(source, repoInputs, { ...options, repos, contextRepoDirs });
    } });
  }

  private resolveContextRepoDirs(anchorInput: string | undefined, contextInputs: string[]): string[] {
    if (contextInputs.length === 0) return [];
    assertReposResolvable(contextInputs);
    const existingAnchorDir = anchorInput ? resolveExistingRepoDir(anchorInput, process.cwd()) : null;
    return dedupeRepoDirs({
      anchorDir: existingAnchorDir ?? resolveRepoBasePath(anchorInput),
      repoDirs: contextInputs.flatMap(repo => resolveExistingRepoDir(repo, process.cwd()) ?? []),
    });
  }

  private async executeReviewWorkflow(
    source: string | undefined, repoInputs: string[], options?: IssueReviewOptions
  ): Promise<void> {
    const runtimeOptions = await this.enrichReviewOptions(options);
    const criteriaPath = runtimeOptions?.replaceCriteria ?? runtimeOptions?.criteria;
    const baseDir = criteriaPath ? resolveRepoBasePath(runtimeOptions?.repos?.[0]) : undefined;
    const extraCriteria: string[] | null = criteriaPath
      ? loadCriteriaFromFile(criteriaPath, baseDir as string)
      : null;

    if (runtimeOptions?.dryRun) {
      if (runtimeOptions.sonarOnly) {
        return this.previewSonarOnlyDryRun(repoInputs, runtimeOptions);
      }
      return this.previewReviewDryRun(source, repoInputs, runtimeOptions);
    }

    if (runtimeOptions?.sonarOnly) {
      return this.runSonarOnly(repoInputs, runtimeOptions);
    }

    await this.runLiveReview(source, repoInputs, extraCriteria, runtimeOptions);
  }

  private previewSonarOnlyDryRun(repoInputs: string[], options: IssueReviewOptions): void {
    const repoDirs = this.resolveLocalReviewRepoDirs(repoInputs);
    this.dryRunPreview.showHeader('issue:review', 'sonar-only (' + this.formatRepoScope(repoDirs) + ')');
    for (const repoDir of repoDirs) {
      this.presenter.progress('   Would run SonarQube CLI scan in: ' + repoDir);
    }
    if (options.output) {
      const baseDir = this.resolveOutputBaseDir(!!options.ticketKey, repoInputs);
      const outputPath = this.resolveOutputPath(options.output, baseDir);
      this.dryRunPreview.previewFileWrite({
        filePath: outputPath, operation: 'create', sizeEstimate: '2–5 KB', format: 'text',
        contentPreview: 'SonarQube findings text',
      });
    }
    this.dryRunPreview.showValidationResult();
  }

  private previewReviewDryRun(
    source: string | undefined, repoInputs: string[], options?: IssueReviewOptions
  ): void {
    const repoDirs = this.resolveLocalReviewRepoDirs(repoInputs);
    this.dryRunPreview.showHeader('issue:review', source || 'current repo (' + this.formatRepoScope(repoDirs) + ')');

    const ctx = this.resolveReviewDryRunContext(source, repoInputs, options);
    this.previewReviewSourceApis(source, repoDirs, ctx, options);
    if (ctx.shouldPreview) this.previewAiReviewCall(options);
    if (ctx.willPostComment && ctx.shouldPreview) this.previewCommentPost();
    const fileCount = this.previewReviewOutputFiles(source, ctx, repoInputs, options);
    this.showReviewDryRunSummary(source, ctx, fileCount, options);
  }

  private resolveReviewDryRunContext(source: string | undefined, repoInputs: string[], options?: IssueReviewOptions) {
    const ticketKey = options?.ticketKey;
    const adapter = ticketKey ? this.resolveTicketAdapter(options?.tracker) : null;
    const outputFormat = this.resolveOutputFormat(options);
    const requestedPath = ticketKey && adapter
      ? this.resolveTicketReviewArtifactPath(ticketKey, repoInputs, adapter.getTrackerName(), outputFormat)
      : undefined;
    const existingPath = requestedPath ? findExistingReviewArtifact(requestedPath) : null;
    const reviewPath = existingPath ?? requestedPath;
    const exists = existingPath !== null;
    const shouldPreview = !ticketKey || options?.force || !reviewPath || !exists;
    const willPostComment = Boolean(options?.comment && source);
    return { reviewPath, exists, shouldPreview, willPostComment, outputFormat };
  }

  private previewReviewSourceApis(
    source: string | undefined, repoDirs: string[],
    ctx: ReturnType<IssueReviewCommand['resolveReviewDryRunContext']>, options?: IssueReviewOptions
  ): void {
    if (!source && !options?.ticketKey) {
      this.presenter.progress('   Repository: ' + this.formatRepoScope(repoDirs) + '\n');
      return;
    }
    if (options?.ticketKey) {
      this.previewTicketReviewApis(options, ctx);
      return;
    }
    if (source && this.isUrl(source)) {
      this.dryRunPreview.previewApiCall({
        method: 'GET', endpoint: source,
        platform: this.resolveAdapterNameForPullRequestUrl(source) === 'github' ? 'GitHub' : 'Bitbucket',
        description: 'Fetch pull request diff', estimatedResponse: '200 OK — diff content',
      });
    }
  }

  private previewTicketReviewApis(
    options: IssueReviewOptions,
    ctx: ReturnType<IssueReviewCommand['resolveReviewDryRunContext']>
  ): void {
    if (this.previewCachedReviewArtifact(options, ctx)) return;

    this.dryRunPreview.previewApiCall({
      method: 'GET', endpoint: '/rest/api/3/issue/' + options.ticketKey, platform: 'Jira',
      description: 'Fetch ticket details for review context',
      estimatedResponse: '200 OK — ticket title and description',
    });
    this.dryRunPreview.previewApiCall({
      method: 'GET', endpoint: '<ticket-associated pull requests>',
      platform: 'Primary platform adapters',
      description: 'Discover associated open pull requests for the ticket',
      estimatedResponse: '200 OK — 0..n pull request URLs',
    });
  }

  private previewCachedReviewArtifact(
    options: IssueReviewOptions,
    ctx: ReturnType<IssueReviewCommand['resolveReviewDryRunContext']>
  ): boolean {
    if (options?.force || !ctx.reviewPath || !ctx.exists) return false;

    this.dryRunPreview.previewFileRead({
      filePath: ctx.reviewPath, exists: true,
      sizeInKb: (fs.statSync(ctx.reviewPath).size / 1024).toFixed(2),
    });
    this.dryRunPreview.showSkipped('artifact exists');
    return true;
  }

  private resolveReviewProvider(): string {
    return this.configService.get<string>(
      'stages.review.provider',
      this.configService.get<string>('ai.provider', 'anthropic')
    );
  }

  private previewAiReviewCall(options?: IssueReviewOptions): void {
    const backend = this.configService.get<string>('stages.review.backend', resolveDefaultStageBackend('review'));
    const provider = this.resolveReviewProvider();
    if ((backend === 'cli' || backend === 'agent') && provider !== 'anthropic' && provider !== 'openai') {
      return this.dryRunPreview.showSkipped(
        `review backend "${backend}" needs provider anthropic or openai (got ${provider}); the live run fails with ConfigurationError`
      );
    }
    if (backend === 'cli') return this.previewCliReviewCall(options);
    if (backend === 'agent') return this.previewAgentReviewCall();
    this.previewStandardReviewCall();
  }

  private previewCliReviewCall(options?: IssueReviewOptions): void {
    const provider = this.resolveReviewProvider();
    const isOpenAi = provider === 'openai';
    const sessionId = options?.sessionId;
    this.dryRunPreview.previewApiCall({
      method: 'CLI',
      endpoint: this.buildCliReviewEndpoint(isOpenAi, sessionId),
      platform: isOpenAi ? 'Codex CLI' : 'Claude CLI',
      description: 'Perform CLI-backed code review',
      estimatedResponse: reviewEstimatedResponse,
      payloadPreviewLines: this.buildCliReviewPayloadPreview(sessionId, isOpenAi),
    });
  }

  private buildCliReviewEndpoint(isOpenAi: boolean, sessionId: string | undefined): string {
    if (sessionId) {
      return isOpenAi
        ? 'codex exec/resume --json'
        : 'claude -p --resume <session> --fork-session';
    }
    return isOpenAi ? 'codex exec --json' : 'claude -p';
  }

  private previewStandardReviewCall(): void {
    this.dryRunPreview.previewApiCall({
      method: 'POST',
      endpoint: this.aiService.getProviderEndpoint('review'),
      platform: this.aiService.getProviderDisplayName('review'),
      description: 'Perform AI-powered code review',
      estimatedResponse: reviewEstimatedResponse,
    });
  }

  private buildCliReviewPayloadPreview(sessionId: string | undefined, isOpenAi: boolean): string[] {
    if (!sessionId) return ['Start a fresh CLI review session'];
    return isOpenAi
      ? [`Resume session: ${sessionId}`]
      : [`Resume session: ${sessionId}`, 'Fork session before review turn'];
  }

  private previewAgentReviewCall(): void {
    const provider = this.resolveReviewProvider();
    const isOpenAi = provider === 'openai';
    this.dryRunPreview.previewApiCall({
      method: 'AGENT',
      endpoint: isOpenAi ? '@openai/agents' : '@anthropic-ai/claude-agent-sdk',
      platform: isOpenAi ? 'OpenAI Agents SDK' : 'Claude Agent SDK',
      description: 'Perform agent-backed code review',
      estimatedResponse: reviewEstimatedResponse,
    });
  }

  private previewCommentPost(): void {
    this.dryRunPreview.previewApiCall({
      method: 'POST', endpoint: '<pull-request comments endpoint>',
      platform: 'Supported PR platforms',
      description: 'Post review summary as a PR comment', estimatedResponse: '201 Created',
    });
  }

  private previewReviewOutputFiles(
    source: string | undefined, ctx: ReturnType<IssueReviewCommand['resolveReviewDryRunContext']>,
    repoInputs: string[], options?: IssueReviewOptions
  ): number {
    let count = 0;
    if (options?.ticketKey && ctx.reviewPath && ctx.shouldPreview) {
      this.dryRunPreview.previewFileWrite({
        filePath: ctx.reviewPath, operation: ctx.exists ? 'overwrite' : 'create',
        sizeEstimate: '2–5 KB', format: ctx.outputFormat,
        contentPreview: 'Code Review Report\nContext: <source>\n\n## Summary\n<AI review summary>',
      });
      count++;
    }
    count += this.previewSavedReviewFile(source, ctx.outputFormat, repoInputs, options);
    if (options?.output) {
      this.previewCustomOutputFile(options.output, ctx.outputFormat, repoInputs, !!options?.ticketKey);
      count++;
    }
    return count;
  }

  private previewSavedReviewFile(
    source: string | undefined, format: OutputFormat, repoInputs: string[], options?: IssueReviewOptions
  ): number {
    if (!options?.save || source || options.ticketKey) return 0;
    const artifactDir = resolveCustomArtifactDir(this.resolveOutputBaseDir(false, repoInputs));
    this.dryRunPreview.previewFileWrite({
      filePath: path.join(artifactDir, this.buildSavedReviewFilename(format, options.save)),
      operation: 'create', sizeEstimate: '2–5 KB', format,
      contentPreview: 'Code Review Report\nContext: <source>\n\n## Summary\n<AI review summary>',
    });
    return 1;
  }

  private previewCustomOutputFile(
    output: string, format: OutputFormat, repoInputs: string[], isTicketMode: boolean
  ): void {
    const baseDir = this.resolveOutputBaseDir(isTicketMode, repoInputs);
    const outPath = this.resolveOutputPath(output, baseDir);
    this.dryRunPreview.previewFileWrite({
      filePath: outPath, operation: 'create', sizeEstimate: '2–5 KB', format,
      contentPreview: 'Code Review Report\nContext: <source>\n\n## Summary\n<AI review summary>'
        + '\n\n## Approval Status\n✔ Approved',
    });
  }

  private showReviewDryRunSummary(
    source: string | undefined,
    ctx: ReturnType<IssueReviewCommand['resolveReviewDryRunContext']>,
    fileCreatedCount: number, options?: IssueReviewOptions
  ): void {
    const isPrUrl = Boolean(source && this.isUrl(source));
    this.dryRunPreview.showSummary({
      apiCallCount: ctx.shouldPreview
        ? this.estimateDryRunApiCalls(!!options?.ticketKey, isPrUrl, ctx.willPostComment)
        : 0,
      fileCreatedCount, fileModifiedCount: 0, gitOperationCount: 0,
      terminalOutputLines: [
        '✔ Code review complete', '', 'Summary: <AI-generated review summary>', '',
        '✔ No issues found', '', 'Call Stack: code-path trace or unavailable',
        'State Transition: code-path trace or unavailable', '',
        'Approval Status: ✔ ' + REVIEW_VERDICT_APPROVED,
      ],
    });
    this.dryRunPreview.showValidationResult();
  }

  private async runLiveReview(
    source: string | undefined, repoInputs: string[],
    extraCriteria: string[] | null, options?: IssueReviewOptions
  ): Promise<void> {
    const result = await this.buildReviewTargets(source, repoInputs, options);
    if (result.earlyExit) return;

    const reviewable = result.targets.filter(t => t.diff.trim().length > 0);
    if (reviewable.length === 0) {
      this.printNoChangesWarning(options);
      return;
    }
    if (!options?.silent) this.presenter.accent('🤖 Analyzing changes with AI...\n');

    const reviewed = await this.executeReviews(reviewable, extraCriteria, options);
    this.ensureReviewBatchSucceeded(reviewable, reviewed);
    this.cacheReviewArtifact(result.reviewPath, reviewed, options);
    await this.persistCommitDescription(result.reviewPath, reviewed, options);
    await this.offerInteractiveChat(reviewed, options);
    if (!options?.silent) this.presenter.note('success', '✔ Code review complete\n', 0);
    this.saveReviewOutput(result.reviewPath, reviewed, repoInputs, options);
  }

  private async persistCommitDescription(
    reviewPath: string | undefined, reviewed: ReviewedTarget[], options?: IssueReviewOptions
  ): Promise<void> {
    const skipReason = this.resolveCommitDescriptionSkipReason(reviewPath, reviewed, options);
    if (skipReason || !reviewPath) {
      appendToLogFile('DEBUG', `commit-description.skip reason=${skipReason}`, 'issue-review');
      return;
    }
    await this.commitDescriptionStageService.generateAndPersist({
      diff: reviewed[0].diff,
      stage: 'review',
      artifactPath: deriveCommitDescriptionPath(reviewPath),
      onProgress: options?.silent ? undefined : line => this.presenter.progress(`  ${line}`),
    });
  }

  private resolveCommitDescriptionSkipReason(
    reviewPath: string | undefined, reviewed: ReviewedTarget[], options?: IssueReviewOptions
  ): string | null {
    if (!options?.ticketKey) return 'no-ticket-key';
    if (!reviewPath) return 'no-review-path';
    if (reviewed.length !== 1) return 'multiple-targets';
    const [target] = reviewed;
    if (target.commentRef || target.adapterName) return 'discovered-pull-request';
    if ((target.repoCount ?? 1) !== 1) return 'multi-repo';
    return null;
  }

  private async enrichReviewOptions(options?: IssueReviewOptions): Promise<IssueReviewOptions | undefined> {
    if (!options?.sessionId) return options;
    const session = await this.sessionService.findByProviderSessionId(options.sessionId, 'plan');
    const priorStageSummary = options.priorStageSummary ?? session?.stages?.['plan']?.summary ?? undefined;
    return { ...options, priorStageSummary, forkSession: true };
  }

  private async buildReviewTargets(
    source: string | undefined, repoInputs: string[], options?: IssueReviewOptions
  ): Promise<{ targets: ReviewTarget[]; reviewPath?: string; earlyExit?: boolean }> {
    if (!source && !options?.ticketKey) {
      return { targets: [await this.buildLocalRepoTarget(repoInputs, options)] };
    }
    if (source && this.isUrl(source)) {
      return this.buildPrUrlReviewTargets(source, repoInputs, options);
    }
    if (options?.ticketKey) {
      return this.buildTicketReviewTargets(repoInputs, options);
    }
    throw new ValidationError(
      'Invalid source: ' + source + '. Pass a PR URL or use --ticket-key <key>.'
    );
  }

  private async buildLocalRepoTarget(
    repoInputs: string[], options?: IssueReviewOptions
  ): Promise<ReviewTarget> {
    const repoDirs = this.resolveLocalReviewRepoDirs(repoInputs);
    if (!options?.silent) {
      this.presenter.progress('  Repository: ' + this.formatRepoScope(repoDirs) + '\n');
      this.presenter.accent(colors.bold('\n🔍 Reviewing Current Repository Changes\n'));
    }
    const diff = await this.reviewAnchorRepo(repoDirs[0]);
    return {
      title: 'Current repository changes (' + this.formatRepoScope(repoDirs) + ')',
      diff,
      context: this.buildRepoContext(repoDirs, 'current repository changes'),
      repoDir: repoDirs[0], repoCount: 1,
    };
  }

  private async buildPrUrlTarget(
    source: string, repoInputs: string[], options?: IssueReviewOptions
  ): Promise<ReviewTarget> {
    if (!options?.silent) {
      this.presenter.accent(colors.bold('\n🔍 Reviewing Pull Request\n'));
      this.presenter.progress('  URL: ' + source + '\n');
    }
    return {
      title: this.formatPullRequestTitle(source),
      diff: await this.reviewPullRequest(source),
      context: 'pull request: ' + source,
      repoDir: this.resolveLocalRepoDirForReview(repoInputs),
      adapterName: this.resolveAdapterNameForPullRequestUrl(source),
      commentRef: source,
      repoCount: 1,
    };
  }

  private async buildPrUrlReviewTargets(
    source: string, repoInputs: string[], options?: IssueReviewOptions
  ): Promise<{ targets: ReviewTarget[]; reviewPath: string; earlyExit?: boolean }> {
    const reviewPath = await this.resolvePullRequestReviewArtifactPath(source, repoInputs, options);
    if (this.serveCachedReview(reviewPath, repoInputs, options ?? {})) {
      return { targets: [], reviewPath, earlyExit: true };
    }
    return { targets: [await this.buildPrUrlTarget(source, repoInputs, options)], reviewPath };
  }

  private async resolvePullRequestReviewArtifactPath(
    source: string, repoInputs: string[], options?: IssueReviewOptions
  ): Promise<string> {
    const format = this.resolveOutputFormat(options);
    const ticketKey = await this.resolvePullRequestTicketKey(source);
    const trackerName = this.resolveTrackerNameSafely(options?.tracker);
    if (ticketKey && trackerName) {
      return this.resolveTicketReviewArtifactPath(ticketKey, repoInputs, trackerName, format);
    }
    const artifactDir = resolveCustomArtifactDir(this.resolveLocalRepoDirForReview(repoInputs) ?? process.cwd());
    const pullRequestPath = path.join(artifactDir, `pr-${this.extractPullRequestNumber(source)}.md`);
    return deriveReviewArtifactPath(pullRequestPath, undefined, format);
  }

  private async resolvePullRequestTicketKey(url: string): Promise<string | undefined> {
    const adapterName = this.resolveAdapterNameForPullRequestUrl(url);
    if (!adapterName) return undefined;
    const adapter = this.issueTrackerService.getAdapter(adapterName);
    if (!adapter.getPullRequestTicketKey) return undefined;
    try {
      appendToLogFile('INFO', 'review.pr-ticket-key.lookup url=' + url, 'issue-review');
      const ticketKey = await adapter.getPullRequestTicketKey(url);
      appendToLogFile('INFO', 'review.pr-ticket-key.result key=' + (ticketKey ?? 'none'), 'issue-review');
      return ticketKey;
    } catch (error) {
      appendToLogFile('WARN', 'review.pr-ticket-key.failed url=' + url + ' error=' + String(error), 'issue-review');
      return undefined;
    }
  }

  private async buildTicketReviewTargets(
    repoInputs: string[], options: IssueReviewOptions
  ): Promise<{ targets: ReviewTarget[]; reviewPath: string; earlyExit?: boolean }> {
    if (!options?.silent) {
      this.presenter.accent(colors.bold('\n🔍 Reviewing Changes for Ticket: ' + options.ticketKey + '\n'));
    }
    const adapter = this.resolveTicketAdapter(options?.tracker);
    const reviewPath = this.resolveTicketReviewArtifactPath(
      options.ticketKey || '', repoInputs, adapter.getTrackerName(), this.resolveOutputFormat(options)
    );
    if (this.serveCachedReview(reviewPath, repoInputs, options)) {
      return { targets: [], reviewPath, earlyExit: true };
    }
    const ticket = await this.fetchTicketForReview(options.ticketKey || '', adapter, options);
    const ticketCtx = this.buildTicketContext(ticket);
    const targets = await this.collectTicketTargets(options.ticketKey || '', ticketCtx, repoInputs, options);
    if (!targets) return { targets: [], reviewPath, earlyExit: true };
    return { targets, reviewPath };
  }

  private serveCachedReview(
    reviewPath: string, repoInputs: string[], options: IssueReviewOptions
  ): boolean {
    const existingPath = findExistingReviewArtifact(reviewPath);
    if (options?.force || !existingPath) {
      if (options?.force && existingPath && !options?.silent) {
        this.logger.info('Forcing recreation of review artifact...');
      }
      return false;
    }
    appendToLogFile('DEBUG', 'commit-description.skip reason=cached-review-served', 'issue-review');
    if (!options?.silent) {
      this.presenter.progress('  Review artifact exists: ' + existingPath);
      this.presenter.progress('  Use --force to regenerate.\n');
    }
    this.exportCachedReview(existingPath, repoInputs, options);
    return true;
  }

  private exportCachedReview(
    reviewPath: string, repoInputs: string[], options: IssueReviewOptions
  ): void {
    if (options?.output) {
      const baseDir = this.resolveOutputBaseDir(true, repoInputs);
      const outputPath = this.resolveOutputPath(options.output, baseDir);
      fs.writeFileSync(outputPath, fs.readFileSync(reviewPath, 'utf-8'));
      const msg = options?.silent ? outputPath : colors.green('\n✔ Review saved to: ' + outputPath + '\n');
      this.presenter.printValue(msg);
      return;
    }
    if (options?.silent) this.presenter.printValue(reviewPath);
  }

  private async fetchTicketForReview(
    ticketKey: string, adapter: ReturnType<IssueReviewCommand['resolveTicketAdapter']>,
    options?: IssueReviewOptions
  ): Promise<UniversalTicket> {
    if (!options?.silent) {
      this.presenter.progress('  Fetching ticket ' + ticketKey + ' from ' + adapter.getTrackerName() + '...\n');
    }
    const ticket = await adapter.getTicket(ticketKey);
    if (!ticket) throw new ExecutionError('Ticket lookup failed for ' + ticketKey);
    return ticket;
  }

  private async collectTicketTargets(
    ticketKey: string, ticketCtx: string, repoInputs: string[], options?: IssueReviewOptions
  ): Promise<ReviewTarget[] | null> {
    const discovery = await this.discoverTicketPullRequests(ticketKey, repoInputs);
    this.validatePrDiscovery(ticketKey, discovery, repoInputs);
    if (discovery.pullRequests.length > 0) {
      return this.reviewDiscoveredPrs(discovery.pullRequests, ticketKey, ticketCtx, options);
    }
    return this.fallbackToLocalReview(ticketKey, ticketCtx, repoInputs, options);
  }

  private validatePrDiscovery(
    ticketKey: string, discovery: PullRequestDiscoveryResult, repoInputs: string[]
  ): void {
    if (discovery.pullRequests.length > 0 || discovery.attemptedLookupCount > 0) return;
    if (discovery.missingRepoScopeErrors.length === 0 || repoInputs.length > 0) return;
    throw new ValidationError(
      'Pull request discovery for ticket ' + ticketKey + ' requires a repository.'
      + ' Pass --repos <repo> so wf can search the correct remote repository'
      + ' instead of guessing from the current directory.'
    );
  }

  private async reviewDiscoveredPrs(
    pullRequests: DiscoveredPullRequestTarget[], ticketKey: string,
    ticketCtx: string, options?: IssueReviewOptions
  ): Promise<ReviewTarget[]> {
    if (!options?.silent) {
      this.presenter.progress('  Found ' + pullRequests.length + ' open pull request(s) for ' + ticketKey + '\n');
    }
    const targets: ReviewTarget[] = [];
    for (const pr of pullRequests) {
      await this.tryAddPrReviewTarget(targets, pr, ticketCtx);
    }
    return targets;
  }

  private async tryAddPrReviewTarget(
    targets: ReviewTarget[], pr: DiscoveredPullRequestTarget, ticketCtx: string
  ): Promise<void> {
    try {
      const diff = await this.reviewPullRequest(pr.commentRef);
      targets.push({
        title: pr.title, diff, context: ticketCtx + '\n\n' + pr.context,
        repoDir: pr.repoDir, adapterName: pr.adapterName, commentRef: pr.commentRef,
        repoCount: pr.repoDir ? 1 : 0,
      });
    } catch (error: any) {
      this.presenter.note('warning', '⚠ Skipping ' + pr.title + ': ' + error.message, 0);
    }
  }

  private async fallbackToLocalReview(
    ticketKey: string, ticketCtx: string, repoInputs: string[], options?: IssueReviewOptions
  ): Promise<ReviewTarget[] | null> {
    this.validateRepoInputsResolvable(repoInputs);
    if (!options?.silent) {
      this.presenter.note('warning', '⚠ No open pull requests were found for ticket ' + ticketKey, 0);
      const decision = await this.promptTicketFallbackAction();
      if (decision === 'return') return null;
    }
    const repoDirs = this.resolveLocalReviewRepoDirs(repoInputs);
    if (!options?.silent) {
      this.presenter.progress('  Repository: ' + this.formatRepoScope(repoDirs) + '\n');
    }
    const diff = await this.reviewAnchorRepo(repoDirs[0]);
    return [{
      title: 'Local repository changes (' + this.formatRepoScope(repoDirs) + ')',
      diff, context: ticketCtx + '\n\n' + this.buildRepoContext(repoDirs, 'repository under review'),
      repoDir: repoDirs[0], repoCount: 1,
    }];
  }

  private validateRepoInputsResolvable(repoInputs: string[]): void {
    const unresolved = repoInputs.length > 0 ? this.findUnresolvedLocalRepoInputs(repoInputs) : [];
    if (unresolved.length === 0) return;
    const list = unresolved.map(r => "'" + r + "'").join(', ');
    throw new ValidationError(
      'Repository ' + list + ' was provided for ticket review but was not found'
      + ' as a local path or sibling directory.'
      + ' Check out the repository locally before falling back to local review.'
    );
  }

  private printNoChangesWarning(options?: IssueReviewOptions): void {
    if (options?.silent) return;
    this.presenter.note('warning', '⚠ No changes to review', 0);
    this.presenter.progress('Make sure you have changes to review (commits, staged, or unstaged)\n');
  }

  private async ensurePackageManagerForTarget(target: ReviewTarget, options?: IssueReviewOptions): Promise<void> {
    if (!target.repoDir) return;
    await ensurePackageManagerAvailable({
      repoDir: target.repoDir, silent: options?.silent, prompts: createPackageManagerPrompts(this.promptService),
      presenter: this.presenter,
    });
  }

  private async executeReviews(targets: ReviewTarget[],
    extraCriteria: string[] | null, options?: IssueReviewOptions): Promise<ReviewedTarget[]> {
    const reviewed: ReviewedTarget[] = [];
    for (const target of targets) {
      await initializeWfConfig(target.repoDir ?? process.cwd());
      await this.ensurePackageManagerForTarget(target, options);
      try {
        const review = await this.reviewSingleTarget(target, extraCriteria, options);
        if (!review) continue;
        const verification = (review as CodeReview & { verification?: ReviewVerification }).verification
          ?? { status: 'not-run', source: 'none', checks: [], reason: 'Verification result was unavailable.' };
        reviewed.push({ ...target, review, verification });
        if (!options?.silent) this.displayReview(review, target.title);
        if (options?.comment) await this.postReviewComment(target, review);
      } catch (error) {
        this.handleReviewParseError(error, options);
      }
    }
    return reviewed;
  }

  private async reviewSingleTarget(
    target: ReviewTarget, extraCriteria: string[] | null, options?: IssueReviewOptions
  ): Promise<CodeReview | null> {
    const onProgress = options?.silent ? undefined : (line: string) => this.presenter.progress(line);
    const sonarResult = await this.resolveSonarResultForTarget(target, options, onProgress);
    const figmaResult = await this.resolveFigmaResultForTarget(target, options, onProgress);
    const commentPolicyResult = await this.commentPolicyStageService.scanIfEnabled(
      { diff: target.diff, force: options?.commentPolicy });

    const preReview = await buildPreReviewContext(target, {
      ticketKey: options?.ticketKey,
      silent: options?.silent,
      skipVerification: options?.skipVerification,
    });
    const diffOptions = this.buildReviewDiffOptions(target, preReview.context, extraCriteria, options, onProgress, {
      sonarResult, figmaResult, commentPolicyEnabled: commentPolicyResult !== undefined,
    });
    const { review } = await this.reviewStageService.reviewDiff(target.diff, diffOptions);
    const reviewed = mergeCommentPolicyIssues(review, commentPolicyResult);
    return Object.assign(reviewed, { verification: preReview.verification });
  }

  private buildReviewDiffOptions(
    target: ReviewTarget, context: string, extraCriteria: string[] | null,
    options: IssueReviewOptions | undefined, onProgress: ((line: string) => void) | undefined,
    stageResults: { sonarResult?: SonarScanResult; figmaResult?: FigmaResolveResult; commentPolicyEnabled: boolean }
  ): Parameters<ReviewStageService['reviewDiff']>[1] {
    return {
      context,
      extraCriteria: extraCriteria ?? undefined,
      replaceCriteria: Boolean(options?.replaceCriteria),
      additionalContextSections: this.buildAdditionalContextSections(stageResults.sonarResult),
      repoDir: target.repoDir,
      contextRepoDirs: options?.contextRepoDirs,
      resumeProviderSessionId: options?.sessionId,
      priorStageSummary: options?.priorStageSummary,
      forkSession: options?.forkSession,
      onProgress,
      figmaContextSection: buildFigmaContextSection(stageResults.figmaResult?.frames ?? []),
      commentPolicyEnabled: stageResults.commentPolicyEnabled,
    };
  }

  /**
   * Runs the SonarQube CLI scan for one review target, containing failures to this
   * target's review rather than letting them escape into the AI review that follows.
   * @returns Sonar scan results when the CLI run succeeds, or undefined when a handled
   * CLI failure should continue the review without Sonar findings
   */
  private async resolveSonarResultForTarget(
    target: ReviewTarget, options?: IssueReviewOptions, onProgress?: (line: string) => void
  ): Promise<SonarScanResult | undefined> {
    try {
      return await this.sonarStageService.scanIfEnabled({
        repoDir: target.repoDir ?? process.cwd(),
        force: options?.sonar,
        ticketKey: options?.ticketKey,
        providerSessionId: options?.sessionId,
        trackerName: this.resolveTrackerNameSafely(options?.tracker),
        allowPrompt: true,
        onProgress,
      });
    } catch (error) {
      if (!(error instanceof ConfigurationError) && !(error instanceof ExecutionError)) throw error;
      return this.warnAndSkipSonar(error, target, options?.silent);
    }
  }

  private async runSonarOnly(repoInputs: string[], options: IssueReviewOptions): Promise<void> {
    const repoDirs = this.resolveLocalReviewRepoDirs(repoInputs);
    const sections: string[] = [];
    for (const repoDir of repoDirs) {
      const result = await this.scanSonarOnlyRepo(repoDir, options);
      sections.push(this.buildSonarOnlySection(repoDir, result, repoDirs.length > 1));
      this.printSonarOnlyResult(repoDir, result, repoDirs.length > 1, options.silent);
    }
    this.saveSonarOnlyOutput(sections, repoInputs, options);
  }

  private async scanSonarOnlyRepo(repoDir: string, options: IssueReviewOptions): Promise<SonarScanResult> {
    await initializeWfConfig(repoDir);
    const result = await this.sonarStageService.scanIfEnabled({
      repoDir,
      force: true,
      ticketKey: options.ticketKey,
      providerSessionId: options.sessionId,
      trackerName: this.resolveTrackerNameSafely(options.tracker),
      allowPrompt: true,
      onProgress: options.silent ? undefined : line => this.presenter.progress(line),
    });
    if (!result) {
      throw new ExecutionError('SonarQube scan did not run even though --sonar-only forces the scan.');
    }
    return result;
  }

  private buildSonarOnlySection(repoDir: string, result: SonarScanResult, multipleRepos: boolean): string {
    const repoName = path.basename(repoDir);
    const heading = multipleRepos ? '## Repository: ' + repoName + '\n\n' : '';
    return result.status === 'findings'
      ? heading + (result.findingsText ?? '')
      : heading + 'SonarQube scan completed cleanly for ' + repoName + '.';
  }

  private printSonarOnlyResult(
    repoDir: string, result: SonarScanResult, multipleRepos: boolean, silent?: boolean
  ): void {
    if (silent && result.status === 'findings') {
      this.presenter.printValue(result.findingsText ?? '');
      return;
    }
    if (silent) return;
    const section = this.buildSonarOnlySection(repoDir, result, multipleRepos);
    this.presenter.printValue(result.status === 'findings' ? colors.yellow(section) : section);
  }

  private saveSonarOnlyOutput(
    sections: string[], repoInputs: string[], options: IssueReviewOptions
  ): void {
    if (!options.output) return;
    const baseDir = this.resolveOutputBaseDir(!!options.ticketKey, repoInputs);
    const outputPath = this.resolveOutputPath(options.output, baseDir);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, sections.join('\n\n'));
    const msg = options.silent
      ? outputPath
      : colors.green('\n✔ SonarQube findings saved to: ' + outputPath + '\n');
    this.presenter.printValue(msg);
  }

  private async resolveFigmaResultForTarget(
    target: ReviewTarget, options?: IssueReviewOptions, onProgress?: (line: string) => void
  ): Promise<FigmaResolveResult | undefined> {
    const overrideLinks = options?.figma?.length ? options.figma : undefined;
    return this.figmaStageService.resolveIfEnabled({
      repoDir: target.repoDir ?? process.cwd(),
      force: options?.figma !== undefined,
      overrideLinks,
      ticketKey: options?.ticketKey,
      trackerName: this.resolveTrackerNameSafely(options?.tracker),
      onProgress,
    });
  }

  private warnAndSkipSonar(
    error: ConfigurationError | ExecutionError, target: ReviewTarget, silent?: boolean
  ): undefined {
    this.logger.warn(`Review target continuing without SonarQube findings for ${target.title}: ${error.message}`);
    if (!silent) {
      this.presenter.note('warning', `\n⚠ SonarQube CLI error — continuing review for ${target.title} without Sonar findings: ${error.message}\n`, 0);
    }
    return undefined;
  }

  private handleReviewParseError(error: unknown, options?: IssueReviewOptions): void {
    if (!isAiProviderErrorLike(error) || error.category !== 'parse') throw error;
    this.logger.warn('Review target skipped — parse error: ' + (error.message ?? 'unknown'));
    if (options?.silent) return;
    this.presenter.note('warning', '\n⚠ Review JSON could not be fully validated. Dumping raw payload for manual inspection.\n', 0);
    this.presenter.printValue(error.details?.response ?? '');
  }

  private buildAdditionalContextSections(sonarResult?: SonarScanResult): string[] | undefined {
    if (!sonarResult?.findingsText) return undefined;
    return [sonarResult.findingsText];
  }

  private ensureReviewBatchSucceeded(targets: ReviewTarget[], reviewed: ReviewedTarget[]): void {
    if (targets.length > 0 && reviewed.length === 0) {
      throw new ExecutionError('Review failed for every target; no review artifact was produced.');
    }
  }

  private cacheReviewArtifact(
    reviewPath: string | undefined, reviewed: ReviewedTarget[], options?: IssueReviewOptions
  ): void {
    if (!reviewPath || reviewed.length === 0) return;
    fs.mkdirSync(path.dirname(reviewPath), { recursive: true });
    this.removeStaleReviewVariants(reviewPath);
    fs.writeFileSync(reviewPath, this.formatReviewOutput(reviewed, this.resolveOutputFormat(options)));
    if (!options?.silent) this.presenter.progress('  Cached to: ' + reviewPath);
  }

  private removeStaleReviewVariants(reviewPath: string): void {
    for (const variant of listReviewArtifactVariants(reviewPath)) {
      if (variant !== reviewPath && fs.existsSync(variant)) fs.unlinkSync(variant);
    }
  }

  private async offerInteractiveChat(
    reviewed: ReviewedTarget[], options?: IssueReviewOptions
  ): Promise<void> {
    if (options?.silent || !this.isInteractiveSession() || reviewed.length === 0) return;
    const last = reviewed.at(-1);
    if (!last) return;
    const repoDir = last.repoDir ?? process.cwd();
    const { conversationKey, artifactDir } = this.resolveChatConversationTarget(repoDir, options);
    let reviewAction = await this.promptReviewChatAction();
    while (reviewAction === 'discuss') {
      await this.startInteractiveChat({
        review: last.review, reviewContext: last.context, repoDir, conversationKey, artifactDir,
        resumeProviderSessionId: options?.sessionId,
      });
      reviewAction = await this.promptReviewChatAction();
    }
  }

  private promptReviewChatAction(): Promise<'discuss' | 'exit'> {
    return this.promptService.select<'discuss' | 'exit'>({
      message: 'What would you like to do with the review?',
      choices: [{ name: 'Discuss the review', value: 'discuss' }, { name: 'Exit stage', value: 'exit' }],
    });
  }

  private resolveChatConversationTarget(
    repoDir: string, options?: IssueReviewOptions
  ): { conversationKey: string; artifactDir: string } {
    const ticketKey = options?.ticketKey;
    const trackerName = ticketKey ? this.resolveTrackerNameSafely(options?.tracker) : undefined;
    return ticketKey && trackerName
      ? { conversationKey: ticketKey, artifactDir: resolveArtifactDir(repoDir, trackerName) }
      : { conversationKey: 'review', artifactDir: resolveCustomArtifactDir(repoDir) };
  }

  private saveReviewArtifact(
    reviewed: ReviewedTarget[], repoInputs: string[], options?: IssueReviewOptions
  ): void {
    if (!options?.save) return;
    const format = this.resolveOutputFormat(options);
    const artifactDir = resolveCustomArtifactDir(this.resolveOutputBaseDir(false, repoInputs));
    const artifactPath = path.join(artifactDir, this.buildSavedReviewFilename(format, options.save));
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(artifactPath, this.formatReviewOutput(reviewed, format));
    appendToLogFile('INFO', 'review.save path=' + artifactPath, 'issue-review');
    const msg = options.silent ? artifactPath : colors.green('\n✔ Review saved to: ' + artifactPath + '\n');
    this.presenter.printValue(msg);
  }

  private buildSavedReviewFilename(format: OutputFormat, save: boolean | string): string {
    if (typeof save === 'string') {
      const stem = path.basename(save, '.md');
      return `${new Date().toISOString().slice(0, 10)}-${stem}-review.${format}`;
    }
    const timestamp = `${new Date().toISOString().slice(0, 19).replaceAll(':', '')}Z`;
    return `${timestamp}-local-review.${format}`;
  }

  private saveReviewOutput(
    reviewPath: string | undefined, reviewed: ReviewedTarget[], repoInputs: string[], options?: IssueReviewOptions
  ): void {
    if (!reviewPath) this.saveReviewArtifact(reviewed, repoInputs, options);
    if (!options?.output) return;
    const format = this.resolveOutputFormat(options);
    const baseDir = this.resolveOutputBaseDir(!!options?.ticketKey, repoInputs);
    const outputPath = this.resolveOutputPath(options.output, baseDir);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, this.formatReviewOutput(reviewed, format));
    const msg = options?.silent ? outputPath : colors.green('\n✔ Review saved to: ' + outputPath + '\n');
    this.presenter.printValue(msg);
  }

  @Option({
    flags: '--comment',
    description: 'Post review as a comment on supported pull requests',
  })
  parseComment(): boolean {
    return true;
  }

  @Option({
    flags: '--comment-policy',
    description: 'Enable deterministic new-comment detection, overriding stages.review.commentPolicy config.',
  })
  parseCommentPolicy(): boolean {
    return true;
  }

  @Option({
    flags: '--criteria <path>',
    description: 'Path to a markdown file with additional review criteria to append to the defaults; a relative path resolves from the first --repos repository',
  })
  parseCriteria(val: string): string {
    return val;
  }

  @Option({
    flags: '--dry-run',
    description: 'Preview the review operation without making changes',
  })
  parseDryRun(): boolean {
    return true;
  }

  @Option({
    flags: '--figma [urls...]',
    description: 'Enable Figma design-conformance check; optionally pass Figma frame URLs to override the plan manifest. Requires `figma.token` in `wf.config`.',
  })
  parseFigma(val: string, prev: string[] = []): string[] {
    return val ? [...prev, val] : prev;
  }

  @Option({
    flags: '--force',
    description: 'Force recreate review artifacts, ignoring any cached files',
  })
  parseForce(): boolean {
    return true;
  }

  @Option({
    flags: '-f, --format <format>',
    description:
      'Output format for --output, --save and the cached ticket review artifact (json|md|yaml|yml) - '
      + 'default: stages.review.outputFormat, then md',
  })
  parseFormat(format: string): OutputFormat {
    const validFormats: OutputFormat[] = ['json', 'md', 'yaml', 'yml'];
    if (!validFormats.includes(format as OutputFormat)) {
      throw new ValidationError(`Invalid format: ${format}. Valid formats: ${validFormats.join(', ')}`);
    }
    return format as OutputFormat;
  }

  @Option({
    flags: '-o, --output <path>',
    description: 'Save review to file; a relative path resolves inside the anchor repo artifact directory',
  })
  parseOutput(val: string): string {
    return val;
  }

  @Option({
    flags: '--replace-criteria <path>',
    description: 'Path to a markdown file whose criteria replace the default review guidelines entirely; a relative path resolves from the first --repos repository',
  })
  parseReplaceCriteria(val: string): string {
    return val;
  }

  @Option({
    flags: '-r, --repos <repos...>',
    description:
      'Space-separated repositories. The first is the anchor: the repository being reviewed and where config loads from. Every later repository is read-only context the reviewer can search for callers and shared contracts; each must exist locally, and the review stage must run on the agent or cli backend (the standard backend ignores them with a warning). Review every repository with `wf issue -r a b`. Names resolve from cwd, a sibling directory, then $WF_REPOS_DIR (default: $HOME/Apps, Projects, apps, projects)',
    required: false,
  })
  parseRepos(val: string | string[], previous: string[] = []): string[] {
    return parseReposOption(val, previous);
  }

  @Option({
    flags: '--save [custom-plan-stem]',
    description:
      'Save the review to the anchor repo artifact directory (~/.wf/<repo>/) with a generated filename. '
      + 'A custom plan stem names it YYYY-MM-DD-<stem>-review.<format> instead of <timestamp>-local-review.<format>. '
      + 'Ticket and PR URL reviews are always cached there, so --save is a no-op for them',
  })
  parseSave(val?: string): boolean | string {
    return val ?? true;
  }

  @Option({
    flags: '--session-id <id>',
    description: 'Resume an AI provider session (e.g. Anthropic sess_*, Claude CLI, Codex CLI, or OpenAI agent response ID). '
      + 'For --sonar, also looked up as the originating wf session to recover its recorded source branch, '
      + 'ahead of the --ticket-key/plan-manifest/reflog/prompt chain.',
  })
  parseSessionId(val: string): string {
    return val;
  }

  @Option({
    flags: '-s, --silent',
    description: 'Suppress decorative output and interactive prompts. Emits only the review artifact path for piping',
  })
  parseSilent(): boolean {
    return true;
  }

  @Option({
    flags: '--skip-verification',
    description: 'Skip pre-review verification (lint, typecheck, test) in the target repository',
  })
  parseSkipVerification(): boolean {
    return true;
  }

  @Option({
    flags: '--sonar',
    description: 'Enable the SonarQube CLI scan, overriding stages.review.sonar config',
  })
  parseSonar(): boolean {
    return true;
  }

  @Option({
    flags: '--sonar-only',
    description: 'Run only the SonarQube CLI scan of the anchor (first -r) repository (implies --sonar) and exit; skips AI review, verification, Figma, comments, and chat. Findings print and exit 0; scan or setup failures exit 1.',
  })
  parseSonarOnly(): boolean {
    return true;
  }

  @Option({
    flags: '-k, --ticket-key <key>',
    description: 'Ticket key to review (e.g. PROJ-2971)',
  })
  parseTicketKey(val: string): string {
    return val;
  }

  @Option({
    flags: '-t, --tracker <tracker>',
    description:
      'Tracker (jira|github|bitbucket) used to resolve a ticket source; defaults to the configured primary tracker',
  })
  parseTracker(val: string): string {
    return val;
  }

  private validateReviewInputs(source: string | undefined, options?: IssueReviewOptions): void {
    if (source && options?.ticketKey) {
      throw new ValidationError('Provide either a PR URL or --ticket-key, not both');
    }
    if (source && fs.existsSync(source)) {
      throw new ValidationError(
        `Directory paths are not accepted as review sources. Use a PR URL or --ticket-key instead.`
      );
    }
    if (options?.sonarOnly) this.validateSonarOnlyInputs(source, options);
    if (options?.criteria && options?.replaceCriteria) {
      throw new ValidationError('Cannot use --criteria and --replace-criteria together. Use one or the other.');
    }
  }

  private validateSonarOnlyInputs(source: string | undefined, options: IssueReviewOptions): void {
    if (source) {
      throw new ValidationError('--sonar-only scans local repositories only; PR URLs are not supported');
    }
    const conflicts: string[] = [];
    if (options.comment) conflicts.push('--comment');
    if (options.figma !== undefined) conflicts.push('--figma');
    if (options.save) conflicts.push('--save');
    if (options.criteria) conflicts.push('--criteria');
    if (options.replaceCriteria) conflicts.push('--replace-criteria');
    if (options.commentPolicy) conflicts.push('--comment-policy');
    if (conflicts.length > 0) {
      throw new ValidationError('--sonar-only cannot be combined with ' + conflicts.join(', '));
    }
  }

  private resolveTicketAdapter(tracker?: string) {
    return tracker ? this.issueTrackerService.getAdapter(tracker) : this.issueTrackerService.getDefaultAdapter();
  }

  private resolveTrackerNameSafely(tracker?: string): string | undefined {
    try {
      return this.resolveTicketAdapter(tracker)?.getTrackerName();
    } catch {
      return undefined;
    }
  }

  private buildTicketContext(ticket: UniversalTicket): string {
    return `ticket ${ticket.key}: ${ticket.title}\n\n${ticket.description}`;
  }

  /**
   * Resolve the cache artifact path for a ticket review.
   * @param source Ticket key under review
   * @param repoInputs Raw `--repos` values
   * @param trackerName Tracker namespace for cache storage
   * @param format Review artifact output format
   * @returns Absolute review artifact path
   */
  private resolveTicketReviewArtifactPath(
    source: string, repoInputs: string[], trackerName: string, format: OutputFormat
  ): string {
    const repoBaseDir = this.resolveLocalRepoDirForReview(repoInputs) ?? process.cwd();
    const trackerDir = resolveArtifactDir(repoBaseDir, trackerName);
    const ticketPath = path.join(trackerDir, `${source}.md`);
    return deriveReviewArtifactPath(ticketPath, undefined, format);
  }

  private resolveOutputFormat(options?: IssueReviewOptions): OutputFormat {
    return options?.format
      ?? (this.configService.get<string>('stages.review.outputFormat') as OutputFormat | undefined)
      ?? 'md';
  }

  /**
   * Post the AI review as a pull request comment when the adapter supports it.
   * @param target Review target metadata
   * @param review The AI review result
   */
  private async postReviewComment(target: ReviewTarget, review: CodeReview): Promise<void> {
    const adapter = this.resolveCommentAdapter(target);
    if (!adapter) return;

    const ref = target.commentRef ?? target.title;
    try {
      await adapter.createComment(ref, this.formatReviewAsComment(review));
    } catch (error: any) {
      this.presenter.note('warning', '⚠ --comment skipped for ' + target.title + ': ' + error.message, 0);
      return;
    }
    await this.postInlineComments(adapter, ref, target.title, review);
  }

  private resolveCommentAdapter(target: ReviewTarget): any {
    const name = target.adapterName ?? this.resolveAdapterNameForPullRequestUrl(target.commentRef ?? '');
    if (!name) {
      this.presenter.note('warning', '⚠ --comment skipped for ' + target.title + ': no supported PR adapter was resolved', 0);
      return null;
    }
    try {
      const adapter = this.issueTrackerService.getAdapter(name);
      if (!adapter.createComment) {
        this.presenter.note('warning', '⚠ --comment skipped for ' + target.title + ': comment API is not supported by ' + name, 0);
        return null;
      }
      return adapter;
    } catch (error: any) {
      this.presenter.note('warning', '⚠ --comment skipped for ' + target.title + ': ' + error.message, 0);
      return null;
    }
  }

  private async postInlineComments(adapter: any, ref: string, title: string, review: CodeReview): Promise<void> {
    if (!adapter.createInlineComment) return;
    const issues = (review.issues ?? []).filter(
      (i: CodeIssue) => i.origin !== 'comment-policy'
        && (isBlockingIssue(i) || deriveRiskAdjustedSeverity(i) !== 'low')
        && i.file != null && i.line != null && i.line > 0
    );
    if (issues.length === 0) return;
    this.presenter.accent('💬 Posting ' + issues.length + ' inline comment(s) to ' + title + '...\n');
    for (const issue of issues) {
      try {
        await adapter.createInlineComment(ref, issue.file || '', issue.line || 0, issue.message);
      } catch (error: any) {
        this.presenter.note('warning', '⚠ Inline comment skipped (' + issue.file + ':' + issue.line + '): ' + error.message, 0);
      }
    }
  }

  /**
   * Format an AI review as a comment body for PR platforms.
   * @param review The AI review result
   * @returns Markdown string
   */
  private formatReviewAsComment(review: CodeReview): string {
    const presentation = buildCodeReviewPresentation(review);
    const verdict = (review.approved ? '✔ ' : '✗ ') + formatApprovalVerdict(review);
    const lines: string[] = [
      '## AI Code Review', '',
      '**Summary:** ' + review.summary, '',
      '### Issues', ...this.formatCommentIssueRows(presentation.issueRows), '',
      '### Call Stack', this.formatCallStackPlain(review), '',
      '### State Transition', this.formatStateTransitionPlain(review), '',
      ...this.formatUnmatchedSuggestions(presentation.unmatchedSuggestions),
      '**Approval Status:** ' + verdict,
    ];
    return lines.join('\n');
  }

  private formatCommentIssueRows(rows: ReturnType<typeof buildCodeReviewPresentation>['issueRows']): string[] {
    if (rows.length === 0) return ['- None'];
    const lines: string[] = [];
    for (const { issue, suggestion } of rows) {
      const lineRef = issue.line ? ':' + issue.line : '';
      const loc = issue.file ? ' (' + issue.file + lineRef + ')' : '';
      lines.push('- ' + formatIssueLabel(issue) + issue.message + loc);
      if (suggestion) lines.push('  Suggestion: ' + suggestion);
    }
    return lines;
  }

  private formatUnmatchedSuggestions(suggestions: string[]): string[] {
    if (suggestions.length === 0) return [];
    return ['### Suggestions', ...suggestions.map(s => '- ' + s), ''];
  }

  /**
   * Review current repository changes
   */
  private async reviewCurrentRepo(repoDir: string): Promise<string> {
    const isRepo = await this.gitService.isGitRepository(repoDir);
    if (!isRepo) {
      throw new GitError(`Not a git repository: ${repoDir}`);
    }

    let diff = await this.gitService.getDiff(true, repoDir);
    if (!diff || diff.trim().length === 0) {
      diff = await this.gitService.getDiff(false, repoDir);
      appendToLogFile('DEBUG', `commit-description.unstaged-diff repo=${repoDir} record-may-not-match-at-commit`, 'issue-review');
    }

    return diff;
  }

  private async reviewAnchorRepo(repoDir: string): Promise<string> {
    const diff = await this.reviewCurrentRepo(repoDir);
    return diff?.trim() ? diff : '';
  }

  /**
   * Review pull request from URL
   */
  private async reviewPullRequest(url: string): Promise<string> {
    const adapterName = this.resolveAdapterNameForPullRequestUrl(url);
    if (!adapterName) {
      throw new ValidationError('Unsupported PR URL. Only GitHub and BitBucket are supported.');
    }

    const adapter = this.issueTrackerService.getAdapter(adapterName);
    if (!adapter.getPullRequestDiff) {
      throw new ValidationError(`${adapterName} does not support retrieving PR diffs`);
    }
    return await adapter.getPullRequestDiff(url);
  }

  private buildRepoContext(repoDirs: string[], label: string): string {
    const repoDescriptions = repoDirs.map(repoDir => `${path.basename(repoDir)} (${repoDir})`).join(', ');
    return `${label}: ${repoDescriptions}`;
  }

  /**
   * Render a concise absolute repository scope for review headers.
   * @param repoDirs Resolved repository directories being reviewed
   * @returns Human-readable repository scope string
   */
  private formatRepoScope(repoDirs: string[]): string {
    return repoDirs.map(repoDir => path.resolve(repoDir)).join(', ');
  }

  /**
   * Discover all pull requests associated with a ticket across registered
   * adapters that have explicit credentials configured in wf.config.*.
   * @param ticketKey Ticket key to search for
   * @param repoInputs Raw repo arguments supplied on the command line
   * @returns Stable list of PR metadata objects
   */
  private async discoverTicketPullRequests(
    ticketKey: string, repoInputs: string[]
  ): Promise<PullRequestDiscoveryResult> {
    const adapters = [...this.issueTrackerService.getPullRequestDiscoveryAdapters().entries()]
      .sort(([a], [b]) => a.localeCompare(b));
    const repoHints = this.resolveTicketDiscoveryRepoHints(repoInputs);
    const discovered = new Map<string, DiscoveredPullRequestTarget>();
    let attemptedLookupCount = 0;
    const missingRepoScopeErrors: string[] = [];

    for (const repoHint of repoHints) {
      for (const [adapterName, adapter] of adapters) {
        const result = await this.probeAdapterForPrs(adapter, adapterName, ticketKey, repoHint, missingRepoScopeErrors);
        if (!result) continue;
        attemptedLookupCount += 1;
        this.registerDiscoveredPrs(result, adapterName, repoHint, discovered);
      }
    }
    return { pullRequests: this.sortDiscoveredPrs(discovered), attemptedLookupCount, missingRepoScopeErrors };
  }

  private async probeAdapterForPrs(
    adapter: any, adapterName: string, ticketKey: string,
    repoHint: string, missingRepoScopeErrors: string[]
  ): Promise<string[] | null> {
    const scope = repoHint ? ' (' + repoHint + ')' : '';
    if (!adapter.findPullRequestsByTicketKey) {
      return null;
    }
    try {
      return await retryOnTransient(
        () => adapter.findPullRequestsByTicketKey(ticketKey, repoHint),
        { onRetry: error => this.logTransientError(error, adapterName, scope) },
      );
    } catch (error: unknown) {
      this.handlePrDiscoveryError(error, adapterName, scope, missingRepoScopeErrors);
      return null;
    }
  }

  private logTransientError(error: any, adapterName: string, scope: string): void {
    const message = error instanceof Error ? error.message : String(error);
    this.presenter.printValue(colors.dim('⚠ Transient error for ' + adapterName + scope + ': ' + message + ' — retrying in 1s'));
  }

  private handlePrDiscoveryError(
    error: unknown, adapterName: string, scope: string, missingRepoScopeErrors: string[]
  ): void {
    if (this.isMissingPullRequestRepoScopeError(error)) missingRepoScopeErrors.push((error as Error).message);
    const message = error instanceof Error ? error.message : String(error);
    this.presenter.note('warning', '⚠ PR discovery skipped for ' + adapterName + scope + ': ' + message, 0);
  }

  private registerDiscoveredPrs(
    urls: string[], adapterName: string, repoHint: string,
    discovered: Map<string, DiscoveredPullRequestTarget>
  ): void {
    const repoDir = repoHint ? (resolveExistingRepoDir(repoHint, process.cwd()) ?? undefined) : undefined;
    for (const url of urls) {
      const key = adapterName + ':' + url;
      if (discovered.has(key)) continue;
      discovered.set(key, {
        adapterName, commentRef: url,
        title: this.formatPullRequestTitle(url), context: 'pull request: ' + url, repoDir,
      });
    }
  }

  private sortDiscoveredPrs(discovered: Map<string, DiscoveredPullRequestTarget>): DiscoveredPullRequestTarget[] {
    return [...discovered.values()].sort((a, b) => {
      const byAdapter = a.adapterName.localeCompare(b.adapterName);
      if (byAdapter !== 0) return byAdapter;
      const byNumber = this.extractPullRequestNumber(a.commentRef) - this.extractPullRequestNumber(b.commentRef);
      if (byNumber !== 0) return byNumber;
      return a.commentRef.localeCompare(b.commentRef);
    });
  }

  /**
   * Resolve ticket PR discovery hints.
   * Uses explicit --repos values when supplied; otherwise infers the current
   * repository name from cwd to avoid adapter calls with an undefined repo.
   * @param repoInputs Raw --repos values
   * @returns Stable repo hints for adapter discovery
   */
  private resolveTicketDiscoveryRepoHints(repoInputs: string[]): string[] {
    if (repoInputs.length > 0) {
      return repoInputs.map(repo => this.normalizeRepoHint(repo));
    }

    const fallbackRepo = this.inferCurrentRepositoryName();
    return fallbackRepo ? [fallbackRepo] : [];
  }

  /**
   * Infer the current repository name from the working directory.
   * @returns Basename of cwd, or null when unavailable
   */
  private inferCurrentRepositoryName(): string | null {
    const repoName = path.basename(process.cwd()).trim();
    return repoName.length > 0 ? repoName : null;
  }

  /**
   * Resolve a local repository directory for remote PR review context.
   * Prefers explicit --repos values and falls back to the current directory
   * only when no repo input is available.
   * @param repoInputs Raw --repos values
   * @returns Existing local repo directory or undefined
   */
  private resolveLocalRepoDirForReview(repoInputs: string[]): string | undefined {
    if (repoInputs.length > 0) {
      return resolveExistingRepoDir(repoInputs[0], process.cwd()) ?? undefined;
    }

    return process.cwd();
  }

  /**
   * Detect repo-scope precondition errors from PR discovery adapters.
   * @param error Unknown adapter failure
   * @returns True when the adapter needs an explicit repository or default repo
   */
  private isMissingPullRequestRepoScopeError(error: unknown): boolean {
    let message = '';
    if (error instanceof Error) message = error.message;
    if (typeof error === 'string') message = error;

    return [
      'No BitBucket repository specified.',
      'No GitHub repository specified and no default repository configured.',
    ].some(pattern => message.includes(pattern));
  }

  /**
   * Ask the user how ticket review should proceed when no pull request is found
   * and local fallback is still valid for the selected repositories.
   * Falls back to returning without review when the session is non-interactive.
   * @returns The selected fallback action
   */
  private async promptTicketFallbackAction(): Promise<'local' | 'return'> {
    if (!this.isInteractiveSession()) {
      this.presenter.note('warning', '⚠ Non-interactive session; returning without local review', 0);
      return 'return';
    }

    return this.promptService.select<'local' | 'return'>({
      message: 'No pull request was found. What would you like to do?',
      choices: [
        { name: 'Review local changes', value: 'local' },
        { name: 'Return without reviewing', value: 'return' },
      ],
    });
  }

  /**
   * Determine whether the current process can prompt the user interactively.
   * @returns True when stdin and stdout are attached to a TTY
   */
  private isInteractiveSession(): boolean {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY);
  }

  /**
   * Launch an interactive follow-up chat about the review output.
   * @param options - Review, review context, repo dir, conversation key, artifact dir and optional provider session ID
   */
  private async startInteractiveChat(options: ReviewChatOptions): Promise<void> {
    const { review, reviewContext, repoDir, conversationKey, artifactDir, resumeProviderSessionId } = options;
    const context = this.buildChatConversationContext(options);
    const conversation = await this.conversationService.loadConversation(
      conversationKey, repoDir, undefined, artifactDir
    ) ?? await this.conversationService.createConversation(conversationKey, context);
    await this.conversationService.startChatSession(conversation.conversationId, {
      systemPrompt: this.buildChatSystemPrompt(review, reviewContext),
      maxTurns: 20, exitCommands: ['exit', 'quit', 'continue'],
      stage: 'review', repoDir,
      resumeProviderSessionId,
    });
  }

  private buildChatConversationContext(options: ReviewChatOptions): ConversationContext {
    const { review, reviewContext, repoDir, conversationKey, artifactDir } = options;
    return {
      ticketKey: conversationKey, stage: 'review', stageOutput: review, repoDir, artifactDir,
      workflowState: { ticketContent: reviewContext, review },
    };
  }

  /**
   * Build a system prompt scoped to the review output for the interactive chat.
   * @param review - The code review result
   * @param reviewContext - Context string describing what was reviewed
   * @returns System prompt string
   */
  private buildChatSystemPrompt(review: CodeReview, reviewContext: string): string {
    const verdict = formatApprovalVerdict(review);
    return [
      'You are a code reviewer discussing your findings on the changes described below.',
      '', 'Review Context:', reviewContext,
      '', 'Review Verdict: ' + verdict,
      '', 'Summary:', review.summary,
      '', 'Issues Found:', this.formatChatIssueLines(review.issues),
      '', 'Suggestions:', this.formatChatSuggestionLines(review.suggestions),
      '', 'Answer questions about the review, explain why specific issues were raised, suggest concrete fixes,',
      'or help the developer decide which items to address first. Reference file paths and line numbers when relevant.',
      '', patternGroundingRule,
    ].join('\n');
  }

  private formatChatIssueLines(issues: CodeIssue[]): string {
    const filtered = issues.filter(i => i.origin !== 'comment-policy');
    if (filtered.length === 0) return '  No issues found';
    return filtered.map(i => {
      const lineRef = i.line ? ':' + i.line : '';
      const loc = i.file ? ' (' + i.file + lineRef + ')' : '';
      return '  ' + formatIssueLabel(i) + i.message + loc;
    }).join('\n');
  }

  private formatChatSuggestionLines(suggestions: string[]): string {
    if (suggestions.length === 0) return '  No suggestions';
    return suggestions.map(s => '  - ' + s).join('\n');
  }

  /**
   * Normalize a repo hint so PR discovery can reuse local repo names.
   * @param repo Raw repo argument
   * @returns PR lookup hint
   */
  private normalizeRepoHint(repo: string): string {
    if (path.isAbsolute(repo) || repo.includes(path.sep) || repo.startsWith('.')) {
      return path.basename(repo);
    }

    return repo;
  }

  /**
   * Resolve repository directories for local review operations.
   * @param repoInputs Raw `--repos` values
   * @returns Existing repo directories or cwd fallback when no repo was supplied
   */
  private resolveLocalReviewRepoDirs(repoInputs: string[]): string[] {
    return repoInputs.length ? repoInputs.map(repo => resolveRepoBasePath(repo)) : [process.cwd()];
  }

  /**
   * Find repo inputs that do not resolve to a real local path.
   * @param repoInputs Raw `--repos` values
   * @returns Repo inputs that would fall back to cwd
   */
  private findUnresolvedLocalRepoInputs(repoInputs: string[]): string[] {
    return repoInputs.filter(repo => !this.canResolveRepoLocally(repo));
  }

  /**
   * Resolve the base directory used for relative output paths.
   * Ticket review prefers an existing local repo when one is available, but
   * falls back silently to cwd for remote-only review flows.
   * @param isTicketKeyMode Whether the review targets a ticket key
   * @param repoInputs Raw `--repos` values
   * @returns Base directory for relative output files
   */
  private resolveOutputBaseDir(isTicketKeyMode: boolean, repoInputs: string[]): string {
    if (isTicketKeyMode) {
      const firstLocalRepoDir = repoInputs
        .map(repo => resolveExistingRepoDir(repo, process.cwd()))
        .find(repoDir => repoDir != null);
      return firstLocalRepoDir ?? process.cwd();
    }

    const repoDirs = this.resolveLocalReviewRepoDirs(repoInputs);
    return repoDirs[0] ?? process.cwd();
  }

  /**
   * Determine whether a repo input maps to an existing local directory.
   * Mirrors resolveRepoBasePath lookup without accepting cwd fallback.
   * @param repo Repository name or path
   * @returns True when the repo resolves locally
   */
  private canResolveRepoLocally(repo: string): boolean {
    return resolveExistingRepoDir(repo, process.cwd()) != null;
  }

  /**
   * Resolve the adapter name for a pull request URL.
   * @param url Pull request URL
   * @returns Adapter name or undefined when unsupported
   */
  private resolveAdapterNameForPullRequestUrl(url: string): string | undefined {
    if (isGitHubHost(url, this.configService.get<string>('github.baseUrl'))) {
      return 'github';
    }

    if (url.includes('bitbucket.org')) {
      return 'bitbucket';
    }

    return undefined;
  }

  /**
   * Format a pull request title for grouped output.
   * @param url Pull request URL
   * @returns Human-friendly title string
   */
  private formatPullRequestTitle(url: string): string {
    const adapterName = this.resolveAdapterNameForPullRequestUrl(url);
    const pullRequestNumber = this.extractPullRequestNumber(url);

    if (adapterName === 'github') {
      return `GitHub PR #${pullRequestNumber}`;
    }

    if (adapterName === 'bitbucket') {
      return `Bitbucket PR #${pullRequestNumber}`;
    }

    return `Pull Request: ${url}`;
  }

  /**
   * Extract a numeric pull request identifier from a PR URL.
   * @param url Pull request URL
   * @returns Pull request number or Number.MAX_SAFE_INTEGER if unavailable
   */
  private extractPullRequestNumber(url: string): number {
    const match = new RegExp(/\/pull\/(\d+)|\/pull-requests\/(\d+)/).exec(url);
    const value = match?.[1] ?? match?.[2];
    return value ? Number.parseInt(value, 10) : Number.MAX_SAFE_INTEGER;
  }

  /**
   * Check if string is a URL
   */
  private isUrl(str: string): boolean {
    return str.startsWith('http://') || str.startsWith('https://');
  }

  /**
   * Estimate the number of API calls for a dry-run review preview.
   */
  private estimateDryRunApiCalls(isTicketKeyMode: boolean, isPrUrl: boolean, willPostComment: boolean): number {
    let count = 1;
    if (isTicketKeyMode || isPrUrl) count = 2;
    if (willPostComment) count++;
    return count;
  }

  /**
   * Format the call stack as plain text for markdown artifacts.
   * @param review The AI review result
   * @returns Plain-text tree-like block
   */
  private formatCallStackPlain(review: CodeReview): string {
    const lines = [...this.reviewPresenter.formatTraceSectionNotes(review, false, 'call stack')];
    const callStack = formatReviewCallStack(review.callStack);

    if (!callStack.length) {
      lines.push('  (no structured call stack was returned)');
      return lines.join('\n');
    }

    lines.push(...callStack.map(line => `  ${line}`));

    return lines.join('\n');
  }

  /**
   * Format the state transition as plain text for markdown artifacts.
   * @param review The AI review result
   * @returns Plain-text trace block
   */
  private formatStateTransitionPlain(review: CodeReview): string {
    const lines = [...this.reviewPresenter.formatTraceSectionNotes(review, false, 'state transition')];
    const stateTransition = formatReviewStateTransition(review.stateTransition);

    if (!stateTransition.length) {
      lines.push('  (no structured state transition was returned)');
      return lines.join('\n');
    }

    lines.push(...stateTransition.map(line => `  ${line}`));
    return lines.join('\n');
  }

  /**
   * Display review results
   * @param review The AI review result
   * @param heading Optional heading to print before the review
   */
  private displayReview(review: CodeReview, heading?: string): void {
    if (heading) this.presenter.accent(colors.bold('\n' + heading + '\n'));
    this.reviewPresenter.displayReview(review);
  }

  /**
   * Format review as text for file output
   */
  private formatReviewAsText(reviewedTargets: ReviewedTarget[]): string {
    let text = `Code Review Report\n`;
    text += `Context: ${reviewedTargets.map(target => target.title).join(', ')}\n`;
    text += `Generated: ${new Date().toISOString()}\n`;
    text += `\n${'='.repeat(70)}\n\n`;

    for (const [index, target] of reviewedTargets.entries()) {
      if (index > 0) {
        text += `\n${'='.repeat(70)}\n\n`;
      }

      text += `TARGET: ${target.title}\n`;
      text += `Context: ${target.context}\n\n`;
      text += this.formatVerificationText(target.verification ?? {
        status: 'not-run', source: 'none', checks: [], reason: 'Verification result was unavailable.',
      });
      text += this.formatReviewBlockText(target.review);
    }

    return text;
  }

  /**
   * Format review output in the requested serialization format.
   *
   * @param reviewedTargets Reviewed targets with analysis payloads
   * @param format Requested output format
   * @returns Serialized review output
   */
  private formatReviewOutput(reviewedTargets: ReviewedTarget[], format: OutputFormat): string {
    if (format === 'json') {
      return JSON.stringify(reviewedTargets, null, 2);
    }

    if (format === 'yaml' || format === 'yml') {
      return YAML.stringify(reviewedTargets);
    }

    return this.formatReviewAsText(reviewedTargets);
  }

  /**
   * Format a single review result as text.
   * @param review The AI review result
   * @returns Review block text
   */
  private formatReviewBlockText(review: CodeReview): string {
    const presentation = buildCodeReviewPresentation(review);
    const verdict = formatApprovalVerdict(review);
    return [
      'SUMMARY:\n' + review.summary, '',
      this.formatBlockIssues(presentation.issueRows),
      'CALL STACK:\n' + this.formatCallStackPlain(review), '',
      'STATE TRANSITION:\n' + this.formatStateTransitionPlain(review), '',
      this.formatBlockSuggestions(presentation.unmatchedSuggestions, presentation.issueRows.length),
      'APPROVAL STATUS: ' + verdict,
    ].filter(Boolean).join('\n') + '\n';
  }

  private formatVerificationText(verification: ReviewVerification): string {
    const lines = ['## Verification', `Status: ${verification.status}`, `Source: ${verification.source}`];
    if (verification.repositoryHead) lines.push(`Repository HEAD: ${verification.repositoryHead}`);
    if (verification.packageManager) lines.push(`Package manager: ${verification.packageManager}`);
    if (verification.dependencyInstall) lines.push(this.formatVerificationCommand('Dependency install', verification.dependencyInstall));
    for (const check of verification.checks) lines.push(this.formatVerificationCommand('Check', check));
    if (verification.reason) lines.push(`Reason: ${verification.reason}`);
    return lines.join('\n') + '\n\n';
  }

  private formatVerificationCommand(label: string, result: VerificationCommandResult): string {
    const details = [`${label}: ${result.command} (${result.status}, ${result.durationMs}ms)`];
    if (result.exitCode !== undefined) details.push(`exit ${result.exitCode}`);
    if (result.signal) details.push(`signal ${result.signal}`);
    if (result.reason) details.push(result.reason);
    if (result.output) details.push(result.output);
    return details.join('; ');
  }

  private formatBlockIssues(rows: ReturnType<typeof buildCodeReviewPresentation>['issueRows']): string {
    if (rows.length === 0) return 'ISSUES: None\n';
    const lines = ['ISSUES FOUND (' + rows.length + '):'];
    for (const [i, { issue, suggestion }] of rows.entries()) {
      const lineRef = issue.line ? ':' + issue.line : '';
      lines.push('', (i + 1) + '. ' + formatIssueLabel(issue) + issue.message);
      if (issue.file) lines.push('   File: ' + issue.file + lineRef);
      if (issue.evidence?.length) lines.push('   Evidence: ' + issue.evidence.map(formatEvidenceCitation).join('; '));
      if (suggestion) lines.push('   Suggestion: ' + suggestion);
    }
    return lines.join('\n') + '\n';
  }

  private formatBlockSuggestions(suggestions: string[], issueCount: number): string {
    if (suggestions.length === 0) return issueCount === 0 ? 'SUGGESTIONS: None\n' : '';
    const items = suggestions.map((s, i) => (i + 1) + '. ' + s).join('\n');
    return 'SUGGESTIONS (' + suggestions.length + '):\n' + items + '\n';
  }

  /**
   * Resolve the review output path.
   *
   * Relative outputs are treated as repo-scoped custom artifacts under
   * `~/.wf/<repo>/`, while absolute paths are returned verbatim.
   *
   * @param output - Raw `--output` CLI value
   * @param baseDir - Repo-aware base directory
   * @returns Absolute output path
   */
  private resolveOutputPath(output: string, baseDir: string): string {
    if (path.isAbsolute(output)) {
      return output;
    }

    return path.join(resolveCustomArtifactDir(baseDir), output);
  }
}
