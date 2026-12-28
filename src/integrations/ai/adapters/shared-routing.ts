import { ConfigService } from '@nestjs/config';
import { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { exec } from 'node:child_process';
import { appendToLogFile } from '../../../common/logger/log-file-writer';
import { ConfigurationError } from '../../../common/utils/errors';
import { parsePlanRiskLine } from '../../../common/utils/plan-risk';
import { planStepDescriptions } from '../../../common/utils/plan-steps';
import {
  buildSkillPromptFragmentQuietly, buildSkillReminder, fragmentIncludesSkill, TDD_SKILL_ID,
} from '../../../skills/skill-content';
import {
  agentConfigDirList, consolidateStateGuidance, generatedNamingGuidance, headlessPipelineInstruction,
  implementerDeleteOrphanRule, implementerSearchRule,
} from '../prompt-fragments';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ResolutionPlan } from '../ai.service';
import type { planPhaseSchema } from '../../../common/types/ai.schema';
import type { z } from 'zod';
import type { WfImplementStageModelRoutingThresholdsConfig } from '../../../common/types/config.schema';

export type PlanPhase = z.infer<typeof planPhaseSchema>;
import type { VerificationScript, ModelRouting } from '../../../common/types/agent.schema';
import type { BuildTaskBriefParams, BuildPlanContextParams, PlanProblem } from '../../../common/types/agent.schema';
export type { BuildTaskBriefParams, BuildPlanContextParams } from '../../../common/types/agent.schema';

const execAsync = promisify(exec);

const mechanicalKeywordPatterns = [
  /migrate all/i,
  /replace every/i,
  /update each/i,
  /same pattern across/i,
  /rename all/i,
  /add .+ to every/i,
  /\bfind.and.replace\b/i,
  /\bsearch.and.replace\b/i,
  /\b(bulk|batch|mass)\s+(update|change|edit|modify|rename|delete)/i,
  /\bremove\b.+\bfrom (all|every|each)\b/i,
  /\bdelete\b.+\b(across|everywhere)\b/i,
  /\bapply\b.+\b(across|everywhere|to (all|every|each))\b/i,
];

const mechanicalSemanticPatterns = [
  /\brepeat\b.+\b(across|for each|in every)\b|replicate.+across/i,
  /boilerplate|scaffold/i,
  /same change|uniform/i,
  /for each file|for each module/i,
  /change in all/i,
  /standardize|normalize/i,
  /same way|same approach/i,
];

const creativeSemanticPatterns = [
  /design|architect/i,
  /analyze|investigate/i,
  /implement new|implement novel/i,
  /algorithm|heuristic/i,
  /research|explore/i,
  /refactor|restructure/i,
];

const countPatternMatches = (steps: string[], patterns: RegExp[]): number =>
  steps.filter(step => patterns.some(pattern => pattern.test(step))).length;

const countSemanticSignals = (steps: string[]): { mechanical: number; creative: number } => ({
  mechanical: countPatternMatches(steps, mechanicalSemanticPatterns),
  creative: countPatternMatches(steps, creativeSemanticPatterns),
});

const matchMechanicalKeyword = (steps: string[]): RegExp | null => {
  for (const step of steps) {
    const matched = mechanicalKeywordPatterns.find(pattern => pattern.test(step));
    if (matched) {
      return matched;
    }
  }
  return null;
};

const countTargetedWrites = (plan: ResolutionPlan): number => plan.affectedFiles?.length ?? 0;

const detectThresholdRouting = (
  plan: ResolutionPlan,
  thresholds: WfImplementStageModelRoutingThresholdsConfig | undefined,
  filesCount: number,
  stepsCount: number
): string | undefined => {
  if (plan.estimatedComplexity !== 'medium' && plan.estimatedComplexity !== 'high') return undefined;
  if (thresholds?.maxTargetedWritesForDefault && filesCount > thresholds.maxTargetedWritesForDefault) {
    return `targeted writes threshold exceeded: ${filesCount} targeted writes > ${thresholds.maxTargetedWritesForDefault}`;
  }
  if (thresholds?.maxPlanStepsForDefault && stepsCount > thresholds.maxPlanStepsForDefault) {
    return `plan steps threshold exceeded: ${stepsCount} steps > ${thresholds.maxPlanStepsForDefault}`;
  }
  return undefined;
};

