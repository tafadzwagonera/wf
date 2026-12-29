import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type { CodeReview } from '../common/types/review.schema';
import type { RiskTier } from '../common/types/risk.schema';
import {
  AiService,
  requireAiResponseContent,
} from '../integrations/ai/ai.service';
import { patternGroundingRule } from '../integrations/ai/prompt-fragments';
import { formatReviewCallStack, formatReviewStateTransition } from '../integrations/ai/review-trace';
import { ReviewArtifact, TicketArtifact } from '../agents/interfaces';
import { StageAgentService, buildSanitisedJsonSchema } from '../integrations/ai/stage-agent.service';
import { buildCodeReviewPresentation } from './code-review-post-processing';
import { formatApprovalVerdict } from '../common/presentation/approval-verdict';
import { deriveApproval } from './derive-approval';
import { ModelApprovalService } from './model-approval.service';
import { detectRepoConventions } from '../common/utils/detect-repo-conventions';
import { hasUiEnvironment } from '../common/utils/has-ui-environment';
import { listDeletedDiffFiles } from '../common/utils/commit-diff-stat';
import { verifyReviewEvidence } from '../common/utils/verify-review-evidence';
import type { ReadFileLines } from '../common/utils/verify-review-evidence';
import { batchSummarySchema } from '../common/types/batch-summary.schema';
import { formatEvidenceCitation, formatIssueFileLocation } from '../common/types/review.schema';
import { formatIssueLabel } from '../common/utils/risk-adjusted-severity';
import {
  splitDiffByFile,
  summariseDiff,
  summariseDiffBatched,
  MAX_REVIEW_DIFF_LENGTH,
  BatchSummariseFn,
  SummariseDiffOptions,
  DiffSegment,
} from './summarise-diff';
import { resolveDefaultStageBackend } from '../config/stage-backend-defaults';
import { resolveDelegationMode, type DelegationMode } from '../common/types/investigation.types';
import type { WfBackendMode } from '../common/types/config.schema';
import {
  InvestigationService,
  MAX_SYNTHESIS_ATTEMPTS,
  renderReportsSection,
  reviewProfile,
  synthesizeWithBacking,
  type InvestigationRun,
} from '../investigation';
import { deriveReviewArtifactPath } from '../common/utils/plan-artifact';
import { ProviderSessionIdCallback, StageProgressCallback } from '../common/types/agent.schema';
import { isAiProviderErrorLike } from '../common/utils/errors';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { findMissingReviewEvidenceDelegation, requiredReviewDispatches } from '../plan/risk-evidence-delegation';
import { buildMultiRepoFileReader, buildRepoFileReader } from '../common/utils/build-repo-file-reader';
import type { UiDesignScreenshot } from '../common/types/ui-design-screenshot';

export const REVIEW_OUTSTANDING_SUBAGENTS_RULE_ID = 'review-outstanding-subagents';

const buildOutstandingSubAgentsGuideline = (outstanding: number): string =>
  `[${REVIEW_OUTSTANDING_SUBAGENTS_RULE_ID}] ${outstanding} outstanding sub-agent result(s) were not awaited`;

const batchSummarisationSystemPrompt
  = "Summarize each file's diff from the user message as concise Markdown bullets. "
    + 'When a structured output schema is enforced, return JSON matching it with one summaries entry per file, using each file path exactly as given. '
    + 'Otherwise precede each file\'s summary with a line containing exactly `=== FILE: <path> ===`. '
    + 'Summarise every file. Output nothing else and perform no other task.';

const batchSummarisationUserInstruction = `Summarise the diff for each file below as concise Markdown bullets, in the
  output format from your instructions. Cover every file listed, so none is missing from the result. Summarise only,
  because the review runs in a later step: do not review, plan or investigate.`;

const batchSummaryJsonSchema = buildSanitisedJsonSchema(z.toJSONSchema(batchSummarySchema));

