# Skill Loading

## Skill Loading

Skills are single-source: each skill is one `SKILL.md` under `src/skills/content/<skill-id>/`, registered at module load time (`src/skills/index.ts` imports every `*.skill.ts`, which calls `registerSkill` into the `knownSkills` map). A skill declares the stages it supports (`plan`, `implement`) and, optionally, quality rules that validate the generated plan.

The same content serves two independent distribution channels, declared per skill in `src/skills/skill-taxonomy.ts`:

- **Headless (runtime) channel** — `headless: true`. During `issue:plan` and `issue:implement`, the configured skill IDs (`stages.plan.skills` / `stages.implement.skills`) pass through `resolveSkills`, which enforces stage support and known IDs (interactive sessions prompt to correct an unknown ID; headless runs throw `ConfigurationError`). Every backend then inlines the full `SKILL.md` text into its prompt via `buildSkillPromptFragment` (`src/skills/skill-content.ts`), reading from the compiled bundle (`dist/skills/content/`). The runtime never consults `~/.claude/skills/` or `~/.codex/skills/`, so headless behaviour is identical across the Anthropic Agent SDK, OpenAI Agents SDK, Claude CLI, and Codex CLI backends.
- **Interactive channel** — `interactive: ['claude', 'codex']`. `yarn sync:skills` (`scripts/sync-interactive-skills.ts`) symlinks each listed skill into `~/.claude/skills/` and `~/.codex/skills/`, making it natively invocable in interactive CLI sessions. This channel only affects developers working in those CLIs; wf-managed runs are unaffected.

```
stages.<stage>.skills (wf.config.ts)
  └── resolveSkills(ids, { interactive, stage })        // src/skills/skill-registry.ts
        ├── plan:      collectQualityRules(skills)      // validated against the generated plan
        └── buildSkillPromptFragment(skillNames, ...)   // per backend adapter
              └── "## Skill: <id>\n<SKILL.md content>"  // appended to the stage prompt
```

### Call Stacks

Registration is a module-load side effect — any consumer importing from `src/skills` populates `knownSkills` first:

```
## Call Stack: import '../skills'
src/skills/index.ts
  ├── import './coding-style.skill'                                              // index.ts:1
  │     └── registerSkill({ id: 'coding-style', stages: ['implement'] })         // coding-style.skill.ts:3
  │           └── knownSkills.set('coding-style', skill)                         // skill-registry.ts:11
  ├── import './ecs.skill'                                                       // index.ts:2
  ├── import './express.skill'                                                   // index.ts:3
  ├── import './nestjs.skill'                                                    // index.ts:4
  ├── import './nuxt.skill'                                                      // index.ts:5
  ├── import './react.skill'                                                     // index.ts:6
  ├── import './serverless.skill'                                                // index.ts:7
  ├── import './test-driven-development.skill'                                   // index.ts:8
  ├── import './typeorm.skill'                                                   // index.ts:9
  ├── import './typescript.skill'                                                // index.ts:10
  ├── import './ux.skill'                                                        // index.ts:11
  └── import './writing-plans.skill'                                             // index.ts:12
        └── registerSkill({ id: 'writing-plans', stages: ['plan'], getQualityRules })  // writing-plans.skill.ts:5
              └── duplicate-id guard throws ValidationError                      // skill-registry.ts:8-9
```

Content loading is shared by every stage and backend, and resolves against the compiled bundle:

```
## Call Stack: buildSkillPromptFragment(skillIds, backend, color)
buildSkillPromptFragment(skillIds, ...)                                          // skill-content.ts:35
  └── skillIds.map(id => loadOneSkill(id, ...))                                  // skill-content.ts:41
        └── readSkillContent(skillId)                                            // skill-content.ts:23
              └── fs.readFile(path.join(__dirname, 'content', skillId, 'SKILL.md'))  // skill-content.ts:16
        └── null → throw ConfigurationError                                      // skill-content.ts:25
        └── returns `## Skill: ${skillId}\n${content.trimEnd()}`                 // skill-content.ts:31
  └── return `\n\n${sections.join('\n\n')}`                                      // skill-content.ts:42
