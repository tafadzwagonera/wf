import type { ResolutionPlan } from '../types/ai.schema';
import type { NodeInfra, TestInfraContext } from '../types/detection.schema';
import { ValidationError } from '../errors/app.error';
import type { SkillQualityRule } from '../../skills/skill.types';
import type { PackageManager } from './detect-repo-conventions';
import { formatRunnerInvocation, parseRunnerInvocation } from './verification-commands';
import { buildPlannedPathSet } from './planned-paths';
import { planStepDescriptions } from './plan-steps';
import { detectDuplicateResolverViolations } from './plan-quality-duplicate-resolver';
import { CliPresenter } from '../presentation/cli-presenter.service';
import { colors } from '../presentation/theme';
import { appendToLogFile } from '../logger/log-file-writer';

export interface PlanQualityViolation {
  ruleId: string;
  message: string;
}

interface ValidatePlanQualityParams {
  plan: Partial<ResolutionPlan>;
  affectedRepositories?: string[];
  testInfra?: TestInfraContext;
  skillRules?: SkillQualityRule[];
  packageManager?: PackageManager;
  repoDir?: string;
}

const renameVerbSource = '(?:renam(?:e|es|ed|ing)|mov(?:e|es|ed|ing)|refactor(?:s|ed|ing)?)';
const RENAME_STEP_PATTERN
  = new RegExp(`(?<!\\b(?:the|a|before|after|without|not|never|cannot|(?:do|does|did|ca|wo)n['’]t|already|was|were|been)\\s)\\b${renameVerbSource}\\b`
    + '(?!\\s+(?:nothing|none|no)\\b)(?!(?<=ed)\\s+(?:there|here|by\\s+step\\s+\\d+)\\b)', 'i');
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

const createViolation = (ruleId: PlanQualityViolation['ruleId'], message: string): PlanQualityViolation => ({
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
const NEEDLE_TARGET_SEPARATOR_PATTERN = /\s(?:to|into|with)\s|→|->/i;
const passiveSubjectPattern = /`([^`]+)`\s+(?:is|are|was|were|gets|got|has been|have been)\s+$/i;
const BACKTICKED_TERM_PATTERN = /`([^`]+)`/;
const listedTermPattern = /^(?:\s*,\s*(?:and\s+|or\s+)?|\s+(?:and|or)\s+)`([^`]+)`/;
const SENTENCE_END_PATTERN = /\.(?:\s|$)|\n/;
const NEGATED_SEARCH_PATTERN = /(?:^|[\s'"(;&|])!\s*(?:git\s+grep|grep|rg)\s/;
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
    .map(term => `\`bash -c '! git grep -I -i -q -F ${term}'\``);
  const placeholderSuggestions = hasUnsafeTerm ? ['`bash -c \'! git grep -I -i -q -F -e "<term>"\'`'] : [];
  const quotingNote = hasUnsafeTerm ? 'quoting each term for the shell, ' : '';
  return `Removal in ${listFlaggedSteps(flaggedSteps)} but verification.targeted has no negated `
    + 'case-insensitive zero-match command without \\b patterns. '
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
const SPEC_FILE_PATTERN = /\.(?:spec|test)\.[jt]sx?/;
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
  + `or waive it with a verification.waivers entry with id "${RENAME_RULE_ID}". `
  + 'A step that only relocates a file or declaration must name its destination with "to <path>".';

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
  const factoryIdentifiers = stepText.match(/\bcreate\w*(?:Mock|Stub|Fake|Spy)\w*/g) ?? [];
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

// eslint-disable-next-line max-lines-per-function
const validatePlanQuality = (params: ValidatePlanQualityParams): PlanQualityViolation[] => {
  const steps = planStepDescriptions(params.plan.steps ?? []);

  return uniqueViolations([
    ...detectRenameViolations(steps, params.plan.verification),
    ...detectNeedleSearchViolations(steps, params.plan.verification),
    ...detectTestCallAssertionViolations(steps, params.plan.verification),
    ...detectShellUnsafeVerificationViolations(params.plan.verification),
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
  return uniqueViolations([...validatePlanQuality(params), ...duplicateResolverViolations]);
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
  createPlanQualityError,
  formatPlanQualityViolations,
  reportPlanQualityViolations,
  validatePlanQuality,
  validatePlanQualityWithLookups,
};
