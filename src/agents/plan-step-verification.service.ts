import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { Injectable } from '@nestjs/common';
import { AiService, parseJsonResponse } from '../integrations/ai/ai.service';
import { needleSearchReminder } from '../integrations/ai/prompt-fragments';
import { noPlanBeforeToolCallInstruction, planProblemInstruction } from '../integrations/ai/adapters/shared-routing';
import { GitService } from '../integrations/git/git.service';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { ASSESSMENT_EXHAUSTED_PREFIX, ASSESSOR_TURN_TIMEOUTS } from '../common/constants';
import {
  stepAssessmentResponseJsonSchema,
  stepAssessmentResponseSchema,
  type StepAssessment,
  type StepVerificationSummary,
} from '../plan';
import type { AIRequest } from '../common/types/ai.schema';
import { ApiError, ConfigurationError, ExecutionError, ERROR_CODE, type AiProviderError } from '../common/errors/app.error';
import { isAiProviderErrorLike } from '../common/utils/errors';
import { mentionsPath } from '../common/utils/mentions-path';
import { createStallTracker, type StallTracker } from '../common/stall/stall-tracker';
import type { WfAiProviderName, WfBackendMode, WfStepVerificationMode } from '../common/types/config.schema';
import { PullStepAssessorService, type PullStepAssessmentParams } from './pull-step-assessor.service';
import { MAX_IMPLEMENTER_REPLY_CHARS, buildImplementerResponseSection, capImplementerReply } from './implementer-reply';
import { redGreenStepRules } from './red-green-step-rules';
import type { AssessableStep } from './step-spec-fidelity.service';
import { collectUntrackedFiles, type UntrackedFile } from './untracked-files';
import { executeAsyncWithCatch } from '../common/utils/execute-with-catch';
import type { VerificationOutcome } from '../common/types/agent.schema';
import type { CommitPolicy } from '../common/utils/implement-commit-policy';
import {
  EVIDENCE_CEILING_CHARS,
  EVIDENCE_FLOOR_CHARS,
  allocateEvidence,
  buildEvidenceCompletenessSection,
  computeEvidenceBudget,
  gapAwareStatusRules,
  hasEvidenceGaps,
  partitionStepsForPhasedAssessment,
  type EvidenceBudgetReport,
  type EvidenceSection,
} from './plan-step-evidence-budget';
import type { RiskTier } from '../common/types/risk.schema';

export { EVIDENCE_CEILING_CHARS, EVIDENCE_FLOOR_CHARS } from './plan-step-evidence-budget';

const execFileAsync = promisify(execFile);
const FETCH_CEILING_CHARS = 3 * EVIDENCE_CEILING_CHARS;
const OVERSIZE_PROMPT_CHARS = 300_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

const timeoutSubtypes = new Set(['timeout', 'inactivity_timeout']);

const logAssessmentTimeout = (subtype: string, elapsedMs: number): void =>
  appendToLogFile(
    'ERROR', `step-verify.assess.attempt-timeout subtype=${subtype} elapsedMs=${elapsedMs}`, 'step-verification',
  );

const isTimeoutStall = (error: unknown): error is AiProviderError =>
  isAiProviderErrorLike(error) && error.category === 'stall' && timeoutSubtypes.has(error.details?.subtype);

const isTimedOutExhaustion = (error: unknown): error is StepAssessmentExhaustedError =>
  error instanceof StepAssessmentExhaustedError && error.timedOut;

const countStatuses = (statuses: Iterable<StepAssessment>): Record<StepAssessment['status'], number> => {
  const counts = { done: 0, 'not-applicable': 0, 'partially-done': 0, 'not-done': 0, unverifiable: 0 };
  for (const status of statuses) counts[status.status]++;
  return counts;
};

const formatStatusCounts = (counts: Record<StepAssessment['status'], number>): string => [
  `done=${counts.done}`,
  `not-applicable=${counts['not-applicable']}`,
  `unverifiable=${counts.unverifiable}`,
  `partially-done=${counts['partially-done']}`,
  `not-done=${counts['not-done']}`,
].join(' ');

const describeAssessment = (assessment: StepAssessment): string =>
  `index=${assessment.index} status=${assessment.status} missing=${assessment.missing ?? 'n/a'}`;

const normaliseMissing = (missing?: string): string => (missing ?? '').trim().replaceAll(/\s+/g, ' ').toLowerCase();

const toFindingKeys = (findings: readonly StepAssessment[]): string[] => findings
  .toSorted((a, b) => a.index - b.index)
  .map(finding => JSON.stringify([finding.index, normaliseMissing(finding.missing)]));

const toFindingsSnapshotKey = (findings: readonly StepAssessment[]): string | undefined => findings.length
  ? JSON.stringify(toFindingKeys(findings))
  : undefined;

export const isSameFindings = (previous: readonly StepAssessment[], current: readonly StepAssessment[]): boolean => {
  const previousKey = toFindingsSnapshotKey(previous);
  return previousKey !== undefined && previousKey === toFindingsSnapshotKey(current);
};

type StallReason = 'identical-findings' | 'window';

const buildStalledLine = (
  stallReason: StallReason | undefined, pending: number, pendingHistory: readonly number[],
): string =>
  stallReason === 'identical-findings'
    ? `step-verify.stalled reason=identical-findings pending=${pending}`
    : `step-verify.stalled pending=${pending} window=${JSON.stringify(pendingHistory)}`;

const STEP_ASSESSOR_SYSTEM_PROMPT
  = 'You are a meticulous implementation auditor. Judge only from the evidence provided. Output ONLY valid JSON.';

const STEP_ASSESSOR_SYSTEM_PROMPT_WITH_SCHEMA = `${STEP_ASSESSOR_SYSTEM_PROMPT}

Respond with a JSON object matching this schema exactly:
${JSON.stringify(stepAssessmentResponseJsonSchema, null, 2)}`;

const stepAssessorPreamble = [
  STEP_ASSESSOR_SYSTEM_PROMPT,
  '',
  '## Steps to assess',
];

const citeTheGapRule = 'For any step not marked done, quote the exact unmet plan text and name the file you inspected.'
  + ' If the code that satisfies the quoted text exists in the current repository state, mark the step done.'
  + ' Ignore failures in files outside this change\'s diff.';

const citeTheGapLines = ['', citeTheGapRule];

const commandEvidenceRules = [
  '## Command evidence rules',
  '- Matched command step with passed outcome: mark done',
  '- Matched command step with failed outcome: mark not-done (cite the failure output as what is missing)',
  '- Command step matched to a skipped outcome or with no matching entry: mark not-applicable',
  '- Stage-and-commit step with a blocked commit policy and staged or working-tree changes: mark done'
  + ' — the implement stage intentionally leaves work staged; this satisfies the step',
  '- Never mark a policy-blocked commit step as not-done or unverifiable',
  '- Hand-off step (run lint or smokes, check git status or git diff --cached, commit or PR message wording):'
  + ' judge only the parts the evidence shows; parts backed by a matched passed outcome count as done',
  '- Unregistered commands, git-state checks, and commit or PR message or trailer wording that the evidence'
  + ' cannot show: mark not-applicable, not partially-done',
];

const verificationPromptFooter = [
  '',
  'Address ONLY the steps listed above. Read the relevant files first, then apply edits to complete each step fully.',
  needleSearchReminder,
  'After all edits are complete, run each verification command exactly as written.',
  planProblemInstruction,
  [
    'If a step shows [IMPLEMENTER REPORTED PLAN PROBLEM], do not force exact conformance;',
    'keep the alternative when it satisfies the step purpose and confirm or revise the report in the final message.',
  ].join(' '),
  [
    'If a step needs no change because the named file or pattern is already absent, answer with a single-line proof',
    '(for example the grep command and its empty result) plus NO-CHANGE: <path> instead of re-reading files.',
  ].join(' '),
  noPlanBeforeToolCallInstruction,
];

export type PushEvidence = {
  nameStatus: string;
  fileDiffSections: string[];
  untrackedSections: string[];
  budgetReport: EvidenceBudgetReport;
  sections: EvidenceSection[];
};

