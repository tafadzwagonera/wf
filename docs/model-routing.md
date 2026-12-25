# Model Routing

There are two independent routing layers. The implement stage first picks a *backend* (CLI vs. agent-SDK, per provider) in `implementer.agent.ts`, then separately picks a *model tier* (mechanical vs. default) in `shared-routing.ts` based on plan complexity and configured thresholds. Everything else goes through the generic `LlmAdapterFactory`, which resolves provider → adapter and logs pre/post call.

## Call Stacks

```bash
## Call Stack: executeBackendAdapter(ctx) during implement stage
executeBackendAdapter(ticket, planArtifact, options, resolved)            // src/implement/implementer.agent.ts:1003
  └── resolveImplementBackendSelection()                                  // src/implement/implementer.agent.ts:1010
        └── reads stages.implement.provider (fallback: ai.provider)       // implementer.agent.ts:1477-1478
        └── reads stages.implement.backend (default: 'agent')             // implementer.agent.ts:1479
        └── if backend === 'cli':
              └── resolveCliBackend(provider)                             // implementer.agent.ts:1484
                    └── 'anthropic' → 'claude-cli'                        // implementer.agent.ts:1490
                    └── 'openai' → 'codex-cli'                            // implementer.agent.ts:1489
        └── else:
              └── resolveAgentBackend(provider)                           // implementer.agent.ts:1485
                    └── 'anthropic' → 'anthropic-agent'                   // implementer.agent.ts:1497
                    └── 'openai' → 'openai-agent'                         // implementer.agent.ts:1498
  └── createAdapter(backendSelection)                                     // implementer.agent.ts:1502
        └── switch backendSelection.selected:
              ├── 'claude-cli' → new ClaudeCliAdapter(configService)      // implementer.agent.ts:1504
              ├── 'codex-cli' → new CodexCliAdapter(configService)        // implementer.agent.ts:1505
              ├── 'openai-agent' → new OpenAIAgentAdapter(configService)  // implementer.agent.ts:1506
              └── default → new AnthropicAgentAdapter(configService)      // implementer.agent.ts:1507
  └── adapter.generateAndVerify({...})                                    // implementer.agent.ts:1015
```

```json
{
  "ImplementBackendSelection": {
    "configured": "anthropic-agent | openai-agent | claude-cli | codex-cli",
    "selected": "anthropic-agent | openai-agent | claude-cli | codex-cli",
    "provider": "string"
  },
  "ConfigFieldsRead": {
    "stages.implement.provider": "string",
    "ai.provider": "string (fallback, default: 'anthropic')",
    "stages.implement.backend": "string (default: 'agent')"
  }
}
```

```bash
## Call Stack: resolveModelRouting(task)
resolveModelRouting(params: ModelRoutingParams)                               // shared-routing.ts:168
  └── routing === 'default' | 'mechanical' → return early                     // shared-routing.ts:172-173
  └── configService.get('stages.implement.modelRoutingThresholds')            // shared-routing.ts:174-175
  └── detectMechanicalTask(plan, thresholds)                                  // shared-routing.ts:176
        └── countTargetedWrites(plan)                                         // shared-routing.ts:111
        └── plan.steps.length check                                           // shared-routing.ts:112
        └── complexity === 'low' → mechanical                                 // shared-routing.ts:113
        └── detectThresholdRouting(plan, thresholds, filesCount, stepsCount)  // shared-routing.ts:114
              └── maxTargetedWritesForDefault vs filesCount                   // shared-routing.ts:86-88
              └── maxPlanStepsForDefault vs stepsCount                        // shared-routing.ts:89-91
        └── complexity === 'high' → not mechanical                            // shared-routing.ts:116
        └── detectPatternRouting(planStepDescriptions)                        // shared-routing.ts:119
              └── matchMechanicalKeyword(steps)                               // shared-routing.ts:96-97
  └── buildRoutingResult(autoModel, defaultModel, ...)                        // shared-routing.ts:179
```

```json
{
  "ModelRouting": "auto | default | mechanical",
  "ModelRoutingResult": {
    "model": "string (e.g., 'haiku', 'sonnet')",
    "defaultModel": "string",
    "logMessage": "string"
  },
  "WfImplementStageModelRoutingThresholdsConfig": {
    "maxTargetedWritesForDefault": "number (e.g., 10)",
    "maxPlanStepsForDefault": "number (e.g., 20)"
  }
}
```

```bash
## Call Stack: LlmAdapterFactory.buildRoutingAdapter('anthropic')
buildRoutingAdapter(adapters)                             // llm-adapter.factory.ts:63
  ├── execute(request: AIRequest)                         // llm-adapter.factory.ts:64
  │     ├── getAdapter(request.provider, adapters)        // llm-adapter.factory.ts:65 → AnthropicAdapter
  │     ├── adapter.execute(request)                      // anthropic.adapter.ts:280
  │     └── logLlmCall(request.stage, response)           // llm-adapter.factory.ts:51, post-call
  └── executeWithHistory(request: AIConversationRequest)  // llm-adapter.factory.ts:69
        ├── getAdapter(request.provider, adapters)        // llm-adapter.factory.ts:70 → AnthropicAdapter
        ├── adapter.executeWithHistory(request)           // anthropic.adapter.ts:294
        └── logLlmCall(request.stage, response)           // llm-adapter.factory.ts:51, post-call
```

```json
{
  "AIResponse": {
    "content": "string",
    "provider": "string",
    "model": "string",
    "usage": { "inputTokens": "number", "outputTokens": "number" },
    "costUsd": "number | undefined"
  },
  "LogLlmCallFields": {
    "stage": "request.stage ?? 'none'",
    "provider": "response.provider ?? 'unknown'",
    "model": "response.model ?? 'unknown'",
    "billing": "api-key"
  }
}
```

Line references were traced against the source as of commit `aad8f19e`; treat them as orientation, not as a contract.

This repo's own `wf.config.ts` leaves `stages.implement.modelRoutingThresholds` unset — both `maxTargetedWritesForDefault` and `maxPlanStepsForDefault` are `undefined`. Each threshold check in `detectThresholdRouting` (`shared-routing.ts:86-90`) is guarded by `thresholds?.<field> !== undefined`, so with no config neither one fires; `detectMechanicalTask` falls back entirely to the complexity/pattern heuristics (plan complexity `'low'`/`'high'`, file-to-step ratio, mechanical keyword matching) instead of the numeric limits.
