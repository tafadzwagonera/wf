import { Injectable, Inject, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { colors } from '../common/presentation/theme';
import { DEFAULT_STALL_WINDOW, createStallTracker } from '../common/stall/stall-tracker';
import { createVerificationSkipCache, type VerificationSkipCache } from '../integrations/ai/adapters/verification-skip/verification-skip';
import { createFidelityPrefetch, type FidelityPrefetch } from '../agents/fidelity-prefetch/fidelity-prefetch';
import { mergeFidelityRerun } from '../agents/fidelity-prefetch/merge-fidelity-results';
import { violatesUppercaseDescription } from '../common/utils/commit-subject-case';
import { GitService } from '../integrations/git/git.service';
import { safeBranchNamePattern, sanitizeBranchNameInput, validateBranchNameInput } from '../integrations/git/branch-name';
import type { BranchInfo } from '../common/types/git.schema';
import type { StageRecordEntry } from '../common/types/session.schema';
import type { RecordsCallback } from '../common/types/agent.schema';
import { AiService, buildFindingsPrompt, findingsSystemPrompt, normalizeFileEntries, parseJsonResponse } from '../integrations/ai/ai.service';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import type { FindingsDocument } from '../common/types/ai.schema';
import type { StepVerificationSummary } from '../plan';
import {
  ImplementBackendSelection,
  ImplementerBackend,
  TicketArtifact,
  PlanArtifact,
  PlanProblem,
  ImplementerOptions,
  ResolutionAction,
  FindingsArtifact,
  ImplementerResult,
  VerificationOutcome,
  VerificationScript,
} from '../agents/interfaces';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { extractSummary, isRepoResolvable, slugify, truncateSlug, MAX_BRANCH_NAME_LENGTH } from '../agents/utils';
import {
  ConfigurationError, ExecutionError, GitError, InvalidBranchNameError, isAiProviderErrorLike, ValidationError,
} from '../common/utils/errors';
import { logSkippedSkill, resolveSkills, splitSkillsByLoaded } from '../skills';
import { TDD_SKILL_ID } from '../skills/skill-content';
import {
  appendDesignConformanceToRunFile, appendPlanProblemsToRunFile, formatBackendSelection,
  writeImplementVerificationRunFile,
} from '../common/utils/implement-verification';
import { splitDiffIntoFileSections } from '../common/utils/commit-diff-stat';
import type { DesignConformanceFinding } from '../common/types/design-conformance.schema';
import {
  UiDesignScreenshotConformanceService,
  type ConformanceCheckResult,
  buildDesignConformanceFixPrompt,
  diffPendingFindings,
  mergeDesignConformanceConfig,
} from '../agents/ui-design-screenshot-conformance.service';
import { getWfStateDir } from '../common/utils/wf-paths';
import { detectRepoConventions, formatRepoConventionsPromptSection } from '../common/utils/detect-repo-conventions';
import { resolveCommitPolicy, formatCommitPolicyPromptSection, type CommitPolicy } from '../common/utils/implement-commit-policy';
import { runPostPullDependencyInstall } from '../common/utils/post-pull-install';
import { updatePlanArtifactManifestSourceBranch } from '../common/utils/plan-artifact';
import { isRemoteBranch, promptForSourceBranch } from '../common/utils/source-branch-prompt';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { truncateLogText } from '../integrations/ai/log-text';
import {
  PlanStepVerificationService,
  stripRepoNamePrefix,
  StepAssessmentExhaustedError,
  type PlanStepVerificationRunParams,
  type StepVerificationModeDirective,
} from '../agents/plan-step-verification.service';
import { StepSpecFidelityService, type AssessableStep } from '../agents/step-spec-fidelity.service';
import type { StepFidelityFailure, StepFidelityFinding, StepFidelityVerificationResult } from '../common/types/step-spec-fidelity.schema';
import { FigmaStageService, UiDesignScreenshotsStageService, type FigmaResolveResult } from '../review';
import { buildFigmaContextSection } from '../integrations/ai/prompt-fragments';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { NormalizedVerificationConditionsConfig } from '../config/wf-config-loader';
import { resolveDefaultStageBackend } from '../config/stage-backend-defaults';
import { resolveNestedBlockBackend } from '../config/nested-block-backend';
import type {
  WfAiProviderConfig, WfAiProviderName, WfBackendMode, WfImplementStageConfig, WfPlanStepVerificationConfig,
} from '../common/types/config.schema';
import { filterVerificationStepsForRepo, loadVerificationManifest, mergeVerificationSteps, normalizeTargetedStepCommand, type VerificationStep } from '../common/utils/verification-manifest';
import { dropBashDenialReports } from '../agents/implementation-completion/bash-denial-report';
import { warnIfImplementationIncomplete } from '../agents/implementation-completion/completion-guard';
import {
  buildSkippedPhaseResult, formatPhaseFailure, mergePhaseResults, narrowPlanToPhase, resolvePhaseScopes,
  type PhaseScope, type PhaseStep,
} from '../agents/implementation-phases/phase-plan';
import { isPhaseSatisfied } from '../agents/implementation-phases/phase-satisfaction';
import { listChangedFilesSince } from '../integrations/ai/adapters/shared-routing';
import { readHeadContent } from '../integrations/ai/adapters/bash-file-changes';
import { AnthropicAgentAdapter } from '../integrations/ai/adapters/anthropic-agent.adapter';
import { OpenAIAgentAdapter } from '../integrations/ai/adapters/openai-agent.adapter';
import { ClaudeCliAdapter } from '../integrations/ai/adapters/claude-cli.adapter';
import { CodexCliAdapter } from '../integrations/ai/adapters/codex-cli.adapter';
import { executeWithCatch, executeAsyncWithCatch } from '../common/utils/execute-with-catch';
import { PromptService } from '../common/presentation/prompt.service';
import { InvestigationService, implementProfile, renderReportsSection } from '../investigation';
import type { Claim, InvestigationReport, InvestigationRun, InvestigationTarget } from '../investigation';
import { resolveDelegationMode } from '../common/types/investigation.types';
import { formatPlanRisks } from '../common/utils/plan-risk';

interface FileResolution {
  repoName: string;
  repoDir: string;
  repoFiles: string[];
  contextFiles: string[];
}

const toAffectedFilePaths = (affectedFiles?: Parameters<typeof normalizeFileEntries>[0]): string[] =>
  normalizeFileEntries(affectedFiles ?? []).map(entry => entry.filePath);

type NormalizedEntry = ReturnType<typeof normalizeFileEntries>[number];

type CheckoutFeatureBranchParams = {
  branchName: string;
  sourceBranch: string;
  interactive: boolean;
  cwd: string | undefined;
  patternOverride?: string;
};

type ConformanceLoopState = { passedPaths: Set<string>; skippedInLastRound: string[] };

const defaultPrefixMapping: Record<ResolutionAction, string> = {
  feature: 'feature',
  fix: 'bugfix',
  investigate: 'chore',
};

export const DEFAULT_FIDELITY_CONCURRENCY = 2;

const REPO_RELATIVE_PATH_PATTERN = /\b(?:src|test|lib|app)\//i;

type PlanStepVerificationSkipReason = 'disabled' | 'no-changes' | 'no-assessed-steps' | 'new-repo' | 'low-complexity';

type ExecuteBackendAdapterArgs = {
  ticket: TicketArtifact;
  planArtifact: PlanArtifact;
  options: ImplementerOptions;
  resolved: FileResolution;
  onVerificationStart?: () => void;
  assumptionEvidence?: string;
};

type AdapterCaptureResult = {
  adapterResult?: {
    sessionId?: string;
    verificationOutcomes: VerificationOutcome[];
    passCount?: number;
    modelsUsed?: string[];
    planProblems?: PlanProblem[];
  };
  error?: unknown;
};

interface AssessorTarget {
  assessorProvider?: WfAiProviderName;
  assessorModel?: string;
  assessorBackend?: WfBackendMode;
}

type PlannedStep = { text: string; intent?: string | null };

/** Longest plan-problem text printed to the terminal; unmeasured default. */
const planProblemNoticeMax = 160;

/** Plan-problem text is capped at 500 characters upstream, so the log keeps all of it. */
const planProblemLogMax = 500;

const summariseNoticeText = (text: string): string => {
  const trimmed = text.trim();
  const firstSentence = /^.*?[.!?](?=\s|$)/s.exec(trimmed)?.[0] ?? trimmed;
  return truncateLogText(firstSentence, planProblemNoticeMax);
};

const toAssessableStep = (index: number, { text, intent }: PlannedStep, report?: PlanProblem): AssessableStep => ({
  index,
  text,
  ...(intent && { intent }),
  ...(report && { planProblem: { reason: report.reason, instead: report.instead } }),
});

const toPlanProblemRecords = (planProblems: PlanProblem[]): StageRecordEntry[] =>
  planProblems.map(problem => ({
    kind: 'plan-problem',
    repo: null,
    stepIndex: problem.step,
    text: `${problem.reason} | instead: ${problem.instead}`,
    at: new Date().toISOString(),
  }));

const toDeviationRecords = (stepIndex: number, findings: StepFidelityFinding[]): StageRecordEntry[] =>
  findings.map(finding => ({
    kind: 'deviation',
    repo: null,
    stepIndex,
    text: `${finding.claim} | ${finding.deviation}`,
    at: new Date().toISOString(),
  }));

type PlanProblemLedger = {
  add: (problems?: PlanProblem[]) => void;
  forStep: (planStepNumber: number) => PlanProblem | undefined;
  all: () => PlanProblem[];
};

const createPlanProblemLedger = (initial: PlanProblem[]): PlanProblemLedger => {
  const byStep = new Map<number, PlanProblem>();
  const add = (problems: PlanProblem[] = []): void => {
    for (const problem of problems) {
      if (!byStep.has(problem.step)) byStep.set(problem.step, problem);
    }
  };
  add(initial);
  return { add, forStep: planStepNumber => byStep.get(planStepNumber), all: () => [...byStep.values()] };
};

const buildPlanStepNumbers = (filteredSteps: PlannedStep[], assessedSteps: PlannedStep[]): number[] =>
  assessedSteps.map(step => filteredSteps.indexOf(step) + 1);

type StepNumberingBasis = { localSteps: PhaseStep[]; originalSteps: PhaseStep[] };

const toOriginalIndex = (basis: StepNumberingBasis, localIndex: number): number => {
  const originalIndex = basis.originalSteps.indexOf(basis.localSteps[localIndex]);
  return originalIndex === -1 ? localIndex : originalIndex;
};

const toOriginalSummary = (summary: StepVerificationSummary, basis: StepNumberingBasis): StepVerificationSummary => ({
  ...summary,
  assessments: summary.assessments.map(item => ({ ...item, index: toOriginalIndex(basis, item.index) })),
});

const toOriginalStepNumbering = (result: ImplementerResult, basis: StepNumberingBasis): ImplementerResult => {
  if (result.type !== 'implementation') return result;
  const { stepVerification, planProblems } = result;
  return {
    ...result,
    ...(stepVerification && { stepVerification: toOriginalSummary(stepVerification, basis) }),
    ...(planProblems && {
      planProblems: planProblems.map(problem => ({ ...problem, step: toOriginalIndex(basis, problem.step - 1) + 1 })),
    }),
  };
};

const formatPlanProblemAnnotation = (report: PlanProblem): string => [
  `[IMPLEMENTER REPORTED PLAN PROBLEM - plan step ${report.step}]`,
  `Reason: ${report.reason}`,
  `Done instead: ${report.instead}`,
  'Accept the alternative when it satisfies the step purpose; do not demand literal conformance.',
].join('\n');

const collectPlanProblemReports = (
  indices: number[], planStepNumbers: number[], ledger: PlanProblemLedger,
): Map<number, PlanProblem> => {
  const reports = new Map<number, PlanProblem>();
  for (const index of indices) {
    const report = ledger.forStep(planStepNumbers[index]);
    if (report) reports.set(index, report);
  }
  return reports;
};

const annotateWithPlanProblem = (text: string, report?: PlanProblem): string =>
  report ? `${text}\n\n${formatPlanProblemAnnotation(report)}` : text;

const toPlannedSteps = ({ plan }: PlanArtifact): PlannedStep[] =>
  plan.steps.map(step => ({ text: step.description, intent: step.intent }));

const scopePlanToSteps = (planArtifact: PlanArtifact, steps: PlannedStep[]): PlanArtifact => ({
  ...planArtifact,
  plan: {
    ...planArtifact.plan,
    steps: steps.map(step => ({ description: step.text, ...(typeof step.intent === 'string' && { intent: step.intent }) })),
  },
});

type PhaseRunArgs = {
  ticket: TicketArtifact;
  planArtifact: PlanArtifact;
  scopes: PhaseScope[];
  originalSteps: PlannedStep[];
  filteredSteps: PlannedStep[];
  options: ImplementerOptions;
  branchName: string | null;
  resolved: FileResolution;
  preCheck?: AssumptionPreCheck;
};

type BackendRunArgs = {
  ticket: TicketArtifact;
  planArtifact: PlanArtifact;
  options: ImplementerOptions;
  branchName: string | null;
  resolved: FileResolution;
  steps: PlannedStep[];
  assumptionEvidence?: string;
};

type AssumptionPreCheck = { section: string; problems: PlanProblem[] };

const buildAssumptionInput = (
  { plan }: PlanArtifact, { originalSteps, scopedSteps }: { originalSteps: PlannedStep[]; scopedSteps: PlannedStep[] },
): string => {
  const stepLines = scopedSteps.map(step => `${originalSteps.indexOf(step) + 1}. ${step.text}`);
  return [
    `Summary: ${plan.summary}`,
    `Steps:\n${stepLines.join('\n')}`,
    `Risks:\n${formatPlanRisks(plan.risks).join('\n')}`,
    `Files:\n${toAffectedFilePaths(plan.affectedFiles).join('\n')}`,
  ].join('\n\n');
};

const logUnusableReport = (reportId: string, reason: 'unknown-claim' | 'no-evidence'): PlanProblem[] => {
  appendToLogFile('WARN', `implement.precheck.unusable report=${reportId} reason=${reason}`, 'implement-precheck');
  return [];
};

const toPreCheckProblems = (
  report: InvestigationReport, { claims, stepNumbers }: { claims: Claim[]; stepNumbers: number[] },
): PlanProblem[] => {
  const claim = claims.find(candidate => candidate.id === report.claimId);
  const [evidence] = report.evidence;
  if (!claim) return logUnusableReport(report.id, 'unknown-claim');
  if (!evidence) return logUnusableReport(report.id, 'no-evidence');
  for (const step of claim.steps.filter(candidate => !stepNumbers.includes(candidate))) {
    appendToLogFile('WARN', `implement.precheck.step-dropped step=${step} claim=${claim.id}`, 'implement-precheck');
  }
  return claim.steps.filter(step => stepNumbers.includes(step)).map(step => {
    appendToLogFile('INFO', `implement.precheck.refuted step=${step} claim=${claim.id}`, 'implement-precheck');
    return {
      step,
      reason: `${evidence.file}:${evidence.line} shows ${report.summary}`,
      instead: `Follow the evidence: ${report.summary}`,
    };
  });
};

const summarisePreCheck = (
  { claims, reports }: InvestigationRun, stepNumbers: number[],
): AssumptionPreCheck | undefined => {
  if (claims.length === 0) {
    appendToLogFile('INFO', 'implement.precheck.skipped reason=no-claims-identified', 'implement-precheck');
    return undefined;
  }
  const refutedReports = reports.filter(report => report.verdict === 'refuted');
  const problems = refutedReports.flatMap(report => toPreCheckProblems(report, { claims, stepNumbers }));
  appendToLogFile(
    'INFO',
    `implement.precheck.done claims=${claims.length} refuted=${refutedReports.length} problems=${problems.length}`,
    'implement-precheck',
  );
  return { section: renderReportsSection({ reports, claims }), problems };
};

type FinalizeArgs = Omit<PlanStepVerificationArgs, 'ledger'> & {
  originalSteps: PlannedStep[];
  preCheck?: AssumptionPreCheck;
};

type BackendRun = { result: ImplementerResult; baseline: RunStart['baseline'] };

type PhaseRun = {
  result: Extract<ImplementerResult, { type: 'implementation' }>;
  baseline: { sha: string; branch: string } | null;
};

type VerificationRunParamsArgs = {
  ticket: TicketArtifact;
  scopedPlan: PlanArtifact;
  options: ImplementerOptions;
  resolved: FileResolution;
  assessedSteps: PlannedStep[];
  planStepNumbers: number[];
  planProblemLedger: PlanProblemLedger;
  sessionId: string;
  stallWindow: number;
  modeDirective?: StepVerificationModeDirective;
  assessorProvider?: WfAiProviderName;
  assessorModel?: string;
  assessorBackend?: WfBackendMode;
  baseline: { sha: string; branch: string } | null;
  verificationOutcomes: VerificationOutcome[];
  commitPolicy: CommitPolicy;
  refreshSteps?: (indices: number[]) => Promise<Map<number, string>>;
  getSuppressed?: () => number;
};

const annotateStepTexts = (steps: AssessableStep[], reports: Map<number, PlanProblem>): Map<number, string> =>
  new Map(steps.map(step => [step.index, annotateWithPlanProblem(step.text, reports.get(step.index))]));

type RunStart = {
  baseline: { sha: string; branch: string } | null;
  changeSignature: string;
};

type PlanStepVerificationArgs = {
  ticket: TicketArtifact;
  scopedPlan: PlanArtifact;
  options: ImplementerOptions;
  resolved: FileResolution;
  filteredSteps: PlannedStep[];
  result: ImplementerResult;
  baseline: { sha: string; branch: string } | null;
  ledger: PlanProblemLedger;
};

type FidelityRefresherArgs = {
  originalSteps: PlannedStep[];
  repoDir: string;
  baseRef?: string;
  assessorTarget?: AssessorTarget;
  concurrency: number;
  planStepNumbers: number[];
  planProblemLedger: PlanProblemLedger;
  onRecords?: RecordsCallback;
};

type FidelityRefresher = {
  refresh: (indices: number[]) => Promise<Map<number, string>>;
  getSuppressed: () => number;
};

type EnrichStepsArgs = {
  steps: AssessableStep[];
  reports: Map<number, PlanProblem>;
  repoDir: string;
  baseRef?: string;
  raised: Map<string, number>;
  onSuppressed: () => void;
  assessorTarget?: AssessorTarget;
  concurrency: number;
  onBlocking?: (stepIndex: number, findings: StepFidelityFinding[]) => void;
  usePrefetch?: boolean;
};

@Injectable()
export class ImplementerAgent {
  @Inject(CliPresenter)
  private readonly presenter: CliPresenter;

  @Optional()
  @Inject(UiDesignScreenshotsStageService)
  private readonly uiDesignScreenshotsStageService?: UiDesignScreenshotsStageService;

  @Optional()
  @Inject(UiDesignScreenshotConformanceService)
  private readonly designConformanceService?: UiDesignScreenshotConformanceService;

  private planStepVerificationPassCount = 0;

  private verificationPassOffset = 0;

  private verificationSkipCache: VerificationSkipCache | undefined;

  private fidelityPrefetch: FidelityPrefetch<StepFidelityVerificationResult> | undefined;

  private latestRunArtifactPath: string | undefined;

  private latestUiDesignScreenshotPaths: string[] | undefined;
  private latestResolvedSkills: string[] | undefined;

  constructor(
    private readonly configService: ConfigService,
    private readonly gitService: GitService,
    private readonly aiService: AiService,
    private readonly stageAgentService: StageAgentService,
    private readonly planStepVerification: PlanStepVerificationService,
    private readonly stepSpecFidelity: StepSpecFidelityService,
    private readonly figmaStageService: FigmaStageService,
  ) {}

  @Inject(PromptService)
  private readonly promptService: PromptService;

  @Inject(InvestigationService)
  private readonly investigationService: InvestigationService;

  /**
   * Executes the implementation plan for the given ticket.
   * Generates a branch name, then delegates the entire generate-and-verify loop
   * to the appropriate agent adapter (Anthropic or OpenAI).
   *
   * For investigate actions, calls the AI to generate structured findings
   * and saves a findings artifact instead.
   *
   * @param ticket - The fetched ticket artifact containing key and content
   * @param planArtifact - The generated plan artifact with steps and metadata
   * @param options - Implementation options; `additionalRepoDirs` threads sibling
   *   repo paths as read-only context (writes stay scoped to `repoDir`)
   * @returns An ImplementerResult: either an implementation with branchName or an investigation artifact
   */
  private async prepareImplementationPlan(
    ticket: TicketArtifact, planArtifact: PlanArtifact, options: ImplementerOptions,
  ): Promise<PhaseRunArgs> {
    this.printImplementationHeader(options);
    this.validateImplementationScope(planArtifact, options.repoDir, options.allowMultiRepoScope);
    const branchName = await this.handleBranchWorkflow(ticket, planArtifact, options);
    const resolved = this.resolveFiles(planArtifact, options);
    const originalSteps = toPlannedSteps(planArtifact);
    const filteredSteps = this.filterStepsForRepo(originalSteps, resolved.repoFiles, resolved.repoName);
    this.logPlanSteps(filteredSteps.map(step => step.text));
    const preCheck = await this.runAssumptionPreCheck({
      planArtifact, originalSteps, scopedSteps: filteredSteps, repoDir: options.repoDir ?? process.cwd(),
    });
    const scopes = resolvePhaseScopes(originalSteps, filteredSteps, planArtifact.plan.phases ?? []);
    const phaseArgs: PhaseRunArgs = {
      ticket, planArtifact: scopePlanToSteps(planArtifact, filteredSteps), scopes, originalSteps, filteredSteps,
      options, branchName, resolved, preCheck,
    };
    return phaseArgs;
  }

  private resolveInvestigationTarget(): InvestigationTarget {
    const backend = this.configService.get<WfBackendMode>('stages.implement.backend', 'agent');
    const hasStageOverride = this.configService.get('stages.implement.provider')
      || this.configService.get('stages.implement.model');
    if (!hasStageOverride) return { backend };
    const { provider, model } = this.stageAgentService.resolveTargetForStage('implement');
    return { backend, providerOverride: provider, modelOverride: model };
  }

  private async runAssumptionPreCheck(opts: {
    planArtifact: PlanArtifact; originalSteps: PlannedStep[]; scopedSteps: PlannedStep[]; repoDir: string;
  }): Promise<AssumptionPreCheck | undefined> {
    const delegation = this.configService.get('stages.implement.delegation');
    if (resolveDelegationMode({ delegation }) !== 'code') return undefined;
    const { plan } = opts.planArtifact;
    if (!plan.risks?.length && toAffectedFilePaths(plan.affectedFiles).length === 0) {
      appendToLogFile('INFO', 'implement.precheck.skipped reason=no-claims', 'implement-precheck');
      return undefined;
    }
    const stepNumbers = opts.scopedSteps.map(step => opts.originalSteps.indexOf(step) + 1);
    return this.investigateAssumptions({
      input: buildAssumptionInput(opts.planArtifact, opts), repoDir: opts.repoDir, stepNumbers,
    });
  }

  private async investigateAssumptions(
    { input, repoDir, stepNumbers }: { input: string; repoDir: string; stepNumbers: number[] },
  ): Promise<AssumptionPreCheck | undefined> {
    appendToLogFile('INFO', 'implement.precheck.start', 'implement-precheck');
    try {
      const run = await this.investigationService.run({
        profile: implementProfile, input, repoDir, logContext: 'implement-precheck',
        concurrency: this.configService.get<number>('stages.implement.investigation.concurrency'),
        target: this.resolveInvestigationTarget(),
      });
      return summarisePreCheck(run, stepNumbers);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendToLogFile('WARN', `implement.precheck.failed error=${message}`, 'implement-precheck');
      return undefined;
    }
  }

  async execute(
    ticket: TicketArtifact,
    planArtifact: PlanArtifact,
    options: ImplementerOptions
  ): Promise<ImplementerResult> {
    if (planArtifact.action === 'investigate') return this.executeInvestigation(ticket, planArtifact);

    this.resetRunCounters();
    this.verificationSkipCache = createVerificationSkipCache({
      getChangeSignature: () => this.gitService.getChangeSignature(options.repoDir),
    });
    const phaseArgs = await this.prepareImplementationPlan(ticket, planArtifact, options);
    const run = await this.runScopedBackend(phaseArgs);
    return this.verifyAndFinalize({
      ticket, scopedPlan: phaseArgs.planArtifact, options, resolved: phaseArgs.resolved,
      filteredSteps: phaseArgs.filteredSteps, originalSteps: phaseArgs.originalSteps,
      preCheck: phaseArgs.preCheck, ...run
    });
  }

  private runScopedBackend(args: PhaseRunArgs): Promise<BackendRun> {
    const { ticket, planArtifact, scopes, options, branchName, resolved, filteredSteps, preCheck } = args;
    return scopes.length > 0
      ? this.runPhases(args)
      : this.runBackend({
          ticket, planArtifact, options, branchName, resolved, steps: filteredSteps,
          assumptionEvidence: preCheck?.section,
        });
  }

  private async runPhases(args: PhaseRunArgs): Promise<BackendRun> {
    const finished: string[] = [];
    const runs: PhaseRun[] = [];
    for (const [index, scope] of args.scopes.entries()) {
      const previous = index > 0 ? runs.at(-1) : undefined;
      if (previous && await this.isPhaseAlreadySatisfied(args, scope, previous.baseline)) {
        appendToLogFile('INFO', `implement.phase.skipped reason=already-satisfied label=${scope.phase.label}`, 'implement-phase');
        runs.push({ result: buildSkippedPhaseResult(previous.result), baseline: previous.baseline });
        finished.push(scope.phase.label);
        continue;
      }
      runs.push(await this.runPhase(args, scope, finished));
      finished.push(scope.phase.label);
    }
    const last = runs.at(-1);
    if (!last) throw new Error('scopes is non-empty but no runs were created');
    const previous = runs.slice(0, -1).map(run => run.result);
    const merged = mergePhaseResults(previous, last.result);
    return { result: { ...merged, finishedPhases: finished }, baseline: runs[0].baseline };
  }

  private isPhaseAlreadySatisfied(args: PhaseRunArgs, scope: PhaseScope, baseline: PhaseRun['baseline']): Promise<boolean> {
    const { repoDir } = args.options;
    if (!repoDir) return Promise.resolve(false);
    const cfg = this.configService.get<WfPlanStepVerificationConfig>('stages.implement.planStepVerification');
    if (cfg?.enabled === false) return Promise.resolve(false);
    const assessorTarget = this.resolveAssessorTarget(cfg);
    this.logAssessorBackend(cfg, assessorTarget.assessorBackend);
    const concurrency = this.resolveFidelityConcurrency(args.options, cfg);
    return isPhaseSatisfied({
      scope, repoDir, repoName: args.resolved.repoName,
      affectedRepositories: args.planArtifact.plan.affectedRepositories ?? [],
      listChangedFiles: dir => listChangedFilesSince(dir, baseline?.sha ?? 'HEAD'),
      verifyAll: (steps, dir) => this.stepSpecFidelity.verifyAll(stripRepoNamePrefix(steps, dir), dir, {
        baseRef: baseline?.sha, assessorTarget, concurrency,
      }),
    });
  }

  private async runPhase(args: PhaseRunArgs, scope: PhaseScope, finished: string[]): Promise<PhaseRun> {
    const { ticket, planArtifact, options, branchName, resolved } = args;
    appendToLogFile('INFO', `implement.phase.start label=${scope.phase.label} steps=${scope.steps.length}`, 'implement-phase');
    const run = await this.runBackend({
      ticket, planArtifact: narrowPlanToPhase(planArtifact, scope), options, branchName, resolved, steps: scope.steps,
      assumptionEvidence: args.preCheck?.section,
    });
    const result = await this.verifyPhase(args, scope, run).catch((error: unknown) => {
      if (error instanceof ExecutionError && error.message.includes('returned no implementation')) {
        const message = this.formatPhaseFailureFor(args, scope, { cause: error.message, finished });
        throw new ExecutionError(message, { cause: error });
      }
      throw error;
    });
    this.warnIfPhaseIncomplete(scope, result);
    return { result, baseline: run.baseline };
  }

  private formatPhaseFailureFor(
    args: PhaseRunArgs, scope: PhaseScope, outcome: { cause: string; finished: string[] },
  ): string {
    return formatPhaseFailure({
      phase: scope.phase, cause: outcome.cause, finished: outcome.finished, planPath: args.planArtifact.path,
      repoName: args.options.repoDir ? path.basename(args.options.repoDir) : undefined,
    });
  }

  private async verifyPhase(args: PhaseRunArgs, scope: PhaseScope, run: BackendRun): Promise<PhaseRun['result']> {
    const { result } = run;
    if (result.type !== 'implementation') throw new ExecutionError(`Phase "${scope.phase.label}" returned no implementation`);
    const ledger = createPlanProblemLedger(result.planProblems ?? []);
    const verified = await this.applyPlanStepVerification({
      ticket: args.ticket, scopedPlan: narrowPlanToPhase(args.planArtifact, scope), options: args.options,
      resolved: args.resolved, filteredSteps: scope.steps, result, baseline: run.baseline,
      ledger,
    });
    if (verified.type !== 'implementation') throw new ExecutionError(`Phase "${scope.phase.label}" returned no implementation`);
    const translated = toOriginalStepNumbering(
      { ...verified, planProblems: ledger.all() },
      { localSteps: scope.steps, originalSteps: args.originalSteps },
    );
    if (translated.type !== 'implementation') throw new ExecutionError(`Phase "${scope.phase.label}" returned no implementation`);
    return translated;
  }

  private warnIfPhaseIncomplete(scope: PhaseScope, result: ImplementerResult): void {
    for (const warning of warnIfImplementationIncomplete(result)) {
      this.presenter.agentLine('implement-phase', `Phase "${scope.phase.label}": ${warning}`, 'warning');
    }
  }

  private async verifyAndFinalize(args: FinalizeArgs): Promise<ImplementerResult> {
    const { result, originalSteps, preCheck, ...verificationArgs } = args;
    const ledger = createPlanProblemLedger(result.type === 'implementation' ? result.planProblems ?? [] : []);
    const phased = result.type === 'implementation' && result.finishedPhases !== undefined;
    const verified = phased ? result : await this.applyPlanStepVerification({ ...verificationArgs, result, ledger });
    await this.runDesignConformanceCheck({ ...verificationArgs, result: verified });
    const withProblems = verified.type === 'implementation' ? { ...verified, planProblems: ledger.all() } : verified;
    const final = phased
      ? withProblems
      : toOriginalStepNumbering(withProblems, { localSteps: args.filteredSteps, originalSteps });
    return this.finalizePlanProblems(this.mergePreCheckProblems(final, preCheck));
  }

  private mergePreCheckProblems(result: ImplementerResult, preCheck?: AssumptionPreCheck): ImplementerResult {
    if (!preCheck?.problems.length || result.type !== 'implementation') return result;
    const merged = createPlanProblemLedger(result.planProblems ?? []);
    merged.add(preCheck.problems);
    return { ...result, planProblems: merged.all() };
  }

  private async runDesignConformanceCheck(args: Omit<PlanStepVerificationArgs, 'ledger'>): Promise<void> {
    const paths = this.latestUiDesignScreenshotPaths;
    const requested = args.options.designConformanceRequested;
    const cfg = this.loadDesignConformanceConfig(requested);
    if (!this.designConformanceService || !cfg?.enabled) return;
    if (!paths?.length) return this.logDesignConformanceSkipped('the plan artifact lists no uiDesignScreenshots');
    if (args.result.type !== 'implementation') return;
    try {
      const state: ConformanceLoopState = { passedPaths: new Set(), skippedInLastRound: [] };
      const findings = await this.runDesignConformanceLoop(args, cfg, state);
      const regressions = await this.recheckSkippedScreenshots(args, state.skippedInLastRound);
      this.reportDesignConformance([...findings, ...regressions]);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      this.presenter.agentLine('design-check', `check failed: ${cause}`, 'warning');
      appendToLogFile('WARN', `design-check.unexpected cause=${cause}`, 'design-check');
    }
  }

  private async runDesignConformanceLoop(
    args: Omit<PlanStepVerificationArgs, 'ledger'>, cfg: NonNullable<WfImplementStageConfig['designConformance']>,
    state: ConformanceLoopState,
  ): Promise<DesignConformanceFinding[]> {
    const stallWindow = cfg.stallWindow ?? DEFAULT_STALL_WINDOW;
    const stallTracker = createStallTracker({ window: stallWindow });
    let sessionId = this.implementationSessionId(args.result);
    let previous: DesignConformanceFinding[] | undefined;
    for (let round = 1; ; round += 1) {
      const findings = await this.checkConformanceRound(args, { round, state });
      if (!findings) return previous ?? [];
      const pending = previous ? diffPendingFindings(previous, findings) : findings;
      previous = findings;
      this.logDesignConformancePending(pending.length, round);
      const stalled = stallTracker.record({ metric: pending.length }) === 'window';
      if (pending.length === 0 || stalled || !sessionId) return findings;
      sessionId = await this.resumeForDesignFix(args, { pending, round, stallWindow }, sessionId);
      if (!sessionId) return findings;
    }
  }

  private implementationSessionId(result: ImplementerResult): string | undefined {
    return result.type === 'implementation' ? result.sessionId : undefined;
  }

  private logDesignConformancePending(count: number, round: number): void {
    appendToLogFile('INFO', `design-check.round.pending count=${count} round=${round}`, 'design-check');
  }

  private async resumeForDesignFix(
    args: Omit<PlanStepVerificationArgs, 'ledger'>,
    promptArgs: Parameters<typeof buildDesignConformanceFixPrompt>[0], sessionId: string,
  ): Promise<string | undefined> {
    const prompt = buildDesignConformanceFixPrompt(promptArgs);
    const fix = await this.runVerificationFixRound(
      args.ticket, args.scopedPlan, args.options, args.resolved, prompt, sessionId,
    );
    return fix.sessionId;
  }

  private async checkConformanceRound(
    args: Omit<PlanStepVerificationArgs, 'ledger'>, roundState: { round: number; state: ConformanceLoopState },
  ): Promise<DesignConformanceFinding[] | undefined> {
    const { round, state } = roundState;
    const service = this.designConformanceService;
    if (!service) return [];
    appendToLogFile('INFO', `design-check.round.start round=${round}`, 'design-check');
    try {
      state.skippedInLastRound = [...state.passedPaths];
      const { findings, passedPaths } = await this.requestConformanceCheck(service, args, {
        paths: this.latestUiDesignScreenshotPaths ?? [], passedPaths: state.skippedInLastRound,
      });
      for (const passedPath of passedPaths) state.passedPaths.add(passedPath);
      return findings;
    } catch (error) {
      this.logConformanceRoundFailure(round, error);
      return undefined;
    }
  }

  private logConformanceRoundFailure(round: number, error: unknown): void {
    const cause = error instanceof Error ? error.message : String(error);
    this.presenter.agentLine('design-check', `round ${round} failed: ${cause}`, 'warning');
    appendToLogFile('WARN', `design-check.round.failed round=${round} cause=${cause}`, 'design-check');
  }

  private async recheckSkippedScreenshots(
    args: Omit<PlanStepVerificationArgs, 'ledger'>, skipped: string[],
  ): Promise<DesignConformanceFinding[]> {
    const service = this.designConformanceService;
    if (!service || skipped.length === 0) return [];
    const message = `final recheck of ${skipped.length} screenshot(s) that passed in an earlier round`;
    this.presenter.agentLine('design-check', `${message}`, 'muted');
    appendToLogFile('INFO', `design-check.final-recheck count=${skipped.length}`, 'design-check');
    try {
      return (await this.requestConformanceCheck(service, args, { paths: skipped, passedPaths: [] })).findings;
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      this.presenter.agentLine('design-check', `final recheck failed: ${cause}`, 'warning');
      appendToLogFile('WARN', `design-check.final-recheck.failed cause=${cause}`, 'design-check');
      return [];
    }
  }

  private async requestConformanceCheck(
    service: UiDesignScreenshotConformanceService, args: Omit<PlanStepVerificationArgs, 'ledger'>,
    request: { paths: string[]; passedPaths: string[] },
  ): Promise<ConformanceCheckResult> {
    const { paths, passedPaths } = request;
    const diff = await this.collectConformanceDiff(args, paths.length);
    return service.check({
      paths, passedPaths, requested: args.options.designConformanceRequested, repoDir: args.options.repoDir, ...diff,
    });
  }

  private loadDesignConformanceConfig(requested: boolean | undefined) {
    return mergeDesignConformanceConfig(
      this.configService.get<WfImplementStageConfig['designConformance']>('stages.implement.designConformance'),
      requested,
    );
  }

  private logDesignConformanceSkipped(reason: string): void {
    this.presenter.agentLine('design-check', `design conformance check skipped: ${reason}.`, 'muted');
    appendToLogFile('INFO', `design-check.skipped reason=${reason}`, 'design-check');
  }

  private async collectConformanceDiff(
    args: Omit<PlanStepVerificationArgs, 'ledger'>, screenshotCount: number,
  ): Promise<{ diff: string; changedFiles: string[] }> {
    const diffRef = args.baseline?.sha ?? 'HEAD';
    appendToLogFile('INFO', `design-check.diff ref=${diffRef} screenshots=${screenshotCount}`, 'design-check');
    const diff = await this.gitService.getDiffFromRef(diffRef, args.options.repoDir);
    return { diff, changedFiles: [...splitDiffIntoFileSections(diff).keys()] };
  }

  private reportDesignConformance(findings: DesignConformanceFinding[]): void {
    if (findings.length === 0) return;
    this.presenter.section('\n  Design conformance (advisory):');
    for (const finding of findings) {
      this.presenter.note('warning', `    ${path.basename(finding.screenshot)} — ${finding.area}: ${finding.deviation}`, 0);
    }
    if (!this.latestRunArtifactPath) {
      appendToLogFile('WARN', 'design-check.persist.skipped cause=no-run-artifact-path', 'design-check');
      return;
    }
    try {
      appendDesignConformanceToRunFile(this.latestRunArtifactPath, findings);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      appendToLogFile('WARN', `design-check.persist.failed cause=${cause}`, 'design-check');
    }
  }

  private resetRunCounters(): void {
    this.verificationPassOffset = 0;
    this.planStepVerificationPassCount = 0;
    this.latestRunArtifactPath = undefined;
    this.latestUiDesignScreenshotPaths = undefined;
  }

  private finalizePlanProblems(result: ImplementerResult): ImplementerResult {
    if (result.type !== 'implementation') return result;
    const planProblems = dropBashDenialReports(result.planProblems ?? []);
    this.printPlanProblemNotices(planProblems);
    this.persistPlanProblems(planProblems);
    return { ...result, planProblems };
  }

  private recordPassOutcome(
    options: ImplementerOptions, res: { verificationPassCount?: number; planProblems?: PlanProblem[] }
  ): void {
    this.verificationPassOffset += res.verificationPassCount ?? 0;
    options.onRecords?.(toPlanProblemRecords(res.planProblems ?? []));
  }

  private printPlanProblemNotices(planProblems: PlanProblem[]): void {
    for (const problem of planProblems) {
      this.presenter.note('warning', `  Plan problem reported for step ${problem.step}: ${summariseNoticeText(problem.reason)} (instead: ${summariseNoticeText(problem.instead)})`, 0);
      appendToLogFile(
        'INFO',
        `plan-problem.reported step=${problem.step} reason=${truncateLogText(problem.reason, planProblemLogMax)} instead=${truncateLogText(problem.instead, planProblemLogMax)}`,
        'plan-problem',
      );
    }
  }

  private persistPlanProblems(planProblems: PlanProblem[]): void {
    if (planProblems.length === 0) return;
    if (!this.latestRunArtifactPath) {
      appendToLogFile('WARN', 'plan-problem.persist.skipped cause=no-run-artifact-path', 'plan-problem');
      return;
    }
    try {
      appendPlanProblemsToRunFile(this.latestRunArtifactPath, planProblems);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      appendToLogFile('WARN', `plan-problem.persist.failed cause=${cause}`, 'plan-problem');
    }
  }

  private printImplementationHeader(options: ImplementerOptions): void {
    if (!options.suppressHeader) {
      this.presenter.stageHeader(3, 'Implementation Guide');
      this.presenter.separator();
    }
  }

  private logPlanSteps(steps: string[]): void {
    this.presenter.list('\n  Steps:', steps.map((step, i) => `${i + 1}. ${step}`), { indent: 3, bullet: '' });
  }

  private resolveFiles(planArtifact: PlanArtifact, options: ImplementerOptions): FileResolution {
    const repoName = options.repoDir ? path.basename(options.repoDir) : '';
    const repoDir = options.repoDir ?? process.cwd();
    const repoFiles = this.resolveRepoFiles(planArtifact, repoName, repoDir);
    const contextFiles = this.resolveContextFiles(planArtifact, repoName, repoDir, repoFiles);
    return { repoName, repoDir, repoFiles, contextFiles };
  }

  /**
   * Filters plan steps to only those relevant to the given repo.
   * Steps that reference another repo's prefixed paths are excluded.
   * Generic steps (no repo-prefixed path) are always included.
   * @param steps - All plan steps from the plan artifact, each carrying its optional intent so the
   *   intent stays aligned with its step when other steps are dropped.
   * @param repoFiles - Resolved file paths for this repo (may include repo-name prefix).
   * @param repoName - The basename of the current repo directory.
   * @returns Filtered steps (with their intents) relevant to this repo.
   */
  private filterStepsForRepo(steps: PlannedStep[], repoFiles: string[], repoName: string): PlannedStep[] {
    if (!repoName || repoFiles.length === 0) return steps;

    const strippedPaths = repoFiles.map(f =>
      f.startsWith(`${repoName}/`) ? f.slice(repoName.length + 1) : f,
    );

    return steps.filter(({ text }) => {
      const referencesThisRepo = strippedPaths.some(p => text.includes(p));
      const referencesAnyRepo = REPO_RELATIVE_PATH_PATTERN.test(text);
      return referencesThisRepo || !referencesAnyRepo;
    });
  }

  private async resolveImplementSkillIds(): Promise<string[]> {
    const ids = this.configService.get<string[]>('stages.implement.skills') ?? [];
    if (!ids.length) return [];
    const skills = await resolveSkills(ids, {
      interactive: this.isInteractiveSession(), stage: 'implement', promptService: this.promptService,
    });
    return skills.map(s => s.id);
  }

  private skipLoadedSkills(skillIds: string[], options: ImplementerOptions): string[] | undefined {
    const loadedSkills = options.resumeProviderSessionId ? options.loadedSkills ?? [] : [];
    const { toLoad, alreadyLoaded } = splitSkillsByLoaded(skillIds, loadedSkills);
    for (const id of alreadyLoaded) logSkippedSkill(id, 'implementer', colors.cyan);
    return toLoad.length ? toLoad : undefined;
  }

  private async runFigmaStage(
    ticket: TicketArtifact, options: ImplementerOptions, planArtifactPath: string
  ): Promise<FigmaResolveResult | undefined> {
    return this.figmaStageService.resolveIfEnabled({
      repoDir: options.repoDir ?? process.cwd(),
      force: options.figma,
      configKey: 'stages.implement.figma',
      ticketKey: ticket.ticketKey,
      artifactPath: planArtifactPath,
      artifactDir: path.dirname(planArtifactPath),
    });
  }

  private async captureRunStart(repoDir?: string): Promise<RunStart> {
    const baseline = await this.captureCommitBaseline(repoDir);
    const changeSignature = await this.gitService.getChangeSignature(repoDir);
    return { baseline, changeSignature };
  }

  private armFidelityPrefetch(args: {
    steps: PlannedStep[];
    options: ImplementerOptions;
    baseRef: string | undefined;
    policy: CommitPolicy;
    baselineSignature: string;
  }): void {
    const { steps, options, baseRef, policy, baselineSignature } = args;
    const cfg = this.configService.get<WfPlanStepVerificationConfig>('stages.implement.planStepVerification');
    const assessedSteps = this.selectAssessedSteps(steps, options);
    const skipReason = this.resolvePlanStepVerificationSkipReason(
      cfg, { hasChanges: true }, assessedSteps, options, policy,
    );
    this.logFidelityPrefetchArming(skipReason, assessedSteps.length);
    this.fidelityPrefetch = skipReason
      ? undefined
      : this.buildFidelityPrefetch({ assessedSteps, options, baseRef, cfg, baselineSignature });
  }

  private logFidelityPrefetchArming(skipReason: PlanStepVerificationSkipReason | null, stepCount: number): void {
    const detail = skipReason ? `reason=not-armed skip=${skipReason}` : `reason=armed steps=${stepCount}`;
    appendToLogFile('INFO', `step-fidelity.prefetch ${detail}`, 'step-verification');
  }

  private buildFidelityPrefetch(args: {
    assessedSteps: PlannedStep[];
    options: ImplementerOptions;
    baseRef: string | undefined;
    cfg: WfPlanStepVerificationConfig | undefined;
    baselineSignature: string;
  }): FidelityPrefetch<StepFidelityVerificationResult> {
    const { assessedSteps, options, baseRef, cfg, baselineSignature } = args;
    const repoDir = options.repoDir ?? process.cwd();
    const stripped = stripRepoNamePrefix(assessedSteps.map((step, index) => toAssessableStep(index, step)), repoDir);
    const builtAtInMs = Date.now();
    return createFidelityPrefetch({
      getChangeSignature: () => this.gitService.getChangeSignature(options.repoDir),
      run: () => this.runPrefetchVerification({ stripped, repoDir, baseRef, cfg, options, builtAtInMs }),
      baselineSignature,
    });
  }

  private runPrefetchVerification(args: {
    stripped: AssessableStep[];
    repoDir: string;
    baseRef: string | undefined;
    cfg: WfPlanStepVerificationConfig | undefined;
    options: ImplementerOptions;
    builtAtInMs: number;
  }): Promise<StepFidelityVerificationResult> {
    const { stripped, repoDir, baseRef, cfg, options, builtAtInMs } = args;
    const elapsedInMs = Date.now() - builtAtInMs;
    appendToLogFile('INFO', `step-fidelity.prefetch reason=verify-begin elapsedMs=${elapsedInMs}`, 'step-verification');
    return this.stepSpecFidelity.verifyAll(stripped, repoDir, {
      baseRef,
      assessorTarget: this.resolveAssessorTarget(cfg),
      concurrency: this.resolveFidelityConcurrency(options, cfg),
    });
  }

  private async runBackend(args: BackendRunArgs): Promise<{ result: ImplementerResult; baseline: RunStart['baseline'] }> {
    const { ticket, planArtifact, options, branchName, resolved, steps, assumptionEvidence } = args;
    const start = await this.captureRunStart(options.repoDir);
    const policy = resolveCommitPolicy(planArtifact.plan.estimatedComplexity);
    this.armFidelityPrefetch({
      steps, options, baseRef: start.baseline?.sha, policy, baselineSignature: start.changeSignature,
    });
    const { adapterResult, error } = await this.runAdapterCaptureError(
      ticket, planArtifact, options, resolved, assumptionEvidence,
    );
    await this.enforceCommitPolicy(policy, start.baseline, options.repoDir);
    if (error !== undefined) throw error instanceof Error ? error : new ExecutionError('adapter failed with non-Error value');
    if (adapterResult === undefined) throw new ExecutionError('adapter returned no result');
    const hasChanges = (await this.gitService.getChangeSignature(options.repoDir)) !== start.changeSignature;
    const { sessionId, verificationOutcomes, passCount, modelsUsed, planProblems = [] } = adapterResult;
    return {
      result: { type: 'implementation', hasChanges, branchName, sessionId, verificationOutcomes, passCount, modelsUsed, planProblems, resolvedSkills: this.latestResolvedSkills },
      baseline: start.baseline,
    };
  }

  private async applyPlanStepVerification(args: PlanStepVerificationArgs): Promise<ImplementerResult> {
    try {
      return await this.runPlanStepVerification(args);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      if (!(error instanceof StepAssessmentExhaustedError)) {
        appendToLogFile('ERROR', `step-verify.unexpected cause=${cause}`, 'step-verification');
        throw error;
      }
      appendToLogFile('WARN', `step-verify.unexpected cause=${cause}`, 'step-verification');
      this.presenter.agentLine('step-verify', `assessment unavailable, continuing unverified: ${cause}`, 'warning');
      if (args.result.type === 'implementation') {
        return this.mergeVerificationOutcome(args.result, error.outcome);
      }
      return args.result;
    }
  }

  private async runPlanStepVerification(args: PlanStepVerificationArgs): Promise<ImplementerResult> {
    const { scopedPlan, options, filteredSteps, result } = args;
    const cfg = this.configService.get<WfPlanStepVerificationConfig>('stages.implement.planStepVerification');
    if (result.type !== 'implementation' || !result.sessionId) return result;
    const assessedSteps = this.resolveAssessedSteps(filteredSteps, options);
    const policy = resolveCommitPolicy(scopedPlan.plan.estimatedComplexity);
    const skipReason = this.resolvePlanStepVerificationSkipReason(cfg, result, assessedSteps, options, policy);
    if (skipReason) return (this.planStepVerification.logSkip(skipReason, options.silent), result);
    const params = this.buildPlanStepRunParams({ ...args, result }, { cfg, assessedSteps, policy }, result.sessionId);
    this.logVerificationHeading();
    return this.mergeVerificationOutcome(result, await this.planStepVerification.run(params));
  }

  private buildPlanStepRunParams(
    args: PlanStepVerificationArgs & { result: Extract<ImplementerResult, { type: 'implementation' }> },
    plan: { cfg: WfPlanStepVerificationConfig | undefined; assessedSteps: PlannedStep[]; policy: CommitPolicy },
    sessionId: string,
  ): PlanStepVerificationRunParams {
    const { ticket, scopedPlan, options, resolved, filteredSteps, result, baseline, ledger } = args;
    const assessorTarget = this.resolveAssessorTarget(plan.cfg);
    this.logAssessorBackend(plan.cfg, assessorTarget.assessorBackend);
    const stepNums = buildPlanStepNumbers(filteredSteps, plan.assessedSteps);
    const refresher = this.createFidelityRefresher({
      originalSteps: plan.assessedSteps, repoDir: options.repoDir ?? process.cwd(), baseRef: baseline?.sha,
      assessorTarget, concurrency: this.resolveFidelityConcurrency(options, plan.cfg), planStepNumbers: stepNums,
      planProblemLedger: ledger, onRecords: options.onRecords,
    });
    return this.buildVerificationRunParams({ ticket, scopedPlan, options, resolved, sessionId, baseline,
      assessedSteps: plan.assessedSteps, planStepNumbers: stepNums, planProblemLedger: ledger,
      ...this.resolveVerificationLoopSettings(plan.cfg, scopedPlan),
      verificationOutcomes: result.verificationOutcomes, commitPolicy: plan.policy, ...assessorTarget, ...refresher });
  }

  private logVerificationHeading(): void {
    this.planStepVerificationPassCount += 1;
    this.presenter.section(`\n  Plan-step fidelity verification (pass ${this.planStepVerificationPassCount})...`);
    this.presenter.blank();
  }

  private resolveFidelityConcurrency(
    options: ImplementerOptions, cfg: WfPlanStepVerificationConfig | undefined,
  ): number {
    return options.concurrency ?? cfg?.concurrency ?? DEFAULT_FIDELITY_CONCURRENCY;
  }

  private createFidelityRefresher(
    args: FidelityRefresherArgs,
  ): Pick<PlanStepVerificationRunParams, 'refreshSteps' | 'getSuppressed'> {
    const refresher = this.buildFidelityRefresher(args);
    return { refreshSteps: refresher.refresh, getSuppressed: refresher.getSuppressed };
  }

  private resolveVerificationLoopSettings(
    cfg: WfPlanStepVerificationConfig | undefined, scopedPlan: PlanArtifact,
  ): { stallWindow: number; modeDirective: StepVerificationModeDirective } {
    return {
      stallWindow: Math.max(1, cfg?.stallWindow ?? DEFAULT_STALL_WINDOW),
      modeDirective: this.resolveModeDirective(cfg, scopedPlan),
    };
  }

  private resolveModeDirective(
    cfg: WfPlanStepVerificationConfig | undefined, scopedPlan: PlanArtifact,
  ): StepVerificationModeDirective {
    return cfg?.mode
      ? { source: 'user', mode: cfg.mode }
      : {
          source: 'auto',
          complexity: scopedPlan.plan.estimatedComplexity,
          pullSupported: this.resolvePullAssessorSupport(cfg),
        };
  }

  private resolvePullAssessorSupport(cfg: WfPlanStepVerificationConfig | undefined): boolean {
    const provider = cfg?.provider
      ?? this.configService.get<WfAiProviderName>('stages.implement.provider')
      ?? this.configService.get<WfAiProviderName>('ai.provider')
      ?? 'anthropic';
    return provider === 'anthropic' || provider === 'openai';
  }

  private resolveAssessorTarget(
    cfg: WfPlanStepVerificationConfig | undefined,
  ): AssessorTarget {
    const assessorProvider = cfg?.provider ?? (cfg?.model
      ? this.configService.get<WfAiProviderName>('stages.implement.provider')
      : undefined);
    return { assessorProvider, assessorModel: cfg?.model, assessorBackend: this.resolveAssessorBackend(cfg) };
  }

  private resolveAssessorBackend(cfg: WfPlanStepVerificationConfig | undefined): WfBackendMode | undefined {
    if (!cfg?.provider && !cfg?.model) return cfg?.backend;
    return resolveNestedBlockBackend({
      stageName: 'implement',
      block: cfg,
      stage: {
        provider: this.configService.get<WfAiProviderName>('stages.implement.provider'),
        backend: this.configService.get<WfBackendMode>('stages.implement.backend'),
      },
      providers: this.configService.get<WfAiProviderConfig[]>('ai.providers') ?? [],
    });
  }

  private logAssessorBackend(cfg: WfPlanStepVerificationConfig | undefined, backend: WfBackendMode | undefined): void {
    if (!cfg?.provider && !cfg?.model) return;
    appendToLogFile(
      'INFO',
      `plan-step-verification.assessor-backend provider=${cfg.provider ?? 'implement'} model=${cfg.model ?? 'unset'} backend=${backend}`,
      'step-verification',
    );
  }

  private mergeVerificationOutcome(
    result: Extract<ImplementerResult, { type: 'implementation' }>,
    outcome: Awaited<ReturnType<PlanStepVerificationService['run']>>,
  ): ImplementerResult {
    return {
      ...result,
      sessionId: outcome.sessionId ?? result.sessionId,
      passCount: (result.passCount ?? 0) + outcome.extraPassCount,
      ...(outcome.summary && { stepVerification: outcome.summary }),
    };
  }

  private selectAssessedSteps(filteredSteps: PlannedStep[], options: ImplementerOptions): PlannedStep[] {
    if (!options.additionalRepoDirs?.length) return filteredSteps;
    const repoPathPattern = REPO_RELATIVE_PATH_PATTERN;
    return filteredSteps.filter(step => repoPathPattern.test(step.text));
  }

  private resolveAssessedSteps(filteredSteps: PlannedStep[], options: ImplementerOptions): PlannedStep[] {
    const assessedSteps = this.selectAssessedSteps(filteredSteps, options);
    if (filteredSteps.length === assessedSteps.length) return assessedSteps;
    const excluded = filteredSteps.length - assessedSteps.length;
    appendToLogFile('INFO', `step-verify.generic-steps-excluded excluded=${excluded}`, 'step-verification');
    return assessedSteps;
  }

  private resolvePlanStepVerificationSkipReason(
    cfg: { enabled?: boolean } | undefined,
    result: { hasChanges: boolean },
    assessedSteps: PlannedStep[],
    options: ImplementerOptions,
    policy: CommitPolicy,
  ): PlanStepVerificationSkipReason | null {
    if (cfg?.enabled === false) return 'disabled';
    if (!result.hasChanges) return 'no-changes';
    if (assessedSteps.length === 0) return 'no-assessed-steps';
    if (options.isNewRepo) return 'new-repo';
    if (policy.complexity === 'low') return 'low-complexity';
    return null;
  }

  private buildVerificationRunParams(args: VerificationRunParamsArgs): PlanStepVerificationRunParams {
    const { scopedPlan, options, assessedSteps } = args;
    const base: PlanStepVerificationRunParams = {
      steps: assessedSteps.map(step => step.text), planStepNumbers: args.planStepNumbers,
      planSummary: scopedPlan.plan.summary, repoDir: options.repoDir ?? process.cwd(),
      affectedFiles: toAffectedFilePaths(scopedPlan.plan.affectedFiles), baseRef: args.baseline?.sha,
      sessionId: args.sessionId, stallWindow: args.stallWindow,
      commitPolicy: args.commitPolicy, silent: options.silent,
      runFixRound: (prompt, sid) => this.runFixRoundRecordingPlanProblems(args, prompt, sid),
      refreshSteps: args.refreshSteps, getSuppressed: args.getSuppressed,
    };
    if (args.modeDirective) base.modeDirective = args.modeDirective;
    if (args.assessorProvider) base.assessorProvider = args.assessorProvider;
    if (args.assessorModel) base.assessorModel = args.assessorModel;
    if (args.assessorBackend) base.assessorBackend = args.assessorBackend;
    if (args.verificationOutcomes.length) base.verificationOutcomes = args.verificationOutcomes;
    if (args.planProblemLedger) base.planProblemLedger = args.planProblemLedger;
    return base;
  }

  private async runFixRoundRecordingPlanProblems(
    args: VerificationRunParamsArgs, prompt: string, sessionId: string,
  ): Promise<{ sessionId?: string; passCount?: number; finalMessage?: string }> {
    const { ticket, scopedPlan, options, resolved } = args;
    const fix = await this.runVerificationFixRound(ticket, scopedPlan, options, resolved, prompt, sessionId);
    args.planProblemLedger.add(fix.planProblems);
    return { sessionId: fix.sessionId, passCount: fix.passCount, finalMessage: fix.finalMessage };
  }

  private async enrichStepsWithFidelityAndPlanProblems(args: EnrichStepsArgs): Promise<Map<number, string>> {
    const {
      steps, reports, repoDir, baseRef, raised, onSuppressed, assessorTarget, concurrency, onBlocking,
      usePrefetch,
    } = args;
    const strippedSteps = stripRepoNamePrefix(steps, repoDir);
    const result = await this.verifyStepsWithPrefetch(
      usePrefetch, strippedSteps, repoDir, baseRef, assessorTarget, concurrency,
    );
    this.logFidelityFailures(result.failures);
    return new Map(strippedSteps.map(step =>
      this.annotateStepWithFidelity(step, result, reports, raised, onSuppressed, onBlocking)));
  }

  private annotateStepWithFidelity(
    step: AssessableStep, result: StepFidelityVerificationResult, reports: Map<number, PlanProblem>,
    raised: Map<string, number>, onSuppressed: () => void,
    onBlocking?: (stepIndex: number, findings: StepFidelityFinding[]) => void,
  ): [number, string] {
    const findings = result.findingsPerStep.get(step.index) ?? [];
    const errors = findings.filter((f: StepFidelityFinding) => f.severity === 'error');
    const blocking = this.filterBlockingFidelityErrors(step.index, errors, raised, onSuppressed);
    const annotated = annotateWithPlanProblem(step.text, reports.get(step.index));
    if (!blocking.length) return [step.index, annotated];
    onBlocking?.(step.index, blocking);
    const block = blocking.map(f => `- claim "${f.claim}" — ${f.deviation}`).join('\n');
    return [step.index, `${annotated}\n\n[SPEC FIDELITY ERRORS — must fix before this step is considered done]\n${block}`];
  }

  private async verifyStepsWithPrefetch(
    usePrefetch: boolean | undefined,
    strippedSteps: AssessableStep[],
    repoDir: string,
    baseRef: string | undefined,
    assessorTarget: AssessorTarget | undefined,
    concurrency: number,
  ): Promise<StepFidelityVerificationResult> {
    const verify = (steps: AssessableStep[]) => this.stepSpecFidelity.verifyAll(
      steps, repoDir, { baseRef, assessorTarget, concurrency },
    );
    const prefetched = usePrefetch ? await this.fidelityPrefetch?.take() : undefined;
    if (!prefetched) return verify(strippedSteps);
    if (this.hasGlobalFidelityFailure(prefetched)) {
      this.logFidelityPrefetchDiscarded();
      return verify(strippedSteps);
    }
    return this.reusePrefetchedFidelity(prefetched, strippedSteps, verify);
  }

  private async reusePrefetchedFidelity(
    prefetched: StepFidelityVerificationResult,
    strippedSteps: AssessableStep[],
    verify: (steps: AssessableStep[]) => Promise<StepFidelityVerificationResult>,
  ): Promise<StepFidelityVerificationResult> {
    const reported = strippedSteps.filter(step => step.planProblem);
    if (reported.length === 0) return prefetched;
    this.logFidelityPartialReuse(strippedSteps.length - reported.length, reported.length);
    const rerun = await verify(reported);
    return mergeFidelityRerun(prefetched, rerun, new Set(reported.map(step => step.index)));
  }

  private hasGlobalFidelityFailure(result: StepFidelityVerificationResult): boolean {
    return result.failures.some(failure => failure.stepIndex === undefined);
  }

  private logFidelityPrefetchDiscarded(): void {
    appendToLogFile('INFO', 'step-fidelity.prefetch reason=discarded-global-failure', 'step-verification');
  }

  private logFidelityPartialReuse(reused: number, rerun: number): void {
    appendToLogFile(
      'INFO', `step-fidelity.prefetch reason=partial-reuse reused=${reused} rerun=${rerun}`, 'step-verification',
    );
  }

  private logFidelityFailures(failures: StepFidelityFailure[]): void {
    for (const failure of failures) {
      const detail = failure.stepIndex === undefined ? '' : ` step=${failure.stepIndex}`;
      appendToLogFile('WARN', `step-fidelity.degraded category=${failure.category}${detail} cause=${failure.cause}`, 'step-verification');
    }
  }

  private filterBlockingFidelityErrors(
    stepIndex: number, errors: StepFidelityFinding[], raised: Map<string, number>, onSuppressed: () => void,
  ): StepFidelityFinding[] {
    const seen = new Set<string>();
    return errors.filter(finding => {
      const key = this.fidelityFindingKey(stepIndex, finding.claim);
      if (seen.has(key)) return false;
      seen.add(key);
      const sightings = (raised.get(key) ?? 0) + 1;
      raised.set(key, sightings);
      if (sightings < 2) return true;
      appendToLogFile('WARN', `step-fidelity.suppressed step=${stepIndex} claim="${finding.claim}"`, 'step-verification');
      onSuppressed();
      return false;
    });
  }

  private fidelityFindingKey(stepIndex: number, claim: string): string {
    return `${stepIndex}:${claim.trim().toLowerCase().replaceAll(/\s+/g, ' ')}`;
  }

  private handleFidelityRefreshError(
    error: unknown,
    steps: AssessableStep[],
    reports: Map<number, PlanProblem>,
  ): Map<number, string> {
    const errorMsg = error instanceof Error ? error.message : String(error);
    appendToLogFile('WARN', `step-fidelity.refresh-failed error=${errorMsg}`, 'step-verification');
    return annotateStepTexts(steps, reports);
  }

  private buildFidelityRefresher(args: FidelityRefresherArgs): FidelityRefresher {
    const { originalSteps, planStepNumbers, planProblemLedger, onRecords, ...verifyArgs } = args;
    const raised = new Map<string, number>();
    let suppressed = 0;
    return {
      refresh: (indices = originalSteps.map((_, index) => index)) => this.executeRefresh(indices, {
        originalSteps, planStepNumbers, planProblemLedger, raised, verifyArgs, onRecords,
        onSuppressed: () => { suppressed += 1; },
      }),
      getSuppressed: () => suppressed,
    };
  }

  private isFullRefresh(indices: number[], originalStepsLength: number): boolean {
    const indicesSet = new Set(indices);
    return indicesSet.size === originalStepsLength
      && Array.from({ length: originalStepsLength }, (_, i) => i).every(i => indicesSet.has(i));
  }

  private async executeRefresh(indices: number[], args: {
    originalSteps: PlannedStep[]; planStepNumbers: (number | undefined)[]; planProblemLedger: PlanProblemLedger;
    raised: Map<string, number>;
    verifyArgs: Omit<FidelityRefresherArgs, 'originalSteps' | 'planStepNumbers' | 'planProblemLedger' | 'onRecords'>;
    onRecords: ((records: StageRecordEntry[]) => void) | undefined; onSuppressed: () => void;
  }): Promise<Map<number, string>> {
    const { originalSteps, planStepNumbers, planProblemLedger, raised, verifyArgs, onRecords, onSuppressed } = args;
    const reports = collectPlanProblemReports(indices, planStepNumbers as number[], planProblemLedger);
    const steps = indices.map(i => toAssessableStep(i, originalSteps[i], reports.get(i)));
    const isFull = this.isFullRefresh(indices, originalSteps.length);
    return this.enrichStepsWithFidelityAndPlanProblems({
      steps, reports, raised, onSuppressed, ...verifyArgs, usePrefetch: isFull,
      onBlocking: (si, findings) => onRecords?.(toDeviationRecords(planStepNumbers[si] ?? si + 1, findings)),
    } as EnrichStepsArgs).catch(e => this.handleFidelityRefreshError(e as unknown, steps, reports));
  }

  private buildFixRoundOptions(options: ImplementerOptions, sessionId: string, prompt: string): ImplementerOptions {
    const loadedSkills = [...new Set([...options.loadedSkills ?? [], ...this.latestResolvedSkills ?? []])];
    return {
      ...options, resumeProviderSessionId: sessionId, initialPromptOverride: prompt, loadedSkills,
    };
  }

  private async runVerificationFixRound(
    ticket: TicketArtifact, scopedPlan: PlanArtifact, options: ImplementerOptions,
    resolved: FileResolution, prompt: string, sessionId: string,
  ): Promise<{ sessionId?: string; passCount?: number; planProblems?: PlanProblem[]; finalMessage?: string }> {
    try {
      const policy = resolveCommitPolicy(scopedPlan.plan.estimatedComplexity);
      const baseline = await this.captureCommitBaseline(options.repoDir);
      const fixOptions = this.buildFixRoundOptions(options, sessionId, prompt);
      const res = await this.executeBackendAdapter({ ticket, planArtifact: scopedPlan, options: fixOptions, resolved });
      await this.enforceCommitPolicy(policy, baseline, options.repoDir);
      return { sessionId: res.sessionId, passCount: res.passCount, finalMessage: res.finalMessage,
        planProblems: res.planProblems ?? [] };
    } catch (error) {
      if (isAiProviderErrorLike(error) && error.category === 'auth') throw error;
      const cause = error instanceof Error ? error.message : String(error);
      appendToLogFile('ERROR', `step-verify.fix.failed cause=${cause}`, 'step-verification');
      return { sessionId: undefined };
    }
  }

  private startFidelityPrefetchLogged(): Promise<void> | undefined {
    return this.fidelityPrefetch?.start().catch((e: unknown) => {
      const message = e instanceof Error ? e.message : String(e);
      appendToLogFile('INFO', `step-fidelity.prefetch reason=failed error=${message}`, 'step-verification');
    });
  }

  private async runAdapterCaptureError(
    ticket: TicketArtifact, planArtifact: PlanArtifact,
    options: ImplementerOptions, resolved: FileResolution, assumptionEvidence?: string,
  ): Promise<AdapterCaptureResult> {
    try {
      const adapterResult = await this.executeBackendAdapter({
        ticket, planArtifact, options, resolved, assumptionEvidence,
        onVerificationStart: () => { this.startFidelityPrefetchLogged(); },
      });
      this.logCompletionStatus(planArtifact);
      return { adapterResult };
    } catch (error) {
      return { error };
    }
  }

  /**
   * Captures the pre-run HEAD commit and branch so a self-committing agent's
   * commits can be identified and unwound after the run, if the commit policy
   * disallows them.
   *
   * @param repoDir - Repository directory
   * @returns The baseline sha/branch, or null when there is no baseline (e.g. a repo with no commits)
   */
  private async captureCommitBaseline(repoDir?: string): Promise<{ sha: string; branch: string } | null> {
    const [baseline] = await executeAsyncWithCatch({
      fn: async () => {
        const commits = await this.gitService.getRecentCommits(1, repoDir);
        if (commits.length === 0) return null;
        const branch = await this.gitService.getCurrentBranch(repoDir);
        return { sha: commits[0].hash, branch };
      },
      onError: () => {
        this.presenter.note('warning', '  Could not read HEAD baseline; commit policy enforcement skipped', 0);
        return null;
      },
    });
    return baseline ?? null;
  }

  /**
   * Enforces the commit policy after the backend adapter has run: when
   * commits are disallowed and the agent committed anyway, soft-resets back
   * to the baseline so the work returns to the staged index instead of being
   * silently invisible to the review stage.
   *
   * @param policy - Resolved commit policy
   * @param baseline - Pre-run HEAD/branch, or null if unavailable
   * @param repoDir - Repository directory
   */
  private async enforceCommitPolicy(
    policy: CommitPolicy,
    baseline: { sha: string; branch: string } | null,
    repoDir?: string
  ): Promise<void> {
    if (baseline === null) return;
    if (!(await this.hasNewCommitsSinceBaseline(baseline, repoDir))) return;

    if (!policy.allowsCommit) {
      const skipReason = await this.resolveRewindSkipReason(baseline, repoDir);
      if (skipReason) {
        this.presenter.note('warning', `  Commit policy: ${skipReason}`, 0);
        return;
      }
      await this.rewindDisallowedCommits(baseline, repoDir);
      return;
    }

    await this.enforceCommitSubjectRule(baseline, repoDir);
    await this.enforceCommitTrailerRule(baseline, repoDir);
  }

  private async hasNewCommitsSinceBaseline(
    baseline: { sha: string; branch: string },
    repoDir?: string
  ): Promise<boolean> {
    const currentCommits = await this.gitService.getRecentCommits(1, repoDir);
    return currentCommits.length > 0 && currentCommits[0].hash !== baseline.sha;
  }

  private async resolveRewindSkipReason(
    baseline: { sha: string; branch: string },
    repoDir?: string
  ): Promise<string | null> {
    try {
      const currentBranch = await this.gitService.getCurrentBranch(repoDir);
      if (currentBranch !== baseline.branch) return 'branch changed during implementation; leaving commits in place';

      const mergeCommits = await this.gitService.listCommitsInRange(
        { from: baseline.sha, to: 'HEAD', mergesOnly: true }, repoDir
      );
      if (mergeCommits.length > 0) return 'merge commits detected; leaving commits in place';

      if (await this.hasCommitsAlreadyPushed(baseline, repoDir)) {
        return 'commits already pushed; refusing to rewrite published history';
      }
      return null;
    } catch {
      return 'git safety check failed; leaving commits in place';
    }
  }

  private async hasCommitsAlreadyPushed(baseline: { sha: string; branch: string }, repoDir?: string): Promise<boolean> {
    const hasUpstream = await this.gitService.hasUpstream(baseline.branch, repoDir);
    if (!hasUpstream) return false;

    const [fromBaseline, fromUpstream] = await Promise.all([
      this.gitService.listCommitsInRange({ from: baseline.sha, to: 'HEAD' }, repoDir),
      this.gitService.listCommitsInRange({ from: `${baseline.branch}@{upstream}`, to: 'HEAD' }, repoDir),
    ]);
    return fromUpstream.length < fromBaseline.length;
  }

  private async rewindDisallowedCommits(baseline: { sha: string; branch: string }, repoDir?: string): Promise<void> {
    const commitsToRevert = await this.gitService.listCommitsInRange({ from: baseline.sha, to: 'HEAD' }, repoDir);
    await this.gitService.resetSoftToCommit(baseline.sha, repoDir);
    this.presenter.note('warning', `  Commit policy: reverted ${commitsToRevert.length} commit(s) — work is staged and recoverable via \`git reflog\`:`, 0);
    for (const c of commitsToRevert) this.presenter.note('warning', `      - ${c.subject}`, 0);
  }

  private async enforceCommitSubjectRule(
    baseline: { sha: string; branch: string },
    repoDir?: string
  ): Promise<void> {
    try {
      const commits = await this.gitService.listCommitsInRange({ from: baseline.sha, to: 'HEAD' }, repoDir);
      const violating = commits.filter(c => violatesUppercaseDescription(c.subject));
      if (violating.length === 0) return;
      await this.rewindLowercaseSubjectCommits(baseline, violating, repoDir);
    } catch {
      this.presenter.note('warning', '  Commit subject rule: git safety check failed; leaving commits in place', 0);
    }
  }

  private async rewindLowercaseSubjectCommits(
    baseline: { sha: string; branch: string },
    violating: { hash: string; subject: string }[],
    repoDir?: string
  ): Promise<void> {
    const skipReason = await this.resolveRewindSkipReason(baseline, repoDir);
    if (skipReason) {
      this.presenter.note('warning', `  Commit subject rule: ${skipReason}`, 0);
      return;
    }
    await this.gitService.resetSoftToCommit(baseline.sha, repoDir);
    this.presenter.note('warning', `  Commit subject rule: reverted ${violating.length} commit(s) with lowercase commit description(s) — work is staged and recoverable via \`git reflog\`:`, 0);
    for (const c of violating) this.presenter.note('warning', `      - ${c.subject}`, 0);
  }

  private async enforceCommitTrailerRule(
    baseline: { sha: string; branch: string },
    repoDir?: string
  ): Promise<void> {
    try {
      if (!(await this.hasNewCommitsSinceBaseline(baseline, repoDir))) return;
      const violating = await this.gitService.listCommitsWithTrailers({ from: baseline.sha, to: 'HEAD' }, repoDir);
      if (violating.length === 0) return;
      await this.rewindTrailerCommits(baseline, violating, repoDir);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      appendToLogFile('WARN', `commit-trailer-rule.check-failed cause=${cause}`, 'implementer');
      this.presenter.note('warning', '  Commit trailer rule: git safety check failed; leaving commits in place', 0);
    }
  }

  private async rewindTrailerCommits(
    baseline: { sha: string; branch: string },
    violating: { hash: string; subject: string }[],
    repoDir?: string
  ): Promise<void> {
    const skipReason = await this.resolveRewindSkipReason(baseline, repoDir);
    if (skipReason) {
      this.presenter.note('warning', `  Commit trailer rule: ${skipReason}`, 0);
      return;
    }
    await this.gitService.resetSoftToCommit(baseline.sha, repoDir);
    this.presenter.note('warning', `  Commit trailer rule: reverted ${violating.length} commit(s) with trailers in the message — work is staged and recoverable via \`git reflog\`:`, 0);
    for (const c of violating) this.presenter.note('warning', `      - ${c.subject}`, 0);
  }

  private async resolveSkillParams(
    ticket: TicketArtifact, options: ImplementerOptions, planArtifactPath: string
  ): Promise<{
    skillNames?: string[]; allSkillNames?: string[]; tddConfigured?: boolean;
    figmaContextSection?: string; uiDesignScreenshotPaths?: string[];
  }> {
    const [skillIds, figmaResult, uiResult] = await Promise.all([
      this.resolveImplementSkillIds(),
      this.runFigmaStage(ticket, options, planArtifactPath),
      this.uiDesignScreenshotsStageService
        ? this.uiDesignScreenshotsStageService.resolveIfEnabled({ artifactPath: planArtifactPath })
        : Promise.resolve(undefined),
    ]);
    const uiDesignScreenshotPaths = uiResult?.paths?.length ? uiResult.paths : undefined;
    this.latestUiDesignScreenshotPaths = uiDesignScreenshotPaths;
    const figmaContextSection = buildFigmaContextSection(figmaResult?.frames ?? []);
    return { ...this.buildSkillNameParams(skillIds, options), figmaContextSection, uiDesignScreenshotPaths };
  }

  private buildSkillNameParams(
    skillIds: string[], options: ImplementerOptions
  ): { skillNames?: string[]; allSkillNames?: string[]; tddConfigured: boolean } {
    this.latestResolvedSkills = skillIds.length ? skillIds : undefined;
    return {
      skillNames: this.skipLoadedSkills(skillIds, options),
      allSkillNames: this.latestResolvedSkills,
      tddConfigured: skillIds.includes(TDD_SKILL_ID),
    };
  }

  private async callGenerateAndVerify(
    backendSelection: ImplementBackendSelection, params: any,
  ): Promise<any> {
    return this.createAdapter(backendSelection).generateAndVerify({
      ...params,
      getChangeSignature: () => this.gitService.getChangeSignature(params.options.repoDir),
      verificationSkipCache: this.verificationSkipCache,
      onVerificationStart: params.onVerificationStart,
    });
  }

  private async executeBackendAdapter(args: ExecuteBackendAdapterArgs) {
    const { ticket, planArtifact, options, resolved, onVerificationStart, assumptionEvidence } = args;
    const { repoName, contextFiles } = resolved;
    const verificationScripts = this.buildVerificationScripts(options.repoDir, planArtifact, options.isNewRepo);
    const tracked = await this.alignTrackedFiles(resolved.repoFiles, repoName, options.repoDir);
    const conventionsSection = this.buildConventionsSection(options.repoDir, repoName, planArtifact, ticket.ticketKey);
    const backendSelection = this.resolveImplementBackendSelection();
    this.presenter.accent(`  ${formatBackendSelection(backendSelection)}`);
    this.latestRunArtifactPath = this.writeRunArtifact(ticket, options, backendSelection, verificationScripts);
    const skillParams = await this.resolveSkillParams(ticket, options, planArtifact.path);
    this.stageAgentService.logResolvedStageTarget('implement');
    const res = await this.callGenerateAndVerify(backendSelection, {
      ticket, planArtifact, options, verificationScripts, contextFiles,
      repoName, ...tracked, conventionsSection, ...skillParams, verificationPassOffset: this.verificationPassOffset,
      onVerificationStart,
      ...(assumptionEvidence && { assumptionEvidence }),
    });
    this.recordPassOutcome(options, res);
    return res;
  }

  private buildConventionsSection(
    repoDir: string | undefined, repoName: string, planArtifact: PlanArtifact, ticketKey?: string
  ): string {
    const conventions = detectRepoConventions(repoDir ?? process.cwd());
    const policy = resolveCommitPolicy(planArtifact.plan.estimatedComplexity);
    this.presenter.accent(`  Commit policy: ${policy.allowsCommit ? 'allowed' : 'blocked'}`);
    return [
      formatRepoConventionsPromptSection(conventions, repoName),
      formatCommitPolicyPromptSection(policy, ticketKey),
    ].filter(Boolean).join('\n\n');
  }

  private async alignTrackedFiles(
    repoFiles: string[],
    repoName: string,
    optionsRepoDir?: string
  ): Promise<{ repoFiles: string[]; trackedFilePaths: string[] }> {
    const rawTracked = this.resolveTrackedFilePaths(repoFiles, repoName, optionsRepoDir);
    const { kept, keptIndices } = await this.validateTrackedFilePaths(rawTracked, optionsRepoDir);
    const aligned = keptIndices.length < repoFiles.length
      ? keptIndices.map(i => repoFiles[i])
      : repoFiles;
    return { repoFiles: aligned, trackedFilePaths: kept };
  }

  private logCompletionStatus(planArtifact: PlanArtifact): void {
    if ((planArtifact.plan.affectedRepositories?.length ?? 0) > 0) {
      this.presenter.section('\n  Affected repositories:');
      for (const repo of planArtifact.plan.affectedRepositories ?? []) {
        this.presenter.progress(`    - ${repo}`);
      }
    }
  }

  private resolveRepoFiles(planArtifact: PlanArtifact, repoName: string, repoDir: string): string[] {
    const normalizedAffected = normalizeFileEntries(planArtifact.plan.affectedFiles ?? []);
    const allFiles = normalizedAffected.filter(e => e.status !== 'not-found').map(e => e.filePath);
    let repoFiles = repoName ? allFiles.filter(f => f.startsWith(`${repoName}/`)) : allFiles;

    repoFiles = this.applyUnprefixedFallback(repoFiles, allFiles, planArtifact, repoName);
    repoFiles = this.filterPhantomRepoFiles(repoFiles, normalizedAffected, repoName, repoDir);
    if (repoFiles.length === 0) {
      this.presenter.note('warning', '  ⚠ No planned files to implement — the agent will be fully self-directed with no continuation passes.', 0);
    }
    return repoFiles;
  }

  private applyUnprefixedFallback(
    repoFiles: string[],
    allFiles: string[],
    planArtifact: PlanArtifact,
    repoName: string
  ): string[] {
    if (repoFiles.length > 0 || allFiles.length === 0) return repoFiles;

    const planRepos = planArtifact.plan.affectedRepositories ?? [];
    const hasAnyRepoPrefix = allFiles.some(f => planRepos.some(repo => f.startsWith(`${repo}/`)));
    if (hasAnyRepoPrefix || (planRepos.length > 0 && !planRepos.includes(repoName))) return repoFiles;

    if (repoName) {
      this.presenter.note('warning', `  ⚠ affectedFiles lacks "${repoName}/" prefix — treating all paths as relative to ${repoName}`, 0);
    }
    return allFiles;
  }

  private filterPhantomRepoFiles(
    repoFiles: string[],
    normalizedAffected: NormalizedEntry[],
    repoName: string,
    repoDir: string
  ): string[] {
    const statusByPath = new Map(normalizedAffected.map(e => [e.filePath, e.status]));
    const phantomPaths: string[] = [];

    const filtered = repoFiles.filter(filePath => {
      if ((statusByPath.get(filePath) ?? 'found') === 'to-create') return true;
      return this.existsOnDisk(filePath, repoName, repoDir, phantomPaths);
    });

    const isTrackedInHead = (filePath: string): boolean =>
      readHeadContent(repoDir, this.toRepoRelativePath(filePath, repoName)) !== null;
    const deletedPaths = phantomPaths.filter(isTrackedInHead);
    const hallucinatedPaths = phantomPaths.filter(filePath => !deletedPaths.includes(filePath));

    this.logPhantomPaths(hallucinatedPaths, 'path(s) from repoFiles (planner hallucination)');
    this.logPhantomPaths(deletedPaths, 'path(s) deleted in the working tree (still tracked in HEAD)');
    return filtered;
  }

  private toRepoRelativePath(filePath: string, repoName: string): string {
    return repoName && filePath.startsWith(`${repoName}/`) ? filePath.slice(repoName.length + 1) : filePath;
  }

  private existsOnDisk(filePath: string, repoName: string, repoDir: string, collector: string[]): boolean {
    const relativePath = this.toRepoRelativePath(filePath, repoName);
    if (fs.existsSync(path.join(repoDir, relativePath))) return true;
    collector.push(filePath);
    return false;
  }

  private resolveContextFiles(
    planArtifact: PlanArtifact,
    repoName: string,
    repoDir: string,
    repoFiles: string[]
  ): string[] {
    const normalizedContext = normalizeFileEntries(planArtifact.plan.affectedFilesContext ?? []);
    const allContextPaths = normalizedContext.filter(e => e.status !== 'not-found').map(e => e.filePath);
    let contextFiles = repoName ? allContextPaths.filter(f => f.startsWith(`${repoName}/`)) : allContextPaths;
    contextFiles = this.applyContextFallback(contextFiles, allContextPaths, planArtifact, repoName);

    const repoFilesSet = new Set(repoFiles);
    contextFiles = contextFiles.filter(f => !repoFilesSet.has(f));
    return this.filterPhantomContextFiles(contextFiles, repoName, repoDir);
  }

  private applyContextFallback(
    contextFiles: string[],
    allContextPaths: string[],
    planArtifact: PlanArtifact,
    repoName: string
  ): string[] {
    if (contextFiles.length > 0 || allContextPaths.length === 0) return contextFiles;

    const planRepos = planArtifact.plan.affectedRepositories ?? [];
    const hasAnyRepoPrefix = allContextPaths.some(f => planRepos.some(repo => f.startsWith(`${repo}/`)));
    if (hasAnyRepoPrefix || (planRepos.length > 0 && !planRepos.includes(repoName))) return contextFiles;
    return allContextPaths;
  }

  private filterPhantomContextFiles(contextFiles: string[], repoName: string, repoDir: string): string[] {
    const phantomContextPaths: string[] = [];
    const filtered = contextFiles.filter(filePath => {
      return this.existsOnDisk(filePath, repoName, repoDir, phantomContextPaths);
    });
    this.logPhantomPaths(phantomContextPaths, 'context file(s)');
    return filtered;
  }

  private logPhantomPaths(phantomPaths: string[], label: string): void {
    if (phantomPaths.length === 0) return;
    this.presenter.note('warning', `  ⚠ Removed ${phantomPaths.length} nonexistent ${label}:`, 0);
    for (const p of phantomPaths) {
      this.presenter.note('warning', `      - ${p}`, 0);
    }
  }

  /**
   * Ensures issue:implement only operates on the selected repository.
   *
   * @param planArtifact - Plan metadata including files/repositories affected
   * @param repoDir - Selected repository directory
   * @param allowMultiRepoScope
   * @returns Nothing; throws when the plan crosses repo boundaries
   */
  private validateImplementationScope(
    planArtifact: PlanArtifact,
    repoDir?: string,
    allowMultiRepoScope?: boolean
  ): void {
    const allRepos = [...new Set(planArtifact.plan.affectedRepositories ?? [])];
    const localRepos = allRepos.filter(repo => isRepoResolvable(repo));
    const unresolvedRepos = allRepos.filter(repo => !localRepos.includes(repo));
    if (unresolvedRepos.length > 0) {
      const msg = `  Plan references repositories not found locally: ${unresolvedRepos.join(', ')}. Only locally resolvable repositories are validated.`;
      this.presenter.note('warning', msg, 0);
    }
    this.assertSingleRepoCount(localRepos, allowMultiRepoScope);
    if (allowMultiRepoScope) return;
    const repoName = repoDir ? path.basename(repoDir) : '';
    if (repoName) this.assertNoForeignPaths(planArtifact, repoName, unresolvedRepos);
  }

  private assertSingleRepoCount(affectedRepositories: string[], allowMultiRepoScope?: boolean): void {
    if (affectedRepositories.length <= 1 || allowMultiRepoScope) return;
    throw new ValidationError(
      `issue:implement only verifies a single repository. This plan affects multiple repositories: `
      + `${affectedRepositories.join(', ')}. Use wf issue or run wf issue:implement separately per repository.`
    );
  }

  private assertNoForeignPaths(planArtifact: PlanArtifact, repoName: string,
    additionalAllowedPrefixes: string[] = []
  ): void {
    const localPrefixes = new Set([
      'src', 'test', 'tests', 'apps', 'libs', 'docs', 'scripts', 'config', 'bin', 'dist',
      '.github', '.husky', '.changeset', 'package.json', 'tsconfig.json', 'tsconfig.build.json', 'README.md',
      ...additionalAllowedPrefixes,
    ]);
    const normalizedPaths = normalizeFileEntries(planArtifact.plan.affectedFiles ?? []);
    const offending = normalizedPaths.filter(e => {
      const [prefix] = e.filePath.split('/');
      return prefix !== repoName && !localPrefixes.has(prefix);
    });
    if (!offending.length) return;
    throw new ValidationError(
      `issue:implement can only modify and verify files for ${repoName}. Found paths for other repositories: `
      + `${offending.map(e => e.filePath).join(', ')}. Use wf issue or run wf issue:implement separately per repository.`
    );
  }

  /**
   * Loads the normalized implement-stage verification configuration.
   *
   * @returns Configured verification conditions, if any
   */
  private getVerificationConditionsConfig(): NormalizedVerificationConditionsConfig | undefined {
    return this.configService.get<NormalizedVerificationConditionsConfig | undefined>(
      'stages.implement.verificationConditions'
    );
  }

  /**
   * Resolves the absolute file paths tracked for verification rewrite detection.
   *
   * @param repoFiles - Files assigned to the current repository
   * @param repoName - Repository name prefix
   * @param repoDir - Repository directory
   * @returns Absolute file paths for tracked files
   */
  private resolveTrackedFilePaths(repoFiles: string[], repoName: string, repoDir?: string): string[] {
    return repoFiles.map(filePath => {
      const relativePath = repoName && filePath.startsWith(`${repoName}/`)
        ? filePath.slice(repoName.length + 1)
        : filePath;
      return repoDir ? path.join(repoDir, relativePath) : path.resolve(relativePath);
    });
  }

  /**
   * Filters tracked file paths by removing gitignored entries and logging
   * a diagnostic breakdown (existing, new, ignored) so operators can spot
   * when the planner fabricated paths.
   *
   * @param trackedPaths - Absolute paths resolved from the plan
   * @param repoDir - Repository root used for the git check-ignore call
   * @returns Filtered paths and their original indices for parallel array alignment
   */
  private async validateTrackedFilePaths(
    trackedPaths: string[],
    repoDir?: string
  ): Promise<{ kept: string[]; keptIndices: number[] }> {
    if (trackedPaths.length === 0) return { kept: [], keptIndices: [] };

    const ignoredSet = new Set(await this.gitService.checkIgnored(trackedPaths, repoDir));
    const { kept, keptIndices, ignored } = this.partitionTrackedPaths(trackedPaths, ignoredSet);
    this.logTrackedPathDiagnostics(kept, ignored);
    return { kept, keptIndices };
  }

  private partitionTrackedPaths(
    trackedPaths: string[],
    ignoredSet: Set<string>
  ): { kept: string[]; keptIndices: number[]; ignored: string[] } {
    const kept: string[] = [];
    const keptIndices: number[] = [];
    const ignored: string[] = [];

    for (let i = 0; i < trackedPaths.length; i += 1) {
      if (ignoredSet.has(trackedPaths[i])) {
        ignored.push(trackedPaths[i]);
        continue;
      }
      kept.push(trackedPaths[i]);
      keptIndices.push(i);
    }
    return { kept, keptIndices, ignored };
  }

  private logTrackedPathDiagnostics(kept: string[], ignored: string[]): void {
    if (ignored.length > 0) {
      this.presenter.note('warning', `  ⚠ Dropped ${ignored.length} gitignored path(s) from tracked files:`, 0);
      for (const p of ignored) this.presenter.note('warning', `      - ${p}`, 0);
    }

    const existingCount = kept.filter(p => fs.existsSync(p)).length;
    const createdCount = kept.length - existingCount;
    if (existingCount > 0 || createdCount > 0) {
      this.presenter.progress(`  Tracked files: ${existingCount} existing, ${createdCount} new`);
    }
  }

  /**
   * Reads package.json scripts for alias reporting when available.
   *
   * @param repoDir - Repository directory to inspect
   * @returns package.json script mappings, or an empty object when unavailable
   */
  private readPackageScripts(repoDir?: string): Record<string, string> {
    const packageJsonPath = path.join(repoDir ?? process.cwd(), 'package.json');
    if (!fs.existsSync(packageJsonPath)) return {};
    const [scripts] = executeWithCatch({
      fn: () => (JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8')) as { scripts?: Record<string, string> }).scripts ?? {},
      onError: () => {
        this.presenter.note('warning', `  ⚠ Unable to parse ${packageJsonPath}; continuing without package.json alias discovery.`, 0);
        return {};
      },
    });
    return scripts ?? {};
  }

  private buildVerificationScripts(
    repoDir: string | undefined,
    planArtifact: PlanArtifact,
    isNewRepo?: boolean
  ): VerificationScript[] {
    if (isNewRepo) return [];
    const verificationConditions = this.getVerificationConditionsConfig();
    const scopedVerification = this.scopeVerificationToRepo(repoDir, planArtifact);
    return this.prepareVerificationScripts(repoDir, verificationConditions, scopedVerification);
  }

  private scopeVerificationToRepo(
    repoDir: string | undefined, planArtifact: PlanArtifact,
  ): PlanArtifact['plan']['verification'] {
    const planVerification = planArtifact.plan.verification;
    const affectedRepositories = [...new Set(planArtifact.plan.affectedRepositories ?? [])];
    const targeted = planVerification?.targeted ?? [];
    const repoName = repoDir ? path.basename(repoDir) : undefined;
    const { kept, dropped } = filterVerificationStepsForRepo(targeted, repoName, affectedRepositories);
    if (dropped.length > 0) {
      this.presenter.note('warning', `  ⚠ Dropped ${dropped.length} verification step(s) not scoped to ${repoName ?? '(unknown repo)'}: `
      + dropped.map(s => s.id).join(', '), 0);
    }
    return planVerification ? { ...planVerification, targeted: kept } : planVerification;
  }

  /**
   * Builds the verification script list and resolves package.json aliases when possible.
   *
   * @param repoDir - Repository directory used for package.json alias discovery
   * @param verificationConditions - Normalized verification conditions config
   * @param planVerification
   * @returns Ordered verification scripts
   */
  private prepareVerificationScripts(
    repoDir: string | undefined,
    verificationConditions: NormalizedVerificationConditionsConfig | undefined,
    planVerification?: PlanArtifact['plan']['verification']
  ): VerificationScript[] {
    const packageScripts = this.readPackageScripts(repoDir);
    const baselineSteps = this.resolveBaselineVerificationSteps(repoDir, verificationConditions);
    const baselineIds = new Set(baselineSteps.map(s => s.id));
    const waiverIds = new Set((planVerification?.waivers ?? []).map(w => w.id));
    const targetedSteps = planVerification?.targeted ?? [];

    return mergeVerificationSteps(baselineSteps, targetedSteps)
      .filter(step => !waiverIds.has(step.id))
      .map(step => {
        const normalizedRun = baselineIds.has(step.id) ? step.run : normalizeTargetedStepCommand(step.run);
        return this.toVerificationScript({ ...step, run: normalizedRun }, repoDir, packageScripts);
      });
  }

  private toVerificationScript(
    step: VerificationStep,
    repoDir: string | undefined,
    packageScripts: Record<string, string>
  ): VerificationScript {
    const command = this.normalizeVerificationCommand(step.run, repoDir);
    const effectivePolicy = step.policy === 'override' ? 'enforced' : step.policy;
    return {
      id: step.id,
      name: step.id,
      command,
      policy: effectivePolicy,
      reason: step.reason,
      earlyExitPattern: step.earlyExitPattern,
      group: step.group,
      aliases: this.findPackageAliases(command, packageScripts),
    };
  }

  private normalizeVerificationCommand(command: string, repoDir: string | undefined): string {
    const trimmed = command.trim();
    if (!repoDir) return trimmed;

    const cdPrefixMatch = /^cd\s+(.+?)\s*&&\s*(.+)$/.exec(trimmed);
    if (!cdPrefixMatch) return trimmed;

    const [, rawTarget, remainder] = cdPrefixMatch;
    return this.stripRedundantCdPrefix(rawTarget, remainder, repoDir) ?? trimmed;
  }

  private stripRedundantCdPrefix(rawTarget: string, remainder: string, repoDir: string): string | undefined {
    const target = rawTarget.trim().replaceAll(/(^['"])|(['"]$)/g, '');
    const normalizedRepoDir = path.resolve(repoDir);
    const repoName = path.basename(normalizedRepoDir);
    const relativeResolved = target === repoName || target === `./${repoName}`
      ? normalizedRepoDir
      : path.resolve(repoDir, target);
    const absoluteResolved = path.resolve(target);

    if (relativeResolved === normalizedRepoDir || absoluteResolved === normalizedRepoDir) {
      return remainder.trim();
    }
    return undefined;
  }

  private resolveBaselineVerificationSteps(
    repoDir: string | undefined,
    verificationConditions: NormalizedVerificationConditionsConfig | undefined
  ): VerificationStep[] {
    const manifestPath = this.resolveVerificationManifestPath(repoDir, verificationConditions);
    if (manifestPath) return loadVerificationManifest(manifestPath, 'implement').baseline;
    if (!verificationConditions) return [];

    return Object.entries(verificationConditions.scripts).map(([name, command]) => ({
      id: name,
      run: command,
      policy: 'enforced',
    }));
  }

  private resolveVerificationManifestPath(
    repoDir: string | undefined,
    verificationConditions: NormalizedVerificationConditionsConfig | undefined
  ): string | undefined {
    const baseDir = repoDir ?? process.cwd();
    const configuredPath = verificationConditions?.policyFile;
    if (configuredPath) {
      const resolved = path.isAbsolute(configuredPath) ? configuredPath : path.join(baseDir, configuredPath);
      return fs.existsSync(resolved) ? resolved : undefined;
    }
    const defaultPath = path.join(baseDir, '.wf', 'verification.json');
    return fs.existsSync(defaultPath) ? defaultPath : undefined;
  }

  /**
   * Resolves package.json aliases for a configured verification command.
   *
   * @param command - Configured hook command
   * @param packageScripts - package.json scripts map
   * @returns Matching package.json aliases
   */
  private findPackageAliases(command: string, packageScripts: Record<string, string>): string[] {
    const aliases = new Set<string>();
    const directMatch = /^(?:npm run|pnpm|yarn|nr)\s+([A-Za-z0-9:_-]+)$/.exec(command);
    if (directMatch && packageScripts[directMatch[1]]) {
      aliases.add(directMatch[1]);
    }

    for (const [scriptName, scriptCommand] of Object.entries(packageScripts)) {
      if (scriptCommand === command) aliases.add(scriptName);
    }
    return [...aliases];
  }

  /**
   * Resolves which implementation backend should run for the current config.
   *
   * @returns Selected backend plus the provider
   */
  private resolveImplementBackendSelection(): ImplementBackendSelection {
    const provider = this.configService.get<string>('stages.implement.provider')
      ?? this.configService.get<string>('ai.provider', 'anthropic');
    const backend = this.configService.get<string>('stages.implement.backend', 'agent');

    if (backend === 'standard') {
      throw new ConfigurationError('Implement stage does not support backend "standard". Use "agent" or "cli".');
    }
    if (backend === 'cli') return this.resolveCliBackend(provider);
    return this.resolveAgentBackend(provider);
  }

  private resolveCliBackend(provider: string): ImplementBackendSelection {
    if (provider === 'openai') return { configured: 'codex-cli', selected: 'codex-cli', provider };
    if (provider === 'anthropic') return { configured: 'claude-cli', selected: 'claude-cli', provider };
    throw new ConfigurationError(
      `Implement stage backend "cli" requires provider "anthropic" or "openai". Got "${provider}".`
    );
  }

  private resolveAgentBackend(provider: string): ImplementBackendSelection {
    if (provider === 'anthropic') return { configured: 'anthropic-agent', selected: 'anthropic-agent', provider };
    if (provider === 'openai') return { configured: 'openai-agent', selected: 'openai-agent', provider };
    throw new ConfigurationError(`Implement stage requires provider "anthropic" or "openai". Got "${provider}".`);
  }

  private createAdapter(backendSelection: ImplementBackendSelection): ImplementerBackend {
    switch (backendSelection.selected) {
      case 'claude-cli': return new ClaudeCliAdapter(this.configService, this.presenter);
      case 'codex-cli': return new CodexCliAdapter(this.configService, this.presenter);
      case 'openai-agent': return new OpenAIAgentAdapter(this.configService, this.presenter);
      default: return new AnthropicAgentAdapter(this.configService, this.presenter);
    }
  }

  /**
   * Builds the filesystem path for the current implementation verification run.
   *
   * @param ticketKey - Ticket identifier used to scope the persisted run
   * @param repoDir - Selected repository directory, used for namespacing
   * @returns Absolute path to the persisted verification run file
   */
  private getImplementVerificationRunPath(ticketKey: string, repoDir?: string): string {
    const stateDirectory = getWfStateDir();
    const repoName = repoDir ? path.basename(repoDir) : 'repo';
    const timestamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
    return path.join(stateDirectory, 'implement-verification', repoName, `${ticketKey}-${timestamp}.json`);
  }

  private writeRunArtifact(
    ticket: TicketArtifact,
    options: ImplementerOptions,
    backendSelection: ImplementBackendSelection,
    verificationScripts: VerificationScript[]
  ): string {
    const filePath = this.getImplementVerificationRunPath(ticket.ticketKey, options.repoDir);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeImplementVerificationRunFile(filePath, {
      ticketKey: ticket.ticketKey,
      repoDir: options.repoDir ?? process.cwd(),
      backendConfigured: backendSelection.configured,
      backendSelected: backendSelection.selected,
      provider: backendSelection.provider,
      verificationScripts: verificationScripts.map(({ id, command }) => ({ id, command })),
      startedAt: new Date().toISOString(),
    });
    return filePath;
  }

  private async executeInvestigation(ticket: TicketArtifact, planArtifact: PlanArtifact): Promise<ImplementerResult> {
    this.presenter.stageHeader(3, 'Investigation Findings', { icon: '🔍' });
    this.presenter.progress('─'.repeat(70));
    this.presenter.progress('  Generating findings and recommendations...');

    const backend = this.configService.get<string>('stages.implement.backend', resolveDefaultStageBackend('implement'));
    const findings = backend === 'standard'
      ? await this.aiService.generateFindings(planArtifact.plan, ticket.content)
      : await this.generateFindingsViaStageAgent(planArtifact, ticket);
    const findingsPath = planArtifact.path.replace('.json', '-findings-and-recommendations.json');
    fs.mkdirSync(path.dirname(findingsPath), { recursive: true });
    fs.writeFileSync(findingsPath, JSON.stringify(findings, null, 2), 'utf-8');

    const artifact: FindingsArtifact = { ...findings, path: findingsPath };
    this.logInvestigationResults(artifact, findingsPath);
    return { type: 'investigation', artifact };
  }

  private async generateFindingsViaStageAgent(
    planArtifact: PlanArtifact,
    ticket: TicketArtifact
  ): Promise<FindingsDocument> {
    const result = await this.stageAgentService.chatTurn({
      stage: 'implement',
      userMessage: buildFindingsPrompt(planArtifact.plan, ticket.content),
      systemPrompt: findingsSystemPrompt,
    });
    return parseJsonResponse<FindingsDocument>(result.content);
  }

  private logInvestigationResults(artifact: FindingsArtifact, findingsPath: string): void {
    this.presenter.note('success', '\n✔ Investigation complete', 0);
    this.presenter.printValue(`${colors.bold('  Summary:')} ${colors.bold(colors.cyan(artifact.summary))}`);

    if (artifact.findings.length > 0) {
      this.presenter.section('\n  Findings:');
      for (const [i, f] of artifact.findings.entries()) this.presenter.accent(`    ${i + 1}. ${f}`);
    }
    if (artifact.recommendations.length > 0) {
      this.presenter.section('\n  Recommendations:');
      for (const [i, r] of artifact.recommendations.entries()) this.presenter.accent(`    ${i + 1}. ${r}`);
    }

    this.presenter.section('\n  Conclusion:');
    this.presenter.accent(`    ${artifact.conclusion}`);
    this.presenter.progress(`\n  Saved to: ${findingsPath}`);
  }

  /**
   * Orchestrates the full branch creation workflow: dirty-tree check, source
   * branch selection, pull, and branch creation.
   *
   * @param ticket - Ticket artifact for branch name generation
   * @param planArtifact - Plan artifact with action and metadata
   * @param options - Implementation options including silent/noBranch flags
   * @returns The active or created branch name
   */
  private async handleBranchWorkflow(
    ticket: TicketArtifact, planArtifact: PlanArtifact, options: ImplementerOptions
  ): Promise<string | null> {
    const cwd = options.repoDir;
    const current = await this.gitService.getCurrentBranch(cwd).catch(() => '');
    if (options.isNewRepo || options.stayOnCurrentBranch) return this.skipBranchWorkflow(current, options);
    const isTTY = this.isInteractiveSession();
    const stashInteractive = !options.silent && isTTY;

    if (options.noBranch) {
      return this.handleStayPath(current, planArtifact, options, isTTY, stashInteractive, cwd);
    }
    if (isTTY && await this.promptStayOnBranch(current)) {
      return this.handleStayPath(current, planArtifact, options, isTTY, stashInteractive, cwd);
    }
    return this.createBranchFromSource(ticket, planArtifact, options, isTTY, stashInteractive, cwd);
  }

  private skipBranchWorkflow(current: string, options: ImplementerOptions): string {
    const reason = options.isNewRepo ? 'Skip (newly scaffolded)' : 'Stay (review resolution)';
    if (!options.silent) this.presenter.accent(`  Branch workflow: ${reason}`);
    return current;
  }

  private async promptStayOnBranch(current: string): Promise<boolean> {
    const branchAction = await this.promptService.select({
      message: 'Branch workflow:',
      choices: [
        { name: 'Create new branch from source', value: 'create' },
        { name: `Stay on ${current}`, value: 'stay' },
      ],
      default: 'create',
    });
    return branchAction === 'stay';
  }

  private async createBranchFromSource(
    ticket: TicketArtifact,
    planArtifact: PlanArtifact,
    options: ImplementerOptions,
    interactive: boolean,
    stashInteractive: boolean,
    cwd: string | undefined
  ): Promise<string> {
    const { didStash } = await this.ensureCleanWorkingTree(planArtifact, stashInteractive, cwd);
    const sourceBranch = await this.detectAndSelectSource(interactive, cwd);
    await this.pullLatestFromSource(sourceBranch.name, sourceBranch.current, cwd, options.skipInstall);
    await this.restoreStash(didStash, cwd);

    return this.createOrReuseFeatureBranch(ticket, planArtifact, options, interactive, sourceBranch.name, cwd);
  }

  private async detectAndSelectSource(
    interactive: boolean,
    cwd: string | undefined
  ): Promise<{ name: string; current: string }> {
    this.presenter.progress('  Detecting source branches...');
    const branchInfo = await this.gitService.getBranchInfo(cwd);
    const devBranches = this.gitService.detectDevelopmentBranches(branchInfo.all);
    const mainBranch = this.gitService.detectMainBranch(branchInfo.all);

    const name = await this.resolveSourceBranch({
      branchInfo, devBranches, mainBranch, interactive, cwd,
    });
    return { name, current: branchInfo.current };
  }

  private async createOrReuseFeatureBranch(
    ticket: TicketArtifact,
    planArtifact: PlanArtifact,
    options: ImplementerOptions,
    interactive: boolean,
    sourceBranch: string,
    cwd: string | undefined
  ): Promise<string> {
    const generatedName = this.generateBranchNameForTicket(ticket, planArtifact, options);
    const pattern = this.resolveBranchNamePattern(options.branchNamePattern);
    const branchName = await this.promptBranchName({ generatedName, interactive, pattern });

    const finalName = await this.checkoutFeatureBranch({
      branchName, sourceBranch, interactive, cwd, patternOverride: options.branchNamePattern,
    });
    this.recordFeatureBranchSource(planArtifact, sourceBranch, finalName);
    return finalName;
  }

  private async checkoutFeatureBranch(params: CheckoutFeatureBranchParams): Promise<string> {
    let branchName = params.branchName;
    for (;;) {
      if (await this.isAlreadyOnBranch(branchName, params.cwd)) return branchName;
      if (await this.tryCreateFeatureBranch(branchName, params)) return branchName;
      branchName = await this.promptCustomBranchName(
        branchName,
        this.resolveBranchNamePattern(params.patternOverride)
      );
    }
  }

  private async isAlreadyOnBranch(branchName: string, cwd: string | undefined): Promise<boolean> {
    const currentBranch = await this.gitService.getCurrentBranch(cwd).catch(() => '');
    if (currentBranch !== branchName) return false;
    this.presenter.note('success', `  Already on branch: ${branchName}`, 0);
    return true;
  }

  private async tryCreateFeatureBranch(branchName: string, params: CheckoutFeatureBranchParams): Promise<boolean> {
    try {
      await this.gitService.createBranch(branchName, {
        baseBranch: params.sourceBranch,
        cwd: params.cwd,
        patternOverride: params.patternOverride,
      });
      this.presenter.note('success', `  Created branch: ${branchName} from ${params.sourceBranch}`, 0);
      return true;
    } catch (error) {
      if (!(error instanceof InvalidBranchNameError) || !params.interactive) throw error;
      this.presenter.note('error', `  ${error.message}`, 0);
      appendToLogFile('ERROR', error.message, 'implement');
      return false;
    }
  }

  private resolveBranchNamePattern(patternOverride?: string): string | undefined {
    return (
      safeBranchNamePattern(patternOverride)
      ?? safeBranchNamePattern(this.configService.get<string>('git.branchNamePattern'))
    );
  }

  /**
   * Records the branch a feature branch was created from — and the feature branch's own name
   * — onto its plan's manifest, so the review stage's SonarQube fallback can later diff
   * against the real base instead of re-guessing it from branch-name heuristics, and can find
   * this manifest by branch name when reviewing a custom plan (which has no ticket key to look
   * it up by). Best-effort: a write failure here shouldn't abort branch creation, since this
   * is a diagnostic hint, not load-bearing state.
   */
  private recordFeatureBranchSource(planArtifact: PlanArtifact, sourceBranch: string, branchName: string): void {
    executeWithCatch({
      fn: () => updatePlanArtifactManifestSourceBranch(planArtifact.path, sourceBranch, branchName),
      onError: error => { this.presenter.note('warning', `  Could not record source branch on plan manifest: ${error}`, 0); },
    });
  }

  private async ensureCleanWorkingTree(
    planArtifact: PlanArtifact,
    interactive: boolean,
    cwd: string | undefined
  ): Promise<{ didStash: boolean }> {
    this.presenter.progress('  Checking working tree status...');
    const status = await this.gitService.getStatus(cwd);
    this.assertNoConflicts(status.conflicted);

    if (!this.hasTrackedChanges(status)) {
      this.presenter.note('success', '  Working tree is clean', 0);
      return { didStash: false };
    }
    return this.promptOrAutoStash(planArtifact, interactive, cwd);
  }

  private assertNoConflicts(conflicted: string[]): void {
    if (conflicted.length === 0) return;
    throw new GitError(
      `Working tree has unresolved merge conflicts: ${conflicted.join(', ')}. `
      + `Resolve them before running implement.`
    );
  }

  private hasTrackedChanges(status: {
    modified: unknown[]; staged: unknown[]; deleted: unknown[]; renamed: unknown[];
  }): boolean {
    return status.modified.length > 0
      || status.staged.length > 0
      || status.deleted.length > 0
      || status.renamed.length > 0;
  }

  private async promptOrAutoStash(
    planArtifact: PlanArtifact,
    interactive: boolean,
    cwd: string | undefined
  ): Promise<{ didStash: boolean }> {
    const stashMessage = path.basename(planArtifact.path) || 'wf-auto-stash';

    if (interactive) {
      const action = await this.promptDirtyTreeAction();
      if (action === 'abort') {
        throw new GitError('Aborted: working tree has uncommitted changes. Commit or stash them first.');
      }
      if (action === 'continue') {
        this.presenter.note('warning', '  Continuing with uncommitted changes in working tree', 0);
        return { didStash: false };
      }
    }

    this.presenter.note('warning', `  Working tree has uncommitted changes — stashing (${stashMessage})...`, 0);
    await this.gitService.stashChanges(stashMessage, cwd);
    return { didStash: true };
  }

  private async promptDirtyTreeAction(): Promise<'stash' | 'continue' | 'abort'> {
    return this.promptService.select<'stash' | 'continue' | 'abort'>({
      message: 'Working tree has uncommitted changes.',
      choices: [
        { name: 'Stash and continue', value: 'stash' },
        { name: 'Continue without stashing', value: 'continue' },
        { name: 'Abort', value: 'abort' },
      ],
    });
  }

  private async resolveSourceBranch(params: {
    branchInfo: BranchInfo;
    devBranches: string[];
    mainBranch: string | undefined;
    interactive: boolean;
    cwd: string | undefined;
  }): Promise<string> {
    const { branchInfo, devBranches, mainBranch, interactive, cwd } = params;

    if (devBranches.length === 1) return this.logSourceBranch(devBranches[0], cwd);
    if (devBranches.length > 1 && interactive) {
      const selected = await promptForSourceBranch(this.promptService, devBranches, mainBranch);
      return this.logSourceBranch(selected, cwd);
    }
    if (devBranches.length > 1) return this.logSourceBranch(devBranches[0], cwd);
    if (mainBranch) return this.logSourceBranch(mainBranch, cwd);

    this.presenter.note('warning', `  No dev or main branch detected — using current branch: ${branchInfo.current}`, 0);
    return branchInfo.current;
  }

  private async logSourceBranch(branch: string, cwd: string | undefined): Promise<string> {
    const hasUpstream = isRemoteBranch(branch) ? true : await this.gitService.hasUpstream(branch, cwd);
    this.presenter.detail('Source branch', hasUpstream ? `${branch} (has upstream)` : branch);
    return branch;
  }

  private async ensureOnSourceBranch(
    sourceBranch: string, currentBranch: string, cwd: string | undefined
  ): Promise<void> {
    if (currentBranch === sourceBranch) return;
    const switched = await this.tryCheckoutSource(sourceBranch, cwd);
    if (!switched) {
      throw new GitError(
        `Cannot switch to source branch '${sourceBranch}' — working tree has conflicting changes.\n`
        + `Stash or commit your changes in ${cwd ?? 'the current directory'}, then retry.`,
        { sourceBranch, cwd },
      );
    }
  }

  private async pullLatestFromSource(
    sourceBranch: string, currentBranch: string, cwd: string | undefined, skipInstall?: boolean
  ): Promise<void> {
    if (sourceBranch.startsWith('remotes/') || sourceBranch.startsWith('origin/')) {
      this.presenter.progress(`  Skipping pull — ${sourceBranch} is a remote tracking ref`);
      return;
    }
    await this.ensureOnSourceBranch(sourceBranch, currentBranch, cwd);
    await this.pullSafe(sourceBranch, cwd);
    await runPostPullDependencyInstall(cwd ?? process.cwd(), skipInstall);
  }

  private async tryCheckoutSource(sourceBranch: string, cwd: string | undefined): Promise<boolean> {
    try {
      await this.gitService.checkoutBranch(sourceBranch, cwd);
      return true;
    } catch {
      return false;
    }
  }

  private async pullSafe(branch: string, cwd: string | undefined): Promise<void> {
    this.presenter.progress(`  Pulling latest from origin/${branch}...`);
    await executeAsyncWithCatch({
      fn: () => this.gitService.pull('origin', branch, cwd),
      onError: () => {
        this.presenter.note('warning', `  Could not pull ${branch} (no upstream or network issue) — continuing with local state`, 0);
      },
    });
  }

  private async restoreStash(didStash: boolean, cwd: string | undefined): Promise<void> {
    if (!didStash) return;
    await executeAsyncWithCatch({
      fn: () => this.gitService.stashPop(cwd),
      onError: () => {
        this.presenter.note('warning', '  Stash pop encountered conflicts. Your changes are in stash@{0} — resolve manually after implementation.', 0);
      },
    });
  }

  private async resolveShouldPull(
    branch: string,
    { interactive, autopilot }: { interactive: boolean; autopilot: ImplementerOptions['autopilot'] }
  ): Promise<boolean> {
    if (!branch) return false;
    if (autopilot?.enabled) {
      appendToLogFile('INFO', `autopilot.answer prompt=pullBranch branch=${branch} answer=${autopilot.config.pullBranch}`, 'implementer');
      return autopilot.config.pullBranch;
    }
    if (!interactive) return true;

    return this.promptService.confirm({ message: `Pull latest changes on ${branch}?`, default: true });
  }

  private async handleStayPath(
    branch: string,
    planArtifact: PlanArtifact,
    options: ImplementerOptions,
    branchInteractive: boolean,
    stashInteractive: boolean,
    cwd: string | undefined
  ): Promise<string> {
    const pullContext = { interactive: branchInteractive, autopilot: options.autopilot };
    if (await this.resolveShouldPull(branch, pullContext)) {
      const { didStash } = await this.ensureCleanWorkingTree(planArtifact, stashInteractive, cwd);
      await this.pullSafe(branch, cwd);
      await runPostPullDependencyInstall(cwd ?? process.cwd(), options.skipInstall);
      await this.restoreStash(didStash, cwd);
    }

    const label = options.noBranch ? `${branch} (--no-branch)` : branch;
    this.presenter.accent(`  Staying on ${label}`);
    return branch;
  }

  /**
   * @param ticket - Ticket artifact for branch name derivation
   * @param planArtifact - Plan artifact with resolution action
   * @param options - Implementation options with slug/pattern overrides
   * @returns Generated branch name string
   */
  private generateBranchNameForTicket(
    ticket: TicketArtifact,
    planArtifact: PlanArtifact,
    options: ImplementerOptions
  ): string {
    if (options.customBranchSlug) {
      return this.generateCustomBranchName(options.customBranchSlug, planArtifact.action);
    }
    const summary = extractSummary(ticket.content);
    return this.generateBranchName(
      ticket.ticketKey, summary, planArtifact.action, options.trackerName, options.branchNamePattern
    );
  }

  private async promptBranchName(params: {
    generatedName: string;
    interactive: boolean;
    pattern?: string;
  }): Promise<string> {
    if (!params.interactive) return params.generatedName;

    const choice = await this.promptService.select({
      message: 'Branch name:',
      choices: [
        { name: params.generatedName, value: 'accept' },
        { name: 'Edit branch name', value: 'edit' },
      ],
      default: 'accept',
    });

    if (choice !== 'edit') return params.generatedName;
    return this.promptCustomBranchName(params.generatedName, params.pattern);
  }

  private async promptCustomBranchName(defaultName: string, pattern?: string): Promise<string> {
    const customName = await this.promptService.input({
      message: 'Enter branch name:',
      default: defaultName,
      validate: (input: string) => validateBranchNameInput(input, pattern),
    });
    return sanitizeBranchNameInput(customName);
  }

  private isInteractiveSession(): boolean {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY);
  }

  private generateBranchName(
    ticketKey: string,
    summary: string,
    action: ResolutionAction,
    trackerName: string,
    patternOverride?: string
  ): string {
    const prefix = this.resolveBranchPrefix(action);
    const isAtlassian = trackerName === 'jira' || trackerName === 'bitbucket';
    const formattedKey = isAtlassian ? ticketKey.toUpperCase() : ticketKey;
    const prefixPart = `${prefix}/${formattedKey}__`;

    const slug = slugify(summary);
    const truncatedSlug = truncateSlug(slug, prefixPart.length);
    if (truncatedSlug !== slug) {
      this.presenter.note('warning', `  Branch name truncated to fit ${MAX_BRANCH_NAME_LENGTH} char limit`, 0);
    }

    const branchName = `${prefixPart}${truncatedSlug}`;
    this.validateBranchPattern(branchName, patternOverride);
    return branchName;
  }

  private resolveBranchPrefix(action: ResolutionAction): string {
    const mapping = this.configService.get<Record<ResolutionAction, string>>(
      'git.branchPrefixMapping',
      defaultPrefixMapping
    );
    return mapping[action] || 'feature';
  }

  private validateBranchPattern(branchName: string, patternOverride?: string): void {
    const pattern = patternOverride ?? this.configService.get<string>('git.branchNamePattern');
    if (!pattern) return;
    const [matches] = executeWithCatch({
      fn: () => new RegExp(pattern).test(branchName),
      onError: () => { this.presenter.note('warning', `  Invalid branch pattern in config (git.branchNamePattern): ${pattern}`, 0); },
    });
    if (matches === false) this.presenter.note('warning', `  Generated branch name "${branchName}" does not match pattern: ${pattern}`, 0);
  }

  private generateCustomBranchName(artifactStem: string, action: ResolutionAction): string {
    const prefix = this.resolveBranchPrefix(action);
    const slug = slugify(artifactStem);
    const prefixPart = `${prefix}/`;
    const truncatedSlug = truncateSlug(slug, prefixPart.length);

    if (truncatedSlug !== slug) {
      this.presenter.note('warning', `  Branch name truncated to fit ${MAX_BRANCH_NAME_LENGTH} char limit`, 0);
    }
    return `${prefixPart}${truncatedSlug}`;
  }
}
