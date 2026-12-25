# Architecture

## High-Level Overview

`wf` follows a layered architecture where CLI commands delegate to domain agents, which call AI providers through adapter classes. The system is built on NestJS with dependency injection, using `nest-commander` for CLI argument parsing and command routing.

```mermaid
graph TD
    CLI["<b>CLI Layer</b><br/>nest-commander parses args and routes<br/>to IssueXxxCommand classes"]
    Agents["<b>Agent Layer</b><br/>Fetcher, Planner, Implementer,<br/>Reviewer, Committer"]
    Platforms["<b>Platforms</b><br/>Jira, GitHub, Bitbucket"]
    Git["<b>Git</b><br/>simple-git wrapper"]
    AI["<b>AI Adapters</b><br/>Anthropic, OpenAI, Gemini,<br/>DeepSeek + Agent SDKs"]
    State["<b>State & Logging</b><br/>.wf/state/ and .wf/logs/"]

    CLI --> Agents
    Agents --> Platforms
    Agents --> Git
    Agents --> AI
    Platforms --> State
    Git --> State
    AI --> State
```

## Data Flow

Each `issue:*` command follows a consistent pattern:

1. **Command** receives CLI args and resolves config (including repo-scoped config via `--repos`)
2. **Agent** orchestrates the domain logic — fetching tickets, calling AI, writing artifacts
3. **Adapters** translate between wf's internal types and external APIs (Jira REST, GitHub REST (Octokit), AI chat/agent SDKs)
4. **Artifacts** are written to the file system under `./<tracker>/` or `~/.wf/<repo>/`

The orchestrator command (`wf issue`) chains stages together, passing artifacts forward: `fetch` output feeds `plan`, `plan` output feeds `implement`, and so on.

## Project Structure

```
wf/
├── src/
│   ├── commands/                  # CLI command handlers (one per issue:* stage)
│   │   ├── issue.command.ts       #   orchestrator: chains fetch → plan → implement → review → commit
│   │   ├── issue-fetch.command.ts
│   │   ├── issue-commit.command.ts
│   │   ├── issue-create.command.ts
│   │   ├── issue-generate.command.ts
│   │   ├── issue-pr.command.ts
│   │   └── config.command.ts
│   │
│   ├── agents/                    # Domain agents (business logic per stage)
│   │   ├── fetcher.agent.ts       #   fetches ticket data from tracker adapters
│   │   └── agent-orchestrator.service.ts
│   │
│   ├── integrations/
│   │   ├── ai/                    # AI provider integration
│   │   │   └── adapters/
│   │   │       ├── anthropic.adapter.ts        # Anthropic completion API
│   │   │       ├── anthropic-agent.adapter.ts  # Claude Agent SDK (agentic mode)
│   │   │       ├── openai.adapter.ts           # OpenAI completion API
│   │   │       ├── openai-agent.adapter.ts     # OpenAI Agents SDK (agentic mode)
│   │   │       ├── gemini.adapter.ts           # Google Gemini API
│   │   │       ├── deepseek.adapter.ts         # DeepSeek API
│   │   │       ├── llm-adapter.factory.ts      # Factory for provider resolution
│   │   │       └── shared-routing.ts           # Model routing (auto/default/mechanical)
│   │   │
│   │   ├── issue-trackers/         # Issue tracker adapters (ticket systems)
│   │   │   ├── jira/              #   Jira REST API (Basic Auth, ADF conversion)
│   │   │   ├── github/            #   GitHub via @octokit/rest
│   │   │   ├── bitbucket/         #   Bitbucket Cloud API
│   │   │   ├── issue-tracker.service.ts      # Tracker resolution and dispatch
│   │   │   └── issue-tracker-adapter.interface.ts # Shared adapter contract
│   │   │
│   │   ├── git/                   # Git operations via simple-git
│   │   ├── jira/                  # Jira-specific services (ADF, metadata)
│   │   └── slack/                 # Slack thread/permalink fetching
│   │
│   ├── config/                    # Configuration loading (wf.config.* resolution, Zod validation)
│   ├── common/                    # Shared types, schemas, DTOs, converters, logger, preview, errors, session, and utils
│   ├── bootstrap/                 # NestJS app bootstrap and module wiring
│   ├── skills/
│   │   └── content/               # Bundled SKILL.md files (one subdirectory per skill ID)
│   │       ├── coding-style/
│   │       ├── ecs/
│   │       ├── express/
│   │       ├── nestjs/
│   │       ├── nuxt/
│   │       ├── react/
│   │       ├── serverless/
│   │       ├── test-driven-development/
│   │       ├── typeorm/
│   │       ├── typescript/
│   │       ├── ux/
│   │       └── writing-plans/
│   ├── commit/                    # Commit domain (committer agent, commit-message prompt) behind the index.ts barrel
│   │   ├── index.ts               #   public entry
│   │   ├── committer.agent.ts     #   generates commit messages from staged diffs
│   │   └── commit-message-prompt.ts #   interactive commit-message review
│   │
│   ├── plan/                      # Plan domain (planner agent, plan quality, risk evidence) behind the index.ts barrel
│   │   ├── index.ts               #   public entry; other folders import plan code from here, except the leaf imports listed under Plan domain layout
│   │   ├── issue-plan.command.ts  #   issue:plan CLI command
│   │   ├── issue-plan-detect.ts   #   repo convention and prior-plan detection for issue:plan
│   │   ├── planner.agent.ts       #   generates implementation plans via AI
│   │   └── risk-evidence-delegation.ts
│   │
│   ├── implement/                 # Implement domain (implementer agent, issue:implement command) behind the index.ts barrel
│   │   ├── index.ts               #   public entry; other folders import implement code from here
│   │   ├── implementation-completion/  #   completion guard and Bash-denial report
│   │   ├── issue-implement.command.ts  #   issue:implement CLI command
│   │   └── implementer.agent.ts   #   drives AI agent backends to write code
│   │
│   ├── review/                    # Review domain (command, agent, stage, presenter) behind the index.ts barrel
│   │   ├── index.ts               #   public entry; other folders import review code from here, except the self-contained helpers listed under Review domain layout
│   │   ├── review.module.ts
│   │   ├── issue-review.command.ts
│   │   ├── reviewer.agent.ts      #   AI-powered code review with trace provenance
│   │   ├── review-stage.service.ts
│   │   └── review-presenter.service.ts
│   │
│   ├── workflows/                 # Workflow definitions and runner
│   └── test/                      # Test utilities and fixtures
│
├── test/manual/                   # Manual smoke tests (run via yarn test:manual)
├── scripts/                       # Build and migration scripts
├── dist/                          # Compiled output (wf binary entry point)
└── wf.config.ts                   # Project's own config (dogfooding)
```

