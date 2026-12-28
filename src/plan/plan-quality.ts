import type { ResolutionPlan } from '../common/types/ai.schema';
import type { VerificationStep } from '../common/types/verification.schema';
import type { NodeInfra, TestInfraContext } from '../common/types/detection.schema';
import { ValidationError } from '../common/errors/app.error';
import type { SkillQualityRule } from '../skills/skill.types';
import type { PackageManager } from '../common/utils/detect-repo-conventions';
import { formatRunnerInvocation, parseRunnerInvocation } from '../common/utils/verification-commands';
import { buildPlannedPathSet, buildWrittenPathSet, toFilePath } from '../common/utils/planned-paths';
import { planStepDescriptions } from '../common/utils/plan-steps';
import { detectDuplicateResolverViolations } from './plan-quality-duplicate-resolver';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { colors } from '../common/presentation/theme';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { SPEC_FILE_PATTERN } from '../common/utils/spec-file-pattern';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { filterVerificationStepsForRepo } from '../common/utils/verification-manifest';
import { MAX_PLAN_TOTAL_WRITE_TARGETS, MAX_PLAN_WRITE_TARGETS } from '../common/constants';
import type { LegacyPlanQualityRuleId, PlanQualityRuleId } from '../common/utils/plan-quality-rule-ids';

export interface PlanQualityViolation {
  ruleId: string;
  message: string;
}

interface ValidatePlanQualityParams {
  plan: Partial<ResolutionPlan>;
  source?: 'generated' | 'loaded';
  affectedRepositories?: string[];
  testInfra?: TestInfraContext;
  skillRules?: SkillQualityRule[];
  packageManager?: PackageManager;
  repoDir?: string;
}

const renameVerbSource = '(?:renam(?:e|es|ed|ing)|mov(?:e|es|ed|ing)|refactor(?:s|ed|ing)?)';
const RENAME_STEP_PATTERN
  = new RegExp(`(?<!\\b(?:the|a|before|after)\\s)\\b${renameVerbSource}\\b(?!\\s+(?:nothing|none|no)\\b)`, 'i');
const INLINE_COMMAND_PATTERN = /^(node -e|sh -c|bash -c)\s/;
const PYTHON_COMMAND_PATTERN = /^(pytest|python -m pytest)\b/;
const GO_COMMAND_PATTERN = /^go (test|vet)\b/;
const TERRAFORM_COMMAND_PATTERN = /^terraform (validate|plan|fmt)\b/;
const REPO_LOCAL_CD_PREFIX_PATTERN = /^cd\s+(.+?)\s*&&\s*(.+)$/;
const QUOTED_OR_BARE_VALUE = /(?:`[^`]+`|'[^']+'|"[^"]+"|[\w./-]+)/;
const EXPLICIT_REPLACEMENT_TARGET_PATTERN
  = new RegExp(`\\b${renameVerbSource}\\b[\\s\\S]{0,240}(?:\\b(?:to|into)\\b|→|->)\\s*${QUOTED_OR_BARE_VALUE.source}`, 'i');
const NAMED_REPLACEMENT_TARGET_PATTERN
  = new RegExp(`\\b(?:new name|new path)\\b\\s*(?::|=|\\bis\\b)?\\s*${QUOTED_OR_BARE_VALUE.source}`, 'i');

const createViolation = (
  ruleId: PlanQualityRuleId | LegacyPlanQualityRuleId, message: string,
): PlanQualityViolation => ({
  ruleId,
  message,
});

const renameClause = (step: string): string => {
  const match = RENAME_STEP_PATTERN.exec(step);
  return step.slice(match?.index ?? 0).split(SENTENCE_END_PATTERN)[0];
};

const hasExplicitReplacementTarget = (step: string): boolean => {
  const normalizedStep = step.replaceAll(/\s+/g, ' ').trim();
  return (
    EXPLICIT_REPLACEMENT_TARGET_PATTERN.test(renameClause(normalizedStep))
    || NAMED_REPLACEMENT_TARGET_PATTERN.test(normalizedStep)
  );
};

const NEEDLE_RULE_ID = 'needle-search-required';
const RENAME_RULE_ID = 'rename-target-required';
const NEEDLE_VERB_PATTERN
  = /(?<![\w`/.:-])(?:delet(?:e|es|ed|ing)|drop(?:s|ped|ping)?|remov(?:e|es|ed|ing)|replac(?:e|es|ed|ing)|renam(?:e|es|ed|ing))(?![\w`/.:(-])/gi;
const shellSafeTermPattern = /^\w[\w.:/@+=,-]*$/;

const buildNeedleSearchCommand = (term: string): string => {
  if (shellSafeTermPattern.test(term)) return `bash -c '! git grep -I -i -q -F ${term}'`;
  const escaped = term.replaceAll(/[\\"$`]/g, String.raw`\$&`);
  return `bash -c '! git grep -I -i -q -F -e "${escaped}"'`;
};
const NEEDLE_TARGET_SEPARATOR_PATTERN = /\s(?:to|into|with)\s|→|->/i;
const passiveSubjectPattern = /`([^`]+)`\s+(?:is|are|was|were|gets|got|has been|have been)\s+$/i;
const BACKTICKED_TERM_PATTERN = /`([^`]+)`/;
const listedTermPattern = /^(?:\s*,\s*(?:and\s+|or\s+)?|\s+(?:and|or)\s+)`([^`]+)`/;
const SENTENCE_END_PATTERN = /\.(?:\s|$)|\n/;
const NEGATED_SEARCH_PATTERN = /(?:^|[\s'"(;&|])!\s*(?:git\s+grep|grep|rg)(?:\s|$|['"])/;
const IGNORE_CASE_FLAG_PATTERN = /\s(?:-[a-zA-Z]*i[a-zA-Z]*|--ignore-case)(?=\s)/;
const WORD_BOUNDARY_PATTERN = /\\b/;

const isCaseInsensitiveZeroMatchCommand = (command: string): boolean =>
  NEGATED_SEARCH_PATTERN.test(command)
  && IGNORE_CASE_FLAG_PATTERN.test(command)
  && !WORD_BOUNDARY_PATTERN.test(command);

interface FlaggedStep {
  stepNumber: number;
  term: string;
}

const listFlaggedSteps = (flaggedSteps: FlaggedStep[]): string =>
  flaggedSteps.map(step => `step ${step.stepNumber} (\`${step.term}\`)`).join(', ');

const needleViolationMessage = (flaggedSteps: FlaggedStep[]): string => {
  const distinctTerms = [...new Set(flaggedSteps.map(step => step.term))];
  const hasUnsafeTerm = distinctTerms.some(term => !shellSafeTermPattern.test(term));
  const safeSuggestions = distinctTerms
    .filter(term => shellSafeTermPattern.test(term))
    .map(term => `\`${buildNeedleSearchCommand(term)}\``);
  const placeholderSuggestions = hasUnsafeTerm ? [`\`${buildNeedleSearchCommand('<term>')}\``] : [];
  const quotingNote = hasUnsafeTerm ? 'quoting each term for the shell, ' : '';
  return `Removal in ${listFlaggedSteps(flaggedSteps)} but verification.targeted has no negated `
    + String.raw`case-insensitive zero-match command without \b patterns. `
    + `Add ${[...safeSuggestions, ...placeholderSuggestions].join(', ')} to verification.targeted, `
    + quotingNote
    + `or waive it with a verification.waivers entry with id "${NEEDLE_RULE_ID}".`;
};

