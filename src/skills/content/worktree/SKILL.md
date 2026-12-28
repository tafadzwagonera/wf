---
name: worktree
description: Run a wf plan or ticket in its own git worktree so several `wf issue` runs can proceed in parallel — create the worktree beside the repo with `worktree.sh implement`, run `wf issue --auto-pilot --no-branch --to commit` inside it, then fold it back with `worktree.sh finish`. `worktree.sh review` reviews the current branch against its source branch in a throwaway worktree and prints the review artifact's absolute path. Use when asked to work on a plan or ticket in a worktree, run wf issues in parallel, clean up a finished wf worktree, or review a branch against its source branch.
argument-hint: '<implement|finish> <plan-stem|ticket-key> [-a feature|fix|investigate] [-r repo] [-b base-branch] [--run] | review [plan-stem|ticket-key] [-r context-repos...] [-b base-branch] [-o output] [issue:review options]'
---

**Category:** Workflow skill (any repository that uses wf).

## Arguments

Invocation: $ARGUMENTS

Parse the invocation as `<command> <name> [flags]`:

- `command` is `implement`, `finish` or `review`. When it is missing or anything else, ask which one the user wants and stop. `review` has its own argument shape, described under Review below; the rest of this section covers `implement` and `finish`.
- `name` is the plan stem or ticket key. A path such as `~/.wf/wf/2026-11-27-foo.md` means the stem `2026-11-27-foo`. When it is missing, ask for it and stop.
- `-a <action>` is the wf action (`feature`, `fix`, `investigate`). `implement` needs it to print a runnable command; when it is missing, ask for it once before running `implement`. `finish` ignores it.
- `-r <repo>` is the repository path or folder name. Default: the repository containing the current directory, from `git rev-parse --show-toplevel`. When the current directory is a `<repo>-<name>` worktree, use the repo it was cut from.
- `-b <base-branch>` is passed through to `implement`. Default: the branch checked out in the main repo.
- `--run` tells the skill to also run the printed `wf issue` command inside the new worktree after `implement`. Without it, `implement` only prepares the worktree and reports the command to run.

Free text after the name that is not a flag (for example "in the wf repo as a fix") maps onto the same values: a repository name fills `-r`, and one of the three action words fills `-a`.

## Purpose

Give each plan or ticket its own git worktree so `wf issue` runs do not block each other on the per-repository lock, the branch, or the `~/.wf/<folder>/` artifact namespace. The script `worktree.sh` in this skill's directory does the setup and teardown; this skill says when to call it and what to run in between.

The script needs four things that a bare `git worktree add` does not give you:

- The worktree sits beside the repository as a direct child of the repos directory (`~/Projects/<repo>-<name>`). `issue`, `issue:plan` and `issue:implement` refuse a nested folder as the anchor.
- `wf.config.*` and `verification.policy.json` are copied in. Both are git-ignored, so a fresh worktree has neither and wf falls back to defaults with no API key.
- `~/.wf/<repo>-<name>/` exists before the first run. wf names the artifact folder after the folder it runs from and the plan stage does not create it.
- `--no-branch` is passed to `wf issue`. The worktree already sits on branch `<name>`.

## Step 1 — Implement

With the parsed arguments and `<skill-dir>` being this skill's base directory:

```bash
sh <skill-dir>/worktree.sh implement <name> -a <action> [-b <base-branch>] -r <repo>
```

`-r` (or `--repos`) is a path or a folder name under `$WF_REPOS_DIR` or `~/Apps`, `~/Projects`, `~/apps`, `~/projects`; it defaults to the repository containing the current directory. `-a` is the wf action (`feature`, `fix` or `investigate`); the script rejects anything else and leaves `-a <action>` as a placeholder when it is omitted. `-b` defaults to the branch checked out in the main repo. The script prints the exact `wf issue` command to run next; it uses `-c` when the plan file exists and `-k` otherwise.

If it warns that `core.hooksPath` is set, clear it once in the main checkout with the command it prints, then rerun `yarn install` (or the detected manager) in the worktree.

