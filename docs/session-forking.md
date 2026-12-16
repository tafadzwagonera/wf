# Session Forking Workflow

In `wf issue` the review resumes only its own interrupted session or a user-provided id (`resolveReviewResumeId`, `src/commands/issue.command.ts:125`), and otherwise starts fresh with the plan summary; a resumed session inherits its full context, but a long or complex one risks polluting the review with implementation-biased reasoning. `shouldForkReviewSession` (`src/commands/issue.command.ts:115`) decides whether the review should *fork* the resumed session (`--fork-session`: inherit context, write to a fresh session) instead of continuing it in place. Forking triggers when the plan's `estimatedComplexity` is `high` or the implement stage needed more than `FORK_PASS_THRESHOLD` (5) passes — but only when there is a session to fork from. The fork decision is structurally subordinate to the session-resumption choice: if the user (or a non-resumable backend, or a missing candidate) selects "Start a new session", the resume ID is cleared upstream and `shouldForkReviewSession` short-circuits to `false` before complexity or pass count are consulted.

## Call Stacks

The resume candidate is recorded during earlier stages and recovered by fingerprint (provider + backend) when the review stage starts:

```
## Call Stack: executeReviewStage(...) — resolving the resume candidate
executeReviewStage(ticketArtifact, planArtifact, ...)              // issue.command.ts:1705
  └── resolveReviewFork(sessionState, implementerResult, planArtifact)   // issue.command.ts:1954
        └── prepareReviewSession(sessionState)                     // issue.command.ts:1982
              └── prepareStageSession(sessionState, 'review')      // issue.command.ts:1424
                    ├── sessionService.validateForStage(...)       // session.service.ts:329
                    │     └── resolveCompatibleProviderSession()   // session.service.ts:524
                    │           ├── resolveInterruptedStageResume()  // session.service.ts:535 — current stage, if incomplete
                    │           └── resolvePriorStageResume()      // session.service.ts:563 — latest completed prior stage
                    │                 └── canResumeStageRecord()   // session.service.ts:579 — provider/backend match + resumable
                    └── selectStageProviderSession(fingerprint, candidate)  // issue.command.ts:1453
                          ├── isResumableBackend(fingerprint)      // issue.command.ts:1456 — false → { kind: 'new' }
                          └── selectProviderSession({ candidate, interactive })  // provider-session-prompt.ts:23
                                ├── !interactive → candidate ? 'latest' : 'new'  // provider-session-prompt.ts:34-37
                                ├── 'latest'   → { kind: 'latest', providerSessionId, stage }  // provider-session-prompt.ts:29
                                ├── 'provided' → prompt for session ID           // provider-session-prompt.ts:75-87
                                └── 'new'      → { kind: 'new' }                 // provider-session-prompt.ts:30
```

The selection then gates the fork decision and the final CLI invocation:

```
## Call Stack: resolveReviewFork(...) — fork decision through to CLI args
resolveReviewFork(...)                                             // issue.command.ts:1732
  ├── prepareReviewSession(sessionState)                           // issue.command.ts:1982
  │     ├── createStageSessionContext(selection, ...)              // issue.command.ts:1446
  │     │     └── resumeProviderSessionId =
  │     │           selection.kind === 'new' ? undefined : selection.providerSessionId  // issue.command.ts:1449
  │     └── resumeId = resolveReviewResumeId(selection, resumeProviderSessionId)  // issue.command.ts:1984
  │           ├── 'provided'                → resumeId           // issue.command.ts:127
  │           ├── 'latest' + stage 'review' → resumeId           // issue.command.ts:128
  │           └── anything else             → undefined          // issue.command.ts:129 — fresh review
  └── shouldForkReviewSession(estimatedComplexity, passCount, resumeId)  // issue.command.ts:1970-1972
        ├── if (!resumeSessionId) return false                     // issue.command.ts:120 — short-circuits 'new'
        ├── if (estimatedComplexity === 'high') return true        // issue.command.ts:121
        └── return passCount > FORK_PASS_THRESHOLD                 // issue.command.ts:122 (threshold = 5, :113)
  └── runReviewLoop({ ...sessionContext, forkSession, ... })       // issue.command.ts:1715-1717
        └── reviewer.execute → reviewCode → runStagePrompt         // src/review/reviewer.agent.ts:168,
              │                                                    //   src/review/review-stage.service.ts:416,
              │                                                    //   stage-agent.service.ts:2034
              └── runCliStagePass: forkSession only on pass 1      // stage-agent.service.ts:2454
                    └── buildCliArgs(params)                       // claude-cli-runner.ts:244
                          ├── appendOptionalArg('--resume', sessionId)        // claude-cli-runner.ts:268
                          └── forkSession && sessionId → '--fork-session'     // claude-cli-runner.ts:269
```

## State Transitions

The session state changes shape four times between the on-disk record and the spawned CLI:

```json
// 1. Recorded during implement (session.service.ts:239) — recovered as a candidate (session.service.ts:563)
ProviderSessionCandidate {
  stage: "implement",
  providerSessionId: "cd336cb2-2c5c-4856-9154-5e397bab1ad6"
}

// 2. selectProviderSession() — the user's (or auto-selected) choice (provider-session-prompt.ts:4-7)
ProviderSessionSelection
  = { kind: "latest", providerSessionId: "cd336cb2-…", stage: "implement" }
  | { kind: "provided", providerSessionId: "<user-entered>" }
  | { kind: "new" }                                  // discards the candidate

// 3. prepareReviewSession() — selection collapsed to a resume ID (issue.command.ts:1982-1994)
StageSessionResult {
  providerSessionSelection: { kind: "new" },
  sessionContext: {
    resumeProviderSessionId: undefined,              // 'latest'/'provided' carry the ID instead
    priorStageSummary: "<implement summary>"
  }
}

// 4. buildCliArgs() — resume ID gates both flags (claude-cli-runner.ts:249-250)
CliRunnerParams {
  sessionId: undefined,                              // no '--resume' appended
  forkSession: false,                                // '--fork-session' requires BOTH truthy
  args: ["-p", "--verbose", "--output-format", "stream-json", "--model", "<model>", ...]
}
```

| Selection path | `resumeSessionId` | `shouldForkReviewSession` | CLI args |
| --- | --- | --- | --- |
| "Resume latest" with an interrupted review candidate | candidate ID | `true` if complexity `high` or `passCount > 5` | `--resume <id>` (+ `--fork-session` when `true`) |
| "Use an existing session" | user-entered ID | same gating | same as above |
| "Resume latest" with a plan or implement candidate | `undefined` | always `false` | neither flag — fresh session |
| "Start a new session" / no candidate / non-resumable backend / `!sessionState` | `undefined` | always `false` | neither flag — fresh session |

Line references were verified against the source at the time of writing (commit `09dfe0d2`); treat them as orientation, not as a contract.