- **File-system-only state.** No database — all artifacts, state, and logs live under `.wf/` in the target repository or `~/.wf/<repo>/` for repo-scoped artifacts. This keeps wf portable and easy to debug.
- **Per-stage provider overrides.** Each pipeline stage can use a different AI provider and model via `stages.<command>` config, so you can use a cheaper model for planning and a more capable one for implementation.
- **Agent vs completion mode.** The plan, implement, review, and generate stages default to agent mode via the Claude Agent SDK, OpenAI Agents SDK, or Claude CLI headless mode. The commit stage defaults to standard mode. The create stage is verification-only, accepts only `verificationConditions`, and has no runnable backend. Provider-backed stages are controlled by `stages.<command>.backend: 'agent' | 'cli' | 'standard'`.
- **Adapter pattern.** Platform adapters (Jira, GitHub, Bitbucket) and AI adapters (Anthropic, OpenAI, Gemini, DeepSeek) share a common interface so new providers can be added without changing command or agent code.
- **Config resolution.** `wf` resolves config from the target repository when `--repos` is supplied, not from the caller's cwd. This lets a single wf installation manage many repositories with different settings.
- **Review sonar gating.** `stages.review.sonar` defaults to disabled when omitted. Set it to `true` to enable the SonarQube CLI during review; requires `sonar` on PATH and an authenticated `sonar auth status`. Findings are reported and review continues; a missing CLI or auth/project misconfiguration skips review for the affected target or repository with a warning, without aborting the rest of the run. Pass `--sonar` to force it on for a single review run, or `--sonar-only` to run the scan by itself for local repositories and exit before AI review.
- **Review domain layout.** The review domain lives in `src/review/` behind the `src/review/index.ts` barrel; `src/common/types/review.schema.ts`, `src/common/utils/review-verification.types.ts` and `src/common/utils/resolve-review-summary.ts` stay in `src/common` because `src/integrations` (which may not import `**/review/**`) and other `src/common` files import them, and `src/common/preview/*` is dry-run preview, not review. `verify-review-evidence.ts` lives in `src/common/utils`. Common cannot import review, agents, commands, workflows, or autopilot.
- **Plan domain layout.** The plan domain lives in `src/plan/` behind the `src/plan/index.ts` barrel; `src/common/utils/planned-paths.ts` stays in `src/common` because `estimate-plan-complexity.ts` imports it, and plan step verification stays in `src/agents` until it no longer depends on implement code; `plan-stage.service.ts` lives in `src/plan/` and is exported from the barrel; it and `planner.agent.ts` import plan siblings by leaf path, not through the barrel; `src/review/review-stage.service.ts` and `src/agents/interfaces.ts` import plan leaf files instead of the barrel, because the barrel loads `planner.agent.ts` and `plan-stage.service.ts`, and an ESLint `no-restricted-imports` block enforces this; `issue-plan.command.ts` and `issue-plan-detect.ts` live in `src/plan/`, the command is exported from the barrel, and it imports plan siblings by leaf path, enforced by the same ESLint block.
- **Implement domain layout.** The implement domain lives in `src/implement/` behind the `src/implement/index.ts` barrel; `implementer.agent.ts` imports its helpers (plan step verification, phase planner, fidelity prefetch, interfaces, utils) by leaf path from `src/agents`, where they stay until phase 5 decides their home; the completion guard (`completion-guard.ts`, `bash-denial-report.ts`) lives in `src/implement/implementation-completion/`, and `src/commands/issue.command.ts` imports it by leaf path. `issue-implement.command.ts` also lives here and imports `parse-positive-integer-flag` and `utils/repos-option` by leaf path from `src/commands`; `src/agents/agent-orchestrator.service.ts` imports `ImplementerAgent` by leaf path because the barrel loads the command, which injects `AgentOrchestrator`.
- **Commit domain layout.** The commit domain lives in `src/commit/` behind the `src/commit/index.ts` barrel; `committer.agent.ts` and `commit-message-prompt.ts` live there and import each other by leaf path; `commit-stage.service.ts` stays in `src/workflows/stages` for now, and commit may import no domain except plan.
- **Autopilot domain layout.** The autopilot domain lives in `src/autopilot/` and imports review only through the `src/review/index.ts` barrel, enforced by an ESLint `no-restricted-imports` block on `src/autopilot/**` that bans `**/review/**` leaf paths; its config schema and types (`autopilotConfigSchema`, `AutopilotConfig`, `AutopilotConfigInput`, `Autopilot`) live in `src/common/types/autopilot.schema.ts` because `src/common` and `src/config` read them, and ESLint forbids `src/common` and `src/integrations` from importing `**/autopilot/**`.
- **Code-run investigation.** With `stages.implement.delegation: 'code'`, wf runs an identify → investigate → synthesize flow itself: one call turns the work into claims, one investigator call per claim returns an evidence-checked report, and the stage consumes the reports. The flow lives in `src/investigation/`: `investigation.service.ts` (the service), `profiles/` (one profile per stage), and `investigation.defaults.ts` (concurrency and limits). Only the implement stage consumes it today, as an assumption pre-check before the first phase; for plan and review, `code` only turns off model sub-agents.
- **Session continuity.** `--session-id` enables conversation resumption across invocations. For `wf issue`, it also restores saved workflow metadata so `wf issue --session-id <uuid>` can resume without restating source flags. See [Session Continuity](session-continuity.md).