## Step 2 — Run and commit inside the worktree

```bash
cd ~/Projects/<repo>-<name>
wf issue --auto-pilot --no-branch --to commit -c ~/.wf/<repo>/<name>.md -a <action>   # or -k <name>
```

Run the `wf issue` line yourself only when the invocation carried `--run`; otherwise report it and stop after Step 1. `--auto-pilot` runs every stage through `commit` without prompts, so no separate `git add` or `wf issue:commit` is needed. The commit happens inside the worktree, so the review artifact stays in `~/.wf/<repo>-<name>/`.

## Step 3 — Finish

Invoked as `finish <name> [-r repo]`; <name> is the plan stem or ticket key without the repo prefix and without `/` or `..`, and without `-r` the repo is the main checkout, even when run from inside the worktree:

```bash
sh <skill-dir>/worktree.sh finish <name> -r <repo>
```

This moves everything under `~/.wf/<repo>-<name>/` into `~/.wf/<repo>/` (tracker subfolders are merged file by file), rebases `<name>` onto the branch checked out in the main repo, fast-forwards that branch to it (no merge commit), removes the worktree and deletes the branch. It also deletes the criteria copies in `~/.wf/<repo>-<name>-review/`, folds the rest of that folder into `~/.wf/<repo>/`, and removes a leftover `~/Projects/<repo>-<name>-review` worktree. It refuses to run while the worktree or the main checkout has uncommitted changes, and refuses to overwrite an artifact that already exists in `~/.wf/<repo>/`, listing every colliding file and moving nothing; it fetches origin and refuses when the base branch is behind `origin/<base>`, and notes files that the base branch and `<name>` both changed since the fork; a review artifact with the same name in both `~/.wf/<repo>-<name>/` and `~/.wf/<repo>-<name>-review/` stops it before anything merges, so remove one copy by hand. On a rebase conflict it stops: resolve it inside the worktree with `git rebase --continue`, rerun the affected tests, then rerun `finish`. After a rebase the branch was tested against an older base, so rerun the tests on the result.

When the worktree was already merged and removed by another step (for example the `conclude-feature` skills), `finish` skips the merge and removal, moves the artifacts, folds the `-review` folder, prunes stale worktree entries, and reports a branch that still needs deleting. Run it in that case too, so no `~/.wf/<repo>-<name>/` folder is left behind.

## Checks before reporting done

- `git -C <repo> worktree list` shows only the main checkout.
- `git -C <repo> branch --list <name>` prints nothing.
- The review and plan artifacts for `<name>` are under `~/.wf/<repo>/`.

## Review

Invoked as `review [plan-stem|ticket-key] [flags]`. It reviews the commits on the branch checked out in the repository against its source branch, without touching the main checkout, and leaves one review artifact in `~/.wf/<repo>-<name>-review/`, which `finish` later folds into `~/.wf/<repo>/`. Uncommitted changes are not part of the review; say so when `git status` shows any.

Parse the invocation:

