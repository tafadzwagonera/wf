import { Command, CommandRunner, Option } from 'nest-commander';
import { parseJiraApiMode, setJiraApiModeOverride } from '../integrations/jira/jira-api-mode-override';
import type { JiraApiMode } from '../integrations/jira/jira-api-mode-override';
import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AiService,
  ResolutionPlan,
  buildFindingsPrompt,
  findingsSystemPrompt,
  normalizeFileEntries,
  requireAiResponseContent,
} from '../integrations/ai/ai.service';
import { withDedupedRepos } from '../common/utils/dedupe-repo-dirs';
import { createPackageManagerPrompts, ensurePackageManagerAvailable } from '../common/utils/ensure-package-manager-available';
import { ensureWfHome } from '../common/utils/ensure-wf-home';
import { LoggerService } from '../common/logger/logger.service';
import { DryRunPreviewService } from '../common/preview/dry-run-preview.service';
import { isAiProviderErrorLike, ValidationError, ExecutionError, FileSystemError } from '../common/utils/errors';
import { parsePositiveIntegerFlag } from '../commands/parse-positive-integer-flag';
import { assertUsableBranchNamePattern } from '../integrations/git/branch-name';
import { executeAsyncWithCatch } from '../common/utils/execute-with-catch';
import {
  buildSyntheticTicketArtifact,
  parsePlanArtifact,
  buildPlanArtifactResolutionNotice,
  supportedPlanExtensions,
} from '../common/utils/plan-artifact';
import { assertReposResolvable, isRepoResolvable, resolveRepoBasePath, scaffoldNewRepo } from '../agents/utils';
import { resolveArtifactDir, resolveCustomArtifactDir } from '../common/utils/wf-paths';
import { getLoadedWfConfig, initializeWfConfig } from '../config/wf-config-loader';
import { parseReposOption } from '../commands/utils/repos-option';
import type { ResolutionAction, TicketArtifact, PlanArtifact, ModelRouting } from '../agents/interfaces';

import { AgentOrchestrator } from '../agents/agent-orchestrator.service';
import {
  assertImplementationAccepted, warnIfImplementationIncomplete,
} from '../agents/implementation-completion/completion-guard';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { COMMAND_DOCS } from '../common/docs/command-docs.registry';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { colors } from '../common/presentation/theme';
import {
  deriveCustomSourceName, ensureCustomPlanArtifactManifest, findPlanArtifactReference,
  type PlanArtifactReference,
} from '../common/utils/plan-artifact';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { PromptService } from '../common/presentation/prompt.service';

const validModelRouting: ModelRouting[] = ['auto', 'default', 'mechanical'];
const wfConfigExtensions = ['.ts', '.mts', '.js', '.mjs', '.json', '.yaml', '.yml'];

const loadPlanFile = (filePath: string): ResolutionPlan => {
  if (!fs.existsSync(filePath)) {
    throw new FileSystemError(`Plan file not found: ${filePath}`);
  }
  try {
    return parsePlanArtifact(fs.readFileSync(filePath, 'utf-8'), filePath);
  } catch (error) {
    throw new ExecutionError(error instanceof Error ? error.message : `Plan file is not valid: ${filePath}`);
  }
};

interface IssueImplementOptions {
  jiraApiMode?: JiraApiMode;
  branch?: boolean;
  branchNamePattern?: string;
  concurrency?: number;
  dryRun?: boolean;
  figma?: boolean;
  modelRouting?: string;
  noBranch?: boolean;
  repos?: string[];
  silent?: boolean;
  ticketKey?: string;
  tracker?: string;
  sessionId?: string;
  skipInstall?: boolean;
}