## Anchor Repository Resolution

`issue`, `issue:implement`, `issue:plan`, `issue:review`, `issue:generate` and `issue:fetch` treat the first `-r` repository as the anchor (artifact storage and config). Repeated `-r` entries, including the anchor listed again after the injected current directory, are dropped by real path and the first occurrence wins. Where you run the command decides how the anchor is chosen:

- **Inside a repos directory** (cwd is a direct child of a `$WF_REPOS_DIR` entry, for example `~/Projects/wf`): cwd is the anchor and `-r` is optional. Any `-r` repositories become secondary. With `--custom-plan` the injected cwd is the anchor, so extra `-r` repositories trigger the existing "others ignored" warning.
- **Outside**: with `-r`, wf asks "Is `<first -r repo>` the anchor repository?". Answering no aborts; put the anchor first in `-r`. With no TTY or with `-s`/`--silent`, wf prints a warning, appends it to `agent-<date>.log`, and continues with the first `-r` repo. Without `-r`, config falls back to cwd.
- **Nested** (deeper than a direct child, for example `~/Projects/wf/src`): every wf command, not only the multi-repo ones, fails with a `ConfigurationError` asking you to run from the repo root (or pass `-r` when none was given), and logs it at `ERROR` level in `agent-<date>.log`. `-r` does not bypass this.

Outside the nested case, commands other than these four are never changed. The prompt and warning run before config is loaded, so they are written to the default `~/.wf/logs` and not to a configured `log.directory`.

## Artifact Resolution Rules

wf home is `$WF_HOME` when that variable is set to an absolute path; otherwise it is `~/.wf`. A relative `$WF_HOME` is silently ignored.