- The optional positional `name` is a plan stem or a ticket key, decided the same way `implement` decides between `-c` and `-k`: when `~/.wf/<repo>/<name>.md` exists it is a custom plan and becomes `-c <name>` for the script; otherwise it is a ticket key and becomes `-k <name>`. A custom plan review writes `~/.wf/<repo>-<name>-review/<name>-review.<format>`, the flat path `wf issue -c` and `wf issue:commit` use. A ticket review writes wf's own `~/.wf/<repo>-<name>-review/<tracker>/<name>-review.<format>`, the path the wf CLI finds, and wf also looks up the ticket's pull requests; when it finds none, it reviews the branch diff. With no name, the artifact gets the default branch name. `-c` and `-k` only name the artifact: the script always reviews the branch checked out in the repository, so tell the user to check out the ticket's branch first. Running again with the same name writes to the same file; wf serves a cached ticket review unless `--force` is passed, so add `--force` to regenerate one.
- The repository to review is the one containing the current directory (`git rev-parse --show-toplevel`), exactly as `wf issue` treats cwd as the anchor. Every `-r` entry the user gives is a read-only context repository. The script treats the first `-r` value as the repository to review and the rest as context, so when the user gives any `-r` entry, pass the repository to review first: `-r <repo> <ctx1> <ctx2>`. Only when the current directory is not inside a git repository does the first user-given `-r` entry become the repository to review and the rest context.
- `-b <base-branch>` is the source branch. Default: whichever of the branch `origin/HEAD` points at (when it still exists on the remote), `develop`, `main` and `master` has the fewest commits between its tip and the branch; `origin/<base>` is preferred over a stale local copy. Ask for it when the script reports that it cannot detect one, and pass it explicitly when the branch was cut from a release branch.
- `-o <output>` names the artifact file, relative to `~/.wf/<repo>-<name>-review/`. Default: `<plan-stem>-review.<format>` for a plan, `review-<branch>-review.<format>` with no name, where `<format>` comes from `-f` (default `md`); with a ticket key there is no default and wf's tracker artifact is reported.
- Every other flag (`-f/--format`, `--force`, `--criteria`, `--replace-criteria`, `-t/--tracker`, `--skip-verification`, `--sonar`, `--figma`, `--comment`, `--session-id`) is passed to `wf issue:review` unchanged.

```bash
sh <skill-dir>/worktree.sh review [-b <base-branch>] [-c <plan-stem> | -k <ticket-key>] [-o <output>] [-r <repo> [<context-repo>...]] [issue:review options...]
```

Flags may come before or after `-r`. A `-r` list ends at the next token that starts with `-`.

The script cuts a detached worktree at `~/Projects/<repo>-<name>-review` (`<name>` is the ticket key, plan stem or branch), a direct child of the repos directory, at the merge-base of the two branches and stages the branch's changes in it. The shared `wf.config.*` beside the repository is already beside the worktree, so nothing is copied for it. It copies the repository's own config files, installs dependencies, runs `wf issue:review -s` with the worktree as the anchor `-r`, removes the worktree (even on failure), and prints `review artifact: <absolute path>` as its last line. The artifact folder `~/.wf/<repo>-<name>-review/` stays until `finish`.

Criteria files: every top-level `*review-criteria.md` in `~/.wf/<repo>/` is copied into `~/.wf/<repo>-<name>-review/` and listed as `criteria available: <absolute path>`. The copies are not passed to `wf issue:review`; the user picks one at run time, for example `/worktree review <name> --criteria ~/.wf/<repo>-<name>-review/bar-review-criteria.md`. wf resolves a relative criteria path inside `~/.wf/<basename of the first -r>/`, which here is the `-review` folder, so absolute paths are the reliable form. Ticket pull request discovery now searches the `-review` folder name as the repository slug, so it may find nothing and review the branch diff instead; the ticket review cache is also keyed on that folder, so a fresh `-review` folder never hits it before `finish` folds the artifact back. `finish` folds the review artifacts into `~/.wf/<repo>/`.

The script refuses to start when the repository is on a detached HEAD, on its source branch, has no changes against the source branch, or when the worktree folder already exists from an interrupted run (remove it with the command it prints). When `wf issue:review` fails, the worktree is still removed; report the error output.

Example: `/worktree review WBP-4413 --force -r service-bookingv3` run from `~/Projects/service-leads-v1` becomes `sh <skill-dir>/worktree.sh review -k WBP-4413 -r service-leads-v1 service-bookingv3 --force` and reports `~/.wf/service-leads-v1-WBP-4413-review/jira/WBP-4413-review.md`. `/worktree review 2026-11-26-foo` run from `~/Projects/wf`, where `~/.wf/wf/2026-11-26-foo.md` exists, becomes `sh <skill-dir>/worktree.sh review -c 2026-11-26-foo -r wf` and reports `~/.wf/wf-2026-11-26-foo-review/2026-11-26-foo-review.md`.

Report the printed absolute path to the user as the file to open; do not paste the review itself. Before reporting done, confirm `git -C <repo> worktree list` shows only the main checkout, no `~/Projects/<repo>-<name>-review` folder remains, and the printed file exists.
