---
name: test-driven-development
description: >-
  Test-driven development methodology grounded in wf's verification pipeline. Use before
  implementing any new behavior, bug fix, or feature in an interactive session — write the failing
  test first, not only when the user explicitly says "TDD" or "write tests first".
---

**Category:** Methodology skill.

## Implementation

### The iron law

Write the failing test first, with no exceptions. The requirement (ticket, plan step, bug report) is the specification; the test encodes it and the code satisfies it. If production code was written before its test, delete it and start over.

Objections do not change this. Simple code still breaks, and the test takes seconds to write. Manual checks leave no record and cannot be re-run when the code changes. Tests written after are shaped by the code and verify what was built rather than what should have been built. Test-first catches bugs before commit, prevents regressions, and makes refactoring safe.

### Red-Green-Refactor

**RED** — Write one minimal test for one behavior, derived from the requirement rather than from the code. Run the spec through the repo's package manager, e.g. `<pm> test src/path/to/file.spec.ts`. Confirm it fails because the feature is absent, not because of a syntax error or import issue.

**GREEN** — Write the smallest implementation that makes the test pass. Run again to confirm.

**REFACTOR** — After a green run, in its own edit, clean up names and duplication while tests stay green, and, when the `coding-style` skill is loaded, bring every touched function, method and constant in line with it. Add no behavior.

Stop and reassess when a test passes immediately with no implementation, unless it is a characterization test (a test that pins existing behavior before a refactor), when you cannot explain why a test failed, or when you are building a case for skipping the test just this once.

### Good tests

- Before writing the test, point to the requirement it encodes and name the production change that would make it fail.
- Assert on real output values, not on the absence of failure.
- Mock what the project does not own or control — I/O, OS, network, database, filesystem, external services, clock — and use real collaborators for internal code the project owns. A mocked internal function couples the test to wiring, not behavior, and passes when the real integration is broken. When mocking an internal collaborator is unavoidable (deep DI trees, transitive setup cost), consider whether extracting the logic into a pure function removes the need; when the deviation is accepted, report what was mocked and why the boundary could not move, so the user can judge whether to accept it or restructure, and assert the mock was called so the test fails when the wiring disappears.
- Cover one behavior per test; a name that needs "and" usually means two tests.
- Use `jest.restoreAllMocks()` in `afterEach`.
- When a test fails after a change, consult the requirement to decide whether the code or the test is wrong. Never edit an assertion to match the current output.
- After GREEN, break the implementation on purpose (flip a branch, return a wrong value), confirm the test fails, then restore it.

```typescript
it('returns null when SKILL.md cannot be read', async () => {
  mockReadFile.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  const result = await readSkillContent('missing-skill');
  expect(result).toBeNull();
});
```

Before marking work complete:

- Every new function has a test that was watched failing because the feature was absent, not a typo or import error.
- Every assertion traces to a requirement, and none was edited to match the output.
- Every test still fails when its implementation is deliberately broken.
- Minimal code made each test pass, and all tests pass with no warnings in the output.

### wf mechanics

- **Test framework**: Jest 30; spec files co-located as `*.spec.ts` alongside their source in `src/`.
- **Target-repo detection**: `detect-test-infra.ts` detects `fileSuffix`, `mockCleanup`, and `mockFactoryPrefix` per target repo. These drive conventions in code generated *for* target repos, not in wf's own specs.
- **No internal test runner**: The implementing agent runs allowlisted verification commands itself. wf does not execute tests internally.

## Planning

When writing a plan, order steps test-first:

- For each behavior, the step that writes its failing spec immediately precedes the step that implements it.
- Each spec step names the requirement (acceptance criterion, bug symptom) its assertions encode.
- Start each spec-writing step with `RED:`, and start the step right after it, which implements that spec, with `GREEN:`.
- Labels are case-sensitive, include the colon, and go at the very start of the step description.
- An unlabelled step is flagged only when its Write, Create, Add, Extend, Update, Modify, Change or Edit verb is directly followed by a spec or test file path (optionally after words such as "a failing spec"), so steps that merely mention a spec stay unlabelled.
- The `tdd-red-green-labels` check triggers one repair retry when a spec step is unlabelled or a pair is broken; a `verification.waivers` entry with that id suppresses it.
- Declare each spec's run command under `verification.targeted`.
- Plan steps never run commands: writing a spec file is a file change; running it belongs in `verification.targeted`.
