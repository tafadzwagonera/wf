# Commands

## Issue API

The issue API is a suite of commands for the full ticket lifecycle: fetch → plan → implement → review → commit. Commands prefixed with `issue:` are focused steps; `issue` orchestrates them together.

---

### `wf issue:fetch <ticket-key>`

<!-- BEGIN GENERATED COMMAND DOCS: issue:fetch -->
Fetch ticket description from a tracker. NB: This command will override the locally generated artifact with the ticket description fetched from the specified tracker

```bash
# Use a scoped Jira token for this run
wf issue:fetch PROJ-2971 --jira-api-mode scoped

# Fetch ticket from primary tracker
wf issue:fetch PROJ-2971

# Specify tracker and format
wf issue:fetch PROJ-2971 --tracker jira --format md
```

**Options:**

| Flag | Description |
| ---- | ----------- |
| `--dry-run` | Preview the fetch operation without making changes |
| `-f, --format <format>` | Output format (json\|md\|yaml\|yml) - default: md |
| `--jira-api-mode <legacy|scoped>` | Override Jira API mode for this run |
| `-r, --repos <repos...>` | Space-separated repositories; only the first repo is used and additional repos are ignored with a warning. Names resolve from cwd, a sibling directory, then $WF_REPOS_DIR (default: $HOME/Apps, Projects, apps, projects). Optional inside a repos dir where cwd is the anchor, otherwise the first repo is the anchor and is confirmed. |
| `-s, --silent` | Suppress decorative output and interactive prompts. Emits only the file path for piping |
| `-t, --tracker <tracker>` | Target tracker (jira\|github\|bitbucket) |
<!-- END GENERATED COMMAND DOCS: issue:fetch -->

**Output:** saves to `./<tracker>/<ticket-key>.<format>` (e.g., `./jira/PROJ-2971.md`).

---

### `wf issue:plan`

<!-- BEGIN GENERATED COMMAND DOCS: issue:plan -->
Plan ticket implementation from a local artifact or repo-scoped custom artifact. If a local artifact is not found, the command will attempt to fetch it from the primary tracker. Use --force to fetch and recreate artifacts. Repo-scoped planning inspects prior plan artifacts anywhere under ~/.wf/<repo>/**/* (from a git worktree, also ~/.wf/<source-repo>/**/*) and correlates them by keyword similarity so planning prompts can reuse earlier implementation context. Planning prompts include detected repository test conventions and ecosystem-specific verification guidance so generated steps match local test patterns and only reference allowed command forms. Node verification commands use the detected package manager: npm uses `npm run <script> -- <args>`, yarn uses `yarn <script> <args>`, pnpm uses `pnpm run <script> <args>`, bun uses `bun run <script> <args>`, and deno uses `deno task <script> <args>`; the same syntax is used by validation and retry guidance. When a design system is detected, observed element class conventions (e.g. h1–h6 heading classes, grid-gap token choices, responsive grid-cols breakpoint tiers mined from real .vue/.tsx files) are included in the plan prompt; the design-system block is omitted for non-UI tickets so the prompt stays focused. Existing components and composables whose names share significant vocabulary with the ticket are surfaced in the plan prompt as reuse candidates so the planner can reference them before creating new files; repos that place UI files outside `app/components` or `app/composables` receive no candidates. Generated plans are semantically validated before they are saved: wf retries once with explicit repair feedback when a draft omits rename targets, uses a non-allowlisted verification command, or contradicts detected test conventions. wf also retries once when a draft dispatches fewer `wf-investigator` sub-agents than its risks need: the retry asks the planner to dispatch the cheap read-only `wf-investigator` sub-agent for their evidence, one per high-severity risk, one shared by the medium-severity risks and one for all the low-severity risks (observable on the Claude CLI, Claude Agent SDK, OpenAI Agent SDK and Codex CLI backends). The first plan attempt is already told this per-band count, so the retry is only a fallback. When the first attempt reports a provider session, the retry continues that session instead of starting over, so it keeps what the first attempt already read and does not resend the skills it loaded. Repositories after the first in `--repos` are readable by the planner as read-only context; `--custom-plan` still uses only the first. Steps that delete, drop, remove, replace or rename a backticked term also need a case-insensitive zero-match verification command such as `bash -c '! git grep -I -i -q -F <term>'` (or a `needle-search-required` waiver); a missing or `\\b`-only check triggers one repair retry and only a violation surviving the retry is reported as a quality risk. A step that writes a spec with a mocked collaborator must also state that the collaborator is asserted called after the act step (or carry a `test-call-assertion-required` waiver); the same retry rule applies, and a rename or move step without its replacement target follows it too (waiver id `rename-target-required`). Each plan step is an object with a `description` and an optional `intent`: the planner is told to emit an intent only for steps that prescribe a literal (a call chain, signature, regex or test name), phrased as a goal checkable from the diff; legacy artifacts with flat string `steps` are converted to intent-less step objects on load, artifacts carrying the retired `stepIntents` array are rejected with a migration error, and markdown artifacts store each intent as an `Intent:` line directly under its numbered step. The planner is told to search the needle case-insensitively across the whole repository, including docs, specs, config, env files and CI, and may mark orphaned files it deletes with the `to-delete` file status (rejected in affectedFilesContext). A step that names two config keys (backticked or quoted, starting with `ai.`, `stages.`, `git.` or `figma.`) with the same final segment, or that adds a `resolve*`, `get*`, `pick*`, `select*` or `build*` function, is checked against the repository with `git grep`; when an existing resolver in a file the plan does not list already reads those keys or defines that name, the plan records a `duplicate-resolver` risk ("reuse <name> in <file>:<line>, or state why it cannot be reused") without a repair retry. The lookup is skipped when no repository directory is known and fails open on any git error. Targeted verification commands are interpreted as repo-root-relative: redundant `cd <repo>` prefixes are normalized away, while commands that change directories outside the selected repository are rejected. When `--figma` is passed or `stages.plan.figma` is `true`, Figma frame links found in the ticket description or acceptance criteria are extracted with their full query strings (including `?node-id=` parameters) and stored in the plan manifest, enabling Figma REST API design context injection during a later `issue:implement --figma` run and `issue:review --figma` run. When no inline Figma links are found but a design system is detected in the repo, an interactive prompt asks for frame links in TTY sessions; links supplied this way are stored in the manifest but are not threaded into the AI generation context.

```bash
# Create a custom feature plan from a markdown artifact
wf issue:plan --action feature --custom-plan bar.md

# Prefer the repo-scoped custom artifact when a repo is supplied (only the first --repos value is used with --custom-plan)
wf issue:plan --action feature --custom-plan bar.md --repos repo-a

# Plan a fix for a ticket
wf issue:plan -k PROJ-2971 --action fix

# Plan against a repo so prior plan artifacts feed plan correlation
wf issue:plan -k PROJ-2971 --action fix --repos repo-a

# From a repo inside a repos dir the current directory is the anchor; --repos adds secondary repos
cd ~/Projects/repo-a && wf issue:plan -k PROJ-2971 --action fix --repos repo-b

# Force re-fetch before planning
wf issue:plan -k PROJ-2971 --action fix --force --tracker jira

# Extract Figma links from ticket and store in plan manifest
wf issue:plan -k PROJ-2971 --action fix --figma

# Inject local design screenshots during planning (no-arg: scans ~/.wf/<repo>/<ticketKey>/)
wf issue:plan -k PROJ-2971 --action fix --ui-design-screenshots

# Inject explicit screenshots; paths stored in plan artifact and re-read at review time
wf issue:plan -k PROJ-2971 --action fix --ui-design-screenshots hero.png card.webp

# Print what the detectors concluded about the repo (read-only; no --action, ticket fetch or plan artifact)
wf issue:plan --detect

# Save the package manager and conventions report as JSON to ~/.wf/repo-a/<YYYY-MM-DD>-detect.json
cd ~/Projects/repo-a && wf issue:plan --detect pm repo-conventions --save -f json

# Write the detection report to an explicit file instead (cannot be combined with --save)
wf issue:plan --detect test-infra --output /tmp/test-infra.md
```

**Options:**

| Flag | Description |
| ---- | ----------- |
| `-a, --action <action>` | Resolution action (feature\|fix\|investigate); required unless --detect is used |
| `-c, --custom-plan <source.md>` | Custom markdown source artifact to synthesize into a canonical plan (mutually exclusive with --ticket-key) |
| `--detect [kinds...]` | Read-only: print what the detectors concluded about the anchor repo, then exit without a ticket fetch, an AI call or a plan artifact. Kinds: prior-plans, repo-conventions, pm, test-infra, ui (default: all). Output format defaults to md; use -f json or -f yaml for one object keyed by kind (pm, repoConventions, testInfra, priorPlans, ui); these formats print no header or progress lines. The ui kind needs -k <key> (local ticket artifact) or -c <plan.md>. A detector that throws is reported under its kind as { error }; exit 1 only when every kind failed. With --detect, --force is accepted but detectors always run fresh. |
| `--dry-run` | Preview the plan operation without making changes |
| `--figma` | Enable Figma link extraction; inline Figma links in the ticket are stored in the plan manifest for use by `issue:implement --figma` and `issue:review --figma`. Overrides `stages.plan.figma` config. |
| `--force` | Force fetch and recreate ticket artifact before planning |
| `-f, --format <format>` | Output format for plan (json\|md\|yaml\|yml) - default: json |
| `--jira-api-mode <legacy|scoped>` | Override Jira API mode for this run |
| `-o, --output <path>` | With --detect, write the rendered detection output to this file path instead of stdout; several kinds are written to one file in the order listed. Cannot be combined with --save; an unusable path (a directory, or under a file) is a validation error |
| `-r, --repos <repos...>` | Space-separated list of repositories affected by this ticket (workspace/repo or repo-name). With --custom-plan only the first repository is used; the rest are ignored with a warning. Optional inside a repos dir where cwd is the anchor, otherwise the first repo is the anchor and is confirmed. Every repository must resolve locally or the command exits with an error. |
| `--save` | With --detect, save the rendered detection output to ~/.wf/<repo>/<YYYY-MM-DD>-detect.<ext> (the extension follows -f: md by default, json, yaml or yml) instead of printing it. Cannot be combined with --output |
| `--session-id <id>` | Resume an AI provider session (e.g. Anthropic sess_*, Claude CLI, Codex CLI, or OpenAI agent response ID) |
| `-s, --silent` | Suppress decorative output and interactive prompts. Emits only the plan path for piping |
| `-k, --ticket-key <key>` | Ticket key to fetch and plan (e.g. PROJ-2971) |
| `-t, --tracker <tracker>` | Tracker to fetch from if local artifact not found |
| `--ui-design-screenshots [files...]` | Local design screenshots (PNG/JPEG/WebP) injected during plan generation; paths stored in the plan artifact for re-use at implement and review time. On the agent and CLI plan backends the paths are also appended to the plan prompt and their directories made readable. Mutually exclusive with --figma. |
<!-- END GENERATED COMMAND DOCS: issue:plan -->

