---
name: wf-worktree
description: Run a wf plan or ticket in its own git worktree so several `wf issue` runs can proceed in parallel — create the worktree beside the repo with `wf-worktree.sh start`, run `wf issue --no-branch` inside it, commit there, then fold it back with `wf-worktree.sh finish`. Use when asked to work on a plan or ticket in a worktree, run wf issues in parallel, or clean up a finished wf worktree.
argument-hint: '<start|finish> <plan-stem|ticket-key> [-a feature|fix|investigate] [-r repo] [-b base-branch] [--run]'
---

**Category:** Workflow skill (any repository that uses wf).

## Arguments

Invocation: $ARGUMENTS

Parse the invocation as `<command> <name> [flags]`:

- `command` is `start` or `finish`. When it is missing or anything else, ask which one the user wants and stop.
- `name` is the plan stem or ticket key. A path such as `~/.wf/wf/2026-11-27-foo.md` means the stem `2026-11-27-foo`. When it is missing, ask for it and stop.
- `-a <action>` is the wf action (`feature`, `fix`, `investigate`). `start` needs it to print a runnable command; when it is missing, ask for it once before running `start`. `finish` ignores it.
- `-r <repo>` is the repository path or folder name. Default: the repository containing the current directory, from `git rev-parse --show-toplevel`. When the current directory is a `<repo>-<name>` worktree, use the repo it was cut from.
- `-b <base-branch>` is passed through to `start`. Default: the branch checked out in the main repo.
- `--run` tells the skill to also run the printed `wf issue` command inside the new worktree after `start`. Without it, `start` only prepares the worktree and reports the command to run.

Free text after the name that is not a flag (for example "in the wf repo as a fix") maps onto the same values: a repository name fills `-r`, and one of the three action words fills `-a`.

## Purpose

Give each plan or ticket its own git worktree so `wf issue` runs do not block each other on the per-repository lock, the branch, or the `~/.wf/<folder>/` artifact namespace. The script `wf-worktree.sh` in this skill's directory does the setup and teardown; this skill says when to call it and what to run in between.

The script needs four things that a bare `git worktree add` does not give you:

- The worktree sits beside the repository as a direct child of the repos directory (`~/Projects/<repo>-<name>`). `issue`, `issue:plan` and `issue:implement` refuse a nested folder as the anchor.
- `wf.config.*` and `verification.policy.json` are copied in. Both are git-ignored, so a fresh worktree has neither and wf falls back to defaults with no API key.
- `~/.wf/<repo>-<name>/` exists before the first run. wf names the artifact folder after the folder it runs from and the plan stage does not create it.
- `--no-branch` is passed to `wf issue`. The worktree already sits on branch `<name>`.

## Step 1 — Start

With the parsed arguments and `<skill-dir>` being this skill's base directory:

```bash
sh <skill-dir>/wf-worktree.sh start -a <action> [-b <base-branch>] <repo> <name>
```

`<repo>` is a path or a folder name under `$WF_REPOS_DIR` or `~/Apps`, `~/Projects`, `~/apps`, `~/projects`. `-a` is the wf action (`feature`, `fix` or `investigate`); the script rejects anything else and leaves `-a <action>` as a placeholder when it is omitted. `-b` defaults to the branch checked out in the main repo. The script prints the exact `wf issue` command to run next; it uses `-c` when the plan file exists and `-k` otherwise.

If it warns that `core.hooksPath` is set, clear it once in the main checkout with the command it prints, then rerun `yarn install` (or the detected manager) in the worktree.

## Step 2 — Run and commit inside the worktree

```bash
cd ~/Projects/<repo>-<name>
wf issue -c ~/.wf/<repo>/<name>.md -a <action> --no-branch --to review   # or -k <name>
git add -A && wf issue:commit
```

Run the `wf issue` line yourself only when the invocation carried `--run`; otherwise report it and stop after Step 1. Answer no when wf asks whether to pull; the branch was just cut from the base. Commit from inside the worktree so `issue:commit` finds the review artifact in `~/.wf/<repo>-<name>/`. Follow the `conclude-feature` or `conclude-feature-wf` skill for the commit message.

## Step 3 — Finish

Invoked as `finish <name> [-r repo]`:

```bash
sh <skill-dir>/wf-worktree.sh finish <repo> <name>
```

This moves everything under `~/.wf/<repo>-<name>/` into `~/.wf/<repo>/` (tracker subfolders are merged file by file), merges `<name>` into the branch checked out in the main repo, removes the worktree and deletes the branch. It refuses to run while the worktree or the main checkout has uncommitted changes, and refuses to overwrite an artifact that already exists in `~/.wf/<repo>/`. Resolve merge conflicts in the main checkout and rerun the affected tests.

When the worktree was already merged and removed by another step (for example the `conclude-feature` skills), `finish` skips the merge and removal, moves the artifacts, prunes stale worktree entries, and reports a branch that still needs deleting. Run it in that case too, so no `~/.wf/<repo>-<name>/` folder is left behind.

## Checks before reporting done

- `git -C <repo> worktree list` shows only the main checkout.
- `git -C <repo> branch --list <name>` prints nothing.
- The review and plan artifacts for `<name>` are under `~/.wf/<repo>/`.
