# Known Issues

## CLI plan stage JSON output is non-deterministic

**Status**: Mitigated with fallback — monitoring for upstream fix

The Claude CLI implements `--json-schema` via an internal `StructuredOutput` **deferred tool**, not the API's native structured output. The model must call `ToolSearch` then `StructuredOutput` to emit JSON — a tool-call chain that competes with codebase exploration tools and fails non-deterministically.

```
IssueCommand.run()
 └─ PlanStageService.generatePlanFromAgent()
     └─ StageAgentService.generatePlan()
         └─ runCliStagePrompt()                          ◄── incomplete-work loop
             ├─ buildCliArgs(--json-schema, --allowedTools, --resume)
             └─ spawnCli() → NDJSON stream
                 ├─ 1. structured_output  ◄── --json-schema → ToolSearch → StructuredOutput
                 ├─ 2. result             ◄── CLI summary field
                 ├─ 3. assistant_text     ◄── message.content[].text (last turn)
                 └─ stall detection (2 empty passes) → resume session OR AiProviderError
                     └─ PlanStageService fallback → AiService.generatePlan()
```

Each extraction path logs `[claude-cli] Result extracted via <source> (pass N)` so the active path is always visible. When the extracted content still fails stage parsing, the formatted Zod error is printed to the terminal and recorded as a single-line `stage.parse_failure` ERROR entry (with stage and provider session ID) in the daily `~/.wf/logs/agent-YYYY-MM-DD.log`, so parse failures are observable even when a downstream repair or fallback later succeeds. The four observed modes:

| # | `structured_output` | `result` | `assistant_text` | Outcome |
|---|---------------------|----------|-------------------|---------|
| 1 | populated | — | — | Primary path extracts JSON |
| 2 | — | prose | — | `parseJsonResponse` extracts JSON or fallback engages |
| 3 | — | — | populated | Fallback captures text; `parseJsonResponse` extracts JSON |
| 4 | — | — | — | Stall detection → AiProviderError → PlanStageService fallback |

**Root cause**: `ToolSearch` → `StructuredOutput` competes with `Read`, `Glob`, `Grep`, `Bash` for the model's tool-call budget. In multi-turn exploration conversations, the model non-deterministically skips the `StructuredOutput` call.

**Strict-output nulls**: strict-mode schema normalization rewrites optional properties as required-but-nullable, so CLI structured output legitimately fills optional fields with `null`. Every plan-facing optional field — including nested `verification` step fields, `phases[].verifyAfter`, and the metadata fields stamped after parsing (`provider`, `source`, `timestamp`) — absorbs those nulls at the Zod boundary via `nullableOptional`, so a null-laden pass 1 parses directly instead of triggering the completions validation-correction fallback (previously one extra billed provider call on every plan generation).

**Monitoring**: When future CLI versions adopt native API structured output (not the deferred tool), `structured_output` should become the consistent primary path and the `result` / `assistant_text` fallbacks should stop appearing in logs.

**Files**: `src/integrations/ai/stage-agent.service.ts`, `src/integrations/ai/adapters/claude-cli-runner.ts`

## node-fetch polyfill required for Node < 18

**Status**: Fixed — permanent workaround

The `@anthropic-ai/sdk` client constructor expects a `fetch` implementation. On Node < 18 (or when `globalThis.fetch` is undefined due to `.nvmrc` version pinning in target repos), the SDK throws at construction time. The Anthropic adapter resolves fetch via `globalThis.fetch ?? require('node-fetch')` and passes it explicitly to `new Anthropic({ fetch })`.

**Workaround for consumers**: Run `nvm use 22` before `wf` when working in repos with older `.nvmrc` files.

**Files**: `src/integrations/ai/adapters/anthropic.adapter.ts`

## `@octokit/rest` pinned to v18 (3 moderate ReDoS advisories)

**Status**: Deferred — tracked, not fixed

