# Configuration

Create one of these files in the consumer project root:

- `wf.config.js`
- `wf.config.ts`
- `wf.config.mts`
- `wf.config.js`
- `wf.config.mjs`
- `wf.config.yaml`
- `wf.config.yml`

When multiple files exist, `wf` uses this precedence order from top to bottom. When `--repos` points to a local checkout, `wf` bootstraps config from that repository instead of the caller's current working directory.

## Quick Setup

1. Install `wf` (see [Installation](../README.md#installation)).
2. Create the API tokens you need (see [Generate API Tokens](#generate-api-tokens)) and export them as environment variables, for example `ANTHROPIC_API_KEY` and `ATLASSIAN_JIRA_API_TOKEN`.
3. Create `wf.config.ts` in the project root:

   ```ts
   import { defineConfig } from 'wf/config';

   export default defineConfig({
     tracker: 'jira',
     ai: [
       {
         provider: 'anthropic',
         apiKey: process.env.ANTHROPIC_API_KEY,
         model: 'claude-sonnet-5-5',
       },
     ],
     atlassian: {
       baseUrl: 'https://yourcompany.atlassian.net',
       email: 'your-email@company.com',
       jira: {
         apiToken: process.env.ATLASSIAN_JIRA_API_TOKEN,
         defaultProject: 'PROJ',
       },
     },
   });
   ```

   A `.ts` config needs `jiti` in the project (see [TypeScript Config Support](#typescript-config-support)). Use `wf.config.yaml` instead if you would rather not install it (see [YAML Example](#yaml-example)).

4. Add `wf.config.*` and `verification.policy.json` to `~/.config/git/ignore` so they are never committed (see [Keeping Config Files Out of Git](#keeping-config-files-out-of-git)).
5. Run `wf config list`. It prints the config `wf` actually loaded. If a value is missing, check that the file sits in the project root and that the environment variables are set.

## Defaults and Notes

- Built-in defaults cover provider and model selection, branch prefixes, the workflow directory, and the log level.
- State files go to `~/.wf/state` and logs go to `~/.wf/logs`. To change either, set `state.directory` or `log.directory` to an absolute path. Relative paths are silently ignored. See [Artifact Resolution Rules](architecture.md#artifact-resolution-rules).
- `WF_DIFF_THEME=light|dark` picks the implement-stage diff background palette; without it wf reads `COLORFGBG`, else uses dark.
- `ai[].provider` selects the AI provider for each entry.
- `ai[].default` can be left out when only one provider is configured. It is required when two or more providers are configured.
- `ai[].maxTokens` only applies to Gemini provider entries that use Gemini models. Other providers ignore it.
- `ai[].backend` is optional; it is inherited only by stages that have a `stages.<name>` block that omits `backend`, and by a nested block that names a different provider (see the nested-block rule below). A stage with no block runs on its built-in default backend (`agent` for plan, implement, review and generate) and the default provider. Commit always uses `standard`.
- `stages.generate`, `stages.plan`, `stages.review`, `stages.implement`, and `stages.commit` each take a provider, a model, and an optional backend. A stage target overrides the default `ai.provider` and `ai.model`.
- `stages.create` accepts only `verificationConditions`. Setting `provider`, `model`, `backend`, or `skills` there fails validation, because `issue:create` has no AI-backed create stage.
- `stages.implement` does not accept `outputFormat`. The `plan`, `review`, `generate`, and `commit` stages reject unknown keys, and `skills` is accepted only on `plan` and `implement`. `wfConfigSchema` also rejects unknown top-level keys, matching the checks made when the config loads.
- Stage `model` values and `stages.implement.models` values must not be empty.
- Explicit model values must start with their provider's usual prefix: `claude-` for anthropic, `gpt-`, `o1-`, `o3-`, or `o4-` for openai, `gemini-` for google, and `deepseek-` for deepseek. The check covers `ai[]` entries, stage targets, `stages.implement.models.default` and `.mechanical`, and `stages.implement.planStepVerification.model` and `stages.review.approval.model` (each checked against its own `provider`, or the stage provider when none is set). A mismatch fails config load with a `ValidationError`. Unknown prefixes pass. Overrides passed in code are checked the same way and raise an `AiProviderError`.
- `git.branchNamePattern` sets a regex that `issue:implement` enforces when it creates a branch, and that is used to check names typed at the branch prompt. An invalid regex fails config validation at startup. `--branch-name-pattern` overrides it for one run. `git.branchPrefixMapping` overrides the prefix for each action type (`feature`, `fix`, `investigate`).
- `git.protectedBranches` lists branches that `push()` refuses to target directly. It defaults to `['main', 'master', 'develop']`. Set it to `[]` to turn the guard off.
- `autopilot.planChat` accepts `'exit'` and defaults to `'exit'`.
- `autopilot.pullBranch` accepts `true` or `false` and defaults to `false`.
- `autopilot.implementSession` accepts `'new'` or `'latest'` and defaults to `'new'`.
- `autopilot.reviewSession` accepts `'new'` or `'latest'` and defaults to `'new'`.
- `autopilot.reviewResolution` accepts `'model'` or `'exit'` and defaults to `'model'`.
- `autopilot.maxResolutionRounds` accepts a positive integer and defaults to `3`.
- `wf issue --auto-pilot` reads the `autopilot` block, which overrides the built-in defaults for `planChat`, `pullBranch`, `implementSession` and `reviewSession` only when the flag is set; `reviewResolution` ('model' asks the approval or review model, 'exit' leaves the review) and `maxResolutionRounds` (resolution rounds before auto-pilot exits) are applied too.
- `slack.botToken` and `slack.userToken` are used by `issue:generate` to fetch Slack thread content from permalinks.
- `fetch` cannot be overridden.
- `wf config get` and `wf config list` read the normalized runtime config.
- `wf config set` is advisory only. It points you at the config file to edit.

The sections below cover the larger settings: [Stage Options](#stage-options), [Stage Skills](#stage-skills), [Timeouts](#timeouts), [Plan Step Verification](#plan-step-verification), [Style Check](#style-check), [Design Conformance Settings](#design-conformance-settings), [Verification Policy](#verification-policy), and [Keeping Config Files Out of Git](#keeping-config-files-out-of-git).

## Provider, Model, and Backend Rules

| Scenario | Resolution Rule |
|----------|-----------------|
| Stage block omits provider | Fails at load; `provider` is required in every `stages.<name>` block (`wfAiStageTargetConfigSchema` in [config.schema.ts](../src/common/types/config.schema.ts)). Only a stage with no block falls back to the default provider (the `ai[]` entry with `default: true`; see `assertProviderDefaultRules` and `selectActiveProvider` in [wf-config-loader.ts](../src/config/wf-config-loader.ts)) |
| Stage omits model | Inherits from that provider's `ai[]` model; see `resolveStageTargetModel` in [wf-config-loader.ts](../src/config/wf-config-loader.ts) for defaults |
| Agent-capable stage omits backend | Inherits from that provider's `ai[].backend`, then falls back to stage default (`agent` for plan/implement/review/generate); see `resolveStageTargetBackend` in [wf-config-loader.ts](../src/config/wf-config-loader.ts) for backend resolution |
| Commit stage backend set to anything other than `standard` | Fails at load |
| `ai[]` entry backend: `'agent'` or `'cli'` for non-anthropic/non-openai provider | Fails at load; see `assertProviderBackendRules` in [wf-config-loader.ts](../src/config/wf-config-loader.ts) for validation |
| `stages.<name>` backend: `'agent'` or `'cli'` for non-anthropic/non-openai provider | Fails at load |
| Nested block (`planStepVerification`, `designConformance`, `review.approval`) backend set | Used as written. The loader checks it against the agent-provider rule below whenever the block is present, even when `designConformance` is not enabled. |
| `review.approval` provider omitted and model omitted | Inherits the review provider and review model |
| `review.approval` provider set and model omitted | Fails at load (provider requires model) |
| Nested block (`planStepVerification`, `designConformance`, `review.approval`) backend omitted | Resolved at runtime by `resolveNestedBlockBackend` in [nested-block-backend.ts](../src/config/nested-block-backend.ts). No provider, or the stage provider: follows the stage backend. A different provider: that provider's `ai[].backend`, else the stage default (`agent`) for anthropic and openai, or `standard` for other providers; the stage backend is skipped. |
| Nested block (`planStepVerification`, `designConformance`, `review.approval`) backend `agent` or `cli` with a block (or inherited stage) provider other than anthropic or openai | Fails at load |
| Nested block (`planStepVerification`, `designConformance`) with provider but no model | Fails at load, because both schemas use `.superRefine(requireModelWithProvider)` (`wfPlanStepVerificationConfigSchema` and `wfDesignConformanceConfigSchema` in [config.schema.ts](../src/common/types/config.schema.ts)). |
| Nested block (`planStepVerification`, `designConformance`) with model but no provider | Uses the implement stage provider (`stages.implement.provider`) with the nested `model` |
| `planStepVerification` with provider or model but no backend (push mode and fidelity pre-pass) | Follows the nested-block rule above, so a model alone or the implement provider uses the implement backend. Set `backend: 'standard'` to call the provider API directly. |
| `review.approval` empty block `{}` | Fails at load (at least one field required) |
| Explicit model prefix mismatch (e.g., `gpt-` model for anthropic provider) | Fails at load with validation error; see `validateProviderModelMatch` in [wf-config-loader.ts](../src/config/wf-config-loader.ts) for provider validation |
| `issue:review --dry-run` with review backend `agent` or `cli` on a provider other than anthropic or openai | Prints a skipped note instead of an SDK or CLI call |

**Errors during config load:**

- `stages.<name>` block without `provider`
- Stage provider not configured in `ai[]`
- Stage model missing with no `ai[]` model for that provider
- `stages.commit.backend` other than `standard`
- Stage `backend: 'agent'` or `'cli'` on a provider other than anthropic or openai
- `ai[n].backend: 'agent'` or `'cli'` on a provider other than anthropic or openai
- Nested block `provider` without `model`
- Nested block backend `agent` or `cli` on a provider other than anthropic or openai
- Model prefix mismatch
- `review.approval: {}`
- `review.approval.backend: 'agent'` or `'cli'` on a provider other than anthropic or openai

**Example.** An explicit `stages.implement.planStepVerification` provider, model, and backend can become an empty `planStepVerification: {}` when they match the implement stage's resolved values (inheritance).

Before (explicit, verbose):
```yaml
ai:
  - provider: anthropic
    model: claude-sonnet-5-5
    backend: cli
stages:
  implement:
    provider: anthropic
    planStepVerification:
      provider: anthropic
      model: claude-sonnet-5-5
      backend: cli
```

After (same values via inheritance):
```yaml
ai:
  - provider: anthropic
    model: claude-sonnet-5-5
    backend: cli
stages:
  implement:
    provider: anthropic
    planStepVerification: {}
```

Similarly, `review.approval: {}` is rejected; at least one of `provider`, `model`, or `backend` must be set.

## Stage Options

- `stages.plan`, `stages.implement`, and `stages.review` accept `maxTokens?: number`, the maximum reply length for the stage (default: 16384). Raise it if the model cuts off long JSON replies. It applies to provider-backed stages only. Claude Code CLI and Codex CLI do not let `wf` set a reply limit, so the CLI backend detects a cut-off reply (`stop_reason: 'max_tokens'`) instead.
- `stages.commit` accepts `maxTokens?: number`, the maximum reply length for the commit stage (default: 500). The standard backend applies a 4096 minimum for Gemini and reports provider truncation errors; agent and CLI backends do not receive this limit or adapter response metadata, while CLI performs its own truncation detection.
- `stages.generate`, `stages.plan`, and `stages.review` accept `outputFormat?: 'json' | 'md' | 'yaml' | 'yml'` to override the default format for the stage (generate=md, plan=json, review=md). For `stages.review`, it also sets the file extension and format of the saved ticket review (`<ticket>-review.<format>`). When reading, `wf` finds the review in any format.
- `stages.review` accepts `maxDiffLength?: number` (whole number, 1 or more, default 80 000). A diff longer than this is split and summarised before it is sent to the model. Large patches are grouped into as few CLI calls as possible, within a 60 000-character budget per chunk. The number of calls depends on the number of chunks, not the number of files.
- `stages.review` accepts `epilogueTimeoutMs?: number` (whole number, 0 or more, default 30 000). It is the time limit for the final CLI step that turns the structured review JSON into readable text. It applies only when `backend` is `cli`. Set it to `0` to remove the limit. Lower it when speed matters more than completeness.
- `stages.review` accepts `approval?: { provider?: WfAiProviderName; model?: string; backend?: 'agent' | 'cli' | 'standard' }`. When set, a second small AI call runs after the review and decides the model approval, replacing `modelApproved` and `approvalReason` from the review call; blocking issues still veto. See [Provider, Model, and Backend Rules](#provider-model-and-backend-rules) for how each unset field falls back to the review stage. When `approval` is absent, no second call is made. It costs one extra AI call per review, and a failed call fails the review instead of using the review model's verdict. The second call receives the review issues and the processed review diff (the full diff, or its summary when longer than `maxDiffLength`), so a long diff costs input tokens on a small approval model.
- `stages.plan`, `stages.implement`, and `stages.review` accept `delegation?: 'model' | 'code'` (default `model`). With `code`, `plan` and `review` run without model sub-agents, and `implement` runs its investigation itself in separate AI calls. For `implement`, `code` checks the planner's risks, unverified assumptions, and files before the first phase, and adds the evidence to the implementer brief. Refuted items become plan problems and never stop the run. If the check fails or finds no claims, the run continues as if `delegation` were `model`.

## Delegation

- `stages.plan` and `stages.review` accept `delegation?: 'model' | 'code'` (default `model`). It sets who runs the evidence investigation behind plan risks and review issues.
- `model`: the stage's own model dispatches the read-only `wf-investigator` sub-agents and wf checks how many ran.
- `code`: wf runs the investigation itself. It makes one identify call that lists the claims, then runs one investigator per claim plus the fixed investigators, then makes one synthesis call that has no sub-agent instructions. Each plan risk or review issue must cite `[R<n>]` in an evidence note, naming a report that is not refuted, or give a file, line and exact quote that wf can verify.
- Code mode applies only on the `agent` and `cli` backends. On the `standard` backend `wf` ignores it and logs `plan.delegation.ignored` or `review.delegation.ignored` with `reason=standard-backend`.
- By default the investigators run one at a time on the `cli` backend and in parallel, up to 4 at once, on the `agent` backend. The fixed investigators start while the identify call is still running, so one extra call can be in flight at that point.
- `stages.plan`, `stages.implement` and `stages.review` accept `investigation?: { concurrency?: number }` (whole number, 1 or more; default 4 on the `agent` backend and 1 on `cli`). It sets how many investigators run at once on any backend, and replaces the backend default. Raise it on `cli` with care: the default of 1 was chosen as a cautious start and parallel `cli` runs under load have not been measured.
- When findings are still unbacked after one retry of the synthesis call, the stage stops with a `Blocked:` error that lists the findings. Re-run the stage, or set `delegation: 'model'`.

## Stage Skills

- `stages.plan` and `stages.implement` accept a `skills` array to opt in to registered skills.
- Plan accepts `ecs`, `express`, `nestjs`, `nuxt`, `react`, `serverless`, `test-driven-development`, `typeorm`, `typescript`, `ux`, and `writing-plans`.
- Implement accepts `coding-style`, `ecs`, `express`, `nestjs`, `nuxt`, `react`, `serverless`, `test-driven-development`, `typeorm`, `typescript`, and `ux`.
- Each skill must be registered and must support the stage. Otherwise `wf` throws a `ConfigurationError`. In interactive sessions, an unknown skill ID prompts for a correction. In non-interactive mode it throws straight away.
- On every backend (Anthropic Agent SDK, OpenAI Agents SDK, Claude CLI, and Codex CLI), the full `SKILL.md` text is placed directly in the prompt. `wf` never looks in `~/.claude/skills/` or `~/.codex/skills/` at runtime.
- With `test-driven-development` on the implement stage, the closing instruction changes from "run the verification commands after all edits" to a red-green loop on every backend: write the failing test, confirm it fails, implement, then re-run. The skill text is also added to verification fix-pass prompts and to `initialPromptOverride` turns on the Claude CLI and Anthropic backends. On the plan stage, the same skill puts each failing-spec step immediately before its implementation step.
- Skills live in `src/skills/content/`. Each skill's audience (interactive CLIs, headless, or both) is set in `src/skills/skill-taxonomy.ts`. Run `yarn sync:skills` to symlink the interactive skills into `~/.claude/skills` and `~/.codex/skills`.

## Timeouts

`stages.generate`, `stages.plan`, `stages.review`, and `stages.implement` accept two time limits on every backend (Claude CLI, Codex CLI, Anthropic Agent SDK and OpenAI Agents SDK). The SDK backends have no turn cap, so these limits are their only bound; on the implement stage they apply to each SDK pass (the first session and every continuation pass), as they apply to each CLI subprocess; the clock stops once the SDK returns its result:

- **`wallClockMs`** (default: 15 minutes on the CLI backends, 30 minutes on the SDK backends) is the wall-clock limit. It counts from the moment the subprocess or SDK pass starts, whether or not it is producing output. It fires once and cannot be reset.
- **`inactivityMs`** (default: 2 minutes) is the quiet-time limit. It resets each time the subprocess produces output. On the OpenAI Agents SDK backend, a running verification command also counts as activity, so a slow, silent test suite is stopped only by wallClockMs.
  - For the Claude CLI backend, background status messages (`rate_limit_event`, `system/status`, `system/api_retry`, `system/compact_boundary`) do not reset the timer. Only real progress does.
  - For the Codex CLI backend, only command runs, file changes, and tool calls reset the timer. Plain chat messages do not, so an agent that only talks is still stopped on time.
- The plan-step assessor ignores these stage values and always uses a 15 minute run limit and a 2 minute inactivity limit, on CLI and agent backends alike; on the standard adapter fallback only the 15 minute run limit applies.

On the SDK backends `wallClockMs` bounds each pass, not the whole stage: every pass gets a fresh clock. The implement stage on the Anthropic agent backend can run up to 15 continuation passes, so its total time can reach 15 × `wallClockMs`. Plan-step verification fix rounds are extra passes with their own clock.

A model that works for 8 minutes in total is fine: the wall-clock limit has not fired, and the quiet-time limit keeps resetting. A model that thinks silently for 2 minutes is stopped by the quiet-time limit, even if wall-clock time remains. For models with extended thinking, raise `inactivityMs` (for example `600000` for 10 minutes). Set either value to `0` to remove that limit. `wallClockMs: 0` removes the wall-clock stop. `inactivityMs: 0` removes the quiet-time stop.

On the Anthropic agent (SDK) backend, the plan stage keeps reading for late sub-agent reports for at most 30 seconds in total after its result, or `stages.plan.inactivityMs` if that is shorter; `0` does not remove this 30-second cap. If the stream fails during that time, the plan already returned is kept.

**Stall stop (Codex CLI only).** Separately from both limits, if the Codex CLI sends ten chat messages in a row with no command run, file change, or tool call in between, `wf` stops the run as stalled (`subtype: no_progress`). This is reported as an `AiProviderError` that is not retried. It catches an agent that keeps talking without doing anything, well before either time limit fires.

## Plan Step Verification

`stages.implement` accepts `planStepVerification?: { enabled?: boolean; stallWindow?: number; concurrency?: number; mode?: 'push' | 'pull'; provider?: WfAiProviderName; model?: string; backend?: 'agent' | 'cli' | 'standard' }`.

**Turning it on or off.** It runs by default. Set `enabled` to `false` to turn it off. Unset and `true` both run it. It skips itself with a log line when there are no changes, no assessed steps, a new repo, or a low-complexity plan.

**Verdicts.** After implementation, an AI auditor rates each plan step as `done`, `partially-done`, `not-done`, `not-applicable`, or `unverifiable`.
- `done`, `not-applicable`, and `unverifiable` are final and are kept.
- Only pending steps get another spec-fidelity pre-pass and fix round.
- `stallWindow` (default: 3) stops the loop when the number of pending steps stops going down.
- The loop also stops when two assessed rounds in a row report identical findings; a failed audit round is not counted, so the rounds on either side of it are compared. Each audit round after a fix round sees the implementer's final reply from that round (up to 4000 characters), and must refute each claim with a reason and an inspected file or mark the step done. If that audit round fails, its retry sees the same reply.
- `concurrency` (default: 2) caps how many spec-fidelity AI calls run in parallel; `--concurrency` overrides it.
- Assessed and completed events include `unverifiable` counts.

**Push or pull mode.** `mode` picks how the auditor gets its evidence. When it is left out, `wf` chooses:
- High-complexity plans use pull.
- Low-complexity plans use push.
- Medium-complexity plans use push when the measured diff fits the push evidence budget, and pull when it does not.
- The choice and its reason are logged as `step-verify.mode=<mode> (<reason>)`.
- Auto routing falls back to push when the assessor provider is not anthropic or openai.
- An explicit `push` or `pull` always wins.

`push` collects git diff evidence. When verification commands ran during implementation, it adds a `## Command execution evidence` section with their outcomes, the commit policy, the staged files, and the commit count. This lets command-execution plan steps be rated `done` or `not-done` instead of `unverifiable`. Hand-off parts of a step that the evidence cannot show (unregistered commands, git-state checks, commit or PR message wording) are rated `not-applicable` instead of `partially-done`. The planner prompt puts verification commands in `verification.targeted`, not in hand-off plan steps.

`pull` starts an agent with live repository access through `chatTurn`, so the auditor can read files directly. The agent is given:
- a `## Mandatory inspection checklist` built by `wf`, listing every changed and untracked file
- the `## Command execution evidence` section

The agent must list the files it inspected in `inspectedPaths`.
- A `done` or `not-applicable` step that names a checklist file missing from `inspectedPaths` is downgraded to `unverifiable` (`step-verify.pull.coverage-gap`).
- An empty `inspectedPaths` for a non-empty checklist fails the attempt.
- A pull provider other than anthropic or openai stops the implement workflow with a configuration error; an exhausted step assessment only warns (`step-verify.unexpected`), keeps the session and pass count of any fix rounds, keeps the steps settled in earlier rounds and the real round count, lists only the steps whose assessment exhausted in a final `Implementation unverified` warning (pull coverage-gap downgrades do not trigger it), and the run continues; when auto routing chose pull and the pull assessor times out (wall-clock or inactivity limit), wf retries once in push mode (`step-verify.mode.fallback`).

**Provider, model, and backend.** See [Provider, Model, and Backend Rules](#provider-model-and-backend-rules). `provider` must be `anthropic` or `openai` when `mode` is `pull`. When `backend` is `'cli'`, `provider: 'anthropic'` selects Claude CLI and `provider: 'openai'` selects Codex CLI. This is the same rule as the implement stage.

**How much evidence is sent (push mode).** The amount is sized from the measured changes, not from fixed caps:
- Up to 60k characters is sent whole.
- Up to 240k characters (including the changed-files list) is still sent whole, in one call.
- Larger changes are assessed in phases (`step-verify.assess.phased`): one call per group of steps, each with the full changed-files list and the uncut diffs of the files its steps name.
- A file counts as named by a step only when its whole repo-relative path appears in the step text (a leading `./` is accepted). A step naming `src/a.tsx` does not pull in `src/a.ts`. This applies to phased grouping, evidence prioritisation, the spec-fidelity diff budget, and the pull-mode coverage check.
- Files named in the plan's `affectedFiles` are prioritised alongside files named in step text.
- Only a group that still cannot fit is cut to head and tail slices. It gets an `## Evidence completeness` section and a rule that missing evidence means `unverifiable`.
- WARN logs flag cuts: `step-verify.evidence.over-ceiling`, `step-verify.diff.truncated`, `step-verify.diff.omitted`, and `step-verify.unverifiable.evidence-gap`. `step-verify.evidence.budget` is always logged.

**Spec-fidelity pre-pass.** It uses the same allocation for its diff, with a 120k ceiling. It keeps files named in the step whole and logs `step-fidelity.diff.truncated` when it cuts. Its findings use repo-relative paths and keep untracked-file evidence when the diff is capped. A concrete finding that survives one targeted fix round is suppressed, logged at WARN level, and counted in the summary.

**Auditor replies are checked.** A reply with an index outside the assessed set, or with none of the expected indices, fails the attempt (`step-verify.assess.attempt-failed`) and is retried once. It is never filled in as `not-done`.

## Style Check

`stages.implement` accepts `styleCheck?: { enabled?: boolean; maxFunctionLines?: number }`.

The style check is off by default. Once turned on, it runs after every `verification.policy.json` step passes, on the Claude CLI and Codex CLI backends only (the Anthropic and OpenAI agent backends do not run it). It lints the changed source files with a small generic rule set and sends findings back to the agent as a failed step.

**Only your lines count.** Findings are limited to lines the agent changed since `HEAD`. A finding is kept when the line where ESLint reports it was changed. A function-length finding is also kept when the agent's added lines took a previously short function over the limit. The old length is read from the rule's own line count with the added blank and comment lines left out, so a function with many blank lines is judged by the lines the rule counts. Editing a line inside a function that was already too long, or inside an existing deep block, raises nothing. The fix loop counts progress in findings: a round counts as progress only when the failure count of its set of failing outcomes falls below the lowest count that same set had earlier in the run. A fix round also counts as progress when it reaches a set of failing outcomes not seen before in the run, but going back to a set at the same or a higher count counts as a stalled round, so a loop that alternates between a policy failure and style findings stops after `stallThresholdForVerificationFix` stalled rounds (default 2). Untracked files are checked whole. wf tooling files (`wf.config.*`, `verification.policy.json`, `dist/` and `.wf/`) are never checked. When `git diff` fails, every finding is kept and a `style-check.diff-unavailable` line is logged.

**Install.** ESLint and its plugins are installed once into `~/.wf/tools/style-check/<version>/` with the repo's package manager, through a staging folder that is renamed only after the install succeeds. The folder counts as installed once it holds an `.installed` marker, so a half-finished install is never reused. The first run needs network. An install failure is remembered for the rest of the run, and the check is skipped with a log line. Each run writes its own temporary ESLint config, so parallel runs do not share one.

**Skipped and slow runs.** When a verification step failed the style check is skipped with a `style-check.skipped reason=policy-failed` log line and a terminal line, and the first install can block the run for up to 5 minutes and logs `style-check.install-completed durationMs=N`.

**Turning it on.** Set `enabled` to `true` to turn it on. Unset and `false` both leave it off. `maxFunctionLines` (positive integer, default 40) sets the function length limit.

## Design Conformance Settings

`stages.implement` accepts `designConformance?: { enabled?: boolean; maxScreenshots?: number; stallWindow?: number; provider?: WfAiProviderName; model?: string; backend?: 'agent' | 'cli' | 'standard' }` (strict; off by default). It costs about one model call per screenshot. See also [Design Conformance Check](design-conformance-check.md) under Key Design Decisions.

**Turning it on.** Set `enabled` to `true`, or start `wf issue` with `--ui-design-screenshots`. The flag wins even when `enabled` is `false`, and keeps the other fields from this block. The check runs only when the plan lists `uiDesignScreenshots`.

**What it does.** After verification, `issue:implement` makes one call per screenshot, one after another, and compares the implement diff with that image. At most `maxScreenshots` are checked (a positive integer, no cap by default). A deviation is a place where the code differs from the design.

**Advisory only.** Deviations are printed under `Design conformance (advisory)`, logged under `design-check`, and saved as `run.designConformance` in the newest implement-verification run file. The check never fails the run.

**Fix rounds.** When deviations are found, `wf` resumes the implement session with the deviations that are still pending (matched by screenshot and area), then checks again. It stops when none remain, or when the number of pending deviations stops going down over `stallWindow` rounds (a positive integer, default 3).

**Provider, model, and backend.** See [Provider, Model, and Backend Rules](#provider-model-and-backend-rules). `standard` sends the screenshot inline through the provider API (anthropic or openai). `cli` runs the Claude CLI (anthropic) or Codex CLI (openai) with the screenshot path in the prompt. `agent` runs the Anthropic Agent SDK with the screenshot directory readable. The OpenAI agent backend cannot read images, and a provider other than anthropic or openai cannot read screenshots; both are skipped with a warning. An `agent` or `cli` backend on a provider other than anthropic or openai fails at load.

**Screenshot access for the implementer.** The Anthropic agent and Claude CLI implementers receive the screenshot paths. The Anthropic sandbox and `--add-dir` grant read access to each parent directory. The OpenAI agent logs a warning that it cannot show them.

## Verification Policy

- Prefer `verificationConditions.policyFile`, which points at a verification manifest owned by the repository. This keeps baseline verification tool-neutral and reusable from CI or other tools.
- `verificationConditions.scripts` still works as a fallback when there is no manifest.
- `verificationConditions` must set `policyFile` or a non-empty `scripts` map.
- Manifest baseline checks run in the order they are declared. Recommended order: `format`, `lint --fix`, `lint`, `build`. Formatting noise is removed before the final lint and build checks, so retries focus on real code problems.
- Prefer portable wrappers such as `yarn lint`, `bash ./scripts/verify.sh`, or `node ./scripts/verify.mjs`. Do not rely on executable bits or shell-specific features.

## Keeping Config Files Out of Git

To keep `wf.config.*` and `verification.policy.json` out of Git in every project, add both patterns once to `~/.config/git/ignore`. On macOS the path is `/Users/<username>/.config/git/ignore`, and on Linux it is `/home/<username>/.config/git/ignore`.

```gitignore
wf.config.*
verification.policy.json
```

Git reads that file automatically. Check it with `git check-ignore -v wf.config.ts`.

Git reads `~/.config/git/exclude` only if `git config --global core.excludesFile ~/.config/git/exclude` points at it. Use one of the two files, not both.

Do not commit an edit to a project's `.gitignore` for this. `issue:commit` fails when `.gitignore` is staged.

## Generate API Tokens

**Anthropic API Key:**

- Go to: https://console.anthropic.com/settings/keys
- Create a new API key

**Jira API Token:**

- Go to: https://id.atlassian.com/manage-profile/security/api-tokens
- Create a new API token
- Ensure your Jira user has necessary project permissions

**Scoped Jira API** (instead of a classic token and the site URL):

1. Create a scoped token with the scopes listed in [Token Scopes](#token-scopes) and export it as `ATLASSIAN_JIRA_API_TOKEN`. The site URL and account email stay as they are, because both modes need them.
2. In the `wf.config.*` of the repository you run wf against, set `atlassian.jira.legacyApiMode` to `false`. Optionally set `atlassian.jira.cloudId`; without it, wf reads the cloud ID from the site's `/_edge/tenant_info` endpoint.
3. To switch for one command, pass `--jira-api-mode scoped` or `--jira-api-mode legacy`, which overrides the config.

```ts
atlassian: {
  jira: {
    apiToken: process.env.ATLASSIAN_JIRA_API_TOKEN,
    legacyApiMode: false,
    cloudId: '<optional cloud id>',
  },
},
```

Without `-r`, wf can fall back to the config in the current directory, so check that the file exists where you run the command.

**BitBucket API Token** (for BitBucket tracker support):

- Go to: BitBucket Settings → Personal Settings → App passwords → API tokens
- Create a new token with the scopes listed in [Token Scopes](#token-scopes)
- Copy the generated token
- Set `atlassian.bitbucket.apiToken` and `atlassian.bitbucket.workspace` in `wf.config.*`

**⚠ Note:** BitBucket app passwords were deprecated on September 9, 2025. Only API tokens are supported.

**GitHub Token** (for GitHub tracker support):

- Go to: GitHub Settings → Developer settings → Personal access tokens
- Create a token with the scopes listed in [Token Scopes](#token-scopes)
- Set `github.token` in `wf.config.*`, plus `github.defaultRepo` (`owner/repo`) so bare repo names and issue numbers resolve
- For GitHub Enterprise, set `github.baseUrl` to the API root (for example `https://ghe.example.com/api/v3`); PR and issue URLs on that host are then treated as GitHub

## JavaScript / TypeScript Example

```ts
import { defineConfig } from 'wf/config';

export default defineConfig({
  tracker: 'jira',
  ai: [
    {
      provider: 'anthropic',
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: 'claude-sonnet-5-5',
      backend: 'cli',
    },
    {
      provider: 'openai',
      apiKey: process.env.OPENAI_API_KEY,
      model: 'gpt-5.6-terra',
      default: true,
    },
    {
      provider: 'google',
      apiKey: process.env.GEMINI_API_KEY,
      model: 'gemini-2.5-flash',
      maxTokens: 8192,
    },
  ],
  atlassian: {
    baseUrl: 'https://yourcompany.atlassian.net',
    email: 'your-email@company.com',
    jira: {
      apiToken: process.env.ATLASSIAN_JIRA_API_TOKEN,
      defaultProject: 'PROJ',
    },
    bitbucket: {
      apiToken: process.env.ATLASSIAN_BITBUCKET_API_TOKEN,
      workspace: 'your-workspace',
    },
  },
  github: {
    token: process.env.GITHUB_TOKEN,
    defaultRepo: 'owner/repo',
  },
  autopilot: { reviewSession: 'latest' },
  git: {
    commitFormat: 'auto',
    branchNamePattern:
      '^(bugfix|build|chore|ci|docs|feat|feature|fix|perf|performance|refactor|revert|style|test)\\/(?:[A-Z]+-[0-9]+|[\\w.-]+\\/[\\w.-]+#[0-9]+)__|-.+$',
    protectedBranches: ['main', 'master', 'develop'],
  },
  log: {
    level: 'info',
  },
  slack: {
    botToken: process.env.SLACK_BOT_TOKEN,
    userToken: process.env.SLACK_USER_TOKEN,
  },
  stages: {
    generate: {
      provider: 'anthropic',
    },
    plan: {
      provider: 'anthropic',
      skills: ['writing-plans'],
    },
    implement: {
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
      wallClockMs: 1200000,
      skills: ['coding-style', 'test-driven-development'],
      verificationConditions: {
        policyFile: 'verification.policy.json',
      },
      planStepVerification: {
        enabled: true,
        concurrency: 2,
        provider: 'openai',
        model: 'gpt-5.6-terra',
        backend: 'cli',
      },
      designConformance: {
        enabled: true,
        maxScreenshots: 6,
      },
    },
    review: {
      provider: 'anthropic',
      inactivityMs: 600000,
    },
    commit: {
      provider: 'google',
    },
  },
});
```

## JavaScript Config Module Formats

- `wf.config.js` supports both `module.exports = { ... }` and `export default { ... }`.
- In repositories whose nearest `package.json` sets `"type": "module"`, `wf.config.js` may still use CommonJS exports. This is useful when `issue:generate --repos <local-checkout>` or another repo-scoped command bootstraps config from a sibling checkout that has not renamed the file to `.cjs`.

## Token Scopes

Reference for recreating each token with the same access level. The minimal sets below are derived from the API calls wf actually makes (`src/integrations/jira/jira.service.ts`, `src/integrations/issue-trackers/bitbucket/bitbucket-adapter.ts`, `src/integrations/slack/slack.service.ts`).

**`ATLASSIAN_JIRA_API_TOKEN`** (scoped Atlassian API token, created at https://id.atlassian.com/manage-profile/security/api-tokens):

- `read:jira-work` — fetch issues, list priorities, read create metadata, and search via `POST /rest/api/3/search/jql`
- `write:jira-work` — create issues (`POST /rest/api/3/issue`) and update issue fields (`PUT /rest/api/3/issue/{key}`)
- `read:jira-user` — read user fields (assignee, reporter) returned on issues and set `assignee.accountId` on create/update

Scoped tokens still inherit the account's Jira project permissions, so the account needs Browse, Create, and Edit issue permissions on the target projects.

**Note:** Jira uses legacy mode by default with a classic token and the site URL. Set `atlassian.jira.legacyApiMode` to `false` for a scoped token and the Atlassian gateway; optionally set `atlassian.jira.cloudId`, otherwise wf discovers it from the site's `/_edge/tenant_info` endpoint. Pass `--jira-api-mode scoped` or `--jira-api-mode legacy` to override the configuration for one command. Both modes require the site URL, account email, and Jira API token.

**`ATLASSIAN_BITBUCKET_API_TOKEN`** (scoped Atlassian API token):

- `read:issue:bitbucket` — get, list, and search issues
- `write:issue:bitbucket` — create and update issues, post issue comments
- `read:pullrequest:bitbucket` — list pull requests by branch/title
- `write:pullrequest:bitbucket` — post PR comments, including inline review comments
- `read:repository:bitbucket` — fetch PR diffs (`pullrequests.getDiff`); the diff endpoint reads repository content, not just PR metadata, so `read:pullrequest:bitbucket` alone returns 403

**`GITHUB_TOKEN`** (personal access token; `github.token`):

- `repo` — read issues and PR diffs, create issues and PRs, post PR comments including inline review comments (`pulls.createReviewComment`); fine-grained tokens need Issues and Pull requests read/write plus Contents read

**`SLACK_BOT_TOKEN` / `SLACK_USER_TOKEN`** (Slack app OAuth scopes, configured at https://app.slack.com/app-settings → OAuth & Permissions):

Both tokens are only used for read-only `conversations.history` and `conversations.replies` calls.

Bot Token Scopes:

- `channels:history` — view messages in public channels the bot has been added to
- `channels:read` — view basic information about public channels in the workspace
- `groups:history` — view messages in private channels the bot has been added to
- `im:history` — view messages in direct messages the bot has been added to
- `mpim:history` — view messages in group direct messages the bot has been added to

User Token Scopes:

- `channels:history` — view messages in the user's public channels
- `groups:history` — view messages in the user's private channels
- `im:history` — view messages in the user's direct messages
- `mpim:history` — view messages in the user's group direct messages

The bot token is tried first and must be a member of any channel it reads (`/invite @<bot-name>`); the user token is the fallback for DMs/private conversations the bot cannot see. After changing scopes, reinstall the Slack app for them to take effect.

## Type-Safe `.js` Config via a Companion `.d.ts`

If you'd rather author `wf.config.js` directly (no `ts-node`/build step) but still want editor type-checking and autocomplete, pair it with a `.d.ts` file of the same base name. TypeScript's language server resolves a `<name>.js` + `<name>.d.ts` pair automatically — `wf` only ever loads the `.js` file; the `.d.ts` is for tooling only.

`defineConfig` accepts `WfConfigInput` (also exported from `wf/config`), which lets a partial `autopilot` block type-check. `WfConfig` is the validated shape with defaults applied, so annotate user configs with `WfConfigInput`.

```ts
// wf.config.base.d.ts
import type { WfConfigInput, WfImplementStageConfig, WfReviewStageConfig } from 'wf/config';

type BaseConfig = WfConfigInput & {
  stages: NonNullable<WfConfigInput['stages']> & {
    implement: WfImplementStageConfig & Required<Pick<WfImplementStageConfig, 'skills'>>;
    review: WfReviewStageConfig;
  };
};

declare const base: BaseConfig;

export = base;
```

```js
// wf.config.base.js
module.exports = {
  ai: [
    {
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: 'claude-sonnet-5-5',
      provider: 'anthropic',
      backend: 'cli',
    },
    {
      apiKey: process.env.OPENAI_API_KEY,
      default: true,
      model: 'gpt-5.6-terra',
      provider: 'openai',
    },
    {
      apiKey: process.env.GEMINI_API_KEY,
      maxTokens: 8192,
      model: 'gemini-2.5-flash',
      provider: 'google',
    },
  ],
  atlassian: {
    baseUrl: 'https://yourcompany.atlassian.net',
    bitbucket: {
      apiToken: process.env.ATLASSIAN_BITBUCKET_API_TOKEN,
      workspace: 'your-workspace',
    },
    email: 'your-email@company.com',
    jira: {
      apiToken: process.env.ATLASSIAN_JIRA_API_TOKEN,
    },
  },
  git: {
    branchNamePattern: String.raw`^(bugfix|build|chore|ci|docs|feat|feature|fix|perf|performance|refactor|revert|style|test)\/(?:[A-Z]+-[0-9]+|[\w.-]+\/[\w.-]+#[0-9]+)__|-.+$`,
  },
  slack: {
    botToken: process.env.SLACK_BOT_TOKEN,
    userToken: process.env.SLACK_USER_TOKEN,
  },
  stages: {
    commit: {
      provider: 'google',
    },
    generate: {
      provider: 'anthropic',
    },
    implement: {
      inactivityMs: 0,
      provider: 'anthropic',
      skills: ['coding-style', 'test-driven-development'],
      wallClockMs: 0,
      verificationConditions: {
        policyFile: 'verification.policy.json',
      },
    },
    plan: {
      inactivityMs: 0,
      maxTokens: 128000,
      provider: 'anthropic',
      skills: ['test-driven-development', 'writing-plans'],
    },
    review: {
      inactivityMs: 0,
      provider: 'anthropic',
      sonar: true,
    },
  },
  tracker: 'jira',
};
```

Keep a shared base like this in a parent folder and load it from each project's `wf.config.js`, overriding only what differs:

```js
// wf.config.js
const base = require('../wf.config.base');

module.exports = {
  ...base,
  stages: {
    ...base.stages,
    implement: {
      ...base.stages.implement,
      skills: [...base.stages.implement.skills, 'nestjs', 'typescript'],
    },
    review: { ...base.stages.review, sonar: false },
  },
};
```

```ts
// wf.config.d.ts
import type base from '../wf.config.base';

declare const config: typeof base;

export = config;
```

Setting `wallClockMs` and `inactivityMs` to `0` removes the matching time limit (see [Timeouts](#timeouts)). Intersect in only the stage types you want strictly typed (`implement` and `review` above, imported from the public `wf/config` export; `implement` also marks `skills` as required so the spread in the override type-checks) — everything else still type-checks against the looser `WfConfigInput` shape.

## TypeScript Config Support

- Bun and Deno support TypeScript config files natively.
- Node.js supports TypeScript configs natively on `>= 22.13.0` when started with `--experimental-strip-types`.
- Otherwise install `jiti@>=2.2.0` in the consumer project. `wf` does not install it for you.
- The standalone binary bundles its own `jiti`, so `wf.config.ts` loads there without installing anything in the consumer project.

```bash
yarn add --dev jiti
```

```bash
node --experimental-strip-types ./node_modules/.bin/wf issue:fetch PROJ-2971
```

**⚠ Self-import pitfall (wf repository only):** inside the wf repository itself, `wf.config.ts` must import `defineConfig` relatively (`import { defineConfig } from './src/config/public-config'`), not as `import { defineConfig } from 'wf/config'`. The package spelling is a self-reference there: `tsc --noEmit` resolves it through this package's own `exports` map to a `dist/` declaration file, cannot map that output back to a source file, and fails with `TS2209: The project root is ambiguous`. Consumer projects that depend on wf are unaffected and should keep using `'wf/config'`.

## YAML Example

```yaml
tracker: jira
ai:
  - provider: anthropic
    apiKey: ${ANTHROPIC_API_KEY}
    model: claude-sonnet-5-5
    backend: cli
  - provider: openai
    apiKey: ${OPENAI_API_KEY}
    model: gpt-5.6-terra
    default: true
  - provider: google
    apiKey: ${GEMINI_API_KEY}
    model: gemini-2.5-flash
    maxTokens: 8192
atlassian:
  baseUrl: https://yourcompany.atlassian.net
  email: your-email@company.com
  jira:
    apiToken: ${ATLASSIAN_JIRA_API_TOKEN}
    defaultProject: PROJ
  bitbucket:
    apiToken: ${ATLASSIAN_BITBUCKET_API_TOKEN}
    workspace: your-workspace
git:
  commitFormat: auto
  branchNamePattern: "^(bugfix|build|chore|ci|docs|feat|feature|fix|perf|performance|refactor|revert|style|test)\\/(?:[A-Z]+-[0-9]+|[\\w.-]+\\/[\\w.-]+#[0-9]+)__|-.+$"
  protectedBranches: [main, master, develop]
log:
  level: info
slack:
  botToken: ${SLACK_BOT_TOKEN}
  userToken: ${SLACK_USER_TOKEN}
stages:
  generate:
    provider: anthropic
  plan:
    provider: anthropic
    skills: [writing-plans]
  implement:
    provider: anthropic
    model: claude-haiku-4-5-20251001
    wallClockMs: 1200000
    skills: [coding-style, test-driven-development]
    verificationConditions:
      policyFile: verification.policy.json
    planStepVerification:
      enabled: true
      concurrency: 2
      provider: openai
      model: gpt-5.6-terra
      backend: cli
    designConformance:
      enabled: true
      maxScreenshots: 6
  review:
    provider: anthropic
    inactivityMs: 600000
  commit:
    provider: google
  create:
    verificationConditions:
      policyFile: verification.policy.json
```

Example verification manifest:

```json
{
  "version": 1,
  "baseline": [
    { "id": "format", "run": "yarn format", "policy": "enforced" },
    { "id": "lint", "run": "yarn lint", "policy": "enforced" },
    {
      "id": "terraform-plan",
      "run": "terraform plan",
      "policy": "enforced",
      "earlyExitPattern": "(?:^|\\n)Preparing the remote plan"
    }
  ]
}
```

`earlyExitPattern` is optional on baseline and targeted verification steps. It must be a non-empty valid regular expression. When output from either stdout or stderr matches it, `issue:implement` records the step as passed and terminates that command's process group instead of waiting for normal completion. Omit the field for commands that must run to completion. Choose an acceptance marker that proves the check reached the required state; for Terraform remote runs, `(?:^|\\n)Preparing the remote plan` is preferable to a generic success phrase.

In `backend: cli` runs, `group` is optional on baseline and targeted steps; consecutive steps with the same group run together, at most two at a time and only when the 1-minute load average is below half the CPU count, while steps without it run alone, in order.

Verification step policies:

| Policy | Behaviour |
| --- | --- |
| `enforced` | Failure blocks the run and is reported as an error. |
| `best_effort` | Failure is logged as a warning but does not block. |
| `override` | Targeted-only. Replaces a baseline step with the same `id`. After dedup, executes as `enforced`. |

When a plan includes `targeted` verification steps whose `id` matches a baseline step, the baseline entry wins unless the targeted step uses `policy: "override"`. Targeted steps with new IDs are appended after the baseline. In multi-repo plans, each targeted step may carry a `repo` field (matching an entry in `affectedRepositories`) to scope it to a specific repository; steps tagged for a different repo are silently dropped when `issue:implement` runs against another repo. When no targeted step carries a `repo` field the plan is treated as a legacy artifact and all steps pass through unchanged, preserving backward compatibility. In plans where at least one step has a `repo` field, steps that lack `repo` are dropped (treat them as unscoped).