const withoutBacktickedSpans = (step: string): string =>
  step.replaceAll(/`[^`]*`/g, span => ' '.repeat(span.length));

const listedTermsIn = (removedPart: string): string[] => {
  const first = BACKTICKED_TERM_PATTERN.exec(removedPart);
  if (!first) return [];
  const masked = withoutBacktickedSpans(removedPart);
  const hasSeparatorBefore = NEEDLE_TARGET_SEPARATOR_PATTERN.test(masked.slice(0, first.index));
  const hasSeparatorAfter = NEEDLE_TARGET_SEPARATOR_PATTERN.test(masked.slice(first.index + first[0].length));
  if (hasSeparatorBefore && !hasSeparatorAfter) return [];
  const terms = [first[1]];
  let rest = removedPart.slice(first.index + first[0].length);
  for (let next = listedTermPattern.exec(rest); next; next = listedTermPattern.exec(rest)) {
    terms.push(next[1]);
    rest = rest.slice(next[0].length);
  }
  return terms;
};

const removedTermsIn = (step: string): string[] =>
  [...withoutBacktickedSpans(step).matchAll(NEEDLE_VERB_PATTERN)].flatMap(verb => {
    const sentenceBeforeVerb = step.slice(0, verb.index).split(SENTENCE_END_PATTERN).at(-1) ?? '';
    const passiveSubject = passiveSubjectPattern.exec(sentenceBeforeVerb);
    if (passiveSubject) return [passiveSubject[1]];
    const clause = step.slice(verb.index + verb[0].length).split(SENTENCE_END_PATTERN)[0];
    return listedTermsIn(clause);
  });

const needleStepFor = (step: string, index: number): FlaggedStep[] =>
  [...new Set(removedTermsIn(step))].map(term => ({ stepNumber: index + 1, term }));

const detectNeedleSearchViolations = (
  steps: string[], verification: ResolutionPlan['verification'] | undefined
): PlanQualityViolation[] => {
  const removalSteps = steps.flatMap(needleStepFor);
  if (removalSteps.length === 0) return [];
  if (verification?.waivers?.some(waiver => waiver.id === NEEDLE_RULE_ID)) return [];
  if (verification?.targeted?.some(entry => isCaseInsensitiveZeroMatchCommand(entry.run))) return [];
  return [createViolation(NEEDLE_RULE_ID, needleViolationMessage(removalSteps))];
};

const CALL_ASSERTION_RULE_ID = 'test-call-assertion-required';
const mockedCollaboratorPatterns = [
  /\bmock(?:s|ed|ing)?\b(?! (?:inputs?|data|fixtures?|values?|responses?|payloads?)\b)/i,
  /\bstub(?:s|bed|bing)?\b/i,
  /\bspy(?:ing)? on\b/i,
  /\bjest\.(?:fn|spyOn|mock)\b/,
  /\bmock(?:Resolved|Rejected|Return|Implementation)\w*/,
];
const noMockPart = String.raw`no mock\w*`;
const nothingMockedPart = 'nothing is mocked';
const mocksNothingPart = 'mocks? nothing';
const notMockedPart = 'not mocked';
const withoutMockPart = String.raw`without mock\w*`;
const clauseJoinerPart = String.raw`(?:and|but|with|so|while|then)\b`;
const noThingMockedPart = String.raw`no (?:(?!${clauseJoinerPart})\w+ ){1,3}mocked`;
const negatedMockPatterns = [
  noMockPart, nothingMockedPart, mocksNothingPart, notMockedPart, withoutMockPart, noThingMockedPart,
].map(part => new RegExp(String.raw`\b${part}`, 'gi'));
const callAssertionPatterns = [
  /\btoHaveBeenCalled\w*/,
  /\btoBeCalled\w*/,
  /\bmock\.calls\b/,
  /\bcall count\b/i,
  /\bcalled (?:once|twice|exactly|with)\b/i,
  /\b(?:not|never) (?:be )?called\b/i,
  /\bwas called\b/i,
  /\basserted called\b/i,
];

const callAssertionViolationMessage = (flaggedSteps: FlaggedStep[]): string =>
  `${listFlaggedSteps(flaggedSteps).replaceAll(/^s/g, 'S')} write a spec with a mocked collaborator `
  + 'but never assert it was called. '
  + 'Write: "Assert the collaborator was called after the act step and inspect its arguments via `mock.calls`". '
  + `Or waive it with a verification.waivers entry with id "${CALL_ASSERTION_RULE_ID}".`;

const withoutNegatedMocks = (step: string): string =>
  negatedMockPatterns.reduce((text, pattern) => text.replaceAll(pattern, ''), step);

const unassertedMockTerm = (step: string): string | undefined => {
  if (!SPEC_FILE_PATTERN.test(step) || callAssertionPatterns.some(pattern => pattern.test(step))) return undefined;
  const text = withoutNegatedMocks(step);
  return mockedCollaboratorPatterns.map(pattern => pattern.exec(text)?.[0]).find(Boolean);
};

const detectTestCallAssertionViolations = (
  steps: string[], verification: ResolutionPlan['verification'] | undefined
): PlanQualityViolation[] => {
  const flagged = steps.flatMap((step, index): FlaggedStep[] => {
    const term = unassertedMockTerm(step);
    return term ? [{ stepNumber: index + 1, term }] : [];
  });
  if (flagged.length === 0) return [];
  if (verification?.waivers?.some(waiver => waiver.id === CALL_ASSERTION_RULE_ID)) return [];
  return [createViolation(CALL_ASSERTION_RULE_ID, callAssertionViolationMessage(flagged))];
};

const SHELL_UNSAFE_RULE_ID = 'shell-unsafe-verification-command';
const INLINE_DOUBLE_QUOTED_PATTERN = /^(?:bash|sh) -c "/;
const UNESCAPED_DOLLAR_PATTERN = /(?:^|[^\\])\$/;

const hasUnescapedDollarInDoubleQuotes = (command: string): boolean => {
  const trimmed = command.trim();
  if (!INLINE_DOUBLE_QUOTED_PATTERN.test(trimmed) || !trimmed.endsWith('"')) return false;
  const payload = trimmed.slice(trimmed.indexOf('"') + 1, -1);
  return UNESCAPED_DOLLAR_PATTERN.test(payload);
};

const shellUnsafeViolationMessage = (ids: string[]): string =>
  `Verification command ${ids.join(', ')} wraps shell expansion in double quotes, so the outer shell expands `
  + '`$(...)` and `$vars` before bash/sh runs and the command can never pass. '
  + 'Use single quotes (`bash -c \'...\'`) or escape the dollars (`\\$`).';