```

The plan stage consumes skills twice — SKILL.md text goes into the prompt, and quality rules run against the generated plan:

```
## Call Stack: wf issue:plan
PlanStageService.generatePlan()                                                  // plan-stage.service.ts:166
  ├── buildPlanContext()                                                         // plan-stage.service.ts:664
  │     └── resolveSkillRulesForPlan()                                           // plan-stage.service.ts:559
  │           ├── configService.get('stages.plan.skills') ?? []                  // plan-stage.service.ts:560
  │           ├── resolveSkills(skillIds, { interactive, stage: 'plan' })        // plan-stage.service.ts:562
  │           └── collectQualityRules(skills)                                    // plan-stage.service.ts:565
  ├── AiService.generatePlan()                                                   // ai.service.ts:1106
  │     └── buildPlanPromptBody()                                                // ai.service.ts:692
  │           ├── buildSkillPromptFragment(skillNames, 'ai-service', ...)        // ai.service.ts:700
  │           └── assemblePlanPrompt(..., skillFragment)                         // ai.service.ts:661-669
  └── validatePlanViolations(plan, ctx)                                          // plan-stage.service.ts:739
        └── detectSkillViolations: skillRules.flatMap(rule => rule.validate(plan))  // plan-quality.ts:604
```

The implement stage resolves once, then fans out per backend:

```
## Call Stack: wf issue:implement
ImplementerAgent.execute()                                                       // implementer.agent.ts:281
  └── resolveImplementSkillIds()                                                 // implementer.agent.ts:403
        ├── configService.get('stages.implement.skills') ?? []                   // implementer.agent.ts:404
        ├── resolveSkills(ids, { interactive, stage: 'implement' })              // implementer.agent.ts:406
        └── skills.map(s => s.id) → skillIds                                     // implementer.agent.ts:407
  └── skipLoadedSkills(skillIds, options) → skillNames  // drops skills the resumed session already holds
  └── adapter.generateAndVerify({ ..., skillNames })
        ├── ClaudeCliAdapter: createCliSessionParams()                           // claude-cli.adapter.ts:437
        │     ├── buildSkillPromptFragment(params.skillNames, ...)               // claude-cli.adapter.ts:440-442
        │     └── buildCliTaskBriefParams(params, repoDir, skillFragment)        // claude-cli.adapter.ts:448
        ├── AnthropicAgentAdapter: executeAgentSession()                         // anthropic-agent.adapter.ts:832
        │     └── buildAgentSessionTaskBriefParams(s, skillFragment)             // anthropic-agent.adapter.ts:836
        ├── OpenAIAgentAdapter: createAgent()                                    // openai-agent.adapter.ts:1490
        │     └── buildAgent(model, `${preamble}${sysPrompt}${skillFragment}`, ...)  // openai-agent.adapter.ts:1504
        └── CodexCliAdapter: buildCodexImplementPrompt()                         // codex-cli.adapter.ts:98
              └── `${preamble}${systemPrompt}...${skillFragment}\n\n${tail}`     // codex-cli.adapter.ts:106
```

### State Transitions

The skill data changes shape four times between config and prompt:

```json
// 1. wf.config.ts — plain ID strings
stages.implement.skills: ["coding-style", "test-driven-development"]

// 2. resolveSkills() — registered definitions (skill-registry.ts:38)
SkillDefinition {
  id: "writing-plans",
  stages: ["plan"],
  getQualityRules: () => [{ ruleId: "no-placeholders", validate(plan) => string[] }]
}

// 3. buildSkillPromptFragment() — inlined fragment (skill-content.ts:42)
skillFragment: "\n\n## Skill: coding-style\n<SKILL.md content, trimmed>\n\n## Skill: test-driven-development\n<...>"

