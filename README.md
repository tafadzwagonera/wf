# wf — Issue Workflow CLI

A **NestJS-based CLI** that orchestrates the `issue:*` pipeline — fetch, plan, implement, review, commit, and PR — with pluggable AI providers and issue tracker integrations.

## Features

- 🎯 **Jira Integration** - Create, read, update Jira tickets with Markdown ↔ ADF conversion
- 🌳 **Git Automation** - Branch management, conventional commits, and more
- 🤖 **AI-Powered** - Claude integration for intelligent planning and code generation
- 🩺 **Provider-Aware Diagnostics** - Blank or blocked AI stage responses fail fast with provider/model context instead of generic parse errors
- 🔍 **Resolved Provider Transparency** - Every AI call prints `ℹ llm.adapter resolved-provider=<provider> resolved-model=<model>` to the terminal so the active provider and model are visible for each stage
- 🧭 **Unified CLI Presentation** - Stage headers, progress updates, and workflow outcomes now use a consistent terminal presenter
- 🪵 **Persisted Fatal Errors** - Fatal errors are written to the daily `~/.wf/logs/agent-YYYY-MM-DD.log` file for post-mortem review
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

**Getting started**

- [Release](docs/release.md) — release types, binary installation, and publishing a release
- [Configuration](docs/configuration.md) — `wf.config.*` quick setup, stage options, timeouts, verification, tokens, and config examples
- [Commands](docs/commands.md) — every `wf issue:*` command, its flags, agent backends, and the Bitbucket repository commands

**Design decisions**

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

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Add tests
5. Submit a pull request

### Reviewing With Context Repositories

`wf issue:review -r repo-a repo-b` reviews `repo-a` and lets the reviewer read `repo-b` as read-only context, so a change in `repo-a` that breaks a consumer in `repo-b` is visible. The first `-r` repository is the anchor: it is the repository under review and where config loads from. Every later repository must exist locally, otherwise the command exits with a validation error before any agent starts. Run from inside a `$WF_REPOS_DIR` repository, the current directory becomes the anchor; outside one, wf asks whether the first `-r` repository is the anchor, or prints a warning without a TTY or with `-s`. `--sonar-only` scans the anchor only. Context repositories are granted to the review agent as read-only directories, so the review stage must run on the `agent` or `cli` backend; the `standard` backend ignores them with a warning. To review every repository, use `wf issue -r repo-a repo-b`, which writes one review per repository.

### Running Plans in Git Worktrees

To work on several plans at once, give each plan its own git worktree and run `wf issue` inside it. Each worktree is a separate folder, so the per-repository run lock, the branch, and the `~/.wf/<folder>/` artifact namespace are all independent.

Four rules make this work:

- Place the worktree beside the repository, as a direct child of the repos directory (for example `~/Projects/wf-<plan-stem>`), never inside it. `issue`, `issue:plan` and `issue:implement` reject a nested folder as the anchor, so a worktree under `~/Projects/wf/.worktrees/` cannot run them.
- Copy `wf.config.*` and `verification.policy.json` into the worktree. Both are git-ignored, so a fresh worktree has neither, and wf then falls back to defaults with no API key.
- Create `~/.wf/<worktree-folder>/` before the first run. wf names the artifact folder after the folder it runs from and the plan stage does not create it, so a custom plan passed by absolute path fails with `ENOENT` when the folder is missing.
- Pass `--no-branch`. The worktree already sits on its own branch, and without the flag wf creates a second one.

The `wf-worktree` skill (`src/skills/content/wf-worktree/`, linked into `~/.claude/skills/` and `~/.codex/skills/` by `nr sync:skills`) ships `wf-worktree.sh`, which applies those rules to any repository under `$WF_REPOS_DIR` or the default repos directories (`~/Apps`, `~/Projects`, `~/apps`, `~/projects`). `<name>` is a custom plan stem or a ticket key:

```bash
NAME=2026-11-26-plan-risk-live-exposure-and-unverified-assumptions

# Create ~/Projects/wf-$NAME on branch $NAME from the repo's current branch, copy the config
# files, create ~/.wf/wf-$NAME/, and install dependencies with the detected package manager;
# -a fills the action into the printed wf issue command, -b <branch> overrides the base branch
sh ~/.claude/skills/wf-worktree/wf-worktree.sh start -a fix wf $NAME

cd ~/Projects/wf-$NAME
wf issue -c ~/.wf/wf/$NAME.md -a fix --no-branch --to review   # or -k PROJ-123 for a ticket
git add -A && wf issue:commit

# Move ~/.wf/wf-$NAME/ into ~/.wf/wf/ (tracker subfolders are merged), merge $NAME into the
# repo's checked-out branch, then remove the worktree and the branch
sh ~/.claude/skills/wf-worktree/wf-worktree.sh finish wf $NAME
```

`start` prints the `wf issue` command to run next, using `-c` when `~/.wf/<repo>/<name>.md` exists and `-k` otherwise, and `-a` from its own `-a` flag (`feature`, `fix` or `investigate`; anything else is rejected before the worktree is created). `finish` refuses to run while the worktree or the main checkout has uncommitted changes, and refuses to overwrite an artifact that already exists in `~/.wf/<repo>/`. Run `wf issue:commit` inside the worktree before `finish`, because it reads the review artifact from the worktree's own artifact folder. In Claude Code, `/wf-worktree start <name> -a fix [-r repo] [--run]` runs `start` (and, with `--run`, the printed `wf issue` command), and `/wf-worktree finish <name> [-r repo]` folds the worktree back; the repository defaults to the one containing the current directory. Codex loads the same skill from `~/.codex/skills/` when asked for it by name.

If `yarn install` fails in the worktree with a lefthook message about `core.hooksPath`, clear that setting in the main checkout once with `git config --unset-all --local core.hooksPath`. Worktrees share the repository config, and git already uses the shared `.git/hooks` folder without it. `start` prints a warning when the setting is present.

## License

UNLICENSED

## Support

For issues and questions:

- GitHub Issues: https://github.com/anthropics/claude-code/issues
- Documentation: the [Documentation](#documentation) index above

---

**Built with NestJS, TypeScript, and Claude AI** 🚀

