# Design Conformance Check

`issue:plan --ui-design-screenshots` stores screenshot paths in the plan artifact (`uiDesignScreenshots`). `issue:implement` reads them back and, when `stages.implement.designConformance.enabled` is `true` — or when `wf issue` was started with `--ui-design-screenshots`, which turns the check on automatically and merges it with this config block — runs one advisory check after plan-step verification: a model compares the implement diff with each screenshot and lists concrete deviations (missing elements, wrong copy, wrong component type, missing states, clearly wrong layout). The check is advisory by design — findings are printed, logged under `design-check`, and saved as `run.designConformance` in the newest implement-verification run file, but they never fail the run. Static comparison of code against an image cannot confirm exact pixels, colours or spacing, so the prompt forbids guessing those values.

- **Opt-in, switched on and merged by `issue --ui-design-screenshots`; the config decides without the flag.** The check is off unless `enabled` is `true` or `wf issue` is run with `--ui-design-screenshots`, which sets the `designConformanceRequested` implementer option (`issue.command.ts` `buildImplementerOptions`). The flag is merged over the config file: `mergeDesignConformanceConfig` returns `{ ...stages.implement.designConformance, enabled: true }`, so the flag overrides `enabled` (even `false`) while `maxScreenshots`, `provider`, `model` and `backend` still come from the config block. Without the flag the config alone decides (`enabled: true` runs the check, `false` or unset does not), and `issue:implement` on its own never auto-enables it. The flag only requests the check: the screenshots still come from the plan artifact, so `--from implement` against a plan stored without them skips the check with an explanation. `planStepVerification` is the opposite: it runs unless `enabled` is `false`.
- **Own target, with `stages.implement` as the fallback.** `provider`, `model` and `backend` follow the `planStepVerification` override rules but are read only from `designConformance`, never from `planStepVerification`. Each one that is unset falls back to `stages.implement` (`model` alone uses the implement stage provider, `provider` requires `model`), so a bare `--ui-design-screenshots` runs the check on the same provider, model and backend as the implementer. The block is strict, so a stale key fails at load.
- **The backend decides how the model sees the image.** `standard` sends a base64 image block through the provider API (anthropic or openai). `cli` runs the Claude CLI (`--add-dir` for the screenshot directory) or Codex CLI (path in the prompt). `agent` runs the Anthropic Agent SDK with the screenshot directory added to the sandbox read roots. The OpenAI agent backend cannot read images, so that combination is skipped with a warning by the service and rejected with a `ConfigurationError` if `StageAgentService.runScreenshotPrompt` is called with it directly. Providers other than anthropic or openai are skipped with a warning.
- **Why `cli` and `agent` bypass `AiService`.** A request that carries `context` (the inline screenshots) skips stage-backend routing in `AiService.tryStageBackendExecute`, so backend overrides could never apply. The service calls `StageAgentService.runScreenshotPrompt` instead, which reuses `runStagePrompt` with provider, backend and model overrides.
- **Sequential and bounded.** One call per screenshot, in order, each with a 120 s timeout and a 1024-token output budget. The diff is trimmed once to 80 000 characters (`sliceHeadTail`) and reused for every call. `maxScreenshots` caps the number of calls, and the cost is about one model call per screenshot on the resolved model.
- **Every skip says why, and failures degrade to warnings.** A plan without screenshots, an unsupported provider or backend, a missing stage agent, an empty diff, `maxScreenshots` trimming and a missing screenshot file each print a `[design-check]` or `[ui-design-screenshots]` line and write a log entry. A timeout, provider error or unparseable reply becomes a warning for that screenshot and the loop continues. If plan-step verification itself throws, the check does not run, because both are awaited in `verifyAndFinalize` without a catch.

## Call Stacks

`wf issue --ui-design-screenshots` switches the check on by passing a request flag down to the implementer; no `designConformance` config is needed:

```
## Call Stack: wf issue --ui-design-screenshots — from the CLI flag to the implementer option
executeRepoImplementation(ticketArtifact, planArtifact, repo, repos, options, ...)              // issue.command.ts:1662
  ├── buildImplementerOptions(repo, repos, options, isMultiRepo, sessionContext, planArtifact)  // issue.command.ts:1565
  │     └── ...designConformanceOption(options)                                                 // issue.command.ts:1581 → :107
  │           └── isUiDesignScreenshotsRequested(options)                                       // issue.command.ts:104
  │                 └── options.uiDesignScreenshots !== undefined && !== false                  // bare flag → true, files → string[]
  │           → { designConformanceRequested: true }                                            // spread only when requested
  └── agents.implementer.execute(ticketArtifact, planArtifact, implOpts)                        // issue.command.ts:1670
        └── ImplementerAgent.runDesignConformanceCheck(args)                                    // implementer.agent.ts:324 (below)
```