const defaultReviewGuidelines = [
  `Accessibility: Flag changed interactive elements that lose role, label, focus state or keyboard/screen-reader use
  (aria-hidden on focusable elements, missing alt text, removed native affordances), and contrast or motion-reduction
  regressions, so keyboard and screen-reader users can still operate the page.`,
  `Boundaries: Flag logic placed outside the module that owns its domain concept, so each change has one home. Flag a
  new cross-module import unless the module already exposes it or a framework named in the repository conventions
  requires it.`,
  `Clarity: Flag a changed line that a reader holding only the diff cannot explain, so the code stands without its
  author. Flag a name narrower than its call sites, such as a page-scoped component used on two pages. Pattern
  grounding does not gate narrow names.`,
  `Comments: Flag every newly added comment as a [warning], so a human approves each one. JSDoc is exempt when it
  states a unit, call order, hidden side effect or the reason for a cap, limit or threshold value. Preexisting
  comments may stay. Flag a new cap, limit or threshold constant that has no such JSDoc as a [warning].`,
  `Contracts & ripple effects: Flag a changed signature, return type, event payload or public API that breaks a caller
  or test, so consumers do not fail silently. Name the broken caller. Flag a behaviour change only when a named
  consumer depends on the old behaviour.`,
  `Documentation: Flag changed public APIs, config options or behaviour whose docs, specs, JSDoc or comments now
  contradict the code, so readers are not misled by stale docs.`,
  `Failure handling: Flag a new catch or fallback that hides a failure, so failures stay visible. Accept it when it
  adds context, retries, or recovers and logs the error.`,
  `Pattern grounding: ${patternGroundingRule}`,
  `Scope & necessity: Flag code, parameters and abstractions that nothing in the diff calls, so the change stays small
  and easy to delete. Flag a change unrelated to the stated ticket, unless the change needs it to work.`,
  `Security: Flag committed secrets; unvalidated external input; string-concatenated queries; secrets or PII in logs;
  over-broad credentials or IAM roles; missing auth/authz guards; unsafe deserialization; network services lacking
  HTTPS or security headers, so the change does not open an exploitable gap.`,
  `Testing: Require a test for each new code path, edge case and failure, so regressions get caught. Flag an assertion
  that restates current output instead of a requirement, and a test that still passes when the behaviour is broken.
  Skip tests for type-only and config-only changes.`,
];

const formatContextReposSection = (contextDirs: string[]): string =>
  '## Related repositories\n'
  + 'Read-only repositories granted alongside the reviewed repository. Search them for callers, consumers and '
  + 'shared contracts affected by this change, and cite their code as <repo>/<path>.\n'
  + contextDirs.map(dir => `- ${path.basename(dir)}: ${dir}`).join('\n');

type AgentReviewOpts = Parameters<StageAgentService['reviewCode']>[6];
type AgentReviewResult = Awaited<ReturnType<StageAgentService['reviewCode']>>;

const toAgentReviewOpts = (options: ReviewDiffOptions): AgentReviewOpts => ({
  forkSession: options.forkSession, figmaContextSection: options.figmaContextSection,
  screenshots: options.screenshots, onProviderSessionId: options.onProviderSessionId,
  contextRepoDirs: options.contextRepoDirs,
  delegation: options.delegation, investigationReports: options.investigationReports,
});

interface ReviewDiffOptions {
  additionalContextSections?: string[];
  context: string;
  extraCriteria?: string[];
  replaceCriteria?: boolean;
  repoDir?: string;
  contextRepoDirs?: string[];
  priorStageSummary?: string;
  resumeProviderSessionId?: string;
  forkSession?: boolean;
  onProgress?: StageProgressCallback;
  onProviderSessionId?: ProviderSessionIdCallback;
  figmaContextSection?: string;
  screenshots?: UiDesignScreenshot[];
  commentPolicyEnabled?: boolean;
  delegation?: DelegationMode;
  investigationReports?: string;
}

const toBackableFindings = (result: AgentReviewResult) =>
  result.review.issues.map(issue => ({ description: issue.message, evidence: issue.evidence }));

type BackedReviewParams = {
  diff: string; guidelines: string[]; options: ReviewDiffOptions; investigation: InvestigationRun; repoDir: string;
};

type BackedAttemptParams = {
  diff: string; guidelines: string[]; codeOptions: ReviewDiffOptions; feedback: string[];
  previous?: AgentReviewResult;
};

type DiffSummaryOptions = Pick<ReviewDiffOptions, 'repoDir' | 'onProgress'>;

@Injectable()
export class ReviewStageService {
  constructor(
    private readonly aiService: AiService,
    private readonly configService: ConfigService,
    private readonly stageAgentService: StageAgentService,
    private readonly modelApprovalService: ModelApprovalService,
    private readonly investigationService: InvestigationService,
  ) {}

  async reviewDiff(
    diff: string, options: ReviewDiffOptions
  ): Promise<{ review: CodeReview; sessionId?: string; modelUsed?: string }> {
    const reviewOptions = this.withContextRepos(options);
    const guidelines = this.buildReviewGuidelines(reviewOptions);
    const processedDiff = await this.summariseOversizedDiff(diff, options);
    return this.executeReview(processedDiff, guidelines, reviewOptions);
  }

  async summariseOversizedDiff(diff: string, options: DiffSummaryOptions): Promise<string> {
    const threshold = this.resolveReviewDiffThreshold();
    const processedDiff = await this.summariseReviewDiff(splitDiffByFile(diff), threshold, options);
    this.signalOversizedSummarisedDiff(processedDiff, options.onProgress, threshold);
    return processedDiff;
  }

  private withContextRepos(options: ReviewDiffOptions): ReviewDiffOptions {
    const contextDirs = options.contextRepoDirs ?? [];
    if (contextDirs.length === 0) return options;
    if (!this.stageAgentService.isEnabledForStage('review')) return this.ignoreContextRepos(options, contextDirs);
    const section = formatContextReposSection(contextDirs);
    return { ...options, additionalContextSections: [...(options.additionalContextSections ?? []), section] };
  }