@Injectable()
@Command({
  name: 'issue:implement',
  description:
    'Carry out an implementation plan from a ticket-backed, hashed, or custom plan artifact. '
    + 'Delegates the generate-and-verify loop to the configured backend (Anthropic Agent SDK, OpenAI Agents SDK, or Claude CLI headless mode) based on stages.implement.provider and stages.implement.backend. '
    + 'In auto model-routing mode, optional stages.implement.modelRoutingThresholds can send medium/high-complexity plans to the mechanical model when targeted writes or plan steps exceed configured limits; targeted writes are concrete affectedFiles entries, not affectedFilesContext entries. Use --model-routing default or --model-routing mechanical to override automatic selection. '
    + 'Progress events are streamed to the terminal so you can follow task and tool activity while edits are being generated. All backends emit stable task and tool progress lines plus explicit file mutation logs and verification logs so terminal output stays human-readable while the agent works. '
    + 'Verification commands are expected to be repo-root-relative; stale plan artifacts that still embed redundant repo-selection `cd` prefixes are normalized, while cross-repo directory jumps are treated as setup errors. A verification step may set earlyExitPattern to a valid regex; when stdout or stderr matches it, wf records the check as passed and terminates the command process group, while steps without it run to normal completion. '
    + 'In backend: cli runs, consecutive verification steps that share a group value run together, two at a time, when CPU load is low; steps without a group run alone, in order. '
    + 'Set stages.implement.provider and stages.implement.backend in wf.config to select the backend. Use backend: agent with provider anthropic or openai for the Agent SDK path, or backend: cli with provider anthropic or openai for the CLI headless mode (Claude CLI or Codex CLI respectively). Set stages.implement.wallClockMs to override the wall-clock subprocess timeout (default: 15 minutes) and stages.implement.inactivityMs to override the per-message inactivity timeout (default: 2 minutes). For the Codex CLI backend, only command execution, file changes, and tool calls reset the inactivity timer — plain agent-text messages do not, and ten consecutive text-only messages abort the run early as a stall regardless of either timeout. Set stages.implement.stallThresholdForVerificationFix to override how many consecutive no-write or non-improving verification fix passes the Claude CLI and Codex CLI backends attempt before stopping (default: 2). These backends also stop when the code is unchanged for two rounds. The Claude CLI, Anthropic Agent SDK, and OpenAI Agents SDK backends also end the continuation loop after 2 consecutive passes that write no files, touch nothing git-visible, and declare nothing; an agent that finds a planned file already satisfies the plan can emit a `NO-CHANGE: <path>` line in its pass summary, which removes that file from the unvisited set and is listed as agent-declared in the file summary (declarations are ignored for unplanned, glob, or actually edited files). Declarations tolerate bold, quotes, backticks, a trailing period, and any keyword casing, but a comma-separated list or a missing colon is ignored; repeating an already accepted declaration does not count as progress. Plan-step verification fix prompts also tell the agent to answer a step whose target is already absent with a single-line proof plus `NO-CHANGE: <path>` instead of re-reading files. The Anthropic backend explicitly loads ~/.claude/CLAUDE.md and the repository-root CLAUDE.md, warning when either file is missing. The OpenAI backend loads ~/.openai/AGENTS.md and the repository-root AGENTS.md with the same warning behavior and only exposes an exact-match verify_command tool for whitelisted verification commands. When running from source, use `yarn start issue:implement ...` for the implementation stage and `yarn start issue:commit --conventional` to stage the final conventional commit once the work is accepted. '
    + 'Unsupported providers (google, deepseek) fail fast with a clear error listing supported providers. backend: standard is rejected at runtime because the implement stage requires an agent-capable backend. '
    + 'Blank AI findings responses fail fast with provider-aware diagnostics instead of generic parse errors. '
    + 'Repo conventions are detected up front and threaded into every backend prompt, including continuation passes, so formatter and structural ESLint constraints survive context compaction. '
    + 'Plan complexity is computed deterministically from plan size (targeted writes, steps, phases, new repositories) combined with the highest risk-adjusted risk tier; the model does not estimate it. '
    + 'A complexity-gated commit policy controls whether the backend may self-commit: low- and medium-complexity plans permit the agent to commit with plain git commit, and the git wrapper rejects messages with trailers such as Co-Authored-By; high plans block commits and rewind any self-made commits via git reset --soft, re-staging the content so issue:commit handles the final message. Enforcement always runs even if the backend throws, and any git safety-check failure (shallow repo, detached HEAD, missing upstream) is logged and treated as a skip rather than an error. '
    + 'Rename and removal work is verified against the needle: every backend is told to search it case-insensitively across the whole repository (docs, specs, config, env files and CI included) until zero matches remain, and the OpenAI search tool skips binary files, node_modules, dist and .git. Plan entries with status `to-delete` are orphaned files the agent should delete; the Anthropic Agent SDK backend provides a path-guarded DeleteFile tool, and a deleted file counts as done in the continuation loop. '
    + 'Run issue:fetch then issue:plan before calling this command for ticket-backed workflows. '
    + 'When a hashed plan artifact is provided, the action is inferred from the filename/manifest and `--action` becomes optional, but any supplied action is still validated against the resolved artifact. '
    + 'Before implementation, the command runs an interactive branch creation workflow: prompts to create a new branch or stay on the current one, then only checks the working tree for uncommitted changes when a pull is needed. '
    + 'When staying on the current branch, the user is asked whether to pull; stashing is only triggered if a pull is accepted. When creating a new branch, uncommitted changes are stashed before pulling the source branch (dev or main). '
    + 'After each pull, runs a dependency install via the detected package manager (bun, pnpm, yarn, or npm); use --skip-install to suppress. The install is skipped automatically, with no warning, when the repo has no package.json (e.g. Terraform-only repos). Failures are surfaced as warnings and never abort the command. '
    + 'Generated branch names exceeding 100 characters are automatically truncated at the nearest word boundary. '
    + 'Use --silent to auto-stash without prompting; branch selection and naming still prompt when a TTY is available. Use --no-branch to skip branch creation and work directly on the current branch. Use --branch-name-pattern to override the enforced branch name validation regex from git.branchNamePattern config. '
    + 'Branch names are validated when the branch is created, against git ref conventions and the resolved naming pattern (--branch-name-pattern, else git.branchNamePattern, else built-in patterns). Names entered at the branch prompt are trimmed, a pasted `git checkout -b`/`git switch -c` prefix is stripped, and input is validated inline with the specific rejection reason. When branch creation still rejects a name, interactive runs log the reason to the agent log and reopen the branch-name prompt instead of aborting; non-interactive runs fail fast. An invalid --branch-name-pattern regex is rejected before any work starts, and an invalid git.branchNamePattern regex fails config validation at startup. '
    + 'When running against multiple repos, repos absent from the plan\'s affectedRepositories and newRepositories are skipped with a log message. When a plan declares newRepositories, those repos are scaffolded as sibling directories and prepended to the execution order so they run before existing repos. '
    + 'When stages.implement.styleCheck.enabled is true (it is off by default), after every verification.policy.json step passes, the Claude CLI and Codex CLI backends run a generic ESLint style check on the lines changed in changed source files (a finding is kept when the line where ESLint reports it was added, and a function-length finding is also kept when the added lines took a short function over the limit, and editing inside a function that was already too long raises nothing) and send findings back to the agent as a failed step, and a fix round that lowers the failure count of its set of failing outcomes below the lowest count that set had earlier in the run, or that reaches a set of failing outcomes not seen before, is not treated as stalled, while going back to a set at the same or a higher count is a stalled round, so alternating between a policy failure and style findings stops after stages.implement.stallThresholdForVerificationFix stalled rounds (default 2), and the old function length is read from the line count of the rule itself with added blank and comment lines left out; set stages.implement.styleCheck.enabled to true to turn it on and stages.implement.styleCheck.maxFunctionLines to change the 40-line function limit. The Anthropic and OpenAI agent backends do not run it. '
    + 'Plan-step verification runs by default; set stages.implement.planStepVerification.enabled to false to turn it off, and it skips itself with a log line when there are no changes, no assessed steps, a new repo, or a low-complexity plan. When it runs, a post-implementation AI auditor re-reads the diff and scores each plan step as done, partially-done, not-done, not-applicable, or unverifiable. Terminal done, not-applicable, and unverifiable verdicts are sticky and never reassessed; only pending steps receive another fidelity pre-pass and fix round. A finding that survives one targeted fix round is suppressed with a WARN log and summary count. Each assessor prompt renders its example response from the real [Plan step N] indices being assessed and tells the model never to renumber from 0; a reply with an index outside the assessed set, or none of the expected indices, fails the attempt (logged as `step-verify.assess.attempt-failed`) and is retried once instead of being filled in as not-done, while a single omitted index still falls back to not-done. stages.implement.planStepVerification.stallWindow (default: 3) uses the pending-count window to stop a remaining pending set that no longer shrinks. The loop also stops when two assessed rounds in a row report identical findings (a failed audit round is not counted), and each audit round after a fix round sees the implementer\'s final reply from that round. stages.implement.planStepVerification.mode selects the assessor strategy; when omitted, wf routes automatically: high-complexity plans use pull, low-complexity plans use push, and medium-complexity plans use push when the measured diff fits the push evidence budget and pull when it exceeds it; the choice and its reason are logged as step-verify.mode=<mode> (<reason>), and auto routing falls back to push when the assessor provider is not anthropic or openai. An explicit push or pull always wins. push collects git diff evidence and, when verification commands ran during implementation, injects a ## Command execution evidence section listing their outcomes, the commit policy, staged files, and commit count — allowing command-execution plan steps to be assessed as done or not-done rather than unverifiable; pull spawns an agent with live repository access via chatTurn so the assessor can read files directly, is given a host-built ## Mandatory inspection checklist of every changed and untracked file plus the ## Command execution evidence section, and must list the files it inspected in inspectedPaths; a done or not-applicable step that names a checklist file missing from inspectedPaths is downgraded to unverifiable (step-verify.pull.coverage-gap), and an empty inspectedPaths for a non-empty checklist fails the attempt. A pull provider outside anthropic or openai is a configuration error and stops the implement workflow. When the step assessor cannot finish (an exhausted assessment), the implement workflow continues unverified with a terminal warning and a step-verify.unexpected WARN log and keeps the session and pass count of any fix rounds that ran. When auto routing chose pull and the pull assessor times out, wf retries once in push mode and logs step-verify.mode.fallback. stages.implement.planStepVerification.provider and .model override the provider and model used by the assessor; provider must be anthropic or openai when mode is pull. When only .model is set without .provider, the implement stage provider is used. stages.implement.planStepVerification.backend overrides the AI backend used by both the step assessor and the spec-fidelity pre-pass; valid values are agent, cli, and standard. When set alongside provider and model, the named backend is used instead of the default implement-stage backend; omit to inherit it. Push mode sizes its diff evidence from the measured changeset instead of fixed per-file caps: evidence up to 60k characters is sent whole, and up to 240k characters (including the changed-files list) is still sent whole in one call. Larger changesets are assessed in phases, one call per group of steps, each with the full changed-files list and uncut diffs of the files its steps name (logged as step-verify.assess.phased). A file counts as named by a step only when its whole repo-relative path appears in the step text (an optional leading ./ is accepted), so a step naming src/a.tsx no longer pulls in src/a.ts; this applies to phased grouping, evidence prioritisation, the spec-fidelity diff budget, and the pull-mode coverage-gap check. Only a group that still cannot fit is cut to head and tail slices with an Evidence completeness section, a gap-aware unverifiable rule, and WARN logs (step-verify.evidence.over-ceiling, step-verify.diff.truncated, step-verify.diff.omitted, step-verify.unverifiable.evidence-gap); the spec-fidelity pre-pass applies the same allocation to its diff with a 120k ceiling and logs step-fidelity.diff.truncated. step-verify.evidence.budget is always logged. Codex CLI uses codex exec --output-schema with a temporary schema file. Assessed and complete events include done, not-applicable, partially-done, and not-done counts plus unverifiable counts. The fallback is logged once as `ai.model.fallback`. '
    + 'Before each verification round, a spec-fidelity pre-pass detects literal claim deviations — regex patterns, required parameters, exact threshold values, and string literals — against the diff, using one AI call per assessed step, up to planStepVerification.concurrency (default 2) in parallel (override with --concurrency). The fidelity pre-pass uses the same planStepVerification.provider, .model, and .backend overrides as the step assessor; an unset provider falls back to the implement provider only when `.model` is set, and an unset backend follows the nested-block rule: the implement backend, or for a different provider its `ai[].backend`, else the stage default; set `backend: \'standard\'` to call the provider API directly. Steps with confirmed concrete mismatches receive a [SPEC FIDELITY ERRORS] annotation that causes the step assessor to score them partially-done and enter a fix round even when the code looks superficially complete. Warning-severity findings (diff is silent on a claim) are surfaced but do not trigger a fix round. When a plan step carries an `intent`, the pre-pass adds it to the prompt for that step, and a literal that differs from the diff is downgraded to a warning when the diff still satisfies the stated intent (only intents checkable from the diff count); per-repo step filtering keeps each intent with its step because the intent lives on the step object, and steps without an `intent` behave as before. an agent that cannot or should not implement a step as written can add a final-message line `PLAN-PROBLEM: <step number from the Plan steps list> | <reason> | <what you did instead>` (exactly three non-empty parts; bold, bullet, backticks, `Step N` and any casing are tolerated; out-of-range steps and malformed lines are ignored with a WARN log; the first report per step wins; text is capped at 500 characters and 20 reports per run). Reports are accepted on every backend (Codex reads only its final message), printed as `Plan problem reported for step N`, saved as run.planProblems in the newest implement-verification run file, shown to the spec-fidelity auditor and to the fix-round prompts, and listed in the review context; under `wf issue` with a saved session, plan problems and blocking spec-fidelity deviations are also stored per repo in the `records` of the implement stage in the session file (deduplicated, at most 20 per repo, 500 characters each) and passed to the review stage as a labelled data block in its prior-stage context; the auditor still judges whether the alternative is sound. Only the spec-fidelity pre-pass reads intents; the step assessor sees step text alone. The pre-pass is skipped when the diff is empty and never throws; an internal error is logged as step-fidelity.refresh-failed and the steps fall back to their plain text, so the verification loop is unaffected. Ordinary review-stage chat requests remain unstructured unless they explicitly provide a response schema, so they do not inherit the review schema accidentally. '
    + 'Runs a Figma implementation pass when stages.implement.figma is true or --figma is passed; Figma frame links stored in the plan manifest by issue:plan are re-read at implement time to fetch design context via the Figma REST API, injecting frame name, dimensions, and screenshot URL into the backend prompt so the implementer can reconcile generated code against spacing, colour, and component-structure constraints before committing. The manifest is resolved directly from the ticket artifact path so the correct links are always loaded without a branch-name search. Figma frame URLs that lack a `?node-id=` query parameter are skipped with a WARN rather than generating a malformed API call. If all frame fetches fail despite valid links being present, a WARN is written to the on-disk agent log to distinguish network or token failures from the links-absent case.'
    + ' When the plan artifact lists uiDesignScreenshots (set by issue:plan --ui-design-screenshots), the Anthropic agent backend adds their paths to the task brief and grants the sandbox read access to each parent directory (logged), and the Claude CLI backend passes each parent directory with --add-dir and repeats a one-line reminder on continuation passes; the OpenAI agent backend cannot show images and logs a warning. The design conformance check is off by default; it runs when stages.implement.designConformance.enabled is true, or automatically when wf issue is started with --ui-design-screenshots, which switches the check on even when enabled is false and merges it with the rest of stages.implement.designConformance (maxScreenshots, provider, model, backend). Without the flag the config alone decides: enabled true runs the check and enabled false or unset does not. The flag only requests the check; the screenshots still come from the plan artifact, so a run started past the plan stage against a plan stored without them reports that the check was skipped. It adds an advisory check after verification: one sequential AI call per screenshot (capped by designConformance.maxScreenshots) compares the implement diff against that image, and any deviations are printed under Design conformance (advisory), logged as design-check, and saved as run.designConformance in the newest implement-verification run file. The check never fails the run. Its target follows the same override rules as planStepVerification: designConformance.provider, .model and .backend override the implement stage target, and each one that is unset falls back to stages.implement (.model alone uses the implement stage provider; .provider requires .model). The backend selects how the call runs. standard sends the screenshot as an inline image through the provider API (anthropic or openai). cli runs the Claude CLI (anthropic) or Codex CLI (openai) with the screenshot path in the prompt, and agent runs the Anthropic Agent SDK with the screenshot directory readable; the OpenAI agent backend cannot read images, so it is skipped with a warning, as is any provider other than anthropic or openai. When the check reports deviations it starts fix rounds that resume the implement session with the still-pending deviations (matched by screenshot and area) and re-checks, stopping when none remain or the pending count stops shrinking over designConformance.stallWindow rounds (default: 3; 1 runs the check without any fix round). designConformance accepts only enabled, maxScreenshots, stallWindow, provider, model, and backend.',
  arguments: '[plan-token]',
})
export class IssueImplementCommand extends CommandRunner {
  constructor(
    private readonly aiService: AiService,
    private readonly configService: ConfigService,
    private readonly logger: LoggerService,
    private readonly dryRunPreview: DryRunPreviewService,
    private readonly orchestrator: AgentOrchestrator,
    private readonly promptService: PromptService,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter()
  ) {
    super();
  }

