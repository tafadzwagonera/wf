## Architecture
NestJS CLI app (`nest-commander`) where each `issue-*` command delegates to a domain agent (`src/agents/`) which calls an AI provider through adapter classes (`src/integrations/ai/adapters/`). Per-stage config in `wf.config.ts` controls which provider and whether the agent SDK or raw completion API is used. State and logs are file-system only (`.wf/`).

## Project Conventions
TypeScript NestJS project with CommonJS module format. Confirm a config file exists (via Read or Glob) before referencing its path — `wf.config.ts` discovery falls back to cwd silently without `-r`, so a wrong assumption here fails quietly rather than loudly.

## Environment (macOS)
- This machine uses BSD sed. Don't use `sed -i` without an explicit backup arg (`sed -i ''`), and don't put newline patterns in sed. Prefer the Edit tool or `perl -pi -e` for in-place edits.
- Never run `sudo` commands yourself. Print the exact command and ask the user to run it.
- If Chrome DevTools fails to attach, first check for and kill stale Chrome processes (`pkill -f 'Google Chrome.*remote-debugging'`), then retry once.

## Git Workflow
Stage every changed file with `git add` immediately before running `git commit` — the CommitterAgent reads the staged diff, not the working tree, so unstaged changes are silently excluded from the commit.

## Manual Testing
Run the matching manual test from `test/manual/` via `nr test:manual {testFileNameWithoutTsExtension}` right after implementing a fix or feature, to confirm the change actually works through the compiled CLI path — unit tests alone don't catch `dist/`-only failures. Requires `antfu-collective/ni` and `"test:manual": "run-manual-test.ts"` in `package.json`.

## Test Conventions
- Jest 30, specs co-located as `*.spec.ts` next to source files in `src/`

## Verification
- If `yarn test` or `yarn build` output is truncated or shows 'failed' with no error lines, don't treat it as a real failure. Re-run with output redirected to a file (`yarn test 2>&1 | tee /tmp/test.log; tail -100 /tmp/test.log`) and check the exit code before concluding anything.

## Plan execution
- Before declaring implementation done, re-read every plan step and confirm each one is fully done. In particular:
  - Spec/doc note updates must be done, and on a single line.
  - Spec steps that say 'parse X and assert Y' must actually parse X and assert Y.
- Don't add explanatory comments in spec files unless asked. Reviewers flag them, and words like 'nock' can trip verification greps.

## Communication & Jira
- When asked to 'explain' a bug or a risk, default to plain, non-technical language in at most 5 short sentences. Define any domain phrase you use.
- Jira: don't set priority 'Medium' because it is rejected. Leave priority unset unless the user names a valid value.
- If no Atlassian write tool is available, output the exact story points and comment text for the user to paste.

## Common Pitfalls
- **Stale dist**: TypeScript changes have no effect until `nest build` runs. Manual tests use `ts-node` so they bypass dist — but CLI commands (`wf ...`) use `dist/`.
- **Config not found**: `resolveConfigCwd` redirects config discovery to the target repo directory. When `-r`/`--repos` is provided but the repo cannot be resolved locally, bootstrap throws `ConfigurationError` with searched paths. Any command run from a nested dir (deeper than a direct child of a `WF_REPOS_DIR` entry) makes bootstrap throw `ConfigurationError`. Otherwise, without `-r`, config falls back to cwd silently, except for `issue`, `issue:implement` and `issue:plan`: inside a repos dir (direct child of a `WF_REPOS_DIR` entry) cwd is the anchor and is injected as the first `-r`; outside, the first `-r` repo is confirmed (or warned about when non-interactive/`-s`).

## Deep Reference (read on demand)
- `.claude/docs/debugging.md` — when a `wf` CLI command fails, hangs, or produces unexpected output
- `.claude/docs/config.md` — when adding, changing, or troubleshooting `wf.config.ts` fields
- `.claude/docs/integrations.md` — when working with Bitbucket, Jira, or Slack API auth
- `.claude/docs/technologies.md` — when checking dependency versions, available SDKs, or runtime constraints
- `.claude/docs/standards.md` — when writing or reviewing specs, services, or Zod schemas
