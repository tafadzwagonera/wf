---
name: plan
description: Plan review gate — thorough self-review before exiting plan mode. Use when working in plan mode or preparing to call ExitPlanMode.
---

## Before calling ExitPlanMode

Verify every line reference, return type, and call chain claim against actual source code before presenting the plan for approval. Do not rely on memory — re-read the relevant files to confirm.

Whenever a sub-agent tool is available, you must have sub-agents review the plan for accuracy and design consistency before presenting it, even when the plan is small or touches one file. Do not do that review inline. Every sub-agent must run on a low-cost model (for example Haiku in Claude Code, or the cheapest model the tool offers): the sub-agents only gather cited evidence, so a cheap model is enough and you do the judging. Only when no sub-agent tool is available, run the same checks inline with read-only tools.

- **Sub-agents investigate, you judge.** Sub-agents only discover: they read the code, collect file:line evidence (including refuting and partial evidence), and give recommendations. They never decide whether a plan claim stands, and never assign severity or risk. You weigh their evidence for consistency and user impact, then keep, discard, reclassify, or re-score each claim. Your only inline reading is re-reading the lines a sub-agent cited.
- **Treat every plan claim as a hypothesis.** Each risk, assumption, reuse candidate, line reference, call chain, and cited convention is a hypothesis until a read-only sub-agent reports file:line evidence that confirms or refutes it, including the call sites, consumers, and tests that bound how often it is hit. Ask for the evidence that would disprove it, not for agreement. A refuted assumption becomes a risk, stated with the evidence that disproved it.
- **Brief every sub-agent the same way.** Each brief names one hypothesis or thread, requires file:line citations with the exact quote of each cited line for every claim, and states that uncited claims will be discarded. The brief must not ask the sub-agent to rate, downgrade, or discard anything, and must tell it to use read-only tools only and never modify anything.
- **Split by independent thread, in parallel.** Dispatch one read-only sub-agent per thread in a single message: one confirms each reuse candidate still fits this ticket, one traces the real call sites and consumers for each repository or area, one per workspace package (above five packages, group the packages so at most five of these sub-agents run), or one for the repository when no packages are listed, reports file:line evidence that confirms or refutes each framework and library named in the detected repository conventions (a dependency entry plus an import or config file confirms; none found refutes); one verifies the other cited conventions still hold for the files being changed. Name a framework or library in the plan only when its evidence is confirmed, and list a refuted one under risks with the evidence that refuted it. A single-repository, single-area plan still gets these dispatches. Do not present the plan until every sub-agent you dispatched has returned a result: a launch acknowledgement is not a result.
- **Discard what is not evidenced.** Drop any sub-agent claim without a file:line citation and quote it actually read, and re-read the cited lines yourself before adopting a surprising one.
- **Record the outcome.** Revise the plan from substantiated findings only, and keep the evidence for any risk you retain.

A hook deterministically blocks plan submission until this review is recorded: depending on the CLI, either a PreToolUse hook denies ExitPlanMode, or a Stop hook blocks any turn whose final message contains a `<proposed_plan>` block. Once the verification and adversarial review above pass, run `~/Projects/wf/src/hooks/plan-review-gate.sh mark` from the project directory, then present the plan. The marker is consumed when the plan goes through and expires after 60 minutes, so re-run it after revising a plan.

## After approval

Write the approved plan as a self-contained markdown file named `YYYY-MM-DD-<slug>.md` under `~/.wf/<project-dir>/`, where `<project-dir>` is the directory the user names (it varies per request). Verify the file is present and readable (`ls -la` plus a read-back), report the file list, then stop and wait for further instructions. Plan approval is not implementation approval; do not touch code.

`ExitPlanMode`'s own result always says something like "You can now start coding" — that is generic tool boilerplate, not a signal specific to this workflow, and it does not override the instruction above. Treat it as noise; still write the dated plan file and stop.

## Manual edits to agent folders

`wf issue` runs the implementer headless, and the CLI denies every write under `.claude/`, `.codex/` and `.gemini/`, so a step that writes there stops the run. Put each such edit in a `Manual edits (before the run)` section, outside `Steps`, as the path plus the exact change, so the person applies it before `wf issue -c`. Still count the path in `Critical files`, and keep enforced searches repo-wide: they pass once the edits land.

## Size the changeset first

Before drafting, count the write targets. List the entry points, then send one low-cost read-only sub-agent per flow, using the same model rule as above. Each brief must ask for four items:

- (a) the call chain with file:line citations and the exact quote of each cited line;
- (b) every path the change would write, including callers, specs, docs, manual tests and deletions, but not files only read;
- (c) a count of distinct paths;
- (d) a recommended boundary, with evidence.

Sub-agents count and cite but never decide the split. Re-read a sample of the cited lines, merge the lists, remove duplicates and use that merged count.

## Test parallel worktree execution

When the merged count exceeds 15 written paths, dispatch one sub-agent per candidate part in parallel before you choose a split, so the worktree decision rests on cited evidence. When the tool has no sub-agents, gather the same evidence inline with read-only tools. Beyond the standard brief, each brief asks for the call chain from the part's entry point through the proposed solution, and for evidence on both sides:

- **Corroborating:** the part's written paths from the sizing step overlap no other part's, and nothing else calls or reads what it writes.
- **Disproving:** a shared file, type, constant or spec; a caller that needs another part's new signature; a lockfile, barrel or config edit that would conflict on merge.

Run a part in its own git worktree only when no disproving item is left unresolved by the plan's ordering, so the merges do not conflict. Record each such part with its cited evidence and a `Depends on` entry for any part it waits for. When the evidence disproves independence, write sequential documents instead.

## Splitting large plans

Split the approved plan into several standalone documents in the same directory when the merged count exceeds 15 written paths: it has several themes, it has independent phases that would each be a separate `wf issue` run, or it touches more than one repository. Keep a small, single-theme, single-repository plan as one document.

- **Ordered, self-contained documents of 15 written paths or fewer.** Each document leaves the tree green and has its own `Depends on` section. Its heading reads `Critical files (N written)`, with N at most 15.
- **One document per theme or phase**, named `YYYY-MM-DD-<slug>.md`.
- **One document per repository**, named `YYYY-MM-DD-<slug>-<repo>.md`, generated automatically whenever the plan touches more than one repository. Each repository document holds only the steps, files, and verification for that repository, and names the repository directory it must run in.
- When a plan is split by both theme and repository, write one document per theme-repository pair and keep the same slug prefix so the files sort together.

Every document must stand alone, because each is later fed to `wf issue -c <plan>.md` by itself with no access to this conversation. Each one includes:

- Context: why the change is needed, copied rather than referenced.
- Its own scope, steps, critical files, constraints, risks, approvals already granted, and verification.
- `Depends on`: the other documents that must be done first, by filename, and what each provides (for example, the interface or contract this document uses). Write `None` when it stands first.
- Any cross-repository contract (API shape, types, names) repeated in full in every document that relies on it, so no document needs another one open.

Do not leave a document that says "see the other plan" for essential facts. After writing, report the files in the order they should run. These files are consumed as `wf issue -c <plan>.md` inputs, and the user drives implementation separately.

Once the plan files are written and verified, end the turn and wait for further instructions.