`$WF_REPOS_DIR` is the directory containing your repository checkouts, used to resolve `-r/--repos` values from any working directory. When it is set to an absolute path it is the only repos directory probed. When it is unset, wf probes `$HOME/Apps`, `$HOME/Projects`, `$HOME/apps`, and `$HOME/projects` in that order. A relative `$WF_REPOS_DIR` is ignored with a one-time warning and the defaults apply. These bases come from the home directory, never from `$WF_HOME`.

Custom artifacts use the `~/.wf/<repo>/` namespace. Ticket-backed artifacts use `~/.wf/<repo>/<tracker>/`. `<repo>` is `path.basename(path.resolve(baseDir))`, where `baseDir` is the current working directory or the `--repos` value resolved as an absolute path, cwd-relative path, sibling directory, entry under a repos directory (`$WF_REPOS_DIR` or the default bases), or `workspace/repo` segment (the second `/`-separated segment, retried through the same chain). Earlier matches win, so a sibling beats a repos-directory entry of the same name. If no repository can be resolved, wf falls back to cwd and emits a warning. The exceptions are `issue`, `issue:implement` and `issue:plan`, which reject every unresolvable `--repos` token before running.

Custom sources resolve in this order:

1. **Absolute path**: returned verbatim if the file exists; otherwise fails with `FILE_SYSTEM_ERROR`.

   ```bash
   wf issue:plan --custom-plan /home/me/notes/spec.md
   # -> /home/me/notes/spec.md
   # missing file -> FILE_SYSTEM_ERROR: Custom source not found: /home/me/notes/spec.md
   ```

2. **Filename-only source with `--repos`**: wf looks only in `~/.wf/<first-repo>/<source>`. Every command that reads a custom source (`issue:plan`, `issue`, and the `issue:review` criteria flags) uses the first repository and never searches the others. `issue:plan` ignores the remaining repositories and warns about them. `issue` keeps them as execution context and warns that they are not searched for the source.

   ```bash
   wf issue:plan --custom-plan spec.md --repos api web
   # warns: --custom-plan uses only the first --repos value "api"; ignoring: web
   # reads ~/.wf/api/spec.md
   # missing -> FILE_SYSTEM_ERROR: Custom source "spec.md" not found in artifact repository: ~/.wf/api/spec.md
   ```

   ```bash
   wf issue --custom-plan spec.md --repos api web
   # warns: --custom-plan uses only the first --repos value "api" to locate the source; not searched: web
   # reads ~/.wf/api/spec.md; web is still an execution context for implement, review and commit
   # ~/.wf/web/spec.md is never consulted, even when ~/.wf/api/spec.md is missing
   ```

3. **Anything else**: wf resolves `~/.wf/<basename(baseDir)>/<source>`. This is also the only branch for subdirectory-prefixed sources such as `jira/x.md`.

   ```bash
   wf issue:plan --custom-plan spec.md        # -> ~/.wf/<basename(baseDir)>/spec.md
   wf issue:plan --custom-plan jira/x.md      # -> ~/.wf/<basename(baseDir)>/jira/x.md
   ```

4. **No cwd fallback**: a missing source fails with `FILE_SYSTEM_ERROR`.

   ```bash
   wf issue:plan --custom-plan missing.md
   # -> FILE_SYSTEM_ERROR: Custom source "missing.md" not found in artifact repository: ~/.wf/<basename(baseDir)>/missing.md
   ```

Plan tokens use the `YYYY-MM-DD-<hash>-<action>-plan` stem. Resolution searches `~/.wf/<repo>/<tracker>/` first, then `~/.wf/<repo>/`. Within each directory, wf first matches manifest sidecars against `{hash, ticketKey, customArtifactName, sourceName, artifactStem}` case-insensitively or by canonical-stem hash, then falls back to a direct file-path lookup. Ambiguity in a directory aborts the whole search rather than falling through to the next directory. Plan-token resolution is enabled only for `--from implement` or later.

Each review also writes a diff-grounded commit description sidecar, `<review-artifact>.commit-description.json` (`{ nature, description, diffSha256 }`), beside the review artifact: in `~/.wf/<repo>/<tracker>/` for ticket-keyed runs and in `~/.wf/<repo>/` for custom-source runs. Within the full `issue` workflow, the resolved `--action` (read from the plan artifact, which the CLI validates against the flag) is injected into the generation prompt as the declared intent, scoping what the description emphasizes and how its `nature` is classified; the diff evidence remains authoritative. Standalone `issue:review` and `issue:commit` runs take no `--action` and generate the description from the diff alone. At commit time the description is used as the scope summary only when `diffSha256` equals the sha256 of the exact staged diff; any mismatch (partial staging, later edits) falls back to the review summary, plan summary, or inline generation.

