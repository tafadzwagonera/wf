import { Injectable } from '@nestjs/common';
import { AiService, parseJsonResponse } from '../integrations/ai/ai.service';
import { GitService } from '../integrations/git/git.service';
import {
  stepFidelityResponseSchema,
  stepFidelityResponseJsonSchema,
} from '../common/types/step-spec-fidelity.schema';
import type {
  StepFidelityFinding,
  StepFidelityFailure,
  StepFidelityVerificationResult,
} from '../common/types/step-spec-fidelity.schema';
import type { PlanProblem } from '../common/types/agent.schema';
import type { WfAiProviderName, WfBackendMode } from '../common/types/config.schema';
import { executeAsyncWithCatch } from '../common/utils/execute-with-catch';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { splitDiffIntoFileSections } from '../common/utils/commit-diff-stat';
import { mapWithConcurrency } from '../common/utils/map-with-concurrency';
import { mentionsPath } from '../common/utils/mentions-path';
import {
  EVIDENCE_FLOOR_CHARS, allocateEvidence, type EvidenceSection,
} from './plan-step-evidence-budget';
import { collectUntrackedFiles, type UntrackedFile } from './untracked-files';

export type StepPlanProblem = Omit<PlanProblem, 'step'>;

export type AssessableStep = {
  index: number; text: string; intent?: string | null; planProblem?: StepPlanProblem;
};

const FIDELITY_CEILING_CHARS = 120_000;
const UNSECTIONED_DIFF_PATH = '(unsectioned diff)';
const UNTRACKED_EVIDENCE_HEADING = '## New untracked files (full content; not part of the diff above)';

const clampFidelityBudget = (measuredTotal: number): number =>
  Math.min(FIDELITY_CEILING_CHARS, Math.max(EVIDENCE_FLOOR_CHARS, measuredTotal));

const stripSectionHeading = (rendered: string, filePath: string): string =>
  rendered.slice(`### ${filePath}\n`.length);

export interface StepSpecFidelityRunParams {
  stepText: string;
  diff: string;
  intent?: string | null;
  planProblem?: StepPlanProblem;
  provider?: WfAiProviderName;
  model?: string;
  backend?: WfBackendMode;
}

type RunResult = { findings: StepFidelityFinding[]; claimCount: number; failure?: StepFidelityFailure };

const fidelityTaskInstructions = [
  'Extract every LITERAL, CONCRETE claim the plan step makes — claims that can be proven or',
  'disproven by reading the diff alone:',
  String.raw`  - Regular expression patterns (e.g. /\.(vue|tsx|jsx)$/)`,
  '  - Required function parameters, return conditions, or return values',
  '    (e.g. "returns null when totalSamples < 3")',
  '  - Required test assertion targets (e.g. "must assert `occurrences` and `totalSamples`")',
  '  - Exact threshold values, constant names, or string literals',
  '',
  'For each literal claim, check whether the diff satisfies it exactly.',
  '',
  'Classify each deviation as:',
  '  - "error"   — the step specifies X and the diff shows Y (concrete mismatch)',
  '  - "warning" — the step specifies X and the diff is silent (cannot confirm from diff alone)',
  '',
  'Do NOT flag:',
  '  - Anything the step does not explicitly specify',
  '  - Style, naming conventions, or subjective quality',
  '  - Steps whose content is "run tests" or "commit" — those are not verifiable from a diff',
  '',
  'Return ONLY valid JSON:',
  '{"claimCount":<number of literal claims you extracted and checked>,"findings":[{"severity":"error","claim":"<exact literal>","deviation":"<what diff shows or lacks>"}]}',
  '',
  'Return {"claimCount":<n>,"findings":[]} when there are no deviations; claimCount is 0 when the step makes no literal claim.',
].join('\n');

const EVIDENCE_GAP_NOTE = [
  'Note: the diff contains "[... evidence gap: N chars omitted ...]" markers or omitted files.',
  'Content beyond a gap is unknown, not absent — do not flag claims solely because they sit in a gap.',
  '',
  '',
].join('\n');

const intentRule = [
  'The step states an intent in the Intent section. When the diff satisfies that intent, a literal that differs from the diff is a "warning", not an "error".',
  'Only intents checkable from the diff count: a vague or unverifiable intent gives no downgrade.',
].join('\n');

const buildIntentSection = (intent?: string | null): string =>
  intent?.trim() ? `## Intent\n\n${intent.trim()}\n\n` : '';

