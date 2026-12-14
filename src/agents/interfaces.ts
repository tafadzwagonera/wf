import type {
  ResolutionAction,
  FindingsArtifact,
  TicketArtifact,
  PlanArtifact,
  ImplementerOptions,
  ProviderSessionIdCallback,
  VerificationScript,
  VerificationOutcome,
  PlanProblem,
} from '../common/types/agent.schema';
import type { CodeIssue } from '../common/types/review.schema';
import type { StepVerificationSummary } from '../common/types/step-verification.schema';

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
} from '../common/types/agent.schema';

export type ImplementerResult
  = | {
    type: 'implementation'; hasChanges: boolean; branchName: string | null; sessionId?: string;
    verificationOutcomes: VerificationOutcome[]; passCount?: number; modelsUsed?: string[];
    resolvedSkills?: string[];
    stepVerification?: StepVerificationSummary;
    planProblems?: PlanProblem[];
  }
  | { type: 'investigation'; artifact: FindingsArtifact };

export interface FetcherOptions {
  trackerName: string;
  repo?: string;
  skipExisting?: boolean;
  baseDir?: string;
  silent?: boolean;
}

export interface ResolutionHistory {
  previousPlanPath?: string;
  previousDiffPath?: string;
  repeatedIssues: CodeIssue[];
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
  forkSession?: boolean;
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

export interface ImplementerBackend {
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
    verificationPassOffset?: number;
  }): Promise<{
    sessionId?: string;
    verificationOutcomes: VerificationOutcome[];
    passCount?: number;
    modelsUsed?: string[];
    verificationPassCount?: number;
    planProblems?: PlanProblem[];
  }>;
}
