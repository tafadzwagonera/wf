import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from '../../common/presentation/theme';
import { CliPresenter } from '../../common/presentation/cli-presenter.service';
import { AiService, ResolutionPlan } from '../../integrations/ai/ai.service';
import { StageAgentService } from '../../integrations/ai/stage-agent.service';
import { resolveSkills, collectQualityRules, splitSkillsByLoaded, logSkippedSkill } from '../../skills';
import type { SkillQualityRule } from '../../skills/skill.types';
import type { ProviderSessionIdCallback } from '../../common/types/agent.schema';
import {
  buildPlanArtifactFilename,
  buildPlanArtifactManifest,
  parsePlanArtifact,
  hashPlanArtifactSources,
  resolvePlanArtifactReference,
  writePlanArtifactManifest,
} from '../../common/utils/plan-artifact';
import { buildMultiRepoFileReader } from '../../common/utils/build-repo-file-reader';
import { autoRepairPlan } from '../../plan/auto-repair';
import { estimatePlanComplexity } from '../../common/utils/estimate-plan-complexity';
import type { PlanRisk } from '../../common/types/ai.schema';
import { extractFigmaLinks, resolvePostParseFigmaLinks } from '../../common/utils/extract-figma-links';
import { PlanArtifact, PlannerOptions, ResolutionAction, ResolutionHistory, TicketArtifact } from '../../agents/interfaces';
import { AiProviderError, AppError, isAiProviderErrorLike, PlanArtifactNotFoundError, ValidationError, WorkflowParseError } from '../../common/utils/errors';
import { appendToLogFile } from '../../common/logger/log-file-writer';
import { detectTestInfra, type TestInfraContext } from '../../common/utils/detect-test-infra';
import { detectPackageManager, detectRepoConventions } from '../../common/utils/detect-repo-conventions';
import {
  createPlanQualityError,
  reportPlanQualityViolations,
  validatePlanQualityWithLookups,
  type PlanQualityViolation,
} from '../../plan/plan-quality';
import { DUPLICATE_RESOLVER_RULE_ID } from '../../plan/plan-quality-duplicate-resolver';
import { verifyPlanRiskEvidence } from '../../plan/verify-plan-risk-evidence';
import type { RepoConventionsContext,
  PriorPlanContext,
  PlanCorrelationResult,
  CrossRepoContext
} from '../../common/types/detection.schema';
import type { ReuseCandidateContext } from '../../common/utils/detect-reuse-candidates';
import { gatherPlanCorrelation } from '../../common/utils/detect-prior-plans';
import { executeAsyncWithCatch } from '../../common/utils/execute-with-catch';
import { PromptService } from '../../common/presentation/prompt.service';
import { resolveDelegationMode } from '../../common/types/investigation.types';
import { resolveDefaultStageBackend } from '../../config/stage-backend-defaults';
import { resolutionHistoryGuidance } from '../../integrations/ai/prompt-fragments';
import {
  blockUnbackedFindings,
  buildPlanProfile,
  findUnbackedFindings,
  InvestigationService,
  renderReportsSection,
  type InvestigationRun,
} from '../../investigation';
import {
  findMissingRiskEvidenceDelegation, findOutstandingPlanSubAgents, requiredPlanDispatches, withDelegationReminder,
} from '../../plan/risk-evidence-delegation';

type PlanResult = {
  plan: ResolutionPlan; sessionId?: string; modelUsed?: string; planCorrelation?: PlanCorrelationResult;
  subAgentDispatches?: number; outstandingSubAgents?: number;
};

const toNonNegativeInteger = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;

const readReportedSubAgentCounts = (details: Record<string, unknown>): Pick<PlanResult, 'subAgentDispatches' | 'outstandingSubAgents'> => {
  const counts = {
    subAgentDispatches: toNonNegativeInteger(details.subAgentDispatches),
    outstandingSubAgents: toNonNegativeInteger(details.outstandingSubAgents),
  };
  return Object.fromEntries(Object.entries(counts).filter(([, value]) => value !== undefined));
};

interface PlanGenerationContext {
  ticketContent: string;
  options: GeneratePlanOptions;
  testInfra: TestInfraContext;
  skillIds: string[];
  loadedSkillIds: string[];
  skillRules: SkillQualityRule[];
  investigation?: InvestigationRun;
}

interface GeneratePlanOptions {
  action: ResolutionAction;
  ticketKey?: string;
  affectedRepositories?: string[];
  repoDir?: string;
  contextRepoDirs?: string[];
  conventions?: RepoConventionsContext;
  priorPlans?: PriorPlanContext;
  planCorrelation?: PlanCorrelationResult;
  crossRepoPatterns?: CrossRepoContext;
  figmaLinks?: string[];
  uiDesignScreenshots?: string[];
  reuseCandidates?: ReuseCandidateContext;
  onProgress?: (line: string) => void;
  priorStageSummary?: string;
  resumeProviderSessionId?: string;
  onProviderSessionId?: ProviderSessionIdCallback;
  loadedSkills?: string[];
  testInfra?: TestInfraContext;
  resolutionHistory?: ResolutionHistory;
}

interface PlanQualityViolations {
  blocking: PlanQualityViolation[];
  advisory: PlanQualityViolation[];
}

interface ValidatedAttempt {
  attempt: PlanResult;
  violations: PlanQualityViolations;
}