const detectShellUnsafeVerificationViolations = (
  verification: ResolutionPlan['verification'] | undefined
): PlanQualityViolation[] => {
  const unsafeIds = (verification?.targeted ?? [])
    .filter(entry => hasUnescapedDollarInDoubleQuotes(entry.run))
    .map(entry => entry.id);
  if (unsafeIds.length === 0) return [];
  return [createViolation(SHELL_UNSAFE_RULE_ID, shellUnsafeViolationMessage(unsafeIds))];
};

const normalizeRepoLocalVerificationCommand = (command: string, affectedRepositories?: string[]): string => {
  const trimmed = command.trim();
  const cdPrefixMatch = REPO_LOCAL_CD_PREFIX_PATTERN.exec(trimmed);
  if (!cdPrefixMatch) {
    return trimmed;
  }

  const [, rawTarget, remainder] = cdPrefixMatch;
  const target = rawTarget.trim().replaceAll(/(^['"])|(['"]$)/g, '');
  const repoNames = affectedRepositories?.map(repo => repo.trim()).filter(Boolean) ?? [];
  const isRepoLocalTarget = repoNames.some(repo => target === repo || target === `./${repo}`);

  if (isRepoLocalTarget) {
    return remainder.trim();
  }

  return trimmed;
};

const renameViolationMessage = (stepNumber: number, step: string): string =>
  `Step ${stepNumber} must state the replacement target explicitly: "${renameClause(step)}". `
  + 'Write it as "Rename `Old` to `New` in <path>", '
  + `or waive it with a verification.waivers entry with id "${RENAME_RULE_ID}".`;

// eslint-disable-next-line max-lines-per-function
const detectRenameViolations = (
  steps: string[], verification: ResolutionPlan['verification'] | undefined
): PlanQualityViolation[] => {
  if (verification?.waivers?.some(waiver => waiver.id === RENAME_RULE_ID)) return [];
  const violations: PlanQualityViolation[] = [];

  for (const [index, step] of steps.entries()) {
    const normalizedStep = step.replaceAll(/\s+/g, ' ').trim();
    if (!RENAME_STEP_PATTERN.test(normalizedStep)) {
      continue;
    }

    if (hasExplicitReplacementTarget(normalizedStep)) {
      continue;
    }

    violations.push(
      createViolation(RENAME_RULE_ID, renameViolationMessage(index + 1, normalizedStep))
    );
  }

  return violations;
};

const isNodeVerificationAllowed = (command: string, nodeInfra: NodeInfra | undefined): boolean => {
  if (INLINE_COMMAND_PATTERN.test(command)) {
    return true;
  }

  const invocation = parseRunnerInvocation(command);
  if (!invocation) {
    return false;
  }

  if (!nodeInfra) {
    return false;
  }

  return nodeInfra.allScriptNames.includes(invocation.script);
};

const formatVerificationAllowlistGuidance = (
  nodeInfra: NodeInfra | undefined, packageManager?: PackageManager
): string => {
  if (!nodeInfra) return '';

  const scriptNames = Object.keys(nodeInfra.scripts).slice(0, 5);
  if (packageManager) {
    const forms = scriptNames.map(script => formatRunnerInvocation(packageManager, script, '...'));
    return ` Allowed forms: ${[...forms, 'node -e "..."'].join(', ')}.`;
  }

  const scriptList = scriptNames.length > 0 ? ` Allowed scripts: ${scriptNames.join(', ')}.` : '';
  return `${scriptList} Allowed inline form: node -e "...".`;
};

// eslint-disable-next-line max-lines-per-function
const isVerificationCommandAllowed = (
  command: string,
  testInfra?: TestInfraContext,
  affectedRepositories?: string[]
): boolean => {
  const trimmed = normalizeRepoLocalVerificationCommand(command, affectedRepositories);
  const nodeInfra = testInfra?.ecosystems.find((ecosystem): ecosystem is NodeInfra => ecosystem.ecosystem === 'node');

  if (isNodeVerificationAllowed(trimmed, nodeInfra)) return true;

  if (
    testInfra?.ecosystems.some(ecosystem => ecosystem.ecosystem === 'terraform')
    && TERRAFORM_COMMAND_PATTERN.test(trimmed)
  ) return true;

  if (
    testInfra?.ecosystems.some(ecosystem => ecosystem.ecosystem === 'python')
    && PYTHON_COMMAND_PATTERN.test(trimmed)
  ) return true;

  return !!(testInfra?.ecosystems.some(ecosystem => ecosystem.ecosystem === 'go') && GO_COMMAND_PATTERN.test(trimmed));
};

/**
 * Extracts file paths embedded inside a `node -e` inline script.
 *
 * Looks for string-literal arrays whose variable name contains "allowed" or "files",
 * then pulls out values that look like relative file paths (contain a `/` and end
 * with an extension).
 *
 * @param command - The full verification command string
 * @returns Array of file-path-like strings found inside the script, empty when none match
 */
const extractInlineAllowedPaths = (command: string): string[] => {
  if (!INLINE_COMMAND_PATTERN.test(command.trim())) return [];
  const arrayPattern = /(?:allowed|files)\s*=\s*\[([^\]]+)]/gi;
  const paths: string[] = [];
  let arrayMatch: RegExpExecArray | null;
  while ((arrayMatch = arrayPattern.exec(command)) !== null) {
    const elements = arrayMatch[1].matchAll(/['"]([^'"]+)['"]/g);
    for (const element of elements) {
      if (element[1].includes('/') && /\.\w+$/.test(element[1])) {
        paths.push(element[1]);
      }
    }
  }
  return paths;
};

/**
 * Returns drift violations for a single verification check against planned paths.
 *
 * @param check - A single targeted verification step
 * @param plannedPaths - Set of repo-relative planned file paths
 * @returns Violations for each orphaned path
 */
const findOrphanedPathViolations = (
  check: { id?: string; run?: string },
  plannedPaths: Set<string>
): PlanQualityViolation[] => {
  if (!check.run) return [];
  return extractInlineAllowedPaths(check.run)
    .filter(p => !plannedPaths.has(p))
    .map(orphaned => createViolation(
      'verification-inline-allowlist-drift',
      `Verification "${check.id}" references "${orphaned}" which is not in affectedFiles. `
      + 'Add the file to affectedFiles or remove it from the inline allowlist.'
    ));
};

/**
 * Detects inline verification commands whose embedded file-path allowlists
 * reference files not declared in the plan's affectedFiles.
 *
 * @param verification - The plan's verification config
 * @param affectedFiles - The plan's declared affected files
 * @param affectedRepositories - Repository names used to strip path prefixes
 * @returns Violations for each orphaned path found in an inline allowlist
 */
const detectInlineAllowlistDrift = (
  verification: ResolutionPlan['verification'] | undefined,
  affectedFiles: ResolutionPlan['affectedFiles'] | undefined,
  affectedRepositories?: string[]
): PlanQualityViolation[] => {
  if (!affectedFiles || affectedFiles.length === 0) return [];
  const plannedPaths = buildPlannedPathSet(affectedFiles, affectedRepositories ?? []);
  return (verification?.targeted ?? []).flatMap(check => findOrphanedPathViolations(check, plannedPaths));
};

const stripRepoPrefixFromPath = (path: string, repos: string[]): string =>
  repos.reduce(
    (acc, repo) => acc.startsWith(`${repo}/`) ? acc.slice(repo.length + 1) : acc,
    path,
  );

const normalizePathToken = (t: string): string =>
  t.replaceAll(/^["']|["']$/g, '').replace(/^\.\//, '');

const findTerraformFmtMembershipViolations = (
  normalizedPaths: string[],
  plannedPaths: Set<string>,
  checkId: string | undefined,
  affectedRepositories: string[]
): PlanQualityViolation[] =>
  normalizedPaths
    .filter(p => !plannedPaths.has(stripRepoPrefixFromPath(p, affectedRepositories)))
    .map(p => createViolation(
      'terraform-fmt-scope',
      `Verification "${checkId}" references "${p}" which is not in affectedFiles. `
      + 'Add the file to affectedFiles or remove it from the verification command.'
    ));

const detectTerraformFmtStructuralViolations = (
  flags: string[], normalizedPaths: string[], pathArgs: string[]
): PlanQualityViolation[] => {
  if (flags.some(f => /^--?recursive/.test(f)))
    return [createViolation('terraform-fmt-scope', 'terraform fmt must not use -recursive; list affected files explicitly.')];
  const hasCheck = flags.some(f => f === '-check' || f === '--check' || /^-+check=true/.test(f));
  if (!hasCheck || flags.some(f => /^-+check=false/.test(f)))
    return [createViolation('terraform-fmt-scope', 'terraform fmt must use -check; the mutating form is not a verification command.')];
  if (normalizedPaths.length === 0 || pathArgs.includes('-'))
    return [createViolation('terraform-fmt-scope', 'terraform fmt must list affected files explicitly.')];
  if (normalizedPaths.some(p => !/\.(tf|tfvars)$/.test(p)))
    return [createViolation('terraform-fmt-scope', 'terraform fmt must list explicit .tf files, not directories.')];
  return [];
};

const parseTerraformFmtArgs = (
  segment: string
): { flags: string[]; pathArgs: string[]; normalizedPaths: string[] } => {
  const args = segment.split(/\s+/).slice(2);
  const flags = args.filter(t => t.startsWith('-'));
  const pathArgs = args.filter(t => !t.startsWith('-') && !t.includes('>') && !t.includes('<'));
  return { flags, pathArgs, normalizedPaths: pathArgs.map(normalizePathToken).filter(p => p !== '-') };
};

const analyzeTerraformFmtSegment = (
  segment: string,
  checkId: string | undefined,
  plannedPaths: Set<string> | null,
  affectedRepositories: string[]
): PlanQualityViolation[] => {
  if (!/^terraform fmt\b/.test(segment)) return [];
  const { flags, pathArgs, normalizedPaths } = parseTerraformFmtArgs(segment);
  const structural = detectTerraformFmtStructuralViolations(flags, normalizedPaths, pathArgs);
  if (structural.length > 0) return structural;
  return plannedPaths
    ? findTerraformFmtMembershipViolations(normalizedPaths, plannedPaths, checkId, affectedRepositories)
    : [];
};

const detectTerraformFmtScopeViolations = (
  verification: ResolutionPlan['verification'] | undefined,
  affectedFiles: ResolutionPlan['affectedFiles'] | undefined,
  affectedRepositories?: string[]
): PlanQualityViolation[] => {
  const repos = affectedRepositories ?? [];
  const plannedPaths = affectedFiles?.length ? buildPlannedPathSet(affectedFiles, repos) : null;
  return (verification?.targeted ?? []).flatMap(check => {
    if (!check.run) return [];
    return normalizeRepoLocalVerificationCommand(check.run, affectedRepositories)
      .split(/\s*(?:&&|\|\||;|\|)\s*/)
      .flatMap(s => analyzeTerraformFmtSegment(s.trim(), check.id, plannedPaths, repos));
  });
};

// eslint-disable-next-line max-lines-per-function
const detectVerificationViolations = (
  verification: ResolutionPlan['verification'] | undefined,
  testInfra?: TestInfraContext,
  affectedRepositories?: string[],
  packageManager?: PackageManager
): PlanQualityViolation[] => {
  const checks = verification?.targeted ?? [];
  const violations: PlanQualityViolation[] = [];
  const nodeInfra = testInfra?.ecosystems.find((ecosystem): ecosystem is NodeInfra => ecosystem.ecosystem === 'node');

  for (const check of checks) {
    if (!check.run) {
      continue;
    }

    if (isVerificationCommandAllowed(check.run, testInfra, affectedRepositories)) {
      continue;
    }

    violations.push(
      createViolation(
        'verification-allowlist',
        `Verification command must match the detected allowlist: ${check.run}${formatVerificationAllowlistGuidance(nodeInfra, packageManager)}`
      )
    );
  }

  return violations;
};

const wrongSuffixNamePatterns = {
  '.spec': /[\w./-]*\.test\.(?:ts|tsx|js|jsx)\b/g,
  '.test': /[\w./-]*\.spec\.(?:ts|tsx|js|jsx)\b/g,
};

const foundFilePaths = (affectedFiles: ResolutionPlan['affectedFiles'] | undefined): string[] =>
  (affectedFiles ?? []).flatMap(entry =>
    typeof entry === 'object' && entry.status === 'found' ? [entry.filePath] : []
  );

const detectFileSuffixViolations = (
  testPatterns: NonNullable<NodeInfra['testPatterns']>,
  stepText: string,
  affectedFiles: ResolutionPlan['affectedFiles'] | undefined,
): PlanQualityViolation[] => {
  const suffix = testPatterns.fileSuffix;
  if (suffix !== '.spec' && suffix !== '.test') return [];
  const foundPaths = foundFilePaths(affectedFiles);
  const remaining = (stepText.match(wrongSuffixNamePatterns[suffix]) ?? [])
    .filter(name => !foundPaths.some(filePath => filePath === name || filePath.endsWith(`/${name}`)));
  if (remaining.length === 0) return [];
  return [createViolation('test-file-suffix', `Snippets must use the detected *${suffix}.* suffix.`)];
};

const detectMockCleanupViolations = (
  testPatterns: NonNullable<NodeInfra['testPatterns']>,
  stepText: string,
): PlanQualityViolation[] => {
  const cleanup = testPatterns.mockCleanup;
  if (!cleanup) return [];
  const mismatch = ['restoreAllMocks', 'resetAllMocks', 'clearAllMocks'].find(
    m => m !== cleanup.method && new RegExp(`\\b\\w+\\.${m}\\(\\)`).test(stepText)
  );
  if (!mismatch) return [];
  return [createViolation(
    'mock-cleanup-convention',
    `Snippets must use ${cleanup.namespace}.${cleanup.method}() instead of ${mismatch}().`
  )];
};

const detectMockFactoryViolations = (
  testPatterns: NonNullable<NodeInfra['testPatterns']>,
  stepText: string,
): PlanQualityViolation[] => {
  const expectedFactoryPrefix = testPatterns.mockFactoryPrefix;
  if (!expectedFactoryPrefix) return [];
  const factoryIdentifiers: string[] = stepText.match(/\bcreate\w*(?:Mock|Stub|Fake|Spy)\w*/g) ?? [];
  const mismatchedFactory = factoryIdentifiers.find(id => !id.startsWith(expectedFactoryPrefix));
  if (!mismatchedFactory) return [];
  return [createViolation(
    'mock-factory-prefix',
    `Snippets must use the detected factory prefix "${expectedFactoryPrefix}" instead of "${mismatchedFactory}".`
  )];
};

const detectTestConventionViolations = (
  steps: string[],
  testInfra: TestInfraContext | undefined,
  affectedFiles: ResolutionPlan['affectedFiles'] | undefined,
): PlanQualityViolation[] => {
  const nodeInfra = testInfra?.ecosystems.find((ecosystem): ecosystem is NodeInfra => ecosystem.ecosystem === 'node');
  const testPatterns = nodeInfra?.testPatterns;
  if (!testPatterns) return [];
  const stepText = steps.join('\n');
  return [
    ...detectFileSuffixViolations(testPatterns, stepText, affectedFiles),
    ...detectMockCleanupViolations(testPatterns, stepText),
    ...detectMockFactoryViolations(testPatterns, stepText),
  ];
};

const uniqueViolations = (violations: PlanQualityViolation[]): PlanQualityViolation[] => {
  const seen = new Set<string>();
  return violations.filter(violation => {
    const key = `${violation.ruleId}:${violation.message}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
};

const detectSkillViolations = (params: ValidatePlanQualityParams): PlanQualityViolation[] =>
  (params.skillRules ?? []).flatMap(rule =>
    rule.validate(params.plan).map(message => ({ ruleId: rule.ruleId, message }))
  );

const isWorkspaceObservation = (check: VerificationStep): boolean => {
  const reason = (check.reason ?? '').toLowerCase();
  const clauses = reason.split(/[.;:]/).map(clause => clause.trim());
  return clauses.some(clause =>
    /^(?:record|capture|snapshot)\b/.test(clause)
    && /\b(?:workspace|working tree|repository|repo)\b/.test(clause)
    && /\b(?:state|status|baseline|changes)\b/.test(clause)
    && /(?:before implementation|pre-implementation)/.test(clause));
};

const invalidResultCheckViolations = (check: VerificationStep): PlanQualityViolation[] => {
  const violations: PlanQualityViolation[] = [];
  if (check.earlyExitPattern === '(?!)') {
    violations.push(createViolation('impossible-early-exit',
      `${check.id}: earlyExitPattern '(?!)' can never match output; ordinary exit-based checks must omit it. Unmatched output is not Git's exit status.`));
  }
  if (isWorkspaceObservation(check)) {
    violations.push(createViolation('pre-implementation-observation',
      `${check.id}: recording a workspace baseline is an observation, not proof of completion. State a falsifiable prerequisite instead.`));
  }
  return violations;
};

const detectInvalidResultChecks = (verification: ResolutionPlan['verification']): PlanQualityViolation[] => {
  const waived = new Set(verification?.waivers?.map(waiver => waiver.id));
  return (verification?.targeted ?? [])
    .filter(check => check.policy === 'enforced' && !waived.has(check.id))
    .flatMap(check => invalidResultCheckViolations(check));
};

type PhaseManifestCheck = {
  phase: NonNullable<ResolutionPlan['phases']>[number];
  repositories: string[];
  files: Set<string>;
  checks: string[];
  source: 'generated' | 'loaded';
};

const checkPhaseManifest = (args: PhaseManifestCheck): PlanQualityViolation[] => {
  const { phase, repositories, files, checks, source } = args;
  const unknown = [...buildPlannedPathSet(phase.filePaths ?? [], repositories)].filter(file => !files.has(file));
  const unregistered = (phase.verifyAfter ?? []).filter(command => !command.trim() || !checks.includes(command));
  const missingRule = source === 'loaded' ? 'legacy-phase-ownership' : 'phase-ownership';
  const missing = phase.filePaths ? [] : [createViolation(missingRule, `${phase.label}: missing files; regenerate the plan.`)];
  return [
    ...missing,
    ...(unknown.length ? [createViolation('phase-ownership', `${phase.label}: unknown files: ${unknown.join(', ')}`)] : []),
    ...(unregistered.length ? [createViolation('phase-ownership', `${phase.label}: unregistered checkpoints: ${unregistered.join(', ')}`)] : []),
  ];
};

const detectPhaseManifestViolations = (
  plan: Partial<ResolutionPlan>,
  source: 'generated' | 'loaded',
  repositories: string[],
): PlanQualityViolation[] => {
  const files = buildPlannedPathSet(plan.affectedFiles ?? [], repositories);
  const waivers = new Set(plan.verification?.waivers?.map(waiver => waiver.id));
  const checks = (plan.verification?.targeted ?? [])
    .filter(check => check.policy === 'enforced' && !waivers.has(check.id)).map(check => check.run);
  return (plan.phases ?? []).flatMap(phase => checkPhaseManifest({ phase, repositories, files, checks, source }));
};

const EXISTENCE_CHECK_RULE_ID = 'existence-check-required';
const BACKTICKED_PATH_PATTERN = '`([\\w@./-]*(?:/|\\.\\w+)[\\w@./-]*)`';
const CREATE_VERB_PATTERN = String.raw`(?:create\s+(?:(?:a|an|the|new|folder|file|directory|module)\s+)*`
  + String.raw`|add\s+(?:(?:a|an|the)\s+)*(?:new|folder|file|directory|module)\s+(?:(?:folder|file|directory|module)\s+)*)`;
const CREATE_STEP_PATTERN = new RegExp(
  `^(?:(?:RED|GREEN):\\s*)?${CREATE_VERB_PATTERN}${BACKTICKED_PATH_PATTERN}`, 'i'
);
const CHECK_TERMINATOR_PATTERN = String.raw`(?=$|[\s'";&|)])`;
const RELOCATE_STEP_PATTERN = new RegExp(
  `\\b(?:relocate|move|mv)\\s+${BACKTICKED_PATH_PATTERN}\\s+to\\s+${BACKTICKED_PATH_PATTERN}`, 'i'
);

interface ExistenceRequirement {
  stepNumber: number;
  path: string;
  absentPath?: string;
}

const existenceRequirement = (step: string, stepNumber: number): ExistenceRequirement[] => {
  const normalized = step.replaceAll(/\s+/g, ' ').trim();
  const relocation = RELOCATE_STEP_PATTERN.exec(normalized);
  if (relocation) return [{ stepNumber, path: relocation[2], absentPath: relocation[1] }];
  const creation = CREATE_STEP_PATTERN.exec(normalized);
  return creation ? [{ stepNumber, path: creation[1] }] : [];
};

const escapeRegExp = (value: string): string => value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

const runMentionsCheck = (run: string, prefix: string, target: string): boolean =>
  new RegExp(`${escapeRegExp(prefix + target)}${CHECK_TERMINATOR_PATTERN}`).test(run);

const isDirectoryTarget = (target: string): boolean =>
  target.endsWith('/') || !/\.\w+$/.test(target.split('/').at(-1) ?? '');

const missingExistenceChecks = (requirement: ExistenceRequirement, runs: string[]): string[] => {
  const { path: target, absentPath } = requirement;
  const presenceCommand = isDirectoryTarget(target) ? 'test -d' : 'test -f';
  const acceptedPrefixes = isDirectoryTarget(target) ? ['test -f ', 'test -d '] : ['test -f '];
  const presenceMissing = runs.some(run => acceptedPrefixes.some(prefix => runMentionsCheck(run, prefix, target)))
    ? []
    : [`${presenceCommand} ${target}`];
  const absenceMissing = !absentPath || runs.some(run => runMentionsCheck(run, '! test -e ', absentPath))
    ? []
    : [`! test -e ${absentPath}`];
  return [...presenceMissing, ...absenceMissing];
};

const existenceViolationMessage = (requirement: ExistenceRequirement, missing: string[]): string => {
  const missingCommands = missing.map(command => `\`${command}\``).join(' and ');
  const change = `Step ${requirement.stepNumber} changes \`${requirement.path}\``;
  return `${change} but no enforced verification.targeted check runs `
    + `${missingCommands}. Add it, `
    + `or waive it with a verification.waivers entry with id "${EXISTENCE_CHECK_RULE_ID}".`;
};

interface ExistenceCheckParams {
  steps: string[];
  verification: ResolutionPlan['verification'] | undefined;
  source: 'generated' | 'loaded';
  affectedFiles: ResolutionPlan['affectedFiles'] | undefined;
  affectedRepositories: string[] | undefined;
}

const foundPathSet = (
  affectedFiles: ExistenceCheckParams['affectedFiles'], affectedRepositories: string[] | undefined,
): Set<string> => buildPlannedPathSet(
  (affectedFiles ?? []).filter(entry => typeof entry !== 'string' && entry.status === 'found'),
  affectedRepositories ?? [],
);

const enforcedRuns = (verification: ResolutionPlan['verification'] | undefined, waivers: Set<string | undefined>): string[] =>
  (verification?.targeted ?? [])
    .filter(check => check.policy === 'enforced' && !waivers.has(check.id)).map(check => check.run);

const detectExistenceCheckViolations = (
  { steps, verification, source, affectedFiles, affectedRepositories }: ExistenceCheckParams
): PlanQualityViolation[] => {
  const waivers = new Set(verification?.waivers?.map(waiver => waiver.id));
  if (waivers.has(EXISTENCE_CHECK_RULE_ID)) return [];
  const runs = enforcedRuns(verification, waivers);
  const ruleId = source === 'loaded' ? 'legacy-existence-check' : EXISTENCE_CHECK_RULE_ID;
  const existing = foundPathSet(affectedFiles, affectedRepositories);
  return steps
    .flatMap((step, index) => existenceRequirement(step, index + 1))
    .filter(requirement => !existing.has(requirement.path))
    .map(requirement => ({ requirement, missing: missingExistenceChecks(requirement, runs) }))
    .filter(({ missing }) => missing.length > 0)
    .map(({ requirement, missing }) => createViolation(ruleId, existenceViolationMessage(requirement, missing)));
};

const detectStepOwnershipViolations = (plan: Partial<ResolutionPlan>): PlanQualityViolation[] => {
  const indices = (plan.phases ?? []).flatMap(phase => phase.stepIndices);
  const count = plan.steps?.length ?? 0;
  const duplicate = indices.filter((index, position) => indices.indexOf(index) !== position);
  const missing = Array.from({ length: count }, (_, index) => index).filter(index => !indices.includes(index));
  const outside = indices.filter(index => index < 0 || index >= count);
  return [
    ...(duplicate.length ? [createViolation('phase-ownership', `duplicate step ownership: ${duplicate.join(', ')}`)] : []),
    ...(missing.length ? [createViolation('phase-ownership', `missing step ownership: ${missing.join(', ')}`)] : []),
    ...(outside.length ? [createViolation('phase-ownership', `step ownership out of range: ${outside.join(', ')}`)] : []),
  ];
};

const detectPhaseOwnershipViolations = (
  plan: Partial<ResolutionPlan>,
  source: 'generated' | 'loaded',
  repositories: string[],
): PlanQualityViolation[] => {
  if (!plan.phases?.length) return [];
  return [
    ...detectStepOwnershipViolations(plan),
    ...detectPhaseManifestViolations(plan, source, repositories),
  ];
};

const countWriteTargets = (
  plan: Partial<ResolutionPlan>, repositories: string[]
): { total: number; perPhase: { label: string; count: number }[] } => {
  const written = buildWrittenPathSet(plan.affectedFiles, repositories);
  return {
    total: written.size,
    perPhase: (plan.phases ?? []).map(phase => ({
      label: phase.label,
      count: [...buildPlannedPathSet(phase.filePaths ?? [], repositories)].filter(file => written.has(file)).length,
    })),
  };
};

const legacyAware = (
  source: 'generated' | 'loaded', id: PlanQualityRuleId,
): PlanQualityRuleId | LegacyPlanQualityRuleId => source === 'loaded' ? `legacy-${id}` : id;

const detectPhaseCoverageViolations = (
  plan: Partial<ResolutionPlan>, source: 'generated' | 'loaded', repositories: string[]
): PlanQualityViolation[] => {
  const phaseSets = (plan.phases ?? []).map(phase => buildPlannedPathSet(phase.filePaths ?? [], repositories));
  const miscovered = [...buildWrittenPathSet(plan.affectedFiles, repositories)]
    .filter(file => phaseSets.filter(set => set.has(file)).length !== 1);
  return miscovered.length
    ? [createViolation(legacyAware(source, 'phase-file-coverage'),
        `every written path must sit in exactly one phase; fix: ${miscovered.join(', ')}`)]
    : [];
};

const detectTotalSizeViolations = (
  { total, hasPhases }: { total: number; hasPhases: boolean }, source: 'generated' | 'loaded'
): PlanQualityViolation[] => [
  ...(total > MAX_PLAN_WRITE_TARGETS && !hasPhases
    ? [createViolation(legacyAware(source, 'plan-size-cap'),
        `plan writes ${total} paths, above ${MAX_PLAN_WRITE_TARGETS}; `
        + `group the writes into phases of ${MAX_PLAN_WRITE_TARGETS} or fewer`)]
    : []),
  ...(total > MAX_PLAN_TOTAL_WRITE_TARGETS
    ? [createViolation(legacyAware(source, 'plan-size-ceiling'),
        `plan writes ${total} paths, above ${MAX_PLAN_TOTAL_WRITE_TARGETS}; split the source into smaller plans`)]
    : []),
];

const phaseManifestsResolved = (plan: Partial<ResolutionPlan>, repositories: string[]): boolean => {
  const plannedFiles = buildPlannedPathSet(plan.affectedFiles ?? [], repositories);
  return (plan.phases ?? []).every(phase => phase.filePaths !== undefined
    && [...buildPlannedPathSet(phase.filePaths, repositories)].every(file => plannedFiles.has(file)));
};

const detectPlanSizeViolations = (
  plan: Partial<ResolutionPlan>, { source, repositories }: { source: 'generated' | 'loaded'; repositories: string[] }
): PlanQualityViolation[] => {
  const { total, perPhase } = countWriteTargets(plan, repositories);
  const hasPhases = Boolean(plan.phases?.length);
  return [
    ...detectTotalSizeViolations({ total, hasPhases }, source),
    ...perPhase.filter(phase => phase.count > MAX_PLAN_WRITE_TARGETS)
      .map(phase => createViolation(legacyAware(source, 'phase-size-cap'),
        `${phase.label}: writes ${phase.count} paths, above ${MAX_PLAN_WRITE_TARGETS}; split the phase`)),
    ...(hasPhases && phaseManifestsResolved(plan, repositories)
      ? detectPhaseCoverageViolations(plan, source, repositories)
      : []),
  ];
};

// eslint-disable-next-line max-lines-per-function
const validatePlanQuality = (params: ValidatePlanQualityParams): PlanQualityViolation[] => {
  const steps = planStepDescriptions(params.plan.steps ?? []);

  const repositories = params.plan.affectedRepositories?.length
    ? params.plan.affectedRepositories
    : (params.affectedRepositories ?? []);

  return uniqueViolations([
    ...detectRenameViolations(steps, params.plan.verification),
    ...detectNeedleSearchViolations(steps, params.plan.verification),
    ...detectTestCallAssertionViolations(steps, params.plan.verification),
    ...detectShellUnsafeVerificationViolations(params.plan.verification),
    ...detectInvalidResultChecks(params.plan.verification),
    ...detectPhaseOwnershipViolations(params.plan, params.source ?? 'generated', repositories),
    ...detectPlanSizeViolations(params.plan, { source: params.source ?? 'generated', repositories }),
    ...detectExistenceCheckViolations({
      steps,
      verification: params.plan.verification,
      source: params.source ?? 'generated',
      affectedFiles: params.plan.affectedFiles,
      affectedRepositories: params.affectedRepositories,
    }),
    ...detectVerificationViolations(
      params.plan.verification, params.testInfra, params.affectedRepositories, params.packageManager
    ),
    ...detectInlineAllowlistDrift(
      params.plan.verification, params.plan.affectedFiles, params.affectedRepositories
    ),
    ...detectTerraformFmtScopeViolations(
      params.plan.verification, params.plan.affectedFiles, params.affectedRepositories
    ),
    ...detectTestConventionViolations(steps, params.testInfra, params.plan.affectedFiles),
    ...detectSkillViolations(params),
  ]);
};

const literalSearchWords = (input: string): string[] | null => {
  if (/[\n\r]/.test(input)) return null;
  const words: string[] = input.match(/(?:'[^']*'|"[^"]*"|[^\s'"]+)/g) ?? [];
  if (words.join(' ').replaceAll(/\s+/g, ' ') !== input.trim().replaceAll(/\s+/g, ' ')) return null;
  if (words.some(word => {
    if (word.startsWith("'")) return false;
    const forbidden = word.startsWith('"') ? '$`\\' : '$`\\;|&<>*?[]{}~';
    return [...forbidden].some(char => word.includes(char));
  })) return null;
  return words.map(word => /^["']/.test(word) ? word.slice(1, -1) : word);
};

type SearchWordsState = { args: string[]; pattern: boolean; operand: boolean };

const appendSearchWord = (state: SearchWordsState | null, word: string): SearchWordsState | null => {
  if (!state) return null;
  const { args, pattern, operand } = state;
  if (operand) return { args: [...args, word], pattern: true, operand: false };
  if (word === '-e') return { args: [...args, word], pattern, operand: true };
  if (word === '--no-index') return { ...state, args: [...args, word] };
  if (/^-[IiFq]+$/.test(word) && !pattern) {
    const flag = word.replaceAll('q', '');
    return { ...state, args: flag === '-' ? args : [...args, flag] };
  }
  if (word.startsWith('-') || pattern) return null;
  return { args: [...args, word], pattern: true, operand: false };
};

const searchWordsToArgs = (words: string[]): string[] | null => {
  const state = words.reduce<SearchWordsState | null>(
    (current, word) => appendSearchWord(current, word), { args: [], pattern: false, operand: false },
  );
  return state?.pattern && !state.operand ? state.args : null;
};

const zeroMatchGitArgs = (command: string, repoDir: string): string[] | null => {
  const trimmed = command.trim();
  const shell = /^(?:bash|sh)\s+-c\s+(['"])(.*)\1$/.exec(trimmed);
  if (shell?.[1] === '"' && /[$`\\]/.test(shell[2])) return null;
  const inner = shell?.[2] ?? trimmed;
  const prefix = /^cd\s+([^\s;&|]+)\s*&&\s*(.*)$/.exec(inner);
  if (prefix && path.resolve(repoDir, prefix[1]) !== path.resolve(repoDir)) return null;
  const search = prefix?.[2] ?? inner;
  if (!search.startsWith('! git grep ')) return null;
  const words = literalSearchWords(search.slice('! git grep '.length));
  if (!words?.length) return null;
  return searchWordsToArgs(words);
};

const gitTimeoutInMs = 10_000;
const gitMaxBufferBytes = 16 * 1024 * 1024;

const runGitGrep = (repoDir: string, args: string[]): string =>
  execFileSync('git', ['grep', '-l', '-z', ...args], {
    cwd: repoDir, encoding: 'utf8', timeout: gitTimeoutInMs, maxBuffer: gitMaxBufferBytes,
  });

const findGitSearchFiles = (repoDir: string, args: string[]): string[] => {
  appendToLogFile('INFO', `plan-quality.git-search cwd=${repoDir} args=${JSON.stringify(args)}`, 'plan-quality');
  try {
    return String(runGitGrep(repoDir, args)).split('\0').filter(Boolean);
  } catch (error) {
    const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
    if (status === 1) {
      appendToLogFile('INFO', 'plan-quality.git-search no matches', 'plan-quality');
      return [];
    }
    appendToLogFile('WARN', `plan-quality.git-search.failed status=${String(status)} cause=${String(error)}`, 'plan-quality');
    throw error;
  }
};

type SearchScope = { path: string; directory: boolean }[];

const isInSearchScope = (file: string, scope: SearchScope): boolean => {
  const normalized = path.normalize(file);
  return scope.some(entry => normalized === entry.path
    || (entry.directory && normalized.startsWith(entry.path + path.sep)));
};

const checkSearchScope = (
  check: VerificationStep, repoDir: string, scope: SearchScope,
): PlanQualityViolation[] => {
  const args = zeroMatchGitArgs(check.run, repoDir);
  if (!args) return [createViolation('search-scope-uninspected',
    `${check.id}: search inspection incomplete; use ! git grep -F -q 'literal'.`)];
  try {
    const outside = findGitSearchFiles(repoDir, args).filter(file => !isInSearchScope(file, scope));
    return outside.length ? [createViolation('search-scope', `${check.id}: add matching files to affectedFiles: ${outside.join(', ')}`)] : [];
  } catch (error) {
    return [createViolation('search-scope', `${check.id}: git search failed: ${String(error)}`)];
  }
};

const checkScopedSearch = (check: VerificationStep, args: {
  repoDir: string; scope: SearchScope; kept: VerificationStep[]; waived: Set<string>;
}): PlanQualityViolation[] => {
  if (check.policy !== 'enforced' || args.waived.has(check.id) || !NEGATED_SEARCH_PATTERN.test(check.run)) return [];
  if (!args.kept.includes(check) || (check.repo && check.repo !== path.basename(args.repoDir))) {
    return [createViolation('search-scope-uninspected',
      `${check.id}: search inspection incomplete for ${check.repo}; run ! git grep -F -q 'literal' in that repository.`)];
  }
  return checkSearchScope(check, args.repoDir, args.scope);
};

const inspectScopePath = (file: string, repoDir: string): { path: string; directory: boolean } => {
  const normalized = path.normalize(file.endsWith('/') ? file.slice(0, -1) : file);
  if (file.endsWith('/')) return { path: normalized, directory: true };
  try {
    return { path: normalized, directory: fs.statSync(path.resolve(repoDir, file)).isDirectory() };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { path: normalized, directory: false };
    throw error;
  }
};

const buildSearchScope = (params: ValidatePlanQualityParams, repoDir: string): SearchScope => {
  const repositories = params.affectedRepositories ?? [];
  const repoName = path.basename(repoDir);
  const files = (params.plan.affectedFiles ?? []).map(entry => toFilePath(entry)).filter(file => {
    const owner = repositories.find(repo => file.startsWith(`${repo}/`));
    return !owner || owner === repoName;
  });
  const planned = buildPlannedPathSet(files, repositories);
  return [...planned].map(file => inspectScopePath(file, repoDir));
};

const searchChecksForRepo = (params: ValidatePlanQualityParams, repoDir: string): VerificationStep[] =>
  filterVerificationStepsForRepo(
    params.plan.verification?.targeted ?? [], path.basename(repoDir), params.affectedRepositories ?? [],
  ).kept;

const inspectSearchChecks = (
  params: ValidatePlanQualityParams, repoDir: string, checks: VerificationStep[],
): PlanQualityViolation[] => {
  const waived = new Set(params.plan.verification?.waivers?.map(waiver => waiver.id));
  let scope: SearchScope;
  try {
    scope = buildSearchScope(params, repoDir);
  } catch (error) {
    appendToLogFile('WARN', `plan-quality.scope.failed cause=${String(error)}`, 'plan-quality');
    return checks.map(check => createViolation('search-scope-uninspected',
      `${check.id}: search inspection incomplete: ${String(error)}; run ! git grep -F -q 'literal' after checking paths.`));
  }
  const kept = searchChecksForRepo(params, repoDir);
  return checks.flatMap(check => checkScopedSearch(check, { repoDir, scope, kept, waived }));
};

const detectSearchScopeViolations = (params: ValidatePlanQualityParams): PlanQualityViolation[] => {
  const repoDir = params.repoDir;
  if (!repoDir) return [];
  const waived = new Set(params.plan.verification?.waivers?.map(waiver => waiver.id));
  const checks = (params.plan.verification?.targeted ?? []).filter(check =>
    check.policy === 'enforced' && !waived.has(check.id) && NEGATED_SEARCH_PATTERN.test(check.run));
  return checks.length ? inspectSearchChecks(params, repoDir, checks) : [];
};

const validatePlanQualityWithLookups = async (
  params: ValidatePlanQualityParams
): Promise<PlanQualityViolation[]> => {
  const steps = planStepDescriptions(params.plan.steps ?? []);
  const duplicateResolverViolations = await detectDuplicateResolverViolations({
    steps,
    affectedFiles: params.plan.affectedFiles,
    affectedRepositories: params.affectedRepositories,
    repoDir: params.repoDir,
  });
  return uniqueViolations([
    ...validatePlanQuality(params), ...duplicateResolverViolations, ...detectSearchScopeViolations(params),
  ]);
};

const createPlanQualityError = (violations: PlanQualityViolation[]): ValidationError => {
  const details = violations.map(violation => `[${violation.ruleId}] ${violation.message}`).join('\n');
  return new ValidationError(`Generated plan failed quality checks:\n${details}`);
};

const TAG_PARSE_PATTERN = /^\[([^\]]+)\]\s*(.*)$/s;

// eslint-disable-next-line max-lines-per-function
const wrapWords = (text: string, width: number, indent: string): string => {
  if (width <= 0 || text.length <= width) return text;
  const words = text.split(' ');
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word;
    } else if ((current + ' ' + word).length <= width) {
      current += ' ' + word;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.join('\n' + indent);
};

// eslint-disable-next-line max-lines-per-function
const formatPlanQualityViolations = (violations: string[], header: string): string => {
  const width = Math.min((process.stdout.columns ?? 100) - 8, 100);
  const headerLine = colors.bold(colors.yellow(`⚠ ${header}:`));

  const formattedViolations = violations.map(violation => {
    const match = TAG_PARSE_PATTERN.exec(violation);
    const tag = match ? match[1] : '';
    const body = match ? match[2] : violation;
    const prefix = tag ? `[${tag}] ` : '';
    const indent = ' '.repeat(prefix.length);
    const availableWidth = width - prefix.length;

    const wrappedBody = body
      .split('\n')
      .map(segment => wrapWords(segment, availableWidth, indent))
      .join('\n' + indent);

    const tagPart = tag ? colors.bold(colors.red(`[${tag}]`)) + ' ' : '';
    return tagPart + wrappedBody;
  });

  return headerLine + '\n' + formattedViolations.join('\n\n');
};

const PLAN_QUALITY_LOG_CONTEXT = 'plan-quality';

const reportPlanQualityViolations = (violations: string[], header: string): void => {
  new CliPresenter().printValue(formatPlanQualityViolations(violations, header), { level: 'WARN', logToFile: false });
  appendToLogFile('WARN', `⚠ ${header}:`, PLAN_QUALITY_LOG_CONTEXT);
  for (const violation of violations) appendToLogFile('WARN', `  ${violation}`, PLAN_QUALITY_LOG_CONTEXT);
};

export {
  BACKTICKED_TERM_PATTERN,
  NEEDLE_TARGET_SEPARATOR_PATTERN,
  SENTENCE_END_PATTERN,
  buildNeedleSearchCommand,
  createPlanQualityError,
  formatPlanQualityViolations,
  isCaseInsensitiveZeroMatchCommand,
  removedTermsIn,
  reportPlanQualityViolations,
  validatePlanQuality,
  validatePlanQualityWithLookups,
};
