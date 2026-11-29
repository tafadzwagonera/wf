# Prior Plan Artifact Correlation

When generating a ticket, `issue:generate` looks for prior plan artifacts in the target repo's `~/.wf/<repo>/` history and scores them against the current ticket content by keyword overlap, scored against the smaller keyword set so a short ticket can still match a long plan. Matches above the configured threshold — along with their implementation steps, risks, and affected files — are injected into the ticket-synthesis prompt so the generated ticket reflects work already planned for related changes, rather than being derived from the ticket source alone.

## Call Stacks

```bash
## Call Stack: correlatePlans(currentContent, priorPlans, repoDir)
correlatePlans(currentContent, priorPlans, repoDir)                   // detect-prior-plans.ts:285
  ├─ extractContentKeywords(currentContent)                           // detect-prior-plans.ts:73 -> currentSet
  ├─ extractTopicKeywords(currentContent)                             // detect-prior-plans.ts -> currentTopicSet
  ├─ scoreCorrelations(plans, currentSet, currentTopicSet, {0.2, 0.15}) // detect-prior-plans.ts
  │    └─ scorePlan(plan, current, opts)                              // detect-prior-plans.ts
  │         ├─ structural = structuralOverlap(currentSet, plan.keywords) // shared / min(|a|,|b|); paths match on trailing segments; keep if >= 0.2
  │         ├─ topic = topicOverlap(currentTopicSet, plan.topicKeywords) // shared / min(|a|,|b|); keep if >= 0.15 and >= 3 shared
  │         └─ matchSource = keyword | topic | both                   // structural matches sort ahead of topic-only
  └─ gatherCorrelationMatches(scored, repoDir, {maxMatches: 3})       // detect-prior-plans.ts:262
       └─ buildCorrelationMatch(entry, details)                       // detect-prior-plans.ts:253 -> {overlapScore, sharedKeywords}
```

```json
{
  "scoreCorrelations": {
    "currentSet": ["auth", "middleware", "Token", "validation", "src/auth"],
    "priorPlan_keywords": ["auth", "middleware", "session", "Token", "ECONNREFUSED"],
    "intersection": ["auth", "middleware", "Token"],
    "union_size": 10,
    "overlapScore": 0.3,
    "threshold": 0.2,
    "passes": true
  },
  "PlanCorrelationMatch": {
    "summary": "Implement session token validation middleware",
    "overlapScore": 0.3,
    "sharedKeywords": ["auth", "middleware", "Token"],
    "affectedFiles": ["src/auth/middleware.ts", "src/services/UserService.ts"]
  }
}
```

```bash
## Call Stack: buildSynthesisPrompt(sources, repoContext)
buildSynthesisPrompt(sources, repoContext)                           // issue-generate.command.ts:1475
  └── buildRepoContextSection(repoContext)                           // issue-generate.command.ts:1481
        ├── formatPriorPlansPromptSection(priorPlans)                // detect-prior-plans.ts:177
        └── formatPlanCorrelationPromptSection(planCorrelation)      // detect-prior-plans.ts:314
              └── renders overlapScore, sharedKeywords, risks, affectedFiles
```

```json
{
  "planCorrelation": {
    "matches": [{
      "summary": "Refactor caching layer to support distributed redis",
      "overlapScore": 0.87,
      "sharedKeywords": ["caching", "redis", "layer", "distributed"],
      "risks": ["Cache invalidation timing during replicated updates", "Redis failover untested"],
      "affectedFiles": ["src/integrations/cache.ts", "src/common/cache-manager.ts"]
    }]
  },
  "synthesisPromptExcerpt": "Prior plan correlation (wf):\n- [refactor] Refactor caching layer... (overlap: 0.87, shared: caching, redis, layer, distributed)\n  Risks: Cache invalidation timing during replicated updates; Redis failover untested"
}
```

## Topic Channel

Structural keywords (file paths, `FooService`-style class names, error patterns) only catch tickets that touch the same files or classes as a prior plan. A second, independent channel compares lowercase topic words from plan prose (summary, steps, affected files, risks) so a ticket describing the same kind of problem in different files still surfaces the earlier plan.

- **OR-gate, not a blend.** A plan is kept when the structural overlap score is `>= 0.2`, or when the topic overlap score is `>= 0.15` and at least 3 topic words are shared. Scores are never averaged, so weak topic overlap cannot inflate a structural score, and `matchSource` (`keyword`, `topic`, or `both`) records which gate fired. `overlapScore` is the higher of the two scores.
- **Shared-token floor.** Overlap over short texts is noisy (2 shared words out of a 2-word ticket is already 1.0), so topic matches also need at least 3 shared words.
- **Stoplist.** Topic words drop standard English stopwords plus a domain stoplist: every word that appeared in more than 25% of the 212 canonical plans in `~/.wf/wf/` (corpus snapshot 2026-10-30). The list is embedded in `detect-prior-plans.ts` and will drift as plans evolve; regenerate it from document frequency over the plan corpus.
- **Threshold choice.** A leave-one-out sweep over that corpus kept all 47 structural matches unchanged; topic thresholds of 0.15 / 0.12 / 0.10 added topic-only matches for 8 / 33 / 71 plans, so 0.15 was chosen as the conservative default.
- **Prompt format.** Topic evidence renders as a separate `Similar problem: <words>` line so the model can tell "exact prior reuse" (`shared:` keywords) from "related problem, verify before assuming reuse". A topic-only match omits the `shared:` clause.
- **No config knob.** The thresholds are code defaults (`topicJaccardThreshold` is an optional `CorrelateOptions` field); a code revert is the only rollback.

## Why Not Embeddings, Vectors, TF-IDF, or NLP

Historical note on a rejected alternative. The structural channel alone matched only 47 of 211 canonical plans in `~/.wf/wf/` (22.3%) when each plan's own summary and steps were replayed as ticket text. The misses were tickets describing the same kind of problem in different files. A search of the codebase found no embedding, vector, TF-IDF, or NLP infrastructure, and none was added:

- **No existing infrastructure.** Semantic similarity would need a new dependency or a model/provider call, plus storage and invalidation for the vectors. That is a large surface for a prompt-enrichment hint.
- **Auditability.** Every topic match is a visible list of shared words (`Similar problem: ...`), so a reader can see why it fired. Embedding similarity yields an opaque score with no way to tell why two plans were related.
- **Determinism and cost.** Set overlap over stoplisted tokens is pure, offline, free, and reproducible in tests. Embeddings would add network latency, spend, and run-to-run variance to `issue:plan` and `issue:generate`.
- **Consistency.** It stays in the same cheap style as the existing structural scorer, in line with avoiding premature optimization and not adding dependencies without need.

The trade-off accepted: topic matching is lexical, so it misses paraphrases that share no vocabulary and can match coincidentally in wf's narrow AI-orchestration vocabulary. The shared-token floor, the corpus-derived stoplist, and ranking structural matches ahead of topic-only ones mitigate the second risk. Revisit semantic similarity only if measured recall on real tickets stays too low and the infrastructure cost becomes justified.