const formatViolations = (violations: { ruleId: string; message: string }[]): string[] =>
  violations.map(v => `[${v.ruleId}] ${v.message}`);

const advisoryRules = [
  DUPLICATE_RESOLVER_RULE_ID, 'legacy-phase-ownership', 'legacy-existence-check', 'search-scope-uninspected',
];
const splitViolations = (violations: PlanQualityViolation[]): PlanQualityViolations => ({
  blocking: violations.filter(v => !advisoryRules.includes(v.ruleId)),
  advisory: violations.filter(v => advisoryRules.includes(v.ruleId)),
});

const criticalRules = [
  'search-scope', 'impossible-early-exit', 'pre-implementation-observation', 'phase-ownership',
  'existence-check-required', 'plan-size-ceiling',
];

const uniqueRuleIds = (violations: PlanQualityViolation[]): string[] => [
  ...new Set(violations.map(violation => violation.ruleId)),
];

const introducedCriticalRuleIds = (before: PlanQualityViolation[], after: PlanQualityViolation[]): string[] => {
  const existing = new Set(before.map(violation => violation.ruleId));
  return uniqueRuleIds(after).filter(ruleId => criticalRules.includes(ruleId) && !existing.has(ruleId));
};

const assertNoCriticalViolations = (violations: PlanQualityViolation[]): void => {
  const critical = violations.filter(violation => criticalRules.includes(violation.ruleId));
  if (critical.length) throw createPlanQualityError(critical);
};

const REPORT_BACKING_RULE_ID = 'report-backing';

const toQualityRisk = (violation: string): PlanRisk => ({
  description: `[plan-quality] ${violation}`,
  severity: 'medium',
});

@Injectable()
export class PlanStageService {
  constructor(
    private readonly aiService: AiService,
    private readonly stageAgentService: StageAgentService,
    private readonly configService: ConfigService,
    private readonly promptService: PromptService,
    private readonly investigationService: InvestigationService,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter()
  ) {}

  async generatePlan(
    ticketContent: string,
    options: GeneratePlanOptions
  ): Promise<PlanResult> {
    const ctx = await this.withInvestigation(await this.buildPlanContext(ticketContent, options));
    const result = this.verifyRiskEvidence(await this.generateValidatedPlan(ctx), ctx.options);
    return { ...result, planCorrelation: ctx.options.planCorrelation };
  }

  private async withInvestigation(ctx: PlanGenerationContext): Promise<PlanGenerationContext> {
    if (resolveDelegationMode(this.configService.get('stages.plan')) !== 'code') return ctx;
    if (!this.stageAgentService.isEnabledForStage('plan')) {
      appendToLogFile('INFO', 'plan.delegation.ignored reason=standard-backend', 'plan-stage');
      return ctx;
    }
    appendToLogFile('INFO', 'plan.delegation.gated mode=code', 'plan-stage');
    return { ...ctx, investigation: await this.investigatePlan(ctx) };
  }

  private investigatePlan(ctx: PlanGenerationContext): Promise<InvestigationRun> {
    const { action, resolutionHistory, repoDir } = ctx.options;
    const history = resolutionHistory ?? { repeatedIssues: [] };
    const fixContext = action === 'fix' ? resolutionHistoryGuidance(resolutionHistory, { hasSubAgentTool: false }) : '';
    return this.investigationService.run({
      profile: buildPlanProfile({ action, history }),
      input: [ctx.ticketContent, fixContext].filter(Boolean).join('\n'),
      repoDir: repoDir ?? process.cwd(),
      target: { backend: this.configService.get('stages.plan.backend') ?? resolveDefaultStageBackend('plan') },
      concurrency: this.configService.get<number>('stages.plan.investigation.concurrency'),
      logContext: 'plan-stage',
    });
  }

  private verifyRiskEvidence(result: PlanResult, options: GeneratePlanOptions): PlanResult {
    const readFileLines = buildMultiRepoFileReader({
      anchorDir: options.repoDir ?? process.cwd(), contextDirs: options.contextRepoDirs ?? [],
    });
    const verified = verifyPlanRiskEvidence(result.plan.risks, readFileLines);
    const demotedCount = verified.risks.filter(risk => risk.evidenceDemotion).length;
    appendToLogFile('INFO', `plan-stage.risk_evidence_dropped count=${verified.droppedCount}`, 'plan-stage');
    appendToLogFile('INFO', `plan-stage.risk_evidence_demoted count=${demotedCount}`, 'plan-stage');
    if (!result.plan.risks) return result;
    const plan = { ...result.plan, risks: verified.risks };
    return { ...result, plan: { ...plan, estimatedComplexity: estimatePlanComplexity(plan) } };
  }

  private async generateValidatedPlan(ctx: PlanGenerationContext): Promise<PlanResult> {
    const firstAttempt = await this.generatePlanAttempt(ctx);
    const { attempt: repaired, violations: first } = await this.validateAndRepair(firstAttempt, ctx);
    if (first.blocking.length === 0) return this.withAdvisoryRisks(repaired, formatViolations(first.advisory));
    const firstBlocking = formatViolations(first.blocking);
    reportPlanQualityViolations(firstBlocking, 'Plan quality violations (retrying with feedback)');
    const ruleIds = uniqueRuleIds(first.blocking).join(',');
    appendToLogFile(
      'INFO', `plan-stage.quality_first_attempt count=${first.blocking.length} rules=${ruleIds}`, 'plan-stage',
    );
    return this.retryWithFeedback(ctx, firstAttempt, firstBlocking);
  }