  @Option({
    flags: '--concurrency <n>',
    description: 'Override stages.implement.planStepVerification.concurrency (max parallel spec-fidelity AI calls, default 2) for this run',
  })
  parseConcurrency(val: string): number {
    return parsePositiveIntegerFlag('--concurrency', val);
  }

  @Option({
    flags: '--branch-name-pattern <pattern>',
    description: 'Override the enforced branch name validation regex from git.branchNamePattern config; must compile as a valid regex',
  })
  parseBranchNamePattern(val: string): string {
    return val;
  }

  @Option({
    flags: '--dry-run',
    description: 'Preview branch, file, and investigation work without making changes',
  })
  parseDryRun(): boolean {
    return true;
  }

  @Option({
    flags: '--figma',
    description: 'Force the Figma implementation pass on, fetching design context via the Figma REST API when Figma links are present in the plan manifest. Requires `figma.token` in `wf.config`.',
  })
  parseFigma(): boolean {
    return true;
  }

  @Option({
    flags: '--model-routing <mode>',
    description:
      'Model selection strategy: auto (complexity, targeted-write, step-count, and pattern routing), default (force default model), mechanical (force cheaper model). Defaults to auto.',
  })
  parseModelRouting(val: string): string {
    if (!validModelRouting.includes(val as ModelRouting)) {
      throw new ValidationError(
        `Invalid --model-routing value: ${val}. Must be one of: ${validModelRouting.join(', ')}`
      );
    }
    return val;
  }

