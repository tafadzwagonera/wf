import { Command, CommandRunner, Option } from 'nest-commander';
import { parseJiraApiMode, setJiraApiModeOverride } from '../integrations/jira/jira-api-mode-override';
import type { JiraApiMode } from '../integrations/jira/jira-api-mode-override';
import { Injectable, Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiService, normalizeFileEntries } from '../integrations/ai/ai.service';
import { LoggerService } from '../common/logger/logger.service';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { readHeadContent } from '../integrations/ai/adapters/bash-file-changes';
import { COMMAND_DOCS } from '../common/docs/command-docs.registry';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { DryRunPreviewService } from '../common/preview/dry-run-preview.service';
import { buildTicketMarkdownPreview } from '../common/preview/preview.helpers';
import { ExecutionError, ValidationError } from '../common/utils/errors';
import type { PlanModelOutput, PlanRisk, PlanStep } from '../common/types/ai.schema';
import { withDedupedRepos } from '../common/utils/dedupe-repo-dirs';
import { estimatePlanComplexity } from '../common/utils/estimate-plan-complexity';
import { formatPlanRiskWithEvidence } from '../common/utils/plan-risk';
import { executeAsyncWithCatch } from '../common/utils/execute-with-catch';
import type { planVerificationConfigSchema } from '../common/types/verification.schema';
import type { z } from 'zod';
import { getPlanArtifactExtension,
  buildPlanArtifactFilename,
  buildPlanArtifactManifest,
  hashPlanArtifactSources,
  writePlanArtifactManifest,
} from '../common/utils/plan-artifact';
import { extractFigmaLinks, resolvePostParseFigmaLinks } from '../common/utils/extract-figma-links';
import { resolveUiDesignScreenshots } from '../common/utils/resolve-ui-design-screenshots';
import { assertReposResolvable, resolveRepoBasePath, toRepoBasenames } from '../agents/utils';
import { resolveArtifactDir, resolveCustomArtifactDir } from '../common/utils/wf-paths';
import { resolveCustomSourcePath } from '../common/utils/custom-source';
import { parseReposOption } from '../commands/utils/repos-option';
import {
  isStructuredFormat, parsePlanDetectKinds, resolveSavedDetectPath, runPlanDetection, validateDetectOutputOptions,
  writeDetectFile,
} from './issue-plan-detect';
import type { ResolutionAction } from '../agents/interfaces';
import { FetchStageService } from '../workflows/stages/fetch-stage.service';
import { ensureWfHome } from '../common/utils/ensure-wf-home';
import { detectTestInfra } from '../common/utils/detect-test-infra';
import type { TestInfraContext, NodeInfra, PlanCorrelationResult } from '../common/types/detection.schema';
import { PlanStageService } from './plan-stage.service';
import { reportPlanQualityViolations, validatePlanQuality } from './plan-quality';
import { detectRepoConventions, type PackageManager } from '../common/utils/detect-repo-conventions';
import { parseRunnerInvocation } from '../common/utils/verification-commands';
import { formatPlanCorrelationReport, gatherPlanCorrelation } from '../common/utils/detect-prior-plans';
import { detectCrossRepoPatterns } from '../common/utils/detect-cross-repo-patterns';
import { detectReuseCandidates } from '../common/utils/detect-reuse-candidates';
import type { PlanArtifactFormat as OutputFormat } from '../common/types/plan-artifact.schema';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as YAML from 'yaml';
import { colors } from '../common/presentation/theme';
import { PromptService } from '../common/presentation/prompt.service';
import type { RiskTier } from '../common/types/risk.schema';

interface IssuePlanOptions {
  jiraApiMode?: JiraApiMode;
  action?: ResolutionAction;
  customPlan?: string;
  ticketKey?: string;
  tracker?: string;
  force?: boolean;
  format?: OutputFormat;
  repos?: string[];
  dryRun?: boolean;
  silent?: boolean;
  sessionId?: string;
  figmaLinks?: string[];
  figma?: boolean;
  uiDesignScreenshots?: boolean | string[];
  detect?: boolean | string[];
  output?: string;
  save?: boolean;
}

type ValidatedPlanOptions = IssuePlanOptions & { action: ResolutionAction };

interface RepoAwarePlan {
  steps: PlanStep[];
  estimatedComplexity?: RiskTier;
  risks?: PlanRisk[];
  phases?: PlanModelOutput['phases'];
  newRepositories?: string[];
  affectedFiles?: (string | import('../integrations/ai/ai.service').FileEntry)[];
  affectedFilesContext?: (string | import('../integrations/ai/ai.service').FileEntry)[];
  affectedRepositories?: string[];
  verification?: {
    targeted?: Array<{
      id?: string;
      run?: string;
      reason?: string;
      policy?: string;
    }>;
  };
}

/**
 * Build a formatted plan validation error.
 *
 * @param message - Validation failure detail
 * @returns Error with consistent command-facing wording
 */
const createPlanValidationError = (message: string): ValidationError =>
  new ValidationError(`Generated plan is invalid: ${message}`);

/**
 * Detect whether a verification reason describes an expected failure case.
 *
 * @param value - Free-form verification reason or identifier text
 * @returns True when the text describes an expected failing command
 */
const describesExpectedFailure = (value?: string): boolean =>
  /expected failure|expect(?:ed)? .*fail|should fail|must fail|non-markdown|reject(?:ed|ion)?|invalid input|exit code 1/i.test(
    value ?? ''
  );

/**
 * Detect whether a verification command contains an assertion wrapper that can
 * turn an expected failure into an overall success exit code.
 *
 * @param command - Verification command text
 * @returns True when the command appears to assert on failure conditions
 */
const assertionWrapperPatterns: string[] = [
  String.raw`(?:^|[ (])!`,
  String.raw`\|\|`,
  '&&',
  String.raw`\bif\b`,
  String.raw`\bthen\b`,
  String.raw`\belse\b`,
  String.raw`\bfi\b`,
  String.raw`\bexit\s+0\b`,
  String.raw`\btest\b`,
  String.raw`\$\?`,
  String.raw`\bsh\s+-c\b`,
  String.raw`\bbash\s+-c\b`,
  String.raw`\bzsh\s+-c\b`,
];

const ASSERTION_WRAPPER_REGEX = new RegExp(assertionWrapperPatterns.join('|'));

const usesAssertionWrapper = (command?: string): boolean =>
  ASSERTION_WRAPPER_REGEX.test(command ?? '');