  private async retryWithFeedback(
    ctx: PlanGenerationContext, firstAttempt: PlanResult, feedback: string[]
  ): Promise<PlanResult> {
    const retryCtx = this.continueFirstAttemptSession(ctx, firstAttempt);
    const generatedRetry = await this.generatePlanAttempt(retryCtx, feedback);
    const { attempt: retryAttempt, violations: retry } = await this.validateAndRepair(generatedRetry, ctx);
    this.assertFindingsBacked(ctx, retry.blocking);
    assertNoCriticalViolations(retry.blocking);
    this.logPersistedOutstandingSubAgents(retryAttempt);
    return this.withAdvisoryRisks(retryAttempt, formatViolations([...retry.blocking, ...retry.advisory]));
  }

  private assertFindingsBacked(ctx: PlanGenerationContext, blocking: PlanQualityViolation[]): void {
    if (!ctx.investigation) return;
    const unbacked = blocking.filter(violation => violation.ruleId === REPORT_BACKING_RULE_ID);
    if (unbacked.length === 0) return;
    blockUnbackedFindings({
      messages: unbacked.map(violation => violation.message), stage: 'plan', logContext: 'plan-stage',
    });
  }

  private async validateAndRepair(
    attempt: PlanResult, ctx: PlanGenerationContext
  ): Promise<ValidatedAttempt> {
    const violations = await this.validateAttemptViolations(attempt, ctx);
    this.logDelegationCount(attempt);
    this.logOutstandingSubAgents(attempt);
    return this.repairAttempt(attempt, violations, ctx);
  }

  private async repairWith(
    attempt: PlanResult, targets: PlanQualityViolation[], ctx: PlanGenerationContext
  ): Promise<{ attempt: PlanResult; violations: PlanQualityViolations; repairedRuleIds: string[] } | undefined> {
    const { plan, repairedRuleIds } = autoRepairPlan({
      plan: attempt.plan, violations: targets, testInfra: ctx.testInfra,
    });
    if (repairedRuleIds.length === 0) return undefined;
    const repairedAttempt = { ...attempt, plan };
    const repairedViolations = await this.validateAttemptViolations(repairedAttempt, ctx);
    return { attempt: repairedAttempt, violations: repairedViolations, repairedRuleIds };
  }

  private async repairAttempt(
    attempt: PlanResult, violations: PlanQualityViolations, ctx: PlanGenerationContext
  ): Promise<ValidatedAttempt> {
    const combined = await this.repairWith(attempt, violations.blocking, ctx);
    if (!combined) return { attempt, violations };
    const introduced = introducedCriticalRuleIds(violations.blocking, combined.violations.blocking);
    if (introduced.length === 0) return this.logRepaired(combined, combined.repairedRuleIds);
    const { kept, keptRuleIds, skipped } = combined.repairedRuleIds.length === 1
      ? { kept: { attempt, violations }, keptRuleIds: [], skipped: combined.repairedRuleIds }
      : await this.repairRuleByRule({ attempt, violations }, combined.repairedRuleIds, ctx);
    this.logReverted(introduced, skipped);
    return this.logRepaired(kept, keptRuleIds);
  }

  private logReverted(introduced: string[], skipped: string[]): void {
    const droppedLog = `introduced=${introduced.join(',')} dropped=${skipped.join(',')}`;
    appendToLogFile('WARN', `plan-stage.auto_repair_reverted ${droppedLog}`, 'plan-stage');
  }

  private async repairRuleByRule(
    original: ValidatedAttempt, ruleIds: string[], ctx: PlanGenerationContext
  ): Promise<{ kept: ValidatedAttempt; keptRuleIds: string[]; skipped: string[] }> {
    let kept = original;
    const keptRuleIds: string[] = [];
    const skipped: string[] = [];
    for (const ruleId of ruleIds) {
      const candidate = await this.repairSafely(kept.attempt, original.violations.blocking, ruleId, ctx);
      if (candidate.outcome === 'rejected') skipped.push(ruleId);
      if (candidate.outcome !== 'kept') continue;
      keptRuleIds.push(ruleId);
      kept = candidate.result;
    }
    return { kept, keptRuleIds, skipped };
  }

  private async repairSafely(
    attempt: PlanResult, originalBlocking: PlanQualityViolation[], ruleId: string, ctx: PlanGenerationContext
  ): Promise<
    { outcome: 'kept'; result: ValidatedAttempt } | { outcome: 'unchanged' } | { outcome: 'rejected' }
  > {
    const targets = originalBlocking.filter(violation => violation.ruleId === ruleId);
    const candidate = await this.repairWith(attempt, targets, ctx);
    if (!candidate) return { outcome: 'unchanged' };
    const introduced = introducedCriticalRuleIds(originalBlocking, candidate.violations.blocking);
    return introduced.length === 0 ? { outcome: 'kept', result: candidate } : { outcome: 'rejected' };
  }

  private logRepaired(
    result: ValidatedAttempt, keptRuleIds: string[]
  ): ValidatedAttempt {
    if (keptRuleIds.length > 0) {
      const keptLog = `rules=${keptRuleIds.join(',')} count=${keptRuleIds.length}`;
      appendToLogFile('INFO', `plan-stage.auto_repaired ${keptLog}`, 'plan-stage');
    }
    return { attempt: result.attempt, violations: result.violations };
  }