const buildIntentRuleSuffix = (intent?: string | null): string => intent?.trim() ? `\n\n${intentRule}` : '';

const planProblemRule = [
  'The implementer reported this step as wrong and says what it did instead. Judge whether the alternative is sound.',
  'If the alternative is sound, a literal that differs from the diff is a "warning", not an "error".',
  'If the alternative is unsound or unrelated to the step purpose, literal mismatches stay "error".',
].join('\n');

const buildPlanProblemSection = (planProblem?: StepPlanProblem): string =>
  planProblem
    ? `## Implementer reported\n\nReason: ${planProblem.reason}\nDone instead: ${planProblem.instead}\n\n`
    : '';

const buildPlanProblemRuleSuffix = (planProblem?: StepPlanProblem): string =>
  planProblem ? `\n\n${planProblemRule}` : '';

export type SpecFidelityPromptOptions = {
  stepText: string;
  diff: string;
  intent?: string | null;
  planProblem?: StepPlanProblem;
};

export const buildSpecFidelityPrompt = (options: SpecFidelityPromptOptions): string => {
  const { stepText, diff, intent, planProblem } = options;
  const gapNote = diff.includes('[... evidence gap:') ? EVIDENCE_GAP_NOTE : '';
  const sections = `${buildIntentSection(intent)}${buildPlanProblemSection(planProblem)}`;
  const rules = `${buildIntentRuleSuffix(intent)}${buildPlanProblemRuleSuffix(planProblem)}`;
  return `## Plan step\n\n${stepText}\n\n${sections}## Changed files diff\n\n${gapNote}${diff}\n\n## Your task\n\n${fidelityTaskInstructions}${rules}`;
};

const toRunParams = (step: AssessableStep, diff: string): StepSpecFidelityRunParams => ({
  stepText: step.text, diff, intent: step.intent, planProblem: step.planProblem,
});

const buildTrackedSections = (diff: string, stepText: string): EvidenceSection[] => {
  const fileSections = splitDiffIntoFileSections(diff);
  if (fileSections.size > 0) {
    return [...fileSections].map(([filePath, content]) => ({
      path: filePath, kind: 'tracked', content, mentioned: mentionsPath(stepText, filePath),
    }));
  }
  return diff.trim() ? [{ path: UNSECTIONED_DIFF_PATH, kind: 'tracked', content: diff, mentioned: true }] : [];
};

const buildUntrackedSections = (untracked: UntrackedFile[], stepText: string): EvidenceSection[] =>
  untracked.map(file => ({
    path: file.path, kind: 'untracked', content: file.content, binary: file.binary,
    mentioned: mentionsPath(stepText, file.path),
  }));

const composeFidelityEvidence = (
  tracked: EvidenceSection[], untracked: EvidenceSection[], rendered: Map<string, string>,
): string => {
  const trackedText = tracked
    .filter(section => rendered.has(section.path))
    .map(section => stripSectionHeading(rendered.get(section.path) ?? '', section.path))
    .join('\n');
  const untrackedText = untracked
    .filter(section => rendered.has(section.path))
    .map(section => rendered.get(section.path) ?? '')
    .join('\n\n');
  if (!untrackedText) return trackedText;
  const untrackedBlock = `${UNTRACKED_EVIDENCE_HEADING}\n\n${untrackedText}`;
  return trackedText ? `${trackedText}\n\n${untrackedBlock}` : untrackedBlock;
};

export type VerifyAllOptions = {
  baseRef?: string;
  assessorTarget?: { assessorProvider?: WfAiProviderName; assessorModel?: string; assessorBackend?: WfBackendMode };
  concurrency: number;
};

@Injectable()
export class StepSpecFidelityService {
  constructor(
    private readonly aiService: AiService,
    private readonly gitService: GitService,
  ) {}

  async verifyAll(
    steps: AssessableStep[],
    repoDir: string,
    options: VerifyAllOptions,
  ): Promise<StepFidelityVerificationResult> {
    const result = this.createVerificationResult(steps);
    const diff = await this.captureDiffOrRecordFailure(result, repoDir, options.baseRef);
    if (diff === undefined) return result;
    const untracked = await collectUntrackedFiles(this.gitService, repoDir);
    await this.processSteps(steps, diff, untracked, result, options);
    return result;
  }

