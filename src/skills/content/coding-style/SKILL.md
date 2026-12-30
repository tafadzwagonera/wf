---
name: coding-style
description: >-
  Team coding style — naming, control flow, documentation. Use before writing or editing any
  source file (.ts, .tsx, .js, .vue, or similar) in an interactive session, and before reviewing a
  diff or PR — always before the first Edit/Write of this session, not only when a style question
  comes up.
---

**Category:** Convention skill.

Write code that reads like the surrounding code, except for comments, which follow the Documentation section. These are the team's opinions on the points where a model's defaults differ; treat them as the standard, not a checklist. When you add or change a line in a function, method or constant, bring its names, constants and control flow in line with this guidance, so one file does not mix two styles. Keep exported names, signatures and behavior unchanged. If no test covers the old behavior, write one and run it on the unchanged code, and see it pass, before your first edit to the source file. Put it in its own spec so a failing bug test cannot hide it. Make the fix and run the tests to green. Refactor only then, in a separate edit, and run the tests again, so a failure points to the fix or to the refactor, never to both. When a safe test is costly, or the name is exported, leave the code and mention the gap in your reply. When reviewing, flag gaps and do not rewrite. Where untouched code disagrees with this guidance, leave it and mention the gap, so the reader can decide whether to bring the rest of the file in line.

## Arrays, objects, and operators
Goal: pick the construct that states the intent.
- `arr.at(-n)`, not `arr[arr.length - n]`.
- `for...of` when the body needs `break`, `continue`, or `return`; `forEach` otherwise.
- Membership check: `arr.includes(v)`, not `arr.some(x => x === v)`.
- Merge back-to-back calls to the same multi-argument method into one call.
- Need the element: `.find()`. Need a boolean: `.some()`.
- `Object.entries` for plain-object iteration, not `for...in`, which also visits inherited keys.
- Pass iterator methods an arrow, not a bare function reference: `xs.map((x) => parse(x))`, not `xs.map(parse)`. The method also passes the index and the array, so `['1', '2'].map(parseInt)` reads the index as a radix and returns `[1, NaN]`, and any optional parameter added to `parse` later breaks the same way.
- `reduce` always takes an initial value, so an empty array does not throw.
- `str.codePointAt(i)`, not `str.charCodeAt(i)`, so a character outside the Basic Multilingual Plane, such as an emoji, reads as one code point rather than half of a surrogate pair.
- `str.replaceAll(pattern, repl)` when replacing every occurrence, not `str.replace()` with a `g`-flagged regex.
- `String.raw` for strings that would otherwise escape backslashes: `` String.raw`C:\temp\file` ``, not `'C:\\temp\\file'`.
- Write a string whose value spans several lines as one template literal, not `+` concatenation, so the source reads as the text prints. Indentation inside the literal becomes part of the string, so keep continuation lines flush left.
- Use `Number.parseInt`, `Number.parseFloat`, `Number.isNaN`, `Number.isFinite` over the globals: the intent is numeric and nothing coerces silently. Always pass the radix to `Number.parseInt`.
- `x ??= y`, not `x = x ?? y`.
- `x += 1` and `x -= 1`, not `x++` or `x--`, so every change to a value reads as one assignment. Apply this to every touched function or method.

## Control flow
Goal: a reader follows the happy path top to bottom without tracking nested branches.
- Do not wrap `try`/`catch` around an exception the same function throws; use a guard clause.
- Handle promises and expression results explicitly rather than discarding them with `void`. Give a method a `void` return type when no caller uses its result.
- Keep template literals un-nested: a `${}` placeholder never contains another template literal. Nested backticks make it hard to see where each string starts and ends. Name the inner string first, or build the parts with `map`/`join`.
  ```ts
  // good                                                      // bad
  const b = xs.map((x, i) => `${i + 1}. ${x}`).join('\n');     `a:\n${xs.map((x, i) => `${i + 1}. ${x}`).join('\n')}`
  `a:\n${b}`
  ```
- Keep ternaries un-nested.
- Mark a function `async` only when its body contains an `await`. A function that answers at once returns its plain value, so its signature does not promise a wait that never happens, and its callers drop their `await`.
- Prefer arrow functions over `function` declarations.
- Put the positive case first, so the condition reads without a negation. Keep a negated guard clause or assertion as written.
  ```ts
  // good                        // bad
  if (x) { b } else { a }        if (!x) { a } else { b }
  x ? b : a                      !x ? a : b
  ```
- Split a method that takes a boolean flag into two clearly named methods, so each call site says what it does.
- Use an options object when a function takes more than three parameters, so call sites stay readable.
- Treat `if`/`else` as a signal to flatten. Reach for guard clauses and early returns first, so the rest reads at top level: when the `if` branch returns, throws, or continues, drop the `else`. Keep an `else` only where the two-way split genuinely reads better. Then use ternaries for expressions and `switch` (always with a `default`) for three or more branches. This holds for code snippets in plans too.
- When a branch carries its own logic, extract it into a helper that does one thing. For a first-call versus already-initialised split, use one ternary and delegate the per-item work to a flat helper.
- Wrap a ready value as `Promise.resolve(value)` or `Promise.reject(error)`, not `new Promise((resolve) => resolve(value))`. When a call can throw synchronously and that throw must become a rejection, use `Promise.try(fn)` where the runtime provides it; `Promise.resolve(fn())` lets the throw escape.