  private ignoreContextRepos(options: ReviewDiffOptions, contextDirs: string[]): ReviewDiffOptions {
    const names = contextDirs.map(dir => path.basename(dir)).join(', ');
    const message = `Review stage is not agent-backed; ignoring context repositories: ${names}. `
      + 'Set stages.review.backend to agent or cli so the reviewer can read them.';
    appendToLogFile('WARN', message, 'review-stage');
    options.onProgress?.(message);
    return { ...options, contextRepoDirs: [] };
  }

  private async summariseReviewDiff(
    segments: DiffSegment[],
    threshold: number,
    options: DiffSummaryOptions
  ): Promise<string> {
    const onError: SummariseDiffOptions['onError'] = failure =>
      this.handleSummariseFailure(failure, options.onProgress);
    if (this.shouldUseCliSummarisation()) {
      return summariseDiffBatched(segments, threshold, this.createBatchSummariseCallback(options), { onError });
    }
    return summariseDiff(segments, threshold, this.createSummariseCallback(options), { onError });
  }

  private createBatchSummariseCallback(options: DiffSummaryOptions): BatchSummariseFn {
    return async (segments: DiffSegment[]) => {
      const files = segments.map(s => s.file).join(', ');
      options.onProgress?.(`Summarising changes in ${segments.length} file(s): ${files}...`);
      const prompt = this.buildBatchSummarisationPrompt(segments);
      const content = await this.runCliSummarisation(
        prompt, options.repoDir, batchSummarisationSystemPrompt, batchSummaryJsonSchema, {
          label: 'batch summary',
          parse: value => batchSummarySchema.parse(value),
        },
      );
      return this.parseBatchSummaryResponse(content);
    };
  }

  private buildBatchSummarisationPrompt(segments: DiffSegment[]): string {
    const body = segments.map(s => `File: ${s.file}\n\`\`\`diff\n${s.patch}\n\`\`\``).join('\n\n');
    return `${batchSummarisationUserInstruction}\n\n${body}`;
  }

  private parseBatchSummaryResponse(content: string): Map<string, string> {
    const structured = this.parseStructuredBatchSummary(content);
    if (structured !== undefined) return structured;
    const result = new Map<string, string>();
    const parts = content.split(/^===\s*FILE:\s*(.+?)\s*===\s*$/m);
    for (let i = 1; i < parts.length; i += 2) {
      const file = path.normalize(parts[i].trim());
      const body = parts[i + 1]?.trim() ?? '';
      if (file && body) result.set(file, body);
    }
    if (result.size === 0) this.logBatchSummaryParseMiss(content);
    return result;
  }

  private parseStructuredBatchSummary(content: string): Map<string, string> | undefined {
    const validated = batchSummarySchema.safeParse(this.tryParseJson(content));
    if (!validated.success) return undefined;
    return new Map(validated.data.summaries.map(s => [path.normalize(s.file.trim()), s.summary]));
  }

  private tryParseJson(content: string): unknown {
    try {
      return JSON.parse(content);
    } catch {
      return undefined;
    }
  }

  private logBatchSummaryParseMiss(content: string): void {
    appendToLogFile('DEBUG', `review-stage.batch_summary_parse_miss contentChars=${content.length}`, 'review-stage');
    appendToLogFile('DEBUG', `head=${content.slice(0, 2048)}`, 'review-stage');
  }

  private buildReviewGuidelines(options: ReviewDiffOptions): string[] {
    const contextSections = [options.context, ...(options.additionalContextSections ?? [])].filter(Boolean);
    if (options.replaceCriteria) {
      return [...contextSections, ...(options.extraCriteria ?? [])];
    }
    return [
      ...this.selectDefaultGuidelines(options),
      `Relevancy: Does the feature or fix work? (This is very important — context: ${contextSections.join('\n\n')})`,
      ...(options.extraCriteria ?? []),
    ];
  }

  private selectDefaultGuidelines(options: ReviewDiffOptions): string[] {
    const hasUiEnvironment = this.hasUiEnvironment(options.repoDir);
    return defaultReviewGuidelines.filter(g =>
      !(options.commentPolicyEnabled && g.startsWith('Comments:'))
      && (hasUiEnvironment || !g.startsWith('Accessibility:'))
    );
  }

  private hasUiEnvironment(repoDir: string | undefined): boolean {
    if (!repoDir) return false;
    return hasUiEnvironment(detectRepoConventions(repoDir));
  }

  private createSummariseCallback(
    options: DiffSummaryOptions
  ): (patch: string, file: string) => Promise<string> {
    return async (patch: string, file: string) => {
      options.onProgress?.(`Summarising changes in ${file}...`);
      const prompt = this.buildSummarisationPrompt(file, patch);
      return this.executeSummarisePrompt(prompt, options);
    };
  }

