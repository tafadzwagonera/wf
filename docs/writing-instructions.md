# Writing Instructions for AI Models

Rules of thumb for skills, stage prompts, `CLAUDE.md` files and `GLOBAL_INSTRUCTIONS.md`. They follow Anthropic's [post](https://claude.dev/blog/the-new-rules-of-context-engineering-for-claude-5-generation-models/), which cut 80% of Claude Code's system prompt without losing quality.

## Rules

1. **State the goal, not just the rule.** A reason helps the model handle cases you never listed. "Keep functions small" is guesswork; adding "so each fits one screen" guides edge cases.
2. **Say one thing in one place.** Conflicting instructions make the model guess. A style rule repeated in three files drifts into three different wordings.
3. **Replace vague words with testable criteria.** "Generalize eventually" is vague; "generalize on the third copy" can be checked.
4. **Cover only what the model gets wrong.** "Write readable code" teaches nothing new; delete it. A long tool description with many examples shrank to one line, losing nothing.
5. **Trust judgement; reserve absolutes for real hazards.** "Never write multi-line comments" fails on complex code; "match surrounding code" adapts.

## Examples that follow all five

### Comments

> Match the surrounding code's comment density, so readers need no author to explain it. Comment only what code cannot show, such as a unit or call order.

- **Goal:** "so readers need no author to explain it".
- **One place:** stated once, in one file.
- **Testable:** "a unit or call order" tells you when a comment qualifies.
- **Model default:** models tend to over-comment, so the rule targets that.
- **Judgement:** "match the surrounding code" adapts instead of forbidding.

### Error handling

> Let errors reach the caller, so failures stay visible. Catch one only when you can add context or recover.

- **Goal:** "so failures stay visible".
- **One place:** stated once, in one file.
- **Testable:** "add context or recover" tells you when a catch qualifies.
- **Model default:** models tend to wrap everything in `try`/`catch` and swallow the error.
- **Judgement:** "when you can" leaves the call to the model instead of banning `catch`.

## Checking a change

- Search existing skills and `CLAUDE.md` files for the topic; edit instead of adding.
- Reread each new sentence cold; if it has two readings, fix it.
- Skills share an opening sentence; change it only where a conflict exists.
