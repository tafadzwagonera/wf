---
name: typescript
description: >-
  TypeScript type-safety conventions. Use before writing or editing any .ts or .tsx file in an
  interactive session — always before the first Edit/Write of this session, not only when a typing
  question comes up.
---

**Category:** Stack skill.

Write code that reads like the surrounding code. These are the team's opinions on the points where a model's defaults differ; treat them as the standard, not a checklist. Where the surrounding code disagrees with this guidance, follow the guidance and mention the gap, so the reader can decide whether to bring the rest of the file in line.

## Type safety

> Let the compiler find mistakes before runtime does.

- At untyped boundaries (parsed JSON, `catch` variables, third-party callbacks) take `unknown` and narrow it. This is the way to replace `any`, not a reason to add casts.
- Avoid the `!` non-null assertion. Model the null case with a guard, a default, or a type that cannot be null.
- Default to `readonly` for properties and arrays that are not meant to change.
- Keep `strict` on in `tsconfig`. If the repo has it off, do not loosen it further and do not enable it as a side effect of an unrelated change.
- Keep the export surface small. Export only what another module uses.
- Make types precise, because `any` and unnecessary `as <type>` casts hide bugs at call sites.
- Derive a parameter type from the type that already exists, using utility types such as `Pick`, `Omit`, `Required`, `Exclude` and `Awaited`, instead of declaring a new interface for each partial shape. A function should ask only for the fields it reads, so the signature shows its real dependencies and follows the source type when it changes. Declare a new named type only when the shape is reused or has a meaning of its own.
- Prefer `satisfies Type` over `as Type` when checking a value against a type. `satisfies` makes TypeScript infer the type from the code and report any mismatch with `Type`, while `as` silences mismatches. Check that the repo's TypeScript is 4.9 or newer before using `satisfies`.
- Prefer discriminated unions over a set of boolean flags, so impossible states cannot be built.
- Use a type annotation (`const bar: Type`) when the value should be held to `Type` as a contract: parameters, return types, exported signatures, declarations with no initial value, and any variable that must stay typed as `Type`. Use `satisfies` instead when the narrower inferred type should be kept, for example the literal keys of a config object.

## Scope

Applies to `.ts` and `.tsx` files. Naming, control flow, and documentation belong to `coding-style`.