// 4. prompt assembly — fragment embedded, tail chosen (shared-routing.ts:516-520)
BuildTaskBriefParams {
  ticketKey, repoDir, planSteps, verificationScripts, ...,
  skillFragment: "\n\n## Skill: ..."
}
fragmentIncludesSkill(skillFragment, TDD_SKILL_ID) ? tddImplementTail : implementTail
```

Line references were verified against the source at the time of writing (commit `335d1f29`); treat them as orientation, not as a contract.

Two stage-specific behaviours key off the loaded skills: the plan stage runs each skill's quality rules against the generated plan (for example `writing-plans`' `no-placeholders` rule and `test-driven-development`'s `tdd-red-green-labels` rule), and the implement stage switches its closing instruction to a red-green loop on every backend when the inlined fragment contains `test-driven-development` (`fragmentIncludesSkill` in `src/skills/skill-content.ts`).

## Skill Loading Once per Session

Skill text is pasted into the prompt, so a skill the provider session already holds is not pasted again. Three rules decide what a prompt carries:

- **First prompt**: skips skills in the resumed session's `loadedSkills`, but only when a resume ID is set. A new session, or a repo that does not resume, gets every skill in full. This applies to the implement stage; the review-resolution plan and implement always start a new session and get every skill in full.
- **Continuation passes**: re-send the full text, so a compacted session gets the skills back.
- **Fix rounds**: send a one-line reminder, ``Follow the loaded skills: `a`, `b` and `c`.``, not the text.

Only the primary repo resumes the plan session in a multi-repo run. Every other repo starts its own session, so `scopeSessionContextToRepo` clears both the resume ID and `loadedSkills` for it. Without clearing `loadedSkills`, a non-primary repo's plan-step or design-conformance fix round would name plan-only skills that its session never received.

### Call Stacks

Scoping a non-primary repo (repo B) and running its first implement pass:

```
## Call Stack: runImplementLoop(repoB)
runImplementLoop                                          // issue.command.ts:1612
  ├── scopeSessionContextToRepo(ctx, repoB, primary)      // issue.command.ts:1638, defined 1917
  │     ├── no resume ID → return ctx unchanged           // issue.command.ts:1922
  │     ├── repo is primary → return ctx unchanged        // issue.command.ts:1924
  │     └── { ...ctx, resumeProviderSessionId: undefined, loadedSkills: [] }   // issue.command.ts:1930
  └── executeRepoImplementation → buildImplementerOptions // spreads sessionContext, issue.command.ts:1607
        └── ImplementerAgent.execute                      // implementer.agent.ts:299
              └── buildSkillNameParams                    // implementer.agent.ts:1020
                    └── skipLoadedSkills                  // implementer.agent.ts:551
                          └── resume ID unset → loaded = []  → every skill pasted in full
```

A plan-step or design-conformance fix round for the same repo:

```
## Call Stack: runVerificationFixRound(repoB)
runVerificationFixRound                                   // implementer.agent.ts:825
  └── buildFixRoundOptions                                // implementer.agent.ts:820
        ├── loadedSkills = options.loadedSkills ∪ latestResolvedSkills   // implementer.agent.ts:821
        └── resumeProviderSessionId = repo B's own session
  └── executeBackendAdapter → claude-cli adapter
        └── resolveLoadedSkillNames                       // shared-routing.ts:548
              └── buildSkillReminder                      // skill-content.ts:68
```

### State Transitions

Scenario: plan skills `["writing-plans", "test-driven-development"]`, implement skills `["coding-style", "test-driven-development"]`, repo B is not primary.

```json
// 1. scopeSessionContextToRepo(ctx, repoB, primary) — issue.command.ts:1930
{
  "before": { "resumeProviderSessionId": "plan-session", "loadedSkills": ["writing-plans", "test-driven-development"] },
  "after":  { "resumeProviderSessionId": null,           "loadedSkills": [] }
}

// 2. first pass: skipLoadedSkills — implement skills pasted in full
{ "skillNames": ["coding-style", "test-driven-development"], "args": "no --resume" }

// 3. fix round: buildFixRoundOptions — implementer.agent.ts:821
{
  "before_change": { "loadedSkills": ["writing-plans", "test-driven-development", "coding-style"] },
  "after_change":  { "loadedSkills": ["coding-style", "test-driven-development"] }
}

// 4. fix round: reminder appended to the fix prompt
{
  "before_change": "Follow the loaded skills: `coding-style`, `test-driven-development` and `writing-plans`.",
  "after_change":  "Follow the loaded skills: `coding-style` and `test-driven-development`."
}
```

The primary repo is unchanged: it keeps its `loadedSkills`, so its fix-round reminder still names the plan-loaded skill. Line references were verified against the source when written; treat them as orientation, not as a contract.

The adapters' own programmatic fix passes (`runVerificationFixPass`) set no resume ID for a non-primary repo, so the leak could only occur in the agent-level rounds above. `scopeSessionContextToRepo` is covered by `issue.command.spec.ts`, and the per-repo prompt behaviour by `implement-multi-repo-fix-round-skill-reminder.smoke` and `implement-multi-repo-primary-session-skills.smoke` in `test/manual`.