  private async executeSummarisePrompt(prompt: string, options: DiffSummaryOptions): Promise<string> {
    if (this.shouldUseCliSummarisation()) {
      return this.runCliSummarisation(
        prompt,
        options.repoDir,
        'Summarize diffs as concise Markdown bullets. Do not return JSON or commentary.'
      );
    }
    const response = await this.aiService.execute({
      prompt,
      maxTokens: 2048,
      stage: 'review',
    });
    return requireAiResponseContent(response, 'AI provider returned an empty review summary response');
  }

  private shouldUseCliSummarisation(): boolean {
    const backend = this.configService.get<string>('stages.review.backend', resolveDefaultStageBackend('review'));
    return backend !== 'standard' && this.stageAgentService.isEnabledForStage('review');
  }

  private async runCliSummarisation(
    prompt: string,
    repoDir: string | undefined,
    systemPrompt: string, jsonSchema?: string,
    responseValidator?: { label: string; parse: (value: unknown) => unknown }
  ): Promise<string> {
    const result = await this.stageAgentService.chatTurn({
      stage: 'review',
      userMessage: prompt,
      systemPrompt, repoDir, jsonSchema, responseValidator,
    });
    return result.content.trim();
  }

  private buildSummarisationPrompt(file: string, patch: string): string {
    return `Summarise the following diff for ${file} into concise bullet points. `
      + `Preserve technical precision — identifiers, types, and values matter as much as narrative. `
      + `Cover changed functions, import changes, signature modifications, and behavioural shifts. `
      + `${patternGroundingRule} `
      + `Return a Markdown bullet list (- item) and nothing else.\n\n`
      + `\`\`\`diff\n${patch}\n\`\`\``;
  }

  private async executeReview(
    diff: string,
    guidelines: string[],
    options: ReviewDiffOptions
  ): Promise<{ review: CodeReview; sessionId?: string; modelUsed?: string }> {
    const { review, sessionId, modelUsed } = await this.performReview(diff, guidelines, options);
    const verifiedReview = this.verifyIssueEvidence(review, diff, options);
    const decidedReview = await this.applyModelApproval(verifiedReview, diff, options);
    return { review: this.ensureExecutionModeSet(decidedReview), sessionId, modelUsed };
  }

  private async applyModelApproval(review: CodeReview, diff: string, options: ReviewDiffOptions): Promise<CodeReview> {
    if (!this.modelApprovalService.isConfigured()) return review;
    const { approved, approvalReason } = await this.modelApprovalService.decide({
      issues: review.issues, diff, repoDir: options.repoDir,
    });
    return {
      ...review,
      modelApproved: approved,
      approvalReason,
      approved: deriveApproval(review.issues, approved),
    };
  }

  private verifyIssueEvidence(review: CodeReview, diff: string, options: ReviewDiffOptions): CodeReview {
    const { repoDir, contextRepoDirs = [] } = options;
    const readFileLines = repoDir ? this.buildEvidenceReader(repoDir, contextRepoDirs) : () => undefined;
    const verified = verifyReviewEvidence(review, readFileLines, listDeletedDiffFiles(diff));
    if (verified.droppedCount > 0) {
      appendToLogFile(
        'WARN',
        `review-stage.evidence_dropped count=${verified.droppedCount} repoDir=${repoDir} contextRepos=${contextRepoDirs.length}`,
        'review-stage',
      );
    }
    return this.enforceEvidence(verified.review, verified.unverifiedIssueIndexes, verified.evidenceDemotions, repoDir);
  }

  private buildEvidenceReader(repoDir: string, contextRepoDirs: string[]): ReadFileLines {
    return contextRepoDirs.length > 0
      ? buildMultiRepoFileReader({ anchorDir: repoDir, contextDirs: contextRepoDirs })
      : buildRepoFileReader(repoDir);
  }

  private enforceEvidence(
    review: CodeReview,
    unverifiedIssueIndexes: number[],
    evidenceDemotions: Array<{ index: number; demoteTo: RiskTier }>,
    repoDir: string | undefined,
  ): CodeReview {
    if (!repoDir) return this.logEnforcementSkipped(review, unverifiedIssueIndexes.length);
    const updated = unverifiedIssueIndexes.length > 0
      ? this.enforceUnverifiedDemotions(review, unverifiedIssueIndexes, repoDir)
      : review;
    if (evidenceDemotions.length === 0) return updated;
    this.logEvidenceTierDemoted(evidenceDemotions.length, repoDir);
    return this.applyEvidenceDemotions(updated, evidenceDemotions);
  }

  private enforceUnverifiedDemotions(
    review: CodeReview,
    unverifiedIssueIndexes: number[],
    repoDir: string,
  ): CodeReview {
    const count = unverifiedIssueIndexes.length;
    appendToLogFile('WARN', `review-stage.evidence_demoted count=${count} repoDir=${repoDir}`, 'review-stage');
    return this.demoteUnverifiedIssues(review, unverifiedIssueIndexes);
  }

