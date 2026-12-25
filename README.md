# wf — Issue Workflow CLI

A **NestJS-based CLI** that orchestrates the `issue:*` pipeline — fetch, plan, implement, review, commit, and PR — with pluggable AI providers and issue tracker integrations.

## Features

- 🎯 **Jira Integration** - Create, read, update Jira tickets with Markdown ↔ ADF conversion
- Jira defaults to classic tokens; scoped tokens use `atlassian.jira.legacyApiMode: false` and an optional `cloudId`, or `--jira-api-mode scoped` for one run. See [Jira configuration](docs/configuration.md#generate-api-tokens) for scopes and cloud ID discovery.
- 🌳 **Git Automation** - Branch management, conventional commits, and more
- 🤖 **AI-Powered** - Claude integration for intelligent planning and code generation
- 🩺 **Provider-Aware Diagnostics** - Blank or blocked AI stage responses fail fast with provider/model context instead of generic parse errors
- 🔍 **Resolved Provider Transparency** - Each stage chat turn and stage prompt prints `ℹ llm.adapter call=<n> resolved-provider=<provider> resolved-model=<model>`, followed by a closing line with the same id, `status=ok cost=<$X.XXXX|n/a>` or `status=failed error=<message>`; the review and implement "target resolved" notes keep the `llm.adapter resolved-provider=... resolved-model=...` line and carry no call id, so the active provider and model are visible for each stage
- 🧭 **Unified CLI Presentation** - Stage headers, progress updates, and workflow outcomes now use a consistent terminal presenter
- 🪵 **Persisted Fatal Errors** - Fatal errors are written to the daily `~/.wf/logs/agent-YYYY-MM-DD.log` file for post-mortem review
- 🔁 **Review Resolution History** - Each review resolution round passes the previous plan, previous diff and repeated issues to the plan agent as advice only
- 💾 **State Management** - Pause and resume workflows at any point
- ✨ **Beautiful CLI** - Colored output, progress indicators, and interactive prompts

## Prerequisites

- **macOS or Ubuntu Linux** (arm64 or x64) to run the installed binary; no Node.js is needed
- **Node.js >= 22.17** (pinned in `.nvmrc`; run `nvm use` to activate) and **Yarn** only for development

## Installation

```bash
curl -fsSL https://github.com/tafadzwagonera/wf/releases/latest/download/install.sh | sh
```

The installer downloads the binary for your OS and architecture (macOS arm64/x64, Linux x64/arm64), verifies it against `SHA256SUMS`, and installs it to `~/.local/bin/wf`.

| Variable | Purpose |
|----------|---------|
| `WF_VERSION` | Release tag to install, for example `v0.1.0`. Defaults to the latest release. |
| `WF_INSTALL_DIR` | Install directory. Defaults to `$HOME/.local/bin`. |

Agent SDK stages in the binary run through your installed Claude Code CLI, so a native `claude` must be on `PATH`. If it is missing, or it is a script and `node` is not on `PATH`, the stage fails with an error that says so.

## Usage

### Quick Start

```bash
# List available workflows
yarn start list

# Run a workflow
yarn start run test-workflow

# Fetch a ticket and generate a plan
wf issue:fetch PROJ-2971 --tracker jira
wf issue:plan -k PROJ-2971 --action fix

# Run the complete issue workflow in one command
wf issue -k PROJ-2971 --from fetch --to commit --action fix
```

## Documentation

The full documentation lives in `docs/`, one self-contained page per topic.

### WebStorm and shared configuration

WebStorm can mark custom `process.env.NAME` properties in the shared `~/Projects/wf.config.base.js` as unresolved because the file is outside a repository-specific JavaScript project. Keep dot notation and declare the names in `~/Projects/wf.config.base.d.ts` by extending `NodeJS.ProcessEnv`; `.env` files and Node.js run configurations do not resolve this editor inspection reliably.

```ts
declare global {
  namespace NodeJS {
    interface ProcessEnv {
      ANTHROPIC_API_KEY?: string;
      ATLASSIAN_BITBUCKET_API_TOKEN?: string;
      ATLASSIAN_JIRA_API_TOKEN?: string;
      CLAUDE_CODE_OAUTH_TOKEN?: string;
      GEMINI_API_KEY?: string;
      GITHUB_TOKEN?: string;
      OPENAI_API_KEY?: string;
      SLACK_BOT_TOKEN?: string;
      SLACK_USER_TOKEN?: string;
    }
  }
}
```

**Getting started**

- [Release](docs/release.md) — release types, binary installation, and publishing a release
- [Configuration](docs/configuration.md) — `wf.config.*` quick setup, stage options, timeouts, verification, tokens, and config examples
- [Stage delegation](docs/configuration.md#delegation) — `delegation: code` for the plan and review stages, where wf runs the investigation and the model must cite its reports
- [Commands](docs/commands.md) — every `wf issue:*` command, its flags, agent backends, and the Bitbucket repository commands

**Design decisions**

- [AI Tool Permissions](docs/ai-tool-permissions.md) — which shell commands and file tools each implement backend allows, and what bounds them
- [Architecture](docs/architecture.md) — high-level overview, data flow, project structure, anchor repository and artifact resolution rules
- [Continuation Prompt Architecture](docs/continuation-prompt-architecture.md) — what the implementer carries into every continuation pass and how the loop ends
- [Design Conformance Check](docs/design-conformance-check.md) — the advisory screenshot comparison after plan-step verification
- [JSON Parsing Tactics](docs/json-parsing-tactics.md) — parse-error recovery and schema-validation retries in the plan and review stages
- [Model Routing](docs/model-routing.md) — how a task resolves to a provider and model
- [Prior Plan Artifact Correlation](docs/prior-plan-correlation.md) — how earlier plans are matched to the current ticket
- [Session Continuity](docs/session-continuity.md) — resuming orchestrated and standalone runs with `--session-id`
- [Session Forking](docs/session-forking.md) — forking a provider session for the review stage
- [Skill Loading](docs/skill-loading.md) — how stage skills are injected, and why only once per session

**Maintaining wf**

- [Development](docs/development.md) — project setup, development workflow, testing, and troubleshooting
- [Known Issues](docs/known-issues.md) — current limitations and their workarounds
- [SSH Setup](docs/ssh-setup.md) — SSH multi-account setup on macOS for a personal GitHub key and a work Bitbucket key
- [Writing Instructions for AI Models](docs/writing-instructions.md) — rules of thumb for skills, prompts and `CLAUDE.md` files

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Add tests
5. Submit a pull request

When a change touches a skill, a stage prompt or a `CLAUDE.md` file, follow [Writing Instructions for AI Models](docs/writing-instructions.md).

### Reviewing With Context Repositories

`wf issue:review -r repo-a repo-b` reviews `repo-a` and lets the reviewer read `repo-b` as read-only context, so a change in `repo-a` that breaks a consumer in `repo-b` is visible. The first `-r` repository is the anchor: it is the repository under review and where config loads from. Every later repository must exist locally, otherwise the command exits with a validation error before any agent starts. Run from inside a `$WF_REPOS_DIR` repository, the current directory becomes the anchor; outside one, wf asks whether the first `-r` repository is the anchor, or prints a warning without a TTY or with `-s`. `--sonar-only` scans the anchor only. Context repositories are granted to the review agent as read-only directories, so the review stage must run on the `agent` or `cli` backend; the `standard` backend ignores them with a warning. To review every repository, use `wf issue -r repo-a repo-b`, which writes one review per repository. After each repository's review, `wf issue` offers a menu to resolve all issues, resolve only errors and warnings, discuss the review, or exit; resolving plans and applies a fix on the current branch, re-reviews, and asks again.

`wf issue:review --save [custom-plan-stem]` writes local reviews to the anchor repo's artifact directory under `~/.wf/<repo>/` as `<YYYY-MM-DDTHHmmssZ>-local-review.<format>` (UTC), or as `<YYYY-MM-DD>-<custom-plan-stem>-review.<format>` when a custom plan stem is given; ticket and PR URL reviews are always saved and cached there as `<ticket-key>-review.<format>`, with the key read from the PR title or source branch through the platform API (`pr-<number>` when none is found), so `--save` is a no-op for them; `-o/--output` writes an extra copy, with relative paths resolved inside that directory.

### Planning With Context Repositories

`wf issue:plan -k PROJ-123 -r repo-a repo-b` plans for `repo-a` and lets the planner read `repo-b` as read-only context. `--custom-plan` still uses only the first repository.

### Running Plans in Git Worktrees

To work on several plans at once, give each plan its own git worktree and run `wf issue` inside it. Each worktree is a separate folder, so the per-repository run lock, the branch, and the `~/.wf/<folder>/` artifact namespace are all independent.

Four rules make this work:

- Place the worktree beside the repository, as a direct child of the repos directory (for example `~/Projects/wf-<plan-stem>`), never inside it. `issue`, `issue:plan` and `issue:implement` reject a nested folder as the anchor, so a worktree under `~/Projects/wf/.worktrees/` cannot run them.
- Copy `wf.config.*` and `verification.policy.json` into the worktree. Both are git-ignored, so a fresh worktree has neither, and wf then falls back to defaults with no API key.
- Create `~/.wf/<worktree-folder>/` before the first run. wf names the artifact folder after the folder it runs from and the plan stage does not create it, so a custom plan passed by absolute path fails with `ENOENT` when the folder is missing.
- Pass `--no-branch`. The worktree already sits on its own branch, and without the flag wf creates a second one.

The `worktree` skill (`src/skills/content/worktree/`, linked into `~/.claude/skills/` and `~/.codex/skills/` by `nr sync:skills`) ships `worktree.sh`, which applies those rules to any repository under `$WF_REPOS_DIR` or the default repos directories (`~/Apps`, `~/Projects`, `~/apps`, `~/projects`). Like wf, it ignores a relative `WF_REPOS_DIR` with a warning and falls back to the defaults. `<name>` is a custom plan stem or a ticket key:

```bash
NAME=2026-11-26-plan-risk-live-exposure-and-unverified-assumptions

# Create ~/Projects/wf-$NAME on branch $NAME from the repo's current branch, copy the config
# files, create ~/.wf/wf-$NAME/, and install dependencies with the detected package manager;
# -a fills the action into the printed wf issue command, -b <branch> overrides the base branch
sh ~/.claude/skills/worktree/worktree.sh implement $NAME -a fix -r wf

cd ~/Projects/wf-$NAME
wf issue -c ~/.wf/wf/$NAME.md -a fix --no-branch --to review   # or -k PROJ-123 for a ticket
git add -A && wf issue:commit

# Move ~/.wf/wf-$NAME/ into ~/.wf/wf/ (tracker subfolders are merged), merge $NAME into the
# repo's checked-out branch, then remove the worktree and the branch
sh ~/.claude/skills/worktree/worktree.sh finish $NAME -r wf
```

To run the script as a plain `worktree` command instead of through `sh ~/.claude/skills/worktree/worktree.sh`, run `sh ~/.claude/skills/worktree/worktree.sh link` once. It makes the script executable, creates `/usr/local/bin` when missing, and symlinks the script to `/usr/local/bin/worktree` with `sudo`, so you may be asked for your password. The manual equivalent is `chmod +x ~/Projects/wf/src/skills/content/worktree/worktree.sh`, then `sudo mkdir -p /usr/local/bin`, then `sudo ln -sf ~/Projects/wf/src/skills/content/worktree/worktree.sh /usr/local/bin/worktree`. Remove it with `sudo rm /usr/local/bin/worktree`. After linking, `worktree implement`, `worktree finish` and `worktree review` work from any directory.

`implement` takes `<name>` as its one positional argument and accepts `-a`, `-b` and `-r`/`--repos` before or after it. `finish` takes the same `<name>` and `-r`. `review` takes `-r <repo> [<context-repo>...]`, where the first value is the repository under review and the rest are read-only context repositories, and it passes every flag it does not know to `wf issue:review`. For all three, `-r` defaults to the repository containing the current directory.

`implement` prints the `wf issue` command to run next, using `-c` when `~/.wf/<repo>/<name>.md` exists and `-k` otherwise, and `-a` from its own `-a` flag (`feature`, `fix` or `investigate`; anything else is rejected before the worktree is created). `finish` refuses to run while the worktree or the main checkout has uncommitted changes, and refuses to overwrite an artifact that already exists in `~/.wf/<repo>/`. Run `wf issue:commit` inside the worktree before `finish`, because it reads the review artifact from the worktree's own artifact folder. In Claude Code, `/worktree implement <name> -a fix [-r repo] [--run]` runs `implement` (and, with `--run`, the printed `wf issue` command), and `/worktree finish <name> [-r repo]` folds the worktree back; the repository defaults to the one containing the current directory, except that `finish` uses the main checkout, so it also works from inside the worktree, and fails when <name> matches no worktree, branch or artifacts. `<name>`, `review -c` and `review -k` reject `/` and `..`, and `review -o` must be a plain file name. Codex loads the same skill from `~/.codex/skills/` when asked for it by name.

### Reviewing a Branch in a Throwaway Worktree

`worktree.sh review` reviews the commits on the branch checked out in a repository against its source branch, without touching the main checkout, and prints the absolute path of the review artifact as its last line (`review artifact: <path>`). Uncommitted changes are not reviewed.

**Skill invocations** (Claude Code; Codex loads the same skill by name):

```bash
# Branch vs its source branch, from inside the repository
/worktree review

# Ticket key: reviews the ticket's open pull request when one exists, else the branch diff
/worktree review WBP-4413
/worktree review WBP-4413 --force -r service-bookingv3

# Custom plan stem: ~/.wf/<repo>/<stem>.md exists
/worktree review 2026-11-26-plan-risk-live-exposure

# Explicit source branch, output name, format, criteria, verification
/worktree review -b release/2026-10.S09-2
/worktree review WBP-4413 -f json --criteria ~/.wf/<repo>-<name>-review/extra-review-criteria.md
/worktree review -o my-review.md --skip-verification
```

Rules the skill applies:

- The repository under review is the one containing the current directory. Every `-r` entry is a read-only context repository. Only when the current directory is outside any repository does the first `-r` entry become the repository under review.
- The optional name is a plan stem when `~/.wf/<repo>/<name>.md` exists, otherwise a ticket key. This is the same rule `implement` uses to choose between `-c` and `-k`.
- `-b <base-branch>` and `-o <output>` belong to the skill. Every other flag (`-f`, `--force`, `--criteria`, `--replace-criteria`, `-t`, `--skip-verification`, `--sonar`, `--figma`, `--comment`, `--session-id`) is passed to `wf issue:review` unchanged.

**Where the artifact lands:**

| Invocation | Artifact |
|------------|----------|
| `/worktree review` | `~/.wf/<repo>-<branch>-review/review-<branch>-review.<format>` |
| `/worktree review <ticket-key>` | `~/.wf/<repo>-<ticket-key>-review/<tracker>/<ticket-key>-review.<format>` |
| `/worktree review <plan-stem>` | `~/.wf/<repo>-<plan-stem>-review/<plan-stem>-review.<format>` (the name `wf issue -c` and `wf issue:commit` use) |
| any of the above with `-o <file>` | `~/.wf/<repo>-<name>-review/<file>` |

`finish` folds these `-review` folders into `~/.wf/<repo>/`.

**Direct script calls**, without the skill:

```bash
sh ~/.claude/skills/worktree/worktree.sh review [-b base] [-c plan-stem | -k ticket-key] [-o output] [-r repo [context-repo...]] [issue:review options...]

sh ~/.claude/skills/worktree/worktree.sh review -r wf --skip-verification
sh ~/.claude/skills/worktree/worktree.sh review -k WBP-4413 -r service-leads-v1 service-bookingv3 --force
sh ~/.claude/skills/worktree/worktree.sh review -c $NAME -r wf
sh ~/.claude/skills/worktree/worktree.sh review -k PROJ-123 -b develop -r wf -f json --criteria ~/.wf/<repo>-<name>-review/extra-review-criteria.md
```

**Branch review with no `-c` or `-k`.** The review is named after the checked-out branch, with each `/` replaced by `-`. Run from inside the repository, it reviews that branch against the `-b` source branch and writes the artifact to `~/.wf/<repo>-<name>-review/review-<name>-review.<format>`. `worktree finish <name> -r <repo>` with the same dashed name then folds that folder into `~/.wf/<repo>/`. It moves only the artifacts, leaves the branch alone, and is optional, because the printed review path is usable as is.

```bash
# On branch feature/login in ~/Projects/wf
worktree review -b master
# review artifact: ~/.wf/wf-feature-login-review/review-feature-login-review.md

worktree finish feature-login -r wf
# moves the review into ~/.wf/wf/review-feature-login-review.md
```

**How it works.** The script cuts a detached worktree at `~/Projects/<repo>-<name>-review` from the merge-base of the two branches and stages the branch's commits in it, so `wf issue:review` sees exactly the branch diff. It copies the repository's `wf.config.*` and `verification.policy.json`, installs dependencies, and runs `wf issue:review -s` with the worktree as the anchor `-r`; a shared base config beside the repository is already beside the worktree. Every top-level `*review-criteria.md` from `~/.wf/<repo>/` is copied into `~/.wf/<repo>-<name>-review/` and listed as `criteria available: <path>`; pass one with an absolute `--criteria` path, because wf resolves a relative one inside the `-review` folder. The worktree is removed on exit, even when the review fails, while the artifact folder stays until `finish`, which deletes the criteria copies and folds the rest into `~/.wf/<repo>/`.

The default source branch is whichever of `origin/HEAD`'s branch (when it still exists on the remote), `develop`, `main` and `master` has the fewest commits between its tip and the branch, preferring `origin/<base>` over a stale local copy. Pass `-b` when the branch was cut from a release branch. The script refuses to start on a detached HEAD, on the source branch itself, when there are no changes against the source branch, or when the worktree folder is left over from an interrupted run (it prints the command to remove it).

If `yarn install` fails in the worktree with a lefthook message about `core.hooksPath`, clear that setting in the main checkout once with `git config --unset-all --local core.hooksPath`. Worktrees share the repository config, and git already uses the shared `.git/hooks` folder without it. `implement` prints a warning when the setting is present.

## License

UNLICENSED

## Support

For issues and questions:

- GitHub Issues: https://github.com/anthropics/claude-code/issues
- Documentation: the [Documentation](#documentation) index above

---

**Built with NestJS, TypeScript, and Claude AI** 🚀