  private continueFirstAttemptSession(ctx: PlanGenerationContext, firstAttempt: PlanResult): PlanGenerationContext {
    const firstSessionId = firstAttempt.sessionId;
    if (!firstSessionId || firstSessionId === ctx.options.resumeProviderSessionId) return ctx;
    const options = { ...ctx.options, resumeProviderSessionId: firstSessionId };
    return { ...ctx, options, skillIds: [], loadedSkillIds: [...ctx.loadedSkillIds, ...ctx.skillIds] };
  }

  /**
   * Records the agent failure that triggered the fallback. The caught error is otherwise
   * discarded here, so when the fallback itself fails the original cause is unrecoverable.
   *
   * @param error - The agent error being swallowed by the fallback
   * @param context - Why the fallback fired and the provider session it came from
   */
  private logFallbackDecision(
    error: unknown,
    context: { fallbackReason: string; sessionId?: string }
  ): void {
    const category = isAiProviderErrorLike(error) ? error.category ?? 'none' : 'none';
    const message = error instanceof Error ? error.message : String(error);
    const fields = [
      `reason=${context.fallbackReason}`,
      `category=${category}`,
      `session=${context.sessionId ?? 'none'}`,
      'billing=api-key',
    ].join(' ');
    appendToLogFile('WARN', `plan.fallback ${fields} cause=${message.replaceAll('\n', ' | ')}`, 'plan-stage');
  }

  private async recoverPlanFromParseError(
    error: unknown,
    sessionId?: string
  ): Promise<PlanResult | undefined> {
    if (!isAiProviderErrorLike(error) || error.category !== 'parse' || typeof error.details?.response !== 'string') return undefined;
    const reported = readReportedSubAgentCounts(error.details);
    return this.aiService.validatePlanJson(error.details.response)
      .then(plan => ({ plan, sessionId, ...reported }))
      .catch(repairError => {
        const msg = repairError instanceof Error ? repairError.message : String(repairError);
        appendToLogFile('WARN', `plan.repair failed cause=${msg.replaceAll('\n', ' | ')}`, 'plan-stage');
        return undefined;
      });
  }

  private async returnValidatedCachedPlan(
    plan: ResolutionPlan, artifactPath: string, repoDir?: string
  ): Promise<PlanArtifact> {
    await this.validateLoadedPlan(plan, repoDir);
    return { plan, action: plan.action, path: artifactPath, fromCache: true };
  }

  private async resolveCachedPlan(
    ticket: TicketArtifact, options: PlannerOptions, artifactDir: string
  ): Promise<PlanArtifact | null> {
    const existing = resolvePlanArtifactReference(ticket.ticketKey, { artifactDir, action: options.action });
    const plan = this.readPlan(existing.artifactPath);
    if (plan.action !== options.action) {
      const picked = await this.resolveActionMismatch(
        plan.action, options.action, path.basename(existing.artifactPath)
      );
      if (picked !== plan.action) return null;
    }
    return this.returnValidatedCachedPlan(plan, existing.artifactPath, options.repoDir);
  }

  private async tryReuseCachedPlan(
    ticket: TicketArtifact, options: PlannerOptions, artifactDir: string
  ): Promise<PlanArtifact | null> {
    if (!options.skipExisting) return null;
    const [cached] = await executeAsyncWithCatch({
      fn: () => this.resolveCachedPlan(ticket, options, artifactDir),
      rethrowIf: error => !(error instanceof PlanArtifactNotFoundError),
      onError: () => null,
    });
    return cached ?? null;
  }

  private writePlanFile(
    plan: ResolutionPlan, planPath: string,
    figmaLinks: string[], uiDesignScreenshots: string[],
  ): void {
    const planToWrite = {
      ...plan,
      ...(figmaLinks.length ? { figmaLinks } : {}),
      ...(uiDesignScreenshots.length ? { uiDesignScreenshots } : {}),
    };
    fs.writeFileSync(planPath, JSON.stringify(planToWrite, null, 2));
  }

  private writeManifest(
    planPath: string, action: ResolutionAction, planHash: string,
    sourceName: string, sourceKind: 'ticket' | 'custom' | undefined,
    createdAt: Date, figmaLinks: string[],
  ): void {
    writePlanArtifactManifest(buildPlanArtifactManifest({
      artifactPath: planPath, action, format: 'json', hash: planHash,
      sourceName, sourceKind: sourceKind ?? 'ticket', createdAt,
      figmaLinks: figmaLinks.length ? figmaLinks : undefined,
    }));
  }

  private persistPlanArtifact(
    plan: ResolutionPlan, action: ResolutionAction, artifactDir: string,
    planHash: string, sourceName: string, sourceKind: 'ticket' | 'custom' | undefined,
    links: { figmaLinks: string[]; uiDesignScreenshots: string[] }
  ): PlanArtifact {
    const { figmaLinks, uiDesignScreenshots } = links;
    const createdAt = new Date();
    const planPath = path.join(artifactDir, buildPlanArtifactFilename({ createdAt, hash: planHash, action, format: 'json' }));
    if (!fs.existsSync(artifactDir)) fs.mkdirSync(artifactDir, { recursive: true });
    this.writePlanFile(plan, planPath, figmaLinks, uiDesignScreenshots);
    this.writeManifest(planPath, action, planHash, sourceName, sourceKind, createdAt, figmaLinks);
    this.deleteStalePlanArtifacts(artifactDir, planHash, action, planPath);
    return { plan, action, path: planPath, fromCache: false };
  }

