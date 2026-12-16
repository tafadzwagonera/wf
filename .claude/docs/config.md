## Config Structure (`wf.config.ts`)
- `ai[]` — provider entries (anthropic, openai, google) with `default: true` to set the default
- `stages.<command>` — per-stage overrides: `provider`, `agent` (boolean), `verificationConditions`
- `stages.review.approval` — optional second AI call that decides model approval; `provider`, `model`, `backend` (`agent` | `cli` | `standard`), no other keys, and at least one of the three is required; unset fields fall back to `stages.review` (`model` alone uses the review provider, `provider` requires `model`); absent means no second call and a failed call fails the review
- `stages.implement.designConformance` — optional advisory check of the implement diff against UI design screenshots; off by default, on when `enabled: true` or when `wf issue` is run with `--ui-design-screenshots` (the flag overrides `enabled`, even `false`, and keeps the other fields from this block; without the flag the config decides)
  - `enabled` (boolean, default `false`), `maxScreenshots` (positive integer, default no cap), `provider`, `model`, `backend` (`agent` | `cli` | `standard`); no other keys are accepted
  - Overrides follow `planStepVerification`, and each unset field falls back to `stages.implement` (provider, model and backend): `model` alone uses the implement stage provider, `provider` requires `model`. It does not read `planStepVerification`.
  - Backends: `standard` sends the image inline via the provider API (anthropic or openai); `cli` runs Claude CLI (anthropic) or Codex CLI (openai) with the image path in the prompt; `agent` runs the Anthropic Agent SDK with the image directory readable. `agent` with openai and any other provider are skipped with a warning.
  - Makes one sequential call per screenshot, so it costs roughly N times a single call on the resolved model.
  - Findings are printed, logged under `design-check`, and stored in the implement run file as `designConformance`. They never fail the run.
- `stages.implement.planStepVerification.fidelityConcurrency` — spec-fidelity calls run in parallel, capped by `planStepVerification.fidelityConcurrency` (default 2); `--fidelity-concurrency` overrides it.
- `stages.implement.styleCheck` — generic ESLint check run after all `verification.policy.json` steps pass (Claude CLI and Codex CLI backends only); `enabled` (boolean, default off; set `true` to turn the check on), `maxFunctionLines` (positive integer, default 40); no other keys are accepted; findings fail the step, a run that cannot execute is skipped
  - Scoping: findings are limited to lines changed since `HEAD`; a finding is kept when ESLint reports it on a changed line; untracked files are checked whole; wf tooling files (`wf.config.*`, `verification.policy.json`, `dist/`, `.wf/`) are never checked; a failed `git diff` keeps every finding and logs `style-check.diff-unavailable`
  - Function length: a function-length finding is also kept when the added lines took a previously short function over the limit, the old length being the rule's own line count minus added code lines (blank and comment lines left out), so editing inside an already too long function or an existing deep block raises nothing
  - Stall rule: a fix round counts as progress only when the failure count of its set of failing outcomes falls below the lowest count that set had earlier in the run, or when it reaches a set not seen before; returning to a known set at the same or a higher count is a stalled round, so alternating between a policy failure and style findings stops after `stallThresholdForVerificationFix` stalled rounds (default 2)
  - Install: the tool folder is installed through a staging folder, counts as ready only with its `.installed` marker, and each run uses its own temporary config; the first install can take up to 5 minutes and logs `style-check.install-completed durationMs=N`
  - Skip visibility: when a policy step failed the check is skipped and `style-check.skipped reason=policy-failed` is logged
  - Spike result (2026-12-09): `eslint --no-config-lookup -c <cfg>` works, but a `dlx`-style temp install cannot resolve the plugins a config imports, so wf installs pinned ESLint and plugins once into `~/.wf/tools/style-check/<version>/` with the repo's package manager.
- `atlassian`, `slack`, `git`, `branching`, `state`, `log`, `app`, `workflows`, `output`

## Environment variables
- `WF_HOME` — absolute path relocating the artifact, log, and state tree (default `~/.wf`). A relative value is silently ignored.
- `WF_REPOS_DIR` — absolute path to the directory containing your repository checkouts, used to resolve `-r/--repos` tokens from any cwd. When set, it is the only base probed; default probing is disabled.
  - Unset: bases `$HOME/Apps`, `$HOME/Projects`, `$HOME/apps`, `$HOME/projects` are probed in order, derived from `os.homedir()` and never from `WF_HOME`.
  - Relative value: ignored with a one-time warning; the defaults apply.
  - No tilde expansion: the shell expands `~` before wf sees the value.
  - On macOS's case-insensitive APFS the lowercase defaults alias the capitalised ones; they only matter on Linux.
  - Also decides the anchor repo for `issue`, `issue:implement` and `issue:plan`: cwd as a direct child of a base is the anchor (`-r` optional); deeper than that throws `ConfigurationError` for every command, with or without `-r`; outside, the first `-r` repo is confirmed. Prompt and warning run before config init, so they log to the default `~/.wf/logs`.
