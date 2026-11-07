---
name: typescript
description: >-
  TypeScript type-safety conventions. Use before writing or editing any .ts or .tsx file in an
  interactive session — always before the first Edit/Write of this session, not only when a typing
  question comes up.
---

**Category:** Stack skill.

The existing codebase is the reference. Match its layout, naming, and idiom for the area you are touching. Where the code and any written guidance disagree, follow the code and mention the gap. The sections below describe the standard new code is held to when the surrounding code gives no clearer lead.

## Type safety

> Let the compiler find mistakes before runtime does.

- Keep `strict` on in `tsconfig`. If the repo has it off, do not loosen it further and do not enable it as a side effect of an unrelated change.
- Avoid the `!` non-null assertion. Model the null case with a guard, a default, or a type that cannot be null.
- Prefer discriminated unions over a set of boolean flags, so impossible states cannot be built.
- Default to `readonly` for properties and arrays that are not meant to change.
- Keep the export surface small. Export only what another module uses.
- Prefer `satisfies Type` over `as Type` when checking a value against a type. `satisfies` makes TypeScript infer the type from the code and report any mismatch with `Type`, while `as` silences mismatches. Check that the repo's TypeScript is 4.9 or newer before using `satisfies`.
- Use a type annotation (`const bar: Type`) when the value should be held to `Type` as a contract: parameters, return types, exported signatures, declarations with no initial value, and any variable that must stay typed as `Type`. Use `satisfies` instead when the narrower inferred type should be kept, for example the literal keys of a config object.
- At untyped boundaries (parsed JSON, `catch` variables, third-party callbacks) take `unknown` and narrow it. This is the way to replace `any`, not a reason to add casts.

## Scope

Applies to `.ts` and `.tsx` files. Naming, control flow, and documentation belong to `coding-style`.