  @Option({
    flags: '--no-branch',
    description: 'Suppress branch creation; work directly on the current branch',
  })
  parseNoBranch(): boolean {
    return false;
  }

  @Option({
    flags: '-r, --repos <repos...>',
    description:
      'Space-separated repositories; the first repository reference anchors artifact lookup and is an execution context. The remaining repository references are execution contexts for a multi-repository issue. Implementation runs per-repo with cross-repo read context from all other repos. Names resolve from cwd, a sibling directory, then $WF_REPOS_DIR (default: $HOME/Apps, Projects, apps, projects). Optional inside a repos dir where cwd is the anchor, otherwise the first repo is the anchor and is confirmed. Every repository must resolve locally or the command exits with an error.',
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
    description: 'Auto-stash without prompting; branch selection and naming still prompt when a TTY is available',
  })
  parseSilent(): boolean {
    return true;
  }

  @Option({
    flags: '--skip-install',
    description: 'Skip automatic dependency install after branch pull',
  })
  parseSkipInstall(): boolean {
    return true;
  }

  @Option({
    flags: '-k, --ticket-key <key>',
    description: 'Ticket key to implement (e.g. PROJ-2971)',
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
    flags: '--jira-api-mode <legacy|scoped>',
    description: 'Override Jira API mode for this run',
  })
  parseJiraApiMode(value: string): JiraApiMode {
    return parseJiraApiMode(value);
  }

  async run([identifier]: string[], options?: IssueImplementOptions): Promise<void> {
    setJiraApiModeOverride(options?.jiraApiMode);
    if (!options?.silent) this.presenter.commandHeader(COMMAND_DOCS['issue:implement']);
    await executeAsyncWithCatch({ fn: async () => {
      await ensureWfHome(this.promptService);
      if (options?.branch === false) options.noBranch = true;
      const runOptions = withDedupedRepos(options);
      this.validateImplementInputs(identifier, runOptions);

      const ctx = this.resolveImplementContext(identifier, runOptions);
      if (!runOptions?.dryRun) await this.ensurePackageManager(ctx.baseDir, runOptions?.silent);

      if (ctx.resolvedPlanReference?.sourceKind === 'custom' && ctx.plan) {
        return this.executeCustomPlanMode(ctx, identifier, runOptions);
      }

      await this.executeTicketMode(ctx, runOptions);
    } });
  }

  private async ensurePackageManager(repoDir: string, silent?: boolean): Promise<void> {
    await ensurePackageManagerAvailable({
      repoDir, silent, prompts: createPackageManagerPrompts(this.promptService), presenter: this.presenter,
    });
  }

  private resolveImplementContext(identifier: string, options?: IssueImplementOptions) {
    const trackerName = options?.tracker || getLoadedWfConfig().tracker;
    assertReposResolvable(options?.repos ?? []);
    const baseDir = resolveRepoBasePath(options?.repos?.[0]);
    const trackerDir = resolveArtifactDir(baseDir, trackerName);
    const customArtifactDir = resolveCustomArtifactDir(baseDir);
    const repos: (string | undefined)[] = options?.repos?.length ? options.repos : [undefined];
    const ticketKey = options?.ticketKey;

    let resolvedPlanReference: PlanArtifactReference | null = null;
    let plan: ResolutionPlan | undefined;

    if (!ticketKey) {
      resolvedPlanReference = this.resolveAndLoadPlanReference(identifier, trackerDir, customArtifactDir, baseDir);
      plan = loadPlanFile(resolvedPlanReference.artifactPath);
    }

    return { trackerName, baseDir, trackerDir, customArtifactDir, repos, ticketKey, resolvedPlanReference, plan };
  }

  private resolveAndLoadPlanReference(
    identifier: string, trackerDir: string, customArtifactDir: string, baseDir: string
  ): PlanArtifactReference {
    const ref = this.resolvePlanArtifactReferenceAcrossDirs(identifier, trackerDir, customArtifactDir, baseDir);
    if (!ref) {
      throw new FileSystemError(
        `Plan artifact not found for ${identifier}. Run wf issue:plan first or provide a supported plan filename.`
      );
    }
    this.printPlanResolutionNotice(ref);
    return ref;
  }

  private printPlanResolutionNotice(ref: PlanArtifactReference): void {
    const notice = buildPlanArtifactResolutionNotice({
      artifactPath: ref.artifactPath, action: ref.action, isLegacy: ref.isLegacy,
      ticketKey: ref.ticketKey, customArtifactName: ref.customArtifactName, sourceName: ref.sourceName,
    });
    if (notice) this.presenter.note('warning', `⚠  ${notice}`, 0);
  }

