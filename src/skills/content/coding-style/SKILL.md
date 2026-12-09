---
name: coding-style
description: >-
  Team coding style — naming, control flow, documentation. Use before writing or editing any
  source file (.ts, .tsx, .js, .vue, or similar) in an interactive session, and before reviewing a
  diff or PR — always before the first Edit/Write of this session, not only when a style question
  comes up.
---

**Category:** Convention skill.

Write code that reads like the surrounding code, except for comments, which follow the Documentation section. These are the team's opinions on the points where a model's defaults differ; treat them as the standard, not a checklist. Where the surrounding code disagrees with this guidance, follow the guidance and mention the gap, so the reader can decide whether to bring the rest of the file in line.

## Control flow
Goal: a reader follows the happy path top to bottom without tracking nested branches.

- Treat `if`/`else` as a signal to flatten. Reach for guard clauses and early returns first, so the rest reads at top level: when the `if` branch returns, throws, or continues, drop the `else`. Keep an `else` only where the two-way split genuinely reads better. Then use ternaries for expressions and `switch` (always with a `default`) for three or more branches. This holds for code snippets in plans too.
- Put the positive case first. Leave assertions as they are.
  ```ts
  // before                      // after
  if (!x) { a } else { b }       if (x) { b } else { a }
  !x ? a : b                     x ? b : a
  ```
- When a branch carries its own logic, extract it into a helper that does one thing. For a first-call versus already-initialised split, use one ternary and delegate the per-item work to a flat helper.
- Split a method that takes a boolean flag into two clearly named methods, so each call site says what it does.
- Keep ternaries un-nested.
- Keep template literals un-nested: a `${}` placeholder never contains another template literal. Nested backticks make it hard to see where each string starts and ends. Name the inner string first, or build the parts with `map`/`join`.
  ```ts
  // bad                                                       // good
  `a:\n${xs.map((x, i) => `${i + 1}. ${x}`).join('\n')}`       const b = xs.map((x, i) => `${i + 1}. ${x}`).join('\n');
                                                               `a:\n${b}`
  ```
- Do not wrap `try`/`catch` around an exception the same function throws; use a guard clause.
- Prefer arrow functions over `function` declarations.
- Handle promises and expression results explicitly rather than discarding them with `void`. Give a method a `void` return type when no caller uses its result.

## Arrays, objects, and operators
Goal: pick the construct that states the intent.

- Membership check: `arr.includes(v)`, not `arr.some(x => x === v)`.
- Need the element: `.find()`. Need a boolean: `.some()`.
- `reduce` always takes an initial value, so an empty array does not throw.
- `for...of` when the body needs `break`, `continue`, or `return`; `forEach` otherwise.
- `Object.entries` for plain-object iteration, not `for...in`, which also visits inherited keys.
- `arr.at(-n)`, not `arr[arr.length - n]`.
- `x ??= y`, not `x = x ?? y`.
- `str.replaceAll(pattern, repl)` when replacing every occurrence, not `str.replace()` with a `g`-flagged regex.
- `String.raw` for strings that would otherwise escape backslashes: `` String.raw`C:\temp\file` ``, not `'C:\\temp\\file'`.
- Merge back-to-back calls to the same multi-argument method into one call.
- Use `Number.parseInt`, `Number.parseFloat`, `Number.isNaN`, `Number.isFinite` over the globals: the intent is numeric and nothing coerces silently. Always pass the radix to `Number.parseInt`.

## Documentation
Goal: code explains itself through names, structure, and types.

- Write no new comments of any form: inline, trailing, block, commented-out code, or section dividers such as `// ===== Helpers =====` and `// #region`. Rename, extract, or type the code instead. JSDoc is the only exception.
- Preserve existing comments. Revise one only when your change makes it stale or wrong.
- Use JSDoc only for unavoidable complexity that cannot be expressed clearly through structure, naming, or types, such as an ordering requirement, a unit, or a hidden side effect. Directives such as `@ts-expect-error` are not comments and stay allowed. ESLint directives follow the `lint` skill, which forbids adding them.
- Treat Zod schemas as the source of truth and keep `swagger.yml` and `README.md` aligned with them.

## Testing
- Nest `describe` suites by user outcome only.
- Prefix mocks with `mock` and pair each with a factory: `mockEvent`, `createMockEvent`.
- Tests that repeat one body over different values belong in a single `it.each` table; a test earns its own `it` block when it verifies distinct behaviour, not just distinct data.
- Use the most specific assertion the matcher library offers for what you're checking, not a generic one reconstructed from a derived value: `expect(arr).toHaveLength(0)`, not `expect(arr.length).toBe(0)`. The specific form reports the actual value on failure and reads as intent rather than arithmetic. Use judgement on what counts as "most specific" for the assertion at hand — the matcher library's own docs are the tiebreaker.

## Naming
Goal: casing tells the reader how a constant behaves.

- Module-scoped constants holding a fixed primitive use `SCREAMING_SNAKE_CASE`, exported or not. This covers numbers, strings (literal, template, `path.join(...)`, or derived from other constants), booleans, and regex patterns.
- Module-scoped structured constants (arrays, objects, Sets, Maps, lookup tables, arrow functions) use `camelCase`. `as const` does not change this.
- Function-scoped constants always use `camelCase`, even for fixed primitives.
- Add unit suffixes to names where a unit applies: `amountInCents`, `expiryInMs`, `ttlInSecs`, `meanTemperatureInCelsius`, `precipitationPeakInMm`.

## Regular expressions
Goal: a reader can verify a pattern at a glance.

- Keep each pattern to 20 characters or fewer. If it needs more, split it into named parts or use string methods.
- Wrap alternation and sequence sub-patterns in non-capturing groups, `(?:...)`, so precedence is explicit.

## Imports, sorting, and layout
- Import Node built-ins with the `node:` prefix (`node:fs`, `node:path`), not bare `fs`, `path` because it shows that the module is built in, not an `npm` package.
- Re-export with `export { X } from 'module'`, not import-then-export.
- Sort strings with `.localeCompare()`, never a bare `<`/`>` or an omitted comparator.
- Keep lines at or under 120 characters, wrapping long chains, argument lists, and concatenations.