UI design screenshots use the artifact namespace for no-argument scans and keep explicit paths repo-relative by design. See [Artifact Resolution Rules](architecture.md#artifact-resolution-rules).

Targeted verification commands are stored as **repo-root-relative** commands. If the plan generator emits a redundant `cd <selected-repo> && ...`, `issue:plan` normalizes it before writing the artifact. If a targeted check tries to `cd` outside the selected repo, the plan is rejected.

Before a plan artifact is written, `issue:plan` runs a semantic quality gate over the generated JSON. Mechanical violations are repaired in place first: A bare `test -f <path>` run is wrapped as `bash -c 'test -f <path>'`. A missing needle search gets a `bash -c '! git grep -I -i -q -F <term>'` entry. A `create<Name>` factory ending in Mock gets the detected `createMock` prefix (Stub, Fake and Spy factories and other prefixes are left to the AI retry). No needle search is added for an old term that its own new name contains. A rename that only changes letter case adds no needle search. A repair that would add a critical violation is skipped and logged as `plan-stage.auto_repair_reverted`. Every kept repair is logged as `plan-stage.auto_repaired rules=<ids> count=<n>`. wf sends one corrective retry with explicit repair feedback only for violations left after repair, such as a step missing its new name, a verification command outside the detected allowlist, or test guidance that contradicts the repo's detected conventions. Plans that still fail those checks after retry are saved with violations downgraded to the plan's `risks` array (prefixed with `[plan-quality]`, with no `risk` value, so they count at their stated severity) and a yellow warning is printed — the plan is not rejected. The same quality gate also applies when a plan is loaded from disk — via cached-plan reuse (the default unless `--force` is passed) or `--from plan` resume — so that hand-edited or corrupted plans are caught before they reach the implement stage.

When the selected backend returns structured JSON for planning, wf now explicitly asks for minified single-line JSON in both the primary prompt and any CLI retry turn. This reduces token overhead and avoids downstream parsing drift caused by prettified responses.

Custom plan sources follow the artifact repository rules, including absolute-path bypasses, multi-repo filename collision errors, and no cwd fallback. See [Artifact Resolution Rules](architecture.md#artifact-resolution-rules).

When `--repos` points at a local checkout, `issue:plan` inspects `~/.wf/<repo>/**/*` for prior plan artifacts and correlates them by keyword overlap, scored against the smaller keyword set. Matched plans — along with their affected files and source snippets — are forwarded to the planning prompt so it can build on earlier implementation context. Repositories after the first are also readable by the planner as read-only context.

**Output:** saves to `./<tracker>/YYYY-MM-DD-<hash>-<action>-plan.<format>` for both ticket-backed and custom plans. A sidecar `.<format>.sources.json` manifest records the original ticket key or custom source name so `issue:implement` can resolve the artifact later.

### Risk evidence and sub-agents

The retry that asks for sub-agent evidence is described in the [`issue:plan` command help](#wf-issueplan). It fires when the number of `wf-investigator` dispatches is below the number the risks need, not only when it is zero, and the message reads `expected N, saw M`. It is reported under the rule id `risk-evidence-delegation-required`. `issue:review` applies the same check with the rule id `review-evidence-delegation-required` (one dispatch per high or medium issue plus one per file with low issues) and resumes the review session once; a miss that survives is logged and the review is kept. Low risks are included in the retry because a low rating can understate an issue, and every agent-mode retry also carries a standing delegation reminder. A miss that survives the retry is stored in the plan as a `[plan-quality]` risk. Find the dispatches in `~/.wf/logs/agent-<date>.log` under `Sub-agent brief (...)` and `Sub-agent report (...)`. Each plan attempt and review call whose backend reports a count also logs `plan.delegation.count required=N seen=M` or `review.delegation.count required=N seen=M`, so a run that skipped the retry shows why.

---

### `wf issue:review [pr-url]`

<!-- BEGIN GENERATED COMMAND DOCS: issue:review -->
AI-powered code review of local changes, ticket-associated pull requests, or PR diffs. Each review includes nested trace provenance, issue-local suggestions, and diff-aligned inline comment anchors. Ticket-keyed reviews are cached to `<ticket>-review.<format>`, where the format comes from `-f/--format` or `stages.review.outputFormat` (default md); a cached artifact is served regardless of the format it was written in, and regenerating with `--force` under a different format replaces the stale variant so each ticket keeps exactly one review artifact. In `wf issue` multi-repo runs the artifact gains a repo-scope suffix — `<ticket>-<repo-basename>-review.<ext>`, one file per repository — so each repo's cached result is stored independently and the first repository's cached review is never served to subsequent repositories in the same run; standalone `issue:review` never adds the suffix, and mono-repo runs stay unscoped so the artifact shares its stem with the commit-description sidecar. Local reviews are saved to the anchor repo artifact directory only with `--save [custom-plan-stem]`; PR URL reviews are always saved and cached like ticket reviews, under the ticket key the platform API reports in the PR title or source branch (or `pr-<number>` when none is found), so `--save` is a no-op there; `-o/--output` writes an extra copy. The review rubric includes Accessibility (roles, focus states, screen-reader operability), Scope & necessity (replaces the former separate Scope and Necessity criteria), and Pattern grounding (checks flagged patterns against actual codebase conventions before raising an issue) among its default criteria. Approval requires no model veto (the reason is recorded in `approvalReason`) and no verified non-documentation `high` or `medium` issue with `risk` of 0.2 or above (a missing risk counts as 1, and unverified issues, whose claim the cited evidence does not back, never count); risk-adjusted severity colours the row but does not decide the verdict. Reviews are enriched with detected repo conventions (linter, formatter, language, TypeScript config, framework) and structured verification results; for eligible PR and single-repository reviews, lint, typecheck, and test run live in an invocation-scoped disposable git worktree after the exact reviewed diff is applied, leaving the target repository untouched. Verification records passed, failed, or not-run status and are persisted beside the review in Markdown, JSON, and YAML output. Use `--skip-verification` to bypass it. Blank or blocked AI review responses fail fast with provider-aware diagnostics instead of generic parse errors; Codex CLI schema/configuration rejections preserve the provider detail and are not reported as rate-limit failures. Runs the SonarQube CLI (`sonar analyze secrets` then `sonar analyze`) when `stages.review.sonar` is `true` or `--sonar` is passed; requires `sonar` on PATH and an authenticated `sonar auth status`. Scopes the scan to staged changes when present, otherwise to the merge-base diff against a source branch recovered from `--session-id`, a locally-persisted session for `--ticket-key`, a plan manifest, git reflog, or an interactive prompt, in that order. A bare `--ticket-key` with no matching local session, or any run where no base branch can be resolved, falls back to an unscoped `sonar analyze` and logs a WARN entry to the on-disk log with context `sonar-stage`; a recorded source-branch lookup that fails (for example an unreadable session directory) logs a WARN with the same context and the scan falls back to the development or upstream branch. Findings are reported and logged at WARN with context `sonar-scanner`, and review continues; a clean scan is confirmed too, both on the console and in the persisted log (at INFO), so it stays distinguishable from a scan that never ran; a missing CLI or auth/project misconfiguration continues the review without Sonar findings, leaving other targets in the same run unaffected. That failure warning is always logged at WARN with context `sonar-stage` and is not hidden by `--silent`. Use `--sonar-only` to run only the SonarQube scan for the anchor (first `-r`) repository; it skips AI review, verification, Figma, comments, and chat, prints findings directly, exits 0 for clean or finding-bearing scans, and propagates scan/setup failures through the normal error handler. CLI-backed review sessions send a final human-readable epilogue after parsing the JSON review; Claude CLI forks that epilogue session, while Codex CLI resumes the same session because its JSON exec path has no fork flag. Runs a Figma design-conformance check when `stages.review.figma` is `true` or `--figma` is passed; Figma frame links captured from the ticket description during `issue:plan` are stored in the plan manifest and re-read at review time to fetch design context via the Figma REST API, injecting frame name, dimensions, and screenshot URL into the review prompt so the reviewer model can evaluate visual conformance against the original frames. If all frame fetches fail despite valid links being present, a WARN is written to the on-disk agent log to distinguish network or token failures from the links-absent case. When `--ui-design-screenshots` was passed to `issue:plan` or `issue`, the resolved screenshot paths are stored in the plan artifact; at review time those paths are re-read and handed to the reviewer — base64-encoded as multimodal prompt content for API-backed providers, or as filesystem paths appended to the prompt (with each screenshot directory granted via `--add-dir`) for the Claude CLI backend — so the reviewer can check UI conformance against the original design files. When the review diff exceeds the summarisation threshold (default 80 000 chars), oversized per-file patches are batched into as few CLI calls as possible — grouping files within a 60 000-character chunk budget — rather than one call per file; each batch call returns `=== FILE: <path> ===`-delimited summaries and paths are normalised on both sides to avoid OS separator mismatches. Configure `stages.review.maxDiffLength` (integer ≥ 1) to override the 80 000-character threshold and `stages.review.epilogueTimeoutMs` (integer ≥ 0, default 30 000 ms) to adjust the CLI epilogue spawn timeout. Epilogue failures from `is_error` responses or spawn errors are surfaced in the console log with the first line of the extracted diagnostic so the root cause is visible without opening a log file.

```bash
# Review current repo changes
wf issue:review

# Review current repo changes and save the review to the repo artifact directory
wf issue:review --save -r repo-a

# Replace the default review guidelines while keeping ticket context and Sonar findings
wf issue:review --ticket-key PROJ-2971 --replace-criteria review-guidelines.md --sonar

# Append team-specific guidelines onto the default review rubric instead of replacing it
wf issue:review --ticket-key PROJ-2971 --criteria review-guidelines.md

# Review repo-a with repo-b as read-only context, so a change that breaks a consumer in repo-b is seen
wf issue:review -r repo-a repo-b

# Review a ticket and its associated pull requests for the anchor repo, with another repo as context
wf issue:review --ticket-key PROJ-2971 --tracker jira --repos repo-a repo-b

# Force re-review a ticket in the anchor repo, ignoring cached artifacts
wf issue:review --ticket-key PROJ-2971 --force --tracker jira -r repo-a

# Review a pull request and post review comments with diff-aligned inline anchors
wf issue:review https://bitbucket.org/workspace/repo/pull-requests/160 --comment

# Review a GitHub pull request and post inline review comments
wf issue:review https://github.com/owner/repo/pull/42 --comment

# Review ticket changes with SonarQube and continue on recoverable failures
wf issue:review --ticket-key PROJ-2971 --sonar

# Run only the SonarQube scan and save findings without invoking AI review
wf issue:review --sonar-only -k PROJ-2971 -o sonar-findings.txt

# Sonar-review a chained implement→review run, recovering the source branch from that session
wf issue:review --ticket-key PROJ-2971 --session-id cd336cb2-2c5c-4856-9154-5e397bab1ad6 --sonar

# Skip pre-review verification (lint, typecheck, test) in the target repository
wf issue:review --ticket-key PROJ-2971 --skip-verification

# Save the review and structured verification results as JSON
wf issue:review --ticket-key PROJ-2971 --format json --output review.json

# Resume a provider-backed review session; CLI review sends a human-readable epilogue after parsing the JSON review
wf issue:review --ticket-key PROJ-2971 --session-id 0a075b56-9a9f-4ce0-98c7-c3a49839c084 -r repo-b

# Review with Figma design conformance context fetched from the plan manifest
wf issue:review --ticket-key PROJ-2971 --figma

# Override plan manifest Figma links with explicit frame URLs
wf issue:review --ticket-key PROJ-2971 --figma https://figma.com/design/abc/Page?node-id=1-1
```

**Options:**

| Flag | Description |
| ---- | ----------- |
| `--comment` | Post review as a comment on supported pull requests |
| `--comment-policy` | Enable deterministic new-comment detection, overriding stages.review.commentPolicy config. |
| `--criteria <path>` | Path to a markdown file with additional review criteria to append to the defaults; a relative path resolves from the first --repos repository |
| `--dry-run` | Preview the review operation without making changes |
| `--figma [urls...]` | Enable Figma design-conformance check; optionally pass Figma frame URLs to override the plan manifest. Requires `figma.token` in `wf.config`. |
| `--force` | Force recreate review artifacts, ignoring any cached files |
| `-f, --format <format>` | Output format for --output, --save and the cached ticket review artifact (json\|md\|yaml\|yml) - default: stages.review.outputFormat, then md |
| `--jira-api-mode <legacy|scoped>` | Override Jira API mode for this run |
| `-o, --output <path>` | Save review to file; a relative path resolves inside the anchor repo artifact directory |
| `--replace-criteria <path>` | Path to a markdown file whose criteria replace the default review guidelines entirely; a relative path resolves from the first --repos repository |
| `-r, --repos <repos...>` | Space-separated repositories. The first is the anchor: the repository being reviewed and where config loads from. Every later repository is read-only context the reviewer can search for callers and shared contracts; each must exist locally, and the review stage must run on the agent or cli backend (the standard backend ignores them with a warning). Review every repository with `wf issue -r a b`. Names resolve from cwd, a sibling directory, then $WF_REPOS_DIR (default: $HOME/Apps, Projects, apps, projects) |
| `--save [custom-plan-stem]` | Save the review to the anchor repo artifact directory (~/.wf/<repo>/) with a generated filename. A custom plan stem names it YYYY-MM-DD-<stem>-review.<format> instead of <timestamp>-local-review.<format>. Ticket and PR URL reviews are always cached there, so --save is a no-op for them |
| `--session-id <id>` | Resume an AI provider session (e.g. Anthropic sess_*, Claude CLI, Codex CLI, or OpenAI agent response ID). For --sonar, also looked up as the originating wf session to recover its recorded source branch, ahead of the --ticket-key/plan-manifest/reflog/prompt chain. |
| `-s, --silent` | Suppress decorative output and interactive prompts. Emits only the review artifact path for piping |
| `--skip-verification` | Skip pre-review verification (lint, typecheck, test) in the target repository |
| `--sonar` | Enable the SonarQube CLI scan, overriding stages.review.sonar config |
| `--sonar-only` | Run only the SonarQube CLI scan of the anchor (first -r) repository (implies --sonar) and exit; skips AI review, verification, Figma, comments, and chat. Findings print and exit 0; scan or setup failures exit 1. |
| `-k, --ticket-key <key>` | Ticket key to review (e.g. PROJ-2971) |
| `-t, --tracker <tracker>` | Tracker (jira\|github\|bitbucket) used to resolve a ticket source; defaults to the configured primary tracker |
<!-- END GENERATED COMMAND DOCS: issue:review -->

Mono-repo review artifacts written between commit `cc05b4a0` and this fix carry a redundant repo-scope suffix (`<stem>-<repo-basename>-review.md`) that desynchronises them from their unscoped commit-description sidecars. To drop the suffix from existing artifacts under `~/.wf` (multi-repo sets and name collisions are detected and left untouched), run:

```bash
ts-node -r tsconfig-paths/register scripts/migrate-mono-repo-review-scope.ts --dry-run
# then rerun without --dry-run; --root <dir> targets a different wf home
```

Accepts three source modes:

| Source                 | Description                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| _(none)_               | Review staged/unstaged changes in the current repo, or all repos listed in `--repos`                                            |
| `--ticket-key ABC-123` | Fetch ticket context and review associated pull requests; `--repos` provides remote PR-discovery hints and local fallback roots |
| `https://github.com/…` | Fetch and review a GitHub or Bitbucket pull request                                                                             |

When `--ticket-key` is supplied, `issue:review` fetches ticket context from the configured tracker, then fans out PR discovery across registered adapters that have explicit credentials in `wf.config.*`. It reviews matching PR diffs first, in deterministic order, and the trace output uses nested call stacks plus frame-aligned state transitions so downstream dependencies and variable changes stay visible together.

**Staged file exclusions:** before computing the diff for review, `issue:review` stages all local changes while automatically excluding wf tooling artifacts: `.wf/**` runtime directories, `wf.config.{js,mjs,ts,mts,yaml,yml}` files, and `dist/` build output. These files are created by wf itself inside target repos and are not part of the ticket's code changes.

`--repos` serves two roles in ticket mode:

- it provides the remote repository hints used for PR discovery
- when the same repositories exist locally, it also defines the local roots for fallback review

If no `--repos` value is supplied and adapters cannot determine a remote repository on their own, the command now exits with an actionable error instead of guessing from the current directory.

If `--repos` is supplied for ticket review but a listed repository is not available as a local path, sibling directory, or entry under a repos directory (`WF_REPOS_DIR`), remote PR review can still succeed. However, if no PR is found, the command now exits with an actionable error instead of falling back to reviewing the current directory.

`--criteria <path>` appends a markdown file's guidelines onto the default review rubric; `--replace-criteria <path>` uses only the file's guidelines instead (the two flags are mutually exclusive). Either way, ticket context and any Sonar findings are still threaded into the review prompt so switching criteria never discards the review signal gathered earlier in the run. The criteria file is parsed by heading: each `#`/`##` line sets the section context for the bullets that follow, each `-`/`*`/`1.` bullet becomes one guideline prefixed with its nearest heading, and a bullet's wrapped continuation lines (indented, no leading marker) are rejoined into that same guideline rather than becoming separate entries — so a file with `## Section` headers and hand-wrapped prose bullets parses the same as one written with single-line bullets and no headings.

The SonarQube CLI (`sonar analyze secrets` then `sonar analyze`) runs when `stages.review.sonar` is `true` or `--sonar` is passed; requires `sonar` on PATH and an authenticated `sonar auth status`. The scan scopes to staged changes when present, otherwise to the merge-base diff against a source branch recovered from `--session-id`, a locally-persisted session for `--ticket-key`, a plan manifest, git reflog, or an interactive prompt, in that order; a bare `--ticket-key` with no matching local session, or any run where no base branch can be resolved, falls back to an unscoped `sonar analyze` and logs a WARN entry to the on-disk log with context `sonar-stage`; a recorded source-branch lookup that fails (for example an unreadable session directory) logs a WARN with the same context and the scan falls back to the development or upstream branch. Findings are reported and logged at WARN with context `sonar-scanner`, and review continues; a clean scan is confirmed too, both on the console and in the persisted log (at INFO), so it stays distinguishable from a scan that never ran; a missing CLI or auth/project misconfiguration continues the review without Sonar findings — when a ticket has multiple associated pull requests, the remaining targets are still reviewed. That failure warning is always logged at WARN with context `sonar-stage` and is not hidden by `--silent`. Use `--sonar-only` to run just the SonarQube scan for local repositories, print or save the findings, and skip AI review, verification, Figma, PR comments, and follow-up chat.

The current review output keeps `Call Stack` and `State Transition` in the same order before any trailing unmatched `Suggestions`, with `Approval Status` after `Suggestions`. Paired model suggestions now render directly under their corresponding issues in terminal output, exported text, workflow artifacts, and PR summary comments. Each trace section includes explicit provenance text so the output says whether the trace is evidence-based from an agent or CLI backend, best-effort from the standard completion path, or unavailable. The `Call Stack` section renders as a nested tree of concrete frames, and `State Transition` is a frame-aligned tree that mirrors the call stack (a flat path stays flat), listing the variables observed at each frame (`captured`) and the values that changed since the previous frame (`changes`). Both are named-entry arrays (`{name, value}` and `{name, before, after}`) so provider-enforced schemas keep them; older record-shaped output is still accepted and normalised. On the agent and Claude CLI backends, the reviewer may delegate trace construction to parallel read-only sub-agents (the `Task` tool is allowed for the review and plan stages only): one walks the call stack from each changed entry point, one records state captures and mutations along those frames, and one hunts execution-flow anomalies such as dead or unreachable code, impossible states, and contradictory guards. Every frame or anomaly a sub-agent reports must cite `file:line` evidence; unevidenced claims are discarded, and substantiated anomalies surface as review issues with file, line, severity, and risk. Backends without a sub-agent tool (standard completions, Codex CLI) perform the same tracing inline. Every candidate issue is treated as a working hypothesis and validated against the actual code before it is reported; each surviving issue may carry an `evidence` array of `{file, line, note}` citations, shown as an `Evidence:` line in terminal output, the `--output` report and the saved review artifact (PR comments stay terse). Each citation carries a `quote` (the exact text of the cited line); wf checks it against the local working tree, corrects the line number to the nearest line within ten lines that holds the quote, and drops citations whose quote is missing, not found, or whose file cannot be read (logged at WARN with context `review-stage`).

`wf issue:review -r repo-a repo-b` reviews `repo-a` and lets the reviewer read `repo-b` as read-only context, so a change in `repo-a` that breaks a consumer in `repo-b` is visible. Every later repository must exist locally, otherwise the command exits with a validation error before any agent starts. How the anchor is chosen, including the confirmation prompt, is described in [Anchor Repository Resolution](architecture.md#anchor-repository-resolution). To review every repository, use `wf issue -r repo-a repo-b`, which writes one review per repository. After each repository's review, `wf issue` offers a menu to resolve all issues, resolve only high and medium issues, discuss the review, or exit; resolving plans and applies a fix on the current branch, re-reviews, and asks again.

After displaying the review, an interactive TTY session offers **Discuss the review** and **Exit stage**. Discussion allows follow-up questions and returns to the menu when chat ends; Exit stage completes the review. The conversation is persisted next to the review's ticket or plan artifacts: `~/.wf/<repo>/<tracker>/<ticket-key>-conversation.json` for ticket-based reviews (`-k`) and `~/.wf/<repo>/review-conversation.json` for ticket-less reviews. The prompt is suppressed in `--silent` mode and non-interactive (no TTY) sessions. Follow-up chat honours the same stage config as the review or plan that preceded it: when `stages.review.backend` (or `stages.plan.backend`) is `'agent'` or `'cli'`, each chat turn routes through the agent SDK's native multi-turn session or the Claude CLI headless mode respectively; otherwise it routes through standard completions with the correct stage-level provider and model.

Conversation location and edit access for `wf issue` chats and `wf issue-review` chats:

- Conversations live next to their ticket or plan artifacts. Custom-plan conversations (`-c <plan>.md`) are saved to `~/.wf/<repo>/<key>-conversation.json`; ticket-based conversations are saved to `~/.wf/<repo>/<tracker>/<key>-conversation.json`.
- Interactive chat can edit repository files and workflow artifacts (edits are auto-accepted) on the Claude CLI and Anthropic agent SDK backends. Codex CLI chat and the OpenAI agent SDK chat path remain read-only. Non-chat passes (review summarisation, step assessment, plan generation) stay read-only or in plan mode. The CLI chat tool list includes `Skill`; the SDK chat tool list does not.
- Custom-plan conversations saved before this change at `~/.wf/<repo>/<tracker>/<key>-conversation.json` are no longer found, so a fresh conversation starts. To carry one forward, run `mv ~/.wf/<repo>/<tracker>/<key>-conversation.json ~/.wf/<repo>/`; it re-saves in place on the next turn.
- The legacy `~/.wf/<repo>/review-conversation.json` was shared by every standalone review and cannot be attributed to a ticket. Ticket-less reviews keep using it; ticket-based review chats start fresh under `<tracker>/<ticket-key>-conversation.json`.

When `--comment` is used on a pull request, inline review comments use destination-side changed diff lines. If the model returns the wrong changed line but the issue text clearly references a different changed line in the same file, wf prefers the stronger semantic match first. Otherwise, if the model returns an invalid changed line for a file, wf remaps it to the nearest changed destination-side line in that file before posting. If the file has no usable destination-side changed line, wf omits the inline line anchor instead of posting an invalid one.

---

### `wf issue:create [input]`

<!-- BEGIN GENERATED COMMAND DOCS: issue:create -->
Create tickets from standardized input (file or stdin); Jira live runs enforce the ADF safety gate. `stages.create` is verification-only and rejects provider, model, backend, or skills configuration. Internal-only sections (`### Unit Test Scope`, `#### Dependencies`, `### Risks & Assumptions`, `### Affected Repositories`, `#### References`) are stripped before posting. Both `--dry-run` and live creates run the ADF safety analysis.

```bash
# Create ticket from JSON on primary tracker
wf issue:create ticket.json

# Create on a specific tracker and override the Jira project
wf issue:create ticket.md --tracker jira --ticket-project PROJ --type story

# Create Jira ticket with project-specific priority resolution
wf issue:create ticket.md --tracker jira --ticket-project PROJ --priority medium

# Dry-run a repo-scoped generated Jira artifact to inspect the ADF safety verdict before creation
wf issue:create 2026-05-12-d38b5be9-ticket-description.md --ticket-project PROJ -r service-b --dry-run

# Live smoke-test a Jira description update using a generated artifact; --live requires --confirm-live-update and shows a y/N prompt before the PUT
yarn test:manual issue-update-jira-adf.smoke PROJ-3092 --description-file /Users/{username}/.wf/service-b/jira/2026-05-13-3d6f5adb-ticket-description.md --live --confirm-live-update
```

**Options:**

| Flag | Description |
| ---- | ----------- |
| `--dry-run` | Validate without creating - preview only |
| `-f, --format <format>` | Input format (json\|md\|yaml\|yml) - overrides file extension detection; required when reading from stdin |
| `--jira-api-mode <legacy|scoped>` | Override Jira API mode for this run |
| `--priority <priority>` | Override normalized ticket priority (highest\|high\|medium\|low\|lowest); Jira resolves it to an allowed project value |
| `-r, --repos <repos...>` | Space-separated repositories; only the first repo is used for artifact lookup and others are ignored with a warning. Names resolve from cwd, a sibling directory, then $WF_REPOS_DIR (default: $HOME/Apps, Projects, apps, projects) |
| `-s, --silent` | Suppress decorative output and interactive prompts. Emits only the ticket key for piping |
| `--ticket-project <project>` | Project key (Jira) or repository (Bitbucket: workspace/repo) - overrides input file |
| `--tracker <tracker>` | Target tracker (jira\|github\|bitbucket) - default from config |
| `-t, --type <type>` | Issue type (task\|bug\|story\|todo) - overrides input file |
<!-- END GENERATED COMMAND DOCS: issue:create -->

When creating Jira tickets, `wf` resolves the requested priority against Jira create metadata for the target project and issue type. Exact allowed names win first; otherwise normalized values such as `medium` can resolve to project values such as `Minor`. If priority is hidden from the create screen or Jira still rejects it, `wf` creates the ticket without a priority field. Priority metadata fetch failures now emit a WARN log and fall back gracefully rather than silently swallowing errors.

For Jira, `issue:create` converts generated Markdown descriptions into Jira ADF before sending the create request. Inline Markdown delimiters in plain-text fields such as summaries are stripped. Before ADF conversion, the write path normalises embedded Jira wiki markup: `{code:lang}...{code}` and `{noformat}...{noformat}` blocks at the start of a line become fenced code blocks, consecutive `# item` lines become numbered lists, `* item` bullets become `- item`, and `{{text}}` becomes inline code. Mid-line prose references to these patterns are preserved as literal text. Before conversion, internal-only sections (`### Unit Test Scope`, `#### Dependencies`, `### Risks & Assumptions`, `### Affected Repositories`, `#### References`) are stripped from the description. In non-silent mode the command logs which sections were removed. Both `--dry-run` and live creates run the same ADF safety analysis: suspicious markers and empty descriptions are surfaced at preview time rather than only at submit time.

---

### `wf issue:generate <sources...>`

<!-- BEGIN GENERATED COMMAND DOCS: issue:generate -->
Generate ticket descriptions from local files, repo-scoped artifacts via --repos, URLs, or ticket keys. Tracker browse URLs (e.g., https://<org>.atlassian.net/browse/<KEY>) are automatically detected and fetched via the tracker REST API instead of scraping HTML; self-hosted instances are supported when atlassian.baseUrl is configured. Local .md, .json, .yaml, and .yml files that parse as tickets are imported as tickets; files that are not recognized as ticket-formatted content remain plain file sources. Repo-scoped generation inspects prior plan artifacts anywhere under ~/.wf/<repo>/**/* and correlates them by keyword similarity so synthesis prompts can reuse earlier implementation context. When multiple repos are supplied, the synthesis prompt also compares repo conventions, including linter and formatter rules, and git-hook tools across checkouts. AI synthesis always runs on every source to enrich and standardize the output. The AI is instructed to return a structured JSON object (title, type, priority, description) that is validated against the ticket schema before conversion to the requested output format. When agent or CLI backends are used, the provider session ID is threaded across oversized-source summarisation, clarification, and synthesis so all calls share coherent context. Generated output enforces formal writing conventions (concise prose, no contractions, active voice, British English) before display or save. Blank AI generate-stage responses fail fast with provider-aware diagnostics. Can use an agent backend when stages.generate.backend is set to agent

```bash
# Generate ticket from a URL
wf issue:generate https://example.com/spec

# Generate from a tracker browse URL (fetches via REST API, not HTML)
wf issue:generate https://example.atlassian.net/browse/PROJ-3371 --type bug -r service-a

# Generate from a Slack thread permalink with query params
wf issue:generate "https://workspace.slack.com/archives/C0123456789/p1700000000000000?thread_ts=1700000000.000000&cid=C0123456789"

# Generate from a repo-scoped artifact (requires -r, --repos)
wf issue:generate dummy-feature.md -r repo

# Generate with repo context so prior plan artifacts inform plan correlation
wf issue:generate ./requirements.md -r repo --save

# Generate with multiple repos so repo conventions, formatter rules, and git hooks are compared across checkouts
wf issue:generate ./requirements.md -r primary-repo secondary-repo --save

# Save with overridden title
wf issue:generate ./requirements.md --title "Add OAuth2" --save

# Silent mode: pipe generated ticket directly into issue:create
wf issue:generate ./spec.md -s | wf issue:create

# Silent mode: pipe saved artifact path to issue:create
wf issue:generate ./spec.md --save --silent | xargs wf issue:create
```

**Options:**

| Flag | Description |
| ---- | ----------- |
| `--dry-run` | Preview the generate operation without making changes |
| `-f, --format <format>` | Output format (json\|md\|yaml\|yml) - default: md |
| `--jira-api-mode <legacy|scoped>` | Override Jira API mode for this run |
| `-o, --output <path>` | Output file path - default: stdout |
| `--priority <priority>` | Override ticket priority (highest\|high\|medium\|low\|lowest) |
| `-r, --repos <repos...>` | Space-separated repositories; the first repo anchors artifact storage and read context, remaining repos provide additional read context for the AI. Names resolve from cwd, a sibling directory, then $WF_REPOS_DIR (default: $HOME/Apps, Projects, apps, projects). Optional inside a repos dir where cwd is the anchor, otherwise the first repo is the anchor and is confirmed. |
| `--save` | Save generated ticket to tracker directory |
| `-s, --silent` | Suppress decorative output and interactive prompts (clarification, disambiguation). Emits only file paths (with --save/--output) or raw ticket content for piping |
| `-t, --title <title>` | Override generated title with custom title |
| `-t, --tracker <tracker>` | Tracker for ticket sources (jira\|github\|bitbucket) |
| `--type <type>` | Override ticket type (task\|bug\|story\|epic) |
<!-- END GENERATED COMMAND DOCS: issue:generate -->

Generated artifacts are saved with a sidecar manifest file named `YYYY-MM-DD-<hash>-ticket-description.sources.json` in the same directory. Use `wf issue:generate:lookup <hash>` to print the original source list. The AI is instructed to return a structured JSON object — `title`, `type`, `priority`, and `description` — which is validated against the ticket schema before conversion to the requested output format (`md` by default); invalid or empty responses are rejected with provider-aware diagnostics rather than silently producing malformed output. OpenAI-compatible structured-output schemas are normalized at the integration boundary for strict mode: unsupported metadata is removed, optional object properties become nullable required properties, and record-like schemas are made strict; schemas whose root is not a JSON Schema object (e.g. an array or primitive) throw a config-category error before any network request is made, at both the completions adapter and Agents SDK boundaries, and Codex CLI stage structured output is routed through the same normalization path. Native Anthropic output formats remain unchanged. Generated `issue:generate` output enforces formal writing conventions before serialisation: contractions are expanded to their formal equivalents (a wider contraction map covers `didn't`, `hasn't`, `we'd`, and similar forms), and the prompt instructs the model to produce concise prose using active voice, third-person perspective, formal British English spelling, and no informal language. The contraction gate fires after the artifact is persisted, so the file is always written before the warning is emitted. When agent or CLI backends are used, the provider session ID is threaded from oversized-source summarisation through the clarification pass into the final synthesis call, so all three stages share a single coherent conversation context.

Tracker browse URLs (e.g. `https://<org>.atlassian.net/browse/<KEY>`) are automatically detected and fetched via the tracker REST API instead of scraping the HTML page. Self-hosted instances are supported when `atlassian.baseUrl` is configured; without it, only `*.atlassian.net` domains are recognised. Non-browse URLs on the same domain (Confluence, board, sprint) fall through to the generic URL handler.

When `--repos` is provided, filename-only local sources are resolved against the repo-scoped artifact directory first, then the live checkout path. Without `--repos`, bare filenames are resolved against `~/.wf/<cwd-basename>/` (the artifact directory inferred from the current working directory). If the file is not found there, the command tells you to retry with `--repos <repo>`. This deliberate local-source variant is described in [Artifact Resolution Rules](architecture.md#artifact-resolution-rules). When the first `--repos` entry resolves to a local checkout, `issue:generate` also bootstraps AI provider and stage config from that repository before command execution.
Repo-scoped generation also inspects `~/.wf/<repo>/**/*` for prior plan artifacts and correlates them by keyword overlap, scored against the smaller keyword set. Matched plans — along with their affected files and source snippets — are injected into the synthesis prompt so generated tickets can reflect earlier implementation steps and risks.
Slack permalinks that include query parameters should be quoted when invoked from shells such as `zsh` or `bash`.

In interactive mode (TTY, no `--silent`), the command performs a pre-synthesis clarification pass: the AI identifies unaddressed ambiguities, assumptions, or risks in the sources, and prompts the user to answer them before generating the ticket. Sources that already acknowledge their own risks and assumptions are not re-surfaced. The `--silent` flag suppresses all decorative output and interactive prompts, emitting only file paths (with `--save`/`--output`) or raw ticket content suitable for piping.

---

### `wf issue:commit [options]`

<!-- BEGIN GENERATED COMMAND DOCS: issue:commit -->
Create a git commit with an AI-generated message. Use -k for the ticket key, or the key is auto-detected from the branch name. When -k differs from the branch-embedded ticket key, warns and prompts to pick a value interactively, or fails hard with both keys shown when non-interactive; --dry-run only warns. Fails hard if .gitignore is staged. Blank AI commit responses fail fast with provider-aware diagnostics. When a code review or plan artifact already exists for the ticket, its summary is used to scope the commit message automatically. Use --source <plan-stem|ticket-key> to point at a specific review artifact; the lookup probes the tracker directory first, then the custom directory, and finds the artifact in any supported format (json|md|yaml|yml). When no exact artifact matches, the plan manifests (.sources.json) in both directories are matched by ticket key, custom plan name, source name, hash, or plan stem and the matched plan's review artifact is used (a token matching several plans logs a warning and is skipped); then the tracker and custom directories are scanned for date-prefixed variants (YYYY-MM-DD-<token>-review.<ext> or the running repository's scoped YYYY-MM-DD-<token>-<repo-basename>-review.<ext>; other repositories' scoped artifacts are ignored) and the newest by mtime wins on ambiguity with a warning. When no fresh diff-grounded commit description exists for the staged diff, one is generated inline. When running from source, use yarn start issue:commit --conventional.

```bash
# AI-generated commit message
wf issue:commit -k PROJ-2971

# Run from source with conventional commits enabled
yarn start issue:commit --conventional

# Force conventional format
wf issue:commit -k PROJ-2971 --conventional --tracker jira

# Use the review artifact of a custom plan file
wf issue:commit --source plan.md

# Use the review artifact of a ticket
wf issue:commit --source PROJ-2971

# Use the review artifact of a custom plan resolved via its manifest name
wf issue:commit --source 2026-10-19-reviewer-country-filter
```

**Options:**

| Flag | Description |
| ---- | ----------- |
| `--conventional` | Force conventional commits format |
| `--dry-run` | Preview the commit operation without making changes |
| `--jira-api-mode <legacy|scoped>` | Override Jira API mode for this run |
| `-m, --message <message>` | Manual commit message (bypasses AI generation) |
| `-r, --repos <repos...>` | Space-separated repositories; only the first repo is used and additional repos are ignored with a warning. Names resolve from cwd, a sibling directory, then $WF_REPOS_DIR (default: $HOME/Apps, Projects, apps, projects) |
| `--session-id <id>` | Resume a wf session by UUID (persisted to ~/.wf/state/sessions/) |
| `-s, --silent` | Suppress decorative output; emits no header |
| `--source <token>` | Plan file or ticket key selecting the commit description source: when omitted, the description is derived from the changeset retrieved by git diff; when provided, it comes from the commit description artifact associated with <token> — probes the tracker directory, then the custom directory, matching any supported artifact format (json\|md\|yaml\|yml); when no exact artifact matches, plan manifests (.sources.json) in both directories are matched by ticket key, custom plan name, source name, hash, or plan stem and the matched plan's review artifact is used (a token matching several plans logs a warning and is skipped); then both directories are scanned for date-prefixed variants (YYYY-MM-DD-<token>-review.<ext> or the running repository's YYYY-MM-DD-<token>-<repo-basename>-review.<ext>; other repositories' scoped artifacts are ignored) and the newest by mtime wins on ambiguity with a warning |
| `-k, --ticket-key <key>` | Ticket key for the commit (e.g. PROJ-2971); validated against the branch-embedded ticket key |
| `-t, --tracker <tracker>` | Tracker (jira\|github\|bitbucket) |
<!-- END GENERATED COMMAND DOCS: issue:commit -->

**Branch detection:** ticket keys are extracted from the branch name using the pattern `[A-Z]+-\d+`, which anchors at the first uppercase letter — so lowercase prefixes are skipped rather than absorbed (e.g., `feature/PROJ-2971__add-oauth` → `PROJ-2971`, `fixPROJ-4061-show-review-title` → `PROJ-4061`).

**Staged file exclusions:** when no files are pre-staged, `issue:commit` stages all local changes while automatically excluding wf tooling artifacts: `.wf/**` runtime directories, `wf.config.{js,mjs,ts,mts,yaml,yml}` files, and `dist/` build output. If `.gitignore` is already staged or explicitly included, `issue:commit` fails hard instead of creating a commit. These are tooling inputs created by wf inside target repos and should never appear in ticket commits.

**Commit scope summary:** with a ticket key resolved, `issue:commit` looks for an existing `issue:review` artifact for that ticket and uses its summary to scope the commit message; if none exists, it falls back to a matching prior `issue:plan` artifact on disk. Within the full `issue` workflow, the plan already resolved for that run takes priority over any other on-disk plan for the same ticket. When a summary is found this way, `issue:commit` prints "Using scope summary from prior review/plan".

---

### `wf issue:pr [ticket-key]`

<!-- BEGIN GENERATED COMMAND DOCS: issue:pr -->
Create a pull request from a plan artifact (auto-detects ticket from branch).

```bash
# Create a PR from the ticket's plan, resolved via its artifact manifest
wf issue:pr PROJ-2971

# Narrow to the fix plan when the ticket has plans for more than one action
wf issue:pr PROJ-2971 --action fix

# Dry-run to preview PR title and body
wf issue:pr PROJ-2971 --dry-run
```

**Options:**

| Flag | Description |
| ---- | ----------- |
| `-a, --action <action>` | Resolution action type (feature\|fix\|investigate). Narrows the plan match when the ticket has multiple plans |
| `-b, --base <base>` | Target branch for the PR (default: main) |
| `--dry-run` | Preview the PR creation without making changes |
| `-r, --repos <repos...>` | Space-separated repositories; only the first repo is used and additional repos are ignored with a warning. Names resolve from cwd, a sibling directory, then $WF_REPOS_DIR (default: $HOME/Apps, Projects, apps, projects) |
| `-s, --silent` | Suppress decorative output and interactive prompts. Emits only the PR URL for piping |
| `-t, --title <title>` | Override the PR title |
| `-t, --tracker <tracker>` | Tracker (jira\|github\|bitbucket) |
<!-- END GENERATED COMMAND DOCS: issue:pr -->

---

### `wf issue [plan-token]`

Orchestrate the full issue workflow in a single command. Runs any contiguous range of stages: `fetch → plan → implement → review → commit`. `--session-id` resumes saved workflow metadata and rejects a redundant positional plan token.

```bash
# Full workflow from scratch (--from defaults to fetch with -k)
wf issue -k PROJ-2971 --action fix

# Resume from plan and run through review
wf issue -k PROJ-2971 --from plan --to review --action fix

# Resume from implement (auto-discovers existing plan)
wf issue -k PROJ-2971 --from implement

# Resume from a hashed plan artifact without --action (--from defaults to implement)
wf issue 2026-05-04-1a2b3c4d-fix-plan.json --to review

# Custom plan (--from defaults to plan)
wf issue --custom-plan dummy-plan-1.md --action fix

# Custom plan across repos: the source is read from ~/.wf/repo-a/ only; repo-b stays an execution context
wf issue --custom-plan dummy-plan-1.md --action fix --repos repo-a repo-b

# Resume a saved workflow session without restating source flags
wf issue --session-id 550e8400-e29b-41d4-a716-446655440000

# Force refresh even when local artifacts already exist
wf issue -k PROJ-2971 --from fetch --action fix --force

# Silent run: no decorative output or prompts, artifact paths only
wf issue -k PROJ-2971 --from fetch --action investigate --silent

# Bitbucket with repos override
wf issue -k 123 --from fetch --to review --action fix \
  --tracker bitbucket --repos myworkspace/myrepo

# Multi-repo: implement stage runs once per repo in sequence
wf issue -k PROJ-3070 --from implement --action feature -r service-b service-a

# Preview the full workflow without making changes
wf issue -k PROJ-2971 --from fetch --action fix --dry-run

# Run with SonarQube scan during the REVIEW stage
wf issue -k PROJ-2971 --from implement --sonar

# Extract Figma links at plan time and run design-conformance checks at implement and review time
wf issue -k PROJ-2971 --from fetch --action fix --figma
```

When the range includes `implement` but ends before `commit` (for example `--to review`), wf commits any leftover changes at the end if the plan is low or medium complexity and implement changed files. A repo that already had uncommitted changes before implement started is not committed automatically, so your own unrelated work is never swept into the commit; commit it with `wf issue:commit`. A range that starts after `implement` (for example `--from review`) does not commit.

In an interactive terminal the commit stage shows the generated commit message and asks whether to use it or edit it. Editing opens the whole message, subject and body, in your editor. A plan name is never used as a commit prefix. For a custom plan (`-c`) whose name embeds a ticket key (for example `2026-11-12-proj-4220-checkout-country`), the message is prefixed with that key (`PROJ-4220`). When the name embeds no key, the message has no prefix and follows `git.commitFormat` (`conventional`, `freeform` or `auto`), or the Conventional Commit format when no `git.commitFormat` is available.

**Options:**

| Flag                        | Description                                                                                                                                        | Default            |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `--from <stage>`            | Start stage: `fetch \| plan \| implement \| review \| commit` — defaults to `fetch` when `--ticket-key` is provided, `plan` when `--custom-plan` is provided, `implement` when a plan token is provided, or the saved session stage when `--session-id` is used | —                  |
| `--to <stage>`              | Stop at stage (inclusive). A run that ends before commit still commits for low/medium complexity plans                                             | `commit`           |
| `--action <action>`         | Resolution action: `feature \| fix \| investigate` — required when `plan` stage runs, optional when resuming from a canonical hashed plan artifact; also scopes the diff-grounded commit description generated during the `review` stage | —                  |
| `--auto-pilot`              | Answer plan chat (exit), the "Pull latest changes on <branch>?" prompt on the stay-on-branch path (`--no-branch` or choosing to stay; no) and implement/review session prompts (new session) automatically; the review-resolution menu is answered by the approval model (`stages.review.approval`) when configured, else the `stages.review` model, and auto-pilot exits after `autopilot.maxResolutionRounds` resolution rounds; in multi-repo runs, any review-stage error stops the whole run instead of becoming a per-repo warning, so later repos are skipped; the `autopilot` block in `wf.config` changes these answers only when the flag is set. The create-branch path still pulls the source branch, and in a terminal the "Branch workflow:" select and the dirty-tree stash prompt still appear | —                  |
| `-t, --tracker <tracker>` | Tracker: `jira \| github \| bitbucket`                                                                                                            | `TRACKER` |
| `--jira-api-mode <legacy\|scoped>` | Override Jira API mode for this run | configured mode |
| `--pr`                      | Create PR after commit stage                                                                                                                       | false              |
| `-s, --silent`              | Suppress decorative output and interactive prompts. Emits only artifact paths (per stage) for piping                                              | —                  |
| `--force`                   | Recreate artifacts instead of using the default skip-existing behavior                                                                             | false              |
| `-c, --custom-plan <source.md>` | Path to a custom markdown plan source; skips the fetch stage. When `--from fetch` is set, warns and normalizes to `--from plan` | —                  |
| `--dry-run`                 | Preview every stage without making changes, including branch and file work                                                                         | —                  |
| `--sonar`                   | Enable the SonarQube CLI scan during the REVIEW stage, overriding `stages.review.sonar` config                                                    | —                  |
| `--figma`                   | Enable Figma link extraction during PLAN and design-conformance checks during IMPLEMENT and REVIEW, overriding `stages.plan.figma`, `stages.implement.figma`, and `stages.review.figma` config. Requires `figma.token` in `wf.config`. | —                  |
| `-r, --repos <repos...>`    | First repo anchors artifact storage; when multiple repos are given, the implement stage runs once per repo in sequence. With `--custom-plan` the source is read from the first repo only and a warning names the others. Optional inside a repos dir where cwd is the anchor, otherwise the first repo is the anchor and is confirmed. Every repository must resolve locally or the command exits with an error. | current repo       |
| `-k, --ticket-key <key>`    | Ticket key to run the full workflow for (e.g. PROJ-2971)                                                                                            | —                  |

**Stage order and artifacts:**

| Stage       | Artifact                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------- |
| `fetch`     | `./<tracker>/<ticket-key>.md`                                                              |
| `plan`      | `./<tracker>/YYYY-MM-DD-<hash>-<action>-plan.json` with a `.sources.json` sidecar manifest |
| `implement` | working tree updates in the selected repo plus branch setup                                 |
| `review`    | `./<tracker>/<ticket-key>-review.md`                                                       |
| `commit`    | _(display only — commit commands printed for confirmation)_                                 |

**Plan token resolution:** When a `[plan-token]` positional argument is passed (and neither `--ticket-key` nor `--custom-plan` is set), the command searches for a matching plan artifact in two directories: `~/.wf/<repo>/<tracker>/` (ticket-backed plans) then `~/.wf/<repo>/` (custom plans created with `issue:plan --custom-plan`). It tries manifest-based resolution first, then falls back to a direct file-path lookup with sidecar manifest reading. Ambiguity in either searched directory aborts resolution instead of falling through. See [Artifact Resolution Rules](architecture.md#artifact-resolution-rules).

**Review verdict:** review and plan risks share one scoring formula: the stated impact weight (`low` 1, `medium` 2, `high` 3) is multiplied by `risk` (0 to 1, default 1), then a score above 2 is `high`, above 1 is `medium`, and anything else is `low`. Each review issue carries a `risk` (the probability, 0 to 1, that a real user of the live system encounters it, given how often the triggering input or state occurs in production, how many users reach it, and whether guards, gating or config make it rare or unreachable) that weights its severity — `high` demotes to `medium` at risk ≤ 2/3 and to `low` at risk ≤ 1/3, `medium` demotes to `low` at risk ≤ 1/2, and risk never raises a severity. Approval requires no model veto (the reason is recorded in `approvalReason`) and no verified non-documentation `high` or `medium` issue with `risk` of 0.2 or above (a missing risk counts as 1, and unverified issues, whose claim the cited evidence does not back, never count); risk-adjusted severity colours the row but does not decide the verdict. Issue rows are prefixed with the risk and a `blocking` marker, e.g. `[risk 0.5, blocking]`, and never show the severity word or a downgrade arrow.

**Plan risks:** unlike review risk, which measures live-user exposure, each plan risk has a `severity` (impact: low/medium/high) and an optional `risk` (0 to 1 probability that the hazard actually occurs if the plan is carried out as written, given how often the affected path is exercised, how many callers depend on it and whether tests or guards contain it). An assumption a step depends on that the code can neither confirm nor refute appears as a risk starting with `Unverified assumption:`, and the implementer is told to check it and to report a wrong one as a `PLAN-PROBLEM:` line. Markdown artifacts write it as `[high, risk 0.5] description` (just `[high] description` when no risk is recorded); plans saved without `risk` are treated as risk 1. Plan complexity uses the risk-adjusted tier, so a high-impact risk with risk 0.5 counts as medium. A risk may also carry an `evidence` array of `{file, line, note}` citations that substantiated it; JSON artifacts keep it, markdown artifacts render it as indented `  - Evidence:` sub-lines under the risk and drop it when re-read. Evidence is verified after planning: wf checks each `quote` against the repository (the anchor repo, repo-name-prefixed paths and `-r` context repos) and drops citations that do not match. A medium risk with no verified evidence is lowered to low and marked unverified, a high risk also needs a verified `entryPointTrace` of `{file, line, quote}` steps or it is lowered to medium, and risks starting with `[plan-quality]` or `Unverified assumption:` are exempt. The lowered tier is not shown in the label, only as an `(insufficient evidence)` or `(unverified)` marker, and plan complexity uses it. Risk lines render as `[<high|medium|low>, <risk>]` with the stated severity, and a missing risk renders as `1`.

**Known plan risks in review:** when the review stage runs inside `wf issue` and a plan artifact is available, the plan's recorded `risks` are added to the review context under "Known plan risks (context only; still report any defect you find)", listed most consequential first. If the plan file cannot be read, a warning is shown and logged at WARN with context `plan-risks`, and the review continues without the section.

**Branch naming:** `issue` generates a branch name in the format `<prefix>/<TICKET-KEY>__<slug>`, where prefix is controlled by `BRANCH_PREFIX_*` env vars (`feature`, `bugfix`, `chore`).

---

### `wf issue:implement [plan-token]`

<!-- BEGIN GENERATED COMMAND DOCS: issue:implement -->
Carry out an implementation plan from a ticket-backed, hashed, or custom plan artifact. Delegates the generate-and-verify loop to the configured backend (Anthropic Agent SDK, OpenAI Agents SDK, or Claude CLI headless mode) based on stages.implement.provider and stages.implement.backend. In auto model-routing mode, optional stages.implement.modelRoutingThresholds can send medium/high-complexity plans to the mechanical model when targeted writes or plan steps exceed configured limits; targeted writes are concrete affectedFiles entries, not affectedFilesContext entries. Use --model-routing default or --model-routing mechanical to override automatic selection. Progress events are streamed to the terminal so you can follow task and tool activity while edits are being generated. All backends emit stable task and tool progress lines plus explicit file mutation logs and verification logs so terminal output stays human-readable while the agent works. Verification commands are expected to be repo-root-relative; stale plan artifacts that still embed redundant repo-selection `cd` prefixes are normalized, while cross-repo directory jumps are treated as setup errors. A verification step may set earlyExitPattern to a valid regex; when stdout or stderr matches it, wf records the check as passed and terminates the command process group, while steps without it run to normal completion. In backend: cli runs, consecutive verification steps that share a group value run together, two at a time, when CPU load is low; steps without a group run alone, in order. Set stages.implement.provider and stages.implement.backend in wf.config to select the backend. Use backend: agent with provider anthropic or openai for the Agent SDK path, or backend: cli with provider anthropic or openai for the CLI headless mode (Claude CLI or Codex CLI respectively). Set stages.implement.wallClockMs to override the wall-clock subprocess timeout (default: 15 minutes) and stages.implement.inactivityMs to override the per-message inactivity timeout (default: 2 minutes). For the Codex CLI backend, only command execution, file changes, and tool calls reset the inactivity timer — plain agent-text messages do not, and ten consecutive text-only messages abort the run early as a stall regardless of either timeout. Set stages.implement.stallThresholdForVerificationFix to override how many consecutive no-write or non-improving verification fix passes the Claude CLI and Codex CLI backends attempt before stopping (default: 2). These backends also stop when the code is unchanged for two rounds. The Claude CLI, Anthropic Agent SDK, and OpenAI Agents SDK backends also end the continuation loop after 2 consecutive passes that write no files, touch nothing git-visible, and declare nothing; an agent that finds a planned file already satisfies the plan can emit a `NO-CHANGE: <path>` line in its pass summary, which removes that file from the unvisited set and is listed as agent-declared in the file summary (declarations are ignored for unplanned, glob, or actually edited files). Declarations tolerate bold, quotes, backticks, a trailing period, and any keyword casing, but a comma-separated list or a missing colon is ignored; repeating an already accepted declaration does not count as progress. Plan-step verification fix prompts also tell the agent to answer a step whose target is already absent with a single-line proof plus `NO-CHANGE: <path>` instead of re-reading files. The Anthropic backend explicitly loads ~/.claude/CLAUDE.md and the repository-root CLAUDE.md, warning when either file is missing. The OpenAI backend loads ~/.openai/AGENTS.md and the repository-root AGENTS.md with the same warning behavior and only exposes an exact-match verify_command tool for whitelisted verification commands. When running from source, use `yarn start issue:implement ...` for the implementation stage and `yarn start issue:commit --conventional` to stage the final conventional commit once the work is accepted. Unsupported providers (google, deepseek) fail fast with a clear error listing supported providers. backend: standard is rejected at runtime because the implement stage requires an agent-capable backend. Blank AI findings responses fail fast with provider-aware diagnostics instead of generic parse errors. Repo conventions are detected up front and threaded into every backend prompt, including continuation passes, so formatter and structural ESLint constraints survive context compaction. Plan complexity is computed deterministically from plan size (targeted writes, steps, phases, new repositories) combined with the highest risk-adjusted risk tier; the model does not estimate it. A complexity-gated commit policy controls whether the backend may self-commit: low- and medium-complexity plans permit the agent to commit with plain git commit, and the git wrapper rejects messages with trailers such as Co-Authored-By; high plans block commits and rewind any self-made commits via git reset --soft, re-staging the content so issue:commit handles the final message. Enforcement always runs even if the backend throws, and any git safety-check failure (shallow repo, detached HEAD, missing upstream) is logged and treated as a skip rather than an error. Rename and removal work is verified against the needle: every backend is told to search it case-insensitively across the whole repository (docs, specs, config, env files and CI included) until zero matches remain, and the OpenAI search tool skips binary files, node_modules, dist and .git. Plan entries with status `to-delete` are orphaned files the agent should delete; the Anthropic Agent SDK backend provides a path-guarded DeleteFile tool, and a deleted file counts as done in the continuation loop. Run issue:fetch then issue:plan before calling this command for ticket-backed workflows. When a hashed plan artifact is provided, the action is inferred from the filename/manifest and `--action` becomes optional, but any supplied action is still validated against the resolved artifact. Before implementation, the command runs an interactive branch creation workflow: prompts to create a new branch or stay on the current one, then only checks the working tree for uncommitted changes when a pull is needed. When staying on the current branch, the user is asked whether to pull; stashing is only triggered if a pull is accepted. When creating a new branch, uncommitted changes are stashed before pulling the source branch (dev or main). After each pull, runs a dependency install via the detected package manager (bun, pnpm, yarn, or npm); use --skip-install to suppress. The install is skipped automatically, with no warning, when the repo has no package.json (e.g. Terraform-only repos). Failures are surfaced as warnings and never abort the command. Generated branch names exceeding 100 characters are automatically truncated at the nearest word boundary. Use --silent to auto-stash without prompting; branch selection and naming still prompt when a TTY is available. Use --no-branch to skip branch creation and work directly on the current branch. Use --branch-name-pattern to override the enforced branch name validation regex from git.branchNamePattern config. Branch names are validated when the branch is created, against git ref conventions and the resolved naming pattern (--branch-name-pattern, else git.branchNamePattern, else built-in patterns). Names entered at the branch prompt are trimmed, a pasted `git checkout -b`/`git switch -c` prefix is stripped, and input is validated inline with the specific rejection reason. When branch creation still rejects a name, interactive runs log the reason to the agent log and reopen the branch-name prompt instead of aborting; non-interactive runs fail fast. An invalid --branch-name-pattern regex is rejected before any work starts, and an invalid git.branchNamePattern regex fails config validation at startup. When running against multiple repos, repos absent from the plan's affectedRepositories and newRepositories are skipped with a log message. When a plan declares newRepositories, those repos are scaffolded as sibling directories and prepended to the execution order so they run before existing repos. When stages.implement.styleCheck.enabled is true (it is off by default), after every verification.policy.json step passes, the Claude CLI and Codex CLI backends run a generic ESLint style check on the lines changed in changed source files (a finding is kept when the line where ESLint reports it was added, and a function-length finding is also kept when the added lines took a short function over the limit, and editing inside a function that was already too long raises nothing) and send findings back to the agent as a failed step, and a fix round that lowers the failure count of its set of failing outcomes below the lowest count that set had earlier in the run, or that reaches a set of failing outcomes not seen before, is not treated as stalled, while going back to a set at the same or a higher count is a stalled round, so alternating between a policy failure and style findings stops after stages.implement.stallThresholdForVerificationFix stalled rounds (default 2), and the old function length is read from the line count of the rule itself with added blank and comment lines left out; set stages.implement.styleCheck.enabled to true to turn it on and stages.implement.styleCheck.maxFunctionLines to change the 40-line function limit. The Anthropic and OpenAI agent backends do not run it. Plan-step verification runs by default; set stages.implement.planStepVerification.enabled to false to turn it off, and it skips itself with a log line when there are no changes, no assessed steps, a new repo, or a low-complexity plan. When it runs, a post-implementation AI auditor re-reads the diff and scores each plan step as done, partially-done, not-done, not-applicable, or unverifiable. Terminal done, not-applicable, and unverifiable verdicts are sticky and never reassessed; only pending steps receive another fidelity pre-pass and fix round. A finding that survives one targeted fix round is suppressed with a WARN log and summary count. Each assessor prompt renders its example response from the real [Plan step N] indices being assessed and tells the model never to renumber from 0; a reply with an index outside the assessed set, or none of the expected indices, fails the attempt (logged as `step-verify.assess.attempt-failed`) and is retried once instead of being filled in as not-done, while a single omitted index still falls back to not-done. stages.implement.planStepVerification.stallWindow (default: 3) uses the pending-count window to stop a remaining pending set that no longer shrinks. The loop also stops when two assessed rounds in a row report identical findings (a failed audit round is not counted), and each audit round after a fix round sees the implementer's final reply from that round. stages.implement.planStepVerification.mode selects the assessor strategy; when omitted, wf routes automatically: high-complexity plans use pull, low-complexity plans use push, and medium-complexity plans use push when the measured diff fits the push evidence budget and pull when it exceeds it; the choice and its reason are logged as step-verify.mode=<mode> (<reason>), and auto routing falls back to push when the assessor provider is not anthropic or openai. An explicit push or pull always wins. push collects git diff evidence and, when verification commands ran during implementation, injects a ## Command execution evidence section listing their outcomes, the commit policy, staged files, and commit count — allowing command-execution plan steps to be assessed as done or not-done rather than unverifiable; pull spawns an agent with live repository access via chatTurn so the assessor can read files directly, is given a host-built ## Mandatory inspection checklist of every changed and untracked file plus the ## Command execution evidence section, and must list the files it inspected in inspectedPaths; a done or not-applicable step that names a checklist file missing from inspectedPaths is downgraded to unverifiable (step-verify.pull.coverage-gap), and an empty inspectedPaths for a non-empty checklist fails the attempt. A pull provider outside anthropic or openai is a configuration error and stops the implement workflow. When the step assessor cannot finish (an exhausted assessment), the implement workflow continues unverified with a terminal warning and a step-verify.unexpected WARN log and keeps the session and pass count of any fix rounds that ran. When auto routing chose pull and the pull assessor times out, wf retries once in push mode and logs step-verify.mode.fallback. stages.implement.planStepVerification.provider and .model override the provider and model used by the assessor; provider must be anthropic or openai when mode is pull. When only .model is set without .provider, the implement stage provider is used. stages.implement.planStepVerification.backend overrides the AI backend used by both the step assessor and the spec-fidelity pre-pass; valid values are agent, cli, and standard. When set alongside provider and model, the named backend is used instead of the default implement-stage backend; omit to inherit it. Push mode sizes its diff evidence from the measured changeset instead of fixed per-file caps: evidence up to 60k characters is sent whole, and up to 240k characters (including the changed-files list) is still sent whole in one call. Larger changesets are assessed in phases, one call per group of steps, each with the full changed-files list and uncut diffs of the files its steps name (logged as step-verify.assess.phased). A file counts as named by a step only when its whole repo-relative path appears in the step text (an optional leading ./ is accepted), so a step naming src/a.tsx no longer pulls in src/a.ts; this applies to phased grouping, evidence prioritisation, the spec-fidelity diff budget, and the pull-mode coverage-gap check. Only a group that still cannot fit is cut to head and tail slices with an Evidence completeness section, a gap-aware unverifiable rule, and WARN logs (step-verify.evidence.over-ceiling, step-verify.diff.truncated, step-verify.diff.omitted, step-verify.unverifiable.evidence-gap); the spec-fidelity pre-pass applies the same allocation to its diff with a 120k ceiling and logs step-fidelity.diff.truncated. step-verify.evidence.budget is always logged. Codex CLI uses codex exec --output-schema with a temporary schema file. Assessed and complete events include done, not-applicable, partially-done, and not-done counts plus unverifiable counts. The fallback is logged once as `ai.model.fallback`. Before each verification round, a spec-fidelity pre-pass detects literal claim deviations — regex patterns, required parameters, exact threshold values, and string literals — against the diff, using one AI call per assessed step, up to planStepVerification.concurrency (default 2) in parallel (override with --concurrency). The fidelity pre-pass uses the same planStepVerification.provider, .model, and .backend overrides as the step assessor; an unset provider falls back to the implement provider only when `.model` is set, and an unset backend follows the nested-block rule: the implement backend, or for a different provider its `ai[].backend`, else the stage default; set `backend: 'standard'` to call the provider API directly. Steps with confirmed concrete mismatches receive a [SPEC FIDELITY ERRORS] annotation that causes the step assessor to score them partially-done and enter a fix round even when the code looks superficially complete. Warning-severity findings (diff is silent on a claim) are surfaced but do not trigger a fix round. When a plan step carries an `intent`, the pre-pass adds it to the prompt for that step, and a literal that differs from the diff is downgraded to a warning when the diff still satisfies the stated intent (only intents checkable from the diff count); per-repo step filtering keeps each intent with its step because the intent lives on the step object, and steps without an `intent` behave as before. an agent that cannot or should not implement a step as written can add a final-message line `PLAN-PROBLEM: <step number from the Plan steps list> | <reason> | <what you did instead>` (exactly three non-empty parts; bold, bullet, backticks, `Step N` and any casing are tolerated; out-of-range steps and malformed lines are ignored with a WARN log; the first report per step wins; text is capped at 500 characters and 20 reports per run). Reports are accepted on every backend (Codex reads only its final message), printed as `Plan problem reported for step N`, saved as run.planProblems in the newest implement-verification run file, shown to the spec-fidelity auditor and to the fix-round prompts, and listed in the review context; under `wf issue` with a saved session, plan problems and blocking spec-fidelity deviations are also stored per repo in the `records` of the implement stage in the session file (deduplicated, at most 20 per repo, 500 characters each) and passed to the review stage as a labelled data block in its prior-stage context; the auditor still judges whether the alternative is sound. Only the spec-fidelity pre-pass reads intents; the step assessor sees step text alone. The pre-pass is skipped when the diff is empty and never throws; an internal error is logged as step-fidelity.refresh-failed and the steps fall back to their plain text, so the verification loop is unaffected. Ordinary review-stage chat requests remain unstructured unless they explicitly provide a response schema, so they do not inherit the review schema accidentally. Runs a Figma implementation pass when stages.implement.figma is true or --figma is passed; Figma frame links stored in the plan manifest by issue:plan are re-read at implement time to fetch design context via the Figma REST API, injecting frame name, dimensions, and screenshot URL into the backend prompt so the implementer can reconcile generated code against spacing, colour, and component-structure constraints before committing. The manifest is resolved directly from the ticket artifact path so the correct links are always loaded without a branch-name search. Figma frame URLs that lack a `?node-id=` query parameter are skipped with a WARN rather than generating a malformed API call. If all frame fetches fail despite valid links being present, a WARN is written to the on-disk agent log to distinguish network or token failures from the links-absent case. When the plan artifact lists uiDesignScreenshots (set by issue:plan --ui-design-screenshots), the Anthropic agent backend adds their paths to the task brief and grants the sandbox read access to each parent directory (logged), and the Claude CLI backend passes each parent directory with --add-dir and repeats a one-line reminder on continuation passes; the OpenAI agent backend cannot show images and logs a warning. The design conformance check is off by default; it runs when stages.implement.designConformance.enabled is true, or automatically when wf issue is started with --ui-design-screenshots, which switches the check on even when enabled is false and merges it with the rest of stages.implement.designConformance (maxScreenshots, provider, model, backend). Without the flag the config alone decides: enabled true runs the check and enabled false or unset does not. The flag only requests the check; the screenshots still come from the plan artifact, so a run started past the plan stage against a plan stored without them reports that the check was skipped. It adds an advisory check after verification: one sequential AI call per screenshot (capped by designConformance.maxScreenshots) compares the implement diff against that image, and any deviations are printed under Design conformance (advisory), logged as design-check, and saved as run.designConformance in the newest implement-verification run file. The check never fails the run. Its target follows the same override rules as planStepVerification: designConformance.provider, .model and .backend override the implement stage target, and each one that is unset falls back to stages.implement (.model alone uses the implement stage provider; .provider requires .model). The backend selects how the call runs. standard sends the screenshot as an inline image through the provider API (anthropic or openai). cli runs the Claude CLI (anthropic) or Codex CLI (openai) with the screenshot path in the prompt, and agent runs the Anthropic Agent SDK with the screenshot directory readable; the OpenAI agent backend cannot read images, so it is skipped with a warning, as is any provider other than anthropic or openai. When the check reports deviations it starts fix rounds that resume the implement session with the still-pending deviations (matched by screenshot and area) and re-checks, stopping when none remain or the pending count stops shrinking over designConformance.stallWindow rounds (default: 3; 1 runs the check without any fix round). designConformance accepts only enabled, maxScreenshots, stallWindow, provider, model, and backend.

```bash
# Implement from a ticket key
wf issue:implement -k PROJ-123

# Implement from a hashed plan artifact
wf issue:implement 2026-05-04-1a2b3c4d-fix-plan.json

# Implement across multiple repos
wf issue:implement -k PROJ-123 --repos my-repo

# Suppress interactive branch prompts
wf issue:implement -k PROJ-123 --silent

# Work directly on the current branch
wf issue:implement -k PROJ-123 --no-branch

# Preview changes without running the agent
wf issue:implement -k PROJ-123 --dry-run

# Implement with Figma REST API design context from the plan manifest
wf issue:implement -k PROJ-123 --figma

# Force the cheaper mechanical model for a repetitive change
wf issue:implement -k PROJ-123 --model-routing mechanical
```

**Options:**

| Flag | Description |
| ---- | ----------- |
| `--branch-name-pattern <pattern>` | Override the enforced branch name validation regex from git.branchNamePattern config; must compile as a valid regex |
| `--concurrency <n>` | Override stages.implement.planStepVerification.concurrency (max parallel spec-fidelity AI calls, default 2) for this run |
| `--dry-run` | Preview branch, file, and investigation work without making changes |
| `--figma` | Force the Figma implementation pass on, fetching design context via the Figma REST API when Figma links are present in the plan manifest. Requires `figma.token` in `wf.config`. |
| `--jira-api-mode <legacy|scoped>` | Override Jira API mode for this run |
| `--model-routing <mode>` | Model selection strategy: auto (complexity, targeted-write, step-count, and pattern routing), default (force default model), mechanical (force cheaper model). Defaults to auto. |
| `--no-branch` | Suppress branch creation; work directly on the current branch |
| `-r, --repos <repos...>` | Space-separated repositories; the first repository reference anchors artifact lookup and is an execution context. The remaining repository references are execution contexts for a multi-repository issue. Implementation runs per-repo with cross-repo read context from all other repos. Names resolve from cwd, a sibling directory, then $WF_REPOS_DIR (default: $HOME/Apps, Projects, apps, projects). Optional inside a repos dir where cwd is the anchor, otherwise the first repo is the anchor and is confirmed. Every repository must resolve locally or the command exits with an error. |
| `--session-id <id>` | Resume an AI provider session (e.g. Anthropic sess_*, Claude CLI, Codex CLI, or OpenAI agent response ID) |
| `-s, --silent` | Auto-stash without prompting; branch selection and naming still prompt when a TTY is available |
| `--skip-install` | Skip automatic dependency install after branch pull |
| `-k, --ticket-key <key>` | Ticket key to implement (e.g. PROJ-2971) |
| `-t, --tracker <tracker>` | Tracker to fetch from if local artifact not found |
<!-- END GENERATED COMMAND DOCS: issue:implement -->

`issue:implement` only supports plans that affect a single repository per execution context. When multiple repos are passed via `-r`, the command skips repos not listed in the plan's `affectedRepositories` or `newRepositories` (with a log message) and filters plan steps per-repo so each AI agent only sees relevant work. If both lists are empty or all repos would be filtered out, the full list is used as a fallback.

When a plan declares `newRepositories`, the implement stage scaffolds each listed repo as a sibling directory (with `git init` and an empty initial commit) before running the implementation loop. New repositories are prepended to the execution order so they run before existing repositories, ensuring `isNewRepo` is set before existing repos begin verification. Repos in `affectedRepositories` that are not found locally and not listed in `newRepositories` cause a `ValidationError` to prevent accidental scaffolding of typos.

When a canonical hashed plan artifact is detected, the CLI prints a yellow warning with the decoded artifact and action so you can confirm the resolved plan before implementation starts. Supplying `--action` alongside that artifact still performs a strict validation check against the filename and manifest contents.

Short hashed filenames (`<hash>-<action>-plan.<ext>`) are no longer accepted by workflow commands. To normalize existing local artifacts under `~/.wf`, run:

```bash
ts-node -r tsconfig-paths/register scripts/migrate-short-hash-plan-artifacts.ts
```

Runtime backend selection is separate from plan metadata:

- `plan.provider` tags the plan/model for analysis and reporting.
- `stages.implement.provider: anthropic` selects the Anthropic agent backend.
- `stages.implement.provider: openai` selects the OpenAI agent backend.
- Unsupported providers (`google`, `deepseek`) fail fast with a clear error.
- The CLI streams progress while the agent is working. `issue:implement` shows progress natively; `issue:plan` and `issue:generate` also emit real-time progress lines when their stage backend is set to `agent` or `cli` (suppressed in `--silent` mode). Anthropic emits stable Claude Agent SDK task and tool lines; OpenAI emits structured progress events covering tool calls, reasoning, token usage, context compaction, and agent handoffs.
- The OpenAI backend exposes seven tools: `read_file` (with line-range support), `write_file`, `edit_file` (surgical string replacement), `delete_file`, `search_files` (regex grep), `find_files` (glob), and `verify_command` (exact-match whitelist). The turn budget scales with plan step count and target file count (capped at 200).
- The OpenAI backend classifies errors from the SDK (`MaxTurnsExceededError`, `ToolTimeoutError`, `ToolCallError`, rate limits, auth errors) and fails immediately on rate limits (TPM exhaustion is not recoverable via retry because the context size that caused the limit persists across attempts).
- On completion the OpenAI agent emits turn count, token usage, and a structured summary with four sections: **What I changed**, **Verification run**, **Files** (updated / new / deleted), and **Assumptions / risk note**. If no file writes occurred, the CLI prints `File summary: no file changes were made.`
- For each stage chat turn and stage prompt attempt, wf prints `ℹ llm.adapter call=<n> resolved-provider=<provider> resolved-model=<model>` to the terminal and the log file when the attempt starts, then the same line with `status=ok cost=<$X.XXXX|n/a>` or, as a yellow `⚠` WARN line, `status=failed error=<message>` (whitespace collapsed, first 300 characters) when it ends; each retry attempt, including every stale-resume or fallback retry, gets its own `call` id, except that schema-retry passes inside one Claude CLI call share that call's id and its closing `cost` is their sum, and ids count from 1 in each wf process, so they are unique only within one run. When a stage-agent backend (plan, generate, or review paths) throws a model-unavailable error, wf emits a yellow `[stage-agent] Model unavailable — retrying with fallback-model=<model>` notice and writes a `stage-agent.model.fallback` WARN entry to the log, then retries once with the provider's configured default model from `ai.providers`; the `ℹ` `call=<n>` opening line is emitted before every dispatch and names the provider and model actually used — including per-call overrides such as `planStepVerification.provider`/`model` — so a fallback retry logs a second opening line naming the fallback model. The review and implement "target resolved" notes keep the `llm.adapter` prefix but carry no call id and no closing line.

Example:

```yaml
ai:
  - provider: anthropic
    apiKey: ${ANTHROPIC_API_KEY}
    model: claude-sonnet-5-5
  - provider: openai
    apiKey: ${OPENAI_API_KEY}
    model: gpt-5.6-terra
    default: true
stages:
  implement:
    provider: openai
    model: gpt-5.6-terra
```

The `stages.implement.provider` and `stages.implement.model` values above are runtime implementation settings. The same shape may also appear in generated plan artifacts, but the plan artifact provider is informational and does not change backend selection by itself.

### Model routing

The `--model-routing` flag controls which model the implement stage uses:

| Value | Behavior | OpenAI default | Anthropic default |
|---|---|---|---|
| `auto` (default) | Detect mechanical vs creative from the plan | gpt-5.6-terra or gpt-5.6-luna | claude-sonnet-5-5 or claude-haiku-4-5-20251001 |
| `default` | Force the default model for the entire run | gpt-5.6-terra | claude-sonnet-5-5 |
| `mechanical` | Force the cheaper mechanical model | gpt-5.6-luna | claude-haiku-4-5-20251001 |

In `auto` mode, the adapter classifies tasks through a threshold-aware cascade shared by Anthropic Agent SDK, OpenAI Agents SDK, Claude CLI, and Codex CLI: (1) low `estimatedComplexity` (computed deterministically from plan size — targeted writes, steps, phases, new repositories — and the highest risk-adjusted risk tier) routes to the mechanical model immediately, (2) medium/high plans route to the mechanical model when `stages.implement.modelRoutingThresholds.maxTargetedWritesForDefault` or `maxPlanStepsForDefault` is exceeded, (3) high complexity below those thresholds routes to the creative model, (4) a high file-to-step ratio (>3) signals mechanical, (5) keyword patterns in plan steps (e.g. "migrate all", "replace every", "bulk update", "find and replace") signal mechanical, (6) semantic signal analysis compares mechanical indicators (e.g. "standardize", "boilerplate", "same change") against creative indicators (e.g. "design", "algorithm", "refactor") — mechanical wins only when its count exceeds creative, and (7) the fallback is creative. Targeted writes are the concrete entries in `affectedFiles`; read-only `affectedFilesContext` entries are not counted.

Override both models in config:

```yaml
stages:
  implement:
    provider: openai
    models:
      default: gpt-5.6-terra
      mechanical: gpt-5.6-luna
    modelRoutingThresholds:
      maxTargetedWritesForDefault: 10
      maxPlanStepsForDefault: 12
```

The primary model resolves from `stages.implement.models.default` → `stages.implement.model` → `ai.$.model` → provider default. The mechanical model resolves from `stages.implement.models.mechanical` → `stages.implement.model` → provider default mechanical. Setting `stages.implement.model` acts as a floor for both routing outcomes; use `stages.implement.models` with explicit `default` and `mechanical` keys for per-route control. `model` and `models` are mutually exclusive — setting both throws a configuration error. `modelRoutingThresholds` is optional; when omitted, the existing complexity/keyword routing cascade is used without targeted-write or step-count threshold degradation.

### Context compaction

Long-running implement sessions (50+ turns, 30+ file edits) can exhaust per-minute token limits when the full conversation history is re-sent on every API turn.

| Backend | Mechanism | Config |
|---|---|---|
| OpenAI | **Session compaction:** `OpenAIResponsesCompactionSession` with `compactionMode: 'auto'` and a custom `shouldTriggerCompaction` hook that triggers on either candidate-item count thresholds (scaled by plan step count) or when the last observed input token count exceeds 80K tokens. **State pruning:** when input tokens exceed 120K, the adapter directly trims the Runner's in-memory `_generatedItems` — replacing older items with a compact summary while retaining the 20 most recent items. This addresses the SDK architectural gap where session compaction only targets the persistence layer, not the live conversation buffer. | Automatic — no user config needed |
| Anthropic | `autoCompactWindow: 20000` in SDK settings | Compacts when context exceeds ~20K tokens |

When compaction occurs, the Anthropic backend emits a `Status: compacting` progress message. The OpenAI backend logs `[openai-agent] State pruned: removed N items` when adapter-level pruning fires, showing the item count and input token count that triggered it. Cached input tokens are also surfaced in the usage log (e.g. `Usage: 31376 input (12000 cached) / 1063 output tokens`).

### Incomplete-work loop

When the first implementation pass (which may use a mechanical model in `auto` routing mode) leaves planned files unvisited or produces structural edit validation failures, the adapter runs additional passes with the primary (default) model to complete the remaining work.

**Termination:** the loop stops when either (a) all planned files are touched and no validation failures remain, or (b) the total workload (unvisited files + unique validation failures) does not decrease for 2 consecutive passes. On termination, the adapter logs a summary of remaining work so upstream tooling can take over.

**Context efficiency:** each iteration receives the previous pass's structured summary (`finalOutput` / `result`) so it can focus on remaining work without re-reading already-edited files. The OpenAI adapter returns compact tool results (`{path, status}` for file mutations; omits stdout/stderr for passing verification commands), truncates failing verification output to the last 200 lines, limits `read_file` to 200 lines by default, and returns surrounding code context on edit validation failures — all reducing per-turn context growth.

### Continuation Prompt Architecture

Each pass in the incomplete-work loop opens a new agent session seeded with a **continuation prompt** — a self-sufficient user message that carries the full task brief so the model can orient itself even after provider-side history compaction has summarised or dropped earlier messages.

The system prompt contains only stable behavioral context (role identity, headless-operation framing, repository scope rules, tool list, implementer rules, summary template). All task-specific content lives in user messages via `buildTaskBrief` — see [Continuation Prompt Architecture](continuation-prompt-architecture.md) for the full field table.

All three backends (Anthropic Agent SDK, OpenAI Agents SDK, Claude CLI) embed the complete task brief in every continuation pass. The loop stops after 2 consecutive no-op passes, and the agent can mark a planned file `NO-CHANGE: <path>` instead of editing it — see [Ending the loop](continuation-prompt-architecture.md#ending-the-loop-no-op-cutoff-and-no-change-declarations). The OpenAI backend additionally includes structural edit validation failures from prior passes, letting the model fix file-level errors alongside unvisited work.

## Retry strategy

`issue:implement` delegates the generate-and-verify loop to the selected agent backend (Anthropic or OpenAI). The agent drives its own inner loop via built-in tools, iterating until verification passes.

Verification commands are expected to run from the selected repository root. Recent `issue:plan` builds normalize redundant `cd <repo> && ...` wrappers before persisting the plan artifact. `issue:implement` keeps a defense-in-depth fallback for older artifacts and fails fast when a targeted verification command tries to jump outside the selected repository, because retrying code generation cannot fix a mis-scoped verification command.

```bash
# Implement a ticket-backed plan
wf issue:implement -k PROJ-2971 --repos repo-a

# Execute a custom plan artifact
wf issue:implement dummy-plan-1.json --repos repo
```

### Agent backends

Set `stages.implement.provider: anthropic` or `stages.implement.provider: openai` in `wf.config.*` to select the backend. The Anthropic backend loads `~/.claude/CLAUDE.md` and the repository-root `CLAUDE.md`; the OpenAI backend loads `~/.openai/AGENTS.md` and the repository-root `AGENTS.md`. If a backend-specific file is missing, it logs a yellow warning and continues. The OpenAI backend only exposes an exact-match `verify_command` tool for verification, so non-whitelisted commands are rejected before execution.

```yaml
stages:
  implement:
    provider: openai
    model: gpt-5.6-luna
```

---

## Bitbucket Repository

All `issue:*` commands that interact with Bitbucket require a `--repos` (`-r`) option.

```bash
# Single repository in full workspace/repo format
wf issue:fetch 123 --tracker bitbucket --repos myworkspace/myrepo

# Single repository using repo name only (uses atlassian.bitbucket.workspace from config)
wf issue:fetch 123 --tracker bitbucket --repos myrepo

# Multiple repositories (space-separated)
wf issue:fetch 123 --tracker bitbucket --repos myworkspace/repo-a myworkspace/repo-b
```

**Repository format:**

- **Full format**: `workspace/repo` — explicit workspace and repository
- **Short format**: `repo` — uses `atlassian.bitbucket.workspace` from config

---

## GitHub Repository

GitHub commands accept `owner/repo#N` keys without `--repos`; a bare issue number or bare repo name needs `github.defaultRepo` in config.

```bash
wf issue:fetch 123 --tracker github --repos myorg/myrepo
wf issue:plan --ticket-key myorg/myrepo#123 --tracker github
```

**Repository format:**

- **Full format**: `owner/repo` — explicit owner and repository
- **Short format**: `repo` — uses the owner from `github.defaultRepo`

---

### `wf config`

Inspect the resolved runtime configuration.

```bash
yarn start config get atlassian.baseUrl
yarn start config set atlassian.email user@example.com
yarn start config list
```

### `wf config clean`

Delete session state files by ID, ticket key, date range, or pattern.

```bash
# Delete a specific session
wf config clean --session-id <id>

# Delete all sessions for a ticket
wf config clean --ticket PROJ-123

# Delete expired sessions (> configured TTL)
wf config clean --expired

# Dry run — list matching sessions without deleting
wf config clean --expired --dry-run
```

### Session Continuity

When running multi-stage workflows (`wf issue --from plan --to review`), a session state file is persisted at `~/.wf/state/sessions/` to track session IDs and AI-generated summaries across stages. This enables:

- **Automatic handoff**: within a single `wf issue` run, the plan summary is injected into the implement stage prompt
- **Manual resumption**: run `wf issue:plan -k PROJ-123`, note the provider session ID logged to the terminal, then `wf issue:implement -k PROJ-123 --session-id <provider-session-id>` in a separate invocation
- **Provider session ID prompt**: when the plan was not freshly generated in this invocation, an interactive prompt asks for the provider session ID from a prior conversation. This covers three scenarios: (1) custom plan tokens (`wf issue <plan-token> --from implement`), (2) plan served from cache (`planner.execute` returns `fromCache: true`), and (3) plan stage skipped (`--from implement` with plan already on disk). Leave blank to skip. The prompt is suppressed in non-TTY environments (CI/pipes)
- **Provider-switch detection**: when a stage uses a different AI provider or backend than the prior stage, a warning is emitted and conversation resumption is skipped (summaries still flow through)
- **Interrupted-review recovery**: on Anthropic backends (`anthropic/cli` and `anthropic/agent`), the review stage persists its provider session ID to the session file as soon as the backend's stream first reports it — not when the review completes — so a review interrupted by Ctrl-C, a crash, or a stalled retry loop can be resumed by the next `wf issue --session-id <uuid>` run instead of starting fresh. Codex (`openai/cli`) reviews still record their session ID only on completion