  private async executeCustomPlanMode(
    ctx: ReturnType<IssueImplementCommand['resolveImplementContext']>,
    identifier: string, options?: IssueImplementOptions
  ): Promise<void> {
    const ref = ctx.resolvedPlanReference;
    const plan = ctx.plan;
    if (!ref || !plan) {
      throw new ValidationError('Custom plan context is incomplete. Re-run issue:implement with a resolved plan artifact.');
    }
    if (options?.dryRun) return this.previewCustomPlanDryRun(identifier, ref, plan, options);
    this.ensureHandNamedPlanManifest(ref, plan.action, ctx.customArtifactDir);
    if (plan.action === 'investigate') return this.executeInvestigation(plan, ref.artifactPath);

    const syntheticTicket = buildSyntheticTicketArtifact(ref.artifactPath, plan);
    const slug = syntheticTicket.ticketKey;
    this.presenter.note('warning', `⚠ Created synthetic execution context for custom plan ${path.basename(ref.artifactPath)}. Branch naming will use artifact stem "${slug}".`, 0);
    const artifact: PlanArtifact = { plan, action: plan.action, path: ref.artifactPath };
    await this.expandReposFromPlan(ctx, artifact, options?.silent);
    await this.runImplementerLoop(syntheticTicket, artifact, ctx, options, slug);
  }

  private ensureHandNamedPlanManifest(
    ref: PlanArtifactReference, action: ResolutionAction, customArtifactDir: string
  ): void {
    const isInCustomDir = path.resolve(path.dirname(ref.artifactPath)) === path.resolve(customArtifactDir);
    if (!ref.isLegacy || ref.sourceKind !== 'custom' || !isInCustomDir) return;
    try {
      ensureCustomPlanArtifactManifest({ artifactPath: ref.artifactPath, action });
    } catch (error) {
      const message = `Could not write manifest for custom plan ${ref.artifactPath}: ${(error as Error).message}`;
      appendToLogFile('WARN', message, 'issue-implement');
      this.presenter.note('warning', `⚠ ${message}`, 0);
    }
  }

  private resolveTicketKey(ctx: ReturnType<IssueImplementCommand['resolveImplementContext']>): string {
    const key = ctx.ticketKey ?? ctx.resolvedPlanReference?.ticketKey;
    if (!key) throw new ValidationError('Unable to resolve a ticket key for implementation.');
    return key;
  }

  private async executeTicketMode(
    ctx: ReturnType<IssueImplementCommand['resolveImplementContext']>,
    options?: IssueImplementOptions
  ): Promise<void> {
    const resolvedTicketKey = this.resolveTicketKey(ctx);
    const ticketPath = path.join(ctx.trackerDir, resolvedTicketKey + '.md');
    this.assertTicketExists(ticketPath, ctx.ticketKey, options);

    const ref = this.resolveTicketPlanReference(ctx, resolvedTicketKey, options);
    const plan = ctx.plan ?? loadPlanFile(ref.artifactPath);

    if (options?.dryRun) {
      return this.previewTicketDryRun(resolvedTicketKey, ticketPath, ref.artifactPath, plan.action);
    }

    this.logger.info('Implementing ticket ' + resolvedTicketKey + '...');
    const [ticketArtifact, planArtifact] = await this.buildTicketArtifacts(
      resolvedTicketKey, ticketPath, plan, ref.artifactPath
    );
    await this.expandReposFromPlan(ctx, planArtifact, options?.silent);
    await this.runImplementerLoop(ticketArtifact, planArtifact, ctx, options);
  }

  private async buildTicketArtifacts(
    ticketKey: string, ticketPath: string, plan: ResolutionPlan, artifactPath: string
  ): Promise<[TicketArtifact, PlanArtifact]> {
    const ticketContent = await fs.promises.readFile(ticketPath, 'utf-8');
    return [
      { ticketKey, content: ticketContent, path: ticketPath },
      { plan, action: plan.action, path: artifactPath },
    ];
  }

  private resolveTicketPlanReference(
    ctx: ReturnType<IssueImplementCommand['resolveImplementContext']>,
    ticketKey: string, options?: IssueImplementOptions
  ): PlanArtifactReference {
    if (ctx.resolvedPlanReference) return ctx.resolvedPlanReference;

    const ref = this.resolvePlanArtifactReferenceAcrossDirs(
      ticketKey, ctx.trackerDir, ctx.customArtifactDir, ctx.baseDir
    );
    if (!ref) {
      const reposFlag = options?.repos?.length ? ' --repos ' + options.repos.join(' ') : '';
      throw new FileSystemError(
        'No plan artifact found for ' + ticketKey + '.\n'
        + 'Run:   wf issue:plan -k ' + ticketKey + ' --action <feature|fix|investigate>' + reposFlag + '\n'
        + 'Then:  wf issue:implement -k ' + ticketKey + reposFlag
      );
    }
    this.printPlanResolutionNotice(ref);
    return ref;
  }

  private assertTicketExists(ticketPath: string, ticketKey?: string, options?: IssueImplementOptions): void {
    if (fs.existsSync(ticketPath)) return;
    const reposFlag = options?.repos?.length ? ` --repos ${options.repos.join(' ')}` : '';
    throw new FileSystemError(`Ticket artifact not found: ${ticketPath}\nRun:   wf issue:fetch ${ticketKey}${reposFlag}`);
  }

  private async runImplementerLoop(
    ticketArtifact: TicketArtifact, planArtifact: PlanArtifact,
    ctx: ReturnType<IssueImplementCommand['resolveImplementContext']>,
    options?: IssueImplementOptions, customBranchSlug?: string
  ): Promise<void> {
    const activeRepos = this.filterActiveRepos(ctx.repos, planArtifact);
    const isMultiRepo = activeRepos.length > 1;
    if (isMultiRepo && !options?.silent) {
      this.presenter.blank();
      this.presenter.heading('Implementation', '🔧');
      this.presenter.separator();
    }
    for (const repo of activeRepos) {
      await initializeWfConfig(resolveRepoBasePath(repo));
      const shouldExit = await this.executeRepoImplementation(
        repo, ticketArtifact, planArtifact, ctx, options, isMultiRepo, customBranchSlug
      );
      if (shouldExit) return;
    }
  }

  private async executeRepoImplementation(
    repo: string | undefined, ticketArtifact: TicketArtifact, planArtifact: PlanArtifact,
    ctx: ReturnType<IssueImplementCommand['resolveImplementContext']>, options?: IssueImplementOptions,
    isMultiRepo?: boolean, customBranchSlug?: string
  ): Promise<boolean> {
    if (isMultiRepo && !options?.silent) this.presenter.heading(`\n  ── ${repo ?? 'current directory'} ──`);
    const implementOpts = this.buildImplementOpts(repo, ctx, options, isMultiRepo, customBranchSlug, planArtifact);
    const result = await this.orchestrator.implementer.execute(ticketArtifact, planArtifact, implementOpts);
    assertImplementationAccepted({
      result, repository: repo, plan: planArtifact.plan, artifactPath: planArtifact.path,
    });
    for (const warning of warnIfImplementationIncomplete(result)) this.presenter.note('warning', `⚠ ${warning}`, 0);
    if (result?.type === 'investigation') {
      this.presenter.printValue(
        colors.bold(colors.green('\n✔ Investigation workflow complete — no further stages will run')),
      );
      return true;
    }
    return false;
  }

