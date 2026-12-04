# Development

## Project Setup

```bash
# Clone and enter the project
git clone <repository-url>
cd wf

# Activate the correct Node.js version
nvm use

# Install dependencies
yarn install

# Build the project (compiles TypeScript to dist/)
yarn build

# One-time setup for UI verification during review: download Chromium for the pinned Playwright
yarn playwright:install

# Build and smoke-test the standalone binary (dist-bundle/wf)
yarn build:sea && yarn smoke:binary
```

## Development Workflow

```bash
# Start development mode (watches for changes)
yarn start:dev

# Build for production
yarn build

# Run from source without building (useful for quick iteration)
yarn start <command> [args...]

# Run TypeScript type checks
yarn typecheck

# Run linting
yarn lint

# Run formatting
yarn format
```

## Important: Stale Dist

TypeScript changes have **no effect on the `wf` binary** until `yarn build` (which runs `nest build`) completes. Manual tests bypass this because they use `ts-node` directly, but any invocation via the global `wf` command reads from `dist/`. Always rebuild after code changes.

## Live CLI Smoke Test (Docker)

`test/manual/implement-real-cli-live.smoke.ts` runs `wf issue:implement` against the real `claude` and `codex` binaries instead of fake scripts. For each CLI it creates a throwaway git repo with a one-line `README.md` and a plan that appends a marker line to it (`Live smoke marker: claude` or `Live smoke marker: codex`). It checks that:

1. The CLI signs in with no API key in its environment.
2. `issue:implement` exits 0.
3. `README.md` ends with the marker line.
4. `README.md` is the only file changed.

The test uses `claude-haiku-5-5` and `gpt-5.6-luna` and spends real API credits (two small edits).

wf removes `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` from the environment of headless CLI runs, so the test signs each CLI in inside a temporary home directory instead. Claude gets an `apiKeyHelper` script that returns the key. Codex gets `codex login --with-api-key`. Both are deleted when the run ends.

The `Dockerfile` installs pinned versions of both CLIs (`@anthropic-ai/claude-code@2.1.316`, `@openai/codex@0.164.0`), and `docker-compose.yml` passes both keys through from your shell. The image also installs `bash` and `ripgrep` (with `USE_BUILTIN_RIPGREP=0`) because the models' Bash and Grep tools need them on Alpine; add any other tool a model should be able to run to the `apk add` line in the `Dockerfile`. Export the keys, rebuild the image, then run:

```bash
export ANTHROPIC_API_KEY=... OPENAI_API_KEY=...
docker compose build
docker compose run --rm -T -v "$PWD/live-logs:/logs" -e LIVE_SMOKE_LOG_DIR=/logs \
  --entrypoint yarn wf test:manual implement-real-cli-live.smoke
```

Each run streams its output to `live-logs/anthropic.log` and `live-logs/openai.log`, so you can follow it with `tail -f`.

`docker-compose.yml` sets `security_opt: seccomp=unconfined` because Codex's `--sandbox workspace-write` mode cannot start in a default container (`bwrap: No permissions to create a new namespace`). This weakens the container's isolation, so use it only for this test.

Both CLIs pass all checks in Docker. The test can also run outside Docker with `yarn test:manual implement-real-cli-live.smoke`, which needs real `claude` and `codex` binaries on your PATH. That host run has not been tried yet.

## Testing

### Unit Tests

Specs are co-located next to their source files as `*.spec.ts`. The project uses Jest 30.

```bash
# Run all unit tests
yarn test

# Run specific test file
yarn test jira.service.spec.ts

# Run with coverage
yarn test:cov
```

### Manual Testing

Manual smoke tests live in `test/manual/` and are run via the `test:manual` script. These use `ts-node` so they always reflect the latest source.

```bash
# Run a named manual smoke test
yarn test:manual test-issue-create-jira-adf.smoke

# Fail if any smoke test file contains only comments (it would pass without running anything)
yarn test:smoke:check

# Smoke-test shared Anthropic/OpenAI agent progress output
yarn test:manual test-agent-progress-output

# Live smoke-test a Jira description update from a generated artifact
yarn test:manual issue-update-jira-adf.smoke PROJ-3092 --description-file /Users/{username}/.wf/service-b/jira/2026-05-13-3d6f5adb-ticket-description.md --live --confirm-live-update

# Test Jira integration
yarn test:manual test-jira

# Diagnose Jira permissions
yarn test:manual diagnose-jira-permissions

# Verify CI scripts use yarn consistently
yarn test:manual test-ci-yarn-scripts
```

`issue-update-jira-adf.smoke` defaults to preview-only mode. `--live` enables the real Jira update path, and `--confirm-live-update` is the explicit mutation safety gate. If `--live` is supplied without `--confirm-live-update`, the harness fails early instead of sending the Jira `PUT`. When both flags are present, the harness prints the full payload preview and then prompts `Update <ticket>? (y/N)` — the update only proceeds if you answer `y` or `Y`.

### Integration Tests

```bash
# Run integration tests
yarn test:e2e
```

## Troubleshooting

### Common Issues

**1. "Jira authentication failed"**

- Verify `atlassian.jira.apiToken` is correct and not expired
- Check user has necessary permissions
- Run diagnostic: `yarn ts-node -r tsconfig-paths/register test/manual/diagnose-jira-permissions.ts`

**2. "Claude API error"**

- Verify the active Anthropic provider entry in `wf.config.*` has a valid `apiKey`
- Check API quota and billing

**3. "Git error"**

- Ensure you're in a git repository
- Check git status and permissions

**4. "Plan file not found"**

- Run `issue:plan` (or `issue --from plan`) before running `implement` or later stages
- If you resume from a ticket key, keep `--action` aligned with the existing plan; if you resume from a canonical hashed plan artifact, the action is decoded automatically and `--action` becomes optional

**5. "Workspace required"**

- Set `atlassian.bitbucket.workspace` in `wf.config.*`, or pass `--repo workspace/repo` (full format)
- For GitHub, set `github.defaultRepo` in `wf.config.*` so a bare repo name expands to `owner/repo`, or pass `--repo owner/repo` (full format)

**6. "Codex CLI returned an error: ... aborted as stalled" (`no_progress`)**

- The Codex CLI backend emitted ten consecutive agent-text messages with no intervening command execution, file change, or tool call, and wf aborted the run rather than let it loop indefinitely
- This is expected when the agent is stuck rather than working; re-run the stage — a stalled run is never recorded as resumable, so the retry starts a fresh Codex session
- See the `timeoutMs` / `inactivityTimeoutMs` config notes above for the related wall-clock and inactivity limits

**7. "My own Claude Code / Codex CLI Stop hook doesn't run during `wf issue:implement`"**

- wf sets `WF_MANAGED_SESSION=1` on every Codex CLI and Claude CLI subprocess it spawns; a personal Stop hook that checks this variable can skip itself during wf-managed runs since wf's own verification loop already re-runs lint/tests independently
- A hook that does not check this variable is unaffected and still runs normally

### Debug Mode

Enable debug logging:

```bash
LOG_LEVEL=debug yarn start issue:fetch PROJ-123
```