  private async captureDiffOrRecordFailure(
    result: StepFidelityVerificationResult, repoDir: string, baseRef?: string,
  ): Promise<string | undefined> {
    const [diff] = await executeAsyncWithCatch({
      fn: () => this.captureDiff(repoDir, baseRef ?? 'HEAD'),
      onError: err => this.addDiffFailure(result, err),
    });
    return diff;
  }

  private addDiffFailure(result: StepFidelityVerificationResult, error: unknown): void {
    result.failures.push({ category: 'diff', cause: this.extractCause(error) });
  }

  private createVerificationResult(steps: AssessableStep[]): StepFidelityVerificationResult {
    return { findingsPerStep: new Map(steps.map(step => [step.index, []])), failures: [], uncheckedStepIndices: [] };
  }

  private async processSteps(
    steps: AssessableStep[], diff: string, untracked: UntrackedFile[], result: StepFidelityVerificationResult,
    options: VerifyAllOptions,
  ): Promise<void> {
    const { assessorProvider: provider, assessorModel: model, assessorBackend: backend } = options.assessorTarget ?? {};
    const loggedGaps = new Set<string>();
    this.logBatch(steps.length, options.concurrency);
    const runs = await mapWithConcurrency(steps, options.concurrency, step =>
      this.run({
        ...toRunParams(step, this.fitDiffToBudget(diff, untracked, step.text, loggedGaps)), provider, model, backend,
      }),
    );
    this.mergeRuns(steps, runs, result);
  }

  private logBatch(stepCount: number, concurrency: number): void {
    appendToLogFile('INFO', `step-fidelity.batch steps=${stepCount} concurrency=${concurrency}`, 'step-verification');
  }

  private mergeRuns(steps: AssessableStep[], runs: RunResult[], result: StepFidelityVerificationResult): void {
    for (const [i, step] of steps.entries()) {
      result.findingsPerStep.set(step.index, runs[i].findings);
      if (runs[i].claimCount === 0) result.uncheckedStepIndices.push(step.index);
      if (runs[i].failure) {
        result.failures.push({ ...runs[i].failure, stepIndex: step.index });
      }
    }
  }

  async run(params: StepSpecFidelityRunParams): Promise<RunResult> {
    if (!params.diff.trim()) return { findings: [], claimCount: 0 };
    try {
      const res = await this.aiService.execute({
        prompt: buildSpecFidelityPrompt(params),
        maxTokens: 2048, stage: 'implement',
        structuredOutput: { name: 'step_spec_fidelity', schema: stepFidelityResponseJsonSchema },
        ...(params.provider && { provider: params.provider }), ...(params.model && { model: params.model }),
        ...(params.backend && { backend: params.backend }),
      });
      return this.parseAndReturn(res.content);
    } catch (e) {
      return { findings: [], claimCount: 0, failure: { category: 'provider', cause: this.extractCause(e) } };
    }
  }

  private parseAndReturn(content: string): RunResult {
    try {
      const { findings, claimCount } = stepFidelityResponseSchema.parse(parseJsonResponse(content));
      return { findings, claimCount };
    } catch (e) {
      return { findings: [], claimCount: 0, failure: { category: 'response', cause: this.extractCause(e) } };
    }
  }

  private extractCause(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  private async captureDiff(repoDir: string, baseRef: string): Promise<string> {
    return this.gitService.getDiffFromRef(baseRef, repoDir);
  }

  private fitDiffToBudget(diff: string, untracked: UntrackedFile[], stepText: string, loggedGaps: Set<string>): string {
    const tracked = buildTrackedSections(diff, stepText);
    const untrackedSections = buildUntrackedSections(untracked, stepText);
    const sections = [...tracked, ...untrackedSections];
    if (sections.length === 0) return diff;
    const measuredTotal = sections.reduce((sum, section) => sum + section.content.length, 0);
    const { rendered, report } = allocateEvidence(sections, clampFidelityBudget(measuredTotal));
    const gapPaths = [...report.truncated.map(t => t.path), ...report.omitted];
    if (gapPaths.length) this.logGapOnce(`paths=${gapPaths.join(',')}`, loggedGaps);
    if (untrackedSections.length === 0 && gapPaths.length === 0) return diff;
    return composeFidelityEvidence(tracked, untrackedSections, rendered);
  }

  private logGapOnce(detail: string, loggedGaps: Set<string>): void {
    if (loggedGaps.has(detail)) return;
    loggedGaps.add(detail);
    appendToLogFile('WARN', `step-fidelity.diff.truncated ${detail}`, 'step-verification');
  }
}
