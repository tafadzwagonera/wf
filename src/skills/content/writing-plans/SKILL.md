---
name: writing-plans
description: Guidance for writing ResolutionPlan JSON objects accepted by wf's quality validators.
---

**Category:** Methodology skill.

## ResolutionPlan Shape

The plan output is a single JSON object. Required fields are marked **required**; all others are optional.

```json
{
  "action": "fix",
  "summary": "one-sentence description of the plan",
  "steps": [
    { "description": "string — one literal change per step", "intent": "string — goal checkable from the diff (optional)" }
  ],
  "phases": [
    { "label": "string", "stepIndices": [0, 1], "filePaths": ["repo/src/path/to/file.ts"], "verifyAfter": ["yarn test ..."] }
  ],
  "affectedFiles": [
    { "filePath": "repo/src/path/to/file.ts", "status": "found" }
  ],
  "affectedFilesContext": [
    { "filePath": "repo/src/path/to/context.ts", "status": "found" }
  ],
  "verification": {
    "targeted": [
      {
        "id": "unique-id",
        "run": "yarn test src/path/to/file.spec.ts",
        "policy": "enforced",
        "reason": "why this command verifies this plan"
      }
    ],
    "waivers": [
      { "id": "waiver-id", "reason": "why this verification is skipped" }
    ]
  }
}
```

Field notes:
- `action` — **required**. One of `"fix" | "feature" | "investigate"`.
- `summary` — **required**. One-sentence description of the plan.
- `steps` — **required**. Objects with a `description` (one literal change per step) and an optional `intent`.
- `steps[].intent` — optional. Add an `intent` only when the step prescribes a literal (a call chain, signature, regex, or test name). State it as a goal checkable from the diff and omit it for every other step. Only the spec-fidelity check reads intents; the step assessor sees step text alone.
- `phases` — optional. Generated phases require writable `filePaths` from `affectedFiles`; older loaded plans without them receive a compatibility advisory. `verifyAfter` contains optional checkpoint commands, each registered as an effective enforced targeted check.
- Search inspection supports literal `! git grep --no-index -F -q 'term with spaces'` and `cd . && ! git grep -F -q 'term'`; unsupported searches and secondary-repository searches produce advisories indicating incomplete inspection, while registered checks remain enforced during implementation.
- `affectedFiles` — optional. Files changed by the plan. Valid `status` values: `"found"` for existing files, `"to-delete"` for orphaned files the plan deletes, `"to-create"` for new files, `"not-found"` when a file was searched for but does not exist. All listed paths must be verified to exist before listing them with `"found"`.
- `affectedFilesContext` — optional. Files read for context but not modified.
- `verification.targeted` — optional. Commands wf runs to verify plan completion. Omit `verification` entirely when no targeted checks or waivers apply. Omit optional fields instead of setting them to `null`.
- `verification.waivers` — optional. Entries that suppress a specific verification command by id. Use when a command cannot run in this context; include a clear reason.

## Step Quality Rules

Six checks apply to plans (no-placeholders, rename-target-required, needle-search-required, test-call-assertion-required, existence-check-required, plan-size-cap (with phase-size-cap, phase-file-coverage and plan-size-ceiling)). Only `no-placeholders` is supplied by `writing-plans.skill.ts`'s `getQualityRules()`. `rename-target-required`, `needle-search-required`, `test-call-assertion-required`, `existence-check-required` and `plan-size-cap` (with `phase-size-cap`, `phase-file-coverage` and `plan-size-ceiling`) are enforced unconditionally by `src/common/utils/plan-quality.ts`, independent of this skill, and are not re-assessed by `plan-step-verification.service.ts`. The `test-driven-development` skill's `getQualityRules()` adds `tdd-red-green-labels` when that skill is listed in `stages.plan.skills`.

**(1) no-placeholders** — Step text must not match the `PLACEHOLDER_PATTERN` regex defined in `src/skills/writing-plans.skill.ts`. Write the actual before-and-after code change, not a description of intent. A step saying "add appropriate error handling" is rejected. A step saying "wrap the `readFile` call in a `try`/`catch` that returns `null` on `ENOENT`" is accepted.