  private warnNoFigmaLinks(reason: 'no-links-found' | 'non-interactive-session'): void {
    appendToLogFile('WARN', `No Figma frame links found in ticket (${reason}) — Figma REST API design context injection will be skipped.`, 'figma-stage');
  }

  private warnIfNoFigmaLinks(options: PlannerOptions, figmaLinks: string[]): void {
    if (!this.isFigmaEnabled(options) || figmaLinks.length > 0) return;
    this.warnNoFigmaLinks(this.isInteractiveSession() ? 'no-links-found' : 'non-interactive-session');
  }

  async createPlanArtifact(
    ticket: TicketArtifact, options: PlannerOptions
  ): Promise<PlanArtifact & { planCorrelation?: PlanCorrelationResult }> {
    const cached = await this.tryReuseCachedPlan(ticket, options, path.dirname(ticket.path));
    if (cached) return cached;
    const { plan, sessionId, modelUsed, figmaLinks, planCorrelation }
      = await this.executePlanGeneration(ticket, options);
    this.warnIfNoFigmaLinks(options, figmaLinks);
    this.enrichPlanWithDirectoryConfigs(plan, options.repoDir ?? process.cwd());
    const result = this.persistTicketPlan(ticket, plan, options, figmaLinks);
    return { ...result, sessionId, modelUsed, planCorrelation };
  }

  private persistTicketPlan(
    ticket: TicketArtifact, plan: ResolutionPlan, options: PlannerOptions, figmaLinks: string[]
  ): PlanArtifact {
    return this.persistPlanArtifact(
      plan, options.action, path.dirname(ticket.path),
      hashPlanArtifactSources([ticket.ticketKey]), ticket.ticketKey, options.sourceKind,
      { figmaLinks, uiDesignScreenshots: options.uiDesignScreenshots ?? [] },
    );
  }

  private isFigmaEnabled(options: PlannerOptions): boolean {
    return options.figma === true || this.configService.get<boolean>('stages.plan.figma') === true;
  }

  private buildPlanGenerationOptions(ticket: TicketArtifact, options: PlannerOptions, figmaLinks: string[]) {
    return {
      action: options.action, ticketKey: ticket.ticketKey,
      affectedRepositories: options.affectedRepositories, onProgress: options.onProgress,
      figmaLinks, uiDesignScreenshots: options.uiDesignScreenshots, repoDir: options.repoDir,
      contextRepoDirs: options.contextRepoDirs,
      resumeProviderSessionId: options.resumeProviderSessionId,
      onProviderSessionId: options.onProviderSessionId,
      loadedSkills: options.loadedSkills,
      resolutionHistory: options.resolutionHistory,
    };
  }

  private async executePlanGeneration(ticket: TicketArtifact, options: PlannerOptions) {
    const figmaEnabled = this.isFigmaEnabled(options);
    const autoLinks = figmaEnabled ? extractFigmaLinks(ticket.content) : [];
    const { plan, sessionId, modelUsed, planCorrelation } = await this.generatePlan(
      ticket.content, this.buildPlanGenerationOptions(ticket, options, autoLinks)
    );
    const figmaLinks = figmaEnabled
      ? await resolvePostParseFigmaLinks(
          ticket.content, autoLinks,
          { allowPrompt: this.isInteractiveSession(), repoDir: options.repoDir, promptService: this.promptService }
        )
      : [];
    return { plan, sessionId, modelUsed, figmaLinks, planCorrelation };
  }

  async validateCachedPlan(planPath: string, repoDir?: string): Promise<void> {
    await this.validateLoadedPlan(this.readPlan(planPath), repoDir);
  }

  async loadPlanArtifact(ticketPath: string, action?: ResolutionAction, repoDir?: string): Promise<PlanArtifact> {
    const artifactDir = path.dirname(ticketPath);
    const sourceName = path.basename(ticketPath, '.md');
    const resolved = resolvePlanArtifactReference(sourceName, { artifactDir, action });
    const plan = this.readPlan(resolved.artifactPath);
    return this.resolveLoadedPlanAction(plan, resolved.artifactPath, action, repoDir);
  }

  private async resolveLoadedPlanAction(
    plan: ResolutionPlan, artifactPath: string, action?: ResolutionAction, repoDir?: string
  ): Promise<PlanArtifact> {
    const filename = path.basename(artifactPath);
    if (!action || plan.action === action) return this.buildLoadedArtifact(plan, artifactPath, repoDir);
    const resolvedAction = await this.resolveActionMismatch(plan.action, action, filename);
    if (resolvedAction === plan.action) return this.buildLoadedArtifact(plan, artifactPath, repoDir);
    throw new ValidationError(
      `Plan action '${plan.action}' in '${filename}' does not match requested '${action}'. `
      + `Re-run with --from plan to regenerate.`
    );
  }

  private async buildLoadedArtifact(
    plan: ResolutionPlan, artifactPath: string, repoDir?: string
  ): Promise<PlanArtifact> {
    await this.validateLoadedPlan(plan, repoDir);
    return { plan, action: plan.action, path: artifactPath, fromCache: true };
  }

  extractSummary(content: string): string {
    const match = /^#\s+[A-Z]+-\d+:\s+(.+)$/m.exec(content);
    return match ? match[1] : 'Implementation';
  }