const detectPatternRouting = (steps: string[]): { isMechanical: boolean; reason: string } | undefined => {
  const matched = matchMechanicalKeyword(steps);
  const firstStep = matched ? (steps.find(step => matched.test(step)) ?? '') : '';
  if (matched) return { isMechanical: true, reason: `pattern: "${matched.source}" in step "${firstStep.slice(0, 60)}"` };
  const signals = countSemanticSignals(steps);
  const dominantMechanical = signals.mechanical > 0 && signals.mechanical > signals.creative;
  if (dominantMechanical) {
    return { isMechanical: true, reason: `semantic signals: ${signals.mechanical} mechanical vs ${signals.creative} creative` };
  }
  return undefined;
};

export const detectMechanicalTask = (
  plan: ResolutionPlan,
  thresholds?: WfImplementStageModelRoutingThresholdsConfig
): { isMechanical: boolean; reason: string } => {
  const filesCount = countTargetedWrites(plan);
  const stepsCount = plan.steps.length;
  if (plan.estimatedComplexity === 'low') return { isMechanical: true, reason: `low complexity task (${filesCount} files)` };
  const thresholdReason = detectThresholdRouting(plan, thresholds, filesCount, stepsCount);
  if (thresholdReason) return { isMechanical: true, reason: thresholdReason };
  if (plan.estimatedComplexity === 'high') return { isMechanical: false, reason: 'high complexity task' };
  const highRatio = stepsCount > 0 && filesCount > 3 && filesCount / stepsCount > 3;
  if (highRatio) return { isMechanical: true, reason: `high file-to-step ratio: ${filesCount} files / ${stepsCount} steps` };
  return detectPatternRouting(planStepDescriptions(plan.steps)) ?? { isMechanical: false, reason: 'creative task' };
};

export type ModelRoutingResult = {
  model: string;
  defaultModel: string;
  logMessage: string;
};

const modelConfigExclusiveError
  = 'stages.implement.model and stages.implement.models are mutually exclusive.\n'
    + '  Use stages.implement.model for a single model, or\n'
    + '  Use stages.implement.models for routing-aware model selection (default + mechanical).';

const resolveModelConfig = (
  configService: ConfigService,
  fallbackDefaultModel: string,
  defaultMechanicalModel: string
): { defaultModel: string; mechanicalModel: string } => {
  const singleModel = configService.get<string>('stages.implement.model');
  const modelsConfig
    = configService.get<import('../../../config/public-config').WfImplementStageModelsConfig>('stages.implement.models');
  if (singleModel && modelsConfig) throw new ConfigurationError(modelConfigExclusiveError);
  return {
    defaultModel: modelsConfig?.default || singleModel || fallbackDefaultModel,
    mechanicalModel: modelsConfig?.mechanical || singleModel || defaultMechanicalModel,
  };
};

const buildRoutingResult = (
  model: string,
  defaultModel: string,
  adapterLabel: string,
  suffix: string
): ModelRoutingResult => ({
  model,
  defaultModel,
  logMessage: `[${adapterLabel}] Model routing: ${model} (${suffix})`,
});

export type ModelRoutingParams = {
  routing: ModelRouting;
  fallbackDefaultModel: string;
  defaultMechanicalModel: string;
  configService: ConfigService;
  plan: ResolutionPlan;
  adapterLabel: string;
};

export const resolveModelRouting = (params: ModelRoutingParams): ModelRoutingResult => {
  const { routing, fallbackDefaultModel, defaultMechanicalModel, configService, plan, adapterLabel } = params;
  const { defaultModel, mechanicalModel }
    = resolveModelConfig(configService, fallbackDefaultModel, defaultMechanicalModel);
  if (routing === 'default') return buildRoutingResult(defaultModel, defaultModel, adapterLabel, 'default — user override');
  if (routing === 'mechanical') return buildRoutingResult(mechanicalModel, defaultModel, adapterLabel, 'mechanical — user override');
  const thresholds
    = configService.get<WfImplementStageModelRoutingThresholdsConfig>('stages.implement.modelRoutingThresholds');
  const detection = detectMechanicalTask(plan, thresholds);
  const autoModel = detection.isMechanical ? mechanicalModel : defaultModel;
  const autoLabel = detection.isMechanical ? `auto — mechanical: ${detection.reason}` : `auto — creative: ${detection.reason}`;
  return buildRoutingResult(autoModel, defaultModel, adapterLabel, autoLabel);
};