**(2) rename-target-required** — A step that uses a rename, move or refactor verb (also in its -s, -ed and -ing forms) must state both the source path or symbol name and its replacement path or symbol name explicitly. A step saying "rename the helper function" is rejected. A step saying "rename `tryReadPattern` to `readSkillContent` in `src/skills/skill-content.ts`" is accepted. The rule fires on rename, move and refactor instructions, and skips negated mentions (not, never, without, cannot and the contractions don't, doesn't, didn't, can't, won't) and references to earlier work (was, were, been, already, "moved there", "moved here", "moved by step N" with a required step number). An imperative verb followed only by there, here or "by step" is still flagged, so name the destination with "to <path>" (or into, → or ->).

**(3) needle-search-required** — A step that deletes, drops, removes, replaces or renames a backticked term needs a `verification.targeted` command that proves zero matches case-insensitively across the whole repository, for example `bash -c '! git grep -I -i -q -F NUXT_POWERREVIEWS'` (the `bash -c` wrapper keeps it inside the verification allowlist). A command without `-i`, or one that only uses `\b` word-boundary patterns, does not satisfy the rule. Intentional leftovers (an ADR, a changelog) are declared with a `verification.waivers` entry whose id is `needle-search-required`. The term checked is the one before 'to', 'into' or 'with', not the replacement, a passive form such as '`old` is replaced by `new`' checks `old`, and a 'to' or 'with' earlier in the clause, as in 'Replace the call to `old` with `new`', does not hide the removed term; the -s, -ed and -ing verb forms count, every removal verb in a step is checked, every backticked term joined by commas, 'and' or 'or' after one verb is checked, a removal term without backticks is not checked so write removed terms in backticks, and terms with spaces, quotes or a leading dash get a quoted `-e` placeholder suggestion. Steps that only use the move or refactor verbs are covered by the replacement-target rule alone. A verb inside a backticked span or joined to a path or script name (src/delete-user.ts, cache.delete(), delete:cache) is not a removal.

The replacement-target rule accepts `→` and `->` as well as `to` and `into`; the target must sit in the same sentence as the verb unless the step names it with 'new name' or 'new path'. A `verification.waivers` entry with id `rename-target-required` suppresses it.

**(4) test-call-assertion-required** — A step that writes a spec with a mocked collaborator must say the collaborator was asserted called after the act step, using wording such as 'asserted called', 'was called', `mock.calls` or `toHaveBeenCalled`; a `verification.waivers` entry with id `test-call-assertion-required` suppresses it.

**(5) existence-check-required** — Plan a pure relocation as one scripted step: plain `mv` for the files, then a TypeScript-compiler script that rewrites import paths, and the agent fixes only what the script reports. Pair every create or relocate step with an enforced `test -f` / `! test -e` check in `verification.targeted`; a `verification.waivers` entry with id `existence-check-required` suppresses it, and loaded plans only get the `legacy-existence-check` advisory.

**(6) plan-size-cap** — A plan writes at most 15 distinct paths. Counted paths are `affectedFiles` entries with status `found`, `to-create` or `to-delete`, plus bare-string entries; `not-found` entries and `affectedFilesContext` are excluded, and duplicates and repo-prefixed forms of one path count once. The size check emits four ids: `plan-size-cap` (more than 15 written paths and no phases), `phase-size-cap` (a phase whose written `filePaths` exceed 15; `not-found` paths do not count), `phase-file-coverage` (a written path in zero or several phases; skipped while `phase-ownership` reports a phase with missing or unknown files) and `plan-size-ceiling` (more than 45; critical, stops after the one repair retry). A plan above 15 must use `phases[]`, each with 15 or fewer `filePaths`, and each written path must sit in exactly one phase. Loaded plans get the `legacy-` prefixed form of each id as advisories.

All blocking violations share one repair retry and only violations surviving the retry become `[plan-quality]` risks.

## Diff-Based Assessment

`plan-step-verification.service.ts` and `step-spec-fidelity.service.ts` assess whether each step was completed by reading the git diff. They never execute code or run tests. Step text must describe the literal change made such that the diff makes it unambiguous:

- Accepted: "Change the return type of `readSkillContent` from `string` to `string | null` in `src/skills/skill-content.ts`."
- Rejected: "Improve the error handling in the skill loader."

## Verification Commands

The correct form is:

```
yarn test src/path/to/file.spec.ts
```

No `--` separator, no `--testPathPatterns` flag, no `--runInBand` unless testing for open handles.
