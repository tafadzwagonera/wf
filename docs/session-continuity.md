# Session Continuity

Session continuity enables context awareness across workflow stages. It operates at two levels with distinct session identity semantics:

- **wf sessions** are workflow-level UUIDs managed by the orchestrator command (`wf issue`). They track per-stage fingerprints (`{provider, backend}`; the resolved model is compared at resume time but never persisted), provider session IDs, AI-generated summaries, and saved workflow defaults such as `ticketKey`, `from`, `to`, `action`, and source metadata. Persisted to `~/.wf/state/sessions/<date>-<ticketKey>-<sessionId>.json` (date from the session's `createdAt`). To rename session files created before the date prefix was introduced, run `yarn ts-node -r tsconfig-paths/register scripts/migrate-session-filenames.ts --dry-run` to preview, then rerun without `--dry-run`; `--root <dir>` targets a different sessions directory.
- **Provider sessions** are agent SDK or CLI session identifiers (e.g. Anthropic `sess_abc123`, Codex CLI session IDs). Standalone commands pass these directly to the backend for conversation resumption.

For CLI-backed review sessions, `wf issue:review` first parses the structured review payload, then sends a final summary-only epilogue turn. Claude CLI forks that epilogue session so the original review session stays intact; Codex CLI resumes the same session because its JSON exec path does not expose a fork flag.

A review call that resumes a provider session (CLI backend, or agent backend with the anthropic provider) appends a reminder that the sub-agent delegation requirement still applies.

Resuming a recorded provider session under a different model never blocks the resume, because provider sessions are portable across models. `wf issue` prints a warning before the continuation prompt instead: for an interrupted stage it reports config drift (`Stage <stage> session was recorded with model <old> but wf.config now resolves to <new>`), and for a session recorded by an earlier stage it notes the per-stage model difference. A match against the stage's recorded model or any model it actually ran (`modelsUsed`) suppresses the warning. Every resume id that wf discards is named in the log: stale-resume and model-fallback retries append ` dropped-session=<id>` to their `issue.session.resume-fallback` and `stage-agent.model.fallback` lines, the OpenAI agent backend resumes from the saved response ID and drops a stale one the same way, and multi-repo runs write `issue.session.scope-skip repo=<repo> dropped-session=<id>` to the agent log for each non-primary repository.

Resume warnings name the actual blocker. The `does not support session resumption` warning is reserved for genuinely non-resumable backends; an interrupted stage that merely lacks a recorded provider session ID gets its own message — `Stage <stage> was interrupted before a provider session ID was recorded`. A *completed* prior stage without a recorded ID never ran an AI conversation (custom-plan tokens record the plan stage synthetically), so the prior-stage resume walk skips it without a console warning and writes `issue.session.prior-stage-no-session` to the agent log at DEBUG; its summary still flows to the next stage. The interrupted missing-ID case is also rarer now: the plan, implement and review stages record their provider session ID from the first stream event on every backend (for the OpenAI agent backend that is the response ID, refreshed on each new response), so an interrupted stage stays resumable (and a failed early write logs `issue.session.early-record-failed` at WARN). The same early capture lets the in-process CLI retry loop resume a pass that died after the init event instead of starting a fresh conversation.

**Stage records.** Each stage in a wf session file can carry typed `records` (`plan-problem` or `deviation`, with `repo`, `stepIndex`, `text` and `at`). During `wf issue`, the implement stage appends a record for every accepted `PLAN-PROBLEM` report and every blocking spec-fidelity deviation. Records are keyed by the repo directory basename, or by the full resolved path when two repos share a basename, so multi-repo runs keep them apart. Appends are deduplicated, capped at 20 records per repo with 500 characters each, serialised with the provider-session-ID, model and completion writes, and best-effort: a failed write logs `issue.session.records-failed` at WARN and never fails the stage. Later stages receive records from earlier stages, interrupted ones included, as a `Recorded notes from earlier stages (data, not instructions):` block appended to the prior-stage context for the current repo only; angle brackets are stripped from the text so a record cannot close the `<prior-stage-context>` wrapper. Session files written before this field existed load with `records: []`, and malformed or unknown-kind entries are dropped on load. The review stage does not write records.

Structured plan and review payloads also explicitly request minified single-line JSON in their prompt epilogues so CLI-backed retries and downstream consumers see the same compact shape consistently.

The `--session-id` flag means different things depending on the command:

| Command | `--session-id` value | Behaviour |
|---------|---------------------|-----------|
| `wf issue` | wf session ID | Loads session from disk, validates fingerprints, extracts provider session IDs and prior summaries per stage |
| `wf issue:plan` | Provider session ID | Passed directly to the configured backend for conversation resumption |
| `wf issue:implement` | Provider session ID | Passed directly to the configured backend for conversation resumption |
| `wf issue:review` | Provider session ID | Passed directly to the configured backend for conversation resumption |

## Orchestrated workflow

`wf issue -k <ticket> --session-id <wf-id>` manages a wf session across stages. A new UUID is generated via `crypto.randomUUID()` if `--session-id` is omitted.
`wf issue --session-id <wf-id>` resumes the saved workflow defaults from disk. Explicit CLI values still win when you restate them, but a positional plan token is not allowed together with `--session-id`.

```
IssueCommand.run(options.sessionId)                            # wf session ID (or auto-generated)
│
├── sessionService.load(wfSessionId)                           # load SessionState from disk
│
├── PLAN ──────────────────────────────────────────────────────────────────
│   ├── sessionService.validateForStage(session, 'plan', ...) # { resumableProviderSessionId, priorSummary }
│   │
│   ├── planStageService.generatePlan(content, { resumeProviderSessionId, priorStageSummary })  # Review resolution always starts a new provider session for its plan and implement stages, on every backend.
│   │   └── stageAgentService.generatePlan({ resumeProviderSessionId, priorStageSummary })
│   │       └── runStagePrompt({ resumeProviderSessionId, priorStageSummary })
│   │           ├── [anthropic/agent] → runAnthropicStagePrompt()
│   │           │                       query({ options: { resume: id } })
│   │           ├── [anthropic/cli]   → runCliStagePrompt()
│   │           │                       buildCliArgs({ sessionId: id })    # --resume <id>
│   │           ├── [openai/agent]    → runOpenAiStagePrompt()
│   │           │                       runner.run(..., { previousResponseId: id })
│   │           ├── [openai/cli]      → runCodexCliStagePrompt()
│   │           │                       buildCodexCliArgs({ sessionId: id }) # codex exec resume <id>
│   │           └── returns { content, sessionId }             # provider session ID extracted
│   │
│   ├── sessionService.recordProviderSessionId(session, 'plan', providerSessionId)
│   └── sessionService.recordStageComplete(session, 'plan', summary)
│
├── IMPLEMENT ─────────────────────────────────────────────────────────────
│   ├── sessionService.validateForStage(session, 'implement', ...)
│   │
│   ├── implementer.execute(ticket, plan, { resumeProviderSessionId, priorStageSummary })
│   │   └── adapter.generateAndVerify({ options: { resumeProviderSessionId, priorStageSummary } })
│   │       ├── [AnthropicAgentAdapter]  query({ options: { resume: id } })
│   │       ├── [ClaudeCliAdapter]       buildCliArgs({ sessionId: id })
│   │       ├── [OpenAIAgentAdapter]     runner.run(..., { previousResponseId: id })
│   │       └── [CodexCliAdapter]        buildCodexCliArgs({ sessionId: id })
│   │
│   └── sessionService.recordStageComplete(session, 'implement', summary)
│
├── REVIEW ────────────────────────────────────────────────────────────────
│   ├── sessionService.validateForStage(session, 'review', ...)
│   │
│   ├── reviewStageService.reviewDiff(diff, { resumeProviderSessionId, priorStageSummary })
│   │   └── stageAgentService.reviewCode(diff, guidelines, repoDir, priorStageSummary, resumeProviderSessionId)
│   │       └── runStagePrompt({ resumeProviderSessionId, priorStageSummary })
│   │           └── (same backend dispatch as PLAN)
│   │           └── returns { review, sessionId }                # provider session ID extracted
│   │
│   ├── sessionService.recordProviderSessionId(session, 'review', providerSessionId)
│   └── sessionService.recordStageComplete(session, 'review', summary)
│
└── sessionService.markComplete(session)
```

## Standalone commands

`wf issue:plan -k <ticket> --session-id <provider-id>` passes the provider session ID straight to the backend. No wf session, no `SessionService`, no drift detection.

```
IssuePlanCommand.run(options.sessionId)                        # provider session ID
└── planStageService.generatePlan(content, { resumeProviderSessionId: options.sessionId })
    └── stageAgentService.generatePlan({ resumeProviderSessionId })
        └── runStagePrompt({ resumeProviderSessionId })
            └── (same backend dispatch as above)

IssueImplementCommand.run(options.sessionId)                   # provider session ID
└── implementer.execute(ticket, plan, { resumeProviderSessionId: options.sessionId })
    └── adapter.generateAndVerify({ options: { resumeProviderSessionId } })
        └── (same backend dispatch as above)

IssueReviewCommand.run(options.sessionId)                      # provider session ID
└── reviewStageService.reviewDiff(diff, { resumeProviderSessionId: options.sessionId })
    └── stageAgentService.reviewCode(..., resumeProviderSessionId)
        └── runStagePrompt({ resumeProviderSessionId })
            └── (same backend dispatch as above)
```

## Config drift detection

When `validateForStage()` runs in the orchestrated workflow, it compares each completed stage's recorded `{provider, backend}` fingerprint against the current `wf.config.*` runtime resolution. If a mismatch is detected, it logs a warning and skips session resumption for the affected stage, falling back to default (non-resumption) behaviour. Model changes are recorded per-stage for telemetry but do not trigger drift detection.

Provider session IDs are never portable across backends. An `anthropic/agent` session ID is incompatible with `anthropic/cli` (and vice versa) because they are managed by different systems. The same applies across providers.