  enrichPlanWithDirectoryConfigs(plan: ResolutionPlan, repoDir: string): void {
    this.stageAgentService.enrichPlanWithDirectoryConfigs(plan, repoDir);
  }

  private readPlan(planPath: string): ResolutionPlan {
    try {
      return parsePlanArtifact(fs.readFileSync(planPath, 'utf-8'), planPath);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new WorkflowParseError(error instanceof Error ? error.message : `Plan file is not valid: ${path.basename(planPath)}`);
    }
  }

  /**
   * Validate a plan loaded from disk against quality rules.
   * Violations are downgraded to plan.risks[] with a warning log.
   *
   * @throws ValidationError when the resolved directory does not exist on disk
   */
  private async resolveSkillRulesForPlan(): Promise<SkillQualityRule[]> {
    const skillIds = this.configService.get<string[]>('stages.plan.skills') ?? [];
    if (!skillIds.length) return [];
    const skills = await resolveSkills(skillIds, {
      interactive: this.isInteractiveSession(), stage: 'plan', promptService: this.promptService,
    });
    return collectQualityRules(skills);
  }

  private resolveRepoDirOrThrow(repoDir: string | undefined): string {
    const resolved = repoDir ?? process.cwd();
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new ValidationError(
        `Plan validation failed: '${resolved}' is not a valid directory. `
        + `Pass --repos with a local repository path.`
      );
    }
    return resolved;
  }

  private async getLoadedPlanViolations(
    plan: ResolutionPlan, repoDir: string
  ): Promise<Awaited<ReturnType<typeof validatePlanQualityWithLookups>>> {
    const testInfra = detectTestInfra(repoDir);
    const skillRules = await this.resolveSkillRulesForPlan();
    return await validatePlanQualityWithLookups({
      plan,
      source: 'loaded',
      affectedRepositories: plan.affectedRepositories,
      testInfra,
      skillRules,
      packageManager: detectPackageManager(repoDir),
      repoDir,
    });
  }

  private async validateLoadedPlan(plan: ResolutionPlan, repoDir?: string): Promise<void> {
    const resolvedRepoDir = this.resolveRepoDirOrThrow(repoDir);
    const violations = await this.getLoadedPlanViolations(plan, resolvedRepoDir);
    if (violations.length === 0) return;
    assertNoCriticalViolations(violations);
    const formatted = violations.map(v => `[${v.ruleId}] ${v.message}`);
    reportPlanQualityViolations(formatted, 'Plan quality violations (loaded plan)');
    plan.risks = [...(plan.risks ?? []), ...formatted.map(toQualityRisk)];
  }

  /**
   * Warn about a cached plan action mismatch and let the user pick the correct action.
   *
   * @param planAction - The action stored inside the cached plan file
   * @param requestedAction - The action requested by the caller
   * @returns The action the user selected
   * @throws ValidationError when the session is non-interactive
   */
  private async promptActionChoice(
    planAction: ResolutionAction, requestedAction: ResolutionAction
  ): Promise<ResolutionAction> {
    return this.promptService.select<ResolutionAction>({
      message: 'Which action should be used?',
      choices: [
        { name: `Use '${planAction}' (from cached plan)`, value: planAction },
        { name: `Use '${requestedAction}' (requested — may require re-running from plan stage)`, value: requestedAction },
      ],
      default: planAction,
    });
  }

  private async resolveActionMismatch(
    planAction: ResolutionAction, requestedAction: ResolutionAction, filename: string
  ): Promise<ResolutionAction> {
    this.presenter.outcome(
      'warning',
      `Cached plan action mismatch for ${filename}: plan contains '${planAction}', requested '${requestedAction}'.`,
    );
    if (!this.isInteractiveSession()) {
      throw new ValidationError(
        `Cached plan action mismatch: '${filename}' contains '${planAction}' but '${requestedAction}' was requested. `
        + `Re-run with --from plan to regenerate, or re-run interactively to choose.`
      );
    }
    return this.promptActionChoice(planAction, requestedAction);
  }

  private isInteractiveSession(): boolean {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY);
  }

  private removeArtifactAndManifest(filePath: string): void {
    fs.unlinkSync(filePath);
    const manifestPath = filePath.replace(/\.[^.]+$/, '.sources.json');
    if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
  }

  private deleteStalePlanArtifacts(
    artifactDir: string, sourceHash: string, action: ResolutionAction, retainedPlanPath: string
  ): void {
    if (!fs.existsSync(artifactDir)) return;
    const stalePattern = new RegExp(`^(?:\\d{4}-\\d{2}-\\d{2}-)?${sourceHash}-${action}-plan\\.json$`, 'i');
    for (const name of fs.readdirSync(artifactDir).filter(n => n.endsWith('.json'))) {
      if (!stalePattern.test(name)) continue;
      const siblingPath = path.join(artifactDir, name);
      if (siblingPath !== retainedPlanPath && fs.existsSync(siblingPath)) this.removeArtifactAndManifest(siblingPath);
    }
  }

  private async buildPlanContext(
    ticketContent: string, options: GeneratePlanOptions
  ): Promise<PlanGenerationContext> {
    const repoDir = options.repoDir ?? process.cwd();
    const testInfra = detectTestInfra(repoDir);
    const conventions = options.conventions ?? detectRepoConventions(repoDir);
    const discovery = this.resolveCorrelationDiscovery(ticketContent, repoDir, options);
    const skillRules = await this.resolveSkillRulesForPlan();
    const planOptions = { ...options, repoDir, conventions, ...discovery };
    const { toLoad, alreadyLoaded } = this.skipLoadedSkills(options);
    return {
      ticketContent, options: planOptions, testInfra, skillIds: toLoad, loadedSkillIds: alreadyLoaded, skillRules,
    };
  }

  private skipLoadedSkills(options: GeneratePlanOptions): { toLoad: string[]; alreadyLoaded: string[] } {
    const skillIds = this.configService.get<string[]>('stages.plan.skills') ?? [];
    const loadedSkills = options.resumeProviderSessionId ? options.loadedSkills ?? [] : [];
    const split = splitSkillsByLoaded(skillIds, loadedSkills);
    for (const id of split.alreadyLoaded) logSkippedSkill(id, 'planner', colors.cyan);
    return split;
  }

  private resolveCorrelationDiscovery(
    ticketContent: string, repoDir: string, options: GeneratePlanOptions
  ): { priorPlans: PriorPlanContext; planCorrelation: PlanCorrelationResult } {
    const { priorPlans, planCorrelation } = options;
    return priorPlans && planCorrelation
      ? { priorPlans, planCorrelation }
      : gatherPlanCorrelation(ticketContent, repoDir);
  }

  private async validateAttemptViolations(
    attempt: PlanResult, ctx: PlanGenerationContext
  ): Promise<PlanQualityViolations> {
    const violations = await this.validatePlanViolations(attempt.plan, ctx);
    violations.blocking.push(...this.findDelegationViolations(attempt, ctx));
    return violations;
  }

  private findDelegationViolations(attempt: PlanResult, ctx: PlanGenerationContext): PlanQualityViolation[] {
    if (ctx.investigation) {
      return findUnbackedFindings({
        findings: attempt.plan.risks ?? [], reports: ctx.investigation.reports,
        repoDir: ctx.options.repoDir ?? process.cwd(),
      });
    }
    return [
      findMissingRiskEvidenceDelegation(attempt.plan.risks, attempt.subAgentDispatches),
      findOutstandingPlanSubAgents(attempt.outstandingSubAgents),
    ].flatMap(violation => (violation ? [violation] : []));
  }

  private logOutstandingSubAgents(attempt: PlanResult): void {
    const count = attempt.outstandingSubAgents;
    if (count === undefined) {
      appendToLogFile('INFO', 'plan.subagents.outstanding count=unreported', 'plan-stage');
      return;
    }
    appendToLogFile(count > 0 ? 'WARN' : 'INFO', `plan.subagents.outstanding count=${count}`, 'plan-stage');
  }

  private logPersistedOutstandingSubAgents(attempt: PlanResult): void {
    if (!attempt.outstandingSubAgents) return;
    appendToLogFile('WARN', `plan.subagents.outstanding-persisted count=${attempt.outstandingSubAgents}`, 'plan-stage');
  }

  private logDelegationCount(attempt: PlanResult): void {
    if (attempt.subAgentDispatches === undefined) return;
    const required = requiredPlanDispatches(attempt.plan.risks);
    appendToLogFile(
      'INFO', `plan.delegation.count required=${required} seen=${attempt.subAgentDispatches}`, 'plan-stage',
    );
  }

  private async validatePlanViolations(
    plan: ResolutionPlan, ctx: PlanGenerationContext
  ): Promise<PlanQualityViolations> {
    const violations = await validatePlanQualityWithLookups({
      plan,
      affectedRepositories: ctx.options.affectedRepositories,
      testInfra: ctx.testInfra,
      skillRules: ctx.skillRules,
      packageManager: ctx.options.conventions?.packageManager,
      repoDir: ctx.options.repoDir,
    });
    return splitViolations(violations);
  }

  private withAdvisoryRisks(attempt: PlanResult, violations: string[]): PlanResult {
    return violations.length === 0 ? attempt : this.applyQualityViolationsToRisks(attempt, violations);
  }

  private applyQualityViolationsToRisks(attempt: PlanResult, violations: string[]): PlanResult {
    reportPlanQualityViolations(violations, 'Plan quality violations persisted after retry');
    const existingRisks = attempt.plan.risks ?? [];
    const risks = [...existingRisks, ...violations.map(toQualityRisk)];
    const plan = { ...attempt.plan, risks };
    return {
      ...attempt,
      plan: { ...plan, estimatedComplexity: estimatePlanComplexity(plan) },
    };
  }

  private buildStandardContext(ctx: PlanGenerationContext) {
    const { options: o, ticketContent, testInfra, skillIds } = ctx;
    return {
      ticketKey: o.ticketKey,
      summary: this.extractSummary(ticketContent),
      affectedRepositories: o.affectedRepositories,
      testInfra,
      conventions: o.conventions,
      priorPlans: o.priorPlans,
      planCorrelation: o.planCorrelation,
      crossRepoPatterns: o.crossRepoPatterns,
      figmaLinks: o.figmaLinks, uiDesignScreenshots: o.uiDesignScreenshots,
      reuseCandidates: o.reuseCandidates, skillNames: skillIds.length ? skillIds : undefined,
    };
  }

  private buildAgentPlanParams(ctx: PlanGenerationContext, feedback?: string[]) {
    const { options: o, ticketContent, testInfra, skillIds, loadedSkillIds } = ctx;
    return {
      action: o.action, issueContent: ticketContent, planQualityFeedback: feedback,
      ticketKey: o.ticketKey, affectedRepositories: o.affectedRepositories, testInfra,
      contextRepoDirs: o.contextRepoDirs, conventions: o.conventions, priorPlans: o.priorPlans,
      planCorrelation: o.planCorrelation,
      crossRepoPatterns: o.crossRepoPatterns, figmaLinks: o.figmaLinks, uiDesignScreenshots: o.uiDesignScreenshots,
      reuseCandidates: o.reuseCandidates, skillNames: skillIds.length ? skillIds : undefined,
      loadedSkillNames: loadedSkillIds.length ? loadedSkillIds : undefined,
      onProgress: o.onProgress, priorStageSummary: o.priorStageSummary,
      resumeProviderSessionId: o.resumeProviderSessionId, onProviderSessionId: o.onProviderSessionId,
      resolutionHistory: o.resolutionHistory, ...this.codeDelegationParams(ctx),
    };
  }

  private codeDelegationParams(ctx: PlanGenerationContext) {
    return ctx.investigation
      ? { delegation: 'code' as const, investigationReports: renderReportsSection(ctx.investigation) }
      : {};
  }

  private async generatePlanViaAgent(
    ctx: PlanGenerationContext, feedback?: string[]
  ): Promise<PlanResult> {
    try {
      return await this.stageAgentService.generatePlan(
        this.buildAgentPlanParams(ctx, ctx.investigation ? feedback : feedback && withDelegationReminder(feedback))
      );
    } catch (error) {
      return this.handleAgentPlanError(error, ctx, feedback);
    }
  }

  private isFallbackEligible(error: AiProviderError): boolean {
    if (error.category === 'rate-limit') return false;
    return error.message.includes('Failed to parse resolution plan')
      || error.message.includes('CLI finished without returning a result');
  }

  private async handleAgentPlanError(
    error: unknown, ctx: PlanGenerationContext, feedback?: string[]
  ): Promise<PlanResult> {
    if (!isAiProviderErrorLike(error)) throw error;
    if (!this.isFallbackEligible(error)) throw error;
    const agentProse = typeof error.details?.response === 'string' && error.details.response.trim()
      ? error.details.response
      : undefined;
    const sessionId = typeof error.details?.sessionId === 'string' ? error.details.sessionId : undefined;
    const repaired = await this.recoverPlanFromParseError(error, sessionId);
    if (repaired) return repaired;
    return this.executeFallbackCompletion(error, agentProse, sessionId, ctx, feedback);
  }

  private notifyFallback(error: unknown, fallbackReason: string, sessionId?: string): void {
    this.logFallbackDecision(error, { fallbackReason, sessionId });
    this.presenter.outcome(
      'warning',
      `Agent returned ${fallbackReason} — falling back to structured completion billed to the configured API key`,
    );
  }

  private isValidPlan(result: unknown): result is ResolutionPlan {
    const r = result as Partial<ResolutionPlan>;
    return Boolean(r?.action && r?.summary && Array.isArray(r?.steps));
  }

  private throwInvalidFallbackPlan(agentProse: string | undefined, result: unknown): never {
    throw new AiProviderError(
      'Fallback completion did not produce a valid resolution plan.'
      + ' Both agent and standard completion failed to return JSON.',
      { agentResponse: agentProse?.slice(0, 500), fallbackResult: result },
      true, 'parse'
    );
  }

  private buildFallbackContext(ctx: PlanGenerationContext, agentProse: string | undefined, feedback?: string[]) {
    return {
      ...this.buildStandardContext(ctx),
      planQualityFeedback: feedback,
      ...(agentProse ? { agentAnalysis: agentProse } : {}),
      ...(ctx.investigation ? { investigationReports: renderReportsSection(ctx.investigation) } : {}),
    };
  }

  private async executeFallbackCompletion(
    error: unknown, agentProse: string | undefined, sessionId: string | undefined,
    ctx: PlanGenerationContext, feedback?: string[]
  ): Promise<PlanResult> {
    const fallbackReason = agentProse ? 'prose' : 'no result';
    this.notifyFallback(error, fallbackReason, sessionId);
    const result = await this.aiService.generatePlan(
      ctx.options.action, ctx.ticketContent, this.buildFallbackContext(ctx, agentProse, feedback),
    );
    if (!this.isValidPlan(result)) this.throwInvalidFallbackPlan(agentProse, result);
    this.presenter.outcome('success', 'Fallback produced valid plan');
    return { plan: result, sessionId, ...this.readFallbackOutstandingSubAgents(error) };
  }

  private readFallbackOutstandingSubAgents(error: unknown): Pick<PlanResult, 'outstandingSubAgents'> {
    const { outstandingSubAgents } = isAiProviderErrorLike(error) && error.details
      ? readReportedSubAgentCounts(error.details)
      : {};
    return outstandingSubAgents === undefined ? {} : { outstandingSubAgents };
  }

  private async generatePlanAttempt(
    ctx: PlanGenerationContext, feedback?: string[]
  ): Promise<PlanResult> {
    if (this.stageAgentService.isEnabledForStage('plan')) {
      return this.generatePlanViaAgent(ctx, feedback);
    }
    const plan = await this.aiService.generatePlan(ctx.options.action, ctx.ticketContent, {
      ...this.buildStandardContext(ctx),
      planQualityFeedback: feedback,
    });
    return { plan };
  }
}