The implementer captures the screenshot paths once, then runs the check after plan-step verification and reports the result:

```
## Call Stack: ImplementerAgent.execute(...) — screenshots from the plan to the advisory report
execute(ticketArtifact, planArtifact, options)                                                       // implementer.agent.ts:293
  ├── resetRunCounters()                                                                             // implementer.agent.ts:382
  │     └── latestUiDesignScreenshotPaths = undefined                                                // implementer.agent.ts:386
  ├── uiDesignScreenshotsStageService.resolveIfEnabled({ artifactPath })                             // implementer.agent.ts:927
  │     └── encodeFromPaths(paths)                                                                   // ui-design-screenshots-stage.service.ts:30
  │           └── file missing → console + log warning, file skipped                                 // ui-design-screenshots-stage.service.ts:34
  │     latestUiDesignScreenshotPaths = existing paths                                               // implementer.agent.ts:931
  └── verifyAndFinalize(args)                                                                        // implementer.agent.ts:316
        ├── applyPlanStepVerification(...)                                                           // implementer.agent.ts:319
        ├── runDesignConformanceCheck(args)                                                          // implementer.agent.ts:320 → :324
        │     ├── requested = options.designConformanceRequested                                     // implementer.agent.ts:326
        │     ├── cfg = loadDesignConformanceConfig(requested)                                       // implementer.agent.ts:327 → :343 (config file merged with the flag)
        │     ├── !designConformanceService || !cfg?.enabled → return (silent)                       // implementer.agent.ts:328
        │     ├── no paths → logDesignConformanceSkipped(reason)                                     // implementer.agent.ts:329 → :350
        │     ├── result.type !== 'implementation' → return (silent)                                 // implementer.agent.ts:330
        │     ├── collectConformanceDiff(args, paths.length)                                         // implementer.agent.ts:355
        │     │     └── gitService.getDiffFromRef(baseline.sha ?? 'HEAD')                            // git.service.ts:406
        │     ├── designConformanceService.check({ paths, diff, changedFiles, repoDir, requested })  // implementer.agent.ts:332
        │     ├── reportDesignConformance(findings)                                                  // implementer.agent.ts:335 → :364
        │     │     ├── findings.length === 0 → return (silent)                                      // implementer.agent.ts:365
        │     │     ├── console: "Design conformance (advisory):"                                    // implementer.agent.ts:366-369
        │     │     └── appendDesignConformanceToRunFile(path, findings)                             // implementer.agent.ts:375 → implement-verification.ts:121
        │     │           └── no run path | write error → WARN log only                              // implementer.agent.ts:371 / :378
        │     └── catch → "[design-check] check failed" + WARN log                                   // implementer.agent.ts:336-340
        └── finalizePlanProblems(verified, ledger)                                                   // implementer.agent.ts:321
```

Inside the service, the target is resolved and gated before any screenshot is sent, then each screenshot is checked in order:

```
## Call Stack: UiDesignScreenshotConformanceService.check(...) — target resolution through the model reply
check({ paths, diff, changedFiles, repoDir, requested })                                                // ui-design-screenshot-conformance.service.ts:92
  ├── cfg = loadConfig(requested)                                                                       // ui-design-screenshot-conformance.service.ts:94 → :107
  │     └── mergeDesignConformanceConfig(cfg, requested) → requested ? { ...cfg, enabled: true } : cfg  // :45
  ├── !cfg?.enabled || no paths → []                                                                    // ui-design-screenshot-conformance.service.ts:95
  ├── resolveTarget(cfg)                                                                                // ui-design-screenshot-conformance.service.ts:96 → :113
  │     ├── provider = cfg.provider ?? (cfg.model ? stages.implement.provider : undefined)              // :115
  │     └── backend = cfg.backend ?? stages.implement.backend                                           // :116
  ├── resolveSkipReason(diff, target)                                                                   // ui-design-screenshot-conformance.service.ts:97 → :127
  │     ├── provider ∉ { anthropic, openai }                                                            // :129-131
  │     ├── backend 'agent' + provider 'openai'                                                         // :132-134
  │     ├── stage backend without a stage agent                                                         // :135-137
  │     └── empty diff                                                                                  // :138 — any reason → warn + [] (:98-101)
  ├── selectScreenshots(paths, maxScreenshots)                                                          // ui-design-screenshot-conformance.service.ts:102 → :141
  ├── buildPrompt(sliceHeadTail(diff, 80_000), changedFiles)                                            // ui-design-screenshot-conformance.service.ts:103
  └── checkSequentially(screenshots, { prompt, target, repoDir })                                       // ui-design-screenshot-conformance.service.ts:104 → :148
        └── for each screenshot: "[design-check] i/N <file>"                                            // ui-design-screenshot-conformance.service.ts:152-153
              └── checkOne(screenshot, run)                                                             // ui-design-screenshot-conformance.service.ts:173
                    ├── withTimeout(requestReply(...), 120_000)                                         // ui-design-screenshot-conformance.service.ts:175
                    │     └── requestReply(screenshot, run)                                             // ui-design-screenshot-conformance.service.ts:159
                    │           ├── standard | no stage agent → aiService.execute(buildRequest(...))    // :162
                    │           │     └── tryStageBackendExecute → null (request.context is set)        // ai.service.ts:1079
                    │           └── cli | agent → stageAgentService.runScreenshotPrompt({ ... })        // :165
                    ├── designConformanceResponseSchema.parse(parseJsonResponse(...))                   // ui-design-screenshot-conformance.service.ts:176
                    └── catch → warn "check failed for <path>" → []                                     // ui-design-screenshot-conformance.service.ts:179
```