export {
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_ANTHROPIC_MECHANICAL_MODEL,
  DEFAULT_OPENAI_MODEL,
  DEFAULT_OPENAI_MECHANICAL_MODEL,
} from '../../../common/constants';

export const resolveProviderModel = (
  configService: ConfigService, providerName: string, fallback: string,
): string => {
  const providers = configService.get<Array<{ provider: string; model?: string }>>('ai.providers') ?? [];
  return providers.find(p => p.provider === providerName)?.model ?? fallback;
};

export const normalizeCommand = (command: unknown): string => (typeof command === 'string' ? command.trim() : '');

export const buildAllowedCommands = (verificationScripts: VerificationScript[]): Set<string> =>
  new Set(verificationScripts.map(script => script.command.trim()).filter(command => command.length > 0));

export const formatRepoFileList = (repoFiles: string[], repoName: string): string => {
  if (repoFiles.length === 0) {
    return '  (none listed)';
  }

  return repoFiles
    .map(filePath => {
      const relativePath
        = repoName && filePath.startsWith(`${repoName}/`) ? filePath.slice(repoName.length + 1) : filePath;
      return `  - ${relativePath}`;
    })
    .join('\n');
};

export const stripRepoPrefix = (filePath: string, repoName: string): string => {
  if (repoName && filePath.startsWith(`${repoName}/`)) {
    return filePath.slice(repoName.length + 1);
  }
  return filePath;
};

/**
 * Returns true when a planned file path contains glob wildcards.
 * These entries represent pattern-based plan tasks (e.g. `src/**\/*.service.ts`)
 * rather than concrete files and should be excluded from unvisited-file tracking.
 *
 * @param filePath - The planned file path to check
 * @returns True when the path contains `*` or `?` glob characters
 */
export const isGlobPattern = (filePath: string): boolean => filePath.includes('*') || filePath.includes('?');

export const noPlanBeforeToolCallInstruction = 'Do not output any text or plan before making your first tool call.';

export const noChangeInstruction
  = 'If a listed file already satisfies the plan and requires no change, do not edit it; '
    + 'instead include a line `NO-CHANGE: <path>` (one per file) in your final summary.';

export const planProblemInstruction
  = 'Only when a plan step cannot or should not be implemented as written, include a final-message line '
    + '`PLAN-PROBLEM: <step number from the Plan steps list> | <reason> | <what you did instead>` '
    + 'with a non-empty reason and alternative. '
    + 'Before reporting a step as blocked by a tool, sandbox or permission limit, try the action and quote its exact error, so a guessed limit does not stop the run. '
    + `The CLI denies every edit under ${agentConfigDirList} in headless runs, so for a path there stop after the first denial and report it; a retry cannot succeed.`;

export const headlessOperationInstruction
  = headlessPipelineInstruction
    + ' When resolving ambiguity forces you off the plan as written, implement your best judgment and report the '
    + 'deviation as a PLAN-PROBLEM line — the pipeline persists it in the session record for later review.';

export const continuationTail
  = '\nFor each file listed above, read the full file first with Read, then apply Edit to complete the required changes. '
    + 'After addressing all listed files, run each verification command above exactly as written. '
    + 'Then use Grep to search for the needle, case-insensitive, across the whole repository including non-code files, '
    + 'and continue editing until zero matches remain. '
    + `${noChangeInstruction} `
    + `${planProblemInstruction} `
    + 'Begin by taking action: read the first listed file and apply its edit or declare it NO-CHANGE. '
    + 'Save narration for after you\'ve made the changes.';