export type { UntrackedFile } from './untracked-files';

export type ExecutionEvidence = {
  outcomes: VerificationOutcome[];
  commitPolicy?: CommitPolicy;
  stagedFiles: string[];
  commitsSinceBaseline?: number;
};

type PendingRoundContext = {
  sessionId: string | undefined;
  extraPassCount: number;
  stallReason: StallReason | undefined;
  pendingHistory: readonly number[];
};

type PushEvidenceParams = {
  repoDir: string;
  baseRef: string;
  stepTexts: string[];
  affectedFiles?: string[];
  untrackedFiles?: UntrackedFile[];
};

type EvidenceCandidate = { path: string; mentioned: boolean; untracked?: UntrackedFile };

const runGitDiff = async (repoDir: string, args: string[]): Promise<string> => {
  const { stdout } = await execFileAsync('git', ['diff', ...args], { cwd: repoDir, maxBuffer: GIT_MAX_BUFFER });
  return stdout;
};

const parseChangedPaths = (nameStatus: string): string[] => nameStatus
  .split('\n')
  .filter(Boolean)
  .map(line => line.split('\t').at(-1) ?? '')
  .filter(Boolean);

const buildEvidenceCandidates = (
  params: PushEvidenceParams, trackedPaths: string[], untracked: UntrackedFile[],
): EvidenceCandidate[] => {
  const stepText = params.stepTexts.join('\n');
  const affected = new Set(params.affectedFiles ?? []);
  const isMentioned = (filePath: string): boolean => mentionsPath(stepText, filePath) || affected.has(filePath);
  const candidates: EvidenceCandidate[] = [
    ...trackedPaths.map(filePath => ({ path: filePath, mentioned: isMentioned(filePath) })),
    ...untracked.map(file => ({ path: file.path, mentioned: isMentioned(file.path), untracked: file })),
  ];
  return [...candidates.filter(c => c.mentioned), ...candidates.filter(c => !c.mentioned)];
};

const fetchEvidenceSection = async (
  params: PushEvidenceParams, candidate: EvidenceCandidate,
): Promise<EvidenceSection> => {
  if (candidate.untracked) {
    const { path: filePath, content, binary } = candidate.untracked;
    return { path: filePath, kind: 'untracked', content, binary, mentioned: candidate.mentioned };
  }
  const content = await runGitDiff(params.repoDir, [params.baseRef, '--', candidate.path]);
  return { path: candidate.path, kind: 'tracked', content, mentioned: candidate.mentioned };
};

type FetchedEvidence = { sections: EvidenceSection[]; unfetched: string[] };

const fetchEvidenceSections = async (
  params: PushEvidenceParams, trackedPaths: string[], untracked: UntrackedFile[],
): Promise<FetchedEvidence> => {
  const fetched: FetchedEvidence = { sections: [], unfetched: [] };
  let fetchedChars = 0;
  for (const candidate of buildEvidenceCandidates(params, trackedPaths, untracked)) {
    const exhausted = fetchedChars >= FETCH_CEILING_CHARS;
    const section = exhausted ? undefined : await fetchEvidenceSection(params, candidate);
    if (section) fetched.sections.push(section);
    else fetched.unfetched.push(candidate.path);
    fetchedChars += section?.content.length ?? 0;
  }
  return fetched;
};

const renderSectionsOfKind = (
  sections: EvidenceSection[], rendered: Map<string, string>, kind: EvidenceSection['kind'],
): string[] => sections.filter(s => s.kind === kind && rendered.has(s.path)).map(s => rendered.get(s.path) ?? '');

const buildPushEvidence = (nameStatus: string, sections: EvidenceSection[], unfetched: string[]): PushEvidence => {
  const measuredTotal = sections.filter(s => !s.binary).reduce((sum, s) => sum + s.content.length, 0);
  const budget = computeEvidenceBudget({
    measuredTotal, nameStatusLength: nameStatus.length, floor: EVIDENCE_FLOOR_CHARS, ceiling: EVIDENCE_CEILING_CHARS,
  });
  const { rendered, report } = allocateEvidence(sections, budget);
  return {
    nameStatus,
    fileDiffSections: renderSectionsOfKind(sections, rendered, 'tracked'),
    untrackedSections: renderSectionsOfKind(sections, rendered, 'untracked'),
    budgetReport: { ...report, omitted: [...report.omitted, ...unfetched] },
    sections,
  };
};

export const collectPushEvidence = async (params: PushEvidenceParams): Promise<PushEvidence> => {
  const nameStatus = await runGitDiff(params.repoDir, ['--name-status', params.baseRef]);
  const { sections, unfetched } = await fetchEvidenceSections(
    params, parseChangedPaths(nameStatus), params.untrackedFiles ?? [],
  );
  return buildPushEvidence(nameStatus, sections, unfetched);
};

const buildGroupEvidence = (
  evidence: PushEvidence, sections: EvidenceSection[], uncoveredPaths: string[],
): PushEvidence => {
  const fetchedPaths = new Set(evidence.sections.map(s => s.path));
  const unfetched = evidence.budgetReport.omitted.filter(p => !fetchedPaths.has(p));
  return buildPushEvidence(evidence.nameStatus, sections, [...unfetched, ...uncoveredPaths]);
};

const countCommitsSinceBaseline = async (repoDir: string, baseRef?: string): Promise<number | undefined> => {
  if (!baseRef) return undefined;
  const gitArgs = ['rev-list', '--count', `${baseRef}..HEAD`];
  const [result] = await executeAsyncWithCatch({
    fn: () => execFileAsync('git', gitArgs, { cwd: repoDir, maxBuffer: GIT_MAX_BUFFER }),
    onError: () => undefined,
  });
  const count = Number.parseInt(result?.stdout ?? '', 10);
  return Number.isFinite(count) ? count : undefined;
};

type RoundResult = {
  outcome?: PlanStepVerificationOutcome;
  sessionId?: string;
  extraPassCount: number;
  assessmentFailed?: boolean;
  assessmentFailure?: AssessmentFailure;
  pendingIndices?: number[];
  implementerReply?: string;
};

type VerificationLoopState = {
  sessionId?: string;
  extraPassCount: number;
  consecutiveFailures: number;
  lastFailure?: AssessmentFailure;
  implementerReply?: string;
};

type RoundState = {
  activeStepTexts: Map<number, string>; stallTracker: StallTracker; settled: Map<number, StepAssessment>;
  unfinished: Map<number, StepAssessment>;
};

type AssessmentState = {
  stallTracker: StallTracker;
  pendingIndices: number[];
  settled: Map<number, StepAssessment>;
  unfinished: Map<number, StepAssessment>;
};

type AssessmentFailure = { cause: string; timedOut: boolean };

type ExhaustionDetails = {
  pendingIndices: number[];
  failure?: AssessmentFailure;
  progress: StepVerificationProgress;
  settled: Map<number, StepAssessment>;
  unfinished: Map<number, StepAssessment>;
  round: number;
};

type FailureLimitCheck = {
  state: VerificationLoopState;
  params: ResolvedRunParams;
  round: number;
  verificationState: Pick<AssessmentState, 'pendingIndices' | 'settled' | 'unfinished'>;
};

type AssessmentContext = { executionEvidence?: ExecutionEvidence; implementerReply?: string };

export type StepVerificationModeDirective
  = | { source: 'user'; mode: WfStepVerificationMode }
    | { source: 'auto'; complexity: RiskTier; pullSupported: boolean };

type EvidenceSeed = { evidence?: PushEvidence };

type SeedableRunParams = PlanStepVerificationRunParams & { evidenceSeed?: EvidenceSeed };

type ResolvedRunParams = SeedableRunParams & { mode: WfStepVerificationMode };

type ResolvedMode = { mode: WfStepVerificationMode; reason: string; measuredEvidence?: PushEvidence };

type MeasuredEvidence = { evidence: PushEvidence; executionEvidence?: ExecutionEvidence };

