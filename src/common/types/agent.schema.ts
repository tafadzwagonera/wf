import { z } from 'zod';
import { autopilotConfigSchema } from '../../autopilot/autopilot.types';
import { isValidRegexPattern, verificationPolicySchema } from './verification.schema';
import { planPhaseSchema, resolutionPlanSchema } from './ai.schema';
import { codeReviewSchema } from './review.schema';
import type { CodeIssue } from './review.schema';
import { designConformanceFindingSchema } from './design-conformance.schema';
import type { verificationOutcomeSchema } from './verification.schema';
import type { StageRecordEntry } from './session.schema';
import type { VerificationSkipCache } from '../../integrations/ai/adapters/verification-skip/verification-skip';

export const verificationScriptSchema = z.object({
  id: z.string(),
  name: z.string(),
  command: z.string(),
  policy: verificationPolicySchema,
  reason: z.string().optional(),
  earlyExitPattern: z.string().min(1).refine(isValidRegexPattern, {
    message: 'must be a valid regular expression',
  }).optional(),
  group: z.string().min(1).optional(),
  aliases: z.array(z.string()),
});

export const implementBackendNameSchema = z.enum(['anthropic-agent', 'openai-agent', 'claude-cli', 'codex-cli']);

export const implementBackendSelectionSchema = z.object({
  configured: implementBackendNameSchema,
  selected: implementBackendNameSchema,
  provider: z.string(),
});

export const verificationFailureCategorySchema = z.enum([
  'parse',
  'lint',
  'typecheck',
  'test-compile',
  'test-runtime',
  'build',
  'command',
  'unknown',
]);

export const retryScopeStrategySchema = z.enum(['surgical', 'paired-files', 'broad-context']);

export const verificationFailureClassificationSchema = z.object({
  category: verificationFailureCategorySchema,
  implicatedFiles: z.array(z.string()),
  companionFiles: z.array(z.string()),
  rootSignal: z.string(),
  strategy: retryScopeStrategySchema,
  confidence: z.enum(['high', 'medium', 'low']),
});

export const planProblemSchema = z.object({
  step: z.number().int().positive(),
  reason: z.string().min(1),
  instead: z.string().min(1),
});

export const implementRunArtifactSchema = z.object({
  ticketKey: z.string(),
  repoDir: z.string(),
  backendConfigured: implementBackendNameSchema,
  backendSelected: implementBackendNameSchema,
  provider: z.string(),
  verificationScripts: z.array(
    z.object({
      id: z.string(),
      command: z.string(),
    })
  ),
  startedAt: z.string(),
  planProblems: z.array(planProblemSchema).optional(),
  designConformance: z.array(designConformanceFindingSchema).optional(),
});

export const verificationAttemptArtifactSchema = z.object({
  ticketKey: z.string(),
  attemptNumber: z.number(),
  backend: implementBackendNameSchema,
  command: z.string(),
  exitCode: z.number(),
  failed: z.boolean(),
  classification: verificationFailureClassificationSchema,
  fingerprint: z.string(),
  progress: z.object({
    advancedStage: z.boolean(),
    reducedDiagnostics: z.boolean(),
    narrowedFileSet: z.boolean(),
  }),
  retryScope: z.array(z.string()),
  createdAt: z.string(),
});

export const resolutionActionSchema = z.enum(['feature', 'fix', 'investigate']);

export const ticketArtifactSchema = z.object({
  ticketKey: z.string(),
  content: z.string(),
  path: z.string(),
  fromCache: z.boolean().optional(),
});

export const planArtifactSchema = z.object({
  plan: resolutionPlanSchema,
  action: resolutionActionSchema,
  path: z.string(),
  fromCache: z.boolean().optional(),
  sessionId: z.string().optional(),
  modelUsed: z.string().optional(),
});

export const reviewArtifactSchema = z.object({
  review: codeReviewSchema,
  path: z.string(),
  approved: z.boolean(),
  sessionId: z.string().optional(),
  modelUsed: z.string().optional(),
});

export const modelRoutingSchema = z.enum(['auto', 'default', 'mechanical']);

export const findingsArtifactSchema = z.object({
  action: z.literal('investigate'),
  summary: z.string(),
  findings: z.array(z.string()),
  recommendations: z.array(z.string()),
  conclusion: z.string(),
  path: z.string(),
});

const autopilotSchema = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(false) }),
  z.object({ enabled: z.literal(true), config: autopilotConfigSchema }),
]);