const PLAN_PROBLEM_LINE_PATTERN = /^\s*(?:[-*]\s+)?[*`]*PLAN-PROBLEM[*`]*:[*`]*\s*(.*)$/i;
const PLAN_PROBLEM_STEP_PATTERN = /^(?:step\s*)?#?(\d+)\.?$/i;

const MAX_PLAN_PROBLEM_TEXT_CHARS = 500;
export const MAX_PLAN_PROBLEMS = 20;

const countOccurrences = (text: string, token: string): number => text.split(token).length - 1;

const stripUnbalancedWrapper = (text: string): string =>
  ['`', '**'].reduce(
    (current, token) => current.endsWith(token) && countOccurrences(current, token) % 2 === 1
      ? current.slice(0, -token.length)
      : current,
    text,
  );

const parseProblemSelector = (selector: string, stepCount: number): number[] | null => {
  const groups = selector.replaceAll(/[*`]/g, '').replace(/^\s*steps?\b\s*/i, '').split(',');
  const result: number[] = [];
  for (const group of groups) {
    const bounds = group.trim().split(/[-–]/).map(part => PLAN_PROBLEM_STEP_PATTERN.exec(part.trim()));
    if (bounds.length > 2 || bounds.some(bound => !bound)) return null;
    const start = Number(bounds[0]?.[1]);
    const end = bounds.length === 2 ? Number(bounds[1]?.[1]) : start;
    if (start < 1 || end > stepCount || start > end) return null;
    for (let step = start; step <= end; step += 1) {
      if (!result.includes(step)) result.push(step);
    }
  }
  return result;
};

const parsePlanProblemBody = (body: string, stepCount: number): PlanProblem[] | null => {
  const parts = stripUnbalancedWrapper(body.trim()).split('|').map(part => part.trim());
  if (parts.length !== 3 || parts.includes('')) return null;
  const steps = parseProblemSelector(parts[0], stepCount);
  if (!steps) return null;
  return steps.map(step => ({
    step,
    reason: parts[1].slice(0, MAX_PLAN_PROBLEM_TEXT_CHARS),
    instead: parts[2].slice(0, MAX_PLAN_PROBLEM_TEXT_CHARS),
  }));
};

const extractPlanProblemLines = (resultText: string): Array<{ line: string; body: string }> =>
  resultText.split('\n').flatMap(line => {
    const body = PLAN_PROBLEM_LINE_PATTERN.exec(line)?.[1];
    return body === undefined ? [] : [{ line, body }];
  });

export const parsePlanProblems = (
  resultText: string,
  stepCount: number
): { problems: PlanProblem[]; ignored: string[] } => {
  const problems: PlanProblem[] = [];
  const ignored: string[] = [];
  for (const entry of extractPlanProblemLines(resultText)) {
    const parsed = parsePlanProblemBody(entry.body, stepCount);
    const fresh = parsed?.filter(problem => !problems.some(existing => existing.step === problem.step)) ?? [];
    if (!fresh.length) ignored.push(entry.line.trim());
    problems.push(...fresh);
  }
  return { problems, ignored };
};

type PlanProblemCollectionOptions = { stepCount: number; present: (line: string) => void };

const recordPlanProblems = (sink: PlanProblem[], problems: PlanProblem[]): number => {
  for (const problem of problems) {
    sink.push(problem);
    appendToLogFile('INFO', `plan-problem.recorded step=${problem.step}`, 'plan-problem');
  }
  return problems.length;
};

const collectPlanProblemLine = (
  sink: PlanProblem[], entry: { line: string; body: string }, options: PlanProblemCollectionOptions,
): number => {
  const parsed = parsePlanProblemBody(entry.body, options.stepCount);
  const fresh = parsed?.filter(problem => !sink.some(existing => existing.step === problem.step)) ?? [];
  if (!fresh.length || fresh.length > MAX_PLAN_PROBLEMS - sink.length) {
    options.present(entry.line);
    appendToLogFile('WARN', `plan-problem.ignored line=${entry.line}`, 'plan-problem');
  }
  const accepted = fresh.slice(0, Math.max(0, MAX_PLAN_PROBLEMS - sink.length));
  return recordPlanProblems(sink, accepted);
};

export const collectPlanProblems = (
  sink: PlanProblem[], resultText: string, options: PlanProblemCollectionOptions,
): number => extractPlanProblemLines(resultText)
  .reduce((count, entry) => count + collectPlanProblemLine(sink, entry, options), 0);

const NO_CHANGE_LINE_PATTERN = /^\s*(?:[-*]\s+)?\**NO-CHANGE\**:\**\s*`?([^`\s]+)`?(?:\s.*)?$/i;

const normalizeDeclaredPath = (declared: string): string =>
  declared
    .replace(/[*`"'.,;]+$/, '')
    .replace(/^[*`"']+/, '')
    .replace(/^\.\//, '');

export const parseNoChangeDeclarations = (resultText: string): string[] =>
  resultText
    .split('\n')
    .map(line => NO_CHANGE_LINE_PATTERN.exec(line)?.[1])
    .filter((declared): declared is string => Boolean(declared))
    .filter(declared => !declared.includes(','))
    .map(normalizeDeclaredPath)
    .filter(Boolean);

export type AcceptNoChangeParams = {
  declared: string[];
  repoName: string;
  plannedFiles: string[];
  touchedFiles: Set<string>;
  notApplicableFiles: Set<string>;
};

export const acceptNoChangeDeclarations = (params: AcceptNoChangeParams): number => {
  const { declared, repoName, plannedFiles, touchedFiles, notApplicableFiles } = params;
  const planned = new Set(plannedFiles.map(file => stripRepoPrefix(file, repoName)));
  const accepted = declared
    .map(file => stripRepoPrefix(file, repoName))
    .filter(file => planned.has(file) && !isGlobPattern(file) && !touchedFiles.has(file));
  const newlyAccepted = new Set(accepted.filter(file => !notApplicableFiles.has(file)));
  for (const file of accepted) notApplicableFiles.add(file);
  return newlyAccepted.size;
};

const formatPlanStepList = (steps: string[]): string =>
  steps.length > 0 ? steps.map((step, i) => `  ${i + 1}. ${step}`).join('\n') : '  (none listed)';

const formatVerificationList = (scripts: VerificationScript[]): string => {
  if (scripts.length === 0) return '  (none configured)';
  const numbered = scripts
    .map((script, i) => `  ${i + 1}. ${script.command}`)
    .join('\n');
  return `${numbered}

After completing all code edits, run each verification command above exactly as written, in order.
Do not modify, abbreviate, or pipe the commands — run each one verbatim using Bash.
If a command fails, fix the code and re-run that same command until it passes before moving to the next one.`;
};

const UNVERIFIED_ASSUMPTION_MARKER = 'Unverified assumption:';

const isUnverifiedAssumption = (risk: string): boolean =>
  parsePlanRiskLine(risk).description.startsWith(UNVERIFIED_ASSUMPTION_MARKER);

const unverifiedAssumptionInstruction
  = `Lines starting with "${UNVERIFIED_ASSUMPTION_MARKER}" were not confirmed during planning; check each against the code `
    + 'before relying on it, and state the outcome (confirmed or wrong, with file:line) in your final summary. '
    + `If one is wrong and a step cannot or should not be done as written: ${planProblemInstruction}`;

export const formatRisksSection = (planRisks?: string[]): string => {
  if (!planRisks || planRisks.length === 0) return '';
  const list = '\n\nRisks and considerations:\n' + planRisks.map((r, i) => `  ${i + 1}. ${r}`).join('\n');
  return planRisks.some(r => isUnverifiedAssumption(r))
    ? `${list}\n${unverifiedAssumptionInstruction}`
    : list;
};

const formatAssumptionEvidenceSection = (evidence?: string): string => evidence
  ? `\n\nAssumption pre-check (code-run investigation of the plan's assumptions):\n${evidence}\n`
  + `Report every refuted item as a PLAN-PROBLEM. ${planProblemInstruction}`
  : '';

const describeAction = (planAction: 'fix' | 'feature' | 'investigate' | undefined): string => {
  switch (planAction) {
    case 'fix':
      return 'This is a bug fix. Make minimal, targeted changes that resolve the issue without altering unrelated behavior.';
    case 'feature':
      return 'This is a new feature. Extend the codebase following existing patterns and conventions.';
    default:
      return '(not specified)';
  }
};

export type ImplementerToolNames = {
  read: string;
  write: string;
  edit: string;
  search: string;
  glob: string;
  verify: string;
};

const consolidateStateRule = 'When implementing a step calls for a new field, flag, or parameter that tracks the '
  + `same real-world state as an existing one ${consolidateStateGuidance}`;

const buildImplementerEditingRuleLines = (t: ImplementerToolNames): string[] => [
  'Respond exclusively with tool calls — text without a tool call terminates the run. The only exception is the final summary (template below), output after all work and verification passes.',
  `Use ${t.edit} for existing files and ${t.write} only for new files — writing a full file wastes context on unchanged lines.`,
  `Use ${t.search} to find relevant line numbers, then ${t.read} with offset/limit to read only the section you need. Avoid reading entire large files.`,
  `For mechanical migrations (e.g. replacing Logger with PinoLogger across many files): use ${t.search} to find all call sites, then apply ${t.edit} to each file without re-reading the full file — the search results show enough context.`,
  implementerSearchRule,
  `Use ${t.glob} to discover file paths instead of guessing.`,
  `${t.verify} is the only way to execute a shell command and rejects anything outside the verification whitelist.`,
  'Modify existing functions in place rather than duplicating them — this applies to constructors, methods, and standalone functions.',
  'Fix lint violations in every file you touch rather than suppressing them with eslint-disable comments — suppression masks real problems.',
  'Before creating a file not listed in "Files to implement", check whether any verification command contains an inline allowlist of file paths. If one does, the new file must not trip it: the verification whitelist is frozen for this session, so a check that catches an unplanned file blocks you.',
  'Move or rename files with plain `mv`, or by writing the new path and deleting the old one. Run no git command that writes to .git (`git mv`, `git add`, `git rm`), because the sandbox blocks it and wf stages changes after you finish.',
  consolidateStateRule,
  generatedNamingGuidance,
];

const buildImplementerCompletionRuleLines = (t: ImplementerToolNames): string[] => [
  'Implement all plan steps — do not stop after core infrastructure when remaining steps exist.',
  implementerDeleteOrphanRule(t.search),
  'The returned progress signal reflects a single verification command, not overall plan completion — treat it as a heuristic.',
  'Use verification commands as intermediate checkpoints to catch regressions. After each passing verification, check whether ALL plan steps are done. If any migration or refactoring work remains, continue working.',
  `After verification passes, run ${t.search} to count remaining matches for the needle, case-insensitive, across the whole repository including non-code files. If any matches remain, keep editing — do not output a summary until the search returns zero matches.`,
  'Before the final summary, re-read every plan step. For each one, find the code that satisfies it and check each sub-requirement separately.',
  'Follow the plan literally: use the exact file name, extension and path it names, and complete every removal it asks for.',
  'A test the plan says should check a call must assert the call\'s arguments; asserting only that the call happened is not enough.',
  'Run lint on every file you edited, including specs, and re-read edited regions for syntax slips such as duplicated closing lines.',
  'End the final summary with a step table: `step | file:line evidence | done or not done`.',
  'Stop only when migration search confirms zero remaining instances and all verification commands pass (exit 0), or when no file changes are required. Then output the following summary filled in with actual results.',
];

export const buildImplementerRulesSection = (t: ImplementerToolNames): string =>
  [
    'Rules:',
    ...[...buildImplementerEditingRuleLines(t), ...buildImplementerCompletionRuleLines(t)].map(line => `- ${line}`),
  ].join('\n');

const formatPhaseEntry = (phase: PlanPhase, index: number, planSteps: string[]): string => {
  const stepRange = phase.stepIndices.map(idx => idx + 1).join(', ');
  const stepLabels = phase.stepIndices.map(idx => planSteps[idx]).filter(Boolean)
    .map((s, j) => `  ${j + 1}. ${s}`).join('\n');
  const verifyLine = phase.verifyAfter?.length ? `  Verify: ${phase.verifyAfter.join(', ')}` : '  Verify: (none)';
  const fileLine = phase.filePaths ? `  Files: ${phase.filePaths.join(', ')}` : '  Files: (unspecified)';
  return `Phase ${index + 1}: ${phase.label} (steps ${stepRange})\n${stepLabels}\n${fileLine}\n${verifyLine}`;
};

const phaseCheckpointHeader = '\n\n## Phase checkpoints\n\nThis plan is narrowed to the phase below. Complete every step of that phase, then run its verification commands. If verification fails, fix the issues. Work on this phase only; later phases run in separate passes.\n';

const buildPhaseCheckpointSection = (phases: PlanPhase[] | undefined, planSteps: string[]): string => {
  if (!phases || phases.length === 0) return '';
  return [phaseCheckpointHeader, ...phases.map((p, i) => formatPhaseEntry(p, i, planSteps))].join('\n');
};

const resolveTrackedFileList = (params: BuildTaskBriefParams): string => {
  const identical = params.repoFiles.length === params.trackedFilePaths.length
    && params.repoFiles.every((f, i) => f === params.trackedFilePaths[i]);
  return identical ? '  (same as files to implement)' : formatRepoFileList(params.trackedFilePaths, params.repoName);
};

const resolveContextFileSection = (params: BuildTaskBriefParams): string =>
  params.contextFiles?.length ? `\n\nFiles for context (read-only — do NOT edit these):\n${formatRepoFileList(params.contextFiles, params.repoName)}` : '';

/**
 * Returns the role identity, headless-operation framing, and repository
 * directory — the stable behavioral context that belongs in the system prompt
 * and never changes between passes.
 *
 * @param repoDir - Primary repository root
 * @returns Role line, headless-operation framing, and repository directory line
 */
export const buildBehavioralContext = (repoDir: string): string =>
  'You are an expert software engineer implementing code changes inside a repository.\n\n'
  + headlessOperationInstruction
  + '\n\nRepository directory: ' + repoDir;

/**
 * Builds the task-specific brief injected into user messages (pass 0 and every
 * continuation pass). Contains ticket key, plan summary, steps, file lists,
 * verification commands, risks, phases, and skill instructions.
 *
 * Does NOT include the role identity or repository directory — those belong in
 * `buildBehavioralContext`.
 *
 * @param params - Task brief parameters (no repoDir — use BuildPlanContextParams for callers that have it)
 * @returns Task brief string for user messages
 */
export const buildTaskBrief = (params: BuildTaskBriefParams): string =>
  `Ticket key: ${params.ticketKey}

Plan summary:
${params.planSummary || '(none)'}

Action: ${describeAction(params.planAction)}

Plan steps:
${formatPlanStepList(params.planSteps)}

Files to implement:
${formatRepoFileList(params.repoFiles, params.repoName)}${resolveContextFileSection(params)}

Tracked files:
${resolveTrackedFileList(params)}

Verification commands:
${formatVerificationList(params.verificationScripts)}${formatRisksSection(params.planRisks)}${formatAssumptionEvidenceSection(params.assumptionEvidence)}${buildPhaseCheckpointSection(params.phases, params.planSteps)}${params.skillFragment ?? ''}${params.figmaContextSection ? '\n\n' + params.figmaContextSection : ''}`;

/**
 * Backward-compatible wrapper that joins the behavioral context and task brief.
 * Existing callers continue to receive the same semantic content.
 *
 * @param params - Plan context parameters
 * @returns Combined behavioral context and task brief
 */
export const buildPlanContext = (params: BuildPlanContextParams): string =>
  buildBehavioralContext(params.repoDir) + '\n\n' + buildTaskBrief(params);

export const redGreenWorkflowInstruction
  = 'Work one behavior at a time: write that behavior\'s failing test first, run its matching verification command exactly as written and confirm it fails because the behavior is absent, then implement the minimal change and re-run until it passes.';

const implementTailStart
  = 'Implement the changes described above now. Use Read to inspect existing files, then Write or Edit to apply changes.';

const implementTailVerification
  = `run each command listed under "Verification commands:" exactly as written, in order, using Bash. Do not modify or pipe the commands. ${planProblemInstruction} ${noPlanBeforeToolCallInstruction}`;

const implementTail = `${implementTailStart} After ALL edits are complete, ${implementTailVerification}`;

const tddImplementTail
  = `${implementTailStart} ${redGreenWorkflowInstruction} After all behaviors are green, ${implementTailVerification}`;

const usesTddTail = (params: BuildTaskBriefParams): boolean =>
  Boolean(params.tddConfigured) || fragmentIncludesSkill(params.skillFragment, TDD_SKILL_ID);

export const buildInitialUserPrompt = (params: BuildTaskBriefParams): string =>
  [buildTaskBrief(params), usesTddTail(params) ? tddImplementTail : implementTail].join('\n\n');

export const buildContinuationSkillFragment = async (
  allSkillNames: string[] | undefined, initialFragment: string,
): Promise<string> => (allSkillNames?.length ? buildSkillPromptFragmentQuietly(allSkillNames) : initialFragment);

export const resolveContinuationSkillFragment = (params: BuildTaskBriefParams): string | undefined =>
  params.continuationSkillFragment ?? params.skillFragment;

export const buildContinuationTaskBrief = (params: BuildTaskBriefParams): string =>
  buildTaskBrief({ ...params, skillFragment: resolveContinuationSkillFragment(params) });

export const resolveInitialUserPrompt = (override: string | undefined, params: BuildTaskBriefParams): string =>
  override == null ? buildInitialUserPrompt(params) : `${override}${buildSkillReminder(params.reminderSkillNames)}`;

export const resolveLoadedSkillNames = (
  skills: { allSkillNames?: string[]; skillNames?: string[] },
  options: { resumeProviderSessionId?: string; loadedSkills?: string[] },
): string[] => [
  ...new Set([
    ...(skills.allSkillNames ?? skills.skillNames ?? []),
    ...(options.resumeProviderSessionId ? options.loadedSkills ?? [] : []),
  ]),
];

const readOptionalFile = async (filePath: string): Promise<string | null> => {
  try {
    return await fs.readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
};

export const loadClaudeContext = async (
  repoDir: string, presenter: CliPresenter = new CliPresenter(),
): Promise<string> => {
  const globalClaudePath = path.join(os.homedir(), '.claude', 'CLAUDE.md');
  const repoClaudePath = path.join(repoDir, 'CLAUDE.md');
  const [rootClaude, dotClaude]
    = await Promise.all([readOptionalFile(globalClaudePath), readOptionalFile(repoClaudePath)]);

  if (rootClaude === null) presenter.outcome('warning', `Missing CLAUDE.md file at ${globalClaudePath}`);
  if (dotClaude === null) presenter.outcome('warning', `Missing CLAUDE.md file at ${repoClaudePath}`);

  return [
    rootClaude && `## ~/.claude/CLAUDE.md\n${rootClaude.trimEnd()}`,
    dotClaude && `## CLAUDE.md\n${dotClaude.trimEnd()}`,
  ].filter(Boolean).join('\n\n');
};

const addNonEmptyLines = (lines: string | undefined, into: Set<string>): void => {
  if (!lines) return;
  for (const line of lines.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) into.add(trimmed);
  }
};

const handleChangedFilesError = (error: unknown, presenter: CliPresenter): undefined => {
  const reason = error instanceof Error ? error.message : 'unknown error';
  presenter.progress(`  git file discovery unavailable: ${reason}`);
  appendToLogFile('WARN', `changed-files.discovery.failed cause=${reason}`, 'changed-files');
  return undefined;
};

export const listChangedFilesSince = async (
  repoDir: string, baseRef: string, presenter: CliPresenter = new CliPresenter(),
): Promise<Set<string> | undefined> => {
  try {
    const tracked = await execAsync(`git diff --name-only ${baseRef}`, { cwd: repoDir });
    const untracked = await execAsync('git ls-files --others --exclude-standard', { cwd: repoDir });
    const result = new Set<string>();
    addNonEmptyLines(typeof tracked === 'string' ? tracked : tracked.stdout, result);
    addNonEmptyLines(typeof untracked === 'string' ? untracked : untracked.stdout, result);
    return result;
  } catch (error) {
    return handleChangedFilesError(error, presenter);
  }
};

export const listChangedFiles = (
  repoDir: string, presenter: CliPresenter = new CliPresenter(),
) => listChangedFilesSince(repoDir, 'HEAD', presenter);

export const discoverChangedFiles = async (
  repoDir: string, existing: Set<string>, presenter: CliPresenter = new CliPresenter(),
): Promise<Set<string>> => {
  const found = await listChangedFiles(repoDir, presenter);
  found?.forEach(file => existing.add(file));
  return existing;
};