`@octokit/rest` is pinned to `^18`. Every version past v18 (19 through the current 22.x) is ESM-only, while `wf` is a pure CommonJS project (`"type": "commonjs"`) that ships as a single-executable binary via esbuild/postject. Upgrading requires converting `GitHubAdapter`'s static `import { Octokit } from '@octokit/rest'` to a dynamic `await import('@octokit/rest')`, plus re-verifying the SEA binary build still bundles an ESM dependency correctly.

`yarn audit` flags 3 moderate ReDoS (catastrophic backtracking) advisories in `@octokit/request-error`, `@octokit/plugin-paginate-rest`, and `@octokit/request`, all bundled transitively by `@octokit/rest@18`. Exploitability is low in practice — triggering them requires a malicious GitHub API response, and GitHub is a trusted, controlled service.

**To fix**: Migrate `GitHubAdapter` to lazy ESM import, bump `@octokit/rest` to `^22`, re-test the GitHub integration end-to-end (create ticket, PR, comments, search), and confirm the esbuild SEA bundle still packages correctly.

**Files**: `src/integrations/issue-trackers/github/github-adapter.ts`, `package.json`

## skill-gate frontend gate covers `.vue`, `.jsx`, and `.tsx`

**Status**: By design — each frontend stack has its own skill

`src/hooks/skill-gate.sh` requires `nuxt` for `.vue` edits and `react` for `.jsx` and `.tsx` edits (and the matching Codex `apply_patch` headers). A session that edits both kinds needs both skills. `.css`, `.html`, `.htm`, `.vue`, `.jsx`, and `.tsx` edits also need `ux`. `.ts` and `.tsx` edits also need `typescript`. Stack gates add `nestjs` (`.ts` in a package depending on `@nestjs/core`), `express` (`express`, or a `.js` or `.ts` edit when `git status` shows both `.js` and `.ts` files changed), `typeorm` (`*.entity.ts`, `migrations/*.ts`, `*data-source*.ts`, or a `typeorm` dependency), `serverless` (`serverless.yml|yaml|ts`, `template.yaml`), and `ecs` (`Dockerfile*`, `task-definition*.json`). Dependency checks read only the nearest `package.json` and fail open when it is missing or unreadable. Commit `6a5dd00e` originally gated `.vue`, `.jsx`, and `.tsx` behind a single skill.

**Files**: `src/hooks/skill-gate.sh`

## Skills re-injected on resumed provider sessions

**Status**: Mitigated for the implement stage — skills the plan stage already injected are skipped on resume

`wf` pastes skill text (for example `test-driven-development` and `coding-style`) into the stage prompt itself. When the implement stage resumes the plan stage's provider session, the session already holds that text, but `wf` pastes it again and logs `Skill('<name>') loaded` a second time. This wastes tokens and repeats instructions. Stage records now store `loadedSkills`, and the implement stage skips those skills when it resumes the session that holds them (logging `Skill('<name>') already loaded in session, skipping`). Skipped skills are still re-sent in full on continuation passes, so a compacted session gets them back. Verification fix rounds, including plan-step verification rounds, send only a one-line reminder to follow the loaded skills (the implement skills plus any the resumed session holds) and do not reload them. Changing the model between stages does not start a fresh session, so skipping applies then too. The first plan stage has no earlier session to resume from, so it injects its skills in full, and when its first attempt reports a provider session, a plan-quality retry continues that session and does not resend the skills it loaded. The review-resolution plan and implement ("Resolve all the issues" after a review) always start a new session and load every skill in full.

In a multi-repo implement run, each repo gets its own provider session, but only the primary repo's session ID is saved on the stage record. Loaded-skill tracking therefore covers the primary repo only; the other repos keep receiving the full skills. A stale resume ID is rejected by the provider; the implement stage does not retry with a fresh session (see the limits below).

`Skill: <name>` log lines are separate. They are the model's own Skill tool calls, not `wf` injections.