  /**
   * Filters the repo list to only those present in the plan's affectedRepositories or newRepositories.
   * If both arrays are empty, all repos are returned unchanged.
   * undefined entries (cwd mode) are always kept.
   * Falls back to the full list if filtering would remove all repos.
   * @param repos - The list of repo names (or undefined for cwd mode).
   * @param planArtifact - The plan artifact containing affectedRepositories and newRepositories.
   * @returns The filtered (or original) repo list.
   */
  private filterActiveRepos(repos: (string | undefined)[], planArtifact: PlanArtifact): (string | undefined)[] {
    const affected = new Set([
      ...(planArtifact.plan.affectedRepositories ?? []),
      ...(planArtifact.plan.newRepositories ?? []),
    ]);
    if (affected.size === 0) return repos;

    const isAffected = (repo: string): boolean =>
      affected.has(repo) || affected.has(path.basename(resolveRepoBasePath(repo)));
    const active = repos.filter(repo => !repo || isAffected(repo));
    if (active.length < repos.length) {
      const skipped = repos.filter(repo => repo && !isAffected(repo));
      for (const repo of skipped) {
        this.presenter.progress(`  Skipping ${repo} — not in plan's affected or new repositories`);
      }
    }
    return active.length > 0 ? active : repos;
  }

  private buildImplementOpts(
    repo: string | undefined,
    ctx: ReturnType<IssueImplementCommand['resolveImplementContext']>,
    options?: IssueImplementOptions, isMultiRepo = false, customBranchSlug?: string,
    planArtifact?: PlanArtifact
  ) {
    return {
      trackerName: ctx.trackerName, repoDir: resolveRepoBasePath(repo),
      additionalRepoDirs: (options?.repos ?? []).filter(r => r !== repo).map(r => resolveRepoBasePath(r)),
      suppressHeader: isMultiRepo, allowMultiRepoScope: isMultiRepo, customBranchSlug,
      modelRouting: options?.modelRouting as ModelRouting, silent: options?.silent,
      noBranch: options?.noBranch, branchNamePattern: options?.branchNamePattern,
      concurrency: options?.concurrency,
      resumeProviderSessionId: options?.sessionId, figma: options?.figma,
      skipInstall: options?.skipInstall,
      isNewRepo: planArtifact?.plan.newRepositories?.includes(repo ?? '') ?? false,
    };
  }

  private async expandReposFromPlan(
    ctx: ReturnType<IssueImplementCommand['resolveImplementContext']>,
    planArtifact: PlanArtifact,
    silent?: boolean
  ): Promise<void> {
    const newRepos = (planArtifact.plan.newRepositories ?? []).filter(r => !isRepoResolvable(r));
    this.validateUnresolvedRepos(planArtifact, newRepos);
    if (newRepos.length === 0) return;

    if (silent || !this.isInteractiveSession()) {
      for (const repo of newRepos) {
        const repoPath = scaffoldNewRepo(repo, ctx.baseDir);
        if (!silent) this.presenter.note('success', `  Scaffolded new repository: ${repoPath}`, 0);
      }
      ctx.repos = [...newRepos, ...ctx.repos];
      return;
    }

    const readyRepos = await this.promptManualRepoSetup(newRepos, ctx.baseDir);
    if (readyRepos.length > 0) ctx.repos = [...readyRepos, ...ctx.repos];
  }