export interface PlanStepVerificationRunParams {
  steps: string[];
  planSummary: string;
  repoDir: string;
  affectedFiles?: string[];
  /**
   * The commit HEAD was at before the implement stage ran, captured by
   * `ImplementerAgent.captureCommitBaseline`. `enforceCommitPolicy` soft-resets
   * back to this commit whenever the implement stage committed despite a
   * blocked commit policy — but that reset is skipped for a few safety cases
   * (branch changed, merge commits, commits already pushed). Diffing against
   * this fixed commit (rather than a moving `HEAD`) captures the full,
   * cumulative changeset in both cases: after a successful reset HEAD equals
   * this commit anyway, and when the reset is skipped this is the only ref
   * that still sees the committed-and-not-reset work. Falls back to `'HEAD'`
   * when there's no prior commit to anchor to (e.g. a brand-new repo).
   */
  baseRef?: string;
  verificationOutcomes?: VerificationOutcome[];
  commitPolicy?: CommitPolicy;
  modeDirective?: StepVerificationModeDirective;
  assessorProvider?: WfAiProviderName;
  assessorModel?: string;
  assessorBackend?: WfBackendMode;
  sessionId: string;
  stallWindow: number;
  silent?: boolean;
  planStepNumbers?: number[];
  planProblemLedger?: { add: (problems?: { step: number; reason: string; instead: string }[]) => void };
  runFixRound: (
    prompt: string, sessionId: string,
  ) => Promise<{ sessionId?: string; passCount?: number; finalMessage?: string }>;
  /**
   * Called at the start of each assessment round to refresh the step list with
   * current spec-fidelity errors for only the supplied pending indices. When set, stall is detected by a rolling
   * pending-count history: the loop exits as stalled when the most-recent
   * pending count is no lower than the oldest count in the `stallWindow`-wide
   * window (i.e. no net improvement over the window). Must return a non-empty
   * index-to-text map — never null.
   */
  refreshSteps?: (indices: number[]) => Promise<Map<number, string>>;
  getSuppressed?: () => number;
}

export interface PlanStepVerificationOutcome {
  sessionId?: string;
  summary?: StepVerificationSummary;
  extraPassCount: number;
}

export type StepVerificationProgress = Pick<PlanStepVerificationOutcome, 'sessionId' | 'extraPassCount'>;

type ExhaustedSummaryOptions = {
  pendingIndices: number[]; settled: Map<number, StepAssessment>; unfinished: Map<number, StepAssessment>;
  rounds: number; failureCause?: string; planStepNumbers?: number[];
};

const initialProgress = (params: Pick<PlanStepVerificationRunParams, 'sessionId'>): StepVerificationProgress => ({
  sessionId: params.sessionId, extraPassCount: 0,
});

const fallbackProgress = (
  { outcome }: StepAssessmentExhaustedError, params: Pick<PlanStepVerificationRunParams, 'sessionId'>,
): StepVerificationProgress => ({
  sessionId: outcome.sessionId ?? params.sessionId, extraPassCount: outcome.extraPassCount,
});

const toPlanStepAssessments = (
  assessments: StepAssessment[], planStepNumbers: number[] | undefined,
): StepAssessment[] => planStepNumbers
  ? assessments.map(assessment => ({
      ...assessment,
      index: (planStepNumbers[assessment.index] ?? assessment.index + 1) - 1,
    }))
  : assessments;

const toStepNumbers = (indices: number[], planStepNumbers: number[] | undefined): string =>
  indices.map(index => planStepNumbers?.[index] ?? index + 1).join(', ');

const buildExhaustionMessage = (
  pendingIndices: number[], planStepNumbers: number[] | undefined, failure: AssessmentFailure | undefined,
): string => {
  const causeTag = failure ? ` (assessor reply rejected: ${failure.cause})` : '';
  return `Step assessment failed for unfinished steps: ${toStepNumbers(pendingIndices, planStepNumbers)}${causeTag}`;
};

const buildExhaustedSummary = (
  { pendingIndices, settled, unfinished, rounds, failureCause, planStepNumbers }: ExhaustedSummaryOptions,
): StepVerificationSummary => {
  const exhausted = pendingIndices.map((index): StepAssessment => unfinished.get(index) ?? {
    index,
    status: 'unverifiable',
    missing: `${ASSESSMENT_EXHAUSTED_PREFIX}: ${failureCause ?? 'assessor failed'}`,
  });
  const assessments = toPlanStepAssessments([...settled.values(), ...exhausted], planStepNumbers);
  const counts = countStatuses(assessments);
  return {
    assessments, rounds, done: counts.done + counts['not-applicable'],
    pending: counts['not-done'] + counts['partially-done'], unverifiable: counts.unverifiable, suppressed: 0,
  };
};

export type ExhaustedVerificationOutcome = PlanStepVerificationOutcome & { summary: StepVerificationSummary };

export class StepAssessmentExhaustedError extends ExecutionError {
  readonly outcome: ExhaustedVerificationOutcome;
  readonly timedOut: boolean;
  readonly settled: Map<number, StepAssessment>;

  constructor(
    message: string, outcome: ExhaustedVerificationOutcome, timedOut = false,
    settled = new Map<number, StepAssessment>(),
  ) {
    super(message, outcome);
    this.outcome = outcome;
    this.timedOut = timedOut;
    this.settled = settled;
    this.name = 'StepAssessmentExhaustedError';
  }
}

/**
 * Plan steps carry repo-prefixed paths (e.g. `dummy-client-a/specs/plan.json`) to disambiguate
 * files across a multi-repo workspace listing, but `git diff` output is always relative to
 * the repo's own root (e.g. `specs/plan.json`). Left unstripped, the assessor LLM sees two
 * differently-spelled paths for the same file and can wrongly conclude the step's file was
 * never touched. Stripping the `repoDir` basename prefix here aligns both sides.
 */
export const stripRepoPrefix = (text: string, repoDir: string): string => {
  const repoName = path.basename(repoDir);
  if (!repoName) return text;
  return text.split(`${repoName}/`).join('');
};

export const stripRepoNamePrefix = (steps: AssessableStep[], repoDir: string): AssessableStep[] =>
  steps.map(step => ({ ...step, text: stripRepoPrefix(step.text, repoDir) }));

const maxOutcomeOutput = 4000;

const capOutcomeOutput = (output: string): string =>
  output.length > maxOutcomeOutput ? `${output.slice(0, maxOutcomeOutput)} [truncated]` : output;

const renderOutcomeLine = (outcome: VerificationOutcome): string => {
  if (outcome.status === 'passed') {
    const passedDetail = 'exit 0; output not captured for passing commands';
    return `- \`${outcome.command}\` → passed (${passedDetail}) [policy: ${outcome.policy}]`;
  }
  const base = `- \`${outcome.command}\` → ${outcome.status} [policy: ${outcome.policy}]`;
  if (!outcome.output) return base;
  const indented = capOutcomeOutput(outcome.output).split('\n').map(l => `  ${l}`).join('\n');
  return `${base}\n  \`\`\`\n${indented}\n  \`\`\``;
};

const renderOutcomeLines = (outcomes: VerificationOutcome[]): string =>
  outcomes.length ? outcomes.map(renderOutcomeLine).join('\n') : '(no verification commands were executed)';

const renderCommitPolicyLine = (policy?: CommitPolicy): string => {
  if (!policy) return '';
  return policy.allowsCommit
    ? 'Commit policy: allowed'
    : `Commit policy: blocked (complexity=${policy.complexity})`;
};

const renderStagedLine = (stagedFiles: string[]): string =>
  stagedFiles.length ? `Staged files: ${stagedFiles.join(', ')}` : 'Staged files: none';

const buildEvidenceContextLines = (evidence: ExecutionEvidence): string[] =>
  [
    renderCommitPolicyLine(evidence.commitPolicy),
    renderStagedLine(evidence.stagedFiles),
    ...(evidence.commitsSinceBaseline !== undefined
      ? [`Commits created since baseline: ${evidence.commitsSinceBaseline}`]
      : []),
  ].filter(Boolean);

export const buildExecutionEvidenceSection = (evidence?: ExecutionEvidence): string => {
  if (!evidence) return '';
  return [
    '## Command execution evidence',
    '',
    'Verification commands executed at the end of the implement stage:',
    renderOutcomeLines(evidence.outcomes),
    '',
    ...buildEvidenceContextLines(evidence),
  ].join('\n');
};