const normalizeVerificationRunCommand = (command: string, selectedRepoDir: string): string => {
  const trimmed = command.trim();
  const cdPrefixMatch = new RegExp(/^(cd)\s+(.+?)\s*(&&)\s*(.+)$/).exec(trimmed);
  if (!cdPrefixMatch) {
    return trimmed;
  }

  const [, , rawTarget, , remainder] = cdPrefixMatch;
  const target = rawTarget.trim().replaceAll(/(^['"])|(['"]$)/g, '');
  const normalizedRepoDir = path.resolve(selectedRepoDir);
  const repoName = path.basename(normalizedRepoDir);
  const normalizedRelativeTarget
    = target === repoName || target === `./${repoName}` ? normalizedRepoDir : path.resolve(selectedRepoDir, target);
  const normalizedAbsoluteTarget = path.resolve(target);

  if (normalizedRelativeTarget === normalizedRepoDir || normalizedAbsoluteTarget === normalizedRepoDir) {
    return remainder.trim();
  }

  return trimmed;
};

const escapesSelectedRepo = (command: string, selectedRepoDir: string): boolean => {
  const trimmed = command.trim();
  const cdPrefixMatch = new RegExp(/^cd\s+(.+?)\s*&&\s*(.+)$/).exec(trimmed);
  if (!cdPrefixMatch) {
    return false;
  }

  const normalized = normalizeVerificationRunCommand(trimmed, selectedRepoDir);
  return normalized === trimmed;
};

/**
 * Extract the script name from a package-manager-style verification command.
 *
 * @param command - Verification run command
 * @returns Script name when the command uses a package manager runner, undefined otherwise
 */
const extractScriptName = (command: string): string | undefined => {
  return parseRunnerInvocation(command)?.script;
};

@Injectable()
@Command({
  name: 'issue:plan',
  description:
    'Plan ticket implementation from a local artifact or repo-scoped custom artifact. '
    + 'If a local artifact is not found, the command will attempt to fetch it from the primary tracker. '
    + 'Use --force to fetch and recreate artifacts. '
    + 'Repo-scoped planning inspects prior plan artifacts anywhere under ~/.wf/<repo>/**/* (from a git worktree, also ~/.wf/<source-repo>/**/*) and correlates them by keyword similarity so planning prompts can reuse earlier implementation context. '
    + 'Planning prompts include detected repository test conventions and ecosystem-specific verification guidance so generated steps match local test patterns and only reference allowed command forms. '
    + 'Node verification commands use the detected package manager: npm uses `npm run <script> -- <args>`, yarn uses `yarn <script> <args>`, pnpm uses `pnpm run <script> <args>`, bun uses `bun run <script> <args>`, and deno uses `deno task <script> <args>`; the same syntax is used by validation and retry guidance. '
    + 'When a design system is detected, observed element class conventions (e.g. h1–h6 heading classes, grid-gap token choices, responsive grid-cols breakpoint tiers mined from real .vue/.tsx files) are included in the plan prompt; the design-system block is omitted for non-UI tickets so the prompt stays focused. '
    + 'Existing components and composables whose names share significant vocabulary with the ticket are surfaced in the plan prompt as reuse candidates so the planner can reference them before creating new files; repos that place UI files outside `app/components` or `app/composables` receive no candidates. '
    + 'Generated plans are semantically validated before they are saved: wf retries once with explicit repair feedback when a draft omits rename targets, uses a non-allowlisted verification command, or contradicts detected test conventions. '
    + 'wf also retries once when a draft dispatches fewer `wf-investigator` sub-agents than its risks need: the retry asks the planner to dispatch the cheap read-only `wf-investigator` sub-agent for their evidence, one per high-severity risk, one shared by the medium-severity risks and one for all the low-severity risks (observable on the Claude CLI, Claude Agent SDK, OpenAI Agent SDK and Codex CLI backends). '
    + 'The first plan attempt is already told this per-band count, so the retry is only a fallback. '
    + 'When the first attempt reports a provider session, the retry continues that session instead of starting over, so it keeps what the first attempt already read and does not resend the skills it loaded. '
    + 'Repositories after the first in `--repos` are readable by the planner as read-only context; `--custom-plan` still uses only the first. '
    + 'Steps that delete, drop, remove, replace or rename a backticked term also need a case-insensitive zero-match verification command such as `bash -c \'! git grep -I -i -q -F <term>\'` (or a `needle-search-required` waiver); a missing or `\\b`-only check triggers one repair retry and only a violation surviving the retry is reported as a quality risk. A step that writes a spec with a mocked collaborator must also state that the collaborator is asserted called after the act step (or carry a `test-call-assertion-required` waiver); the same retry rule applies, and a rename or move step without its replacement target follows it too (waiver id `rename-target-required`). Each plan step is an object with a `description` and an optional `intent`: the planner is told to emit an intent only for steps that prescribe a literal (a call chain, signature, regex or test name), phrased as a goal checkable from the diff; legacy artifacts with flat string `steps` are converted to intent-less step objects on load, artifacts carrying the retired `stepIntents` array are rejected with a migration error, and markdown artifacts store each intent as an `Intent:` line directly under its numbered step. The planner is told to search the needle case-insensitively across the whole repository, including docs, specs, config, env files and CI, and may mark orphaned files it deletes with the `to-delete` file status (rejected in affectedFilesContext). '
    + 'A step that names two config keys (backticked or quoted, starting with `ai.`, `stages.`, `git.` or `figma.`) with the same final segment, or that adds a `resolve*`, `get*`, `pick*`, `select*` or `build*` function, is checked against the repository with `git grep`; when an existing resolver in a file the plan does not list already reads those keys or defines that name, the plan records a `duplicate-resolver` risk ("reuse <name> in <file>:<line>, or state why it cannot be reused") without a repair retry. The lookup is skipped when no repository directory is known and fails open on any git error. '
    + 'Targeted verification commands are interpreted as repo-root-relative: redundant '
    + '`cd <repo>` prefixes are normalized away, while commands that change directories '
    + 'outside the selected repository are rejected. '
    + 'When `--figma` is passed or `stages.plan.figma` is `true`, Figma frame links found in the ticket description or acceptance criteria are extracted with their full query strings (including `?node-id=` parameters) and stored in the plan manifest, enabling Figma REST API design context injection during a later `issue:implement --figma` run and `issue:review --figma` run. '
    + 'When no inline Figma links are found but a design system is detected in the repo, an interactive prompt asks for frame links in TTY sessions; links supplied this way are stored in the manifest but are not threaded into the AI generation context.',
  arguments: '',
})
export class IssuePlanCommand extends CommandRunner {
  constructor(
    private readonly aiService: AiService,
    private readonly configService: ConfigService,
    private readonly logger: LoggerService,
    private readonly presenter: CliPresenter,
    private readonly dryRunPreview: DryRunPreviewService,
    private readonly fetchStageService: FetchStageService,
    private readonly planStageService: PlanStageService
  ) {
    super();
  }

  @Inject(PromptService)
  private readonly promptService: PromptService;

  @Option({
    flags: '-a, --action <action>',
    description: 'Resolution action (feature|fix|investigate); required unless --detect is used',
  })
  parseAction(action: string): ResolutionAction {
    const validActions: ResolutionAction[] = ['feature', 'fix', 'investigate'];
    if (!validActions.includes(action as ResolutionAction)) {
      throw new ValidationError(`Invalid action: ${action}. Valid actions: ${validActions.join(', ')}`);
    }
    return action as ResolutionAction;
  }

  @Option({
    flags: '-c, --custom-plan <source.md>',
    description:
      'Custom markdown source artifact to synthesize into a canonical plan (mutually exclusive with --ticket-key)',
  })
  parseCustomPlan(val: string): string {
    return val;
  }

  @Option({
    flags: '--detect [kinds...]',
    description: 'Read-only: print what the detectors concluded about the anchor repo, then exit without a ticket fetch, an AI call or a plan artifact. Kinds: prior-plans, repo-conventions, pm, test-infra, ui (default: all). Output format defaults to md; use -f json or -f yaml for one object keyed by kind (pm, repoConventions, testInfra, priorPlans, ui); these formats print no header or progress lines. The ui kind needs -k <key> (local ticket artifact) or -c <plan.md>. A detector that throws is reported under its kind as { error }; exit 1 only when every kind failed. With --detect, --force is accepted but detectors always run fresh.',
  })
  parseDetect(val: string, previous: boolean | string[] = []): string[] {
    return [...(Array.isArray(previous) ? previous : []), val];
  }

  @Option({
    flags: '-o, --output <path>',
    description: 'With --detect, write the rendered detection output to this file path instead of stdout; several kinds are written to one file in the order listed. Cannot be combined with --save; an unusable path (a directory, or under a file) is a validation error',
  })
  parseOutput(val: string): string {
    return val;
  }

  @Option({
    flags: '--save',
    description: 'With --detect, save the rendered detection output to ~/.wf/<repo>/<YYYY-MM-DD>-detect.<ext> (the extension follows -f: md by default, json, yaml or yml) instead of printing it. Cannot be combined with --output',
  })
  parseSave(): boolean {
    return true;
  }

  @Option({
    flags: '--dry-run',
    description: 'Preview the plan operation without making changes',
  })
  parseDryRun(): boolean {
    return true;
  }

  @Option({
    flags: '--figma',
    description: 'Enable Figma link extraction; inline Figma links in the ticket are stored in the plan manifest for use by `issue:implement --figma` and `issue:review --figma`. Overrides `stages.plan.figma` config.',
  })
  parseFigma(): boolean {
    return true;
  }

  @Option({
    flags: '--force',
    description: 'Force fetch and recreate ticket artifact before planning',
  })
  parseForce(): boolean {
    return true;
  }

  @Option({
    flags: '-f, --format <format>',
    description: 'Output format for plan (json|md|yaml|yml) - default: json',
  })
  parseFormat(format: string): OutputFormat {
    const validFormats: OutputFormat[] = ['json', 'md', 'yaml', 'yml'];
    if (!validFormats.includes(format as OutputFormat)) {
      throw new ValidationError(`Invalid format: ${format}. Valid formats: ${validFormats.join(', ')}`);
    }
    return format as OutputFormat;
  }

  @Option({
    flags: '-r, --repos <repos...>',
    description: 'Space-separated list of repositories affected by this ticket (workspace/repo or repo-name). With --custom-plan only the first repository is used; the rest are ignored with a warning. Optional inside a repos dir where cwd is the anchor, otherwise the first repo is the anchor and is confirmed. Every repository must resolve locally or the command exits with an error.',
    required: false,
  })
  parseRepos(val: string | string[], previous: string[] = []): string[] {
    return parseReposOption(val, previous);
  }

  @Option({
    flags: '--session-id <id>',
    description: 'Resume an AI provider session (e.g. Anthropic sess_*, Claude CLI, Codex CLI, or OpenAI agent response ID)',
  })
  parseSessionId(val: string): string {
    return val;
  }

  @Option({
    flags: '-s, --silent',
    description: 'Suppress decorative output and interactive prompts. Emits only the plan path for piping',
  })
  parseSilent(): boolean {
    return true;
  }

  @Option({
    flags: '-k, --ticket-key <key>',
    description: 'Ticket key to fetch and plan (e.g. PROJ-2971)',
  })
  parseTicketKey(val: string): string {
    return val;
  }

  @Option({
    flags: '-t, --tracker <tracker>',
    description: 'Tracker to fetch from if local artifact not found',
  })
  parseTracker(tracker: string): string {
    const validTrackers = ['jira', 'github', 'bitbucket'];
    if (!validTrackers.includes(tracker)) {
      throw new ValidationError(`Invalid tracker: ${tracker}. Valid trackers: ${validTrackers.join(', ')}`);
    }
    return tracker;
  }

  @Option({
    flags: '--ui-design-screenshots [files...]',
    description: 'Local design screenshots (PNG/JPEG/WebP) injected during plan generation; paths stored in the plan artifact for re-use at implement and review time. On the agent and CLI plan backends the paths are also appended to the plan prompt and their directories made readable. Mutually exclusive with --figma.',
  })
  parseUiDesignScreenshots(val: string, previous: string[] = []): string[] {
    return [...previous, val];
  }

  @Option({
    flags: '--jira-api-mode <legacy|scoped>',
    description: 'Override Jira API mode for this run',
  })
  parseJiraApiMode(value: string): JiraApiMode {
    return parseJiraApiMode(value);
  }

  async run(_: string[], options?: IssuePlanOptions): Promise<void> {
    setJiraApiModeOverride(options?.jiraApiMode);
    const structuredDetect = Boolean(options?.detect) && isStructuredFormat(options?.format);
    if (!options?.silent && !structuredDetect) this.presenter.commandHeader(COMMAND_DOCS['issue:plan']);

    if (options?.detect) {
      await executeAsyncWithCatch({ fn: () => this.runDetect(options) });
      return;
    }

    await executeAsyncWithCatch({ fn: async () => {
      await ensureWfHome(this.promptService);
      this.assertDetectOnlyOptions(options);
      this.assertActionProvided(options);
      this.validatePlanInputs(options);
      const planOptions = withDedupedRepos(options);

      if (planOptions?.customPlan) return this.executeCustomPlan(this.restrictToPrimaryRepo(planOptions));

      if (!planOptions?.ticketKey) throw new ValidationError('Provide --ticket-key <key> or --custom-plan <source.md> for a custom plan');
      await this.executeTicketPlan(planOptions.ticketKey, planOptions);
    } });
  }

  private async runDetect(options: IssuePlanOptions): Promise<void> {
    const kinds = parsePlanDetectKinds(Array.isArray(options.detect) ? options.detect : []);
    validateDetectOutputOptions(options);
    const repoOptions = withDedupedRepos(options);
    assertReposResolvable(repoOptions?.repos ?? []);
    const repoDir = resolveRepoBasePath(repoOptions?.repos?.[0]);
    const format = options.format ?? 'md';
    const quiet = options.silent || isStructuredFormat(options.format);
    const result = runPlanDetection({
      kinds, repoDir, format, ticketText: this.readDetectTicketText(options, repoDir),
      onProgress: quiet ? undefined : line => this.presenter.progress(line),
    });
    this.emitDetectResult(result.rendered, { options, repoDir, format });
    if (result.succeeded === 0 && result.failed > 0) throw new ExecutionError('Every requested detector failed');
  }

  private emitDetectResult(
    rendered: string, target: { options: IssuePlanOptions; repoDir: string; format: OutputFormat },
  ): void {
    const { options, repoDir, format } = target;
    if (options.output !== undefined) {
      writeDetectFile(options.output, rendered);
      return;
    }
    if (!options.save) {
      this.presenter.printValue(rendered);
      return;
    }
    const savedPath = writeDetectFile(resolveSavedDetectPath(repoDir, format), rendered);
    this.presenter.printValue(
      options.silent ? savedPath : `${colors.green('✔ Detection saved to:')} ${colors.cyan(savedPath)}`,
    );
  }

  private assertDetectOnlyOptions(options?: IssuePlanOptions): void {
    if (options?.save) throw new ValidationError('--save requires --detect');
  }

  private readDetectTicketText(options: IssuePlanOptions, repoDir: string): string | undefined {
    if (options.customPlan) return fs.readFileSync(options.customPlan, 'utf-8');
    if (!options.ticketKey) return undefined;
    const trackerName = options.tracker || this.configService.get<string>('tracker', 'jira');
    const ticketPath = path.join(resolveArtifactDir(repoDir, trackerName), `${options.ticketKey}.md`);
    return fs.existsSync(ticketPath) ? fs.readFileSync(ticketPath, 'utf-8') : undefined;
  }

  private assertActionProvided(options?: IssuePlanOptions): asserts options is ValidatedPlanOptions {
    if (!options?.action) {
      throw new ValidationError('Missing required option --action <action> (feature|fix|investigate)');
    }
  }

  private validatePlanInputs(options?: IssuePlanOptions): void {
    if (options?.ticketKey && options?.customPlan) {
      throw new ValidationError('--custom-plan cannot be used together with --ticket-key');
    }
    if (!options?.ticketKey && !options?.customPlan) {
      throw new ValidationError('Provide --ticket-key <key> or --custom-plan <source.md> for a custom plan');
    }
    if (options?.figma && options?.uiDesignScreenshots !== undefined) {
      throw new ValidationError(
        '--figma and --ui-design-screenshots are mutually exclusive.\n'
        + '  Use --figma to pull design context from Figma links embedded in the ticket, or\n'
        + '  Use --ui-design-screenshots to supply local design screenshots.'
      );
    }
    this.assertTrackerKeyResolvable(options);
  }

  private assertTrackerKeyResolvable(options?: IssuePlanOptions): void {
    const trackerName = options?.tracker || this.configService.get<string>('tracker', 'jira');
    if (options?.ticketKey && trackerName === 'bitbucket' && !options?.repos?.length) {
      throw new ValidationError('--repos is required for Bitbucket ticket fetching');
    }
    const isBareNumber = /^\d+$/.test(options?.ticketKey ?? '');
    if (trackerName === 'github' && isBareNumber && !this.configService.get<string>('github.defaultRepo')) {
      throw new ValidationError('A bare GitHub issue number requires github.defaultRepo; use owner/repo#N instead');
    }
  }

  private resolvePlanFormat(options?: IssuePlanOptions): OutputFormat {
    return (
      options?.format
      || (this.configService.get<string>('stages.plan.outputFormat') as OutputFormat | undefined)
      || 'json'
    );
  }

  private restrictToPrimaryRepo(options: ValidatedPlanOptions): ValidatedPlanOptions {
    const [primaryRepo, ...ignoredRepos] = options.repos ?? [];
    if (!primaryRepo || ignoredRepos.length === 0) return options;
    this.logger.warn(
      `--custom-plan uses only the first --repos value "${primaryRepo}"; ignoring: ${ignoredRepos.join(', ')}`
    );
    return { ...options, repos: [primaryRepo] };
  }

  private async executeCustomPlan(options: ValidatedPlanOptions): Promise<void> {
    if (!options.customPlan?.toLowerCase().endsWith('.md')) {
      throw new ValidationError('--custom-plan only accepts Markdown (.md) sources');
    }

    const ctx = this.resolveCustomPlanContext(options);

    if (options.dryRun) {
      return this.previewCustomPlanDryRun(
        ctx.sourcePath, ctx.planFilename, ctx.artifactDir, options.action, ctx.format
      );
    }

    if (!options?.silent) this.logger.info('Planning custom source ' + ctx.stem + ' (action: ' + options.action + ')...');
    if (!fs.existsSync(ctx.artifactDir)) fs.mkdirSync(ctx.artifactDir, { recursive: true });

    if (!await this.returnCachedPlanIfExists(ctx.planPath, ctx.baseDir, options)) {
      await this.generateAndSaveCustomPlan(ctx, options);
    }
  }

  private isFigmaEnabled(options: IssuePlanOptions): boolean {
    return options.figma === true || this.configService.get<boolean>('stages.plan.figma') === true;
  }

  private async generateAndSaveCustomPlan(
    ctx: ReturnType<IssuePlanCommand['resolveCustomPlanContext']>, options: ValidatedPlanOptions
  ): Promise<void> {
    const sourceContent = fs.readFileSync(ctx.sourcePath, 'utf-8');
    const autoLinks = this.isFigmaEnabled(options) ? extractFigmaLinks(sourceContent) : [];
    const { plan, figmaLinks, uiDesignScreenshots } = await this.generatePlan(
      sourceContent, ctx.baseDir, { ...options, figmaLinks: autoLinks }
    );
    await this.savePlan({
      plan, planPath: ctx.planPath, format: ctx.format, action: options.action,
      hash: ctx.hash, sourceName: ctx.stem, sourceKind: 'custom', artifactDir: ctx.artifactDir, options,
      figmaLinks, uiDesignScreenshots,
    });
  }

  private resolveCustomPlanContext(options: ValidatedPlanOptions) {
    const baseDir = resolveRepoBasePath(options?.repos?.[0]);
    const format = this.resolvePlanFormat(options);
    const customPlan = options.customPlan ?? '';
    const stem = path.basename(customPlan, '.md');
    const hash = hashPlanArtifactSources([stem]);
    const artifactDir = resolveCustomArtifactDir(baseDir);
    const extension = getPlanArtifactExtension(format);
    const planFilename = buildPlanArtifactFilename({ hash, action: options.action, format: extension });
    const planPath = path.join(artifactDir, planFilename);
    const sourcePath = resolveCustomSourcePath(customPlan, baseDir);
    return { baseDir, format, stem, hash, artifactDir, planFilename, planPath, sourcePath };
  }

  private async returnCachedPlanIfExists(
    planPath: string, baseDir: string, options: IssuePlanOptions
  ): Promise<boolean> {
    if (!fs.existsSync(planPath) || options?.force) {
      if (!options?.silent && options?.force && fs.existsSync(planPath)) this.logger.info('Forcing recreation of plan artifact...');
      if (!options?.silent) this.logger.info('Generating implementation plan...');
      return false;
    }
    await this.planStageService.validateCachedPlan(planPath, baseDir);
    if (options?.silent) {
      this.presenter.printValue(planPath);
      return true;
    }
    this.logger.info('Using existing plan: ' + planPath);
    return true;
  }

  private async executeTicketPlan(ticketKey: string, options: ValidatedPlanOptions): Promise<void> {
    const ctx = this.resolveTicketPlanContext(ticketKey, options);

    if (options?.dryRun) {
      return this.previewTicketPlanDryRun({
        ticketKey, trackerName: ctx.trackerName, ticketPath: ctx.ticketPath, planPath: ctx.planPath,
        format: ctx.format, action: options.action, needsFetch: ctx.needsFetch, ticketExists: ctx.ticketExists,
      });
    }

    if (!options?.silent) this.logger.info('Planning ticket ' + ticketKey + ' (action: ' + options.action + ')...');
    const ticketContent = await this.resolveTicketContent(
      ticketKey, ctx.trackerName, ctx.baseDir, ctx.needsFetch, options
    );

    if (!await this.returnCachedPlanIfExists(ctx.planPath, ctx.baseDir, options)) {
      await this.generateAndSaveTicketPlan(ticketKey, ticketContent, ctx, options);
    }
  }

  private async generateAndSaveTicketPlan(
    ticketKey: string, ticketContent: string,
    ctx: ReturnType<IssuePlanCommand['resolveTicketPlanContext']>, options: ValidatedPlanOptions
  ): Promise<void> {
    const autoLinks = this.isFigmaEnabled(options) ? extractFigmaLinks(ticketContent) : [];
    const { plan, figmaLinks, uiDesignScreenshots } = await this.generatePlan(
      ticketContent, ctx.baseDir, { ...options, ticketKey, figmaLinks: autoLinks }
    );
    await this.savePlan({
      plan, planPath: ctx.planPath, format: ctx.format, action: options.action,
      hash: ctx.hash, sourceName: ticketKey, sourceKind: 'ticket',
      artifactDir: ctx.trackerDir, options, trackerName: ctx.trackerName,
      figmaLinks, uiDesignScreenshots,
    });
  }

  private resolveTicketPlanContext(ticketKey: string, options: ValidatedPlanOptions) {
    const trackerName = options?.tracker || this.configService.get<string>('tracker', 'jira');
    assertReposResolvable(options?.repos ?? []);
    const baseDir = resolveRepoBasePath(options?.repos?.[0]);
    const format = this.resolvePlanFormat(options);
    const trackerDir = resolveArtifactDir(baseDir, trackerName);
    const ticketPath = path.join(trackerDir, ticketKey + '.md');
    const hash = hashPlanArtifactSources([ticketKey]);
    const extension = getPlanArtifactExtension(format);
    const filename = buildPlanArtifactFilename({ hash, action: options.action, format: extension });
    const planPath = path.join(trackerDir, filename);
    const ticketExists = fs.existsSync(ticketPath);
    const needsFetch = options?.force || !ticketExists;
    return { trackerName, baseDir, format, trackerDir, ticketPath, hash, planPath, ticketExists, needsFetch };
  }

  private async resolveTicketContent(
    ticketKey: string, trackerName: string, artifactBaseDir: string, needsFetch: boolean, options: ValidatedPlanOptions
  ): Promise<string> {
    if (needsFetch) {
      if (!options?.silent) {
        this.logger.info(options?.force ? 'Forcing recreation of ticket artifact...' : 'Local artifact not found. Fetching from tracker...');
      }
      const artifact = await this.fetchStageService.fetchArtifact(ticketKey, {
        trackerName, repo: options?.repos?.[0], baseDir: artifactBaseDir,
      });
      if (!options?.silent) this.logger.success(`✔ Ticket saved to: ${artifact.path}`);
      return artifact.content;
    }

    const artifact = this.fetchStageService.loadArtifact(ticketKey, trackerName, artifactBaseDir);
    if (!options?.silent) this.logger.info(`Using local artifact: ${artifact.path}`);
    return artifact.content;
  }

  private async generatePlan(
    content: string, baseDir: string, options: ValidatedPlanOptions
  ): Promise<{ plan: any; figmaLinks: string[]; uiDesignScreenshots: string[] }> {
    const discovery = this.gatherPlanDiscoveryContext(content, baseDir, options);
    const onProgress = options?.silent ? undefined : (line: string) => this.presenter.progress(line);
    this.reportPlanCorrelation(discovery.planCorrelation, options);
    const uiDesignScreenshots = this.resolvePlanScreenshots(baseDir, options);
    const { plan } = await this.planStageService.generatePlan(content, {
      action: options.action, ticketKey: options.ticketKey,
      affectedRepositories: options?.repos ? toRepoBasenames(options.repos) : [path.basename(baseDir)],
      repoDir: baseDir, ...discovery, figmaLinks: options.figmaLinks, onProgress,
      resumeProviderSessionId: options?.sessionId, uiDesignScreenshots,
    });
    const figmaLinks = await this.resolveFigmaLinks(content, options, discovery);
    this.validateAndEnrich(plan, baseDir, options, discovery.conventions.packageManager);
    return { plan, figmaLinks, uiDesignScreenshots };
  }

  private resolvePlanScreenshots(baseDir: string, options: IssuePlanOptions): string[] {
    const identifier = options.ticketKey ?? path.basename(options.customPlan ?? '', '.md');
    const rawScreenshots = options.uiDesignScreenshots;
    return Array.isArray(rawScreenshots) || rawScreenshots
      ? resolveUiDesignScreenshots(Array.isArray(rawScreenshots) ? rawScreenshots : [], baseDir, identifier)
      : [];
  }

  private reportPlanCorrelation(planCorrelation: PlanCorrelationResult, options: IssuePlanOptions): void {
    if (options?.silent) return;
    for (const line of formatPlanCorrelationReport(planCorrelation)) this.presenter.progress(line);
  }

  private async resolveFigmaLinks(
    content: string, options: IssuePlanOptions,
    discovery: ReturnType<typeof this.gatherPlanDiscoveryContext>,
  ): Promise<string[]> {
    if (!this.isFigmaEnabled(options)) return [];
    const figmaResolveOpts = {
      allowPrompt: !options.silent, conventions: discovery.conventions, promptService: this.promptService,
    };
    return resolvePostParseFigmaLinks(content, options.figmaLinks ?? [], figmaResolveOpts);
  }

  private validateAndEnrich(
    plan: any, baseDir: string, options: IssuePlanOptions, packageManager: PackageManager
  ): void {
    const expectedRepos = this.resolveExpectedRepositories(baseDir, options?.repos);
    this.validateGeneratedPlan(plan, baseDir, expectedRepos, detectTestInfra(baseDir), packageManager);
    this.planStageService.enrichPlanWithDirectoryConfigs(plan, baseDir);
  }

  private gatherPlanDiscoveryContext(content: string, baseDir: string, options: IssuePlanOptions) {
    const conventions = detectRepoConventions(baseDir);
    const { priorPlans, planCorrelation } = gatherPlanCorrelation(content, baseDir);
    const contextRepoDirs = (options?.repos ?? []).slice(1).map(r => resolveRepoBasePath(r));
    const crossRepoPatterns = contextRepoDirs.length > 0
      ? detectCrossRepoPatterns(baseDir, contextRepoDirs)
      : undefined;
    const reuseCandidates = detectReuseCandidates(baseDir, content);
    return { conventions, priorPlans, planCorrelation, crossRepoPatterns, reuseCandidates, contextRepoDirs };
  }

  private async savePlan(
    opts: {
      plan: any; planPath: string; format: string; action: ResolutionAction;
      hash: string; sourceName: string; sourceKind: 'ticket' | 'custom';
      artifactDir: string; options?: IssuePlanOptions; trackerName?: string;
      figmaLinks?: string[]; uiDesignScreenshots?: string[];
    }
  ): Promise<void> {
    const { plan, planPath, format, action, hash, sourceName, sourceKind,
      artifactDir, options, trackerName, figmaLinks, uiDesignScreenshots } = opts;
    await this.writePlanFile(plan, planPath, format, figmaLinks, uiDesignScreenshots);
    writePlanArtifactManifest(buildPlanArtifactManifest({
      artifactPath: planPath, action, format: format as OutputFormat, hash, sourceName, sourceKind,
      createdAt: new Date(), trackerName, figmaLinks: figmaLinks?.length ? figmaLinks : undefined,
    }));
    this.deleteSiblingPlanArtifacts(artifactDir, sourceName, sourceKind, action, planPath);
    this.printPlanSummary(planPath, plan, options?.silent);
  }

  private async writePlanFile(
    plan: any, planPath: string, format: string, figmaLinks?: string[], uiDesignScreenshots?: string[]
  ): Promise<void> {
    const planToSerialize = {
      ...plan,
      ...(figmaLinks?.length ? { figmaLinks } : {}),
      ...(uiDesignScreenshots?.length ? { uiDesignScreenshots } : {}),
    };
    await fs.promises.writeFile(planPath, this.serializePlan(planToSerialize, format as OutputFormat), 'utf-8');
  }

  private previewCustomPlanDryRun(
    sourcePath: string, planFilename: string, artifactDir: string,
    action: ResolutionAction, format: string
  ): void {
    const exists = fs.existsSync(sourcePath);
    this.dryRunPreview.showHeader('issue:plan', '--custom (' + action + ')');
    this.dryRunPreview.previewFileRead({
      filePath: sourcePath, exists,
      sizeInKb: exists ? (fs.statSync(sourcePath).size / 1024).toFixed(2) : '0',
    });
    this.previewPlanGeneration(action);
    this.dryRunPreview.previewFileWrite({
      filePath: path.join(artifactDir, planFilename), operation: 'create', sizeEstimate: '2–8 KB',
      format, contentPreview: '{ "action": "' + action + '", "estimatedComplexity": "medium", ... }',
    });
    this.showPlanDryRunSummary(action, planFilename);
  }

  private previewPlanGeneration(action: ResolutionAction): void {
    this.dryRunPreview.previewApiCall({
      method: 'POST', endpoint: this.aiService.getProviderEndpoint('plan'), platform: this.aiService.getProviderDisplayName('plan'),
      description: 'Generate ' + action + ' plan',
      estimatedResponse: '{\n  "action": "' + action + '",'
        + '\n  "steps": ["<step 1>", "..."],\n  "affectedFiles": ["<file>", "..."]\n}',
    });
  }

  private showPlanDryRunSummary(action: ResolutionAction, planFilename: string): void {
    this.dryRunPreview.showSummary({
      apiCallCount: 1, fileCreatedCount: 1, fileModifiedCount: 0, gitOperationCount: 0,
      terminalOutputLines: [
        '✔ Plan saved to: <artifact-dir>/' + planFilename, '',
        '  Action: ' + action, '  Complexity: <medium|high|low>',
      ],
    });
    this.dryRunPreview.showValidationResult();
  }

  private previewTicketPlanDryRun(
    opts: {
      ticketKey: string; trackerName: string; ticketPath: string; planPath: string;
      format: string; action: ResolutionAction; needsFetch: boolean; ticketExists: boolean;
    }
  ): void {
    const { ticketKey, trackerName, ticketPath, planPath, format, action, needsFetch, ticketExists } = opts;
    this.dryRunPreview.showHeader('issue:plan', ticketKey);

    if (needsFetch) {
      this.previewTicketFetch(ticketKey, trackerName, ticketPath, ticketExists);
    }
    if (!needsFetch) {
      this.dryRunPreview.previewFileRead({
        filePath: ticketPath, exists: true, sizeInKb: (fs.statSync(ticketPath).size / 1024).toFixed(2),
      });
    }

    this.previewPlanGeneration(action);
    this.previewPlanFileWrite(planPath, format, action);
    this.showTicketPlanDryRunSummary(needsFetch, ticketPath, planPath, action);
  }

  private previewTicketFetch(
    ticketKey: string, trackerName: string, ticketPath: string, ticketExists: boolean
  ): void {
    this.dryRunPreview.previewApiCall({
      method: 'GET', endpoint: '/' + trackerName + '/issues/' + ticketKey, platform: trackerName,
      description: 'Fetch ticket ' + ticketKey + ' from ' + trackerName,
      estimatedResponse: '200 OK — ticket data returned',
    });
    this.dryRunPreview.previewFileWrite({
      filePath: ticketPath, operation: ticketExists ? 'overwrite' : 'create',
      sizeEstimate: '1–5 KB', format: 'markdown', contentPreview: buildTicketMarkdownPreview(ticketKey),
    });
  }

  private previewPlanFileWrite(planPath: string, format: string, action: ResolutionAction): void {
    const jsonPreview = '{\n  "action": "' + action + '",\n  "estimatedComplexity": "medium",'
      + '\n  "summary": "<summary>",\n  "steps": ["<step 1>", "..."]\n}';
    const mdPreview = '# Implementation Plan\n\n**Action:** ' + action
      + '\n**Complexity:** medium\n\n## Summary\n<summary>\n\n## Steps\n1. <step>';
    this.dryRunPreview.previewFileWrite({
      filePath: planPath, operation: fs.existsSync(planPath) ? 'overwrite' : 'create',
      sizeEstimate: '2–8 KB', format, contentPreview: format === 'json' ? jsonPreview : mdPreview,
    });
  }

  private showTicketPlanDryRunSummary(
    needsFetch: boolean, ticketPath: string, planPath: string, action: ResolutionAction
  ): void {
    this.dryRunPreview.showSummary({
      apiCallCount: needsFetch ? 2 : 1, fileCreatedCount: needsFetch ? 2 : 1,
      fileModifiedCount: 0, gitOperationCount: 0,
      terminalOutputLines: [
        ...(needsFetch ? ['✔ Ticket saved to: ' + ticketPath] : []),
        '✔ Plan saved to: ' + planPath, '', 'Plan Summary:',
        '  Action: ' + action, '  Complexity: <medium|high|low>', '  Steps: <n>', '  Files affected: <n>',
      ],
    });
    this.dryRunPreview.showValidationResult();
  }

  private formatPlanAsMarkdown(plan: any): string {
    const resolveFileLabel = (f: any): string => typeof f === 'string' ? f : f.filePath;
    let md = '# Implementation Plan\n\n'
      + '**Action:** ' + plan.action + '\n'
      + '**Complexity:** ' + plan.estimatedComplexity + '\n\n'
      + '## Summary\n\n' + plan.summary + '\n\n';

    md += this.formatNumberedSection('## Steps', plan.steps);
    md += this.formatBulletSection('## Files Affected', plan.affectedFiles?.map(resolveFileLabel));
    md += this.formatBulletSection('## Files for Context (Read-Only)', plan.affectedFilesContext?.map(resolveFileLabel));
    md += this.formatBulletSection('## Affected Repositories', plan.affectedRepositories);
    md += this.formatVerificationSection(plan.verification);
    md += this.formatBulletSection('## Risks', plan.risks?.map(formatPlanRiskWithEvidence));
    return md;
  }

  private formatNumberedSection(heading: string, steps?: PlanStep[]): string {
    if (!steps?.length) return '';
    const renderItem = (step: PlanStep, i: number): string =>
      (i + 1) + '. ' + step.description
      + (typeof step.intent === 'string' ? '\n   Intent: ' + step.intent.replaceAll(/\s*\n\s*/g, ' ') : '');
    return heading + '\n\n' + steps.map(renderItem).join('\n') + '\n\n';
  }

  private formatBulletSection(heading: string, items?: string[]): string {
    if (!items?.length) return '';
    return heading + '\n\n' + items.map(item => '- ' + item).join('\n') + '\n\n';
  }

  private formatVerificationSection(verification?: z.infer<typeof planVerificationConfigSchema>): string {
    if (!verification?.targeted?.length && !verification?.waivers?.length) return '';
    let md = '## Verification\n\n';
    if (verification.targeted?.length) {
      md += this.formatTargetedChecks(verification.targeted);
    }
    if (verification.waivers?.length) {
      md += '### Waivers\n\n';
      md += verification.waivers.map(w => '- `' + w.id + '` — ' + w.reason).join('\n') + '\n\n';
    }
    return md;
  }

  private formatTargetedChecks(checks: NonNullable<z.infer<typeof planVerificationConfigSchema>['targeted']>): string {
    let md = '### Targeted Checks\n\n';
    for (const check of checks) {
      const parts = [
        '- `' + check.id + '`',
        check.policy ? 'policy: `' + check.policy + '`' : '',
        check.run ? 'run: `' + check.run + '`' : '',
        check.reason ? 'reason: ' + check.reason : '',
      ].filter(Boolean);
      md += parts.join(' | ') + '\n';
    }
    return md + '\n';
  }

  /**
   * Serialize a plan object to the requested output format.
   *
   * @param plan - Parsed plan content
   * @param format - Target output format
   * @returns Serialized plan string
   */
  private serializePlan(plan: any, format: OutputFormat): string {
    switch (format) {
      case 'json':
        return JSON.stringify(plan, null, 2);
      case 'yaml':
        return YAML.stringify(plan);
      default:
        return this.formatPlanAsMarkdown(plan);
    }
  }

  /**
   * Print the plan path (silent) or a formatted summary (verbose).
   *
   * @param planPath - Absolute path to the saved plan artifact
   * @param plan - Parsed plan content
   * @param silent - Whether to suppress decorative output
   */
  private printPlanSummary(planPath: string, plan: any, silent?: boolean): void {
    if (silent) {
      this.presenter.printValue(planPath);
      return;
    }
    this.logger.success(`✔ Plan saved to: ${planPath}`);
    this.logger.info(`\nPlan Summary:`);
    this.logger.info(`  Action: ${plan.action}`);
    this.logger.info(`  Complexity: ${plan.estimatedComplexity}`);
    this.logger.info(`  Steps: ${plan.steps?.length || 0}`);
    this.logger.info(`  Files affected: ${plan.affectedFiles?.length || 0}`);
  }

  /**
   * Remove stale standard plan siblings so a ticket keeps exactly one standard plan.
   *
   * @param trackerDir - Artifact namespace for the active repo/tracker
   * @param sourceName
   * @param sourceKind
   * @param currentAction
   * @param retainedPlanPath - Newly selected standard plan path
   * @returns void
   */
  private deleteSiblingPlanArtifacts(
    trackerDir: string, sourceName: string, sourceKind: 'ticket' | 'custom',
    currentAction: ResolutionAction, retainedPlanPath: string
  ): void {
    const candidates = this.buildSiblingCandidates(trackerDir, sourceName, sourceKind);
    for (const candidate of candidates) {
      if (candidate === retainedPlanPath || !fs.existsSync(candidate)) continue;
      const action = this.extractActionFromPath(candidate);
      if (action === currentAction) continue;
      this.deleteArtifactWithManifest(candidate, trackerDir);
    }
  }

  private buildSiblingCandidates(
    dir: string, sourceName: string, sourceKind: 'ticket' | 'custom'
  ): string[] {
    const actions: ResolutionAction[] = ['feature', 'fix', 'investigate'];
    const extensions: Array<'json' | 'md' | 'yaml' | 'yml'> = ['json', 'md', 'yaml', 'yml'];
    const hash = hashPlanArtifactSources([sourceName]);
    const candidates: string[] = [];
    for (const action of actions) {
      for (const ext of extensions) {
        candidates.push(path.join(dir, buildPlanArtifactFilename({ hash, action, format: ext })));
        const legacyName = sourceKind === 'ticket'
          ? sourceName + '-plan-' + action + '.' + ext
          : sourceName + '-' + action + '.' + ext;
        candidates.push(path.join(dir, legacyName));
      }
    }
    return candidates;
  }

  private extractActionFromPath(filePath: string): string {
    const match = /-(feature|fix|investigate)[-.]/.exec(path.basename(filePath));
    return match?.[1] ?? '';
  }

  private deleteArtifactWithManifest(artifactPath: string, dir: string): void {
    this.logger.warn('Deleting stale plan artifact: ' + artifactPath);
    fs.unlinkSync(artifactPath);
    const manifestPath = path.join(dir, path.basename(artifactPath).replace(/\.[^.]+$/, '') + '.sources.json');
    if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
  }

  /**
   * Resolve the set of repository names that are valid for the current plan.
   *
   * @param baseDir - Repo-aware base directory
   * @param repos - Optional repos argument from the CLI
   * @returns Normalized repository names accepted in plan metadata
   */
  private resolveExpectedRepositories(baseDir: string, repos?: string[]): string[] {
    const normalizedRepos = toRepoBasenames(repos ?? []).filter(Boolean);

    if (normalizedRepos.length > 0) {
      return [...new Set(normalizedRepos)];
    }

    return [path.basename(path.resolve(baseDir))];
  }

  /**
   * Validate generated plan metadata before persisting it to disk.
   * Also normalizes repo-root verification commands so downstream stages see a
   * portable artifact instead of a consumer-specific `cd <repo> && ...` wrapper.
   *
   * @param plan - Generated plan content
   * @param selectedRepoDir - Directory used as the repository root for plan execution
   * @param expectedRepositories - Repository names allowed for this plan
   * @param testInfra
   * @returns Nothing; throws when the plan metadata is incompatible
   */
  private validateGeneratedPlan(
    plan: RepoAwarePlan, selectedRepoDir: string,
    expectedRepositories: string[], testInfra?: TestInfraContext, packageManager?: PackageManager
  ): void {
    const repos = plan.affectedRepositories ?? [];
    const affected = normalizeFileEntries(plan.affectedFiles ?? []);
    const context = normalizeFileEntries(plan.affectedFilesContext ?? []);

    this.validatePlanMetadata(repos, affected, context, expectedRepositories);
    this.verifyFileStatuses(affected, context, selectedRepoDir);
    this.stripUnresolvableEntries(plan, affected, context);
    this.normalizeVerificationCommands(plan, selectedRepoDir);
    this.validateVerificationEcosystems(plan, testInfra);
    this.validateVerificationSemantics(plan, selectedRepoDir);
    this.validatePlanQualityRules(plan, repos, testInfra, packageManager);
    plan.estimatedComplexity = estimatePlanComplexity(plan);
  }

  private validatePlanMetadata(
    repos: string[], affected: any[], context: any[], expected: string[]
  ): void {
    if (repos.includes('repo-name')) throw createPlanValidationError('placeholder repository metadata found in affectedRepositories.');
    if (affected.some(e => e.filePath.startsWith('repo-name/'))) throw createPlanValidationError('placeholder repository metadata found in affectedFiles.');
    if (context.some(e => e.filePath.startsWith('repo-name/'))) throw createPlanValidationError('placeholder repository metadata found in affectedFilesContext.');
    if (expected.length > 0 && repos.length === 0) throw createPlanValidationError(`affectedRepositories must be present and limited to: ${expected.join(', ')}.`);

    const unexpected = repos.filter(r => !expected.includes(r));
    if (unexpected.length > 0) throw createPlanValidationError(`affectedRepositories contains out-of-scope repositories: ${unexpected.join(', ')}.`);

    this.assertRepoPrefixes(affected, repos, 'affectedFiles');
    this.assertRepoPrefixes(context, repos, 'affectedFilesContext');

    const badStatus = context.filter(e => e.status === 'to-create' || e.status === 'to-delete');
    if (badStatus.length > 0) throw createPlanValidationError(`affectedFilesContext entries cannot have status "to-create" or "to-delete" — context files must already exist and stay. Invalid: ${badStatus.map(e => e.filePath).join(', ')}.`);
  }

  private assertRepoPrefixes(entries: any[], repos: string[], label: string): void {
    const invalid = entries.filter(e => {
      const [prefix] = e.filePath.split('/');
      return !prefix || !repos.includes(prefix);
    });
    if (invalid.length > 0) {
      throw createPlanValidationError(`${label} must use explicit repository prefixes from affectedRepositories. Invalid entries: ${invalid.map(e => e.filePath).join(', ')}.`);
    }
  }

  private verifyFileStatuses(affected: any[], context: any[], selectedRepoDir: string): void {
    const repoBaseDir = path.dirname(selectedRepoDir);
    const all = [...affected, ...context];
    for (const entry of all) {
      this.correctFileStatus(entry, repoBaseDir);
    }
    this.warnIfManyUnresolvable(all);
  }

  private correctFileStatus(entry: any, repoBaseDir: string): void {
    const [repoPrefix, ...rest] = entry.filePath.split('/');
    const fullPath = path.join(repoBaseDir, repoPrefix, ...rest);
    const exists = fs.existsSync(fullPath);
    if (exists && entry.status === 'to-create') {
      this.presenter.note('warning', `⚠ ${entry.filePath}: status "to-create" but file already exists — correcting to "found"`);
      entry.status = 'found';
    }
    if (!exists && entry.status === 'to-delete' && this.isTrackedInHead(path.join(repoBaseDir, repoPrefix), rest)) {
      return;
    }
    if (!exists && (entry.status === 'found' || entry.status === 'to-delete')) {
      this.presenter.note('warning', `⚠ ${entry.filePath}: status "${entry.status}" but file does not exist — correcting to "not-found"`);
      entry.status = 'not-found';
    }
  }

  private isTrackedInHead(repoDir: string, pathSegments: string[]): boolean {
    const relativePath = pathSegments.join('/');
    const tracked = readHeadContent(repoDir, relativePath) !== null;
    appendToLogFile(
      'INFO', `issue-plan.file-status.head-lookup repoDir=${repoDir} path=${relativePath} tracked=${tracked}`, 'issue-plan'
    );
    return tracked;
  }

  private warnIfManyUnresolvable(entries: any[]): void {
    const notFound = entries.filter(e => e.status === 'not-found').length;
    if (entries.length > 0 && notFound / entries.length > 0.5) {
      this.presenter.note('warning', `⚠ More than 50% of file entries are unresolvable (${notFound}/${entries.length}) — the plan may contain hallucinated paths.`);
    }
  }

  private stripUnresolvableEntries(plan: RepoAwarePlan, affected: any[], context: any[]): void {
    const cleanAffected = affected.filter(e => e.status !== 'not-found');
    const cleanContext = context.filter(e => e.status !== 'not-found');
    if (cleanAffected.length < affected.length) {
      this.presenter.note('warning', `⚠ Removed ${affected.length - cleanAffected.length} unresolvable path(s) from affectedFiles`);
    }
    if (cleanContext.length < context.length) {
      this.presenter.note('warning', `⚠ Removed ${context.length - cleanContext.length} unresolvable path(s) from affectedFilesContext`);
    }
    plan.affectedFiles = cleanAffected;
    plan.affectedFilesContext = cleanContext;
  }

  private normalizeVerificationCommands(plan: RepoAwarePlan, selectedRepoDir: string): void {
    if (plan.verification?.targeted?.length) {
      plan.verification.targeted = plan.verification.targeted.map(check => ({
        ...check,
        run: typeof check.run === 'string' ? normalizeVerificationRunCommand(check.run, selectedRepoDir) : check.run,
      }));
    }
    plan.phases &&= (plan.phases = plan.phases.map(phase => ({
      ...phase,
      verifyAfter: phase.verifyAfter?.map(command => normalizeVerificationRunCommand(command, selectedRepoDir)),
    })));
  }

  private validateVerificationEcosystems(plan: RepoAwarePlan, testInfra?: TestInfraContext): void {
    if (!plan.verification?.targeted?.length || !testInfra) return;

    const eco = {
      node: testInfra.ecosystems.find((e): e is NodeInfra => e.ecosystem === 'node'),
      terraform: testInfra.ecosystems.some(e => e.ecosystem === 'terraform'),
      python: testInfra.ecosystems.some(e => e.ecosystem === 'python'),
      go: testInfra.ecosystems.some(e => e.ecosystem === 'go'),
    };

    for (const check of plan.verification.targeted) {
      const cmd = typeof check.run === 'string' ? check.run : '';
      if (!cmd) continue;
      if (/^(node -e|sh -c|bash -c|grep |test |npx )/.test(cmd) || cmd.startsWith('!')) continue;
      this.validateSingleVerificationCommand(cmd, check, eco);
    }
  }

  private validateSingleVerificationCommand(
    cmd: string, check: { policy?: string }, eco: { node?: NodeInfra; terraform: boolean; python: boolean; go: boolean }
  ): void {
    const scriptName = extractScriptName(cmd);
    const rules: Array<{ match: boolean; label: string; ecosystem: boolean }> = [
      { match: Boolean(scriptName && eco.node), label: `references script "${scriptName}" which does not exist in package.json`, ecosystem: Boolean(eco.node && scriptName && !eco.node.allScriptNames.includes(scriptName)) },
      { match: /^terraform\s/.test(cmd), label: 'uses terraform but no .tf files were detected in the repository', ecosystem: !eco.terraform },
      { match: /^(pytest|python -m pytest)\s/.test(cmd), label: 'uses pytest but no Python project files were detected in the repository', ecosystem: !eco.python },
      { match: /^go (test|vet)\s/.test(cmd), label: 'uses go but no go.mod was detected in the repository', ecosystem: !eco.go },
      { match: Boolean(scriptName && !eco.node), label: 'references a package manager script but no package.json was detected', ecosystem: true },
    ];

    for (const rule of rules) {
      if (!rule.match || !rule.ecosystem) continue;
      if (check.policy === 'enforced') throw createPlanValidationError(`verification command "${cmd}" ${rule.label}.`);
      this.presenter.note('warning', `⚠ verification command "${cmd}" ${rule.label}`);
      return;
    }
  }

  private validateVerificationSemantics(plan: RepoAwarePlan, selectedRepoDir: string): void {
    const badFailure = plan.verification?.targeted?.find(check => {
      const text = [check.reason, check.id].filter(Boolean).join(' ');
      return describesExpectedFailure(text) && !usesAssertionWrapper(check.run);
    });
    if (badFailure) {
      throw createPlanValidationError(`verification command "${badFailure.run}" must assert expected failure inside the command so it exits 0 on success.`);
    }

    const escaped = plan.verification?.targeted?.find(
      check => typeof check.run === 'string' && escapesSelectedRepo(check.run, selectedRepoDir)
    );
    if (escaped) {
      throw createPlanValidationError(`verification command "${escaped.run}" must not change directories outside the selected repository; commands run from the repo root already.`);
    }
  }

  private validatePlanQualityRules(
    plan: RepoAwarePlan, repos: string[], testInfra?: TestInfraContext, packageManager?: PackageManager
  ): void {
    const violations = validatePlanQuality({
      plan: plan as any, affectedRepositories: repos, testInfra, packageManager,
    });
    if (violations.length === 0) return;

    const formatted = violations.map(v => `[${v.ruleId}] ${v.message}`);
    reportPlanQualityViolations(formatted, 'Plan quality violations');
    const recorded = new Set((plan.risks ?? []).map(risk => risk.description));
    const qualityRisks = formatted
      .map((v): PlanRisk => ({ description: `[plan-quality] ${v}`, severity: 'medium' }))
      .filter(risk => !recorded.has(risk.description));
    plan.risks = [...(plan.risks ?? []), ...qualityRisks];
  }
}