The `cli` and `agent` backends reuse the stage prompt pipeline with provider, backend and model overrides:

```
## Call Stack: StageAgentService.runScreenshotPrompt(...) — backend and provider overrides
runScreenshotPrompt({ prompt, screenshots, backendOverride, providerOverride, modelOverride, repoDir })  // stage-agent.service.ts:1469
  ├── assertScreenshotTargetCanReadImages(params)                                                        // stage-agent.service.ts:1472 → :1477
  │     └── agent + openai → ConfigurationError                                                          // stage-agent.service.ts:1483-1485
  └── runStagePrompt({ ...params, stage: 'implement' })                                                  // stage-agent.service.ts:1489
        ├── providerOverride + unavailable model → rethrow, no fallback model                            // stage-agent.service.ts:1495
        └── runStagePromptOnce → dispatchToBackend(params)                                               // stage-agent.service.ts:1455 → :1550
              ├── backend = backendOverride ?? stage backend                                             // stage-agent.service.ts:1551
              ├── 'cli' → dispatchCliStagePrompt                                                         // stage-agent.service.ts:1552
              │     ├── anthropic → runCliStagePrompt                                                    // stage-agent.service.ts:1797
              │     │     └── buildCliArgs → appendScreenshotDirs                                        // claude-cli-runner.ts:254 → :239  (--add-dir)
              │     └── openai → runCodexCliStagePrompt                                                  // stage-agent.service.ts:1997
              │           └── buildCodexPrompt → paths section appended to the prompt                    // stage-agent.service.ts:1981
              └── 'agent' → appendAgentSdkScreenshotPaths(prompt, screenshots)                           // stage-agent.service.ts:1553
                    ├── anthropic → runAnthropicStagePrompt                                              // stage-agent.service.ts:1565
                    │     └── readDirs = resolveScreenshotReadDirs(screenshots)                          // stage-agent.service.ts:1575 → :1581 (logged)
                    └── openai → runOpenAiStagePrompt (unreachable here)                                 // stage-agent.service.ts:1606
```

## State Transitions

The check's inputs and data change shape six times between the CLI flag and the run file:

```json
// 1. CLI flag → implementer option (issue.command.ts:104-107, :1581)
wf issue -k PROJ-901 --from plan --to implement --ui-design-screenshots hero.png card.png
ImplementerOptions { trackerName: "jira", repoDir: "/abs/repo", ..., designConformanceRequested: true }   // property absent without the flag

// 2. Plan artifact → implementer state (implementer.agent.ts:927-931)
PlanArtifact { uiDesignScreenshots: ["/abs/hero.png", "/abs/card.png"] }
latestUiDesignScreenshotPaths: ["/abs/hero.png"]   // card.png missing → warned and dropped (ui-design-screenshots-stage.service.ts:34)

// 3. Enabled flag and config → resolved target (ui-design-screenshot-conformance.service.ts:45, :106-110)
mergeDesignConformanceConfig(cfg, requested) = requested ? { ...cfg, enabled: true } : cfg   // the flag overrides enabled, even false
stages.implement.designConformance: { enabled: false, maxScreenshots: 1, model: "claude-haiku-4-5-20251001" }   // wf.config.*
merged cfg: { enabled: true, maxScreenshots: 1, model: "claude-haiku-4-5-20251001" }           // with --ui-design-screenshots
stages.implement: { provider: "anthropic", backend: "cli", model: "claude-sonnet-4-6", designConformance: undefined }
ConformanceTarget { provider: undefined, model: undefined, backend: "cli" }       // no config: unset fields fall back to stages.implement downstream
stages.implement.designConformance: { enabled: true, backend: "cli", provider: "anthropic", model: "claude-haiku-4-5-20251001", maxScreenshots: 6 }
ConformanceTarget { provider: "anthropic", model: "claude-haiku-4-5-20251001", backend: "cli" }   // config values win over the fallbacks
// model only → provider = stages.implement.provider; provider without model is rejected at config load

// 4. check() — gated, encoded and trimmed once (ui-design-screenshot-conformance.service.ts:102-103)
screenshots: [{ path: "/abs/hero.png", mediaType: "image/png", base64: "..." }]   // capped by maxScreenshots
prompt: "## Changed files … ## Diff (≤ 80 000 chars, head + tail) … ## Your task …"   // reused for every screenshot

// 5. requestReply() — one call per screenshot (ui-design-screenshot-conformance.service.ts:159-164)
standard route → AIRequest { stage: "implement", temperature: 0, maxTokens: 1024, provider?, model?, context: { screenshots: [one] }, structuredOutput }
stage route    → runScreenshotPrompt { screenshots: [one], backendOverride: "cli", providerOverride: "anthropic", modelOverride: "claude-haiku-4-5-20251001", repoDir }
reply          → { findings: [{ area: "header", deviation: "button label casing differs" }] }   // parsed at :169

// 6. reportDesignConformance() — findings tagged, printed, persisted (implementer.agent.ts:364-374)
DesignConformanceFinding { screenshot: "/abs/hero.png", area: "header", deviation: "button label casing differs" }
run.designConformance: [DesignConformanceFinding]   // only written when at least one finding exists
```