const buildPullPromptSections = (context: AssessmentContext): Partial<PullStepAssessmentParams> => {
  const executionEvidenceSection = buildExecutionEvidenceSection(context.executionEvidence);
  const implementerResponseSection = buildImplementerResponseSection(context.implementerReply);
  return {
    ...(executionEvidenceSection && { executionEvidenceSection }),
    ...(implementerResponseSection && { implementerResponseSection }),
  };
};

export const buildStepAssessorPrompt = (
  steps: AssessableStep[], evidence: PushEvidence, context: AssessmentContext = {},
): string => {
  const numbered = steps.map(step => `[Plan step ${step.index}]\n${step.text}`).join('\n\n');
  const section = buildExecutionEvidenceSection(context.executionEvidence);
  const optionalSections = [section, buildImplementerResponseSection(context.implementerReply)]
    .flatMap(optional => (optional ? [optional, ''] : []));
  const parts = [
    ...stepAssessorPreamble, numbered, buildPushEvidenceBody(evidence), ...optionalSections,
    ...gapAwareStatusRules(evidence.budgetReport, steps.map(step => step.index)),
    ...redGreenStepRules(steps),
    ...(section ? ['', ...commandEvidenceRules] : []), ...citeTheGapLines,
  ];
  return parts.join('\n');
};

const buildPushEvidenceBody = (evidence: PushEvidence): string => [
  '',
  '## Changed files (complete list)',
  evidence.nameStatus,
  '',
  '## Per-file diffs',
  evidence.fileDiffSections.join('\n\n'),
  buildUntrackedEvidenceNote(evidence.untrackedSections),
  buildEvidenceCompletenessSection(evidence.budgetReport),
  '',
].join('\n');
const buildUntrackedEvidenceNote = (sections: string[]): string =>
  sections.length ? `\n\n## Untracked new files\n\n${sections.join('\n\n')}` : '';

type FixPromptArgs = {
  pending: StepAssessment[];
  round: number;
  stallWindow?: number;
  stepTexts: Map<number, string>;
  planStepNumbers?: number[];
};

const formatPlanStepSuffix = (planStepNumber: number | undefined): string =>
  planStepNumber === undefined ? '' : ` - plan step ${planStepNumber}`;

export const buildPlanStepVerificationPrompt = (args: FixPromptArgs): string => {
  const { pending, round, stallWindow, stepTexts, planStepNumbers } = args;
  const stallWindowTag = stallWindow === undefined ? '' : ` (stall window: ${stallWindow})`;
  const roundSummary = 'a post-implementation audit found plan steps that are not fully implemented';
  const roundHeader = `Verification round ${round}${stallWindowTag}: ${roundSummary}.`;
  const stepLines = pending.flatMap(step => [
    `Step ${step.index} (${step.status})${formatPlanStepSuffix(planStepNumbers?.[step.index])}`,
    stepTexts.get(step.index) ?? '[Enriched step text unavailable]',
    `Missing: ${step.missing ?? 'No missing reason supplied'}`,
  ]);
  return [roundHeader, '', ...stepLines, ...verificationPromptFooter].join('\n');
};

const partitionAssessments = (
  statuses: StepAssessment[], expectedIndices: number[],
): { assessments: Map<number, StepAssessment>; droppedIndices: number[] } => {
  const expected = new Set(expectedIndices);
  const assessments = new Map<number, StepAssessment>();
  const droppedIndices: number[] = [];
  for (const status of statuses) {
    if (expected.has(status.index) && !assessments.has(status.index)) assessments.set(status.index, status);
    else droppedIndices.push(status.index);
  }
  return { assessments, droppedIndices };
};

const buildZeroAcceptedError = (expectedIndices: number[], droppedIndices: number[]): ApiError => new ApiError(
  ERROR_CODE.AI_PROVIDER_ERROR,
  `Assessor response accepted zero of ${expectedIndices.length} expected step indices`,
  undefined, undefined, { expectedIndices, droppedIndices }, true,
);

const buildUnassessedFallback = (index: number): StepAssessment => ({
  index,
  status: 'not-done',
  missing: 'Not assessed in this round; assessor response omitted this index.',
});

const normalizeCoveragePath = (file: string, repoDir: string): string => {
  const withoutDotSlash = file.trim().replace(/^(?:\.\/)+/, '');
  const prefix = [`${repoDir}/`, `${path.basename(repoDir)}/`].find(candidate => withoutDotSlash.startsWith(candidate));
  return prefix ? withoutDotSlash.slice(prefix.length) : withoutDotSlash;
};

const buildPullAssessorTarget = (
  params: PlanStepVerificationRunParams,
): Pick<PullStepAssessmentParams, 'provider' | 'model' | 'backend'> => ({
  provider: params.assessorProvider,
  model: params.assessorModel,
  ...(params.assessorBackend && { backend: params.assessorBackend }),
});

const findUninspectedPaths = (checklist: string[], inspectedPaths: string[], repoDir: string): string[] => {
  if (checklist.length && !inspectedPaths.length) {
    throw new Error(`Pull assessor reported no inspectedPaths for a checklist of ${checklist.length} files`);
  }
  const inspected = new Set(inspectedPaths.map(file => normalizeCoveragePath(file, repoDir)));
  return checklist.map(file => normalizeCoveragePath(file, repoDir)).filter(file => !inspected.has(file));
};

const downgradeIfUncovered = (status: StepAssessment, stepText: string, uncovered: string[]): StepAssessment => {
  if (status.status !== 'done' && status.status !== 'not-applicable') return status;
  const mentioned = uncovered.filter(file => mentionsPath(stepText, file));
  if (!mentioned.length) return status;
  return { index: status.index, status: 'unverifiable', missing: `Assessor did not inspect ${mentioned.join(', ')}` };
};

export const applyPullCoverageDowngrades = (args: {
  statuses: StepAssessment[];
  steps: AssessableStep[];
  uncoveredPaths: string[];
  repoDir: string;
}): StepAssessment[] => {
  const uncovered = args.uncoveredPaths.map(file => normalizeCoveragePath(file, args.repoDir));
  const textByIndex = new Map(args.steps.map(step => [step.index, step.text]));
  return args.statuses.map(status => downgradeIfUncovered(status, textByIndex.get(status.index) ?? '', uncovered));
};

const buildPushAssessmentRequest = (params: ResolvedRunParams, prompt: string): AIRequest => ({
  prompt,
  systemPrompt: STEP_ASSESSOR_SYSTEM_PROMPT_WITH_SCHEMA,
  temperature: 0, maxTokens: 4096,
  stage: 'implement',
  turnTimeouts: ASSESSOR_TURN_TIMEOUTS,
  structuredOutput: { name: 'plan_step_assessment', schema: stepAssessmentResponseJsonSchema },
  ...(params.assessorProvider && { provider: params.assessorProvider }),
  ...(params.assessorModel && { model: params.assessorModel }),
  ...(params.assessorBackend && { backend: params.assessorBackend }),
});

const toPushParams = (params: PlanStepVerificationRunParams): ResolvedRunParams => ({
  ...params, mode: 'push', evidenceSeed: { evidence: undefined },
});

const errorCause = (error: unknown): string => error instanceof Error ? error.message : String(error);

@Injectable()
export class PlanStepVerificationService {
  constructor(
    private readonly aiService: AiService,
    private readonly gitService: GitService,
    private readonly presenter: CliPresenter,
    private readonly pullStepAssessor: PullStepAssessorService,
  ) {}

  async run(params: PlanStepVerificationRunParams): Promise<PlanStepVerificationOutcome> {
    const { mode, reason, measuredEvidence } = await this.resolveEffectiveMode(params);
    this.logEventAndAppendToLogFile('INFO', `step-verify.mode=${mode} (${reason})`, params.silent);
    const resolved: ResolvedRunParams = { ...params, mode, evidenceSeed: { evidence: measuredEvidence } };
    try {
      const outcome = await this.runVerificationLoop(resolved);
      return this.mapOriginalStepNumbers(outcome, params);
    } catch (error) {
      if (params.modeDirective?.source === 'auto' && mode === 'pull' && isTimedOutExhaustion(error)) {
        return this.runPushFallback(params, error);
      }
      this.logVerificationError(error, params);
      throw error;
    }
  }