export const implementerOptionsSchema = z.object({
  trackerName: z.string(),
  repoDir: z.string().optional(),
  additionalRepoDirs: z.array(z.string()).optional(),
  suppressHeader: z.boolean().optional(),
  conversationContext: z.string().optional(),
  customBranchSlug: z.string().optional(),
  allowMultiRepoScope: z.boolean().optional(),
  modelRouting: modelRoutingSchema.optional(),
  silent: z.boolean().optional(),
  noBranch: z.boolean().optional(),
  stayOnCurrentBranch: z.boolean().optional(),
  branchNamePattern: z.string().optional(),
  priorStageSummary: z.string().optional(),
  resumeProviderSessionId: z.string().optional(),
  loadedSkills: z.array(z.string()).optional(),
  isNewRepo: z.boolean().optional(),
  initialPromptOverride: z.string().optional(),
  /** Force the Figma implementation skill on, overriding `stages.implement.figma` config (CLI `--figma`). */
  figma: z.boolean().optional(),
  /** Skip post-pull dependency install (use when node_modules is known-clean). */
  skipInstall: z.boolean().optional(),
  designConformanceRequested: z.boolean().optional(),
  concurrency: z.number().int().min(1).optional(),
  onRecords: z.custom<RecordsCallback>().optional(),
  onProviderSessionId: z.custom<ProviderSessionIdCallback>().optional(),
  autopilot: autopilotSchema.optional(),
});

export const agentStageNameSchema = z.enum(['plan', 'review', 'generate', 'implement']);

export const stageProgressCallbackSchema = z.custom<(line: string) => void>();

export const buildTaskBriefParamsSchema = z.object({
  ticketKey: z.string(),
  repoName: z.string(),
  repoFiles: z.array(z.string()),
  contextFiles: z.array(z.string()).optional(),
  trackedFilePaths: z.array(z.string()),
  verificationScripts: z.array(verificationScriptSchema),
  planSteps: z.array(z.string()),
  planSummary: z.string().optional(),
  planRisks: z.array(z.string()).optional(),
  assumptionEvidence: z.string().optional(),
  planAction: resolutionActionSchema.optional(),
  skillFragment: z.string().optional(),
  continuationSkillFragment: z.string().optional(),
  reminderSkillNames: z.array(z.string()).optional(),
  tddConfigured: z.boolean().optional(),
  figmaContextSection: z.string().optional(),
  phases: z.array(planPhaseSchema).optional(),
});

export const buildPlanContextParamsSchema = buildTaskBriefParamsSchema.extend({
  repoDir: z.string(),
});

export type AgentStageName = z.infer<typeof agentStageNameSchema>;
export type FindingsArtifact = z.infer<typeof findingsArtifactSchema>;
export type ImplementBackendName = z.infer<typeof implementBackendNameSchema>;
export type ImplementBackendSelection = z.infer<typeof implementBackendSelectionSchema>;
export type ImplementerOptions = z.infer<typeof implementerOptionsSchema>;
export type ImplementRunArtifact = z.infer<typeof implementRunArtifactSchema>;
export type PlanProblem = z.infer<typeof planProblemSchema>;
export type ModelRouting = z.infer<typeof modelRoutingSchema>;
export type PlanArtifact = z.infer<typeof planArtifactSchema>;
export type ResolutionAction = z.infer<typeof resolutionActionSchema>;
export type RetryScopeStrategy = z.infer<typeof retryScopeStrategySchema>;
export type ReviewArtifact = z.infer<typeof reviewArtifactSchema>;
export type StageProgressCallback = (line: string) => void;
export type ProviderSessionIdCallback = (providerSessionId: string) => void;
export type RecordsCallback = (records: StageRecordEntry[]) => void;
export type TicketArtifact = z.infer<typeof ticketArtifactSchema>;
export type VerificationAttemptArtifact = z.infer<typeof verificationAttemptArtifactSchema>;
export type VerificationFailureCategory = z.infer<typeof verificationFailureCategorySchema>;
export type VerificationFailureClassification = z.infer<typeof verificationFailureClassificationSchema>;
export type VerificationScript = z.infer<typeof verificationScriptSchema>;
export type VerificationOutcome = z.infer<typeof verificationOutcomeSchema>;
export type BuildTaskBriefParams = z.infer<typeof buildTaskBriefParamsSchema>;
export type BuildPlanContextParams = z.infer<typeof buildPlanContextParamsSchema>;

export type ResolutionHistory = {
  previousPlanPath?: string;
  previousDiffPath?: string;
  repeatedIssues: CodeIssue[];
};

export type ImplementerBackend = {
  generateAndVerify(params: {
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
  }): Promise<{
    sessionId?: string;
    verificationOutcomes: VerificationOutcome[];
    passCount?: number;
    modelsUsed?: string[];
    verificationPassCount?: number;
    planProblems?: PlanProblem[];
    finalMessage?: string;
  }>;
};