  private logEvidenceTierDemoted(count: number, repoDir: string): void {
    appendToLogFile('WARN', `review-stage.evidence_tier_demoted count=${count} repoDir=${repoDir}`, 'review-stage');
  }

  private logEnforcementSkipped(review: CodeReview, count: number): CodeReview {
    const message = `review-stage.evidence_enforcement_skipped unverified=${count} reason=no_repo_dir`;
    if (count > 0) appendToLogFile('WARN', message, 'review-stage');
    return review;
  }

  private demoteUnverifiedIssues(review: CodeReview, unverifiedIssueIndexes: number[]): CodeReview {
    const issues = review.issues.map((issue, index) =>
      unverifiedIssueIndexes.includes(index) ? { ...issue, unverified: true } : issue
    );
    const approved = typeof review.modelApproved === 'boolean'
      ? deriveApproval(issues, review.modelApproved)
      : review.approved;
    return { ...review, issues, approved };
  }

  private applyEvidenceDemotions(
    review: CodeReview,
    evidenceDemotions: Array<{ index: number; demoteTo: RiskTier }>,
  ): CodeReview {
    const demotionByIndex = new Map(evidenceDemotions.map(d => [d.index, d.demoteTo]));
    const issues = review.issues.map((issue, index) => {
      const demoteTo = demotionByIndex.get(index);
      return demoteTo ? { ...issue, evidenceDemotion: demoteTo } : issue;
    });
    const approved = typeof review.modelApproved === 'boolean'
      ? deriveApproval(issues, review.modelApproved)
      : review.approved;
    return { ...review, issues, approved };
  }

  private async performReview(
    diff: string,
    guidelines: string[],
    options: ReviewDiffOptions
  ): Promise<{ review: CodeReview; sessionId?: string; modelUsed?: string }> {
    if (!this.stageAgentService.isEnabledForStage('review')) {
      if (this.isCodeDelegation()) {
        appendToLogFile('INFO', 'review.delegation.ignored reason=standard-backend', 'review-stage');
      }
      return { review: await this.aiService.reviewCode(diff, guidelines, options.onProgress) };
    }
    return this.reviewViaAgent(diff, guidelines, options);
  }

  private isCodeDelegation(): boolean {
    return resolveDelegationMode(this.configService.get('stages.review')) === 'code';
  }

  private async reviewViaCodeDelegation(
    diff: string, guidelines: string[], options: ReviewDiffOptions,
  ): Promise<{ review: CodeReview; sessionId?: string; modelUsed?: string }> {
    appendToLogFile('INFO', 'review.delegation.gated mode=code', 'review-stage');
    const repoDir = options.repoDir ?? process.cwd();
    const investigation = await this.investigateDiff(diff, repoDir);
    const result = await this.synthesizeBackedReview({ diff, guidelines, options, investigation, repoDir });
    await this.sendDeferredReviewEpilogue(result, options);
    return { review: result.review, sessionId: result.sessionId, modelUsed: result.modelUsed };
  }

  private investigateDiff(diff: string, repoDir: string): Promise<InvestigationRun> {
    return this.investigationService.run({
      profile: reviewProfile,
      input: diff,
      repoDir,
      target: {
        backend: this.configService.get<WfBackendMode>('stages.review.backend', resolveDefaultStageBackend('review')),
      },
      concurrency: this.configService.get<number>('stages.review.investigation.concurrency'),
      logContext: 'review-stage',
    });
  }

  private synthesizeBackedReview(
    { diff, guidelines, options, investigation, repoDir }: BackedReviewParams,
  ): Promise<AgentReviewResult> {
    const investigationReports = renderReportsSection(investigation);
    const codeOptions = { ...options, delegation: 'code' as const, investigationReports };
    let previous: AgentReviewResult | undefined;
    return synthesizeWithBacking<AgentReviewResult>({
      attempt: async feedback => {
        previous = await this.recoverBackedAttempt({ diff, guidelines, codeOptions, feedback, previous });
        return previous;
      },
      findings: toBackableFindings, reports: investigation.reports, repoDir, logContext: 'review-stage',
      maxAttempts: MAX_SYNTHESIS_ATTEMPTS, stage: 'review',
    });
  }

  private async recoverBackedAttempt(params: BackedAttemptParams): Promise<AgentReviewResult> {
    try {
      return await this.runBackedAttempt(params);
    } catch (error) {
      const review = await this.recoverReviewFromValidation(error, params.diff);
      appendToLogFile('WARN', 'review.delegation.parse-recovered checking report backing', 'review-stage');
      return { review, sessionId: isAiProviderErrorLike(error) ? error.details?.sessionId : undefined };
    }
  }