**Workaround**: None needed for the implement stage.

**Files**: `src/skills/skill-content.ts`, `src/common/session/session.service.ts`, `src/commands/issue.command.ts`

## Limits of skill reminders in verification fix rounds

**Status**: Open — accepted trade-off for skipping skill reloads

Verification fix rounds (programmatic checks, plan-step fidelity and design conformance) resume the implement session and send a one-line reminder such as ``Follow the loaded skills: `coding-style` and `test-driven-development`.`` instead of the skill text. This relies on the session still holding that text.

- **Compaction after the last full send**: continuation passes re-send the full skill text, but fix rounds do not. If the provider compacts the session after the last continuation pass (or after the first prompt when no continuation ran), later fix rounds, including repeated plan-step rounds, send the reminder only.
- **Stale session in implement**: if the recorded session no longer exists, the provider rejects the resume ID (`No conversation found with session ID`). Other stages retry without it, but the implement stage has no such fallback, so the run fails instead of starting a fresh session with the full skills.
- **Multi-repo runs**: only the primary repo resumes the plan session. Other repos start their own sessions, get the full skills in their first prompt, and their fix rounds are reminded of the implement skills only.
- **Reminder only**: the reminder names skills but cannot check that the model followed them.

**Workaround**: Keep a skill's key rules in the repo's `CLAUDE.md` or `AGENTS.md` so they survive compaction or a fresh session.

**Files**: `src/implement/implementer.agent.ts`, `src/integrations/ai/adapters/shared-routing.ts`, `src/skills/skill-content.ts`

## Step fidelity prefetch starts after verification instead of alongside it

**Status**: Open — cause not yet confirmed; extra logging and partial reuse proposed

After the implement stage edits code, `wf` runs the verification scripts (tests, typecheck, build) and then asks a second model to compare each plan step with the diff (the step fidelity check).
The two jobs do not depend on each other, so the implement stage starts the fidelity check in the background when the first verification pass begins (the prefetch), and reuses its result after verification when the change signature still matches.
In observed runs the check starts only after the scripts finish, so the jobs run one after the other.
In a medium-complexity plan run on `claude-cli` (2026-12-21 23:14 UTC) verification took about 41 s and the fidelity check about 94 s; the first fidelity model call was logged 2 ms after the last script finished and none earlier, so the run took about 135 s instead of about 94 s.
The result is the same either way; only the run is slower.

```
Intended
  verification:    |-------- 41s --------|
  fidelity check:  |------------- 94s -------------|

Observed
  verification:    |-------- 41s --------|
  fidelity check:                         |------------- 94s -------------|
```

```
ImplementerAgent.runBackend()
 ├─ armFidelityPrefetch()                       ◄── builds the prefetch (skipped for the same reasons as plan-step verification, except no-changes)
 └─ runAdapterCaptureError()
     └─ ClaudeCliAdapter.evaluateVerificationPass()
         ├─ onVerificationStart()               ◄── fidelityPrefetch.start() → verifyAll() in the background
         └─ runProgrammaticVerification()       ◄── test, typecheck, build
ImplementerAgent.executeRefresh()
 └─ verifyStepsWithPrefetch()
     └─ fidelityPrefetch.take()                 ◄── reuses the result when the change signature matches
```

Every prefetch decision logs `step-fidelity.prefetch reason=<reason>` in the daily `~/.wf/logs/agent-YYYY-MM-DD.log`.
The observed reasons:

| `reason` | Meaning |
|----------|---------|
| `used` | The prefetched result was reused |
| `skipped-unchanged` | The tree still matched the run-start baseline when verification began, so nothing was started |
| `superseded` | A later start with a changed tree replaced the pending run |
| `discarded-signature-changed` | The tree changed before the result was taken, so the check runs again |
| `failed` | Reading the change signature or the run itself failed; a failed signature read in start() leaves any pending or taken prefetch unchanged |
| `partial-reuse` | The implementer reported plan problems, so only the reported steps are checked again after the prefetch finishes, and at most the configured concurrency is in flight (`reused=N rerun=M` gives the step counts) |
| `discarded-global-failure` | The prefetch failed to read the diff, so its empty verdicts were never checked; every step is verified again in one fresh run after the prefetch finished (logged right after `used`). This applies even when no step was reported, replacing the earlier as-is return, and costs one extra fidelity batch. |
| `armed` | The prefetch was built for `steps=N` assessed steps; arming runs before the implementer, so it assumes changes exist, and a run that ends with no changes still logs `armed` before verification is skipped with `no-changes` (logged as `step-verify.skipped reason=no-changes`) |
| `not-armed` | No prefetch was built, and `skip=<reason>` names why |
| `start-requested` | The adapter called `start()` when verification began |
| `started` | `start()` saw a changed tree and launched the run |
| `verify-begin` | The run began, and `elapsedMs` is the time since the prefetch was built |
| `unavailable` | `take()` found no prefetch, because no start stored a run, so a full run follows |
| `already-taken` | `take()` ran again after the prefetch was consumed, so a full run follows. This happens during a second full refresh, after a round-1 assessor failure or a fix round that settled no step, and it is not the late-start symptom |

take() now waits for a pending start() before it checks for a stored run, so a start that has not yet stored its run no longer causes `unavailable` and a second full batch.
The agent backends (`anthropic-agent` and `openai-agent`) never call `onVerificationStart`, so they log `reason=unavailable` on every run, and that line alone is not the late-start symptom.

**Plan problems**: when the implementer reports that it could not do a step as written, that note is added to the step's fidelity prompt so the checker accepts the alternative.
A prefetched verdict for a reported step would judge the literal text and flag the deliberate change.
Each step's prompt depends only on its own text, intent and report, so `executeRefresh` keeps the prefetched verdicts for unreported steps and `verifyStepsWithPrefetch` checks only the reported steps again, after `take()` has awaited the prefetch.
The two batches never overlap, and `mergeFidelityRerun` combines them.
This ran as a full double run three times on 2026-12-21 (17:58, 20:58 and 22:00 UTC).
It explains the double run in those cases, not the late start, which also occurs when the prefetch is used.

A prefetch discarded on a signature change still overlaps a full run (4 calls in flight against a limit of 2) and cannot be cancelled.

**Root cause**: unconfirmed.
The code calls `start()` before the scripts run, and a spike that ran the real prefetch next to real verification in a throwaway repo launched the batch 70 ms after `start()`.
Git calls stayed near 30 ms and the event loop stayed free while `yarn test` and `yarn build` ran.
Three candidates remain, and today's logs cannot tell them apart:

- `onVerificationStart` is not called at the start of the pass, or `fidelityPrefetch` is undefined at that moment.
- `start()` fails without a log.
  Rejections are now caught and logged as `reason=failed`.
- Something specific to a target repo slows `start()`, such as a large untracked tree.

The new `armed`, `start-requested`, `started` and `verify-begin` lines locate the late start.
The `agent` implement backend (`anthropic-agent`, `openai-agent`) never calls `onVerificationStart`, so the prefetch never starts there.
The backend inherits the provider's `backend` setting and falls back to `agent`.

**Workaround**: None needed for correctness.
To measure it, compare the `Running verification (pass N)` line with the first `step-fidelity.batch` line in the daily log.
A gap close to the verification time means no overlap.

## `.wf/` directory artifacts in target repos

**Status**: Mitigated — requires consumer `.gitignore`

The `wf` CLI creates `.wf/state/` and `.wf/logs/` directories inside target repositories. These are tooling artifacts and must never be committed. The `CommitterAgent` excludes `.wf/**` from staged diffs, but nothing prevents manual `git add .` from including them.

**Workaround**: Add `.wf/` to the target repo's `.gitignore`.

**Files**: `src/commit/committer.agent.ts`