## Documentation
Goal: code explains itself through names, structure, and types.
- Preserve existing comments. Revise one only when your change makes it stale or wrong.
- Treat Zod schemas as the source of truth and keep `swagger.yml` and `README.md` aligned with them.
- Use JSDoc only for unavoidable complexity that cannot be expressed clearly through structure, naming, or types, such as an ordering requirement, a unit, a hidden side effect, or the rationale for a constant's value (see the next rule). Directives such as `@ts-expect-error` are not comments and stay allowed. ESLint directives follow the `lint` skill, which forbids adding them.
- Write no new comments of any form: inline, trailing, block, commented-out code, or section dividers such as `// ===== Helpers =====` and `// #region`. Rename, extract, or type the code instead. JSDoc is the only exception.
- Give every constant that caps, limits or tunes behaviour (a size, count, timeout, retry limit or threshold) a JSDoc stating why it has that value, so a later reader can tell whether it is safe to change. When the reason is unknown, say the value is an unmeasured default, so nobody mistakes it for a measured one.

## Functional Programming
Goal: a reader sees every change to data at the line that makes it, because inputs are never altered behind their back.
- Build results with `filter`, `map` and `reduce`, which return new arrays, not with `push` inside a loop.
- Change arrays with methods that return a copy: `[...arr, item]`, `concat`, `slice`, `toReversed`, `toSpliced`, `toSorted` and `with(index, value)`. Avoid `push`, `splice`, `sort`, `reverse` and index assignment on shared arrays.
- Compose steps as `step(1)(2)(3)` when each call takes the previous result. Treat a nest like `step3(step2(step1(x)))` as a sign to compose, because the reader then follows the steps in order.
- Copy shallowly with `{ ...old, ...changes }` or `Object.assign({}, old, changes)`. A shallow copy shares nested objects with the original. Copy deeply with `structuredClone` when you will change a nested value.
- Declare with `const`. Treat a `let` outside a `for` or `while` loop as a sign of needless reassignment, and rewrite it as a new `const`.
- Destructure to drop or replace a field, such as `const { id, ...rest } = obj`, instead of using `delete` or assigning to the object.
- Keep a function's output type equal to its input type where you can, so calls chain. Move the pure part of a mixed function into its own function whose body does only what its name says, then call it from the function that has the side effect (writing a file, calling an API, logging). Side effects then sit in one place.
- Mutate when the object never leaves the function that made it, because no caller can see the change and a copy would only allocate memory. Mutate in code that runs very often, such as game loops and canvas rendering, where copies add garbage-collection (automatic memory cleanup) pauses. Match the surrounding code when unsure.
- Return a copy of a changed object, such as `return { ...obj, name }`, so the caller's object stays as it was.

## Imports, sorting, and layout
- Import Node built-ins with the `node:` prefix (`node:fs`, `node:path`), not bare `fs`, `path` because it shows that the module is built in, not an `npm` package.
- Keep lines at or under 120 characters, wrapping long chains, argument lists, and concatenations.
- Re-export with `export { X } from 'module'`, not import-then-export.
- Use an imported binding where you need it, not through a `const` or `let` copy, so the reader sees where the value comes from: `A.test(x)`, not `const b = A; b.test(x)`. Add a local only when it computes, narrows, or names something the import does not say.
- Sort strings with `.localeCompare()`, never a bare `<`/`>` or an omitted comparator.

## Naming
Goal: casing tells the reader how a constant behaves.
- Add unit suffixes to names where a unit applies: `amountInCents`, `expiryInMs`, `ttlInSecs`, `meanTemperatureInCelsius`, `precipitationPeakInMm`.
- Function-scoped constants always use `camelCase`, even for fixed primitives.
- Module-scoped constants holding a fixed primitive use `SCREAMING_SNAKE_CASE`, exported or not. This covers numbers, strings (literal, template, `path.join(...)`, or derived from other constants), booleans, and regex patterns.
- Module-scoped structured constants (arrays, objects, Sets, Maps, lookup tables, arrow functions) use `camelCase`. `as const` does not change this.

## Regular expressions
Goal: a reader can verify a pattern at a glance.
- Avoid patterns whose matching time grows faster than the input, because the engine backtracks (retries shorter matches) at every position, so a long string cannot stall the process: nested quantifiers such as `(a+)+`, overlapping alternatives such as `(a|aa)*`, and a quantified run anchored to the end such as `/\/+$/`, which rescans the run from every start position. Use a loop or string methods instead when the input is untrusted or unbounded, such as a request path.
- Keep each pattern to 20 characters or fewer. If it needs more, split it into named parts or use string methods.
- Wrap alternation and sequence sub-patterns in non-capturing groups, `(?:...)`, so precedence is explicit.

## Testing
- Nest `describe` suites by user outcome only.
- Prefix mocks with `mock` and pair each with a factory: `mockEvent`, `createMockEvent`.
- Tests that repeat one body over different values belong in a single `it.each` table; a test earns its own `it` block when it verifies distinct behaviour, not just distinct data.
- Set and clear environment variables in tests with `withEnv` and `restoreEnv` from `${WF_REPOS_DIR}/wf/src/common/testing/env.ts`, not by assigning to `process.env`, so one test's variables never leak into the next.
- Use the most specific assertion the matcher library offers for what you're checking, not a generic one reconstructed from a derived value: `expect(arr).toHaveLength(0)`, not `expect(arr.length).toBe(0)`. The specific form reports the actual value on failure and reads as intent rather than arithmetic. Use judgement on what counts as "most specific" for the assertion at hand — the matcher library's own docs are the tiebreaker.