  private runBackedAttempt(
    { diff, guidelines, codeOptions, feedback, previous }: BackedAttemptParams,
  ): Promise<AgentReviewResult> {
    if (feedback.length === 0) return this.runAgentReview(diff, guidelines, codeOptions, { deferEpilogue: true });
    return this.runAgentReview(
      diff, [...guidelines, ...feedback.map(message => `[report-backing] ${message}`)],
      { ...codeOptions, resumeProviderSessionId: previous?.sessionId, forkSession: false },
      { deferEpilogue: true },
    );
  }

  private async reviewViaAgent(diff: string, guidelines: string[], options: ReviewDiffOptions
  ): Promise<{ review: CodeReview; sessionId?: string; modelUsed?: string }> {
    try {
      if (this.isCodeDelegation()) return await this.reviewViaCodeDelegation(diff, guidelines, options);
      const first = await this.runAgentReview(diff, guidelines, options, { deferEpilogue: true });
      const delegated = await this.retryShortReviewDelegation(first, diff, guidelines, options);
      const result = await this.retryOutstandingSubAgents(delegated, diff, guidelines, options);
      const runs = [...new Set([first, delegated, result])];
      if (runs.length > 1) this.warnPersistedShortfall(runs);
      if (result === delegated) await this.sendDeferredReviewEpilogue(result, options);
      return { review: result.review, sessionId: result.sessionId, modelUsed: result.modelUsed };
    } catch (error) {
      return this.recoverFromReviewError(error, diff);
    }
  }

  private runAgentReview(
    diff: string, guidelines: string[], options: ReviewDiffOptions, epilogue?: { deferEpilogue: boolean },
  ) {
    return this.stageAgentService.reviewCode(
      diff, guidelines, options.repoDir, options.priorStageSummary,
      options.resumeProviderSessionId, options.onProgress, { ...toAgentReviewOpts(options), ...epilogue },
    );
  }

  private sendDeferredReviewEpilogue(result: AgentReviewResult, options: ReviewDiffOptions): Promise<void> {
    return this.stageAgentService.sendReviewEpilogue({
      sessionId: result.sessionId, repoDir: options.repoDir,
      priorStageSummary: options.priorStageSummary, screenshots: options.screenshots,
    });
  }

  private findReviewShortfall(result: AgentReviewResult) {
    if (result.subAgentDispatches !== undefined) {
      const required = requiredReviewDispatches(result.review.issues);
      appendToLogFile(
        'INFO', `review.delegation.count required=${required} seen=${result.subAgentDispatches}`, 'review-stage',
      );
      return findMissingReviewEvidenceDelegation(result.review.issues, result.subAgentDispatches);
    }
    appendToLogFile('INFO', 'review.delegation.unverifiable dispatch count unavailable, skipping check', 'review-stage');
    return undefined;
  }

