# Writing Instructions for AI Models

Rules of thumb for skills, stage prompts, `CLAUDE.md` files and `GLOBAL_INSTRUCTIONS.md`. They follow Anthropic's [post](https://claude.dev/blog/the-new-rules-of-context-engineering-for-claude-5-generation-models/), which cut 80% of Claude Code's system prompt without losing quality.

## Rules

1. **Checkable.** "Generalize eventually" is vague; "generalize on the third copy" can be checked.
2. **Flexible.** "Never write multi-line comments" fails on complex code; "match surrounding code" adapts.
3. **Purposeful.** A reason helps the model handle cases you never listed. "Keep functions small" is guesswork; adding "so each fits one screen" guides edge cases.
4. **Singular.** Conflicting instructions make the model guess. A style rule repeated in three files drifts into three different wordings.
5. **Specific.** "Write readable code" teaches nothing new; delete it. "Run scripts with `nr`, not `npm`" teaches something the model cannot guess; keep it.

## Minimum to apply

Rules 1 and 4 decide whether a model complies. The rest decide how well it handles cases you never listed.

- **Rule 1 is the core.** A model cannot follow, or check itself against, a vague rule.
- **Rule 4 comes next.** Conflicting instructions force a guess, so the model follows one or neither.
- **Rules 2 and 3 serve judgement calls.** Narrow rules with almost no exceptions work without a goal or room for judgement. Add both once a rule meets a case it did not list.
- **Rule 5 serves volume.** Skipping it does not break compliance; surplus guidance dilutes every other instruction. It matters more as the instruction set grows.

Inferred from the array and operator rules in the coding-style skill, not measured.

## Examples that follow all five

### Comments

> Match the surrounding code's comment density, so readers need no author to explain it. Comment only what code cannot show, such as a unit or call order.

- **Checkable:** "a unit or call order" tells you when a comment qualifies.
- **Flexible:** "match the surrounding code" adapts instead of forbidding.
- **Purposeful:** "so readers need no author to explain it".
- **Singular:** stated once, in one file.
- **Specific:** models tend to over-comment, so the rule targets that.

### Error handling

> Let errors reach the caller, so failures stay visible. Catch one only when you can add context or recover.

- **Checkable:** "add context or recover" tells you when a catch qualifies.
- **Flexible:** "when you can" leaves the call to the model instead of banning `catch`.
- **Purposeful:** "so failures stay visible".
- **Singular:** stated once, in one file.
- **Specific:** models tend to wrap everything in `try`/`catch` and swallow the error.

## Rule formats: good and bad combinations

Each format pairs a few rules. A pairing works when the rules cover each other's gap.

### Command rule: checkable and specific

- **Good:** "Run scripts with `nr`, not `npm`."
- **Bad:** "Run scripts with the right tool. Write readable code."
- **Why:** the good form can be checked and teaches something the model cannot guess. The bad form is vague, and its second sentence dilutes the first.

### Threshold rule: checkable and purposeful

- **Good:** "Keep names under 20 characters, so they fit one line in a diff."
- **Bad:** "Keep names short, so they are easy to read."
- **Why:** the bad form has a reason but no number, so nobody can check it. The good form has both.

### Threshold rule with an exception: checkable, purposeful and flexible

- **Good:** "Keep functions under 40 lines, so each fits one screen. Match the surrounding code when a lookup table (a long list of fixed pairs) needs more."
- **Bad:** "Never exceed 40 lines in a function."
- **Why:** the bad form is checkable but rigid. It breaks on a long lookup table, and without a reason the model cannot tell when to bend.

### Judgement rule: purposeful, flexible and checkable

- **Good:** "Match the surrounding code's comment density, so readers need no author to explain it. Comment only what code cannot show, such as a unit or call order."
- **Bad:** "Use good judgement about comments."
- **Why:** the bad form is flexible but has no goal and no test, so the model guesses. The good form leaves the call to the model and still says when a comment qualifies.

### Single-source rule: singular and checkable

- **Good:** one file says "Add no comments", and the others link to it.
- **Bad:** three files say "Add no comments", "Avoid comments" and "Never comment".
- **Why:** three wordings drift apart, so the model follows one or neither.

## Checking a change

- Search existing skills and `CLAUDE.md` files for the topic; edit instead of adding.
- Reread each new sentence cold; if it has two readings, fix it.
- Skills share an opening sentence; change it only where a conflict exists.