  private async runPushFallback(
    params: PlanStepVerificationRunParams, exhausted: StepAssessmentExhaustedError,
  ): Promise<PlanStepVerificationOutcome> {
    const cause = errorCause(exhausted);
    this.logEventAndAppendToLogFile('WARN', `step-verify.mode.fallback from=pull to=push cause=${cause}`, params.silent);
    try {
      const outcome = await this.runVerificationLoop(
        toPushParams(params), fallbackProgress(exhausted, params), exhausted.settled,
      );
      return this.mapOriginalStepNumbers(outcome, params);
    } catch (error) {
      this.logVerificationError(error, params);
      throw error;
    }
  }

  private logVerificationError(error: unknown, params: PlanStepVerificationRunParams): void {
    const level = error instanceof StepAssessmentExhaustedError ? 'WARN' : 'ERROR';
    this.logEventAndAppendToLogFile(level, `step-verify.error cause=${errorCause(error)}`, params.silent);
  }

  private mapOriginalStepNumbers(
    outcome: PlanStepVerificationOutcome | undefined, params: PlanStepVerificationRunParams,
  ): PlanStepVerificationOutcome {
    if (!outcome?.summary || !params.planStepNumbers) return outcome ?? {
      sessionId: params.sessionId, summary: undefined, extraPassCount: 0,
    };
    const assessments = toPlanStepAssessments(outcome.summary.assessments, params.planStepNumbers);
    return { ...outcome, summary: { ...outcome.summary, assessments } };
  }

  private async resolveEffectiveMode(params: PlanStepVerificationRunParams): Promise<ResolvedMode> {
    const directive = params.modeDirective;
    if (!directive) return { mode: 'push', reason: 'default' };
    if (directive.source === 'user') return { mode: directive.mode, reason: 'user override' };
    if (!directive.pullSupported) return { mode: 'push', reason: 'auto — pull assessor provider unsupported' };
    if (directive.complexity === 'high') return { mode: 'pull', reason: 'auto — high complexity' };
    if (directive.complexity === 'low') return { mode: 'push', reason: 'auto — low complexity' };
    return this.routeMediumByMeasuredEvidence(params);
  }

  private async routeMediumByMeasuredEvidence(params: PlanStepVerificationRunParams): Promise<ResolvedMode> {
    const steps = params.steps.map((text, index) => ({ index, text }));
    const [evidence, failure] = await executeAsyncWithCatch({
      fn: () => this.captureEvidence(params, stripRepoNamePrefix(steps, params.repoDir)),
      onError: error => error instanceof Error ? error.message : String(error),
    });
    if (!evidence) {
      this.logEventAndAppendToLogFile('WARN', `step-verify.mode.measure-failed cause=${failure}`, params.silent);
      return { mode: 'push', reason: `auto — medium complexity, evidence measurement failed: ${failure}` };
    }
    return hasEvidenceGaps(evidence.budgetReport)
      ? { mode: 'pull', reason: 'auto — medium complexity, evidence exceeds push budget', measuredEvidence: evidence }
      : { mode: 'push', reason: 'auto — medium complexity, evidence fits push budget', measuredEvidence: evidence };
  }

  private async runVerificationLoop(
    params: ResolvedRunParams, progress = initialProgress(params), seededSettled?: Map<number, StepAssessment>,
  ) {
    let state = this.createVerificationLoopState(progress);
    const verificationState = this.createAssessmentState(params.steps, params.stallWindow, seededSettled);
    for (let round = 1; ; round += 1) {
      const result = await this.runOneRound(params, round, state, verificationState);
      if (result.outcome) return result.outcome;
      verificationState.pendingIndices = result.pendingIndices ?? verificationState.pendingIndices;
      state = this.resolveNextLoopState(state, result);
      this.checkFailureLimit({ state, params, round, verificationState });
    }
  }

  private createVerificationLoopState(progress: StepVerificationProgress): VerificationLoopState {
    return { ...progress, consecutiveFailures: 0 };
  }

  private createAssessmentState(
    steps: string[], stallWindow: number, seededSettled?: Map<number, StepAssessment>,
  ): AssessmentState {
    const pendingIndices = steps.map((_, index) => index).filter(index => !seededSettled?.has(index));
    return {
      stallTracker: createStallTracker({ window: stallWindow }), pendingIndices,
      settled: new Map(seededSettled), unfinished: new Map(),
    };
  }

  private checkFailureLimit({ state, params, round, verificationState }: FailureLimitCheck): void {
    const { consecutiveFailures, lastFailure, sessionId, extraPassCount } = state;
    if (!params.refreshSteps || consecutiveFailures < params.stallWindow) return;
    const causeTag = lastFailure ? ` cause=${lastFailure.cause}` : '';
    const reason = `assessor-failed-${consecutiveFailures}-rounds-in-a-row`;
    this.logEventAndAppendToLogFile(
      'WARN', `step-verify.exhausted reason=${reason}${causeTag} stallWindow=${params.stallWindow}`, params.silent,
    );
    throw this.assessmentExhausted(params, {
      ...verificationState, failure: lastFailure, progress: { sessionId, extraPassCount }, round,
    });
  }

  private resolveNextLoopState(state: VerificationLoopState, result: RoundResult): VerificationLoopState {
    if (!result.assessmentFailed) {
      return {
        sessionId: result.sessionId, extraPassCount: result.extraPassCount, consecutiveFailures: 0,
        implementerReply: result.implementerReply,
      };
    }
    return {
      sessionId: result.sessionId,
      extraPassCount: result.extraPassCount,
      consecutiveFailures: state.consecutiveFailures + 1,
      lastFailure: result.assessmentFailure ?? state.lastFailure,
      implementerReply: state.implementerReply,
    };
  }

  private async runOneRound(
    params: ResolvedRunParams, round: number, state: VerificationLoopState,
    { stallTracker, settled, pendingIndices, unfinished }: AssessmentState,
  ): Promise<RoundResult> {
    const refreshed = params.refreshSteps ? await params.refreshSteps(pendingIndices) : undefined;
    const activeStepTexts = this.selectPendingStepTexts(pendingIndices, refreshed, params.steps);
    const { sessionId, extraPassCount, implementerReply } = state;
    return this.executeRound(
      params, round, { sessionId, extraPassCount, implementerReply },
      { activeStepTexts, stallTracker, settled, unfinished },
    );
  }

  private selectPendingStepTexts(
    pendingIndices: number[], refreshed: Map<number, string> | undefined, steps: string[],
  ): Map<number, string> {
    return new Map(pendingIndices.map(index => [index, refreshed?.get(index) ?? steps[index]]));
  }

  private async executeRound(
    params: ResolvedRunParams, round: number,
    loop: Pick<VerificationLoopState, 'sessionId' | 'extraPassCount' | 'implementerReply'>,
    roundState: RoundState,
  ): Promise<RoundResult> {
    this.logRoundStart(params, round);
    const activeSteps = [...roundState.activeStepTexts].map(([index, text]) => ({ index, text }));
    const { steps: roundResults, failure } = await this.assessSteps(params, activeSteps, loop.implementerReply);
    if (!roundResults) return this.handleAssessmentFailure({
      round, params, progress: { sessionId: loop.sessionId, extraPassCount: loop.extraPassCount },
      pendingIndices: [...roundState.activeStepTexts.keys()], settled: roundState.settled,
      unfinished: roundState.unfinished, failure,
    });
    return this.advanceAssessedRound(params, round, roundResults, loop, roundState);
  }

