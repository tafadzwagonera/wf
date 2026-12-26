import type {
  ResolutionAction,
  FindingsArtifact,
  ProviderSessionIdCallback,
  VerificationOutcome,
  PlanProblem,
  ResolutionHistory,
} from '../common/types/agent.schema';
import type { StepVerificationSummary } from '../plan/step-verification.schema';

export type {
  VerificationScript,
  VerificationOutcome,
  ImplementBackendName,
  ImplementBackendSelection,
  VerificationFailureCategory,
  RetryScopeStrategy,
  VerificationFailureClassification,
  ImplementerOptions,
  ImplementRunArtifact,
  VerificationAttemptArtifact,
  ResolutionAction,
  TicketArtifact,
  PlanArtifact,
  ReviewArtifact,
  ModelRouting,
  FindingsArtifact,
  PlanProblem,
  ResolutionHistory,
  ImplementerBackend,
} from '../common/types/agent.schema';

export type ImplementerResult
  = | {
    type: 'implementation'; hasChanges: boolean; branchName: string | null; sessionId?: string;
    verificationOutcomes: VerificationOutcome[]; passCount?: number; modelsUsed?: string[];
    resolvedSkills?: string[];
    stepVerification?: StepVerificationSummary;
    planProblems?: PlanProblem[];
    finishedPhases?: string[];
  }
  | { type: 'investigation'; artifact: FindingsArtifact };

export type ImplementationResult = Extract<ImplementerResult, { type: 'implementation' }>;

export interface FetcherOptions {
  trackerName: string;
  repo?: string;
  skipExisting?: boolean;
  baseDir?: string;
  silent?: boolean;
}

export interface PlannerOptions {
  action: ResolutionAction;
  skipExisting?: boolean;
  affectedRepositories?: string[];
  repoDir?: string;
  contextRepoDirs?: string[];
  silent?: boolean;
  sourceKind?: 'ticket' | 'custom';
  onProgress?: (line: string) => void;
  uiDesignScreenshots?: string[];
  figma?: boolean;
  resumeProviderSessionId?: string;
  onProviderSessionId?: ProviderSessionIdCallback;
  loadedSkills?: string[];
  resolutionHistory?: ResolutionHistory;
}

export interface ReviewerOptions {
  skipExisting?: boolean;
  repoDir?: string;
  contextRepoDirs?: string[];
  multiRepo?: boolean;
  suppressHeader?: boolean;
  silent?: boolean;
  resumeProviderSessionId?: string;
  priorStageSummary?: string;
  forkSession?: boolean;
  onProgress?: (line: string) => void;
  onProviderSessionId?: ProviderSessionIdCallback;
  estimatedComplexity?: string;
  passCount?: number;
  sonar?: boolean;
  figma?: boolean;
  commentPolicy?: boolean;
  trackerName?: string;
  planArtifactPath?: string;
  commitDescriptionPath?: string;
  action?: ResolutionAction;
}