| Situation | Decided in | User sees | Model calls |
| --- | --- | --- | --- |
| `enabled: false`, or no config and no `--ui-design-screenshots` | `implementer.agent.ts:328` | nothing | none |
| `wf issue … --ui-design-screenshots` with no `designConformance` config | `issue.command.ts:1581` → `implementer.agent.ts:328` | the check runs on the `stages.implement` backend, provider and model | one per screenshot |
| `--ui-design-screenshots` with `enabled: false` | `ui-design-screenshot-conformance.service.ts:45` | the flag overrides `enabled`; the check runs with the rest of the config block | one per screenshot |
| `--ui-design-screenshots` with a partial block (for example `maxScreenshots: 1`) | `ui-design-screenshot-conformance.service.ts:45`, `:102` | the config fields apply (capped screenshots), unset fields fall back to `stages.implement` | at most `maxScreenshots` |
| `enabled: true` and no flag (config decides) | `implementer.agent.ts:328` | the check runs with the config block | one per screenshot |
| `issue:implement` on its own (the flag is not passed) | `implementer.agent.ts:328` | nothing unless `enabled: true` | none |
| `--ui-design-screenshots` with `--from implement` and a plan stored without screenshots | `implementer.agent.ts:329` | `design conformance check skipped: the plan artifact lists no uiDesignScreenshots` | none |
| Plan lists no `uiDesignScreenshots` | `implementer.agent.ts:329` | `design conformance check skipped: the plan artifact lists no uiDesignScreenshots` | none |
| A listed screenshot file is missing | `ui-design-screenshots-stage.service.ts:34` | `[ui-design-screenshots] file not found, skipped: <path>`; the rest are checked | one per remaining file |
| Provider is not anthropic or openai | `ui-design-screenshot-conformance.service.ts:129` | `design conformance check skipped: provider '<p>' cannot read screenshots …` | none |
| `backend: 'agent'` with provider openai | `ui-design-screenshot-conformance.service.ts:132` (and `stage-agent.service.ts:1483`) | `design conformance check skipped: the OpenAI agent backend cannot read screenshots …` | none |
| `backend: 'cli'` or `'agent'` without a stage agent | `ui-design-screenshot-conformance.service.ts:135` | `design conformance check skipped: the '<backend>' backend is unavailable in this context.` | none |
| Diff is empty | `ui-design-screenshot-conformance.service.ts:138` | `design conformance check skipped: the diff is empty.` | none |
| Timeout, provider error or unparseable reply | `ui-design-screenshot-conformance.service.ts:179` | `check failed for <path>: <cause>`; later screenshots still run | that one failed, the rest continue |
| No findings | `implementer.agent.ts:365` | only the `[design-check] i/N` progress lines | one per screenshot |
| Findings, run file writable | `implementer.agent.ts:375` | advisory block; `run.designConformance` written | one per screenshot |
| Findings, no run path or write error | `implementer.agent.ts:371` / `:373` | advisory block; WARN in the log only | one per screenshot |

Line references were verified against the source at the time of writing (commit `b7b7da6f` plus the staged follow-up changes); treat them as orientation, not as a contract. Manual coverage lives in `test/manual/design-conformance-*.smoke.ts` (inline images, Claude CLI, Codex CLI, unsupported targets, config validation, default-off, skip visibility, and `wf issue --ui-design-screenshots` auto-enable). The Anthropic Agent SDK branch and real image comprehension by Codex are covered by unit tests of the routing and sandbox grant only, because neither can be driven through a fake binary.