  private advanceAssessedRound(
    params: ResolvedRunParams, round: number, roundResults: Map<number, StepAssessment>,
    { sessionId, extraPassCount }: Pick<VerificationLoopState, 'sessionId' | 'extraPassCount'>,
    { activeStepTexts, stallTracker, settled, unfinished }: RoundState,
  ): Promise<RoundResult> | RoundResult {
    this.settleTerminalAssessments(roundResults, settled);
    const { statusMap, pending } = this.mergeAndLogAssessments(roundResults, settled, params.silent);
    this.recordUnfinishedAssessments(pending, unfinished);
    const outcome = this.resolveRound(statusMap, pending, round, params, sessionId, extraPassCount, stallTracker);
    if (outcome || !sessionId) return this.finalizeRound(outcome, sessionId, extraPassCount);
    return this.runFixRound(params, pending, round, sessionId, extraPassCount, activeStepTexts);
  }

  private mergeAndLogAssessments(
    roundResults: Map<number, StepAssessment>, settled: Map<number, StepAssessment>, silent?: boolean,
  ): { statusMap: Map<number, StepAssessment>; pending: StepAssessment[] } {
    const statusMap = new Map([...settled, ...roundResults]);
    const pending = this.findPendingAssessments(statusMap);
    this.logPendingStatuses(statusMap, silent);
    return { statusMap, pending };
  }

  private resolveRound(
    statusMap: Map<number, StepAssessment>, pending: StepAssessment[], round: number,
    params: ResolvedRunParams,
    sessionId: string | undefined, extraPassCount: number, stallTracker: StallTracker,
  ): PlanStepVerificationOutcome | null {
    return this.resolveRoundOutcome(
      statusMap, pending, round, params, sessionId, extraPassCount, stallTracker,
    );
  }

  private settleTerminalAssessments(
    assessments: Map<number, StepAssessment>, settled: Map<number, StepAssessment>,
  ): void {
    for (const assessment of assessments.values()) {
      if (assessment.status === 'done' || assessment.status === 'not-applicable' || assessment.status === 'unverifiable') {
        settled.set(assessment.index, assessment);
      }
    }
  }

  private recordUnfinishedAssessments(pending: StepAssessment[], unfinished: Map<number, StepAssessment>): void {
    for (const assessment of pending) unfinished.set(assessment.index, assessment);
  }

  private async runFixRound(
    params: ResolvedRunParams, pending: StepAssessment[], round: number,
    sessionId: string, extraPassCount: number, stepTexts: Map<number, string>,
  ): Promise<RoundResult> {
    const fix = await params.runFixRound(this.buildFixPrompt(pending, round, params, stepTexts), sessionId);
    return {
      sessionId: fix.sessionId,
      extraPassCount: extraPassCount + (fix.passCount ?? 0),
      pendingIndices: pending.map(step => step.index),
      implementerReply: this.recordImplementerReply(fix.finalMessage, params.silent),
    };
  }

  private recordImplementerReply(reply: string | undefined, silent?: boolean): string | undefined {
    if (!reply) return undefined;
    this.logEventAndAppendToLogFile('INFO', `step-verify.fix.reply chars=${reply.length}`, silent);
    if (reply.length > MAX_IMPLEMENTER_REPLY_CHARS) {
      const truncated = `step-verify.fix.reply-truncated chars=${reply.length} max=${MAX_IMPLEMENTER_REPLY_CHARS}`;
      this.logEventAndAppendToLogFile('WARN', truncated, silent);
    }
    return capImplementerReply(reply);
  }

  private findPendingAssessments(statusMap: Map<number, StepAssessment>): StepAssessment[] {
    return [...statusMap.values()].filter(s => s.status === 'partially-done' || s.status === 'not-done');
  }

  private logRoundStart(params: ResolvedRunParams, round: number): void {
    const roundLabel = params.refreshSteps ? `${round}/?` : `${round}/${params.stallWindow}`;
    const message = `step-verify.round.start round=${roundLabel} stallWindow=${params.stallWindow}`;
    this.logEventAndAppendToLogFile('INFO', message, params.silent);
  }

  private buildFixPrompt(
    nowPending: StepAssessment[], round: number, params: ResolvedRunParams, stepTexts: Map<number, string>,
  ): string {
    return buildPlanStepVerificationPrompt({
      pending: nowPending,
      round,
      stallWindow: params.refreshSteps ? undefined : params.stallWindow,
      stepTexts,
      planStepNumbers: params.planStepNumbers,
    });
  }

  private finalizeRound(
    outcome: PlanStepVerificationOutcome | null, sessionId: string | undefined, extraPassCount: number,
  ): RoundResult {
    return { outcome: outcome ?? { sessionId, summary: undefined, extraPassCount }, extraPassCount };
  }

  private handleAssessmentFailure(
    { params, ...details }: ExhaustionDetails & { params: ResolvedRunParams },
  ): RoundResult {
    const { round, progress: { sessionId, extraPassCount }, failure: assessmentFailure } = details;
    if (params.refreshSteps || round < params.stallWindow) {
      return { sessionId, extraPassCount, assessmentFailed: true, assessmentFailure };
    }
    const causeTag = assessmentFailure ? ` cause=${assessmentFailure.cause}` : '';
    const failure = `reason=assessment-failed-on-final-round round=${round} stallWindow=${params.stallWindow}`;
    const reason = `step-verify.exhausted${causeTag} ${failure}`;
    this.logEventAndAppendToLogFile('WARN', reason, params.silent);
    throw this.assessmentExhausted(params, details);
  }

  private assessmentExhausted(
    params: ResolvedRunParams,
    { pendingIndices, failure, progress, settled, unfinished, round }: ExhaustionDetails,
  ): StepAssessmentExhaustedError {
    const { planStepNumbers } = params;
    const summary = buildExhaustedSummary({
      pendingIndices, settled, unfinished, rounds: round, failureCause: failure?.cause, planStepNumbers,
    });
    const message = buildExhaustionMessage(pendingIndices, planStepNumbers, failure);
    return new StepAssessmentExhaustedError(message, { ...progress, summary }, failure?.timedOut ?? false, settled);
  }

  private resolveRoundOutcome(
    statusMap: Map<number, StepAssessment>, nowPending: StepAssessment[], round: number,
    params: ResolvedRunParams,
    sessionId: string | undefined, extraPassCount: number, stallTracker: StallTracker,
  ): PlanStepVerificationOutcome | null {
    if (!nowPending.length) {
      return this.resolveCompleteRound(statusMap, round, params, sessionId, extraPassCount);
    }
    const stallReason = this.detectStall(params, round, nowPending, stallTracker);
    if (sessionId && !stallReason) return null;
    const pendingHistory = stallTracker.history;
    return this.resolvePendingRound(
      statusMap, nowPending, round, params, { sessionId, extraPassCount, stallReason, pendingHistory },
    );
  }

  private resolveCompleteRound(
    statusMap: Map<number, StepAssessment>, round: number, params: ResolvedRunParams,
    sessionId: string | undefined, extraPassCount: number,
  ): PlanStepVerificationOutcome {
    const counts = countStatuses(statusMap.values());
    this.logEventAndAppendToLogFile(
      'INFO',
      `step-verify.complete rounds=${round} steps=${statusMap.size} ${formatStatusCounts(counts)} pending=0`,
      params.silent,
    );
    return { sessionId, summary: { assessments: [...statusMap.values()], rounds: round, done: counts.done + counts['not-applicable'], pending: 0, unverifiable: counts.unverifiable, suppressed: params.getSuppressed?.() ?? 0 }, extraPassCount };
  }

  private detectStall(
    params: ResolvedRunParams, round: number, nowPending: StepAssessment[], stallTracker: StallTracker,
  ): StallReason | undefined {
    const verdict = stallTracker.record({
      metric: nowPending.length,
      snapshotKey: toFindingsSnapshotKey(nowPending),
    });
    if (verdict === 'identical-snapshot') return 'identical-findings';
    const windowStalled = verdict === 'window' || (!params.refreshSteps && round === params.stallWindow);
    return windowStalled ? 'window' : undefined;
  }