  private async runDelegationRetry(
    first: AgentReviewResult, shortfall: { ruleId: string; message: string },
    diff: string, guidelines: string[], options: ReviewDiffOptions,
  ): Promise<AgentReviewResult> {
    try {
      return await this.runAgentReview(
        diff, [...guidelines, `[${shortfall.ruleId}] ${shortfall.message}`],
        { ...options, resumeProviderSessionId: first.sessionId, forkSession: false }, { deferEpilogue: true },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendToLogFile('WARN', `review.delegation.retry-failed ${message}`, 'review-stage');
      return first;
    }
  }

  private async retryOutstandingSubAgents(
    result: AgentReviewResult,
    diff: string, guidelines: string[], options: ReviewDiffOptions,
  ): Promise<AgentReviewResult> {
    const outstanding = result.outstandingSubAgents ?? 0;
    if (outstanding === 0) return result;
    appendToLogFile('INFO', `review.subagents.outstanding count=${outstanding} retrying`, 'review-stage');
    const retried = await this.runOutstandingRetry(result, outstanding, diff, guidelines, options);
    const remaining = retried.outstandingSubAgents ?? 0;
    if (retried !== result && remaining > 0) {
      appendToLogFile('WARN', `review.subagents.outstanding-persisted count=${remaining}`, 'review-stage');
    }
    return retried;
  }

  private async runOutstandingRetry(
    result: AgentReviewResult, outstanding: number,
    diff: string, guidelines: string[], options: ReviewDiffOptions,
  ): Promise<AgentReviewResult> {
    try {
      return await this.runAgentReview(
        diff, [...guidelines, buildOutstandingSubAgentsGuideline(outstanding)],
        { ...options, resumeProviderSessionId: result.sessionId, forkSession: false },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendToLogFile('WARN', `review.subagents.retry-failed ${message}`, 'review-stage');
      return result;
    }
  }

  private sumSessionDispatches(runs: AgentReviewResult[]): number | undefined {
    const last = runs.at(-1);
    if (last?.subAgentDispatches === undefined) return undefined;
    const earlier = runs.slice(0, -1).toReversed();
    const chainLength = earlier.findIndex(run => !run.sessionId);
    const resumed = chainLength === -1 ? earlier : earlier.slice(0, chainLength);
    return resumed.reduce((total, run) => total + (run.subAgentDispatches ?? 0), last.subAgentDispatches);
  }

  private warnPersistedShortfall(runs: AgentReviewResult[]): void {
    const count = this.sumSessionDispatches(runs);
    const remaining = findMissingReviewEvidenceDelegation(runs.at(-1)?.review.issues ?? [], count);
    if (remaining) appendToLogFile('WARN', `review.delegation.shortfall-persisted ${remaining.message}`, 'review-stage');
  }

  private async retryShortReviewDelegation(
    first: AgentReviewResult,
    diff: string, guidelines: string[], options: ReviewDiffOptions,
  ): Promise<AgentReviewResult> {
    const shortfall = this.findReviewShortfall(first);
    if (!shortfall) return first;
    appendToLogFile('WARN', `review.delegation.shortfall ${shortfall.message}`, 'review-stage');
    return this.runDelegationRetry(first, shortfall, diff, guidelines, options);
  }

  private async recoverFromReviewError(error: unknown, diff: string) {
    const sessionId = isAiProviderErrorLike(error) ? error.details?.sessionId : undefined;
    return { review: await this.recoverReviewFromValidation(error, diff), sessionId };
  }

  private async recoverReviewFromValidation(error: unknown, diff: string): Promise<CodeReview> {
    if (!isAiProviderErrorLike(error) || error.category !== 'parse' || !error.details?.response) throw error;
    return this.aiService.validateReviewJson(error.details.response as string, diff);
  }

  private isInteractiveSession(): boolean {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY);
  }

  private ensureExecutionModeSet(review: CodeReview): CodeReview {
    if (review.executionMode) {
      return review;
    }

    const backend = this.configService.get<string>('stages.review.backend', resolveDefaultStageBackend('review'));
    return {
      ...review,
      executionMode: backend === 'agent' ? 'agent' : 'standard',
    };
  }

  /**
   * Assembles a ReviewArtifact without persisting it to disk.
   * Pass `repoScope` (repo basename) in multi-repo runs to prevent artifact path collision across repos.
   * Callers within ReviewStageService itself (e.g. `createReviewArtifact`) operate in single-repo context and omit it.
   */
  buildReviewArtifact(
    ticket: TicketArtifact, review: CodeReview, sessionId?: string, repoScope?: string, modelUsed?: string
  ): ReviewArtifact {
    return {
      review,
      path: deriveReviewArtifactPath(ticket.path, repoScope),
      approved: review.approved,
      sessionId,
      modelUsed,
    };
  }

  persistReviewArtifact(artifact: ReviewArtifact, ticketKey: string): void {
    fs.mkdirSync(path.dirname(artifact.path), { recursive: true });
    fs.writeFileSync(artifact.path, this.formatReviewMarkdown(ticketKey, artifact.review));
  }

  createReviewArtifact(
    ticket: TicketArtifact, review: CodeReview, sessionId?: string
  ): ReviewArtifact {
    const artifact = this.buildReviewArtifact(ticket, review, sessionId);
    this.persistReviewArtifact(artifact, ticket.ticketKey);
    return artifact;
  }

  private formatReviewMarkdown(ticketKey: string, review: CodeReview): string {
    const presentation = buildCodeReviewPresentation(review);
    const sections = this.collectReviewSections(review, presentation);
    return this.buildReviewMarkdownString(ticketKey, review, sections);
  }

  private collectReviewSections(
    review: CodeReview,
    presentation: ReturnType<typeof buildCodeReviewPresentation>
  ): Record<string, string> {
    return {
      callStack: this.formatCallStackMarkdown(review.callStack),
      stateTransition: this.formatStateTransitionMarkdown(review.stateTransition),
      provenance: this.formatTraceProvenance(review),
      issues: this.formatIssuesSection(presentation),
      suggestions: this.formatTrailingSuggestionsSection(presentation),
    };
  }

  private buildReviewMarkdownString(
    ticketKey: string,
    review: CodeReview,
    sections: Record<string, string>
  ): string {
    const parts = [
      `# Code Review: ${ticketKey}\n\n## Summary\n${review.summary}\n`,
      `## Issues\n${sections.issues}\n`,
      `## Call Stack\n${sections.provenance}\n${sections.callStack}\n`,
      `## State Transition\n${sections.provenance}\n${sections.stateTransition}\n${sections.suggestions}\n`,
      this.buildApprovalStatusLine(review),
    ];
    return parts.join('\n');
  }

  private buildApprovalStatusLine(review: CodeReview): string {
    const prefix = review.approved ? '✔ ' : '✗ ';
    return `## Approval Status\n${prefix}${formatApprovalVerdict(review)}`;
  }

  private formatIssuesSection(presentation: ReturnType<typeof buildCodeReviewPresentation>): string {
    return presentation.issueRows.length > 0
      ? presentation.issueRows.map(row => this.formatIssueRow(row)).join('\n')
      : '- None';
  }

  private formatIssueRow(
    row: ReturnType<typeof buildCodeReviewPresentation>['issueRows'][number]
  ): string {
    const { issue, suggestion } = row;
    const location = issue.file ? ` (${formatIssueFileLocation(issue)})` : '';
    const lines = [
      `- ${formatIssueLabel(issue)}${issue.message}${location}`,
      suggestion ? `  - Suggestion: ${suggestion}` : null,
      issue.evidence?.length ? '  - Evidence: ' + issue.evidence.map(formatEvidenceCitation).join('; ') : null,
    ];
    return lines.filter((line): line is string => line != null).join('\n');
  }

  private formatTrailingSuggestionsSection(presentation: ReturnType<typeof buildCodeReviewPresentation>): string {
    if (presentation.unmatchedSuggestions.length === 0) return '\n';
    const suggestionLines = presentation.unmatchedSuggestions.map(suggestion => `- ${suggestion}`).join('\n');
    return `\n## Suggestions\n${suggestionLines}\n`;
  }

  private resolveTraceProvenance(review: CodeReview): string {
    const hasStructuredTrace
      = Boolean(review.callStack?.length) || Object.keys(review.stateTransition ?? {}).length > 0;
    if (!hasStructuredTrace || review.traceProvenance === 'unavailable') {
      return 'unavailable';
    }

    const isBackendExecution = review.executionMode === 'agent' || review.executionMode === 'cli';
    if (isBackendExecution && !review.repairStrategy && review.traceProvenance !== 'best-effort') {
      return 'evidence-based';
    }

    if (review.traceProvenance) {
      return review.traceProvenance;
    }

    return 'best-effort';
  }

  private formatTraceProvenance(review: CodeReview): string {
    const provenance = this.resolveTraceProvenance(review);
    const executionMode = review.executionMode ?? 'standard';
    const repairLine = review.repairStrategy ? `> Repair strategy: ${review.repairStrategy}.` : null;

    if (provenance === 'evidence-based') {
      return this.formatEvidenceBasedTrace(executionMode, repairLine);
    }

    return provenance === 'best-effort'
      ? this.formatBestEffortTrace(executionMode, repairLine)
      : this.formatUnavailableTrace(executionMode, repairLine);
  }

  private formatEvidenceBasedTrace(executionMode: string, repairLine: string | null): string {
    return [
      `> Execution mode: ${executionMode}.`,
      repairLine,
      '> Provenance: evidence-based (code-path trace backed by the execution backend).',
      '> Evidence: the trace is grounded in the changed code path.',
    ].filter(Boolean).join('\n');
  }

  private formatBestEffortTrace(executionMode: string, repairLine: string | null): string {
    return [
      `> Execution mode: ${executionMode}.`,
      repairLine,
      '> Provenance: best-effort (code-path trace inferred from the diff and AI output).',
      '> Hindrance: there is no runtime execution trace backend in this path.',
    ].filter(Boolean).join('\n');
  }

  private formatUnavailableTrace(executionMode: string, repairLine: string | null): string {
    return [
      `> Execution mode: ${executionMode}.`,
      repairLine,
      '> Provenance: unavailable (no concrete code-path trace could be inferred from the diff).',
      '> Hindrance: the review pipeline did not return a code-path trace payload.',
    ].filter(Boolean).join('\n');
  }

  private handleSummariseFailure(
    failure: { file: string; originalLength: number; resultLength: number; error: unknown },
    onProgress?: StageProgressCallback
  ): void {
    const message = `Review diff summarisation failed for ${failure.file} `
      + `(original=${failure.originalLength}, result=${failure.resultLength}): `
      + `${failure.error instanceof Error ? failure.error.message : String(failure.error)}`;
    appendToLogFile('WARN', message, 'review-stage');
    onProgress?.(message);
  }

  private resolveReviewDiffThreshold(): number {
    return this.configService.get<number>('stages.review.maxDiffLength', MAX_REVIEW_DIFF_LENGTH);
  }

  private signalOversizedSummarisedDiff(
    diff: string, onProgress?: StageProgressCallback, threshold = MAX_REVIEW_DIFF_LENGTH
  ): void {
    if (diff.length <= threshold) return;
    const message = `Review diff remains oversized after summarisation (${diff.length}/${threshold} chars)`;
    appendToLogFile('WARN', message, 'review-stage');
    onProgress?.(message);
  }

  private formatCallStackMarkdown(callStack?: CodeReview['callStack']): string {
    const lines = formatReviewCallStack(callStack);
    return lines.length > 0 ? lines.join('\n') : '- (no structured call stack was returned)';
  }

  private formatStateTransitionMarkdown(stateTransition?: CodeReview['stateTransition']): string {
    const lines = formatReviewStateTransition(stateTransition);
    if (lines.length === 0) {
      return '```text\n(no structured state transition was returned)\n```';
    }

    return lines.join('\n');
  }
}