`issue:pr` resolves the ticket's plan through the same manifest-based resolver, matching the ticket key against the sidecar manifests in `~/.wf/<repo>/<tracker>/`. `--action` narrows the match; without it, more than one plan for the ticket aborts with an ambiguity error instead of guessing an action.

**Artifact namespace layout**

```
~/.wf/                                                    $WF_HOME when absolute; otherwise ~/.wf
└── <repo>/                                               basename(resolve(baseDir))
    ├── <custom-source>.<ext>                             custom sources and custom plans
    ├── YYYY-MM-DD-<hash>-<action>-plan.<ext>             issue:plan --custom-plan artifact
    ├── YYYY-MM-DD-<hash>-<action>-plan.sources.json      sidecar manifest
    └── <tracker>/                                        jira | github | bitbucket
        ├── <ticketKey>.md                                issue:fetch ticket artifact
        ├── <ticketKey>[-<repo>]-review.md                issue:review artifact (repo-scoped in multi-repo runs)
        ├── YYYY-MM-DD-<hash>-<action>-plan.<ext>         issue:plan ticket-backed artifact
        ├── YYYY-MM-DD-<hash>-<action>-plan.sources.json  sidecar manifest
        └── <date>-<hash>-ticket-description.<ext>        issue:generate artifact (+ .sources.json sidecar)
```

**Plan artifact resolution flow**

```
resolvePlanArtifactReference(identifier, { artifactDir, action? })
  └── stem = identifier minus extension; non-canonical short-hash stems are rejected
  └── read every *.sources.json manifest in artifactDir
        └── keep manifests whose artifactPath is canonical AND whose
            { hash | ticketKey | customArtifactName | sourceName | artifact stem }
            equals the identifier case-insensitively, filtered by action when given
  └── 0 matches  → PlanArtifactNotFoundError
  └── 2+ matches → AmbiguousPlanArtifactError   (aborts; never guesses an action)
  └── 1 match    → PlanArtifactReference { artifactPath, action, format, hash, manifestPath, ... }
```

**Artifact flow between stages**

Children of a command are the artifacts it writes; children of an artifact are the commands that resolve it.

```
issue:fetch
└── <tracker>/<ticketKey>.md                                  # ticket artifact
    ├── issue:plan                                            # reads the ticket
    │   └── <tracker>/YYYY-MM-DD-<hash>-<action>-plan.<ext>   # plan artifact
    │       └── YYYY-MM-DD-<hash>-<action>-plan.sources.json  # sidecar manifest (resolution key)
    │           ├── issue:implement                           # plan token or -k <ticketKey>
    │           ├── issue:pr                                  # <ticketKey>; --action narrows the match
    │           └── issue                                     # orchestrator plan token
    └── issue:review                                          # reads the ticket; reviews the diff
        └── <tracker>/<ticketKey>[-<repo>]-review.md          # review artifact
            └── issue:commit                                  # scope summary: review summary first,
                                                              #   then in-memory plan, then prior
                                                              #   plan matched by ticket key
```

The following surfaces currently follow these rules or intentionally document their differences:

| Surface | Follows the rules? | Evidence |
| --- | --- | --- |
| `--custom-plan` (`issue`, `issue:plan`) | Yes — the reference implementation | `custom-source.ts:27-36` |
| `[plan-token]` (`issue`, `issue:implement`) | Yes | `plan-artifact.ts:625-637` |
| `issue:pr [ticket-key]` | Yes — resolves the ticket's plan via the manifest resolver | `issue-pr.command.ts:121-141` |
| `issue:review --output` | Yes — relative values land in `~/.wf/<repo>/`, including subdirectory-prefixed values | `src/review/issue-review.command.ts:1106` |
| `issue:generate` local sources | Variant — artifact directory first, then live checkout | `issue-generate.command.ts:871,977` |
| `issue:commit --source` | Yes — probes the tracker directory first, then the custom directory; first existing review artifact wins | `issue-commit.command.ts:288-303` |
| `--criteria` / `--replace-criteria` | Yes — resolved through the custom-source rules | `src/review/issue-review.command.ts:143-156,1060,1114`; `custom-source.ts:27-36` |
| `--ui-design-screenshots` | Yes in no-arg mode — scans `~/.wf/<repo>/<ticketKey>/`; explicit paths remain repo-relative by design | `resolve-ui-design-screenshots.ts:7-18,42-47`; call sites `issue.command.ts:1254`, `issue-plan.command.ts:656` |
