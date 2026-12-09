# Writing Instructions for AI Models

Rules of thumb for skills, stage prompts, `CLAUDE.md` files and `GLOBAL_INSTRUCTIONS.md`. They follow Anthropic's [post](https://claude.dev/blog/the-new-rules-of-context-engineering-for-claude-5-generation-models/), which cut 80% of Claude Code's system prompt without losing quality.

## Rules

1. **Purposeful.** A reason helps the model handle cases you never listed. "Keep functions small" is guesswork; adding "so each fits one screen" guides edge cases.
2. **Singular.** Conflicting instructions make the model guess. A style rule repeated in three files drifts into three different wordings.
3. **Testable.** "Generalize eventually" is vague; "generalize on the third copy" can be checked.
4. **Targeted.** "Write readable code" teaches nothing new; delete it. "Run scripts with `nr`, not `npm`" teaches something the model cannot guess; keep it.
5. **Flexible.** "Never write multi-line comments" fails on complex code; "match surrounding code" adapts.

## Minimum to apply

Rules 3 and 2 decide whether a model complies. The rest decide how well it handles cases you never listed.

- **Rule 3 is the core.** A model cannot follow, or check itself against, a vague rule.
- **Rule 2 comes next.** Conflicting instructions force a guess, so the model follows one or neither.
- **Rules 1 and 5 serve judgement calls.** Narrow rules with almost no exceptions work without a goal or room for judgement. Add both once a rule meets a case it did not list.
- **Rule 4 serves volume.** Skipping it does not break compliance; surplus guidance dilutes every other instruction. It matters more as the instruction set grows.

Inferred from the array and operator rules in the coding-style skill, not measured.

## Examples that follow all five

### Comments

> Match the surrounding code's comment density, so readers need no author to explain it. Comment only what code cannot show, such as a unit or call order.

- **Purposeful:** "so readers need no author to explain it".
- **Singular:** stated once, in one file.
- **Testable:** "a unit or call order" tells you when a comment qualifies.
- **Targeted:** models tend to over-comment, so the rule targets that.
- **Flexible:** "match the surrounding code" adapts instead of forbidding.

### Error handling

> Let errors reach the caller, so failures stay visible. Catch one only when you can add context or recover.

- **Purposeful:** "so failures stay visible".
- **Singular:** stated once, in one file.
- **Testable:** "add context or recover" tells you when a catch qualifies.
- **Targeted:** models tend to wrap everything in `try`/`catch` and swallow the error.
- **Flexible:** "when you can" leaves the call to the model instead of banning `catch`.

## Examples of the minimum

### Testable (rule 3)

- **Weak:** "Keep names short."
- **Strong:** "Keep names under 20 characters."
- **Why:** the model and a reviewer can both check the strong form.

### Singular (rule 2)

- **Weak:** three files say "Add no comments", "Avoid comments" and "Never comment".
- **Strong:** one file says "Add no comments", and the others link to it.
- **Why:** three wordings drift apart, so the model follows one or neither.

### Purposeful and flexible (rules 1 and 5)

- **Weak:** "Keep functions short." It breaks on a long lookup table.
- **Strong:** "Keep functions short, so each fits one screen. Match the surrounding code when a lookup table (a long list of fixed pairs) needs more."
- **Why:** the goal guides unlisted cases, and the exception leaves the call to the model.

### Targeted (rule 4)

- **Weak:** "Run scripts with `nr`, not `npm`. Write readable code."
- **Strong:** "Run scripts with `nr`, not `npm`."
- **Why:** the second line teaches nothing new and dilutes the first.

## Checking a change

- Search existing skills and `CLAUDE.md` files for the topic; edit instead of adding.
- Reread each new sentence cold; if it has two readings, fix it.
- Skills share an opening sentence; change it only where a conflict exists.