  private resolvePendingRound(
    statusMap: Map<number, StepAssessment>, nowPending: StepAssessment[], round: number,
    params: ResolvedRunParams, outcome: PendingRoundContext,
  ): PlanStepVerificationOutcome {
    const { sessionId, extraPassCount, stallReason, pendingHistory } = outcome;
    const pending = nowPending.length;
    const reason = sessionId
      ? buildStalledLine(stallReason, pending, pendingHistory)
      : `step-verify.skipped reason=provider-session-unavailable pending=${pending}`;
    this.logEventAndAppendToLogFile('WARN', reason, params.silent);
    this.logMissedSteps(nowPending, params.silent);
    const counts = countStatuses(statusMap.values());
    return { sessionId, summary: { assessments: [...statusMap.values()], rounds: round, done: counts.done + counts['not-applicable'], pending, unverifiable: counts.unverifiable, suppressed: params.getSuppressed?.() ?? 0 }, extraPassCount };
  }

  private logMissedSteps(nowPending: StepAssessment[], silent?: boolean): void {
    for (const p of nowPending) {
      this.logEventAndAppendToLogFile('WARN', `step-verify.missed ${describeAssessment(p)}`, silent);
    }
  }

  private async assessSteps(
    params: ResolvedRunParams, steps: AssessableStep[], implementerReply?: string,
  ): Promise<{ steps: Map<number, StepAssessment> | undefined; failure?: AssessmentFailure }> {
    const strippedSteps = stripRepoNamePrefix(steps, params.repoDir);
    const measure = this.createRoundMeasurer(params, strippedSteps);
    let failure: AssessmentFailure | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await this.attemptAssessment(params, { strippedSteps, implementerReply }, measure, f => {
        failure = f;
      });
      if (result) return { steps: result };
    }
    appendToLogFile('ERROR', 'step-verify.assess.invalid', 'step-verification');
    return { steps: undefined, failure };
  }

  private createRoundMeasurer(
    params: ResolvedRunParams, strippedSteps: AssessableStep[],
  ): () => Promise<MeasuredEvidence> {
    let measured: MeasuredEvidence | undefined;
    return async () => {
      measured ??= {
        evidence: await this.captureEvidence(params, strippedSteps),
        executionEvidence: await this.collectExecutionEvidence(params),
      };
      return measured;
    };
  }

  private handleAssessmentAttemptError(
    error: unknown, attemptStartedAt: number, onFailure?: (failure: AssessmentFailure) => void,
  ): undefined {
    if (isAiProviderErrorLike(error) && error.category === 'auth') throw error;
    if (error instanceof ConfigurationError) throw error;
    const timedOut = isTimeoutStall(error);
    if (timedOut) {
      logAssessmentTimeout(error.details.subtype, Date.now() - attemptStartedAt);
    }
    const cause = error instanceof Error ? error.message : String(error);
    onFailure?.({ cause, timedOut });
    appendToLogFile('ERROR', `step-verify.assess.attempt-failed cause=${cause}`, 'step-verification');
    return undefined;
  }

  private async attemptAssessment(
    params: ResolvedRunParams, round: { strippedSteps: AssessableStep[]; implementerReply?: string },
    measure: () => Promise<MeasuredEvidence>, onFailure?: (failure: AssessmentFailure) => void,
  ): Promise<Map<number, StepAssessment> | undefined> {
    return measure()
      .then(measured => {
        const attemptStartedAt = Date.now();
        return this.runSingleAssessmentAttempt(params, { ...round, ...measured })
          .catch(error => this.handleAssessmentAttemptError(error, attemptStartedAt, onFailure));
      })
      .catch(error => this.handleAssessmentAttemptError(error, Date.now(), onFailure));
  }

  private async runSingleAssessmentAttempt(
    params: ResolvedRunParams,
    { strippedSteps, evidence, executionEvidence, implementerReply }:
      MeasuredEvidence & { strippedSteps: AssessableStep[]; implementerReply?: string },
  ): Promise<Map<number, StepAssessment>> {
    const context = { executionEvidence, implementerReply };
    const statuses = params.mode === 'pull'
      ? await this.runPullAssessment(params, strippedSteps, evidence, context)
      : await this.runPushAssessment(params, strippedSteps, evidence, context);
    return this.reconcilePartialAssessments(statuses, strippedSteps.map(step => step.index), params.silent);
  }

  private async runPullAssessment(
    params: ResolvedRunParams, strippedSteps: AssessableStep[], evidence: PushEvidence,
    context: AssessmentContext,
  ): Promise<StepAssessment[]> {
    const changedPaths = parseChangedPaths(evidence.nameStatus);
    const untrackedPaths = evidence.sections.filter(s => s.kind === 'untracked').map(s => s.path);
    const { statuses, inspectedPaths } = await this.pullStepAssessor.assess(
      {
        ...this.buildPullAssessmentParams(params, strippedSteps, { changedPaths, untrackedPaths, ...context }),
        turnTimeouts: ASSESSOR_TURN_TIMEOUTS,
      },
    );
    const uncoveredPaths = findUninspectedPaths([...changedPaths, ...untrackedPaths], inspectedPaths, params.repoDir);
    return this.enforcePullCoverage(params, strippedSteps, statuses, uncoveredPaths);
  }

  private buildPullAssessmentParams(
    params: ResolvedRunParams, strippedSteps: AssessableStep[],
    checklist: { changedPaths: string[]; untrackedPaths: string[] } & AssessmentContext,
  ): PullStepAssessmentParams {
    return {
      steps: strippedSteps,
      repoDir: params.repoDir,
      baseRef: params.baseRef ?? 'HEAD',
      changedPaths: checklist.changedPaths,
      untrackedPaths: checklist.untrackedPaths,
      ...buildPullPromptSections(checklist),
      ...buildPullAssessorTarget(params),
    };
  }

  private enforcePullCoverage(
    params: ResolvedRunParams, steps: AssessableStep[], statuses: StepAssessment[], uncoveredPaths: string[],
  ): StepAssessment[] {
    const downgraded = applyPullCoverageDowngrades({ statuses, steps, uncoveredPaths, repoDir: params.repoDir });
    const indices = downgraded.filter((status, i) => status !== statuses[i]).map(status => status.index);
    if (indices.length) this.logCoverageGap(params, { steps, indices, uncoveredPaths });
    return downgraded;
  }

  private logCoverageGap(
    params: ResolvedRunParams, gap: { steps: AssessableStep[]; indices: number[]; uncoveredPaths: string[] },
  ): void {
    const downgradedText = gap.steps.filter(step => gap.indices.includes(step.index)).map(step => step.text).join('\n');
    const paths = gap.uncoveredPaths.filter(file => mentionsPath(downgradedText, file));
    this.logEventAndAppendToLogFile(
      'WARN', `step-verify.pull.coverage-gap indices=${gap.indices.join(',')} paths=${paths.join(',')}`, params.silent,
    );
  }

  private async runPushAssessment(
    params: ResolvedRunParams, strippedSteps: AssessableStep[], evidence: PushEvidence,
    context: AssessmentContext,
  ): Promise<StepAssessment[]> {
    const statuses: StepAssessment[] = [];
    for (const group of this.planAssessmentGroups(params, strippedSteps, evidence)) {
      statuses.push(...await this.assessGroup(params, group, context));
    }
    return statuses;
  }

  private planAssessmentGroups(
    params: PlanStepVerificationRunParams, steps: AssessableStep[], evidence: PushEvidence,
  ): { steps: AssessableStep[]; evidence: PushEvidence }[] {
    const groupBudget = EVIDENCE_CEILING_CHARS - evidence.nameStatus.length;
    const fitsWhole = evidence.budgetReport.totalMeasured <= groupBudget;
    if (fitsWhole || groupBudget < EVIDENCE_FLOOR_CHARS) return [{ steps, evidence }];
    const groups = partitionStepsForPhasedAssessment(steps, evidence.sections, groupBudget);
    if (groups.length > 1) {
      this.logEventAndAppendToLogFile('INFO', `step-verify.assess.phased groups=${groups.length}`, params.silent);
    }
    const uncovered = this.findUncoveredPaths(evidence, groups);
    return groups.map(group => ({
      steps: group.steps, evidence: buildGroupEvidence(evidence, group.sections, uncovered),
    }));
  }

  private findUncoveredPaths(evidence: PushEvidence, groups: { sections: EvidenceSection[] }[]): string[] {
    const covered = new Set(groups.flatMap(group => group.sections.map(s => s.path)));
    return evidence.sections.filter(s => !s.binary && !covered.has(s.path)).map(s => s.path);
  }

  private async assessGroup(
    params: ResolvedRunParams,
    group: { steps: AssessableStep[]; evidence: PushEvidence },
    context: AssessmentContext,
  ): Promise<StepAssessment[]> {
    const prompt = buildStepAssessorPrompt(group.steps, group.evidence, context);
    this.logEvidenceGaps(group.evidence.budgetReport, params.silent);
    if (prompt.length > OVERSIZE_PROMPT_CHARS) {
      this.logEventAndAppendToLogFile('WARN', `step-verify.prompt.oversize chars=${prompt.length}`, params.silent);
    }
    const statuses = await this.requestPushAssessment(params, prompt);
    this.assertGroupIndicesInScope(statuses, group.steps.map(step => step.index));
    this.logUnverifiableEvidenceGap(statuses, group.evidence.budgetReport, params.silent);
    return statuses;
  }

  private assertGroupIndicesInScope(statuses: StepAssessment[], expectedIndices: number[]): void {
    const expected = new Set(expectedIndices);
    const returnedIndices = statuses.map(status => status.index);
    const outOfScope = returnedIndices.filter(index => !expected.has(index));
    const coversAny = returnedIndices.some(index => expected.has(index));
    const coversAll = expectedIndices.every(index => returnedIndices.includes(index));
    if (coversAll || (coversAny && !outOfScope.length)) return;
    throw new Error(
      `Assessor returned indices [${returnedIndices.join(',')}] but expected [${expectedIndices.join(',')}]`,
    );
  }

  private logUnverifiableEvidenceGap(
    statuses: StepAssessment[], report: EvidenceBudgetReport, silent?: boolean,
  ): void {
    const indices = statuses.filter(s => s.status === 'unverifiable').map(s => s.index);
    if (!hasEvidenceGaps(report) || !indices.length) return;
    const paths = [...report.truncated.map(t => t.path), ...report.omitted];
    this.logEventAndAppendToLogFile(
      'WARN', `step-verify.unverifiable.evidence-gap indices=${indices.join(',')} paths=${paths.join(',')}`, silent,
    );
  }

  private async requestPushAssessment(
    params: ResolvedRunParams, prompt: string,
  ): Promise<StepAssessment[]> {
    const response = await this.aiService.execute(buildPushAssessmentRequest(params, prompt));
    return stepAssessmentResponseSchema.parse(parseJsonResponse<unknown>(response.content)).statuses;
  }

  private reconcilePartialAssessments(
    statuses: StepAssessment[], expectedIndices: number[], silent?: boolean,
  ): Map<number, StepAssessment> {
    const { assessments, droppedIndices } = partitionAssessments(statuses, expectedIndices);
    const missingIndices = expectedIndices.filter(index => !assessments.has(index));
    this.logReconciliationAnomalies(missingIndices, droppedIndices, silent);
    if (expectedIndices.length && !assessments.size) {
      throw buildZeroAcceptedError(expectedIndices, droppedIndices);
    }
    for (const index of missingIndices) {
      assessments.set(index, buildUnassessedFallback(index));
    }
    return assessments;
  }

  private logReconciliationAnomalies(missingIndices: number[], droppedIndices: number[], silent?: boolean): void {
    for (const index of missingIndices) this.logReconciliationAnomaly(`missing-index=${index}`, silent);
    for (const index of droppedIndices) this.logReconciliationAnomaly(`dropped-index=${index}`, silent);
  }

  private logReconciliationAnomaly(anomaly: string, silent?: boolean): void {
    this.logEventAndAppendToLogFile('WARN', `step-verify.assess.partial ${anomaly}`, silent);
  }

  private logAssessmentSummary(
    statusMap: Map<number, StepAssessment>,
    counts: Record<StepAssessment['status'], number>,
    silent?: boolean,
  ): void {
    this.logEventAndAppendToLogFile(
      'INFO',
      `step-verify.assessed steps=${statusMap.size} ${formatStatusCounts(counts)}`,
      silent,
    );
  }

  private logPendingStatuses(
    statusMap: Map<number, StepAssessment>, silent?: boolean,
  ): Map<number, StepAssessment> {
    const counts = countStatuses(statusMap.values());
    for (const [, s] of statusMap) {
      if (s.status !== 'done' && s.status !== 'not-applicable') {
        this.logEventAndAppendToLogFile('INFO', `step-verify.status ${describeAssessment(s)}`, silent);
      }
    }
    this.logAssessmentSummary(statusMap, counts, silent);
    return statusMap;
  }

  private async captureEvidence(
    params: SeedableRunParams, strippedSteps: AssessableStep[],
  ): Promise<PushEvidence> {
    const seeded = this.consumeEvidenceSeed(params);
    if (seeded) return seeded;
    const evidence = await collectPushEvidence({
      repoDir: params.repoDir,
      baseRef: params.baseRef ?? 'HEAD',
      stepTexts: strippedSteps.map(step => step.text),
      affectedFiles: params.affectedFiles?.map(file => stripRepoPrefix(file, params.repoDir)),
      untrackedFiles: await collectUntrackedFiles(this.gitService, params.repoDir),
    });
    this.logEvidenceBudget(evidence, params.silent);
    return evidence;
  }

  private consumeEvidenceSeed(params: SeedableRunParams): PushEvidence | undefined {
    const seed = params.evidenceSeed;
    const evidence = seed?.evidence;
    if (seed) seed.evidence = undefined;
    return evidence;
  }

  private logEvidenceBudget(evidence: PushEvidence, silent?: boolean): void {
    const untracked = evidence.sections.filter(s => s.kind === 'untracked').length;
    const files = evidence.sections.length - untracked;
    const { totalMeasured, budget } = evidence.budgetReport;
    const measures = `measured=${totalMeasured} budget=${budget} files=${files} untracked=${untracked}`;
    this.logEventAndAppendToLogFile('INFO', `step-verify.evidence.budget ${measures}`, silent);
  }

  private logEvidenceGaps(report: EvidenceBudgetReport, silent?: boolean): void {
    if (!hasEvidenceGaps(report)) return;
    this.logEventAndAppendToLogFile(
      'WARN', `step-verify.evidence.over-ceiling measured=${report.totalMeasured} budget=${report.budget}`, silent,
    );
    if (report.omitted.length) {
      this.logEventAndAppendToLogFile('WARN', `step-verify.diff.omitted paths=${report.omitted.join(',')}`, silent);
    }
    if (report.truncated.length) {
      const paths = report.truncated.map(t => t.path).join(',');
      this.logEventAndAppendToLogFile('WARN', `step-verify.diff.truncated paths=${paths}`, silent);
    }
  }

  private async collectStagedFiles(repoDir: string): Promise<string[]> {
    const status = await this.gitService.getStatus(repoDir);
    return (status as { staged?: string[] }).staged ?? [];
  }

  private async collectExecutionEvidence(
    params: ResolvedRunParams,
  ): Promise<ExecutionEvidence | undefined> {
    if (!params.verificationOutcomes?.length && !params.commitPolicy) return undefined;
    const stagedFiles = await this.collectStagedFiles(params.repoDir);
    const commitsSinceBaseline = await countCommitsSinceBaseline(params.repoDir, params.baseRef);
    return {
      outcomes: params.verificationOutcomes ?? [],
      ...(params.commitPolicy && { commitPolicy: params.commitPolicy }),
      stagedFiles,
      ...(commitsSinceBaseline !== undefined && { commitsSinceBaseline }),
    };
  }

  logSkip(reason: string, silent?: boolean): void {
    this.logEventAndAppendToLogFile('INFO', `step-verify.skipped reason=${reason}`, silent);
  }

  private logEventAndAppendToLogFile(level: string, message: string, silent?: boolean): void {
    appendToLogFile(level, message, 'step-verification');
    if (!silent) this.presenter.progress(`  [step-verify] ${message}`);
  }
}