  private isInteractiveSession(): boolean {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY);
  }

  private async promptManualRepoSetup(newRepos: string[], baseDir: string): Promise<string[]> {
    const resolved = newRepos.map(r => ({ name: r, dir: path.resolve(baseDir, '..', r) }));
    this.presenter.requireNewRepositories(resolved);
    const ready = await this.promptService.confirm({
      message: 'Have you created the directories and config files listed above?', default: false,
    });
    if (!ready) return [];
    this.validateNewReposExist(resolved);
    this.presenter.confirmNewRepositories(resolved);
    return resolved.map(r => r.name);
  }

  private validateNewReposExist(resolved: Array<{ name: string; dir: string }>): void {
    const missing = resolved
      .map(r => {
        const dirExists = fs.existsSync(r.dir);
        const configExists = dirExists && wfConfigExtensions.some(ext =>
          fs.existsSync(path.join(r.dir, `wf.config${ext}`))
        );
        if (dirExists && configExists) return null;
        return `${r.name} (${dirExists ? 'wf.config.* not found' : 'directory not found'}: ${r.dir})`;
      })
      .filter((entry): entry is string => entry !== null);
    if (missing.length === 0) return;

    this.presenter.missingRepositories(missing);
    throw new ValidationError(
      'Cannot proceed — new repositories must have both a directory and a wf.config.* file. '
      + `Missing: ${missing.join(', ')}`
    );
  }

  /**
   * Throws if any repo in `affectedRepositories` is unresolvable and not
   * declared in `newRepositories`.
   * @param planArtifact - The plan artifact containing affectedRepositories.
   * @param newRepos - Repos declared as new in the plan.
   */
  private validateUnresolvedRepos(planArtifact: PlanArtifact, newRepos: string[]): void {
    const allRepos = planArtifact.plan.affectedRepositories ?? [];
    const newSet = new Set(newRepos);
    const invalid = allRepos.filter(r => !isRepoResolvable(r) && !newSet.has(r));
    if (invalid.length === 0) return;
    throw new ValidationError(
      `Plan references repositories not found locally: ${invalid.join(', ')}. `
      + 'If these are new repos, add them to the plan\'s newRepositories field.'
    );
  }

  private previewCustomPlanDryRun(
    identifier: string, ref: PlanArtifactReference, plan: ResolutionPlan, options?: IssueImplementOptions
  ): void {
    this.dryRunPreview.showHeader('issue:implement', identifier);
    this.previewFileReadForPlan(ref.artifactPath);

    if (plan.action === 'investigate') {
      return this.previewInvestigateDryRun(ref.artifactPath);
    }

    const repoDir = resolveRepoBasePath(options?.repos?.[0]);
    this.previewCustomImplementDryRun(plan, ref, repoDir);
  }

  private previewFileReadForPlan(artifactPath: string): void {
    const exists = fs.existsSync(artifactPath);
    this.dryRunPreview.previewFileRead({
      filePath: artifactPath, exists,
      sizeInKb: exists ? (fs.statSync(artifactPath).size / 1024).toFixed(2) : '0',
    });
  }

  private previewInvestigateDryRun(artifactPath: string): void {
    const findingsPath = artifactPath.replace('.json', '-findings-and-recommendations.json');
    const preview = '{\n  "action": "investigate",\n  "summary": "<summary>",\n  "findings": ["<finding>"],\n  "recommendations": ["<recommendation>"],\n  "conclusion": "<conclusion>"\n}';
    this.dryRunPreview.previewApiCall({
      method: 'POST', endpoint: this.aiService.getProviderEndpoint('implement'), platform: this.aiService.getProviderDisplayName('implement'),
      description: 'Generate investigation findings and recommendations', estimatedResponse: preview,
    });
    this.dryRunPreview.previewFileWrite({
      filePath: findingsPath, operation: fs.existsSync(findingsPath) ? 'overwrite' : 'create',
      sizeEstimate: '2–6 KB', format: 'json', contentPreview: preview,
    });
    this.dryRunPreview.showSummary({
      apiCallCount: 1, fileCreatedCount: 1, fileModifiedCount: 0, gitOperationCount: 0,
      terminalOutputLines: [`✔ Investigation findings saved to: ${findingsPath}`],
    });
    this.dryRunPreview.showValidationResult();
  }

  private previewCustomImplementDryRun(plan: ResolutionPlan, ref: PlanArtifactReference, repoDir: string): void {
    const slug = buildSyntheticTicketArtifact(ref.artifactPath, plan).ticketKey;
    const branchName = this.formatCustomBranchName(plan.action, slug);
    const trackedFiles = this.resolveDryRunTrackedFiles(plan, repoDir);
    const modifiedCount = trackedFiles.filter(f => fs.existsSync(f)).length;

    this.dryRunPreview.previewGitOperation({ operation: 'branch', description: 'create or switch to feature branch ' + branchName });
    for (const filePath of trackedFiles) {
      this.dryRunPreview.previewFileWrite({
        filePath, operation: fs.existsSync(filePath) ? 'overwrite' : 'create',
        sizeEstimate: 'AI-generated update', format: path.extname(filePath).slice(1) || 'text',
        contentPreview: '# planned change\n' + path.relative(repoDir, filePath),
      });
    }
    this.showCustomImplementSummary(ref, branchName, trackedFiles.length, modifiedCount);
  }

  private showCustomImplementSummary(
    ref: PlanArtifactReference, branchName: string, totalFiles: number, modifiedCount: number
  ): void {
    this.dryRunPreview.showSummary({
      apiCallCount: 0, fileCreatedCount: totalFiles - modifiedCount,
      fileModifiedCount: modifiedCount, gitOperationCount: 1,
      terminalOutputLines: [
        'Synthetic execution context for custom plan ' + path.basename(ref.artifactPath),
        'Branch: ' + branchName,
        '🔧 Implementation Guide', '─'.repeat(70),
        '  Steps:', '    1. <step from plan>', '    2. ...', '',
        '  Files to modify:', '    - <file>', '',
        '  Affected repositories:', '    - <repo>', '',
        '  Status:', '    Ready to implement — create your branch before starting',
      ],
    });
    this.dryRunPreview.showValidationResult();
  }

  private previewTicketDryRun(
    ticketKey: string, ticketPath: string, planPath: string, action: ResolutionAction
  ): void {
    this.dryRunPreview.showHeader('issue:implement', ticketKey);
    const sizeInKb = (fs.statSync(ticketPath).size / 1024).toFixed(2);
    this.dryRunPreview.previewFileRead({ filePath: ticketPath, exists: true, sizeInKb });
    this.previewFileReadForPlan(planPath);

    if (action === 'investigate') {
      return this.previewInvestigateDryRun(planPath);
    }

    this.dryRunPreview.showSummary({
      apiCallCount: 0, fileCreatedCount: 0, fileModifiedCount: 0, gitOperationCount: 0,
      terminalOutputLines: ['', 'Plan Summary:', '  Action: ' + action, '  Complexity: <medium|high|low>', '  Steps: <n>', '  Files affected: <n>', '  Affected repositories: <n>'],
    });
    this.dryRunPreview.showValidationResult();
  }

  private validateImplementInputs(identifier: string, options?: IssueImplementOptions): void {
    this.assertNoBranchConflict(options);
    this.assertBranchNamePatternFlag(options?.branchNamePattern);
    const trackerName = options?.tracker || getLoadedWfConfig().tracker;
    if (options?.ticketKey && trackerName === 'bitbucket' && !options?.repos?.length) {
      throw new ValidationError('--repos is required for Bitbucket ticket fetching');
    }
    if (options?.ticketKey && trackerName === 'github' && /^\d+$/.test(options.ticketKey) && !getLoadedWfConfig().github?.defaultRepo) {
      throw new ValidationError('A bare GitHub issue number requires github.defaultRepo; use owner/repo#N instead');
    }
    if (!options?.ticketKey && !identifier) {
      throw new ValidationError('Provide --ticket-key <key> or a custom plan artifact filename');
    }
    if (identifier && /^[A-Z]+-\d+$/i.test(identifier) && !options?.ticketKey) {
      throw new ValidationError(
        `Ticket keys must now be passed via -k/--ticket-key. Use: wf issue:implement -k ${identifier}`
      );
    }
  }

  private assertNoBranchConflict(options?: IssueImplementOptions): void {
    if (!options?.noBranch || !options?.branchNamePattern) return;
    throw new ValidationError(
      '--no-branch and --branch-name-pattern are mutually exclusive.\n'
      + '  Use --no-branch to stay on the current branch, or\n'
      + '  Use --branch-name-pattern <pattern> to validate a generated branch name.'
    );
  }

  private assertBranchNamePatternFlag(pattern?: string): void {
    assertUsableBranchNamePattern(pattern, '--branch-name-pattern');
  }

  /**
   * Generate and persist investigation findings from a plan artifact.
   *
   * @param plan - Parsed investigation plan
   * @param artifactPath - Source plan artifact path used to derive the findings path
   */
  private async executeInvestigation(plan: ResolutionPlan, artifactPath: string): Promise<void> {
    const findingsPath = artifactPath.replace('.json', '-findings-and-recommendations.json');
    this.logger.info('Generating investigation findings...');

    const findings = await this.generateFindings(plan);
    await fs.promises.writeFile(findingsPath, JSON.stringify(findings, null, 2), 'utf-8');
    this.printFindings(findings);
    this.logger.success(`✔ Findings saved to: ${findingsPath}`);
  }

  private async generateFindings(plan: ResolutionPlan): Promise<any> {
    const response = await this.aiService.execute({
      prompt: buildFindingsPrompt(plan), systemPrompt: findingsSystemPrompt, temperature: 0.4, stage: 'implement',
    });
    const content = requireAiResponseContent(response, 'AI provider returned an empty investigation findings response');
    return this.parseInvestigationFindings(content);
  }

  private printFindings(findings: any): void {
    this.presenter.blank();
    this.presenter.heading('Investigation Findings', '🔍');
    this.presenter.separator();
    this.presenter.printValue(`  Summary: ${findings.summary ?? ''}`);
    this.printNumberedList('Findings', findings.findings);
    this.printNumberedList('Recommendations', findings.recommendations);
    this.presenter.printValue(`\n  Conclusion: ${findings.conclusion ?? ''}`);
  }

  private printNumberedList(label: string, items?: string[]): void {
    if (!items?.length) return;
    this.presenter.printValue(`\n  ${label}:`);
    for (const [i, item] of items.entries()) {
      this.presenter.printValue(`    ${i + 1}. ${item}`);
    }
  }

  /**
   * Parse JSON investigation findings from an AI response string.
   *
   * @param content - Raw AI response content
   * @returns Parsed findings object
   */
  private parseInvestigationFindings(content: string): any {
    const jsonMatch = new RegExp(/```json\s*([\s\S]*?)\s*```/).exec(content) || new RegExp(/\{[\s\S]*}/).exec(content);
    if (!jsonMatch) {
      throw new ExecutionError('No JSON found in response');
    }

    try {
      return JSON.parse(jsonMatch[1] ?? jsonMatch[0]);
    } catch (error) {
      if (isAiProviderErrorLike(error)) {
        throw error;
      }
      throw new ExecutionError('Failed to parse investigation findings from AI response');
    }
  }

  /**
   * Resolve a custom plan artifact filename using the active custom namespace.
   *
   * @param identifier - Raw CLI positional argument
   * @param baseDir - Repo-aware base directory
   * @returns Resolved plan artifact path
   */
  private resolveCustomPlanPath(identifier: string, baseDir: string): string {
    const extension = path.extname(identifier).slice(1).toLowerCase();
    this.assertSupportedExtension(extension);

    if (!extension) return this.resolveCustomPlanStem(identifier, baseDir);
    if (path.isAbsolute(identifier)) return identifier;

    return this.resolveArtifactCandidate(identifier, baseDir);
  }

  private assertSupportedExtension(extension: string): void {
    if (!extension) return;
    const supported = extension as (typeof supportedPlanExtensions)[number];
    if (!supportedPlanExtensions.includes(supported)) {
      throw new ValidationError(
        'Custom plan artifacts must include a supported file extension: .json, .md, .yaml, or .yml'
      );
    }
  }

  private resolveArtifactCandidate(identifier: string, baseDir: string): string {
    const artifactDir = resolveCustomArtifactDir(baseDir);
    const candidate = path.join(artifactDir, identifier);
    if (fs.existsSync(candidate)) return candidate;

    const fromRoot = path.resolve(baseDir, identifier);
    if (fs.existsSync(fromRoot)) return fromRoot;

    throw new FileSystemError(
      `Custom plan artifact "${identifier}" not found in artifact repository: ${candidate}`
    );
  }

  /**
   * Resolve a plan artifact from the standard and custom artifact namespaces.
   *
   * An ambiguous match in trackerDir intentionally aborts before customArtifactDir
   * is checked, rather than falling through to a possibly-unrelated match — genuine
   * ambiguity must surface as an error, not be silently resolved by trying elsewhere.
   *
   * @param identifier - Raw CLI positional argument
   * @param trackerDir - Standard platform artifact directory
   * @param customArtifactDir - Custom artifact directory
   * @param baseDir
   * @returns Resolved plan artifact reference or null when not found
   */
  private resolvePlanArtifactReferenceAcrossDirs(
    identifier: string, trackerDir: string, customArtifactDir: string, baseDir: string
  ): PlanArtifactReference | null {
    for (const artifactDir of [trackerDir, customArtifactDir]) {
      const resolved = findPlanArtifactReference(identifier, { artifactDir });
      if (resolved) return resolved;
    }

    if (/^[A-Z]+-\d+$/i.test(identifier)) return null;

    return this.resolveDirectCustomPlan(identifier, baseDir);
  }

  private resolveDirectCustomPlan(identifier: string, baseDir: string): PlanArtifactReference | null {
    try {
      const planPath = this.resolveCustomPlanPath(identifier, baseDir);
      return this.buildLegacyPlanReference(planPath);
    } catch (error) {
      if (!(error instanceof FileSystemError)) throw error;
      return null;
    }
  }

  private buildLegacyPlanReference(planPath: string): PlanArtifactReference {
    const stem = path.basename(planPath, path.extname(planPath));
    const actionMatch = new RegExp(/-(feature|fix|investigate)$/i).exec(stem);
    return {
      action: (actionMatch?.[1] as ResolutionAction) || 'fix',
      artifactPath: planPath,
      format: path.extname(planPath).slice(1).toLowerCase() as 'json' | 'md' | 'yaml' | 'yml',
      hash: stem,
      sourceKind: 'custom',
      sourceName: deriveCustomSourceName(path.basename(planPath)),
      isLegacy: true,
    };
  }

  /**
   * Resolve a custom plan artifact stem by scanning supported extensions.
   *
   * @param identifier - Raw CLI positional argument without extension
   * @param baseDir - Repo-aware base directory
   * @returns Absolute path to the uniquely matched artifact
   */
  private resolveCustomPlanStem(identifier: string, baseDir: string): string {
    const basePath = path.isAbsolute(identifier)
      ? identifier
      : path.join(resolveCustomArtifactDir(baseDir), identifier);
    const candidates = supportedPlanExtensions.map(ext => `${basePath}.${ext}`);
    const matches = candidates.filter(c => fs.existsSync(c));

    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const names = matches.map(c => path.basename(c)).join(', ');
      throw new ValidationError(`Multiple custom plan artifacts found for ${identifier}: ${names}. Use the explicit filename including extension.`);
    }
    throw new FileSystemError(`Custom plan artifact not found for ${identifier}. Checked: ${candidates.join(', ')}`);
  }

  /**
   * Resolve repo-local file targets for custom dry-run previews.
   *
   * @param plan - Parsed plan artifact
   * @param repoDir - Repository directory selected for execution
   * @returns Absolute file paths the implementer would target
   */
  private resolveDryRunTrackedFiles(plan: ResolutionPlan, repoDir: string): string[] {
    const repoName = path.basename(repoDir);
    const entries = normalizeFileEntries(plan.affectedFiles ?? []);

    return entries
      .filter(entry => entry.status !== 'not-found')
      .map(entry => {
        const relativePath = entry.filePath.startsWith(`${repoName}/`)
          ? entry.filePath.slice(repoName.length + 1)
          : entry.filePath;
        return path.join(repoDir, relativePath);
      });
  }

  /**
   * Format the branch name used by custom plan execution and dry-run previews.
   *
   * @param action - Plan action used to determine branch prefix
   * @param customBranchSlug - Artifact-derived branch slug
   * @returns Branch name shown to the user
   */
  private formatCustomBranchName(action: ResolutionAction, customBranchSlug: string): string {
    const configuredPrefixMapping = this.configService.get<Record<string, string> | undefined>(
      'git.branchPrefixMapping'
    );
    const prefixMapping
      = configuredPrefixMapping && typeof configuredPrefixMapping === 'object' && !Array.isArray(configuredPrefixMapping)
        ? configuredPrefixMapping
        : {
            feature: 'feature',
            fix: 'bugfix',
            investigate: 'chore',
          };

    return `${prefixMapping[action] || 'feature'}/${customBranchSlug}`;
  }
}
